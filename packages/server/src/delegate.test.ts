/**
 * 任务派发通道的事件形状。使用假 provider 运行真实链路，不产生费用，不访问网络。
 *
 * 覆盖范围：`delegate.ts` 的 `makeDelegate()`：派发后立即返回、完成回调写入节点状态与回执、
 * 回执正文的形状、按会话停止、图的推进（首次派发 → 一个节点执行完毕后派发下游 → 一个节点失败时先发送失败回执 →
 * 上游全部完成后发送检查点回执 → approve / revise）、子 agent 的思考强度（`team-run.ts` 的 `memberEffort`）、
 * 角色清单中按派发规则求得的接口与模型（`targets`），
 * 子 agent 的模型请求失败时一轮内重发、用尽即发送列出各次失败原因的回执、`subagents.ts` 的运行表，
 * 以及 `delegate-handoff.ts` 的同模型有意接续交接与版本/权限/工作区/评审/模型隔离边界。
 *
 * 使用真实链路的原因：该通道的行为是「派发之后，卡片上对应的节点随之更新，回执自动返回」。
 * 把 `runBuiltinMember` 换成桩只能验证「桩被调用」；实际可能出错的是装配：
 * 事件是否携带 stepId（不携带则前端整条丢弃）、终态是否发送（不发送则该节点始终停留在进行中）、
 * 回执是否投递（不投递则本次派发等同于丢失）。
 *
 * 外部 CLI 分支覆盖 `conversations/cli-history.ts` 的历史交接、独立续派、派发与回执，以及观察器的忽略判定，
 * 并验证无法启动时观察窗口照常关闭：在 PATH 上放置替身 CLI。
 * 实际 CLI 是否按约定输出由真机验收（`scripts/smoke-cli-receipt.ts`）。
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DelegatePort, Ports, provide, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import * as core from '@qywork/core'
import {
  type AgentEvent,
  type ConversationId,
  type EventEnvelope,
  type FollowUp,
  foldWorkflow,
  parseWorkflowCall,
  type RunId,
  type StepId,
  TRANSIENT_RETRY_DELAYS_MS,
  type WorkflowCall,
} from '@qywork/core'
import { type QyConfig, Session } from '@qywork/runtime'
import * as ledger from '@qywork/store'
import {
  appendMessage,
  appendStep,
  ContentStore,
  contentPathFor,
  createConversation,
  createRun,
  fileReadHash,
  getConversation,
  listChildConversations,
  listConversationChangesPage,
  listMessages,
  listRuns,
  listSteps,
  recordFileRead,
  Store,
  setConversationModel,
  settleToolStep,
  upsertWorkspace,
} from '@qywork/store'
import { findCli } from '@qywork/team'
import {
  type CloudSkillPort,
  fileVersionHash,
  openChangeWindow,
  registerBuiltinTools,
  resolveInWorkspace,
  settleEvents,
} from '@qywork/tools'
import { EventBus } from './bus.ts'
import { makeDelegate } from './delegate.ts'
import { prepareSubagentHandoff } from './delegate-handoff.ts'
import { compactConversation } from './run-control.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

/**
 * 子会话一轮之内重发前的等待取 0。本文件验证派发与回执，不验证退避时长；子会话按 30 秒、2 分钟、5 分钟重发，
 * 按真实时间等待时耗尽一轮约需 8 分钟。`transientWaits` 记录子会话每次等待对应的重试序号。
 */
const transientWaits: number[] = []
mock.module('@qywork/core', () => ({
  ...core,
  resendDelay: () => 0,
  transientRetryDelay: (retry: number) => {
    transientWaits.push(retry)
    return 0
  },
}))

/**
 * 为真时读取工作流记录抛出，模拟账本读取失败（记录损坏、数据库错误）。只在「账本读取失败」一组用例中开启。
 * 原函数在替换之前取出：替换后模块导出即为包装函数，经由导出调用会递归。
 */
let failWorkflowReads = false
const readWorkflowRecords = ledger.listWorkflowRecords
mock.module('@qywork/store', () => ({
  ...ledger,
  listWorkflowRecords: (...args: Parameters<typeof readWorkflowRecords>) => {
    if (failWorkflowReads) throw new Error('注入的账本读取失败')
    return readWorkflowRecords(...args)
  },
}))

const SSE_HEADERS = { 'content-type': 'text/event-stream' }

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

/** 一轮纯文本回复：子 agent 输出该句后结束，该句即为产出。 */
function textTurn(text: string): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: {
        id: 'resp_text',
        status: 'completed',
        usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
      },
    },
  ])
}

const say = (text: string) => () => new Response(textTurn(text), { headers: SSE_HEADERS })

function submitTodo(todo: Record<string, string>) {
  return () =>
    new Response(
      sse([
        { type: 'response.created', response: { id: 'resp_todo' } },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_todo',
            call_id: 'call_todo',
            name: 'write_todos',
            arguments: JSON.stringify({ todos: [todo] }),
            status: 'completed',
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_todo',
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ]),
      { headers: SSE_HEADERS },
    )
}

const waitingTodo = {
  content: '核对稿件',
  status: 'blocked',
  blocker: 'review',
  need: '用户确认初稿',
}

/**
 * 暂缓应答一次请求：等待请求实际发出后，再返回响应。
 *
 * **必须先等待 `arrived()`**：派发后立即返回，子 agent 的请求在 `runGraph` 返回之后才发出，
 * 提前返回响应会作用于上一个 resolver，该次请求将一直挂起。
 */
function gate() {
  let release: (response: Response) => void = () => {}
  let arrived = false
  return {
    respond: () =>
      new Promise<Response>((resolve) => {
        release = resolve
        arrived = true
      }),
    arrived: () => arrived,
    open: (text: string) => release(new Response(textTurn(text), { headers: SSE_HEADERS })),
  }
}

/**
 * 按任务正文分流。并行节点发出请求的先后顺序不确定，按下标应答会错配；
 * 无法识别的任务立即返回 401，该节点写入失败终态，子会话不会继续执行。
 */
function byTask(map: Record<string, string>) {
  return (body: string) => {
    for (const [needle, text] of Object.entries(map)) {
      if (body.includes(needle)) return new Response(textTurn(text), { headers: SSE_HEADERS })
    }
    return new Response('脚本没有匹配项', { status: 401 })
  }
}

/** 本次请求的应答。按顺序用完后返回 401；`router` 非空时改为按正文分流。 */
let script: ((body: string) => Response)[] = []
let router: ((body: string) => Response | Promise<Response>) | null = null

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    if (router) return router(body)
    const next = script.shift()
    if (!next) return new Response('脚本已用完', { status: 401 })
    return next(body)
  },
})

let dir = ''
/** 账本放在工作区之外：工作区观察窗口扫描的是工作区，账本的 WAL 不应被识别为「改动」。 */
let dbDir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let config: QyConfig
let workspaceId = ''
let events: EventEnvelope[] = []
let receipts: FollowUp[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-delegate-'))
  dbDir = await mkdtemp(join(tmpdir(), 'qywork-delegate-db-'))
  const dbPath = join(dbDir, 'delegate.sqlite3')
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
      '另/接口': {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'qwen/model-3.8': {} },
      },
      // 可调节思考强度的模型，模型配置中选定 low，用于核对回落到模型配置的情形。
      推理接口: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'gpt-6-sol': { effort: 'low' } },
      },
    },
    mode: 'auto',
  } as unknown as QyConfig
  workspaceId = upsertWorkspace(store, dir, 'delegate-ws').id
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
  for (const path of [dir, dbDir]) {
    if (path && dirname(path) === tmpdir()) await rm(path, { recursive: true, force: true })
  }
})

/** 每个用例使用新的会话与新的脚本。 */
function conversation(): ConversationId {
  script = []
  router = null
  events = []
  receipts = []
  return createConversation(store, {
    workspaceId: workspaceId as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
    title: '派活',
  }).id
}

function compactMember(id: ConversationId, signal: AbortSignal) {
  return compactConversation(id, { store, content, config, bus, runs, subagents }, { signal })
}

function delegate(conversationId: ConversationId) {
  return makeDelegate({
    compact: compactMember,
    deps: { store, content, config, bus, runs, subagents },
    workspaceRoot: dir,
    conversationId,
    deliver: (followUp) => receipts.push(followUp),
  })
}

test('父会话直接压缩内置成员，只在子会话记录维护结果', async () => {
  const parent = conversation()
  const other = conversation()
  const makeChild = (source: 'temp' | 'cli') =>
    createConversation(store, {
      workspaceId: workspaceId as never,
      parentConversationId: parent,
      source,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      title: '待压缩',
    }).id
  const child = makeChild('temp')
  const cli = makeChild('cli')
  const d = delegate(parent)
  const signal = new AbortController().signal
  expect((await delegate(other).compact(child, signal)).ok).toBe(false)
  expect((await d.compact(parent, signal)).ok).toBe(false)
  expect((await d.compact(cli, signal)).ok).toBe(false)
  expect(runs.reserve(child, new AbortController())).toBe(true)
  try {
    expect(await d.compact(child, signal)).toMatchObject({ ok: false })
    expect(listRuns(store, child)).toHaveLength(0)
  } finally {
    runs.release(child)
  }
  const skipped = await d.compact(child, signal)
  expect(skipped).toMatchObject({ ok: true, phase: 'skipped', reasonCode: 'nothing_to_fold' })
  for (let i = 0; i < 8; i++)
    appendMessage(store, {
      conversationId: child,
      role: 'user',
      content: `材料 ${i}：${'待核对事项。'.repeat(300)}`,
    })
  const messages = listMessages(store, child).length
  router = say('已整理既有材料。')
  const result = await d.compact(child, signal)
  expect(result).toMatchObject({ ok: true, phase: 'done' })
  if (!result.ok) throw new Error(result.message)
  expect(
    listSteps(store, result.runId as RunId).some(
      (s) =>
        s.kind === 'compaction' && s.payload?.kind === 'compaction' && s.payload.phase === 'done',
    ),
  ).toBe(true)
  expect(listMessages(store, child)).toHaveLength(messages)
  expect(listMessages(store, parent)).toHaveLength(0)
  expect(listRuns(store, parent)).toHaveLength(0)
  expect(receipts).toHaveLength(0)
})

/** 派发后立即返回，因此每条断言前都须等待对应事件实际发生。 */
async function until(check: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

/**
 * 已广播的成员事件，按发送顺序排列。
 *
 * 成员类型按 `type` 收窄取得：`@qywork/core` 不逐个导出事件成员，
 * 它们只出现在 `AgentEvent` 可辨识联合中。
 */
type MemberEvent = Extract<AgentEvent, { type: 'team.member' }>

function members(): MemberEvent[] {
  return events.map((f) => f.event).filter((e): e is MemberEvent => e.type === 'team.member')
}

function phasesOf(nodeId: string): string[] {
  return members()
    .filter((m) => m.nodeId === nodeId)
    .map((m) => m.state.phase)
}

/** 节点所属的 run 与 step：run 必须是真实存在的一行，落盘的正文按它登记。 */
function spot(conversationId: ConversationId): { runId: RunId; stepId: string } {
  return { runId: run(conversationId, 'spot'), stepId: 'st_1' }
}

/** 首次派发的参数与真实入口使用同一条解析路径，节点字段的结构只在 core 中定义一次。 */
function parsedStart(args: Record<string, unknown>): WorkflowCall {
  const parsed = parseWorkflowCall(args)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.call
}

/** 一次真实的 workflow 调用：创建卡片 → 推进 → 按返回值写入终态，与工具的调用路径一致。 */
async function invoke(
  parent: ConversationId,
  runId: RunId,
  seq: number,
  args: Record<string, unknown>,
  call: WorkflowCall,
) {
  const step = appendStep(store, {
    runId,
    seq,
    kind: 'tool_action',
    toolName: 'workflow',
    toolCallId: `call_${seq}_${runId}`,
    status: 'running',
    payload: { kind: 'tool_call', args },
  })
  const result = await delegate(parent).runGraph({ call, runId, stepId: step.id })
  if (result.transition) {
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args,
      outcome: {
        status: 'success',
        executed: true,
        message: '已开始运行',
        data: result.transition as unknown as Record<string, unknown>,
      },
    })
  }
  return { step, result }
}

function run(conversationId: ConversationId, key: string): RunId {
  return createRun(store, {
    conversationId,
    workspaceId: workspaceId as never,
    provider: 'p',
    model: 'deepseek-v4-flash',
    clientRequestId: `${key}-${conversationId}`,
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  }).id
}

/** 替换指定厂商的本机入口，保持真实探测、进程执行、调度和账本链路。 */
async function withCliOutput(
  id: string,
  stdout: string,
  exitCode: number,
  check: () => Promise<void>,
) {
  const code = `process.stdout.write(${JSON.stringify(stdout)});process.exitCode=${exitCode};`
  await withCliScript(id, code, check)
}

/** 以一段 Node 脚本替换指定厂商的本机入口。 */
async function withCliScript(id: string, code: string, check: () => Promise<void>) {
  const bin = await mkdtemp(join(dir, 'receipt-cli-'))
  // POSIX 直接运行无扩展名的入口，不能继承仓库根的 ES module 类型；它与 .cmd 入口均执行 CommonJS 脚本。
  await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  await mkdir(join(bin, 'node_modules', 'fake-cli'), { recursive: true })
  await writeFile(join(bin, 'node_modules', 'fake-cli', 'index.js'), code)
  await writeFile(join(bin, id), `#!/usr/bin/env node\n${code}\n`, { mode: 0o755 })
  await writeFile(
    join(bin, `${id}.cmd`),
    [
      '@ECHO off',
      'SET dp0=%~dp0',
      'SET "_prog=node"',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-cli\\index.js" %*',
      '',
    ].join('\r\n'),
  )
  const path = process.env.PATH
  process.env.PATH = [bin, path].filter(Boolean).join(delimiter)
  try {
    await check()
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
}

describe('已结束的子 agent 的会话分支', () => {
  /** 经工具入口按名称或 id 派发，并保留与真实分支相同的工具卡、参数与节点回执。 */
  async function dispatch(parent: ConversationId, args: Record<string, string>) {
    const registry = new ToolRegistry()
    const ports = new Ports([provide(DelegatePort, delegate(parent))])
    registerBuiltinTools(registry, ports)
    const runId = run(parent, crypto.randomUUID())
    const step = appendStep(store, {
      runId,
      seq: 1,
      kind: 'tool_action',
      toolName: 'subagent',
      status: 'running',
      payload: { kind: 'tool_call', args },
    })
    const result = await registry.execute('subagent', args, {
      workspaceRoot: dir,
      conversationId: parent,
      runId,
      stepId: step.id,
      model: 'test',
      contextWindow: 200_000,
      density: DEFAULT_DENSITY,
      vision: null,
      state: new Map(),
      sink: null,
      port: ports.get,
      signal: new AbortController().signal,
      emit: () => {},
      requestPermission: async () => ({ allowed: true }),
    })
    settleToolStep(store, step.id, result.status, {
      kind: 'tool_result',
      args,
      outcome: { ...result, executed: result.executed ?? true },
    })
    ledger.finishRun(store, runId, { status: 'done', stopReason: 'completed' })
    if (result.status === 'success')
      await until(() => !runs.isBusy(parent), '子 agent 结束', 10_000)
    return result
  }

  test('子任务等待回复时卡片、回执和成员清单一致，续派成功不保留等待状态', async () => {
    const parent = conversation()
    script = [submitTodo(waitingTodo), say('初稿已提交'), say('已按确认结果核对')]
    await dispatch(parent, { name: '核对者', task: '提交初稿' })
    expect(phasesOf('child')).toEqual(['working', 'awaiting_user'])
    expect(receipts[0]?.content).toContain('等待用户回复')
    expect(receipts[0]?.content).toContain('用户确认初稿')
    expect(receipts[0]?.content).not.toContain('失败：')
    expect((await delegate(parent).subagents())[0]?.status).toBe('awaiting_user')
    await dispatch(parent, { subagent: '核对者', task: '初稿已确认，继续' })
    expect(phasesOf('child').at(-1)).toBe('done')
    expect((await delegate(parent).subagents())[0]?.status).toBe('idle')
  })

  test('有正文但待办明确失败时不报成功，再次派发只按本轮清单判断', async () => {
    const parent = conversation()
    script = [
      submitTodo({
        content: '读取附件',
        status: 'failed',
        failure: 'denied',
        cause: '没有附件读取权限',
        attempts: '读取一次，返回 403',
      }),
      say('已完成其他步骤'),
      say('新任务已完成'),
    ]
    await dispatch(parent, { name: '读取者', task: '核对附件' })
    expect(phasesOf('child')).toEqual(['working', 'failed'])
    expect(receipts[0]?.content).toContain('失败：')
    expect(receipts[0]?.content).toContain('没有附件读取权限')
    expect(receipts[0]?.content).toContain('已完成其他步骤')
    await dispatch(parent, { subagent: '读取者', task: '核对正文' })
    expect(phasesOf('child').at(-1)).toBe('done')
  })

  test('内置子 agent 按名称和新 id 续接副本的历史，原件仍可独立派发', async () => {
    const parent = conversation()
    const requests: string[] = []
    router = (body) => {
      requests.push(body)
      return say(`模型回执-${requests.length}`)()
    }
    const first = await dispatch(parent, { name: '核对者', task: '原始任务甲' })
    expect(first.status).toBe('success')
    const original = first.data?.subagentId as ConversationId
    const fork = ledger.forkConversation(store, parent, '独立核对', { content }).id
    expect(requests).toHaveLength(1)
    const [copy] = listChildConversations(store, fork)
    expect(copy!.id).not.toBe(original)
    expect(
      (await dispatch(fork, { subagent: '核对者', task: '分支独有任务乙' })).data?.subagentId,
    ).toBe(copy!.id)
    expect(requests[1]).toContain('原始任务甲')
    expect(requests[1]).toContain('模型回执-1')
    expect(
      (await dispatch(parent, { subagent: original, task: '原件独有任务丙' })).data?.subagentId,
    ).toBe(original)
    expect(requests[2]).not.toContain('分支独有任务乙')
    expect(requests[2]).not.toContain('模型回执-2')
    expect((await dispatch(fork, { subagent: copy!.id, task: '继续核对' })).data?.subagentId).toBe(
      copy!.id,
    )
    expect(requests[3]).toContain('分支独有任务乙')
    expect(requests[3]).toContain('模型回执-2')
    expect(requests[3]).not.toContain('原件独有任务丙')
    expect(requests[3]).not.toContain('模型回执-3')
    expect((await dispatch(fork, { subagent: original, task: '归属检查' })).status).toBe('failure')
    expect(requests).toHaveLength(4)
  }, 20_000)

  test('CLI 副本首次交接分支点的记录，后续仅使用自己的外部会话号', async () => {
    const parent = conversation()
    const logPath = join(dbDir, `${parent}.jsonl`)
    const calls = async () =>
      (await readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s) as { resume: string | null; prompt: string; id: string })
    const code = `const args=process.argv.slice(2), resume=args.includes('--resume')?args[args.indexOf('--resume')+1]:null, id=resume??require('crypto').randomUUID(), prompt=args[args.indexOf('-p')+1]; require('fs').appendFileSync(${JSON.stringify(logPath)},JSON.stringify({resume,id,prompt})+'\\n'); console.log(JSON.stringify({type:'result',subtype:'success',result:'回执-'+id,session_id:id}));`
    await withCliScript('claude', code, async () => {
      const first = await dispatch(parent, {
        cli: 'claude',
        name: '核对',
        task: '历史指令 $& {session}',
      })
      expect(first.status).toBe('success')
      const original = first.data?.subagentId as ConversationId
      const originalHandle = getConversation(store, original)!.externalSession
      expect(originalHandle, receipts.at(-1)?.content).toBeTruthy()
      await dispatch(parent, { cli: 'claude', name: '核对', task: '同名成员独有指令' })
      const fork = ledger.forkConversation(store, parent, '核对分支', { content }).id
      expect(await calls()).toHaveLength(2)
      expect(listChildConversations(store, fork).every((c) => c.externalSession === null)).toBe(
        true,
      )
      // 同名成员按首次派发卡的节点 id 区分。
      const firstCard = listSteps(store, listRuns(store, fork)[0]!.id)[0]!.payload
      if (firstCard?.kind !== 'tool_result') throw new Error('未复制派发卡')
      const copiedId = firstCard.nodes?.child?.subagentId
      if (!copiedId) throw new Error('副本派发卡缺少子 agent 的 id')
      expect(copiedId).not.toBe(original)
      expect(getConversation(store, copiedId)).toMatchObject({
        externalSession: null,
        sourceRef: 'claude',
      })
      await dispatch(parent, { subagent: original, task: '原件分支点之后的指令' })
      const result = await dispatch(fork, { subagent: copiedId, task: '仅在分支继续' })
      expect(result.message).toContain('不包含 CLI 私有历史')
      const log = await calls()
      expect(log[2]?.resume).toBe(originalHandle)
      expect(log[3]?.resume).toBeNull()
      expect(log[3]?.prompt).toContain('历史指令 $& {session}')
      expect(log[3]?.prompt).toContain(`回执-${originalHandle}`)
      expect(log[3]?.prompt).not.toContain('同名成员独有指令')
      expect(log[3]?.prompt).not.toContain('原件分支点之后的指令')
      expect(log[3]?.prompt).toContain('仅在分支继续')
      const ownHandle = getConversation(store, copiedId)!.externalSession
      expect(ownHandle).toBe(log[3]!.id)
      expect(ownHandle).not.toBe(originalHandle)
      await dispatch(fork, { subagent: copiedId, task: '下一项任务' })
      const last = (await calls()).at(-1)!
      expect(last.resume).toBe(ownHandle)
      expect(last.prompt).not.toContain('历史指令')
      expect(getConversation(store, original)?.externalSession).toBe(originalHandle)
    })
  }, 30_000)

  test('无会话号的 CLI 从工作流节点交接，每次追加本分支自己的指令与回执', async () => {
    const parent = conversation()
    await withCliScript(
      'gemini',
      `console.log(process.argv[process.argv.indexOf('-p')+1].split('## 输出格式')[0]+'；输出已核对')`,
      async () => {
        const graph = {
          goal: '项目甲',
          nodes: [
            { id: 'cli', cli: 'gemini', task: '检查 {goal}' },
            { id: 'check', kind: 'checkpoint', label: '审批', needs: ['cli'] },
          ],
        }
        const runId = run(parent, '历史图')
        await invoke(parent, runId, 1, graph, parsedStart(graph))
        await until(() => receipts.length === 1, '工作流回执')
        const fork = ledger.forkConversation(store, parent, '工作流分支', { content }).id
        const [child] = listChildConversations(store, fork)
        const first = await dispatch(fork, { subagent: child!.id, task: '第一次跟进' })
        expect(first.status).toBe('success')
        expect(receipts.at(-1)?.content).toContain('检查 项目甲')
        expect(receipts.at(-1)?.content).toContain('输出已核对')
        await dispatch(fork, { subagent: child!.id, task: '第二次跟进' })
        expect(receipts.at(-1)?.content).toContain('第一次跟进')
        expect(receipts.at(-1)?.content).toContain('第二次跟进')
      },
    )
  }, 20_000)

  test('缺少可交接历史时拒绝续派并说明如何新建独立 CLI，不发送孤立的新指令', async () => {
    const parent = conversation()
    const child = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'cli',
      model: 'grok',
      source: 'cli',
      sourceRef: 'grok',
      title: '无历史',
      parentConversationId: parent,
    })
    await withCliOutput('grok', 'unexpected', 1, async () => {
      const result = await dispatch(parent, { subagent: child.id, task: '继续' })
      expect(result.status).toBe('failure')
      expect(result.message).toContain('使用 cli=grok 新建独立子 agent')
      expect(receipts).toHaveLength(0)
    })
  })
})

describe('外部 CLI 失败回执', () => {
  test('六种 CLI 的失败进入节点、持久化记录和单项回执', async () => {
    const cases = [
      {
        id: 'codex',
        stdout: [
          { type: 'thread.started', thread_id: 'failed-codex-session' },
          { type: 'turn.failed', error: { message: 'Codex 模型不可用' } },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
        exitCode: 1,
        error: 'Codex 模型不可用',
        session: 'failed-codex-session',
      },
      {
        id: 'claude',
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          errors: ['Claude 达到轮次上限'],
          session_id: 'failed-claude-session',
        }),
        exitCode: 0,
        error: 'Claude 达到轮次上限',
        session: 'failed-claude-session',
      },
      {
        id: 'grok',
        stdout: JSON.stringify({
          text: '已开始',
          stopReason: 'cancelled',
          sessionId: 'failed-grok-session',
        }),
        exitCode: 0,
        error: 'cancelled',
        session: 'failed-grok-session',
      },
      { id: 'gemini', stdout: '登录失效', exitCode: 1, error: '登录失效' },
      { id: 'qwen', stdout: '', exitCode: 0, error: '没有返回有效结果' },
      { id: 'kimi', stdout: '', exitCode: 0, error: '没有返回有效结果' },
    ]
    for (const sample of cases) {
      await withCliOutput(sample.id, sample.stdout, sample.exitCode, async () => {
        const cid = conversation()
        const runId = run(cid, `调用 ${sample.id}`)
        const step = appendStep(store, {
          runId,
          seq: 1,
          kind: 'tool_action',
          toolName: 'subagent',
          toolCallId: `call_${cid}`,
          status: 'running',
          payload: { kind: 'tool_call', args: { task: '验证任务' } },
        })
        const result = await delegate(cid).dispatch({
          target: { kind: 'cli', cli: sample.id },
          task: '验证任务',
          runId,
          stepId: step.id,
        })
        expect(result.ok).toBe(true)
        await until(() => receipts.length > 0, `${sample.id} 失败回执`, 10_000)
        expect(members().at(-1)?.state.phase).toBe('failed')
        expect(members().at(-1)?.state.error).toContain(sample.error)
        expect(receipts[0]?.content).toContain(sample.error)
        expect(JSON.stringify(listSteps(store, runId))).toContain(sample.error)
        if (sample.session) {
          expect(getConversation(store, result.subagentId as ConversationId)?.externalSession).toBe(
            sample.session,
          )
        }
      })
    }
  }, 30_000)

  test('工作流外部 CLI 的具体错误进入回执，依赖节点不按成功推进', async () => {
    await withCliOutput(
      'codex',
      JSON.stringify({ type: 'turn.failed', error: { message: '上游拒绝该模型' } }),
      1,
      async () => {
        const cid = conversation()
        const graph = {
          goal: '失败链路验证',
          nodes: [
            { id: 'external', cli: 'codex', task: '执行任务' },
            { id: 'next', name: '后续', task: '继续', needs: ['external'] },
            { id: 'check', kind: 'checkpoint', label: '检查', needs: ['next'] },
          ],
        }
        const runId = run(cid, 'cli-error-graph')
        await invoke(cid, runId, 1, graph, parsedStart(graph))
        await until(() => phasesOf('next').includes('skipped'), '依赖节点跳过', 10_000)
        expect(receipts.map((receipt) => receipt.content).join('\n')).toContain('上游拒绝该模型')
        expect(JSON.stringify(listSteps(store, runId))).toContain('上游拒绝该模型')
      },
    )
  })
})

describe('派发后立即返回', () => {
  test('派发后立即返回派发事实，产出不在返回值中', async () => {
    const cid = conversation()
    const where = spot(cid)
    script = [say('查完了')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...where,
    })

    expect(res.ok).toBe(true)
    expect(res.subagentId).toBeTruthy()
    expect(res).toMatchObject({ name: '临时', kind: 'temp', created: true })
    expect(res).not.toHaveProperty('output')
    // 返回时任务刚开始执行：卡片显示「进行中」，而不是终态。
    expect(phasesOf('child')).toEqual(['working'])
    expect(members()[0]?.state.subagentId).toBe(res.subagentId as ConversationId)

    await until(() => phasesOf('child').includes('done'), '子 agent 进入终态')
    expect(phasesOf('child')).toEqual(['working', 'done'])
    expect(members().every((m) => m.stepId === 'st_1' && m.runId === where.runId)).toBe(true)
  })

  test('结构化 provider + model 沿整条链路写入成员会话，不经过字符串拆分', async () => {
    const cid = conversation()
    script = [say('选型正确')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去执行',
      provider: '另/接口',
      model: 'qwen/model-3.8',
      ...spot(cid),
    })

    expect(res.ok).toBe(true)
    const child = getConversation(store, res.subagentId as ConversationId)
    expect(child?.provider).toBe('另/接口')
    expect(child?.model).toBe('qwen/model-3.8')
    await until(() => !runs.isBusy(cid), '子 agent 结束')
  })

  /** 无法派发的节点直接记为失败：不产生「运行中」状态，也不遗留始终等待的节点。 */
  test('目标不存在时该节点只有一条失败状态，也没有回执', async () => {
    const cid = conversation()
    const res = await delegate(cid).dispatch({
      target: { kind: 'role', role: '查无此角色' },
      task: '执行任务',
      ...spot(cid),
    })

    expect(res.ok).toBe(false)
    expect(res.error).toContain('查无此角色')
    expect(members().map((m) => m.state.phase)).toEqual(['failed'])
    expect(receipts).toEqual([])
  })

  /**
   * 无法取得卡片 id 时不发送任何状态：发出后也没有卡片认领（前端按 stepId 查找），
   * 只是无效广播；任务派发本身照常执行，回执与终态均不依赖该通道。
   */
  test('没有卡片 id 时不发送任何状态，任务照常派发、回执照常返回', async () => {
    const cid = conversation()
    script = [say('查完了')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      runId: 'rn_2',
    })

    expect(res.ok).toBe(true)
    await until(() => receipts.length > 0, '回执')
    expect(members()).toHaveLength(0)
  })

  /**
   * 子会话的事件按其自身的会话 id 广播。右侧面板订阅的即是该 id：
   * 不按该 id 发送时，右侧面板在子 agent 执行完毕之前无法渲染任何内容。
   */
  test('子会话的事件按其自身的 id 发送，不归入父会话', async () => {
    const cid = conversation()
    script = [say('看完了')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '看一眼',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执')

    const child = res.subagentId as ConversationId
    const inner = events.filter((f) => f.conversationId === child)
    expect(inner.map((f) => f.event.type)).toContain('run.started')
    expect(inner.map((f) => f.event.type)).toContain('run.finished')
    expect(runs.isBusy(child)).toBe(false)
    // 父会话中只有图卡进度，没有子会话的内层事件。
    expect(
      events
        .filter((f) => f.conversationId === cid)
        .every((f) => f.event.type === 'team.member' || f.event.type === 'team.output'),
    ).toBe(true)
  })

  /**
   * 原始失败形状：子 agent 运行时切换到另一条会话，再切换回来时从正在执行的 step 回放。
   * `team.member` 只存在于订阅期间，入口若在进入终态时才落库，回放的卡片没有 id，节点被禁用。
   */
  test('派发时子会话入口已写入这条 step', async () => {
    const cid = conversation()
    const runId = run(cid, 'early-child')
    const step = appendStep(store, {
      runId,
      seq: 1,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: `call_${cid}`,
      status: 'running',
      payload: { kind: 'tool_call', args: { task: '看一眼' } },
    })
    script = [say('看完了')]

    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '看一眼',
      runId,
      stepId: step.id,
    })

    const replay = listSteps(store, runId).find((s) => s.id === step.id)
    const payload = replay?.payload
    expect(payload?.kind).toBe('tool_call')
    expect(payload?.kind === 'tool_call' ? payload.nodes?.child : undefined).toMatchObject({
      phase: 'working',
      label: '临时',
      subagentId: res.subagentId,
    })
    await until(() => !runs.isBusy(cid), '子 agent 结束')
  })
})

/**
 * 思考强度的取值顺序：本次派发指定 > 角色设定（子会话使用角色的模型时）> 模型配置。
 * 断言的是到达 provider 的请求体，而不是派发参数：只有请求中的 `reasoning.effort` 才是实际生效的档位。
 */
describe('思考强度', () => {
  const sent: { body: string; effort: string | undefined }[] = []
  /** 按任务正文应答，并记录每次请求的思考档位。 */
  const recording = (map: Record<string, string>) => {
    const reply = byTask(map)
    return (body: string) => {
      sent.push({ body, effort: JSON.parse(body).reasoning?.effort })
      return reply(body)
    }
  }
  const effortFor = (needle: string) => sent.filter((s) => s.body.includes(needle)).at(-1)?.effort
  const teamFile = () => join(dir, '.qy', 'team.json')

  beforeAll(async () => {
    await mkdir(dirname(teamFile()), { recursive: true })
    await writeFile(
      teamFile(),
      JSON.stringify({
        roles: [
          {
            id: 'director',
            name: '小导',
            description: '总导演',
            systemPrompt: '统筹进度',
            provider: '推理接口',
            model: 'gpt-6-sol',
            effort: 'xhigh',
          },
        ],
      }),
    )
  })
  afterAll(async () => {
    await rm(teamFile(), { force: true })
  })

  /** 原始失败形状：角色设定了 xhigh，派发该角色时请求仍按模型配置的档位发送。 */
  test('角色设定的档位到达成员请求', async () => {
    const cid = conversation()
    router = recording({ 排期: '已排期' })
    const res = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'director' },
      task: '排期',
      ...spot(cid),
    })
    expect(res.ok).toBe(true)
    await until(() => phasesOf('child').includes('done'), '子 agent 进入终态')
    expect(effortFor('排期')).toBe('xhigh')
  })

  test('临时子 agent：指定的档位只作用于本次派发，续接未指定时回落到模型配置', async () => {
    const cid = conversation()
    const where = spot(cid)
    router = recording({ 初稿: '初稿完成', 改稿: '改稿完成' })
    const first = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手' },
      task: '初稿',
      provider: '推理接口',
      model: 'gpt-6-sol',
      effort: 'high',
      ...where,
    })
    expect(first.ok).toBe(true)
    const done = () => phasesOf('child').filter((phase) => phase === 'done').length
    await until(() => done() === 1, '初稿结束')
    expect(effortFor('初稿')).toBe('high')

    const again = await delegate(cid).dispatch({
      target: { subagent: first.subagentId as string },
      task: '改稿',
      ...where,
    })
    expect(again.ok).toBe(true)
    await until(() => done() === 2, '改稿结束')
    expect(effortFor('改稿')).toBe('low')
  })

  test('派发时另行指定模型，不采用角色的档位', async () => {
    const cid = conversation()
    router = recording({ 换模型: '已完成' })
    const res = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'director' },
      task: '换模型',
      provider: 'fake',
      model: 'deepseek-v4-flash',
      ...spot(cid),
    })
    expect(res.ok).toBe(true)
    await until(() => phasesOf('child').includes('done'), '子 agent 进入终态')
    expect(sent.some((s) => s.body.includes('换模型'))).toBe(true)
    expect(effortFor('换模型')).toBeUndefined()
  })

  /**
   * 原始失败形状：父会话按内置技能的地址写明任务，派给用户自己配置的接口；子 agent 执行到读取技能才失败，
   * 此前的费用已经产生。
   */
  test('任务写明内置技能的地址而模型不是账号提供的时，派发前拒绝且不创建子会话；只提到名称时附说明', async () => {
    const cid = conversation()
    router = recording({ 剪辑助手: '已完成' })
    const packages = [{ id: 'cut-demo', name: '剪辑助手', description: '剪辑' }]
    const withSkills = makeDelegate({
      compact: compactMember,
      deps: {
        store,
        content,
        config,
        bus,
        runs,
        subagents,
        builtinSkills: () => ({ packages }) as unknown as CloudSkillPort,
      },
      workspaceRoot: dir,
      conversationId: cid,
      deliver: (followUp) => receipts.push(followUp),
    })
    const target = { kind: 'temp', name: '写手' } as const
    const at = spot(cid)
    const refused = await withSkills.dispatch({
      target,
      task: '读取 cloud-skill://cut-demo/SKILL.md 后开始',
      ...at,
    })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('改派账号提供的模型')
    expect(listChildConversations(store, cid)).toEqual([])

    const named = await withSkills.dispatch({ target, task: '用剪辑助手处理', ...at })
    expect(named.ok).toBe(true)
    expect(named.note).toContain('无法读取内置技能 剪辑助手')
    await until(() => !runs.isBusy(cid), '子 agent 结束')
  })

  test('模型不支持该档位时拒绝派发，列出可选档位，不创建子会话', async () => {
    const cid = conversation()
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手' },
      task: '不应执行',
      provider: '推理接口',
      model: 'gpt-6-sol',
      effort: 'minimal',
      ...spot(cid),
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('low、medium、high、xhigh、max')
    expect(listChildConversations(store, cid)).toEqual([])
    expect(phasesOf('child')).toEqual(['failed'])
  })

  test('外部 CLI：档位按厂商表的参数传入；没有该参数的 CLI 拒绝派发，不创建子会话', async () => {
    // 替身按 Codex 的 JSONL 格式输出，正文是它收到的全部参数。
    const echoArgs = [
      'const lines=[',
      "{type:'thread.started',thread_id:'t-effort'},",
      "{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}},",
      "{type:'turn.completed',usage:{input_tokens:1}}];",
      'process.stdout.write(lines.map((l)=>JSON.stringify(l)).join(String.fromCharCode(10)))',
    ].join('')
    await withCliScript('codex', echoArgs, async () => {
      const cid = conversation()
      const res = await delegate(cid).dispatch({
        target: { kind: 'cli', cli: 'codex' },
        task: '看一下',
        effort: 'high',
        ...spot(cid),
      })
      expect(res.ok).toBe(true)
      await until(() => receipts.length > 0, '回执')
      expect(receipts[0]?.content).toContain('model_reasoning_effort=high')
    })
    await withCliScript('gemini', "process.stdout.write('不应执行')", async () => {
      const cid = conversation()
      const res = await delegate(cid).dispatch({
        target: { kind: 'cli', cli: 'gemini' },
        task: '看一下',
        effort: 'high',
        ...spot(cid),
      })
      expect(res.ok).toBe(false)
      expect(res.error).toContain('gemini 没有思考强度参数')
      expect(listChildConversations(store, cid)).toEqual([])
    })
  })

  test('workflow 节点的档位到达请求', async () => {
    const parent = conversation()
    router = recording({ 节点任务: '节点完成' })
    const graph = {
      goal: '一个节点',
      nodes: [
        {
          id: 'x',
          name: 'x',
          task: '节点任务',
          provider: '推理接口',
          model: 'gpt-6-sol',
          effort: 'max',
        },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['x'] },
      ],
    }
    const runId = run(parent, 'wf-effort')
    await invoke(parent, runId, 1, graph, parsedStart(graph))
    await until(() => receipts.some((r) => r.content.includes('检查点 验收')), '检查点回执')
    expect(effortFor('节点任务')).toBe('max')
  })
})

/**
 * 运行快照中的角色清单按角色实际使用的模型写出名称。原始失败形状：team.json 中只写了模型或只写了接口的角色，
 * 派发时使用确定的模型，清单中却写「跟随会话」。
 */
describe('角色清单中的模型', () => {
  const teamFile = () => join(dir, '.qy', 'team.json')

  beforeAll(async () => {
    await mkdir(dirname(teamFile()), { recursive: true })
    await writeFile(
      teamFile(),
      JSON.stringify({
        roles: [
          { id: 'only-model', name: '只写模型', description: '甲', model: 'gpt-6-sol' },
          { id: 'only-provider', name: '只写接口', description: '乙', provider: '另/接口' },
          { id: 'follow', name: '跟随', description: '丙' },
          { id: 'broken', name: '写错', description: '丁', model: '查无此模型' },
        ],
      }),
    )
  })
  afterAll(async () => {
    await rm(teamFile(), { force: true })
  })

  test('只写模型或只写接口的角色按派发规则给出实际使用的接口与模型，无法解析时给出原值', async () => {
    const { roles } = await delegate(conversation()).targets()
    const of = (id: string) => roles.find((r) => r.id === id)
    expect(of('only-model')).toMatchObject({ provider: '推理接口', model: 'gpt-6-sol' })
    expect(of('only-provider')).toMatchObject({ provider: '另/接口', model: 'qwen/model-3.8' })
    expect(of('follow')?.provider).toBeUndefined()
    expect(of('follow')?.model).toBeUndefined()
    expect(of('broken')).toMatchObject({ model: '查无此模型' })
    expect(of('broken')?.provider).toBeUndefined()
  })
})

describe('回执是一条消息', () => {
  test('成功：种类、名称、id 与用量占第一行，产出摘录占第二行', async () => {
    const cid = conversation()
    script = [say('查完了，结论是这样')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '查资料' },
      task: '去查一下',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执')

    const receipt = receipts[0]!
    expect(receipt.origin).toBe('subagent')
    expect(receipt.steer).toBe(true)
    const lines = receipt.content.split('\n')
    // 用量取自子会话各轮 `run.finished` 的合计，父会话据此判断委派与 revise 后继续执行的花费。
    expect(lines[0]).toBe(
      `[子 agent 回执] 临时 查资料（subagentId ${res.subagentId}）已返回。` +
        '用量：输入不足 1 万 token（其中缓存命中不足 1 万），输出不足 1 万 token',
    )
    expect(receipt.content).toContain('查完了，结论是这样')
    // 只包含事实：续派方式已写在工具描述中，回执中重复只会增加冗余内容。
    expect(receipt.content).not.toContain('接着派它')
    expect(lines).toHaveLength(2)
  })

  test('失败：第一行写明原因', async () => {
    const cid = conversation()
    // 脚本为空时返回 401，子会话立即终止。
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执')

    expect(receipts[0]?.content.split('\n')[0]).toContain(
      `[子 agent 回执] 临时 临时（subagentId ${res.subagentId}）失败：`,
    )
    expect(phasesOf('child')).toEqual(['working', 'failed'])
  })

  /** 产出经过投递限制：没有上限的正文若整段进入上下文，压缩层无法处理。 */
  test('超长产出在回执中为有界摘录加定位符', async () => {
    const cid = conversation()
    const huge = '审查结论。'.repeat(40_000)
    script = [say(huge)]
    await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执')

    const content = receipts[0]!.content
    expect(content.length).toBeLessThan(huge.length)
    expect(content).toContain('read_resource')
  })
})

/**
 * 原始失败形状：子 agent 的请求被第三方接口反复拒绝，轮内重发 5 次后该轮失败，派发一侧再按 30 秒、2 分钟、5 分钟
 * 重新派发，每次重新派发又含一整轮重发；约 35 分钟内父会话等待子 agent 只得到「仍在执行」，回执中只有最后一次的失败原因。
 * 现在子会话的请求按 30 秒、2 分钟、5 分钟重发 3 次，用尽即发送回执。
 *
 * 子会话的重发不实际等待（见文件开头），等待对应的重试序号记录在 `transientWaits` 中。
 */
describe('子 agent 的模型请求失败', () => {
  const failure = (status: number, message: string, type: string) => () =>
    new Response(JSON.stringify({ error: { message, type } }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  const limited = failure(429, 'Rate limit reached', 'rate_limit_error')
  const overloaded = failure(503, 'Upstream service overloaded', 'overloaded_error')

  test('按 30 秒、2 分钟、5 分钟重发 3 次后立即发送失败回执，不重新派发；回执列出各次不同的失败原因', async () => {
    const cid = conversation()
    transientWaits.length = 0
    let requests = 0
    router = () => {
      requests++
      return requests <= 2 ? limited() : overloaded()
    }
    await delegate(cid).dispatch({
      target: { kind: 'temp', name: '审核员' },
      task: '审核剧本',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执', 10_000)

    expect(requests).toBe(TRANSIENT_RETRY_DELAYS_MS.length + 1)
    // 三次等待依次取间隔表的第 1、2、3 项（30 秒、2 分钟、5 分钟）。第 4 次失败时同样计算一次间隔以判定
    // 是否属于暂时故障，随后因次数用尽而不等待，因此只核对前三项。
    expect(transientWaits.slice(0, 3)).toEqual([0, 1, 2])
    expect(receipts).toHaveLength(1)
    const head = receipts[0]!.content.split('\n')[0]!
    expect(head).toContain('失败：[provider_unavailable]')
    expect(head).toContain('Upstream service overloaded')
    expect(head).toContain(`已重发 ${TRANSIENT_RETRY_DELAYS_MS.length} 次`)
    expect(head).toContain('此前的失败：')
    expect(head).toContain('Rate limit reached')
    expect(members().at(-1)?.state).toMatchObject({ phase: 'failed' })
    await until(() => !runs.isBusy(cid), '父会话空闲')
    expect(requests).toBe(TRANSIENT_RETRY_DELAYS_MS.length + 1)
  })

  /** 请求本身有误时重发得到同样的拒绝：不重发，立即发送失败回执。 */
  test('不属于暂时故障的失败不重发，立即发送失败回执', async () => {
    const cid = conversation()
    let requests = 0
    router = () => {
      requests++
      return failure(400, 'bad input', 'invalid_request_error')()
    }
    await delegate(cid).dispatch({
      target: { kind: 'temp', name: '审核员' },
      task: '审核剧本',
      ...spot(cid),
    })
    await until(() => receipts.length > 0, '回执', 10_000)

    expect(requests).toBe(1)
    expect(receipts[0]!.content).toContain('失败：[invalid_request]')
    expect(receipts[0]!.content).not.toContain('已重发')
  })
})

describe('运行表按会话管理', () => {
  test('派发与结束各报告一次忙态，子 agent 运行时会话处于忙碌状态', async () => {
    const cid = conversation()
    script = [say('查完了')]
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })

    expect(runs.isBusy(cid)).toBe(true)
    // 发起轮次的忙碌检查不包含子 agent：子 agent 运行中不应阻止该会话发起新一轮。
    expect(runs.hasRun(cid)).toBe(false)
    expect(subagents.listOf(cid)).toEqual([
      { subagentId: res.subagentId as string, name: '临时', kind: 'temp' },
    ])

    await until(() => !runs.isBusy(cid), '子 agent 结束')
    expect(subagents.listOf(cid)).toEqual([])
    const busy = events
      .filter((f) => f.event.type === 'conversation.busy' && f.event.conversationId === cid)
      .map((f) => (f.event.type === 'conversation.busy' ? f.event.busy : null))
    expect(busy).toEqual([true, false])
  })

  /** 按会话停止时全部停止：节点写入中断状态，且不发送回执，因为投递回执会在停止后再次发起一轮。 */
  test('按会话停止：节点写入中断，不投递回执', async () => {
    const cid = conversation()
    router = () =>
      new Response(sse([{ type: 'response.created', response: { id: 'r' } }]), {
        headers: SSE_HEADERS,
      })
    await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })
    expect(subagents.interruptConversation(cid)).toBe(true)

    await until(() => phasesOf('child').includes('interrupted'), '节点写入中断')
    expect(receipts).toEqual([])
    expect(runs.isBusy(cid)).toBe(false)
  })

  /**
   * 原始失败形状：服务关闭时父会话的一轮写为服务关闭，子 agent 的一轮在进程退出之前仍为 running，
   * 下次启动按进程退出回收；同一次关闭在两个会话中显示为两种结论。此处按 `server.ts` 的 `stop()` 的顺序
   * 中止并等待，等待返回之后不再让出事件循环即断言：调用方此时关闭账本并退出进程。
   */
  test('服务退出：等待返回时子 agent 的一轮与节点均已写入终态，中断来源为服务关闭', async () => {
    const cid = conversation()
    const slow = gate()
    router = () => slow.respond()
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })
    const child = res.subagentId as ConversationId
    await until(() => slow.arrived(), '子 agent 的请求已发出')
    expect(listRuns(store, child)[0]?.status).toBe('running')

    runs.interruptAll()
    subagents.interruptAll()
    await Promise.all([runs.idle(), subagents.idle()])

    const [row] = listRuns(store, child)
    expect(row?.status).toBe('interrupted')
    expect(row?.interruption?.source).toBe('server_shutdown')
    expect(row?.errorMessage).toBe('服务已关闭，本轮中断')
    expect(phasesOf('child').at(-1)).toBe('interrupted')
    expect(receipts).toEqual([])
  })

  /**
   * 原始失败形状：解析目标期间按会话停止，派发尚未登记，停止无法到达它；
   * 节点被写为中断后子 agent 照常启动，回执在停止之后再发起一轮。
   */
  test('解析目标期间停止：子 agent 不启动，节点写入中断，不投递回执', async () => {
    const cid = conversation()
    router = say('不应执行')
    const pending = delegate(cid).dispatch({
      target: { kind: 'temp', name: '临时' },
      task: '去查一下',
      ...spot(cid),
    })
    expect(subagents.interruptConversation(cid)).toBe(true)

    expect(await pending).toEqual({ ok: false, error: '已停止' })
    expect(phasesOf('child').at(-1)).toBe('interrupted')
    expect(listChildConversations(store, cid)).toEqual([])
    expect(receipts).toEqual([])
    expect(runs.isBusy(cid)).toBe(false)
  })

  /**
   * 原始失败形状：父会话的模型发现派发有误，却没有任何方式停止该子 agent，只能等它执行完毕。
   * 停止后会话保留：按 id 再次派发即在原会话中继续，即暂停与恢复。
   */
  test('父会话停止单个子 agent：节点写入中断，不投递回执；按 id 再次派发在原会话中继续', async () => {
    const cid = conversation()
    const where = spot(cid)
    const slow = gate()
    router = (body) => (body.includes('乙任务') ? say('乙任务完成')() : slow.respond())
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手' },
      task: '甲任务',
      ...where,
    })
    const id = res.subagentId as ConversationId
    await until(() => slow.arrived(), '子 agent 的请求已发出')
    // 尚未读取的补充指令随停止返回给父会话，不在完成回调中静默丢弃。
    await delegate(cid).dispatch({ target: { subagent: id }, task: '补充：改用第一人称', ...where })
    runs.enqueue(id, { id: 'cmd-receipt', content: '命令已结束', origin: 'command', steer: true })

    expect(delegate(cid).stop(id)).toEqual({
      ok: true,
      name: '写手',
      dropped: ['补充：改用第一人称'],
    })
    expect(runs.queueOf(id)).toEqual([])
    await until(() => phasesOf('child').includes('interrupted'), '节点写入中断')
    expect(members().at(-1)?.state.error).toBe('已由当前会话停止')
    await until(() => !runs.isBusy(cid), '父会话空闲')
    expect(receipts).toEqual([])
    expect(listRuns(store, id)[0]?.interruption?.source).toBe('parent_agent')

    const again = await delegate(cid).dispatch({
      target: { subagent: id },
      task: '乙任务',
      ...where,
    })
    expect(again).toMatchObject({ ok: true, subagentId: id })
    await until(() => receipts.length > 0, '续接后的回执')
    expect(receipts[0]?.content).toContain('乙任务完成')
  })

  /**
   * 原始失败形状：用户只能停止整个会话；单独停止一个子 agent 时，父会话的模型没有发起这次停止，不回执时它无从得知。
   */
  test('用户单独停止一个子 agent：节点写入中断，以失败回执告知父会话，中断来源记为 user', async () => {
    const cid = conversation()
    const slow = gate()
    router = () => slow.respond()
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手' },
      task: '甲任务',
      ...spot(cid),
    })
    const id = res.subagentId as ConversationId
    await until(() => slow.arrived(), '子 agent 的请求已发出')

    expect(subagents.interrupt(cid, id, 'user')).toBe('写手')
    await until(() => phasesOf('child').includes('interrupted'), '节点写入中断')
    expect(members().at(-1)?.state.error).toBe('已由用户停止')
    await until(() => receipts.length > 0, '失败回执')
    expect(receipts[0]?.content).toContain('失败：已由用户停止')
    expect(listRuns(store, id)[0]?.interruption?.source).toBe('user')
    expect(subagents.interrupt(cid, id, 'user')).toBeNull()
  })

  test('停止未在执行或不属于本会话的子 agent 时如实返回失败', async () => {
    const cid = conversation()
    const other = conversation()
    const slow = gate()
    router = () => slow.respond()
    const res = await delegate(other).dispatch({
      target: { kind: 'temp', name: '别处' },
      task: '别处的任务',
      ...spot(other),
    })
    await until(() => slow.arrived(), '别处子 agent 的请求已发出')
    expect(delegate(cid).stop(res.subagentId as string)).toMatchObject({ ok: false })
    expect(delegate(cid).stop('cv_none')).toMatchObject({ ok: false })
    expect(runs.isBusy(other)).toBe(true)
    subagents.interruptConversation(other)
    await until(() => !runs.isBusy(other), '别处子 agent 结束')
  })

  test('没有运行中的子 agent 时停止返回 false', () => {
    const cid = conversation()
    expect(subagents.interruptConversation(cid)).toBe(false)
  })

  /**
   * 原始失败形状：向仍在运行的子 agent 再次派发时返回「已派出」，同一子会话中同时运行两轮，
   * 两轮写入同一批文件；先结束的一轮注销后，子会话与父会话都被报告为空闲。
   * 直接拒绝时模型无法补充指令，只能用 shell 循环等待回执（「留一盏灯」会话中被拒绝 8 次）。
   * 因此任务排入子 agent 自己的队列；它在注入之前结束时，回执列出未送达的指令，队列清空。
   */
  test('子 agent 执行中再次派发：任务作为补充指令排队，不另行启动一轮；结束前未读取时回执列出', async () => {
    const cid = conversation()
    const where = spot(cid)
    const first = gate()
    router = (body) =>
      body.includes('第二项')
        ? new Response(textTurn('第二项完成'), { headers: SSE_HEADERS })
        : first.respond()
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '校对' },
      task: '第一项',
      ...where,
    })
    const child = res.subagentId as ConversationId
    await until(first.arrived, '第一轮请求发出')

    const again = await delegate(cid).dispatch({
      target: { subagent: child },
      task: '第二项',
      ...where,
    })
    expect(again).toEqual({
      ok: true,
      subagentId: child,
      name: '校对',
      kind: 'temp',
      created: false,
      injected: true,
    })
    expect(runs.hasRun(child)).toBe(true)
    expect(runs.isBusy(cid)).toBe(true)

    first.open('第一项完成')
    await until(() => receipts.length === 1 && !runs.isBusy(cid), '第一轮回执')
    expect(listRuns(store, child)).toHaveLength(1)
    expect(receipts[0]?.content).toContain('第一项完成')
    expect(receipts[0]?.content).toContain(
      '以下 1 条补充指令在子 agent 结束前未送达，需要时再次派发：\n- 第二项',
    )
    expect(runs.queueOf(child)).toEqual([])

    const later = await delegate(cid).dispatch({
      target: { subagent: child },
      task: '第二项',
      ...where,
    })
    expect(later.ok).toBe(true)
    await until(() => receipts.length === 2 && !runs.isBusy(cid), '第二轮回执')
    expect(receipts[1]?.content).toContain('第二项完成')
    expect(listRuns(store, child)).toHaveLength(2)
    expect(runs.hasRun(child)).toBe(false)
  })

  test('补充指令在子 agent 的下一个 step 边界注入，同一轮读取并完成，回执不列出未送达的指令', async () => {
    const cid = conversation()
    const where = spot(cid)
    let releaseFirst: (response: Response) => void = () => {}
    let firstArrived = false
    const toolTurn = sse([
      { type: 'response.created', response: { id: 'resp_tool' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'fc_i', call_id: 'call_i', name: 'write_file' },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_i',
        delta: JSON.stringify({ path: 'inject-first.txt', mode: 'create', content: '一\n' }),
      },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
      {
        type: 'response.completed',
        response: {
          id: 'resp_tool',
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ])
    router = (body) => {
      if (body.includes('顺便核对标点')) {
        return new Response(textTurn('两项都完成'), { headers: SSE_HEADERS })
      }
      firstArrived = true
      return new Promise<Response>((resolve) => {
        releaseFirst = resolve
      })
    }
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '编辑' },
      task: '写第一段',
      ...where,
    })
    const child = res.subagentId as ConversationId
    await until(() => firstArrived, '第一次请求发出')
    const extra = await delegate(cid).dispatch({
      target: { subagent: child },
      task: '顺便核对标点',
      ...where,
    })
    expect(extra).toMatchObject({ ok: true, injected: true })
    releaseFirst(new Response(toolTurn, { headers: SSE_HEADERS }))
    await until(() => receipts.length === 1 && !runs.isBusy(cid), '回执')
    expect(receipts[0]?.content).toContain('两项都完成')
    expect(receipts[0]?.content).not.toContain('未送达')
    expect(listRuns(store, child)).toHaveLength(1)
    const injected = listSteps(store, listRuns(store, child)[0]!.id).filter(
      (s) => s.kind === 'user',
    )
    expect(injected.map((s) => s.content)).toEqual(['顺便核对标点'])
  })

  describe('在本轮内等待回执', () => {
    /** 父轮在运行：回执经由 `deliver` 排入父会话的队列，与 `submitMessage` 在父轮运行时的路径相同。 */
    const queued = (cid: ConversationId) =>
      makeDelegate({
        compact: compactMember,
        deps: { store, content, config, bus, runs, subagents },
        workspaceRoot: dir,
        conversationId: cid,
        deliver: (followUp) => runs.enqueue(cid, followUp),
      })

    test('没有正在执行的子 agent 时立即返回 idle', async () => {
      const cid = conversation()
      expect(await queued(cid).awaitReceipt(5_000, new AbortController().signal)).toBe('idle')
    })

    test('回执进入队列即返回 received，回执仍只在队列中', async () => {
      const cid = conversation()
      const slow = gate()
      router = () => slow.respond()
      const port = queued(cid)
      await port.dispatch({ target: { kind: 'temp', name: '审读' }, task: '读一遍', ...spot(cid) })
      await until(slow.arrived, '子 agent 的请求已发出')
      let settled = false
      const waiting = port.awaitReceipt(10_000, new AbortController().signal).then((r) => {
        settled = true
        return r
      })
      // 等待中没有可观察的标志：留出一段时间确认它没有提前返回。
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(settled).toBe(false)
      slow.open('读完了')
      expect(await waiting).toBe('received')
      const queue = runs.queueOf(cid)
      expect(queue).toHaveLength(1)
      expect(queue[0]).toMatchObject({ origin: 'subagent', steer: true })
      expect(queue[0]?.content).toContain('读完了')
      runs.takeNext(cid)
    })

    test('等待期间「调整方向」的消息即返回 message，不经由本方法投递；「排队」的消息不结束等待', async () => {
      const cid = conversation()
      const slow = gate()
      router = () => slow.respond()
      const port = queued(cid)
      await port.dispatch({
        target: { kind: 'temp', name: '长任务' },
        task: '慢慢做',
        ...spot(cid),
      })
      await until(slow.arrived, '子 agent 的请求已发出')
      const waiting = port.awaitReceipt(10_000, new AbortController().signal)
      runs.enqueue(cid, { id: 'u1', content: '先停一下', steer: true })
      expect(await waiting).toBe('message')
      expect(runs.takeSteered(cid).map((f) => f.content)).toEqual(['先停一下'])
      runs.enqueue(cid, { id: 'u2', content: '做完再看这个', steer: false })
      expect(await port.awaitReceipt(300, new AbortController().signal)).toBe('timeout')
      runs.takeNext(cid)
      subagents.interruptConversation(cid)
      await until(() => !runs.isBusy(cid), '子 agent 结束')
    })

    test('两个父会话同时等待：只有子 agent 完成的那个返回，另一个继续等待', async () => {
      const a = conversation()
      const b = conversation()
      const slowA = gate()
      const slowB = gate()
      router = (body) => (body.includes('甲的任务') ? slowA.respond() : slowB.respond())
      await queued(a).dispatch({
        target: { kind: 'temp', name: '甲' },
        task: '甲的任务',
        ...spot(a),
      })
      await queued(b).dispatch({
        target: { kind: 'temp', name: '乙' },
        task: '乙的任务',
        ...spot(b),
      })
      await until(() => slowA.arrived() && slowB.arrived(), '两个子 agent 的请求已发出')
      let bDone = false
      const waitA = queued(a).awaitReceipt(10_000, new AbortController().signal)
      const waitB = queued(b)
        .awaitReceipt(10_000, new AbortController().signal)
        .then((r) => {
          bDone = true
          return r
        })
      slowA.open('甲完成')
      expect(await waitA).toBe('received')
      // 等待中没有可观察的标志：留出一段时间确认乙的等待没有因甲的回执返回。
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(bDone).toBe(false)
      slowB.open('乙完成')
      expect(await waitB).toBe('received')
      runs.takeNext(a)
      runs.takeNext(b)
    })

    test('到期未收到回执返回 timeout；中止时以中止原因拒绝', async () => {
      const cid = conversation()
      const slow = gate()
      router = () => slow.respond()
      const port = queued(cid)
      await port.dispatch({ target: { kind: 'temp', name: '慢' }, task: '慢慢做', ...spot(cid) })
      await until(slow.arrived, '子 agent 的请求已发出')
      expect(await port.awaitReceipt(40, new AbortController().signal)).toBe('timeout')
      const stop = new AbortController()
      const waiting = port.awaitReceipt(10_000, stop.signal)
      stop.abort(new Error('已停止'))
      await expect(waiting).rejects.toThrow('已停止')
      subagents.interruptConversation(cid)
      await until(() => !runs.isBusy(cid), '子 agent 结束')
      expect(runs.queueOf(cid)).toEqual([])
    })
  })

  /**
   * 原始失败形状：同一个子 agent 先后承担几项不相关的任务，名称停留在第一项，
   * 回执与清单按旧名称显示，无法从名称判断它当前承担的任务。
   */
  test('续接时给出名称，子会话标题与回执改用新名称', async () => {
    const cid = conversation()
    const where = spot(cid)
    router = byTask({ 修复版式: '修复完成', 审计源稿: '审计完成' })
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '源稿审计' },
      task: '审计源稿',
      ...where,
    })
    const child = res.subagentId as ConversationId
    await until(() => receipts.length === 1 && !runs.isBusy(cid), '第一轮回执')

    const again = await delegate(cid).dispatch({
      target: { subagent: child, name: '版式修复' },
      task: '修复版式',
      ...where,
    })
    expect(again.ok).toBe(true)
    expect(getConversation(store, child)?.title).toBe('版式修复')
    await until(() => receipts.length === 2 && !runs.isBusy(cid), '第二轮回执')
    expect(receipts[1]?.content).toContain('版式修复')
    expect(receipts[1]?.content).not.toContain('源稿审计')
  })

  test('图节点续接正在执行的子 agent 时该节点失败，检查点回执照常发送', async () => {
    const parent = conversation()
    const first = gate()
    router = () => first.respond()
    const res = await delegate(parent).dispatch({
      target: { kind: 'temp', name: '制作' },
      task: '制作全套',
      ...spot(parent),
    })
    const child = res.subagentId as ConversationId
    await until(first.arrived, '制作请求发出')

    const args = {
      goal: '复核',
      nodes: [
        { id: 'a', subagent: child, task: '补充证据' },
        { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
      ],
    }
    await invoke(parent, run(parent, 'wf-busy'), 1, args, parsedStart(args))
    await until(() => receipts.some((r) => r.content.includes('检查点 审查')), '检查点回执')
    expect(phasesOf('a')).toContain('failed')
    expect(receipts.find((r) => r.content.includes('检查点 审查'))?.content).toContain(
      '子 agent 制作 正在执行，回执返回后再派发',
    )
    expect(listRuns(store, child)).toHaveLength(1)

    first.open('制作完成')
    await until(() => !runs.isBusy(parent), '制作结束')
  })

  test('完成回调只删除本次派发登记的条目', () => {
    const cid = conversation()
    const earlier = new AbortController()
    const later = new AbortController()
    subagents.add(cid, 'cv_child', { name: '校对', kind: 'temp', controller: earlier })
    subagents.add(cid, 'cv_child', { name: '校对', kind: 'temp', controller: later })

    subagents.remove(cid, 'cv_child', earlier)
    expect(subagents.has(cid)).toBe(true)
    subagents.remove(cid, 'cv_child', later)
    expect(subagents.has(cid)).toBe(false)
  })
})

describe('图按事件推进', () => {
  const twoStage = {
    goal: '两段做完',
    nodes: [
      { id: 'a', name: 'a', task: '做 A' },
      { id: 'cp', kind: 'checkpoint', label: '主会话审查', needs: ['a'] },
      { id: 'b', name: 'b', task: '做 B', needs: ['cp'] },
      { id: 'cp2', kind: 'checkpoint', label: '再审查', needs: ['b'] },
    ],
  }

  test('等待用户的上游单独回执，确认后修订原会话才派发下游并到达检查点', async () => {
    const parent = conversation()
    const runId = run(parent, 'wf-wait')
    const chain = {
      goal: '核对并排版',
      nodes: [
        { id: 'last', kind: 'checkpoint', label: '终审', needs: ['cp'] },
        { id: 'a', name: '甲', task: '核对初稿' },
        { id: 'b', name: '乙', task: '排版', needs: ['a'] },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['b'] },
      ],
    }
    script = [submitTodo(waitingTodo), say('需要定稿'), say('已确认的内容'), say('已排版')]
    const first = await invoke(parent, runId, 1, chain, parsedStart(chain))
    const workflowId = first.step.id
    await until(() => receipts.length > 0, '等待条件送达')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.content).toContain('等待用户回复')
    expect(receipts[0]?.content).toContain('用户确认初稿')
    expect(receipts[0]?.content).toContain('checkpointId=cp')
    expect(receipts[0]?.content).not.toContain('失败：')
    expect(phasesOf('b')).toEqual(['waiting'])
    const prior = foldWorkflow(ledger.listWorkflowRecords(store, parent), workflowId)
    expect(prior).toMatchObject({ ok: true, projection: { phase: 'awaiting_user' } })
    const child = listChildConversations(store, parent)[0]!.id
    const args = {
      workflowId,
      checkpointId: 'cp',
      decision: 'revise' as const,
      note: '已确认',
      revisions: [{ nodeId: 'a', instruction: '按定稿完成' }],
    }
    const revised = await invoke(parent, runId, 2, args, { kind: 'review', ...args })
    expect(revised.result.transition?.dispatched).toEqual(['a'])
    await until(() => receipts.length === 2, '排版后的审查回执')
    expect(listRuns(store, child)).toHaveLength(2)
    expect(phasesOf('b')).not.toContain('skipped')
    expect(phasesOf('b').at(-1)).toBe('done')
    expect(receipts[1]?.content).toContain('已排版')
    expect(foldWorkflow(ledger.listWorkflowRecords(store, parent), workflowId)).toMatchObject({
      ok: true,
      projection: { phase: 'waiting_review', checkpointId: 'cp' },
    })
  })

  test('首次派发只派发就绪的节点，全图先标记为等待', async () => {
    const parent = conversation()
    router = byTask({ '做 A': 'A 的产出' })
    const runId = run(parent, 'wf-first')
    const { result } = await invoke(parent, runId, 1, twoStage, parsedStart(twoStage))

    expect(result.ok).toBe(true)
    expect(result.transition?.dispatched).toEqual(['a'])
    expect(result.completed).toBe(false)
    // 刷新之后界面须显示全部节点：未派发的节点也有一条等待状态。
    expect(phasesOf('b')).toEqual(['waiting'])
    await until(() => receipts.length > 0, '检查点回执')
  })

  /**
   * 解析目标需要 await（读取角色库、探测 CLI）。在此期间另一个节点执行完毕会重新推进一次，
   * 而此时该节点在账本中尚无状态：推进器会再次派发它，同一节点因此有两个子 agent。
   */
  test('推进返回时已派发的节点在账本中已是 working', async () => {
    const parent = conversation()
    const slow = gate()
    router = slow.respond
    const runId = run(parent, 'wf-reserve')
    const { step } = await invoke(parent, runId, 1, twoStage, parsedStart(twoStage))

    // 同步断言：此时子 agent 尚未发出请求，节点状态已经是「进行中」。
    const states = (
      listSteps(store, runId).find((s) => s.id === step.id)?.payload as {
        nodes?: Record<string, { phase: string }>
      }
    ).nodes
    expect(states?.a?.phase).toBe('working')

    await until(slow.arrived, '子 agent 发出请求')
    slow.open('A 的产出')
    await until(() => receipts.length > 0, '检查点回执')
  })

  test('一个节点执行完毕后到达检查点：回执列出上游各节点，末行只有 id', async () => {
    const parent = conversation()
    router = byTask({ '做 A': 'A 的产出' })
    const runId = run(parent, 'wf-checkpoint')
    const { step } = await invoke(parent, runId, 1, twoStage, parsedStart(twoStage))
    await until(() => receipts.length > 0, '检查点回执')

    const receipt = receipts[0]!
    expect(receipt.origin).toBe('workflow')
    expect(receipt.content).toContain('[workflow 回执] 检查点 主会话审查 的上游已经全部返回')
    expect(receipt.content).toContain('### a（a）已返回\n用量：输入不足 1 万 token')
    expect(receipt.content).toContain('A 的产出')
    expect(receipt.content).toContain(`workflowId=${step.id}，checkpointId=cp`)
    // 续派方式已写在工具描述中，回执中不再重复。
    expect(receipt.content).not.toContain('approve')
  })

  test('approve 之后派发下一批，全部批准且所有节点均为终态时报告完成', async () => {
    const parent = conversation()
    router = byTask({ '做 A': 'A 的产出', '做 B': 'B 的产出' })
    const runId = run(parent, 'wf-approve')
    const first = await invoke(parent, runId, 1, twoStage, parsedStart(twoStage))
    await until(() => receipts.length > 0, '检查点回执')

    const approveArgs = {
      workflowId: first.step.id,
      checkpointId: 'cp',
      decision: 'approve' as const,
      note: '通过',
    }
    const second = await invoke(parent, runId, 2, approveArgs, {
      kind: 'review',
      ...approveArgs,
      revisions: [],
    })
    expect(second.result.transition?.dispatched).toEqual(['b'])
    expect(second.result.transition?.review).toMatchObject({
      checkpointId: 'cp',
      decision: 'approve',
    })
    await until(() => receipts.length > 1, '第二个检查点回执')
    expect(receipts[1]?.content).toContain('checkpointId=cp2')

    const cp2Args = {
      workflowId: first.step.id,
      checkpointId: 'cp2',
      decision: 'approve' as const,
      note: '收工',
    }
    const third = await invoke(parent, runId, 3, cp2Args, {
      kind: 'review',
      ...cp2Args,
      revisions: [],
    })
    expect(third.result.completed).toBe(true)
  })

  /**
   * 原始失败形状：修订作废了仍在执行的节点，再次派发因其子 agent 仍在执行而被拒绝，节点被写为失败；
   * 原执行完毕时的终态被修订卡片上的失败覆盖，检查点回执写的是「失败：正在执行」，产出不再送达。
   */
  test('作废范围内有节点仍在执行时拒绝修订，该节点的产出照常送达', async () => {
    const parent = conversation()
    const slow = gate()
    router = (body) =>
      body.includes('做 B')
        ? slow.respond()
        : new Response(textTurn('A 的产出'), { headers: SSE_HEADERS })
    const runId = run(parent, 'wf-revise-busy')
    const first = await invoke(parent, runId, 1, twoStage, parsedStart(twoStage))
    await until(() => receipts.length > 0, '检查点回执')

    const approveArgs = {
      workflowId: first.step.id,
      checkpointId: 'cp',
      decision: 'approve' as const,
      note: '通过',
    }
    await invoke(parent, runId, 2, approveArgs, { kind: 'review', ...approveArgs, revisions: [] })
    await until(slow.arrived, 'B 发出请求')

    const reviseArgs = {
      workflowId: first.step.id,
      checkpointId: 'cp',
      decision: 'revise' as const,
      note: '重做',
      revisions: [{ nodeId: 'a', instruction: '重做 A' }],
    }
    const revised = await invoke(parent, runId, 3, reviseArgs, { kind: 'review', ...reviseArgs })
    expect(revised.result).toEqual({ ok: false, error: '节点 b 正在执行，收到其回执后再修订' })
    settleToolStep(store, revised.step.id, 'failure', {
      kind: 'tool_result',
      args: reviseArgs,
      outcome: { status: 'failure', executed: true, message: revised.result.error ?? '' },
    })

    slow.open('B 的产出')
    await until(
      () => receipts.some((r) => r.content.includes('checkpointId=cp2')),
      '第二个检查点回执',
    )
    const receipt = receipts.find((r) => r.content.includes('checkpointId=cp2'))?.content
    expect(receipt).toContain('### b（b）已返回')
    expect(receipt).toContain('B 的产出')
  })

  test('一个节点失败：先单独发送失败回执，其余节点照常执行', async () => {
    const parent = conversation()
    const parallel = {
      goal: '两个候选',
      nodes: [
        { id: 'x', name: 'x', task: '做 X' },
        { id: 'y', name: 'y', task: '做 Y' },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['x', 'y'] },
      ],
    }
    const slow = gate()
    router = (body) => {
      if (body.includes('做 X')) return new Response('脚本没有匹配项', { status: 401 })
      // Y 较慢：失败回执必须在它执行完毕之前到达。
      return slow.respond()
    }
    const runId = run(parent, 'wf-fail')
    await invoke(parent, runId, 1, parallel, parsedStart(parallel))

    await until(() => receipts.length > 0, '失败回执')
    expect(receipts[0]?.origin).toBe('workflow')
    expect(receipts[0]?.content).toContain('[workflow 回执] x（x）失败')
    expect(receipts[0]?.content).toContain('workflowId=')
    expect(receipts[0]?.content).not.toContain('其余格照跑')
    expect(phasesOf('y').at(-1)).toBe('working')

    await until(slow.arrived, 'Y 发出请求')
    slow.open('Y 的产出')
    await until(() => receipts.length > 1, '检查点回执')
    expect(receipts[1]?.content).toContain('检查点 验收 的上游已经全部返回')
    expect(receipts[1]?.content).toContain('### x（x）失败')
  })

  /**
   * 原始失败形状：中断一律不推进图。父会话停止的若是图中最后一个在执行的节点，
   * 之后不再有完成回调推进该图，检查点回执始终不会到达。
   */
  test('父会话停止图中最后一个在执行的节点：检查点回执照常到达，不单独发送该节点的回执', async () => {
    const parent = conversation()
    const slow = gate()
    router = () => slow.respond()
    const graph = {
      goal: '一个节点',
      nodes: [
        { id: 'a', name: 'a', task: '做 A' },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['a'] },
      ],
    }
    const runId = run(parent, 'wf-stop-last')
    await invoke(parent, runId, 1, graph, parsedStart(graph))
    await until(() => slow.arrived(), 'a 的请求已发出')
    const id = members().find((m) => m.nodeId === 'a' && m.state.subagentId)?.state.subagentId
    expect(delegate(parent).stop(id as string)).toMatchObject({ ok: true })

    await until(() => receipts.some((r) => r.content.includes('检查点 验收')), '检查点回执')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.content).toContain('已由当前会话停止')
  })

  test('父会话停止一个节点时其余节点照常执行，检查点回执列出两者', async () => {
    const parent = conversation()
    const slow = gate()
    router = (body) => (body.includes('做 B') ? say('B 的产出')() : slow.respond())
    const graph = {
      goal: '两个节点',
      nodes: [
        { id: 'a', name: 'a', task: '做 A' },
        { id: 'b', name: 'b', task: '做 B' },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['a', 'b'] },
      ],
    }
    const runId = run(parent, 'wf-stop-one')
    await invoke(parent, runId, 1, graph, parsedStart(graph))
    await until(() => slow.arrived(), 'a 的请求已发出')
    const id = members().find((m) => m.nodeId === 'a' && m.state.subagentId)?.state.subagentId
    expect(delegate(parent).stop(id as string)).toMatchObject({ ok: true })

    await until(() => receipts.some((r) => r.content.includes('检查点 验收')), '检查点回执')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.content).toContain('B 的产出')
    expect(receipts[0]?.content).toContain('已由当前会话停止')
  })

  test('上游未成功时下游跳过，检查点仍可到达', async () => {
    const parent = conversation()
    const chain = {
      goal: '串起来',
      nodes: [
        { id: 'a', name: 'a', task: '做 A' },
        { id: 'b', name: 'b', task: '做 B', needs: ['a'] },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['b'] },
      ],
    }
    router = () => new Response('脚本没有匹配项', { status: 401 })
    const runId = run(parent, 'wf-skip')
    await invoke(parent, runId, 1, chain, parsedStart(chain))

    await until(() => phasesOf('b').includes('skipped'), 'b 记为跳过')
    await until(() => receipts.some((r) => r.content.includes('检查点 验收')), '检查点回执')
  })

  /** 图运行时刷新页面须能重新渲染：子会话 id 必须在派发时按节点写入该 step。 */
  test('每个节点的子会话入口按节点落库，节点 id 含点号时也不按路径解析', async () => {
    const parent = conversation()
    const dotted = {
      goal: '两个候选',
      nodes: [
        { id: 'build.glm', name: 'build.glm', task: '做 glm 版' },
        { id: 'build.qwen', name: 'build.qwen', task: '做 qwen 版' },
        { id: 'audit', kind: 'checkpoint', label: '验收', needs: ['build.glm', 'build.qwen'] },
      ],
    }
    router = byTask({ '做 glm 版': 'glm 稿', '做 qwen 版': 'qwen 稿' })
    const runId = run(parent, 'wf-dotted')
    const { step } = await invoke(parent, runId, 1, dotted, parsedStart(dotted))
    await until(() => receipts.length > 0, '检查点回执')

    const replay = listSteps(store, runId).find((s) => s.id === step.id)
    const states = replay?.payload?.kind === 'tool_result' ? replay.payload.nodes : undefined
    expect(Object.keys(states ?? {}).sort()).toEqual(['build.glm', 'build.qwen'])
    for (const state of Object.values(states ?? {})) {
      expect(state.phase).toBe('done')
      expect(state.subagentId).toBeTruthy()
      expect(state.output).toBeTruthy()
    }
  })

  /**
   * 原始失败形状：agent 节点全部失败，主会话仍在检查点批准，此后需要其中一个节点
   * 在其自身的子会话中继续执行。批准即解散时模型只能使用 subagent，而 subagent 每次都新建会话。
   */
  test('approve 之后 revise 仍在首次派发的子会话中续派', async () => {
    const parent = conversation()
    const both = {
      goal: '各做一版',
      nodes: [
        { id: 'build-glm', name: 'build-glm', task: '做 glm 版' },
        { id: 'build-qwen', name: 'build-qwen', task: '做 qwen 版' },
        {
          id: 'audit-builds',
          kind: 'checkpoint',
          label: '主会话验收',
          needs: ['build-glm', 'build-qwen'],
        },
      ],
    }
    router = byTask({
      '做 glm 版': 'glm 初稿',
      '做 qwen 版': 'qwen 初稿',
      '按 bug 列表继续改': 'qwen 修订稿',
    })
    const runId = run(parent, 'wf-reflow')
    const first = await invoke(parent, runId, 1, both, parsedStart(both))
    await until(() => receipts.length > 0, '检查点回执')

    const folded = foldWorkflow(
      listSteps(store, runId)
        .filter((s) => s.toolName === 'workflow')
        .map((s) => ({
          stepId: s.id,
          ...(s.payload?.kind === 'tool_result' && s.payload.args ? { args: s.payload.args } : {}),
          ...(s.payload?.kind === 'tool_result' ? { outcome: s.payload.outcome } : {}),
          ...(s.payload?.kind === 'tool_result' && s.payload.nodes
            ? { nodes: s.payload.nodes }
            : {}),
          status: 'success' as const,
        })),
      first.step.id,
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    const qwenChild = folded.projection.results['build-qwen']?.subagentId
    expect(qwenChild).toBeTruthy()

    const approveArgs = {
      workflowId: first.step.id,
      checkpointId: 'audit-builds',
      decision: 'approve' as const,
      note: '均已产生代码，现批准',
    }
    const approved = await invoke(parent, runId, 2, approveArgs, {
      kind: 'review',
      ...approveArgs,
      revisions: [],
    })
    expect(approved.result.completed).toBe(true)

    const reviseArgs = {
      workflowId: first.step.id,
      checkpointId: 'audit-builds',
      decision: 'revise' as const,
      note: '继续优化 qwen 版',
      revisions: [{ nodeId: 'build-qwen', instruction: '按 bug 列表继续改' }],
    }
    const revised = await invoke(parent, runId, 3, reviseArgs, { kind: 'review', ...reviseArgs })
    expect(revised.result.transition?.dispatched).toEqual(['build-qwen'])
    // 续派到首次派发的子会话，而不是新建会话。
    const lastAsked = () =>
      listMessages(store, qwenChild as ConversationId)
        .filter((message) => message.role === 'user')
        .at(-1)?.content ?? ''
    await until(() => lastAsked().includes('按 bug 列表继续改'), '修订指令进入原有子会话')
  })

  /**
   * 原始失败形状：同一次 revise 点名了上下游两个节点，下游须等待上游执行完毕后的下一次推进才派发。
   * 修订指令只保存在审查那一次推进中时，下游收到的是通用续派指令，审查说明也从未送达子 agent。
   */
  test('同批修订的下游节点在下一次推进中仍收到自己的修订指令与审查说明', async () => {
    const parent = conversation()
    const chain = {
      goal: '先做 a 再做 b',
      nodes: [
        { id: 'a', name: 'a', task: '做 a' },
        { id: 'b', name: 'b', task: '做 b', needs: ['a'] },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['b'] },
      ],
    }
    router = byTask({
      '按意见改 a': 'a 修订稿',
      '按意见改 b': 'b 修订稿',
      '做 a': 'a 初稿',
      '做 b': 'b 初稿',
    })
    const runId = run(parent, 'wf-chain-revise')
    const first = await invoke(parent, runId, 1, chain, parsedStart(chain))
    const checkpointReceipts = () =>
      receipts.filter((r) => r.content.includes(first.step.id) && r.content.includes('检查点 验收'))
    await until(() => checkpointReceipts().length === 1, '检查点回执')

    const folded = foldWorkflow(
      listSteps(store, runId)
        .filter((s) => s.toolName === 'workflow')
        .map((s) => ({
          stepId: s.id,
          ...(s.payload?.kind === 'tool_result' && s.payload.args ? { args: s.payload.args } : {}),
          ...(s.payload?.kind === 'tool_result' ? { outcome: s.payload.outcome } : {}),
          ...(s.payload?.kind === 'tool_result' && s.payload.nodes
            ? { nodes: s.payload.nodes }
            : {}),
          status: 'success' as const,
        })),
      first.step.id,
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    const childB = folded.projection.results.b?.subagentId as ConversationId

    const reviseArgs = {
      workflowId: first.step.id,
      checkpointId: 'cp',
      decision: 'revise' as const,
      note: '页眉统一为左对齐',
      revisions: [
        { nodeId: 'a', instruction: '按意见改 a' },
        { nodeId: 'b', instruction: '按意见改 b' },
      ],
    }
    const revised = await invoke(parent, runId, 2, reviseArgs, { kind: 'review', ...reviseArgs })
    expect(revised.result.transition?.dispatched).toEqual(['a'])

    const lastAsked = () =>
      listMessages(store, childB)
        .filter((message) => message.role === 'user')
        .at(-1)?.content ?? ''
    await until(() => lastAsked().includes('按意见改 b'), '下游节点收到自己的修订指令')
    expect(lastAsked()).toContain('页眉统一为左对齐')
    expect(lastAsked()).toContain('a 修订稿')
    // 等待第二次检查点回执，图中不再有运行中的节点，不影响后续测试。
    await until(() => checkpointReceipts().length === 2, '第二次检查点回执')
  })

  test('首次派发写入失败终态之后 approve 报告重新派发，不报告非待审查状态', async () => {
    const parent = conversation()
    const runId = run(parent, 'wf-dead')
    const args = {
      goal: '目标',
      nodes: [
        { id: 'a', name: 'a', task: '做' },
        { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
      ],
    }
    const step = appendStep(store, {
      runId,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'call_dead',
      status: 'running',
      payload: { kind: 'tool_call', args },
    })
    // 进程退出时的收尾将 running 的 step 原地写为没有 transition 数据的失败终态。
    settleToolStep(store, step.id, 'failure', {
      kind: 'tool_result',
      args,
      outcome: { status: 'failure', executed: true, message: '上一轮在工具执行期间中断' },
    })

    const result = await delegate(parent).runGraph({
      call: {
        kind: 'review',
        workflowId: step.id,
        checkpointId: 'cp',
        decision: 'approve',
        note: '接受',
        revisions: [],
      },
      runId,
      stepId: 'st_dead_review' as StepId,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('已失败，请重新派发')
  })

  test('普通会话不能被伪装成 workflow 子节点续接', async () => {
    const parent = conversation()
    const ordinary = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      title: '普通会话',
    })
    const args = {
      goal: '目标',
      nodes: [
        { id: 'a', subagent: ordinary.id, task: '接着做' },
        { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
      ],
    }
    const runId = run(parent, 'wf-foreign')
    const step = appendStep(store, {
      runId,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'call_foreign',
      status: 'running',
      payload: { kind: 'tool_call', args },
    })
    const result = await delegate(parent).runGraph({
      call: parsedStart(args),
      runId,
      stepId: step.id,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('不在本会话中')
    expect(listRuns(store, ordinary.id)).toHaveLength(0)
  })

  /** 续接已有子 agent 的节点接入其自身的会话：历史保存在该会话中，任务不重复写入。 */
  test('续接已有子 agent 的节点发送到同一条子会话', async () => {
    const parent = conversation()
    const child = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      title: '节点 a',
      source: 'temp',
      parentConversationId: parent,
    })
    appendMessage(store, { conversationId: child.id, role: 'user', content: '先给一个初稿' })
    const args = {
      goal: '目标',
      nodes: [
        { id: 'a', subagent: child.id, task: '补充两条可核验证据' },
        { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
      ],
    }
    router = byTask({ 补充两条可核验证据: '修订稿：已经补充两条证据' })
    const runId = run(parent, 'wf-resume')
    await invoke(parent, runId, 1, args, parsedStart(args))
    await until(
      () =>
        listMessages(store, child.id)
          .filter((message) => message.role === 'user')
          .at(-1)
          ?.content.includes('补充两条可核验证据') === true &&
        receipts.some((receipt) => receipt.content.includes('修订稿：已经补充两条证据')),
      '续接任务与检查点回执',
    )

    expect(
      listMessages(store, child.id)
        .filter((message) => message.role === 'user')
        .at(-1)?.content,
    ).toContain('补充两条可核验证据')
    expect(receipts.some((receipt) => receipt.content.includes('修订稿：已经补充两条证据'))).toBe(
      true,
    )
    expect(listRuns(store, child.id)).toHaveLength(1)
  })
})

/**
 * 变更页合并子 agent 与外部 CLI 的写入，使用真实链路：
 * - 内置子 agent：假 provider 使子会话实际调用 `write_file`，写入记录在子会话的 step 中，
 *   投影按父 step 的 `subagentId` 与执行窗口归入父轮；
 * - 外部 CLI：在 PATH 上放置一个假的 `codex.cmd`，它向工作区写入一个文件，
 *   任务派发期间的工作区观察窗口将路径写入对应的节点，投影从节点中读取。
 */
describe('变更页合并子 agent 与外部 CLI 的写入', () => {
  /** 子会话第一轮：调用 write_file 向工作区写入一个文件。 */
  function writeTurn(path: string, content: string): string {
    return sse([
      { type: 'response.created', response: { id: 'resp_write' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'fc_w', call_id: 'call_w', name: 'write_file' },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_w',
        delta: JSON.stringify({ path, mode: 'create', content }),
      },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
      {
        type: 'response.completed',
        response: {
          id: 'resp_write',
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ])
  }

  /** 父会话中一条有用户消息的轮，派发任务的 step 是真实的一行：投影按它归轮。 */
  function parentTurn(cid: ConversationId, text: string) {
    const user = appendMessage(store, { conversationId: cid, role: 'user', content: text })
    const runId = createRun(store, {
      conversationId: cid,
      workspaceId: workspaceId as never,
      provider: 'p',
      model: 'deepseek-v4-flash',
      clientRequestId: `changes-${cid}`,
      userMessageId: user.id,
      messageIdUpperBound: user.id,
      contextSnapshot: [],
    }).id
    const step = appendStep(store, {
      runId,
      seq: 1,
      kind: 'tool_action',
      toolName: 'subagent',
      status: 'running',
      payload: { kind: 'tool_call', args: { task: text } },
    })
    return { runId, step }
  }

  /** 派发后立即返回：真实循环在派发后立即结束该 step，耗时略超过 100 毫秒，子会话仍在运行。 */
  function settle(stepId: string, task: string) {
    settleToolStep(
      store,
      stepId as StepId,
      'success',
      {
        kind: 'tool_result',
        args: { task },
        outcome: { status: 'success', executed: true, message: '已派出' },
      },
      1,
    )
  }

  test('子会话中的 write_file 出现在父轮中，并标注子 agent 的名称', async () => {
    const cid = conversation()
    const { runId, step } = parentTurn(cid, '派个写手')
    script = [
      () => new Response(writeTurn('sub.txt', 'hello\n'), { headers: SSE_HEADERS }),
      say('写完了'),
    ]

    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手' },
      task: '写一个文件',
      runId,
      stepId: step.id,
    })
    expect(res.ok).toBe(true)
    settle(step.id, '派个写手')
    await until(
      () =>
        members().some(
          (member) =>
            member.nodeId === 'child' &&
            member.state.subagentId === res.subagentId &&
            member.state.phase === 'done',
        ),
      '本次子 agent 进入终态',
    )
    expect(await Bun.file(join(dir, 'sub.txt')).text()).toBe('hello\n')
    // 来源在创建 run 时写入：投影按来源归入轮次，不按时间判断。
    expect(listRuns(store, res.subagentId as ConversationId).at(-1)).toMatchObject({
      dispatchStepId: step.id,
      dispatchNodeId: 'child',
    })
    const page = listConversationChangesPage(store, cid, { limit: 10 })
    expect(page.turns.map((t) => t.text)).toEqual(['派个写手'])
    expect(
      page.turns[0]?.steps.map((s) => [
        s.toolName,
        s.via?.name,
        s.fileChanges.map((c) => [c.path, c.changeType, typeof c.additions === 'number']),
      ]),
    ).toEqual([['write_file', '写手', [['sub.txt', 'created', true]]]])
    expect(page.totals.paths).toEqual(['sub.txt'])
    expect(page.totals.additions).toBeGreaterThan(0)
  })

  test('外部 CLI 修改的文件出现在父轮中，并标注节点名；项目点路径计入，被忽略的缓存不计入', async () => {
    const bin = join(dir, 'fake-bin')
    await mkdir(bin, { recursive: true })
    // 假的 codex：忽略参数，向当前目录写入三个文件（普通文件、项目点路径、被忽略的缓存），
    // 再按 codex 的 jsonl 格式输出一条结果。Windows 使用 npm 的 Node 入口，POSIX 使用 sh 入口。
    await writeFile(
      join(bin, 'codex'),
      [
        '#!/bin/sh',
        'echo made > cli-made.txt',
        'mkdir -p .github/workflows',
        'echo ci > .github/workflows/ci.yml',
        'mkdir -p .profile-cache',
        'echo x > .profile-cache/state.bin',
        `echo '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'`,
        `echo '{"type":"turn.completed"}'`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    await writeFile(
      join(bin, 'codex.cmd'),
      [
        '@ECHO off',
        'SET dp0=%~dp0',
        'SET "_prog=node"',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-cli\\index.js" %*',
        '',
      ].join('\r\n'),
    )
    await mkdir(join(bin, 'node_modules', 'fake-cli'), { recursive: true })
    await writeFile(
      join(bin, 'node_modules', 'fake-cli', 'index.js'),
      `const fs = require('node:fs');
fs.writeFileSync('cli-made.txt', 'made\\n');
fs.mkdirSync('.github/workflows', { recursive: true });
fs.writeFileSync('.github/workflows/ci.yml', 'ci\\n');
fs.mkdirSync('.profile-cache', { recursive: true });
fs.writeFileSync('.profile-cache/state.bin', 'x\\n');
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));`,
    )
    // 观察器的忽略判定查询 git，忽略规则须有来源，因此本测试将夹具目录初始化为仓库。
    const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: dir })
    git('init', '-q', '-b', 'main', '.')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    await writeFile(join(dir, '.gitignore'), '.profile-cache/\n')
    const env = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
    // 只保留假 CLI、系统命令、Git 与 Node 所在目录；凭证按该变量是否有值判定。
    // 必须保留 git：观察器收尾时须启动它判定忽略规则，未找到时只能报告观察范围不完整。
    const gitDir = dirname(Bun.which('git') ?? '')
    const nodeDir = dirname(Bun.which('node') ?? '')
    const sys =
      process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
        : dirname(Bun.which('mkdir') ?? '/bin/mkdir')
    process.env.PATH = [bin, sys, gitDir, nodeDir].join(delimiter)
    process.env.OPENAI_API_KEY = 'sk-test'
    try {
      const cid = conversation()
      const { runId, step } = parentTurn(cid, '派给 codex')
      const res = await delegate(cid).dispatch({
        target: { kind: 'cli', cli: 'codex', name: 'codex 节点' },
        task: '改一个文件',
        runId,
        stepId: step.id,
      })
      expect(res).toMatchObject({ ok: true, kind: 'cli' })
      settle(step.id, '派给 codex')
      await until(
        () => phasesOf('child').some((p) => p === 'done' || p === 'failed'),
        'CLI 进入终态',
      )
      expect(members().at(-1)?.state).toMatchObject({ phase: 'done' })

      expect(await Bun.file(join(dir, 'cli-made.txt')).exists()).toBe(true)
      expect(await Bun.file(join(dir, '.profile-cache', 'state.bin')).exists()).toBe(true)
      const page = listConversationChangesPage(store, cid, { limit: 10 })
      expect(page.turns.map((t) => t.text)).toEqual(['派给 codex'])
      expect(
        page.turns[0]?.steps.map((s) => [
          s.toolName,
          s.via?.name,
          s.fileChanges.map((c) => [c.path, c.changeType, c.additions]).sort(),
        ]),
      ).toEqual([
        [
          'cli',
          'codex 节点',
          [
            ['.github/workflows/ci.yml', 'created', 2],
            ['cli-made.txt', 'created', 2],
          ],
        ],
      ])
      // 项目的点路径计入，被 `.gitignore` 忽略的缓存不计入。
      expect([...page.totals.paths].sort()).toEqual(['.github/workflows/ci.yml', 'cli-made.txt'])
      expect(page.totals.additions).toBe(4)
      expect(page.totals.deletions).toBe(0)
    } finally {
      process.env.PATH = env.PATH
      if (env.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = env.OPENAI_API_KEY
    }
  })

  /**
   * 原始失败形状：外部 CLI 无法启动（`Bun.spawn` 未找到可执行文件）时观察窗口未关闭。窗口先于进程
   * 打开，未关闭的窗口始终排在最前，此后同一工作区的窗口无法收到任何事件，删除也无法报告。
   */
  test('外部 CLI 无法启动时关闭观察窗口，此后的窗口照常收到删除', async () => {
    const bin = join(dir, 'vanished-bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
    await writeFile(join(bin, 'codex.cmd'), '@echo off\r\n')
    const env = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
    process.env.PATH = bin
    process.env.OPENAI_API_KEY = 'sk-test'
    try {
      // 识别结果按 PATH 缓存：先完成识别，然后删除文件，派发任务时 spawn 才会无法找到它。
      expect((await findCli('codex'))?.id).toBe('codex')
      await rm(bin, { recursive: true, force: true })
      const cid = conversation()
      const { runId, step } = parentTurn(cid, '派给不存在的 codex')
      const res = await delegate(cid).dispatch({
        target: { kind: 'cli', cli: 'codex', name: 'codex 节点' },
        task: '改一个文件',
        runId,
        stepId: step.id,
      })
      expect(res).toMatchObject({ ok: true, kind: 'cli' })
      settle(step.id, '派给不存在的 codex')
      // 观察窗口的屏障最多等待 5 秒；必须等待收尾结束后再断言并关闭测试数据库。
      await until(() => phasesOf('child').includes('failed'), 'CLI 进入失败终态', 10_000)
    } finally {
      process.env.PATH = env.PATH
      if (env.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = env.OPENAI_API_KEY
    }

    // 删除只能通过事件观察到，收尾扫描无法补充：前一个窗口未关闭时该删除无法报告。
    await writeFile(join(dir, 'doomed.txt'), 'x\n')
    const window = openChangeWindow(dir, { env: process.env })
    // macOS 的事件流在窗口打开之后异步启动，启动前的删除不产生事件：先等到一个屏障标记被交付。
    for (
      let i = 0;
      !(await Promise.race([settleEvents(dir), Bun.sleep(100).then(() => false)]));
      i++
    ) {
      if (i >= 100) throw new Error('观察器未开始投递事件')
    }
    await rm(join(dir, 'doomed.txt'))
    const got = await window.close()
    expect(got.changes).toContainEqual({ path: 'doomed.txt', changeType: 'deleted' })
  }, 20_000)
})

/**
 * 账本读取失败时派发与收尾不成为未处理的拒绝。`qy serve` 遇到未处理的拒绝即退出进程，
 * 原始失败形状是读取图记录抛出时 sidecar 退出：一条在图节点无法派发时经由 `refuse`，
 * 一条在节点执行完毕的完成回调中，两条都经过推进图时的记录读取。
 */
describe('账本读取失败', () => {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => rejections.push(reason)

  function oneNode(node: Record<string, unknown>) {
    return {
      goal: '一个节点',
      nodes: [node, { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['x'] }],
    }
  }

  async function guarded(check: () => Promise<void>): Promise<void> {
    rejections.length = 0
    process.on('unhandledRejection', onRejection)
    try {
      await check()
      // 拒绝在下一轮事件循环才报告：让出数次之后再断言。
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
      expect(rejections).toEqual([])
    } finally {
      failWorkflowReads = false
      process.off('unhandledRejection', onRejection)
    }
  }

  test('图节点无法派发且读取图记录失败：节点为失败，派发方收到回执', async () => {
    await guarded(async () => {
      const parent = conversation()
      const graph = oneNode({ id: 'x', name: 'x', task: '做 X', model: '不存在的模型' })
      const runId = run(parent, 'wf-read-refuse')
      await invoke(parent, runId, 1, graph, parsedStart(graph))
      // 推进返回之后、节点解析目标之前开始读取失败：解析需要等待读取角色库与探测 CLI。
      failWorkflowReads = true
      await until(() => receipts.length > 0, '回执')
      expect(phasesOf('x').at(-1)).toBe('failed')
      expect(receipts[0]?.origin).toBe('workflow')
      expect(receipts[0]?.content).toContain('的账本无法读取：注入的账本读取失败')
    })
  })

  test('节点执行完毕后读取图记录失败：节点为完成，派发方收到回执', async () => {
    await guarded(async () => {
      const parent = conversation()
      router = (body) => {
        // 成员的请求到达时开始读取失败：完成回调推进图时读取记录。
        if (body.includes('做 X')) failWorkflowReads = true
        return new Response(textTurn('X 的产出'), { headers: SSE_HEADERS })
      }
      const graph = oneNode({ id: 'x', name: 'x', task: '做 X' })
      const runId = run(parent, 'wf-read-complete')
      await invoke(parent, runId, 1, graph, parsedStart(graph))
      await until(() => receipts.length > 0, '回执', 10_000)
      expect(phasesOf('x').at(-1)).toBe('done')
      expect(receipts[0]?.content).toContain('的账本无法读取：注入的账本读取失败')
    })
  })
})

/**
 * 原始失败形状：成员装配 Session 时抛出，派发时的占位不释放，此后该子会话一直被占用，
 * 再次派发的任务排入一个无人消费的队列。装配失败经由 `deps.desktop.available()` 注入：它只在装配成员时读取。
 */
test('成员装配抛出时子会话的占位随之释放，再次派发照常执行', async () => {
  const cid = conversation()
  let failures = 1
  const desktop = {
    available: () => {
      if (failures-- > 0) throw new Error('注入的装配失败')
      return false
    },
  }
  const d = makeDelegate({
    compact: compactMember,
    deps: { store, content, config, bus, runs, subagents, desktop: desktop as never },
    workspaceRoot: dir,
    conversationId: cid,
    deliver: (followUp) => receipts.push(followUp),
  })
  script = [say('第二次完成')]
  const where = spot(cid)
  const first = await d.dispatch({
    target: { kind: 'temp', name: '临时' },
    task: '第一次',
    ...where,
  })
  expect(first.ok).toBe(true)
  await until(() => receipts.length === 1, '第一次的回执')
  expect(receipts[0]?.content).toContain('注入的装配失败')
  const child = first.subagentId as ConversationId
  expect(runs.hasRun(child)).toBe(false)

  const second = await d.dispatch({ target: { subagent: child }, task: '第二次', ...where })
  expect(second).toMatchObject({ ok: true, created: false })
  expect(second).not.toHaveProperty('injected')
  await until(() => receipts.length === 2, '第二次的回执', 10_000)
  expect(receipts[1]?.content).toContain('第二次完成')
  expect(runs.hasRun(child)).toBe(false)
})

test('顶层会话按需加载 subagent 取得可分配模型目录后按 provider/model 派发子 agent', async () => {
  const cid = conversation()
  const seenParentBodies: string[] = []
  let parentStep = 0
  const callTurn = (id: string, name: string, args: Record<string, unknown>) =>
    sse([
      { type: 'response.created', response: { id: `resp_${id}` } },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: id,
          name,
          arguments: JSON.stringify(args),
          status: 'completed',
        },
      },
      {
        type: 'response.completed',
        response: {
          id: `resp_${id}`,
          status: 'completed',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            input_tokens_details: { cached_tokens: 0 },
          },
        },
      },
    ])
  router = (body) => {
    if (body.includes('"model":"qwen/model-3.8"')) {
      return new Response(textTurn('按需子任务已完成'), { headers: SSE_HEADERS })
    }
    seenParentBodies.push(body)
    parentStep++
    if (parentStep === 1) {
      return new Response(callTurn('c_load', 'load_tool', { names: ['subagent'] }), {
        headers: SSE_HEADERS,
      })
    }
    if (parentStep === 2) {
      return new Response(
        callTurn('c_sub', 'subagent', {
          name: '按需核对',
          provider: '另/接口',
          model: 'qwen/model-3.8',
          task: '核对按需派发',
        }),
        { headers: SSE_HEADERS },
      )
    }
    return new Response(textTurn('已派发完成'), { headers: SSE_HEADERS })
  }
  const session = new Session({
    content,
    store,
    config,
    workspaceRoot: dir,
    signal: new AbortController().signal,
    ports: new Ports([provide(DelegatePort, delegate(cid))]),
  })
  for await (const _ev of session.ask('派给指定模型执行核对', cid)) {
    // 消费完整事件流
  }
  await session.dispose()
  await until(() => receipts.length === 1, '按需派发子 agent 回执', 10_000)

  expect(seenParentBodies).toHaveLength(3)
  expect(seenParentBodies[0]).not.toContain('qwen/model-3.8')
  expect(seenParentBodies[1]).toContain('qwen/model-3.8')
  expect(seenParentBodies[1]).toContain('另/接口')
  const children = listChildConversations(store, cid)
  expect(children).toHaveLength(1)
  expect(children[0]?.provider).toBe('另/接口')
  expect(children[0]?.model).toBe('qwen/model-3.8')
  expect(receipts[0]?.content).toContain('按需子任务已完成')
}, 15_000)

describe('同模型有意接续显式交接与隔离边界', () => {
  const teamFile = () => join(dir, '.qy', 'team.json')
  let outsideDir = ''

  beforeAll(async () => {
    outsideDir = await mkdtemp(join(tmpdir(), 'qywork-other-ws-'))
    await writeFile(join(outsideDir, 'secret.ts'), 'export const outside = 1\n', 'utf8')
    await mkdir(dirname(teamFile()), { recursive: true })
    await writeFile(
      teamFile(),
      JSON.stringify({
        roles: [
          {
            id: 'implementer',
            name: '实现者',
            description: '按方案继续完成代码修改与测试',
            systemPrompt: '专注按规范完成实现。',
          },
          {
            id: 'reviewer',
            name: '审查员',
            description: '负责独立代码审查与缺陷排查',
            systemPrompt: '保持独立视角审查改动。',
          },
          {
            id: 'pinned-other',
            name: '异模助手',
            description: '使用另一模型处理任务',
            systemPrompt: '按指令执行。',
            provider: '另/接口',
            model: 'qwen/model-3.8',
          },
          {
            id: 'no-read',
            name: '纯分析',
            description: '无文件读取权限的纯文本角色',
            systemPrompt: '仅根据任务描述回答。',
            allowedTools: [],
          },
        ],
      }),
      'utf8',
    )
  })

  afterAll(async () => {
    if (outsideDir) await rm(outsideDir, { recursive: true, force: true }).catch(() => {})
  })

  test('同模型接续仅传递已核实结论与版本，子会话不能继承父会话的全部替换权限', async () => {
    const rel = 'handoff-unchanged.ts'
    const filePath = join(dir, rel)
    await writeFile(filePath, 'export const timeoutMs = 30_000\n', 'utf8')
    const abs = await resolveInWorkspace(dir, rel)
    const digest = await fileVersionHash(abs)
    const cid = conversation()
    recordFileRead(store, cid, abs, digest)

    const childBodies: string[] = []
    let childTurn = 0
    const callTurn = (id: string, name: string, args: Record<string, unknown>) =>
      sse([
        { type: 'response.created', response: { id: `resp_${id}` } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: `fc_${id}`,
            call_id: id,
            name,
            arguments: JSON.stringify(args),
            status: 'completed',
          },
        },
        {
          type: 'response.completed',
          response: {
            id: `resp_${id}`,
            status: 'completed',
            usage: {
              input_tokens: 60,
              output_tokens: 15,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        },
      ])
    router = (body) => {
      childBodies.push(body)
      childTurn++
      if (childTurn === 1) {
        // 全部替换须依据子会话自己的读取记录。
        return new Response(
          callTurn('c_edit', 'edit_file', {
            path: rel,
            edits: [{ old_string: '30_000', new_string: '60_000', replace_all: true }],
          }),
          { headers: SSE_HEADERS },
        )
      }
      return new Response(textTurn('已确认须先读取再修改'), { headers: SSE_HEADERS })
    }

    const res = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'implementer' },
      task: '接续更新超时配置',
      handoff: {
        mode: 'continuation',
        conclusions: ['超时阈值需按配置中心统一管理'],
        files: [
          {
            path: rel,
            lines: '1-5',
            summary: 'timeoutMs 当前为 30_000',
          },
        ],
      },
      ...spot(cid),
    })
    expect(res.ok).toBe(true)
    expect(res.note).toBeUndefined()
    await until(() => receipts.length === 1, '同模型接续子任务回执', 10_000)

    expect(childBodies.length).toBe(2)
    // 首轮输入包含原任务、结论、文件路径、行范围、真实 sha256 前缀、已核实要点，并明确区分未变与已掌握全文。
    expect(childBodies[0]).toContain('接续更新超时配置')
    expect(childBodies[0]).toContain('超时阈值需按配置中心统一管理')
    expect(childBodies[0]).toContain(rel)
    expect(childBodies[0]).toContain('1-5')
    expect(childBodies[0]).toContain(`sha256:${digest.slice(0, 12)}`)
    expect(childBodies[0]).toContain('版本未变')
    expect(childBodies[0]).toContain('timeoutMs 当前为 30_000')
    expect(childBodies[0]).toContain('不代表你已掌握全文')
    // 交接不登记子会话的文件版本。
    expect(fileReadHash(store, res.subagentId as ConversationId, abs)).toBeNull()
    expect(childBodies[1]).toContain('尚未登记文件版本')
    expect(await Bun.file(filePath).text()).toBe('export const timeoutMs = 30_000\n')
  }, 15_000)

  test('省略 handoff 时即使提及父会话已读文件也不自动共享父结论或读取记录', async () => {
    const rel = 'handoff-opt-in.ts'
    const filePath = join(dir, rel)
    await writeFile(filePath, 'export const flag = true\n', 'utf8')
    const abs = await resolveInWorkspace(dir, rel)
    const cid = conversation()
    recordFileRead(store, cid, abs, await fileVersionHash(abs))

    const childBodies: string[] = []
    router = (body) => {
      childBodies.push(body)
      return new Response(textTurn('独立检查完毕'), { headers: SSE_HEADERS })
    }
    const res = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'reviewer' },
      task: `请检查 ${rel} 的实现`,
      ...spot(cid),
    })
    expect(res.ok).toBe(true)
    await until(() => receipts.length === 1, '未带 handoff 的审查回执', 10_000)
    expect(childBodies[0]).not.toContain('父会话交接')
    expect(childBodies[0]).not.toContain('sha256:')
    expect(fileReadHash(store, res.subagentId as ConversationId, abs)).toBeNull()
  }, 10_000)

  test('文件版本变化或无法核实时作废原要点并要求重读，同时通过 note 告知父会话', async () => {
    const changedRel = 'handoff-changed.ts'
    const unreadRel = 'handoff-unread.ts'
    const missingRel = 'handoff-missing.ts'
    const changedPath = join(dir, changedRel)
    const unreadPath = join(dir, unreadRel)
    await writeFile(changedPath, 'export const v = 1\n', 'utf8')
    await writeFile(unreadPath, 'export const u = 1\n', 'utf8')
    const changedAbs = await resolveInWorkspace(dir, changedRel)
    const baselineHash = await fileVersionHash(changedAbs)
    const cid = conversation()
    recordFileRead(store, cid, changedAbs, baselineHash)
    // 派发前磁盘内容发生变化。
    await writeFile(changedPath, 'export const v = 2\n', 'utf8')
    const currentHash = await fileVersionHash(changedAbs)

    const childBodies: string[] = []
    router = (body) => {
      childBodies.push(body)
      return new Response(textTurn('已重新核实'), { headers: SSE_HEADERS })
    }
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '续作实现' },
      task: '根据评审意见修复配置模块',
      handoff: {
        mode: 'continuation',
        conclusions: ['v 原为 1，需要改为支持动态加载'],
        files: [
          {
            path: changedRel,
            summary: '过时的旧要点：v 等于 1',
          },
          {
            path: unreadRel,
            summary: '未经读取的要点：u 等于 1',
          },
          {
            path: missingRel,
            summary: '不存在文件的要点',
          },
        ],
      },
      ...spot(cid),
    })
    expect(res.ok).toBe(true)
    expect(res.note).toContain('1 个文件版本已变化')
    expect(res.note).toContain('2 个文件无法核实版本')
    await until(() => receipts.length === 1, '版本变化交接回执', 10_000)

    const sentPrompt = childBodies[0] ?? ''
    expect(sentPrompt).toContain('版本已变化')
    expect(sentPrompt).toContain(`sha256:${baselineHash.slice(0, 12)}`)
    expect(sentPrompt).toContain(`sha256:${currentHash.slice(0, 12)}`)
    expect(sentPrompt).toContain('无法核实版本')
    expect(sentPrompt).toContain('必须先 read_file 重新读取')
    expect(sentPrompt).toContain('不可直接采信')
    // 过期与无法核实文件的 summary 不得注入给子任务。
    expect(sentPrompt).not.toContain('过时的旧要点：v 等于 1')
    expect(sentPrompt).not.toContain('未经读取的要点：u 等于 1')
    expect(sentPrompt).not.toContain('不存在文件的要点')

    // 显式提供版本前缀时：与磁盘当前哈希匹配则判为未变，不匹配判为版本已变化，非法格式判为无法核实。
    const parent = getConversation(store, cid)!
    const explicit = await prepareSubagentHandoff({
      handoff: {
        mode: 'continuation',
        files: [
          {
            path: changedRel,
            version: `sha256:${currentHash.slice(0, 12)}`,
            summary: '最新要点：v 为 2',
          },
          { path: unreadRel, version: 'sha256:000000000000', summary: '不匹配要点' },
          { path: unreadRel, version: 'v1', summary: '非法版本要点' },
        ],
      },
      task: '核对显式版本',
      workspaceRoot: dir,
      parent,
      target: {
        workspaceId: parent.workspaceId,
        provider: parent.provider,
        model: parent.model,
        title: '续作实现',
        source: 'temp',
      },
      role: null,
      cli: null,
      parentReadHash: () => null,
    })
    expect(explicit.ok).toBe(true)
    if (explicit.ok) {
      expect(explicit.prompt).toContain('最新要点：v 为 2')
      expect(explicit.prompt).not.toContain('不匹配要点')
      expect(explicit.prompt).not.toContain('非法版本要点')
      expect(explicit.prompt).toContain('版本已变化')
      expect(explicit.prompt).toContain('提供的版本标识格式无法核对')
      expect(explicit.note).toContain('1 个文件版本已变化')
      expect(explicit.note).toContain('1 个文件无法核实版本')
    }
  }, 10_000)

  test('跨工作区路径、逃逸联接、凭证文件与无权限场景均严格拒绝且不创建空子会话', async () => {
    await writeFile(join(dir, 'id_rsa'), 'PRIVATE-KEY-PLACEHOLDER\n', 'utf8')
    await writeFile(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=placeholder\n', 'utf8')
    await writeFile(join(dir, 'ok-inside.ts'), 'export const x = 1\n', 'utf8')
    const linkDir = join(dir, 'escape-link')
    let createdLink = false
    try {
      await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      createdLink = true
    } catch {
      // 部分受限环境禁止创建链接时跳过链接单项，其余跨区用例照常执行。
    }
    const cid = conversation()
    const at = spot(cid)
    let providerHits = 0
    router = () => {
      providerHits++
      return new Response(textTurn('不应到达'), { headers: SSE_HEADERS })
    }

    const refusedPaths = [
      '../secret.ts',
      join(outsideDir, 'secret.ts'),
      'id_rsa',
      '.npmrc',
      ...(createdLink ? ['escape-link/secret.ts'] : []),
    ]
    for (const badPath of refusedPaths) {
      const res = await delegate(cid).dispatch({
        target: { kind: 'temp', name: '续作实现' },
        task: '继续处理',
        handoff: {
          mode: 'continuation',
          files: [{ path: badPath, summary: '不应传递' }],
        },
        ...at,
      })
      expect(res.ok).toBe(false)
    }
    // 无 read_file 权限的纯分析角色不得接收 handoff.files。
    const noReadRes = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'no-read' },
      task: '继续分析',
      handoff: {
        mode: 'continuation',
        files: [{ path: 'ok-inside.ts', summary: 'x 为 1' }],
      },
      ...at,
    })
    expect(noReadRes.ok).toBe(false)
    expect(noReadRes.error).toContain('read_file')

    // 校验失败均发生在创建子会话之前，不留下空子会话，不发送模型请求。
    expect(listChildConversations(store, cid)).toHaveLength(0)
    expect(providerHits).toBe(0)

    // 底层文件系统返回 EACCES 与跨工作区子会话记录同样被拒绝。
    const parent = getConversation(store, cid)!
    const eacces = await prepareSubagentHandoff({
      handoff: { mode: 'continuation', files: [{ path: 'ok-inside.ts' }] },
      task: '继续处理',
      workspaceRoot: dir,
      parent,
      target: {
        workspaceId: parent.workspaceId,
        provider: parent.provider,
        model: parent.model,
        title: '续作实现',
        source: 'temp',
      },
      role: null,
      cli: null,
      parentReadHash: () => null,
      probe: {
        statFile: async () => {
          const err = new Error('permission denied') as NodeJS.ErrnoException
          err.code = 'EACCES'
          throw err
        },
        hashFile: async () => 'unused',
      },
    })
    expect(eacces.ok).toBe(false)
    if (!eacces.ok) expect(eacces.error).toContain('没有读取权限')

    const crossWs = await prepareSubagentHandoff({
      handoff: { mode: 'continuation', conclusions: ['事实'] },
      task: '继续处理',
      workspaceRoot: dir,
      parent,
      target: {
        workspaceId: 'ws_other',
        provider: parent.provider,
        model: parent.model,
        title: '续作实现',
        source: 'temp',
      },
      role: null,
      cli: null,
      parentReadHash: () => null,
    })
    expect(crossWs.ok).toBe(false)
    if (!crossWs.ok) expect(crossWs.error).toContain('跨工作区')
  }, 10_000)

  test('独立评审任务与其他模型、外部 CLI 均禁止注入父会话结论', async () => {
    const cid = conversation()
    const at = spot(cid)
    let providerHits = 0
    router = () => {
      providerHits++
      return new Response(textTurn('不应到达'), { headers: SSE_HEADERS })
    }
    const handoff = {
      mode: 'continuation' as const,
      conclusions: ['父会话结论：实现已无缺陷'],
    }

    // 1. 审查角色、独立评审标题、独立评审指令均拒绝注入父结论。
    const reviewRole = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'reviewer' },
      task: '查看本次变更',
      handoff,
      ...at,
    })
    expect(reviewRole.ok).toBe(false)
    expect(reviewRole.error).toContain('独立评审')

    const reviewTemp = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '独立评审' },
      task: '评估实现质量',
      handoff,
      ...at,
    })
    expect(reviewTemp.ok).toBe(false)
    expect(reviewTemp.error).toContain('独立评审')

    const reviewTask = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '助手' },
      task: '请对本次修改做独立评审',
      handoff,
      ...at,
    })
    expect(reviewTask.ok).toBe(false)
    expect(reviewTask.error).toContain('独立评审')

    // 2. 显式指定其他模型、固定其他模型的角色均拒绝。
    const explicitOther = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '续作' },
      provider: '另/接口',
      model: 'qwen/model-3.8',
      task: '继续实现',
      handoff,
      ...at,
    })
    expect(explicitOther.ok).toBe(false)
    expect(explicitOther.error).toContain('同模型')

    const pinnedRoleOther = await delegate(cid).dispatch({
      target: { kind: 'role', role: 'pinned-other' },
      task: '继续实现',
      handoff,
      ...at,
    })
    expect(pinnedRoleOther.ok).toBe(false)
    expect(pinnedRoleOther.error).toContain('同模型')

    // 3. 外部 CLI 拒绝注入父结论。
    await withCliOutput(
      'codex',
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } }),
      0,
      async () => {
        const cliRes = await delegate(cid).dispatch({
          target: { kind: 'cli', cli: 'codex' },
          task: '继续实现',
          handoff,
          ...at,
        })
        expect(cliRes.ok).toBe(false)
        expect(cliRes.error).toContain('外部 CLI')
      },
    )
    expect(listChildConversations(store, cid)).toHaveLength(0)
    expect(providerHits).toBe(0)

    // 4. 续接已有子 agent 时，若父会话已切换为其他模型，则不得再传递父结论。
    const created = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '续作实现' },
      task: '首轮任务',
      ...at,
    })
    expect(created.ok).toBe(true)
    await until(() => receipts.length === 1, '首轮同模型子任务回执', 10_000)
    setConversationModel(store, cid, { provider: '另/接口', model: 'qwen/model-3.8' })
    const switchedResume = await delegate(cid).dispatch({
      target: { subagent: created.subagentId! },
      task: '继续下一阶段',
      handoff,
      ...at,
    })
    expect(switchedResume.ok).toBe(false)
    expect(switchedResume.error).toContain('同模型')
    expect(providerHits).toBe(1)
  }, 15_000)
})
