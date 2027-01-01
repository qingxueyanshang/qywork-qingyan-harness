/**
 * 跟进消息（排队 / 注入）的端到端回归测试。使用假 provider，不产生费用、不访问网络。
 *
 * 覆盖范围：`runs.ts` 的队列（入队幂等、翻转、删除、取出、复位）、
 * `commands.ts` 的 `message.send` 忙闲裁决、对子会话的拒绝、两条 `followup.*` 分支与
 * `conversation.interrupt` 同时停止三类任务、`run-control.ts` 的 `submitMessage`
 * （用户消息与子 agent 回执经由同一条路径）、收尾时发起下一轮及其与目标自动继续的优先级、
 * 手动压缩（`compactConversation`）对会话的占用与压缩结束后的队列处理、
 * `agent/loop/index.ts` 在 step 边界的注入，以及 `runtime/transcript.ts` 把
 * `kind='user'` 的 step 投影回历史。
 *
 * 必须使用真实链路：该功能的行为是一轮执行过程中，模型的下一次请求
 * 多出一条用户消息。把 loop 替换为桩测试只能验证桩被调用；易出错的
 * 是装配：该消息是否进入请求、位于哪个位置、下一轮从账本投影回来后是否仍在原位。
 * 假 provider 保留每次请求的原始 body，前缀断言直接基于它比较。
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, ConversationId, EventEnvelope } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { buildHistory, type QyConfig } from '@qywork/runtime'
import {
  appendMessage,
  appendStep,
  ContentStore,
  contentPathFor,
  createConversation,
  createGoal,
  currentGoal,
  getConversation,
  getWorkspace,
  latestUserPrompt,
  listMessages,
  listRuns,
  listSteps,
  removeWorkspace,
  Store,
  setConversationMode,
  setStepNodeState,
  setViewing,
  upsertWorkspace,
} from '@qywork/store'
import { treeFs } from '@qywork/tools'
import { EventBus } from './bus.ts'
import { handleCommand } from './commands.ts'
import { compactConversation, resumeGoal, startRun, submitMessage } from './run-control.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

// ───────────────────────── 假 provider ─────────────────────────

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

const SSE_HEADERS = { 'content-type': 'text/event-stream' }

function usage() {
  return { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }
}

/** 一轮工具调用，默认只读取目录。 */
function toolTurn(callId: string, name = 'list_dir', args: object = { path: '.' }): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_tool' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: callId, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      delta: JSON.stringify(args),
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    {
      type: 'response.completed',
      response: { id: 'resp_tool', status: 'completed', usage: usage() },
    },
  ])
}

/** 一轮以纯文本结束的响应。 */
function textTurn(text: string): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { id: 'resp_text', status: 'completed', usage: usage() },
    },
  ])
}

type Turn = (body: string) => Response | Promise<Response>

let script: Turn[] = []
let bodies: string[] = []

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    bodies.push(body)
    const next = script.shift()
    // 脚本耗尽时返回 401（`auth_failed`，立即终止且不重发）。理由与 goal-loop 测试相同：
    // 一条正常收尾的文本响应会使服务端继续发起下一轮，导致用例之间互相干扰。
    if (!next) return new Response('脚本已用完', { status: 401 })
    return next(body)
  },
})

const ok =
  (payload: string): Turn =>
  () =>
    new Response(payload, { headers: SSE_HEADERS })

/** 挂起当前一轮，直到用例主动放行，用于构造会话运行中的状态。 */
function gate(payload: string): { turn: Turn; release: () => void } {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const turn: Turn = async () => {
    await ready
    return new Response(payload, { headers: SSE_HEADERS })
  }
  return { turn, release }
}

describe('模拟接口放行', () => {
  test('请求到达前放行仍返回响应', async () => {
    const held = gate('ok')
    held.release()
    const response = await held.turn('')
    expect(await response.text()).toBe('ok')
  })

  test('请求到达后仍须等待放行', async () => {
    const held = gate('ok')
    let completed = false
    const pending = Promise.resolve(held.turn('')).then((response) => {
      completed = true
      return response
    })
    // 放行之前没有可等待的事件，留出一段时间确认没有提前返回。
    await Bun.sleep(10)
    expect(completed).toBe(false)
    held.release()
    const response = await pending
    expect(await response.text()).toBe('ok')
  })
})

// ───────────────────────── 装配 ─────────────────────────

let dir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let config: QyConfig
let workspaceId = ''
let events: EventEnvelope[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-followup-'))
  const dbPath = join(dir, 'followup.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  config = {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'deepseek-v4-flash': {} },
      },
    },
    mode: 'auto',
  }
  workspaceId = upsertWorkspace(store, dir, 'followup-ws').id
  bus.subscribe({
    id: 'test',
    origin: 'cli',
    conversations: null,
    send: (frame) => events.push(frame),
  })
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

function deps() {
  return { store, content, config, bus, runs, subagents }
}

/** 接收指令的假连接：只记录回执，不打开真实的 socket。 */
function socket(remoteClient = false) {
  const sent: Record<string, unknown>[] = []
  return {
    sent,
    ws: {
      data: { authed: true, id: 'c1', origin: 'cli', remoteClient },
      send: (raw: string) => sent.push(JSON.parse(raw)),
    } as never,
  }
}

function conversation(): ConversationId {
  script = []
  bodies = []
  events = []
  return createConversation(store, {
    workspaceId: workspaceId as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
  }).id
}

async function waitFor(what: (e: AgentEvent) => boolean, ms = 10_000): Promise<AgentEvent | null> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const hit = events.find((f) => what(f.event))
    if (hit) return hit.event
    await Bun.sleep(10)
  }
  return null
}

/**
 * 等待该会话空闲，且不会再自行发起下一轮。
 *
 * 收尾时关闭扩展后同步交接占位。目标自动继续异步发起，须同时检查自动继续标记。
 */
async function idle(cv: ConversationId): Promise<void> {
  await until(
    () => !runs.isBusy(cv) && runs.armedOf(cv) === null,
    '会话空闲且没有待发起的自动继续',
    10_000,
  )
}

/**
 * 只用于确认**没有**启动下一轮。是否发起在本轮占位释放、`session.dispose()` 之后判定，
 * 判定为不发起时没有任何事件，只能留出几个周期。
 */
async function settle(): Promise<void> {
  await Bun.sleep(160)
}

/** 请求 body 中发给模型的消息序列。前缀断言据此逐条比较。 */
function sentMessages(body: string): { role: string; content: unknown }[] {
  const parsed = JSON.parse(body) as { input?: { role?: string; content?: unknown }[] }
  return (parsed.input ?? []).map((m) => ({ role: m.role ?? '', content: m.content }))
}

// ───────────────────────── 用例 ─────────────────────────

describe('会话运行中发送消息', () => {
  test('安卓本机端口只随已核验的消息提供，远程插入和排队均不能继承 Python', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const held = gate(toolTurn('cross_device'))
    let executed = 0
    const mobilePython = {
      async run() {
        executed++
        return { exitCode: 0, stdout: 'isolated-result', stderr: '' }
      },
    }
    const send = (cv: ConversationId, remoteClient: boolean, content: string, steer = false) =>
      handleCommand(
        {
          type: 'message.send',
          clientRequestId: crypto.randomUUID(),
          conversationId: cv,
          content,
          entry: 'android',
          steer,
        },
        {
          ...deps(),
          ws: {
            data: {
              authed: true,
              origin: 'mobile',
              remoteClient,
              localAndroid: true,
              mobilePython,
            },
          } as never,
        },
      )
    const has = (index: number) =>
      JSON.parse(bodies[index]!).tools.some((tool: { name: string }) => tool.name === 'run_python')
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      const local = conversation()
      const invoke = toolTurn('python', 'run_python', { code: 'print(42)' })
      script = [ok(invoke), ok(textTurn('完成'))]
      await send(local, false, '本机脚本')
      await idle(local)
      expect(has(0)).toBe(true)
      expect(bodies[1]).toContain('isolated-result')
      expect(executed).toBe(1)
      const mixed = conversation()
      script = [held.turn, ok(invoke), ok(textTurn('结束')), ok(textTurn('排队结束'))]
      await send(mixed, false, '本机开始')
      await until(() => bodies.length === 1, '接口收到本机请求')
      await send(mixed, true, '远程调整', true)
      await send(mixed, true, '远程排队')
      held.release()
      await idle(mixed)
      expect(has(0)).toBe(true)
      expect(has(1)).toBe(false)
      expect(has(3)).toBe(false)
      expect(executed).toBe(1)

      // 最初由本机排队，但改由远端选择排队方式，不得保留原本机的解释器。
      const queued = conversation()
      const completing = gate(textTurn('当前任务结束'))
      script = [completing.turn, ok(textTurn('跟进结束'))]
      try {
        await send(queued, false, '本机等待')
        await until(() => bodies.length === 1, '等待排队')
        await send(queued, false, '本机消息', true)
        const item = runs.queueOf(queued)[0]!
        await handleCommand(
          { type: 'followup.steer', conversationId: queued, id: item.id, steer: false },
          { ...deps(), ws: socket(true).ws },
        )
      } finally {
        completing.release()
      }
      await idle(queued)
      expect(has(0)).toBe(true)
      expect(has(1)).toBe(false)
    } finally {
      held.release()
      Object.defineProperty(process, 'platform', platform)
    }
  })

  test('同一会话在多个入口投递，排队随消息，追问按注入顺序更新，回执不改变操作端', async () => {
    const cv = conversation()
    const held = gate(toolTurn('call_switch'))
    script = [held.turn, ok(textTurn('第一轮结束。')), ok(textTurn('下一轮结束。'))]
    const send = (content: string, entry: string | undefined, remote: boolean, steer = false) =>
      handleCommand(
        {
          type: 'message.send',
          clientRequestId: content,
          conversationId: cv,
          content,
          steer,
          entry,
          remote: !remote,
        } as never,
        { ...deps(), ws: socket(remote).ws },
      )
    try {
      await send('开始执行', 'ios-web', true)
      await waitFor((e) => e.type === 'run.started')
      await send('下一轮', 'android', true)
      await send('本机追问', 'desktop', false, true)
      await submitMessage(
        cv,
        { id: 'rc', content: '后台完成', origin: 'command', steer: true },
        deps(),
      )
      await send('旧版追问', undefined, true, true)
      await send('伪造来源', '假冒执行设备', true, true)
      expect(runs.queueOf(cv)[0]?.operator).toEqual({ entry: 'android', remote: true })
    } finally {
      held.release()
    }
    await idle(cv)
    expect(bodies).toHaveLength(3)
    const [first, follow, next] = bodies as [string, string, string]
    expect(first).toContain('操作端：iOS 网页（远程接入）')
    expect(first).toContain('权限模式：自动审批')
    expect(first).toContain('执行命令')
    expect(first).toContain('run_command')
    expect(first).not.toContain('执行端平台：iOS')
    expect(first).not.toContain('操作端：桌面')
    const diff = sentMessages(follow).slice(sentMessages(first).length)
    const text = JSON.stringify(diff)
    expect(text).toContain('本条消息的操作端：桌面客户端（本机接入）')
    expect(text).toContain('本条消息的操作端：未知（远程接入）')
    expect(text.match(/本条消息的操作端/g)).toHaveLength(2)
    expect(text).not.toContain('假冒执行设备')
    expect(text).not.toContain('操作端：Android')
    expect(next).toContain('操作端：Android 客户端（远程接入）')
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['开始执行', '下一轮'])
  }, 30_000)

  test('不拒绝，排入队列，且不写入磁盘', async () => {
    const cv = conversation()
    const held = gate(textTurn('第一轮做完了。'))
    script = [held.turn]
    const sock = socket()
    try {
      void startRun(cv, '第一句', undefined, deps())
      await waitFor((e) => e.type === 'run.started')

      await handleCommand(
        {
          type: 'message.send',
          clientRequestId: 'req-1',
          conversationId: cv,
          content: '排着的那一句',
        } as never,
        { ...deps(), ws: sock.ws },
      )

      // 未拒绝：既没有 run.error，也没有指令回执。
      expect(sock.sent).toEqual([])
      expect(events.some((f) => f.event.type === 'run.error')).toBe(false)
      expect(runs.queueOf(cv).map((f) => f.content)).toEqual(['排着的那一句'])
      // 队列不落盘：账本中只有发起本轮的消息。
      expect(listMessages(store, cv).map((m) => m.content)).toEqual(['第一句'])
      // 队列卡片唯一的实时来源。
      expect(events.some((f) => f.event.type === 'queue.changed')).toBe(true)
    } finally {
      held.release()
      await idle(cv)
    }
  }, 20_000)

  test('断线后原指令重发：准备、执行和完成之后均不再次入队或启动', async () => {
    const cv = conversation()
    const held = gate(toolTurn('call_once'))
    script = [held.turn, ok(textTurn('已完成。'))]
    const command = {
      type: 'message.send',
      conversationId: cv,
      clientRequestId: 'same-message',
      content: '只列一次目录',
    } as const
    const send = () => handleCommand(command, { ...deps(), ws: socket().ws })
    try {
      await Promise.all([send(), send()])
      await until(() => bodies.length === 1, '第一笔已送达')
      await send()
      expect(runs.queueOf(cv)).toEqual([])
    } finally {
      held.release()
      await idle(cv)
    }
    await send()
    await idle(cv)
    expect(listRuns(store, cv)).toHaveLength(1)
    expect(bodies).toHaveLength(2)
    expect(events.filter((e) => e.event.type === 'tool.finished')).toHaveLength(1)
    expect(events.filter((e) => e.event.type === 'run.error')).toEqual([])
  })

  test('调整方向的消息已注入后重发：不重复送入模型', async () => {
    const cv = conversation()
    const first = gate(toolTurn('call_once'))
    const second = gate(textTurn('完成。'))
    script = [first.turn, second.turn, ok(textTurn('重复。'))]
    const command = {
      type: 'message.send',
      conversationId: cv,
      clientRequestId: 'same-steer',
      content: '只列一次',
      steer: true,
    } as const
    const send = () => handleCommand(command, { ...deps(), ws: socket().ws })
    try {
      await startRun(cv, '看看目录', undefined, deps())
      await until(() => bodies.length === 1, '第一笔已送达')
      await send()
      first.release()
      await until(() => bodies.length === 2, '跟进已经送达')
      await send()
    } finally {
      first.release()
      second.release()
      await idle(cv)
    }
    expect(bodies).toHaveLength(2)
    await send()
    await idle(cv)
    expect(bodies).toHaveLength(2)
    expect(listRuns(store, cv)).toHaveLength(1)
    expect(events.filter((e) => e.event.type === 'message.injected')).toHaveLength(1)
    expect(bodies[1]).not.toContain('same-steer')
  })

  test('相同正文使用新编号、不同会话使用相同编号均正常发起', async () => {
    const cv = conversation()
    const other = conversation()
    script = [ok(textTurn('一')), ok(textTurn('二')), ok(textTurn('三'))]
    for (const [conversationId, clientRequestId] of [
      [cv, 'a'],
      [cv, 'b'],
      [other, 'a'],
    ] as const) {
      await handleCommand(
        { type: 'message.send', conversationId, clientRequestId, content: '继续' },
        { ...deps(), ws: socket().ws },
      )
      await idle(conversationId)
    }
    expect(bodies).toHaveLength(3)
    expect(listRuns(store, cv)).toHaveLength(2)
    expect(listRuns(store, other)).toHaveLength(1)
  })

  test('同一个 clientRequestId 重发不会产生两条排队条目', async () => {
    const cv = conversation()
    const held = gate(textTurn('好了。'))
    script = [held.turn]
    const sock = socket()
    try {
      void startRun(cv, '第一句', undefined, deps())
      await waitFor((e) => e.type === 'run.started')
      const cmd = {
        type: 'message.send',
        clientRequestId: 'same-key',
        conversationId: cv,
        content: '只该有一条',
      } as never
      await handleCommand(cmd, { ...deps(), ws: sock.ws })
      await handleCommand(cmd, { ...deps(), ws: sock.ws })
      expect(runs.queueOf(cv)).toHaveLength(1)
    } finally {
      held.release()
      await idle(cv)
    }
  }, 20_000)
})

describe('子会话不接受直接消息', () => {
  test('向 workflow 创建的子会话发送消息被拒绝，不入队也不发起新一轮', async () => {
    const parent = conversation()
    const child = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      source: 'temp',
      sourceRef: 'ad-hoc',
      parentConversationId: parent,
    }).id
    const sock = socket()
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-child',
        conversationId: child,
        content: '直接说一句',
      } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent.at(-1)).toMatchObject({
      type: 'command.rejected',
      reason: 'conflict',
      clientRequestId: 'req-child',
    })
    expect(runs.queueOf(child)).toEqual([])
    expect(runs.isBusy(child)).toBe(false)
    expect(listRuns(store, child)).toEqual([])
    expect(listMessages(store, child)).toEqual([])
  })

  /** 空闲时 `followup.steer` 取出条目并发起一轮，与 `message.send` 使用同一项检查。 */
  test('子会话空闲时把排队消息改为立即发送被拒绝，条目留在队列中、不发起新一轮', async () => {
    const parent = conversation()
    const child = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      source: 'temp',
      sourceRef: 'ad-hoc',
      parentConversationId: parent,
    }).id
    runs.enqueue(child, { id: 'req-child-q', content: '排队的一句', steer: false })
    const sock = socket()
    await handleCommand(
      { type: 'followup.steer', conversationId: child, id: 'req-child-q', steer: true } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent.at(-1)).toMatchObject({
      type: 'command.rejected',
      command: 'followup.steer',
      reason: 'conflict',
    })
    expect(runs.queueOf(child).map((f) => f.id)).toEqual(['req-child-q'])
    expect(runs.isBusy(child)).toBe(false)
    expect(listRuns(store, child)).toEqual([])
    expect(listMessages(store, child)).toEqual([])
    runs.removeFollowUp(child, 'req-child-q')
  })
})

describe('操作端与执行设备', () => {
  test('安卓操作电脑沿用电脑已有的权限，降权后的追问更新说明，拒绝后续投递', async () => {
    const cv = conversation()
    setConversationMode(store, cv, 'full')
    const held = gate(toolTurn('access'))
    script = [held.turn, ok(textTurn('结束。'))]
    const remote = { data: { authed: true, remoteClient: true } }
    const send = (content: string) =>
      handleCommand(
        {
          type: 'message.send',
          conversationId: cv,
          clientRequestId: content,
          content,
          entry: 'android',
          steer: true,
        },
        { ...deps(), ws: remote as never },
      )
    try {
      await send('查看当前项目')
      await until(() => bodies.length === 1, '等待第一轮请求')
      setConversationMode(store, cv, 'auto')
      await send('继续查看')
      remote.data.authed = false
      await send('拒绝投递')
    } finally {
      held.release()
    }
    await idle(cv)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain('操作端：Android 客户端（远程接入）')
    expect(bodies[0]).toContain('权限模式：完全访问')
    expect(bodies[0]).toContain('run_command')
    expect(bodies[0]).not.toContain('当前项目位于应用私有目录')
    const extra = JSON.stringify(sentMessages(bodies[1]!).slice(sentMessages(bodies[0]!).length))
    expect(extra.includes('权限模式：自动审批')).toBe(true)
    expect(extra).not.toContain('拒绝投递')
  }, 30_000)

  test('电脑操作安卓授权目录：只报原件、实际注册的工具和有效权限；撤权不换项目', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const id = 'f'.repeat(64)
    const root = treeFs.root(id)
    const project = upsertWorkspace(store, root, '原件目录')
    // 内部目录存在同名项目说明时仍只读取原目录。
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'CLAUDE.md'), '内部副本')
    const stat = spyOn(treeFs, 'stat').mockResolvedValue({
      name: project.name,
      kind: 'dir',
      size: 0,
      mtimeMs: 0,
    })
    const read = spyOn(treeFs, 'read').mockImplementation(async (path) => {
      if (path === join(root, 'AGENTS.md')) return Buffer.from('甲\n乙\n')
      if (path === join(root, '.agents', 'mcp.json')) return Buffer.from('{"mcpServers":{}}')
      throw new Error('不存在')
    })
    const cv = createConversation(store, {
      workspaceId: project.id,
      mode: 'full',
      provider: 'fake',
      model: 'deepseek-v4-flash',
    }).id
    const send = async (content: string) => {
      await handleCommand(
        {
          type: 'message.send',
          entry: 'desktop',
          clientRequestId: content,
          conversationId: cv,
          content,
        },
        { ...deps(), ws: socket(true).ws },
      )
      await idle(cv)
    }
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      bodies = []
      events = []
      script = [ok(textTurn('已核实。'))]
      await send('查看目录说明')
      expect(bodies).toHaveLength(1)
      const body = bodies[0]!
      expect(body).toContain('操作端：桌面客户端（远程接入）')
      expect(body).toContain('执行端平台：Android')
      expect(body).toContain('系统授权的原目录「原件目录」')
      expect(body).toContain('AGENTS.md（2 行）')
      expect(body).not.toContain('CLAUDE.md')
      expect(body).not.toContain(id)
      expect(body).toContain('执行端可用能力包括：读取文件、写入文件')
      expect(body).toContain('制作 Office 文档')
      for (const name of ['read_git', 'write_office', 'write_mcp_server'])
        expect(body).toContain(name)
      for (const name of [
        '完全访问',
        'Python',
        '桌面安装',
        'run_command',
        'desktop_windows',
        'install_plugin',
        'view_office',
        'export_office_pdf',
      ]) {
        expect(body, name).not.toContain(name)
      }
      expect(new Set(read.mock.calls.map(([path]) => path))).toEqual(
        new Set([
          join(root, 'AGENTS.md'),
          join(root, 'CLAUDE.md'),
          join(root, '.agents', 'mcp.json'),
        ]),
      )
      expect(getWorkspace(store, project.id)?.name).toBe(project.name)
      stat.mockRejectedValue(new Error('授权已撤销'))
      await send('失去授权后的消息')
      expect(
        events.some(
          ({ event }) => event.type === 'run.error' && event.message.includes('授权文件夹不可用'),
        ),
      ).toBe(true)
      stat.mockResolvedValue({ name: project.name, kind: 'dir', size: 0, mtimeMs: 0 })
      removeWorkspace(store, project.id)
      await send('项目已移除')
      expect(getWorkspace(store, project.id, 'listed')).toBeNull()
      expect(bodies).toHaveLength(1)
    } finally {
      stat.mockRestore()
      read.mockRestore()
      Object.defineProperty(process, 'platform', platform)
    }
  }, 30_000)
})

describe('收尾之后发起下一轮', () => {
  test('正常收尾后自动发起下一轮，正文即排队中的消息', async () => {
    const cv = conversation()
    const held = gate(textTurn('第一轮做完了。'))
    script = [held.turn, ok(textTurn('第二轮也做完了。'))]
    const sock = socket()
    void startRun(cv, '第一句', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-q',
        conversationId: cv,
        content: '跑完再说这句',
      } as never,
      { ...deps(), ws: sock.ws },
    )
    held.release()

    await idle(cv)
    // 两条消息、两轮，顺序与用户发送顺序一致。
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['第一句', '跑完再说这句'])
    expect(listRuns(store, cv)).toHaveLength(2)
    expect(runs.queueOf(cv)).toEqual([])

    // 取出该条的快照带上它，客户端据此在移除卡片的同一次处理中把它显示到会话流；
    // 该快照早于第二轮的 run.started，且取出之后没有再放回。
    const item = { id: 'req-q', content: '跑完再说这句', steer: false }
    const frames = events.map((f) => f.event)
    expect(frames.filter((e) => e.type === 'queue.changed')).toEqual([
      { type: 'queue.changed', conversationId: cv, queue: [item] },
      { type: 'queue.changed', conversationId: cv, queue: [], started: item },
    ])
    const startedAt = frames.findIndex((e) => e.type === 'queue.changed' && 'started' in e)
    const secondRun = frames.findLastIndex((e) => e.type === 'run.started')
    expect(startedAt).toBeLessThan(secondRun)
    const summaries = frames.flatMap((e) =>
      e.type === 'conversation.busy' && e.result ? [e.result.title] : [],
    )
    expect(summaries).toEqual([item.content])
    expect(latestUserPrompt(store, cv)).toBe(item.content)
  }, 30_000)

  test('中断收尾时不发起下一轮，条目留在队列且去向复位', async () => {
    const cv = conversation()
    const held = gate(textTurn('不会用到。'))
    script = [held.turn]
    const sock = socket()
    void startRun(cv, '第一句', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-s',
        conversationId: cv,
        content: '想插一句',
        steer: true,
      } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(runs.queueOf(cv)[0]?.steer).toBe(true)

    runs.interruptConversation(cv)
    held.release()
    await idle(cv)
    await settle()

    // 不自动发起下一轮。
    expect(listRuns(store, cv)).toHaveLength(1)
    // 条目仍在队列中，但「调整方向」只对标记时的那一轮有效，收尾时复位。
    expect(runs.queueOf(cv)).toHaveLength(1)
    expect(runs.queueOf(cv)[0]?.steer).toBe(false)
  }, 30_000)

  test('队列优先于目标自动继续，但目标的收尾处理照常执行', async () => {
    const cv = conversation()
    const seeded = createGoal(store, { conversationId: cv, objective: '把活干完' })
    if (!seeded.ok) throw new Error(seeded.message)
    const live = seeded.goal
    runs.arm(cv, { goalId: live.id, revision: live.revision })

    const held = gate(textTurn('这一轮完了。'))
    script = [held.turn, ok(textTurn('跟进那一轮也完了。'))]
    const sock = socket()
    void startRun(cv, '第一句', undefined, deps(), undefined, {
      kind: 'goal',
      arm: { goalId: live.id, revision: live.revision },
    })
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-p',
        conversationId: cv,
        content: '人插的这一句',
      } as never,
      { ...deps(), ws: sock.ws },
    )
    held.release()
    await idle(cv)

    // 发起的是队列中消息对应的一轮（用户消息优先），而不是目标自动继续的一轮。
    const messages = listMessages(store, cv).map((m) => m.content)
    expect(messages).toEqual(['第一句', '人插的这一句'])
    // 目标本身不受此次跳过影响：标记由该次 startRun 清除（用户消息优先）。
    expect(runs.armedOf(cv)).toBeNull()
    expect(currentGoal(store, cv)?.status).toBe('active')
  }, 30_000)
})

describe('注入当前一轮', () => {
  /**
   * 该功能最关键的断言：注入之后的请求必须由上一次请求的
   * 逐条前缀加新增条目构成。不成立说明注入位置错误，
   * 缓存前缀在该处中断，且不会产生任何报错。
   */
  test('在下一个 step 边界进入请求，且不破坏前缀', async () => {
    const cv = conversation()
    const held = gate(toolTurn('call_1'))
    script = [held.turn, ok(textTurn('按你说的改了。'))]
    const sock = socket()

    void startRun(cv, '先看看目录', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-i',
        conversationId: cv,
        content: '改主意了，只列文件名',
        steer: true,
      } as never,
      { ...deps(), ws: sock.ws },
    )
    held.release()
    await idle(cv)

    expect(bodies).toHaveLength(2)
    const first = sentMessages(bodies[0] ?? '')
    const second = sentMessages(bodies[1] ?? '')

    // 注入的消息进入了第二次请求。
    expect(JSON.stringify(second)).toContain('改主意了，只列文件名')
    expect(JSON.stringify(first)).not.toContain('改主意了')

    // run 上下文已与真实用户消息绑定；跟进消息只向 transcript 追加，已发送的消息不变。
    expect(second.slice(0, first.length)).toEqual(first)

    // 注入消息写入为一条 kind='user' 的 step，创建时即为终态。
    const run = listRuns(store, cv)[0]
    const injected = listSteps(store, run?.id ?? ('' as never)).filter((s) => s.kind === 'user')
    expect(injected).toHaveLength(1)
    expect(injected[0]?.content).toBe('改主意了，只列文件名')
    expect(injected[0]?.status).toBe('done')
    // 队列中不再有该条目，事件带有 stepId 与卡片 id。
    expect(runs.queueOf(cv)).toEqual([])
    const ev = events.find((f) => f.event.type === 'message.injected')?.event
    expect(ev && 'stepId' in ev && ev.stepId).toBe(injected[0]?.id)
    expect(ev && 'followUpId' in ev && ev.followUpId).toBe('req-i')
    const busy = events.flatMap(({ event }) => (event.type === 'conversation.busy' ? [event] : []))
    expect(busy.findLast((e) => e.busy)?.prompt).toBe('改主意了，只列文件名')
    expect(busy.at(-1)?.result?.title).toBe('改主意了，只列文件名')
    expect(latestUserPrompt(store, cv)).toBe('改主意了，只列文件名')
  }, 30_000)

  /**
   * 跨 run 结构一致：注入的消息在回放中必须仍位于两批工具之间，
   * 而不是排在整个 run 的全部步骤之后。
   *
   * 用例特意在注入之后再执行一批工具：只有这样才能区分两种设计。
   * 写入 `messages` 表时回放会把它移到最后（`buildHistory` 的骨架按 message id
   * 排序、每条消息之后附加整轮 steps），写入 steps 表才保持原位。
   */
  test('下一轮从账本投影回来后，仍位于两批工具之间', async () => {
    const cv = conversation()
    const held = gate(toolTurn('call_a'))
    script = [held.turn, ok(toolTurn('call_b')), ok(textTurn('好。'))]
    const sock = socket()

    void startRun(cv, '看看目录', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-h',
        conversationId: cv,
        content: '顺带说一句',
        steer: true,
      } as never,
      { ...deps(), ws: sock.ws },
    )
    held.release()
    await idle(cv)

    const history = await buildHistory(store, cv, null, async (text) => text)
    const at = (pred: (m: (typeof history)[number]) => boolean) => history.findIndex(pred)
    const injected = at((m) => m.role === 'user' && m.content === '顺带说一句')
    const firstTool = at((m) => m.role === 'tool' && m.toolCallId === 'call_a')
    const secondTool = at((m) => m.role === 'tool' && m.toolCallId === 'call_b')

    expect(injected).toBeGreaterThan(firstTool)
    expect(firstTool).toBeGreaterThanOrEqual(0)
    // 关键断言：注入消息位于第二批工具之前。若排在最后，说明写入了错误的表。
    expect(secondTool).toBeGreaterThan(injected)
  }, 30_000)

  test('末段正文输出时切换为调整方向，先在本轮注入，再发普通队列消息', async () => {
    const cv = conversation()
    const queued = '稍后检查文档'
    const steer = '请先补充日期'
    const sock = socket()
    const d = { ...deps(), ws: sock.ws }
    script = [ok(textTurn('原答复。')), ok(textTurn('已补充。')), ok(textTurn('已检查。'))]
    const unsubscribe = bus.subscribe({
      id: 'during-text',
      origin: 'cli',
      conversations: new Set([cv]),
      send({ event }) {
        if (event.type !== 'text.delta') return
        unsubscribe()
        for (const [id, content] of [
          ['q', queued],
          ['s', steer],
        ] as const) {
          void handleCommand(
            { type: 'message.send', conversationId: cv, clientRequestId: id, content },
            d,
          )
        }
        void handleCommand({ type: 'followup.steer', conversationId: cv, id: 's', steer: true }, d)
      },
    })
    await startRun(cv, '第一句', undefined, d)
    await idle(cv)

    expect(sock.sent).toEqual([])
    expect(bodies).toHaveLength(3)
    expect(bodies[1]?.includes(queued)).toBe(false)
    expect(bodies[1]?.split(steer).length).toBe(2)
    expect(bodies[2]?.includes(queued)).toBe(true)
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['第一句', queued])
    const first = listRuns(store, cv)[0]!
    expect(
      listSteps(store, first.id)
        .filter((s) => s.kind === 'user')
        .map((s) => s.content),
    ).toEqual([steer])
    expect(
      events.flatMap(({ event }) => (event.type === 'message.injected' ? [event.followUpId] : [])),
    ).toEqual(['s'])
    expect(runs.queueOf(cv)).toEqual([])
  }, 30_000)

  test('等待用户回复的终态刚发出时，用户消息不滞留在队列中', async () => {
    const cv = conversation()
    const reply = '资料已补齐，请继续'
    script = [
      ok(
        toolTurn('block', 'write_todos', {
          todos: [
            { content: '核对资料', status: 'blocked', blocker: 'user_only', need: '补充资料' },
          ],
        }),
      ),
      ok(textTurn('请补充资料。')),
      ok(textTurn('已收到。')),
    ]
    const unsubscribe = bus.subscribe({
      id: 'on-finish',
      origin: 'cli',
      conversations: new Set([cv]),
      send({ event }) {
        if (event.type !== 'run.finished') return
        unsubscribe()
        void submitMessage(cv, { id: 'reply', content: reply, steer: true }, deps())
      },
    })
    await startRun(cv, '请核对资料', undefined, deps())
    await idle(cv)
    expect(listRuns(store, cv)[0]?.stopReason).toBe('awaiting_user')
    expect(runs.queueOf(cv)).toEqual([])
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['请核对资料', reply])
    expect(bodies).toHaveLength(3)
    expect(bodies[2]?.split(reply)).toHaveLength(2)
  }, 30_000)

  test('上一轮刚释放时直接发送，开始事件带回对应的请求标识', async () => {
    const cv = conversation()
    script = [ok(textTurn('第一句答复。')), ok(textTurn('补充答复。'))]
    await startRun(cv, '第一句', undefined, deps())
    await idle(cv)
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'late',
        conversationId: cv,
        content: '再补充',
        steer: true,
      },
      { ...deps(), ws: socket().ws },
    )
    await idle(cv)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]?.split('再补充').length).toBe(2)
    expect(events.map((f) => f.event).findLast((e) => e.type === 'run.started')).toMatchObject({
      clientRequestId: 'late',
    })
  }, 30_000)
})

/**
 * 原始失败形状（会话 cv_0mvzff0980000upz5o4）：用户在一轮进行中把视频模型更换为新型号，随后注入「换这个模型」，
 * 而本轮快照中没有该型号；用户说「这个画布」时上下文中也没有界面打开的文件。模型两次改用电脑控制读取 qywork 自身窗口。
 */
describe('注入时告知已变化的上下文', () => {
  const VIDEO = 'fake-video'
  /** 请求中一条消息的正文文本；函数调用等条目没有正文，返回空串。 */
  const text = (m: { content: unknown } | undefined) => JSON.stringify(m?.content ?? '')
  const send = (
    cv: ConversationId,
    id: string,
    text: string,
    extra: Record<string, unknown>,
    sock: ReturnType<typeof socket>,
  ) =>
    handleCommand(
      {
        type: 'message.send',
        clientRequestId: id,
        conversationId: cv,
        content: text,
        ...extra,
      } as never,
      { ...deps(), ws: sock.ws },
    )

  test('一轮进行中修改了生成模型：注入的消息之后附上当前清单，只告知一次，下一轮投影后仍在原位', async () => {
    config.providers[VIDEO] = {
      kind: 'openai_chat_completions',
      apiKey: 'sk-video',
      baseUrl: 'http://127.0.0.1:9/v1',
      models: {},
      media: { 'bb-2.5-old': { kind: 'openai_videos' } },
    }
    try {
      const cv = conversation()
      const held = gate(toolTurn('call_m1'))
      const second = gate(toolTurn('call_m2'))
      script = [held.turn, second.turn, ok(textTurn('已换。'))]
      const sock = socket()

      await send(cv, 'req-m0', '批量生成这个画布', {}, sock)
      await waitFor((e) => e.type === 'run.started')
      // 用户在设置中更换了视频模型。
      config.providers[VIDEO] = {
        ...config.providers[VIDEO],
        media: { 'HC-Seedance-2.5-720p': { kind: 'openai_videos' } },
      }
      await send(cv, 'req-m1', '换这个模型', { steer: true }, sock)
      held.release()
      await waitFor((e) => e.type === 'message.injected')
      await send(cv, 'req-m2', '直接安排生成', { steer: true }, sock)
      second.release()
      await idle(cv)

      const first = JSON.stringify(sentMessages(bodies[0] ?? ''))
      expect(first).toContain('视频：1 个')
      expect(first).toContain('generate_video')
      expect(first).not.toContain('bb-2.5-old')
      expect(first).not.toContain('HC-Seedance-2.5-720p')
      const after = sentMessages(bodies[1] ?? '')
      const at = after.findIndex((m) => text(m).includes('换这个模型'))
      expect(at).toBeGreaterThan(0)
      const fact = text(after[at + 1])
      expect(fact).toContain('本轮进行中配置已更改')
      expect(fact).toContain('HC-Seedance-2.5-720p')
      expect(fact).not.toContain('bb-2.5-old')
      // 第二条跟进消息到达时配置未再变化，不重复附上。
      const last = JSON.stringify(sentMessages(bodies[2] ?? ''))
      expect(last.split('本轮进行中配置已更改').length - 1).toBe(1)

      const history = await buildHistory(store, cv, null, async (text) => text)
      const injected = history.findIndex((m) => m.role === 'user' && m.content === '换这个模型')
      expect(JSON.stringify(history[injected + 1]?.content)).toContain('HC-Seedance-2.5-720p')
    } finally {
      delete config.providers[VIDEO]
    }
  }, 30_000)

  test('临时查看另一部作品后继续生成：传给模型的任务和素材保持不变，显式查询才返回另一画布', async () => {
    const cv = conversation()
    const sock = socket()
    const current = '时间有纹.canvas.json'
    const other = '一寸日影.canvas.json'
    const inputs = Array.from({ length: 24 }, (_, i) => `时间有纹/原画${i + 1}.png`)
    appendMessage(store, {
      conversationId: cv,
      role: 'user',
      content: `使用 ${current}，每三张原画生成一段视频：${inputs.join('、')}`,
    })
    setViewing(store, cv, other)
    script = [ok(textTurn('正在制作。'))]
    await send(
      cv,
      'continue',
      '继续生成视频',
      { viewing: { path: other, source: 'visible' } },
      sock,
    )
    await idle(cv)
    const first = JSON.stringify(sentMessages(bodies[0]!))
    expect(first).toContain(current)
    for (const input of inputs) expect(first).toContain(input)
    expect(first).not.toContain(other)
    script = [ok(toolTurn('ref', 'get_viewing', {})), ok(textTurn('已找到参考画布。'))]
    await send(
      cv,
      'reference',
      '仅参考右边画布的风格',
      { viewing: { path: other, source: 'visible' } },
      sock,
    )
    await idle(cv)
    expect(bodies[1]).not.toContain(other)
    expect(bodies[2]).toContain(other)
    expect(bodies[2]).toContain(current)
    const history = await buildHistory(store, cv, null, async (text) => text)
    expect(history.filter((m) => JSON.stringify(m).includes(other)).map((m) => m.role)).toEqual([
      'tool',
    ])
  }, 30000)

  test('同项目两会话：未查询不发送路径，按需查询只返回本会话发送时的文件', async () => {
    const other = conversation()
    const cv = conversation()
    const sock = socket()
    setViewing(store, cv, '甲.canvas.json')
    setViewing(store, other, '乙.canvas.json')
    const held = gate(toolTurn('v0', 'get_viewing', {}))
    script = [held.turn, ok(textTurn('已查看。'))]
    await send(cv, 'req-v0', '这个画布叫什么？', {}, sock)
    await waitFor((e) => e.type === 'run.started')
    setViewing(store, cv, '丙.canvas.json')
    held.release()
    await idle(cv)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain('get_viewing')
    expect(bodies[0]).not.toContain('甲.canvas.json')
    expect(bodies[1]).toContain('甲.canvas.json')
    expect(bodies[1]).toContain('recent')
    for (const body of bodies) {
      expect(body).not.toContain('乙.canvas.json')
      expect(body).not.toContain('丙.canvas.json')
      expect(body).not.toContain('界面右侧面板当前打开')
    }
  }, 30000)

  test('执行中追加消息只更新查询快照，当前显示优先于最近记录，未查询时历史不含路径', async () => {
    const cv = conversation()
    const sock = socket()
    const held = gate(toolTurn('v1'))
    script = [held.turn, ok(toolTurn('v2', 'get_viewing', {})), ok(textTurn('已查看。'))]
    await send(
      cv,
      'v1',
      '继续制作之前的视频',
      { viewing: { path: '甲.canvas.json', source: 'visible' } },
      sock,
    )
    await waitFor((e) => e.type === 'run.started')
    setViewing(store, cv, '丙.canvas.json')
    await send(
      cv,
      'v2',
      '查看右侧文件',
      { steer: true, viewing: { path: '乙.canvas.json', source: 'visible' } },
      sock,
    )
    held.release()
    await idle(cv)
    expect(bodies).toHaveLength(3)
    expect(bodies[1]).toContain('查看右侧文件')
    expect(bodies[1]).not.toContain('乙.canvas.json')
    expect(bodies[2]).toContain('乙.canvas.json')
    expect(bodies[2]).toContain('visible')
    expect(bodies[2]).not.toContain('丙.canvas.json')
    const history = await buildHistory(store, cv, null, async (text) => text)
    expect(JSON.stringify(history)).not.toContain('甲.canvas.json')
    expect(JSON.stringify(history.filter((m) => m.role !== 'tool'))).not.toContain('乙.canvas.json')
  }, 30000)

  test('手机收起后连续追加两条消息，各自查询发送时记录，不取其他端的最近文件', async () => {
    const cv = conversation()
    const sock = socket()
    const held = gate(toolTurn('start'))
    script = [
      held.turn,
      ok(toolTurn('last', 'get_viewing', {})),
      ok(toolTurn('prior', 'get_viewing', { previous: 1 })),
      ok(textTurn('已对照。')),
    ]
    await send(cv, 'start', '对照素材', {}, sock)
    await waitFor((e) => e.type === 'run.started')
    setViewing(store, cv, '电脑.canvas.json')
    await send(
      cv,
      'mobile1',
      '先看这个画布',
      { steer: true, viewing: { path: '手机甲.canvas.json', source: 'recent' } },
      sock,
    )
    await send(
      cv,
      'mobile2',
      '和这个画布对比',
      { steer: true, viewing: { path: '手机乙.canvas.json', source: 'recent' } },
      sock,
    )
    held.release()
    await idle(cv)
    expect(bodies).toHaveLength(4)
    expect(bodies[1]).not.toContain('手机甲.canvas.json')
    expect(bodies[1]).not.toContain('手机乙.canvas.json')
    expect(bodies[2]).toContain('手机乙.canvas.json')
    expect(bodies[2]).toContain('recent')
    expect(bodies[2]).not.toContain('手机甲.canvas.json')
    expect(bodies[3]).toContain('手机甲.canvas.json')
    expect(bodies.join('')).not.toContain('电脑.canvas.json')
  }, 30000)

  test('没有面板文件时不沿用旧记录，也不从同项目其他会话读取', async () => {
    const other = conversation(),
      cv = conversation()
    setViewing(store, other, '乙.canvas.json')
    setViewing(store, cv, '旧.txt')
    script = [ok(toolTurn('none', 'get_viewing', {})), ok(textTurn('没有。'))]
    await send(cv, 'none', '面板里有什么？', { viewing: null }, socket())
    await idle(cv)
    expect(bodies[1]).toContain('没有可供查询的面板文件')
    expect(bodies[1]).not.toContain('旧.txt')
    expect(bodies[1]).not.toContain('乙.canvas.json')
  }, 30000)
})

describe('队列卡片上的两个操作', () => {
  test('翻转去向；会话空闲时同一条指令立即发起一轮', async () => {
    const cv = conversation()
    const held = gate(textTurn('第一轮完。'))
    script = [held.turn, ok(textTurn('被点发送那一轮。'))]
    const sock = socket()

    void startRun(cv, '第一句', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-t',
        conversationId: cv,
        content: '待定的一句',
      } as never,
      { ...deps(), ws: sock.ws },
    )
    // 运行中：翻转去向，条目仍留在队列中。
    await handleCommand(
      { type: 'followup.steer', conversationId: cv, id: 'req-t', steer: true } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(runs.queueOf(cv)[0]?.steer).toBe(true)

    // 中断当前一轮，使会话空闲且不发起下一轮。
    runs.interruptConversation(cv)
    held.release()
    await idle(cv)
    expect(runs.queueOf(cv)).toHaveLength(1)

    // 空闲时：同一条指令的语义变为「立即发送」，取出该条的快照带上它。
    await handleCommand(
      { type: 'followup.steer', conversationId: cv, id: 'req-t', steer: true } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(events.map((f) => f.event).findLast((e) => e.type === 'queue.changed')).toEqual({
      type: 'queue.changed',
      conversationId: cv,
      queue: [],
      // 中断收尾时去向已复位为「加入队列」。
      started: { id: 'req-t', content: '待定的一句', steer: false },
    })
    await idle(cv)
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['第一句', '待定的一句'])
    expect(runs.queueOf(cv)).toEqual([])
  }, 30_000)

  /**
   * 父轮出错后到达的回执不自行发起一轮，留在队列中；用户点击「发送」是用户的操作，
   * 立即发起一轮，条目不得再次放回队列。
   */
  test('父轮出错后排队的回执，空闲时点击发送立即发起一轮', async () => {
    const cv = conversation()
    const sock = socket()
    const receipt = '[子 agent 回执] 临时 编剧 已返回'

    // 脚本为空：父轮的请求得到 401，本轮以 `provider_error` 结束。
    await startRun(cv, '先派个活', undefined, deps())
    await idle(cv)
    expect(listRuns(store, cv).at(-1)?.stopReason).toBe('provider_error')

    await submitMessage(
      cv,
      { id: 'rc_click', content: receipt, steer: true, origin: 'subagent' },
      deps(),
    )
    await settle()
    expect(runs.queueOf(cv).map((f) => f.id)).toEqual(['rc_click'])

    // 卡片按钮发送的是翻转后的去向：回执的 `steer` 为 true，点击时发出 false。
    script = [ok(textTurn('收到回执。'))]
    await handleCommand(
      { type: 'followup.steer', conversationId: cv, id: 'rc_click', steer: false } as never,
      { ...deps(), ws: sock.ws },
    )
    await idle(cv)

    expect(runs.queueOf(cv)).toEqual([])
    expect(listRuns(store, cv).map((r) => r.stopReason)).toEqual(['provider_error', 'completed'])
    expect(bodies.at(-1)).toContain(receipt)
    expect(listMessages(store, cv).at(-1)?.origin).toBe('subagent')
  }, 30_000)

  test('已删除的条目既不注入也不发起下一轮；无法删除时如实拒绝', async () => {
    const cv = conversation()
    const held = gate(textTurn('第一轮完。'))
    script = [held.turn]
    const sock = socket()

    void startRun(cv, '第一句', undefined, deps())
    await waitFor((e) => e.type === 'run.started')
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-d',
        conversationId: cv,
        content: '要被删的一句',
      } as never,
      { ...deps(), ws: sock.ws },
    )
    await handleCommand({ type: 'followup.drop', conversationId: cv, id: 'req-d' } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(runs.queueOf(cv)).toEqual([])

    // 再次删除：明确拒绝，不静默成功，否则「点击删除后卡片仍在」与
    // 「服务端未收到」在界面上无法区分。
    await handleCommand({ type: 'followup.drop', conversationId: cv, id: 'req-d' } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(sock.sent.at(-1)).toMatchObject({ type: 'command.rejected', reason: 'conflict' })

    held.release()
    await idle(cv)
    await settle()
    // 删除之后不应有第二轮。
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['第一句'])
  }, 30_000)
})

/**
 * 子 agent 的回执与用户发送的消息经由同一个函数（`submitMessage`）：忙时排入队列，在下一个
 * step 边界注入；空闲时立即发起一轮。两处各自实现时，「判定忙闲与发起新一轮在同一个同步块中」
 * 这一约束需要维护两次，而遗漏的一处不会报错。
 */
describe('回执进入同一条队列', () => {
  const receipt = (id: string, content: string) => ({
    id,
    content,
    steer: true,
    origin: 'subagent' as const,
  })

  test('有 run 运行时：排入队列，在下一个 step 边界注入，来源随 step 落盘', async () => {
    const cv = conversation()
    const held = gate(toolTurn('call_receipt'))
    script = [held.turn, ok(textTurn('看到回执了。'))]
    void startRun(cv, '先派个活', undefined, deps())
    await waitFor((e) => e.type === 'run.started')

    await submitMessage(cv, receipt('rc_1', '[子 agent 回执] 临时 查资料 已返回'), deps())
    expect(runs.queueOf(cv).map((f) => f.origin)).toEqual(['subagent'])
    held.release()

    const injected = await waitFor((e) => e.type === 'message.injected')
    expect(injected?.type === 'message.injected' && injected.content).toContain('子 agent 回执')
    // 事件与落库的值一致：界面据此决定渲染为回执行还是气泡。两侧不一致时，
    // 同一条消息实时渲染为气泡，刷新后变为回执行。
    expect(injected?.type === 'message.injected' && injected.origin).toBe('subagent')
    await idle(cv)

    const step = listRuns(store, cv)
      .flatMap((r) => listSteps(store, r.id))
      .find((s) => s.kind === 'user')
    expect(step?.payload).toMatchObject({ kind: 'user', origin: 'subagent' })
    // 回执不是用户发言：它不应在 messages 表中新增一行。
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['先派个活'])
    expect(latestUserPrompt(store, cv)).toBe('先派个活')
  }, 30_000)

  test('会话空闲：立即发起一轮，消息行记录来源', async () => {
    const cv = conversation()
    script = [ok(textTurn('收到回执，接着做。'))]

    await submitMessage(cv, receipt('rc_2', '[子 agent 回执] 临时 查资料 已返回'), deps())
    await idle(cv)

    expect(listRuns(store, cv)).toHaveLength(1)
    const rows = listMessages(store, cv)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.origin).toBe('subagent')
    expect(runs.queueOf(cv)).toEqual([])
    // 发起事件同样带来源：本轮正文只经由该事件到达界面，缺少来源时会实时渲染为用户气泡。
    const started = await waitFor((e) => e.type === 'run.started')
    expect(started?.type === 'run.started' && started.userMessage?.origin).toBe('subagent')
  }, 30_000)

  /**
   * 回执不是用户的操作：它发起的一轮不能清除目标的自动继续标记，
   * 否则循环最多再执行一轮就会中途停止。
   */
  test('回执发起的一轮不清除目标的自动继续标记', async () => {
    const cv = conversation()
    // 用 gate 阻塞当前一轮：标记必须在本轮仍在运行时检查，收尾之后由目标自身的收尾逻辑裁决。
    const held = gate(textTurn('收到回执。'))
    script = [held.turn]
    const seeded = createGoal(store, { conversationId: cv, objective: '把这件事做完' })
    if (!seeded.ok) throw new Error(seeded.message)
    runs.arm(cv, { goalId: seeded.goal.id, revision: seeded.goal.revision })

    await submitMessage(cv, receipt('rc_3', '[子 agent 回执] 临时 查资料 已返回'), deps())
    await waitFor((e) => e.type === 'run.started')
    expect(runs.armedOf(cv)).not.toBeNull()

    // 改为用户发送消息：用户发言后，已排队的自动继续即作废。
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-human',
        conversationId: cv,
        content: '人插的这一句',
        steer: false,
      } as never,
      { ...deps(), ws: socket().ws },
    )
    held.release()
    await idle(cv)
    expect(runs.armedOf(cv)).toBeNull()
  }, 30_000)
})

/**
 * 停止按会话全部停止：本轮、已派发的子 agent，以及图上尚未派发的节点。
 * 遗漏任何一类的结果相同：界面上该会话仍显示运行中，而用户已经点击过停止。
 */
describe('按会话停止', () => {
  test('run 与子 agent 一并停止，其余未进入终态的节点标记为中断', async () => {
    const cv = conversation()
    const held = gate(textTurn('不会用到。'))
    script = [held.turn]
    const sock = socket()
    void startRun(cv, '先跑起来', undefined, deps())
    const started = await waitFor((e) => e.type === 'run.started')
    const runId = started?.type === 'run.started' ? started.runId : ''
    const step = appendStep(store, {
      runId: runId as never,
      seq: 99,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'call_stop',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    setStepNodeState(store, step.id, 'slow', { phase: 'working', label: '慢' })
    setStepNodeState(store, step.id, 'child', {
      phase: 'working',
      label: '子',
      subagentId: 'cv_child' as never,
    })
    const controller = new AbortController()
    subagents.add(cv, 'cv_child', { name: '慢', kind: 'temp', controller })

    await handleCommand({ type: 'conversation.interrupt', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })

    // 任何一类都不得遗漏；也不得发送拒绝回执，因为该指令确实执行了停止。
    expect(sock.sent).toEqual([])
    expect(controller.signal.aborted).toBe(true)
    const nodes = (
      listSteps(store, runId as never).find((s) => s.id === step.id)?.payload as {
        nodes?: Record<string, { phase: string }>
      }
    ).nodes
    expect(nodes?.slow?.phase).toBe('interrupted')
    // 刚停止的子 agent 仍在退出，其节点由完成回调写入终态；在此写为中断时，此期间的修订会再次派发它。
    expect(nodes?.child?.phase).toBe('working')
    expect(events.some((f) => f.event.type === 'team.member')).toBe(true)
    held.release()
    subagents.remove(cv, 'cv_child', controller)
    await idle(cv)
  }, 30_000)

  test('只有子 agent 运行时同样能停止，不拒绝', async () => {
    const cv = conversation()
    const sock = socket()
    const controller = new AbortController()
    subagents.add(cv, 'cv_only', { name: '慢', kind: 'temp', controller })

    await handleCommand({ type: 'conversation.interrupt', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(controller.signal.aborted).toBe(true)
    expect(sock.sent).toEqual([])
    subagents.remove(cv, 'cv_only', controller)
  })

  test('没有任何任务运行时如实拒绝', async () => {
    const cv = conversation()
    const sock = socket()
    await handleCommand({ type: 'conversation.interrupt', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(sock.sent[0]).toMatchObject({ type: 'command.rejected', reason: 'conflict' })
  })
})

/**
 * 手动压缩与一轮运行占用同一张表。
 *
 * 原始失败形状：压缩只在开始时检查一次忙态，不占用会话。压缩期间发送的消息立即发起一轮，
 * 与压缩并发读写同一份历史；第二条压缩指令使上游收到两次摘要请求；停止指令无法中止压缩。
 */
describe('手动压缩占用会话', () => {
  /** 有可折叠历史的会话：手动压缩必然发出一次摘要请求。 */
  function longConversation(): ConversationId {
    const cv = conversation()
    for (let i = 0; i < 5; i++) {
      appendMessage(store, {
        conversationId: cv,
        role: 'user',
        content: `第${i}条${'核对材料。'.repeat(500)}`,
      })
    }
    return cv
  }

  const compact = (cv: ConversationId, sock: ReturnType<typeof socket>) =>
    handleCommand({ type: 'conversation.compact', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })

  const send = (cv: ConversationId, id: string, sock: ReturnType<typeof socket>) =>
    handleCommand(
      {
        type: 'message.send',
        clientRequestId: id,
        conversationId: cv,
        content: '压缩期间发的一句',
      } as never,
      { ...deps(), ws: sock.ws },
    )

  test('摘要请求挂起期间：消息进入队列，第二条压缩被拒绝，停止使压缩以 aborted 结束且历史不变', async () => {
    const cv = longConversation()
    const held = gate(textTurn('已整理材料，继续核对。'))
    script = [held.turn]
    const sock = socket()
    let compacting: Promise<void> = Promise.resolve()
    try {
      compacting = compact(cv, sock)
      await until(() => bodies.length === 1, '摘要请求到达', 10_000)
      expect(runs.isBusy(cv)).toBe(true)
      expect(runs.claimUpdate()).toBe(false)

      await send(cv, 'during-compact', sock)
      expect(runs.queueOf(cv).map((f) => f.id)).toEqual(['during-compact'])
      await compact(cv, sock)
      expect(sock.sent).toEqual([
        expect.objectContaining({
          type: 'command.rejected',
          command: 'conversation.compact',
          reason: 'conflict',
        }),
      ])
      await settle()
      expect(bodies).toHaveLength(1)

      await handleCommand({ type: 'conversation.interrupt', conversationId: cv } as never, {
        ...deps(),
        ws: sock.ws,
      })
      await compacting
      expect(sock.sent).toHaveLength(1)
      const phases = events.flatMap((f) => (f.event.type === 'compaction' ? [f.event] : []))
      expect(phases.at(-1)).toMatchObject({ phase: 'failed', reasonCode: 'aborted' })
      expect(getConversation(store, cv)?.compactionManifest).toBeNull()
      expect(listRuns(store, cv).map((r) => [r.status, r.stopReason])).toEqual([
        ['interrupted', 'user_interrupt'],
      ])

      // 被停止的压缩与被停止的一轮相同：不发起下一轮，条目留在队列。
      await settle()
      expect(runs.isBusy(cv)).toBe(false)
      expect(runs.queueOf(cv).map((f) => f.id)).toEqual(['during-compact'])
      expect(bodies).toHaveLength(1)
    } finally {
      runs.cancelUpdate()
      held.release()
      await compacting
      await idle(cv)
    }
  }, 30_000)

  test('压缩期间排队的消息：正文和摘要不包含面板路径，查询仍对应发送时的文件', async () => {
    const cv = longConversation()
    const held = gate(textTurn('整理完毕。'))
    script = [held.turn, ok(toolTurn('view_after', 'get_viewing', {})), ok(textTurn('已读取。'))]
    const sock = socket()
    const running = compact(cv, sock)
    try {
      await until(() => bodies.length === 1, '摘要请求到达', 10000)
      setViewing(store, cv, '发送时.canvas.json')
      await send(cv, 'queued-view', sock)
      setViewing(store, cv, '后来.canvas.json')
      held.release()
      await running
      await waitFor((e) => e.type === 'run.started')
      await idle(cv)
      expect(getConversation(store, cv)?.compactionManifest).not.toBeNull()
      expect(bodies).toHaveLength(3)
      expect(bodies[0]).not.toContain('发送时.canvas.json')
      expect(bodies[1]).not.toContain('发送时.canvas.json')
      expect(bodies[2]).toContain('发送时.canvas.json')
      expect(bodies.join('')).not.toContain('后来.canvas.json')
    } finally {
      held.release()
      await running
      await idle(cv)
    }
  }, 30000)

  test('压缩正常结束后，期间排队的消息发起下一轮', async () => {
    const cv = longConversation()
    const held = gate(textTurn('已整理材料，继续核对。'))
    script = [held.turn, ok(textTurn('压缩之后的回答。'))]
    const sock = socket()
    let compacting: Promise<void> = Promise.resolve()
    try {
      compacting = compact(cv, sock)
      await until(() => bodies.length === 1, '摘要请求到达', 10_000)
      await send(cv, 'after-compact', sock)
      expect(runs.queueOf(cv).map((f) => f.id)).toEqual(['after-compact'])
      expect(bodies).toHaveLength(1)

      held.release()
      await compacting
      const started = await waitFor((e) => e.type === 'run.started')
      expect(started?.type === 'run.started' && started.userMessage?.content).toBe(
        '压缩期间发的一句',
      )
      await idle(cv)
      expect(bodies).toHaveLength(2)
      expect(getConversation(store, cv)?.compactionManifest).not.toBeNull()
      expect(runs.queueOf(cv)).toEqual([])
      expect(sock.sent).toEqual([])
    } finally {
      held.release()
      await compacting
      await idle(cv)
    }
  }, 30_000)

  test('后台压缩被外部信号撤销时，期间排队的消息照常发起下一轮', async () => {
    const cv = longConversation()
    script = [ok(textTurn('撤销之后的回答。'))]
    const withdraw = new AbortController()
    let compacting: Promise<unknown> = Promise.resolve()
    try {
      // 占用、入队与撤销位于同一个同步块中：撤销先于压缩的占用判定，结果不取决于历史长度。
      compacting = compactConversation(cv, deps(), {
        trigger: 'automatic',
        signal: withdraw.signal,
      })
      runs.enqueue(cv, { id: 'after-withdraw', content: '压缩期间发的一句', steer: false })
      withdraw.abort()
      expect(await compacting).toMatchObject({ ok: false, reasonCode: 'aborted' })
      const started = await waitFor((e) => e.type === 'run.started')
      expect(started?.type === 'run.started' && started.userMessage?.content).toBe(
        '压缩期间发的一句',
      )
      await idle(cv)
      expect(runs.queueOf(cv)).toEqual([])
      expect(bodies).toHaveLength(1)
      expect(getConversation(store, cv)?.compactionManifest).toBeNull()
    } finally {
      await compacting
      await idle(cv)
    }
  }, 30_000)

  /**
   * 原始失败形状：目标自动继续到期时会话正被手动压缩占用，`startRun` 占位失败、该轮被丢弃；
   * 压缩收尾不处理目标，目标保持 active 与自动继续标记，此后不再发起任何一轮。
   */
  test('压缩占用期间到期的目标自动继续，在压缩正常结束后发起', async () => {
    const cv = longConversation()
    const seeded = createGoal(store, { conversationId: cv, objective: '把活干完' })
    if (!seeded.ok) throw new Error(seeded.message)
    const held = gate(textTurn('已整理材料，继续核对。'))
    script = [held.turn, ok(textTurn('本轮目标已完成。'))]
    const sock = socket()
    let compacting: Promise<unknown> = Promise.resolve()
    try {
      // 自动继续经 setTimeout(0) 排队，压缩在同一个同步块中占用会话：到期时会话忙碌。
      expect(resumeGoal(cv, deps())).toEqual({ ok: true })
      compacting = compactConversation(cv, { ...deps(), ws: sock.ws })
      await until(() => bodies.length === 1, '摘要请求到达', 10_000)
      await settle()
      expect(bodies).toHaveLength(1)

      held.release()
      await compacting
      const started = await waitFor((e) => e.type === 'run.started')
      expect(started?.type === 'run.started' && started.userMessage?.content).toStartWith(
        '[自动继续]',
      )
    } finally {
      held.release()
      await compacting
      runs.disarm(cv)
      await idle(cv)
    }
  }, 30_000)
})
