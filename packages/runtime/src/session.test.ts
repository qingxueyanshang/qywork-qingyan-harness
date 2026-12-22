/**
 * Session 的装配结果：工具集与角色约束。
 *
 * 覆盖范围：`session.ts`（构造时的工具注册）、`session/` 下的权限裁决、工具上下文、扩展装载与附件，
 * 以及 `session/turn/` 的准备、建行与收尾。
 *
 * 不测试完整执行一轮：完整执行需要真实 provider，由 scripts/smoke-serve.ts 覆盖。
 * 此处测试装配结果，因为 Agent Team 的角色隔离完全建立在装配结果之上：
 * 「只读」角色的 allowedTools 未生效时，该角色仍能修改文件，而配置表面上正确。
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  DelegatePort,
  deliveredTokens,
  materialize,
  mediaCapabilitiesOf,
  Ports,
  provide,
  runDensity,
  type ToolContext,
} from '@qywork/agent'
import {
  buildAdapter,
  DEFAULT_DENSITY,
  type LlmAdapter,
  lookupModel,
  textFeatures,
} from '@qywork/ai'
import type { AgentEvent, ConversationId } from '@qywork/core'
import { parseMcpConfig } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  ContentStore,
  createConversation,
  createRun,
  fileReadHash,
  getConversation,
  getRun,
  listConversations,
  listMessages,
  listRecentConversations,
  listRunContextSnapshots,
  listWorkspaces,
  Store,
  setConversationMode,
  setConversationTitle,
  setStepNodeState,
  settleToolStep,
  upsertWorkspace,
} from '@qywork/store'
import { BrowserPort, FileReadPort, HistoryPort } from '@qywork/tools'
import { NO_MODEL_MESSAGE, profileOf, type QyConfig } from './config.ts'
import { approveMcpServers } from './mcp-approvals.ts'
import { outputLimitNote } from './prompt.ts'
import { withAttachments } from './session/attachments.ts'
import { loadExtensionTools } from './session/extension-tools.ts'
import * as permission from './session/permission.ts'
import { makeToolContext } from './session/tool-context.ts'
import * as drive from './session/turn/drive.ts'
import { prepareTurn } from './session/turn/prepare.ts'
import type { AskOptions, SessionState } from './session/types.ts'
import { Session } from './session.ts'

const blobs = new ContentStore(':memory:')

/** `Session` 的私有状态：以下用例经它读取工具表，或直接调用 `session/` 下的实现。 */
function stateOf(s: Session): SessionState {
  return (s as unknown as { state: SessionState }).state
}

const config: QyConfig = {
  active: { provider: 'p', model: 'deepseek-v4-flash' },
  providers: {
    p: {
      kind: 'openai_chat_completions',
      apiKey: 'sk-x',
      baseUrl: 'https://relay.example/v1',
      models: { 'deepseek-v4-flash': {} },
    },
  },
}

async function session(over: Partial<ConstructorParameters<typeof Session>[0]> = {}) {
  const store = new Store({ path: ':memory:' })
  const s = new Session({
    content: blobs,
    store,
    config,
    workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-sess-')),
    signal: new AbortController().signal,
    ...over,
  })
  // 工具表是私有的，经由公开的 `schemas()` 读取：测试的是模型实际取得的内容。
  const names = () =>
    stateOf(s)
      .registry.schemas()
      .map((t) => t.name)
  return { s, store, names }
}

/** 按 `ask` 的方式解析本轮规格，再构造工具上下文。 */
function toolContext(s: Session, runId: string, target: string, conv: string): ToolContext {
  const state = stateOf(s)
  const inner = { makeToolContext } as unknown as {
    makeToolContext(
      st: SessionState,
      r: string,
      e: () => void,
      t: string,
      a: LlmAdapter,
      c: string,
    ): ToolContext
  }
  const adapter = buildAdapter(profileOf(state.opts.config, target))
  return inner.makeToolContext(state, runId, () => {}, target, adapter, conv)
}

const delegate: DelegatePort = {
  compact: async () => {
    throw new Error('本用例不应压缩子会话')
  },
  resolveModel: (name, provider) => ({ provider: provider ?? 'p', model: name, effortLevels: [] }),
  targets: async () => ({
    roles: [{ id: 'reviewer', name: '审查员', description: '看代码', provider: 'p', model: 'm' }],
    clis: [{ id: 'codex', vendor: 'OpenAI', connected: true }],
  }),
  subagents: async () => [
    {
      id: 'cv_sub',
      kind: 'temp',
      name: '查资料',
      provider: 'p',
      model: 'm',
      status: 'idle',
      resumable: true,
    },
    {
      id: 'cv_cli',
      kind: 'cli',
      name: 'OpenAI codex',
      provider: 'cli',
      model: 'codex',
      status: 'idle',
      resumable: false,
    },
  ],
  dispatch: async () => ({ ok: true, subagentId: 'cv_stub' }),
  runGraph: async () => ({ ok: true }),
  inflight: () => [],
  awaitReceipt: async () => 'idle' as const,
  stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
}

test('实时重试原因与账本一样脱敏，不把配置密钥显示到等待状态', async () => {
  const secret = 'test-retry-key-123456'
  const { s, store } = await session({
    config: { ...config, providers: { p: { ...config.providers.p!, apiKey: secret } } },
  })
  const reason = `连接失败 ${secret}`
  const mock = spyOn(
    drive as unknown as { makeLoop(): { run(): AsyncGenerator<AgentEvent> } },
    'makeLoop',
  ).mockReturnValue({
    async *run() {
      yield {
        type: 'run.retrying',
        runId: 'rn_retry' as never,
        requestId: 'pr_retry',
        attempt: 1,
        max: 5,
        reason,
        backoffMs: 0,
        at: 1,
      }
    },
  })
  try {
    let observed: string | undefined
    for await (const ev of s.ask('检查重试状态')) {
      if (ev.type === 'run.retrying') observed = ev.reason
    }
    expect(observed).toContain('连接失败')
    expect(observed).not.toContain(secret)
  } finally {
    mock.mockRestore()
    await s.dispose()
    store.close()
  }
})

test('生成器内抛出异常时 run 记为失败并保留原文，不记为用户中断', async () => {
  const { s, store } = await session()
  const mock = spyOn(
    drive as unknown as { makeLoop(): { run(): AsyncGenerator<AgentEvent> } },
    'makeLoop',
  ).mockReturnValue({
    async *run() {
      yield* [] as AgentEvent[]
      throw new Error('装配失败')
    },
  })
  try {
    let runId: string | undefined
    const drain = async () => {
      for await (const ev of s.ask('触发异常')) if (ev.type === 'run.started') runId = ev.runId
    }
    await expect(drain()).rejects.toThrow('装配失败')
    const run = getRun(store, runId as never)
    expect(run).toMatchObject({
      status: 'failed',
      stopReason: 'provider_error',
      errorMessage: '装配失败',
      errorCode: 'internal_error',
    })
  } finally {
    mock.mockRestore()
    await s.dispose()
    store.close()
  }
})

/**
 * 准备阶段（此处为派发目标查询）期间收到停止：与轮次中途的停止同一终态。用户消息与 run 行照常写入，
 * 本轮以 user_interrupt 结束，不发出模型请求。原始失败形状：准备阶段的停止使用户消息不落库，
 * 界面上已显示的消息刷新后消失。
 */
test('准备阶段信号中止：用户消息落库，本轮以用户中断结束，不发出模型请求', async () => {
  const controller = new AbortController()
  let entered = () => {}
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { s, store } = await session({
    signal: controller.signal,
    ports: new Ports([
      provide(DelegatePort, {
        ...delegate,
        targets: async () => {
          entered()
          await held
          return delegate.targets()
        },
      }),
    ]),
  })
  try {
    const events: AgentEvent[] = []
    const asking = (async () => {
      for await (const ev of s.ask('准备阶段停止')) events.push(ev)
    })()
    await reached
    const reason = { source: 'user', observedAt: Date.now() }
    controller.abort(reason)
    release()

    await asking
    expect(events.map((e) => e.type)).toEqual([
      'conversation.updated',
      'run.started',
      'run.finished',
    ])
    expect(events.at(-1)).toMatchObject({ status: 'interrupted', stopReason: 'user_interrupt' })
    expect(store.db.query('SELECT content FROM messages').all()).toEqual([
      { content: '准备阶段停止' },
    ])
    const rows = store.db
      .query<{ status: string; stop_reason: string; interruption_detail: string }, []>(
        'SELECT status, stop_reason, interruption_detail FROM runs',
      )
      .all()
    expect(rows.map((r) => [r.status, r.stop_reason])).toEqual([['interrupted', 'user_interrupt']])
    expect(JSON.parse(rows[0]!.interruption_detail)).toMatchObject({ source: 'user' })
    expect(store.db.query('SELECT COUNT(*) AS n FROM provider_requests').get()).toEqual({ n: 0 })
  } finally {
    release()
    await s.dispose()
    store.close()
  }
})

/** 原始失败形状：run 行写入之后、心跳与收尾开始之前的读取抛出，run 行停留在 running。 */
test('写入 run 行之后的第一次读取失败：run 行以失败结束，不停留在 running', async () => {
  const { s, store } = await session()
  let armed = false
  let depth = 0
  const tx = store.tx.bind(store)
  const txSpy = spyOn(store, 'tx').mockImplementation(<T>(fn: () => T): T => {
    depth++
    try {
      const out = tx(fn)
      // 最外层事务返回 run 行即创建轮次的事务已提交：其后的第一次读取是注入失败的位置。
      // `createRun` 自身也开启事务，嵌套在其中的一层不计。
      if (depth === 1 && out !== null && typeof out === 'object' && 'messageIdUpperBound' in out) {
        armed = true
      }
      return out
    } finally {
      depth--
    }
  })
  const query = store.db.query.bind(store.db)
  const querySpy = spyOn(store.db, 'query').mockImplementation(((sql: string) => {
    if (armed) {
      armed = false
      throw new Error('注入的读取失败')
    }
    return query(sql)
  }) as typeof store.db.query)
  try {
    const seen: string[] = []
    const drain = async () => {
      for await (const ev of s.ask('读取失败')) seen.push(ev.type)
    }
    await expect(drain()).rejects.toThrow('注入的读取失败')
    expect(seen).toEqual([])
    txSpy.mockRestore()
    querySpy.mockRestore()
    expect(store.db.query('SELECT status, stop_reason, error_message FROM runs').all()).toEqual([
      { status: 'failed', stop_reason: 'provider_error', error_message: '注入的读取失败' },
    ])
  } finally {
    txSpy.mockRestore()
    querySpy.mockRestore()
    await s.dispose()
    store.close()
  }
})

/** 原始失败形状：生成器被提前关闭时，收尾逐条读取 step 并解析 payload，payload 损坏时抛出，run 行停留在 running。 */
test('提前关闭生成器而本轮 step 的 payload 损坏：run 行仍以中断结束', async () => {
  const { s, store } = await session()
  const mock = spyOn(
    drive as unknown as {
      makeLoop(): { run(input: { runId: string }): AsyncGenerator<AgentEvent> }
    },
    'makeLoop',
  ).mockReturnValue({
    async *run(input) {
      const step = appendStep(store, {
        runId: input.runId as never,
        seq: 1,
        kind: 'text',
        content: '已写出的正文',
        status: 'done',
      })
      store.db.run(`UPDATE steps SET payload = '{' WHERE id = ?`, [step.id])
      yield {
        type: 'text.delta',
        runId: input.runId as never,
        stepId: step.id,
        delta: '正文',
        at: 1,
      }
    },
  })
  try {
    for await (const ev of s.ask('读到损坏的 step')) if (ev.type === 'text.delta') break
    expect(store.db.query('SELECT status, stop_reason FROM runs').all()).toEqual([
      { status: 'interrupted', stop_reason: 'user_interrupt' },
    ])
  } finally {
    mock.mockRestore()
    await s.dispose()
    store.close()
  }
})

/** 原始失败形状：一轮结束时处理临时目录抛出，`run.finished` 不再发出，界面停留在运行中直到收到忙闲事件。 */
test('处理临时目录时读取账本失败：run.finished 照常发出', async () => {
  const { s, store } = await session()
  // 准备阶段同样读取待办清单：本轮结束之前才开始注入。
  let armed = false
  const loop = spyOn(
    drive as unknown as {
      makeLoop(): { run(input: { runId: string }): AsyncGenerator<AgentEvent> }
    },
    'makeLoop',
  ).mockReturnValue({
    async *run(input) {
      armed = true
      yield {
        type: 'run.finished',
        runId: input.runId as never,
        status: 'done',
        stopReason: 'completed',
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 0,
          currency: 'USD',
          turns: [],
        },
        fileChanges: [],
      } as unknown as AgentEvent
    },
  })
  // 临时目录的处理先读取本轮的待办清单：在此注入读取失败。
  const query = store.db.query.bind(store.db)
  const reads = spyOn(store.db, 'query').mockImplementation(((sql: string) => {
    if (armed && sql.includes("s.tool_name = 'write_todos'")) throw new Error('注入的读取失败')
    return query(sql)
  }) as typeof store.db.query)
  try {
    const seen: string[] = []
    for await (const ev of s.ask('收尾')) seen.push(ev.type)
    expect(seen).toContain('run.finished')
  } finally {
    reads.mockRestore()
    loop.mockRestore()
    await s.dispose()
    store.close()
  }
})

describe('派发工具只提供给有派发通道的会话', () => {
  test('顶层会话有 define_role、subagent、workflow；成员会话均没有', async () => {
    const top = await session({ ports: new Ports([provide(DelegatePort, delegate)]) })
    expect(top.names()).toContain('define_role')
    expect(top.names()).toContain('subagent')
    expect(top.names()).toContain('workflow')
    await top.s.dispose()
    top.store.close()
    const member = await session()
    expect(member.names()).not.toContain('define_role')
    expect(member.names()).not.toContain('subagent')
    expect(member.names()).not.toContain('workflow')
    await member.s.dispose()
    member.store.close()
  })
})

describe('成员会话只读取记忆', () => {
  test('顶层会话有写入、删除与迁移记忆的工具；成员会话只有 read_memory', async () => {
    const memoryTools = ['read_memory', 'write_memory', 'delete_memory', 'move_memory']
    const top = await session()
    expect(top.names()).toEqual(expect.arrayContaining(memoryTools))
    await top.s.dispose()
    top.store.close()
    const member = await session({ member: true })
    expect(member.names().filter((n) => memoryTools.includes(n))).toEqual(['read_memory'])
    await member.s.dispose()
    member.store.close()
  })
})

/** 浅色噪点 PNG（真实编码，可解码）。runtime 不直接依赖图像库，按 PNG 格式手工拼装。 */
function noisyPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(Bun.hash.crc32(body) >>> 0, body.length + 4)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  // 带噪点的灰度：纯色图压缩后比缩小再编码的结果还小，`shrinkImage` 会原样发送，无法测试缩小。
  let seed = 7
  const raw = Buffer.concat(
    Array.from({ length: height }, () => {
      const row = Buffer.alloc(1 + width * 3)
      for (let i = 1; i < row.length; i++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
        row[i] = 128 + (seed >>> 25)
      }
      return row
    }),
  )
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('附件请求形状', () => {
  /** 1×1 的 PNG：在缩放上限与 300 KB 以内，按原样编码。 */
  const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const attachment = (name: string, type: 'image' | 'video' | 'file') => ({
    type,
    name,
    mime: '',
    size: 0,
    path: name,
  })

  /** 每一轮的图片都放入内容块，正文中保留名称与路径：媒体被移出之后模型依据该行定位原文件。 */
  test('图片编码为 base64 图像块，正文保留名称与路径', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    await writeFile(join(root, 'chart.png'), PNG_1X1)
    const out = await withAttachments(root, '分析这张图', [attachment('chart.png', 'image')])
    expect(out).toEqual([
      {
        type: 'image',
        mimeType: 'image/png',
        source: { kind: 'base64', data: PNG_1X1.toString('base64') },
        attachmentBytes: PNG_1X1.length,
      },
      { type: 'text', text: expect.stringContaining('分析这张图') },
    ])
    const text = (out as { type: string; text?: string }[])[1]!.text!
    expect(text).toContain(`（附件 chart.png：${join(root, 'chart.png').replaceAll('\\', '/')}）`)
  })

  test('音频附件按请求能力内联或说明未发送，不影响同条消息中的图片、路径与正文', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    const names = [
      'voice.WAV',
      'music.mp3',
      'talk.m4a',
      'clip.ogg',
      'clip.opus',
      'clip.aac',
      'clip.flac',
      'raw.pcm',
    ]
    for (const name of names) await writeFile(join(root, name), Buffer.alloc(64))
    await writeFile(join(root, 'chart.png'), PNG_1X1)
    const mixed = await withAttachments(root, '分析附件', [
      ...names.map((name) => attachment(name, 'file')),
      attachment('chart.png', 'image'),
    ])
    if (!Array.isArray(mixed)) throw new Error('缺少媒体块')
    const model = 'gpt-6.3-astra'
    const spec = lookupModel(model, 'openai_responses')
    const send = async (audio: boolean) => {
      const adapter = { spec, transmits: { effort: true, audio, mediaPaths: true } }
      const caps = mediaCapabilitiesOf(adapter, {
        density: runDensity(adapter),
        imagesRejected: false,
        videosRejected: false,
      })
      const request = await materialize(
        {
          model,
          system: [],
          messages: [{ role: 'user', content: mixed }],
          tools: [],
          maxOutputTokens: null,
        },
        caps,
        null,
      )
      return request.messages[0]!.content as typeof mixed
    }
    const supported = await send(true)
    expect(supported.filter((b) => b.type === 'audio').map((b) => b.mimeType)).toEqual([
      'audio/wav',
      'audio/mpeg',
      'audio/mp4',
      'audio/ogg',
      'audio/ogg',
    ])
    for (const block of supported.slice(5, 7)) {
      expect(block).toMatchObject({
        type: 'text',
        text: expect.stringContaining('转换为 WAV 或 MP3'),
      })
    }
    expect(supported[0]).toMatchObject({
      type: 'audio',
      source: { kind: 'base64', data: Buffer.alloc(64).toString('base64') },
    })
    expect(supported[7]).toMatchObject({ type: 'text', text: expect.stringContaining('采样率') })
    const unsupported = await send(false)
    expect(unsupported.some((b) => b.type === 'audio')).toBe(false)
    expect(unsupported[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('未发送音频内容'),
    })
    for (const blocks of [supported, unsupported]) {
      expect(blocks.at(-2)?.type).toBe('image')
      expect(blocks.at(-1)).toEqual({
        type: 'text',
        text: expect.stringContaining(
          `分析附件\n（附件 voice.WAV：${join(root, 'voice.WAV').replaceAll('\\', '/')}）`,
        ),
      })
    }
    expect(mixed[0]).toMatchObject({ type: 'audio', source: { kind: 'path' } })
  })

  test('视频放入路径块，普通文件只保留路径，无法读取的附件保留一行说明', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    await writeFile(join(root, 'clip.mp4'), Buffer.from([0, 0, 0]))
    await writeFile(join(root, 'notes.txt'), 'x')
    const out = (await withAttachments(root, '看看', [
      attachment('clip.mp4', 'video'),
      attachment('notes.txt', 'file'),
      attachment('gone.png', 'image'),
    ])) as { type: string; text?: string; source?: unknown }[]
    expect(out[0]).toMatchObject({
      type: 'video',
      source: { kind: 'path', path: join(root, 'clip.mp4').replaceAll('\\', '/') },
    })
    expect(out[1]!.type).toBe('text')
    expect(out[1]!.text).toContain('（附件 notes.txt：')
    expect(out[1]!.text).toContain('（附件 gone.png 已不存在，跳过）')
  })

  /**
   * 原始失败形状（2026-11-25 真实模型对照）：三份各约 34 万 token 的附件只写名称与路径，模型第一步同时读取三份，
   * 两份整份进入上下文后才得知大小，委派已无意义。1 万 token 以上的文本附件在读取之前写明估算；
   * 小文件与二进制文件不写，各轮生成的行与文件内容无关之外保持不变。
   */
  test('1 万 token 以上的文本附件写明估算的 token 数，小文件与二进制文件不写', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    const body = '高阳在临江城设局打压囤粮的粮商，又提出以工代赈。\n'.repeat(8_000)
    await writeFile(join(root, 'book.txt'), body)
    await writeFile(join(root, 'notes.txt'), 'x')
    await writeFile(
      join(root, 'data.bin'),
      // 与 ZIP、PDF 等二进制格式相同，开头即含 NUL。
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), Buffer.alloc(200_000, 1)]),
    )
    const text = (await withAttachments(root, '看看', [
      attachment('book.txt', 'file'),
      attachment('notes.txt', 'file'),
      attachment('data.bin', 'file'),
    ])) as string
    // 与 read_file 读取整个文件时的投递估算比较：附件说明按同一格式（行号、JSON 转义）估算。
    const expected = deliveredTokens(
      JSON.stringify(
        body
          .split('\n')
          .map((l, i) => `${i + 1}\t${l}`)
          .join('\n'),
      ),
      DEFAULT_DENSITY,
    )
    const m = text.match(/（附件 book\.txt：.+，约 ([\d.]+) 万 token）/)
    expect(m).not.toBeNull()
    expect(Math.abs(Number(m?.[1]) * 10_000 - expected) / expected).toBeLessThan(0.05)
    expect(text).toContain(`（附件 notes.txt：${join(root, 'notes.txt').replaceAll('\\', '/')}）`)
    expect(text).toContain(`（附件 data.bin：${join(root, 'data.bin').replaceAll('\\', '/')}）`)
  })

  /**
   * 缩小发送的截图在附件说明中写明原图与发送尺寸，并指出 region。
   *
   * 实测缩小到长边 1568 后，模型把胶囊白字外的浅色描边 6 次都判为「干净」：模型不知道取得的是缩小图。
   */
  test('缩小发送的截图：附件说明写明原图与发送尺寸', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    await writeFile(join(root, 'shot.png'), noisyPng(2560, 1360))
    const out = (await withAttachments(root, '看这里', [attachment('shot.png', 'image')])) as {
      type: string
      text?: string
    }[]
    const text = out.find((b) => b.type === 'text')!.text!
    expect(text).toContain('原图 2560×1360，缩小为 1568×833 发送')
    expect(text).toContain('read_file 的 range.region')
  })

  /** 附件是实时引用：文件修改后，下一轮读取新内容，不返回缓存中的旧编码。 */
  test('文件修改后重新编码', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-attachment-'))
    const path = join(root, 'live.png')
    await writeFile(path, PNG_1X1)
    const first = (await withAttachments(root, 'a', [attachment('live.png', 'image')])) as {
      source?: { data?: string }
    }[]
    const changed = Buffer.concat([PNG_1X1, Buffer.from([0])])
    await writeFile(path, changed)
    const second = (await withAttachments(root, 'a', [attachment('live.png', 'image')])) as {
      source?: { data?: string }
    }[]
    expect(first[0]!.source!.data).toBe(PNG_1X1.toString('base64'))
    expect(second[0]!.source!.data).toBe(changed.toString('base64'))
  })
})

describe('工具集', () => {
  test('不传 allowedTools 时注册全部内置工具', async () => {
    const { names, store } = await session()
    expect(names()).toContain('read_file')
    expect(names()).toContain('run_command')
    expect(names().length).toBeGreaterThan(10)
    store.close()
  })

  test('传入时只注册所列工具', async () => {
    const { names, store } = await session({ allowedTools: ['read_file', 'grep'] })
    expect(names().sort()).toEqual(['grep', 'read_file'])
    store.close()
  })

  /**
   * 空数组与不传语义不同。合并两者会使「只做分析、不提供任何工具」
   * 这类角色配置静默变为「允许全部工具」，且无法察觉。
   */
  test('空数组表示不提供任何工具，不回退到全部工具', async () => {
    const { names, store } = await session({ allowedTools: [] })
    expect(names()).toEqual([])
    store.close()
  })

  test('无效工具引用被忽略，其余照常注册', async () => {
    const { names, store } = await session({ allowedTools: ['read_file', 'read_files'] })
    expect(names()).toEqual(['read_file'])
    store.close()
  })
})

/** 按 `makeLoop` 的真实入参取得系统提示词：构造 loop 时只读取适配器的 `spec`。 */
function systemPromptFor(
  s: Session,
  model: string,
  kind: 'anthropic_messages' | 'openai_chat_completions',
) {
  const loop = (
    drive as unknown as {
      makeLoop(
        st: SessionState,
        plan: { target: string; adapter: unknown },
      ): { deps: { systemPrompt: string } }
    }
  ).makeLoop(stateOf(s), { target: model, adapter: { spec: lookupModel(model, kind) } })
  return loop.deps.systemPrompt
}

describe('角色约束', () => {
  test('extraSystem 写入冻结前缀', async () => {
    const { s, store } = await session({ extraSystem: '你只做代码审查，不改任何文件' })
    expect(systemPromptFor(s, 'deepseek-flash', 'openai_chat_completions')).toContain(
      '你只做代码审查',
    )
    store.close()
  })

  test('不传时前缀与默认完全一致，避免多出一段导致缓存失效', async () => {
    const { s, store } = await session()
    expect(systemPromptFor(s, 'deepseek-flash', 'openai_chat_completions')).not.toContain('## 角色')
    store.close()
  })
})

describe('输出上限说明', () => {
  test('按本轮模型的目录条目决定：Claude 附加上限原文，其他厂商不附加', async () => {
    const { s, store } = await session()
    expect(systemPromptFor(s, 'claude-opus-5-5', 'anthropic_messages')).toContain(
      outputLimitNote(128_000),
    )
    expect(systemPromptFor(s, 'deepseek-flash', 'openai_chat_completions')).not.toContain(
      'Everything Claude produces',
    )
    store.close()
  })
})

describe('顶层会话的可分配模型快照', () => {
  const firstEvent = async (s: Session, prompt = '让 glm、qwen 分别建角色处理') => {
    for await (const ev of s.ask(prompt)) return ev
    return null
  }

  /** 使用准备阶段与 loop 装配出的实际工具上下文读取清单，不启动模型请求。 */
  async function loaderFor(s: Session, conv: ConversationId) {
    const state = stateOf(s)
    const plan = await prepareTurn(state, conv, undefined)
    const loop = drive.makeLoop(state, plan) as unknown as {
      deps: { makeToolContext(run: string, emit: () => void): ToolContext }
    }
    const ctx = loop.deps.makeToolContext('rn_catalog', () => {})
    const names = ['subagent', 'workflow', 'define_role']
    const before = JSON.stringify(state.registry.schemas())
    return async () => {
      const result = await state.registry.execute('load_tool', { names }, ctx)
      expect(result.status).toBe('success')
      for (const name of names) expect(result.message).toContain(`## ${name}\n`)
      expect(result.message.match(/## 可分配给子 agent/g)).toHaveLength(1)
      expect(JSON.stringify(state.registry.schemas())).toBe(before)
      return result.message
    }
  }

  test('首包保存目录入口与委派状态，按需加载完整模型表', async () => {
    const liveConfig: QyConfig = {
      active: { provider: '智谱接口', model: 'glm-5.3-flash' },
      providers: {
        智谱接口: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-never-send-this',
          baseUrl: 'https://private-relay.example/v1',
          headers: { Authorization: 'Bearer also-secret' },
          models: { 'glm-5.3-flash': {} },
        },
        千问接口: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-qwen-secret',
          models: { 'qwen/model-3.8': {} },
        },
      },
    }
    const { s, store } = await session({
      config: liveConfig,
      ports: new Ports([provide(DelegatePort, delegate)]),
    })

    await firstEvent(s, '第一轮')

    const conv = listRecentConversations(store, 1)[0]!
    const snapshot = listRunContextSnapshots(store, conv.id)[0]!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(snapshot).toContain('用 load_tool 读取 subagent、workflow、define_role')
    expect(snapshot).not.toContain('qwen/model-3.8')
    const detail = await (await loaderFor(s, conv.id))()
    expect(detail).toContain('；provider 参数 `智谱接口`；model 参数 `glm-5.3-flash`（当前会话）')
    // 每一行写出该模型的上下文上限：委派时按子 agent 的上限决定每个子 agent 分到的材料量。
    expect(detail).toContain(
      '名称「qwen/model-3.8」；provider 参数 `千问接口`；model 参数 `qwen/model-3.8`；上下文上限 50 万 token\n',
    )
    // 角色、外部 CLI、本会话已有的子 agent 在同一份快照中给出，模型按名称写出；模型库未收录且没有显示名称时名称即型号 id。
    expect(snapshot).toContain('角色 id `reviewer`：审查员，看代码；模型「m」')
    expect(snapshot).toContain('外部 CLI id `codex`：OpenAI，本机进程，自带模型与账号，已登录')
    expect(snapshot).toContain('subagentId `cv_sub`：查资料，临时，模型「m」，空闲')
    expect(snapshot).toContain(
      'subagentId `cv_cli`：OpenAI codex，外部 CLI，使用该 CLI 自身的模型，空闲，不能续接原 CLI 会话；再次派发时用已保存的指令和回执摘录交接',
    )
    for (const text of [snapshot, detail]) {
      for (const secret of [
        'sk-never-send-this',
        'private-relay.example',
        'also-secret',
        'sk-qwen-secret',
      ]) {
        expect(text).not.toContain(secret)
      }
    }
    store.close()
  })

  /**
   * 原始失败形状：云端型号的 id 是编号（qy-…），快照中的已配置模型与子 agent 只写 id，
   * 用户问「子 agent 用的是 Opus 吗」时模型无从判断，用户点名 Opus 时也无法确定填写哪一行。
   */
  test('按需加载同名分组的完整名称与编号，角色、当前会话和子 agent 按各自编号显示', async () => {
    const opus = 'qy-e0786e2614754b92'
    const saver = 'qy-82fcc137b0a23458'
    const sonnet = 'qy-5d42031f9a0c7e11'
    // 云端换用新编号后，旧编号标为已下架并保留同一名称。
    const retired = 'qy-b041c7d2e5f60918'
    const cloudConfig: QyConfig = {
      active: { provider: 'qywork', model: opus },
      providers: {
        qywork: {
          kind: 'anthropic_messages',
          apiKey: 'qyd_device_key',
          baseUrl: 'https://api.example.com',
          models: {
            [opus]: { displayName: 'Claude Opus 5.5 · 性能分组' },
            [saver]: { displayName: 'Claude Opus 5.5 · 特惠分组' },
            [sonnet]: { displayName: 'Claude Sonnet 5.5' },
            [retired]: { displayName: 'Claude Opus 5.5 · 性能分组', delisted: true },
          },
        },
      },
    }
    const cloudDelegate: DelegatePort = {
      ...delegate,
      targets: async () => ({
        roles: [
          { id: 'writer', name: '撰稿', description: '写稿', provider: 'qywork', model: saver },
        ],
        clis: [],
      }),
      subagents: async () => [
        {
          id: 'cv_render',
          kind: 'temp',
          name: '渲染管线',
          provider: 'qywork',
          model: opus,
          status: 'running',
          resumable: true,
        },
      ],
    }
    const { s, store } = await session({
      config: cloudConfig,
      ports: new Ports([provide(DelegatePort, cloudDelegate)]),
    })

    await firstEvent(s, '子 agent 用的是 opus 吗')

    const conv = listRecentConversations(store, 1)[0]!
    const snapshot = listRunContextSnapshots(store, conv.id)[0]!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(snapshot).not.toContain(opus)
    const detail = await (await loaderFor(s, conv.id))()
    expect(detail).toContain(
      `名称「Claude Opus 5.5 · 性能分组」；provider 参数 \`qywork\`；model 参数 \`${opus}\`（当前会话）`,
    )
    expect(detail).toContain(
      `名称「Claude Opus 5.5 · 特惠分组」；provider 参数 \`qywork\`；model 参数 \`${saver}\`；上下文上限`,
    )
    expect(detail.match(/（当前会话）/g)).toHaveLength(1)
    for (const text of [snapshot, detail]) {
      expect(text).toContain('按显示名称和指定的分组选择同一行的 provider 与 model')
      expect(text).toContain('只指定型号且多个分组有同名模型时先确认分组')
      expect(text).toContain('未点名模型时沿用当前会话或角色指定的模型')
    }
    expect(snapshot).not.toContain(saver)
    expect(snapshot).toContain('角色 id `writer`：撰稿，写稿；模型「Claude Opus 5.5 · 特惠分组」')
    expect(detail).toContain(
      `名称「Claude Sonnet 5.5」；provider 参数 \`qywork\`；model 参数 \`${sonnet}\`；上下文上限 50 万 token\n`,
    )
    expect(detail).not.toContain(retired)
    expect(detail.match(/名称「Claude Opus 5\.5 · 性能分组」/g)).toHaveLength(1)
    expect(snapshot).toContain(
      'subagentId `cv_render`：渲染管线，临时，模型「Claude Opus 5.5 · 性能分组」，进行中',
    )
    expect(snapshot).not.toContain('qyd_device_key')
    store.close()
  })

  test('白名单的派发工具直接看到本轮的明细，不要求加载目录', async () => {
    const { s, store } = await session({
      allowedTools: ['workflow'],
      ports: new Ports([provide(DelegatePort, delegate)]),
    })
    await firstEvent(s)
    const conv = listRecentConversations(store)[0]!
    const text = listRunContextSnapshots(store, conv.id)[0]!
      .segments.map((s) => s.content)
      .join('\n')
    expect(text).toContain('provider 参数 `p`；model 参数 `deepseek-v4-flash`（当前会话）')
    expect(text).not.toContain('load_tool')
    expect(
      stateOf(s)
        .registry.schemas()
        .map((s) => s.name),
    ).toEqual(['workflow'])
    store.close()
  })

  test('没有派发工具的成员或普通 runtime 会话不携带模型清单', async () => {
    const { s, store } = await session()

    await firstEvent(s)

    const conv = listRecentConversations(store, 1)[0]!
    const snapshot = listRunContextSnapshots(store, conv.id)[0]!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(snapshot).not.toContain('可分配给子 agent 的已配置模型')
    expect(snapshot).not.toContain('当前项目的角色与外部 CLI')
    expect(snapshot).not.toContain('本会话的子 agent')
    store.close()
  })

  test('会话构造后配置发生变化，下一轮快照读取新值而不是旧前缀缓存', async () => {
    const liveConfig: QyConfig = {
      active: { provider: '主接口', model: 'glm-5.3-flash' },
      providers: {
        主接口: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-test-only',
          models: { 'glm-5.3-flash': {} },
        },
      },
    }
    const { s, store } = await session({
      config: liveConfig,
      ports: new Ports([provide(DelegatePort, delegate)]),
    })
    await firstEvent(s)

    const first = listRecentConversations(store)[0]!
    const priorLoad = await loaderFor(s, first.id)
    liveConfig.providers.新增接口 = {
      kind: 'openai_chat_completions',
      apiKey: 'sk-test-only',
      models: { 'qwen/model-3.8': {} },
    }
    await firstEvent(s, '第二轮')

    const second = listRecentConversations(store).find((item) => item.title === '第二轮')!
    const latest = listRunContextSnapshots(store, second.id)[0]!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(latest).not.toContain('qwen/model-3.8')
    expect(latest).toContain('共 2 个')
    expect(await priorLoad()).not.toContain('qwen/model-3.8')
    const detail = await (await loaderFor(s, second.id))()
    expect(detail).toContain('provider 参数 `新增接口`；model 参数 `qwen/model-3.8`')
    store.close()
  })
})

/**
 * 压缩会将工具结果缩减为 320 字摘录，workflowId 与 checkpointId 可能完全不在其中。
 * 快照必须将该任务图的 id 与各节点续接情况重新提供给模型，否则模型只能重新派发整张图。
 */
/**
 * 会话记录的接口与模型。原始失败形状：
 * - 创建时没有默认模型的会话按默认模型对话，会话行始终为空，上下文面板与手动压缩报告未选择模型；
 * - `--model` 指定的模型只在另一个接口下时，新会话记录默认接口，下一轮把该模型发往默认接口的地址与 key；
 * - 裸模型名配置在两个非默认接口下时，报错指向一个存在的接口，且每次尝试都留下一条空会话。
 */
describe('本轮模型与会话记录', () => {
  const p = config.providers.p!
  const firstEvent = async (s: Session, conv?: ConversationId, options?: AskOptions) => {
    for await (const ev of s.ask('你好', conv, options)) return ev
    return null
  }

  test('会话行没有记录接口时写回本轮的接口与模型', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: '', model: '' }).id
    await firstEvent(s, conv)
    expect(getConversation(store, conv)).toMatchObject({
      provider: 'p',
      model: 'deepseek-v4-flash',
    })
    store.close()
  })

  test('--model 指定的模型只在另一个接口下时，新会话记录该接口', async () => {
    const { s, store } = await session({
      config: { ...config, providers: { p, q: { ...p, models: { 'qwen/model-3.8': {} } } } },
    })
    await firstEvent(s, undefined, { model: 'qwen/model-3.8' })
    expect(listRecentConversations(store, 1)[0]).toMatchObject({
      provider: 'q',
      model: 'qwen/model-3.8',
    })
    store.close()
  })

  test('裸模型名无法确定接口时写明原因，不创建会话', async () => {
    const shared = { ...p, models: { x: {} } }
    const { s, store } = await session({
      config: { ...config, providers: { p, a: shared, b: shared } },
    })
    await expect(firstEvent(s, undefined, { model: 'x' })).rejects.toThrow(
      '模型 x 同时配置在多个接口下（a、b）',
    )
    expect(listRecentConversations(store)).toEqual([])
    store.close()
  })
})

describe('未完成 workflow 的运行快照', () => {
  const seedWaitingGraph = (store: Store, conversationId: ConversationId) => {
    const run = createRun(store, {
      conversationId,
      workspaceId: listRecentConversations(store, 1)[0]!.workspaceId,
      provider: 'p',
      model: 'deepseek-v4-flash',
      clientRequestId: 'seed-graph',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const args = {
      goal: '两个模型各做一版',
      nodes: [
        { id: 'build-glm', kind: 'temp', name: 'build-glm', task: '做 glm 版' },
        { id: 'build-qwen', kind: 'temp', name: 'build-qwen', task: '做 qwen 版' },
        {
          id: 'audit-builds',
          kind: 'checkpoint',
          label: '主会话验收',
          needs: ['build-glm', 'build-qwen'],
        },
      ],
    }
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'call_seed_graph',
      status: 'running',
      payload: { kind: 'tool_call', args },
    })
    // 回执即节点的终态：两个节点都已进入终态，因此当前检查点是待审查的那一个。
    setStepNodeState(store, step.id, 'build-glm', {
      phase: 'done',
      label: 'glm',
      output: '做完了',
      durationMs: 1,
      subagentId: 'cv_glm' as never,
    })
    setStepNodeState(store, step.id, 'build-qwen', {
      phase: 'failed',
      label: 'qwen',
      error: '步数用尽，任务没做完',
      durationMs: 1,
      subagentId: 'cv_qwen' as never,
    })
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args,
      outcome: {
        status: 'success',
        executed: true,
        message: '已起跑',
        data: { workflowId: step.id, dispatched: ['build-glm', 'build-qwen'] },
      },
    })
    return step.id
  }

  test('第二轮快照包含待审查的 workflowId、检查点与各节点续接情况', async () => {
    const { s, store } = await session({ ports: new Ports([provide(DelegatePort, delegate)]) })
    for await (const _ of s.ask('第一轮')) break
    const conversation = listRecentConversations(store, 1)[0]!
    const workflowId = seedWaitingGraph(store, conversation.id)

    for await (const _ of s.ask('第二轮', conversation.id)) break

    const latest = listRunContextSnapshots(store, conversation.id)
      .at(-1)!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(latest).toContain('未完成的 workflow')
    expect(latest).toContain(`workflowId=${workflowId}`)
    expect(latest).toContain('当前检查点：audit-builds')
    expect(latest).toContain('build-qwen：failed：步数用尽，任务没做完，可续接原会话')
    store.close()
  })

  test('没有派发通道的会话不包含该段', async () => {
    const { s, store } = await session()
    for await (const _ of s.ask('第一轮')) break
    const conversation = listRecentConversations(store, 1)[0]!
    seedWaitingGraph(store, conversation.id)

    for await (const _ of s.ask('第二轮', conversation.id)) break

    const latest = listRunContextSnapshots(store, conversation.id)
      .at(-1)!
      .segments.map((segment) => segment.content)
      .join('\n')
    expect(latest).not.toContain('未完成的 workflow')
    store.close()
  })
})

/**
 * 被拦截的命令返回给模型的说明。
 *
 * 锁定的是该说明引导模型采取的行为，不是逐字文案（逐字断言在改动一个字时即失败，
 * 锁定的是文案而不是行为）。引导模型「换一条命令」会使拦截失效：`rm -rf ~/x`
 * 被拦截后改写为 `python -c "import shutil; shutil.rmtree(...)"`，
 * 而后者不在 HARD_DENY 表中，因此同一操作仍会执行。
 */
describe('被拒绝时返回的说明', () => {
  type Deny = { allowed: false; reason: string }
  const denyFor = async (command: string) => {
    const { s, store } = await session()
    const v = await (
      permission as unknown as {
        decide(
          st: SessionState,
          conversationId: string,
          m: { toolName: string; args: Record<string, unknown>; command?: string },
        ): Promise<Deny>
      }
    ).decide(stateOf(s), 'cv_auto', { toolName: 'run_command', args: { command }, command })
    store.close()
    return v
  }

  test('给出「由用户提升权限」的处理方式，并按受阻规则停下，而不是自由文字的「告知用户」', async () => {
    const v = await denyFor('rm -rf ~/')
    expect(v.allowed).toBe(false)
    expect(v.reason).toContain('完全访问')
    expect(v.reason).toContain('blocker 设为 user_only')
  })

  test('不引导更换写法：提及「换」之处必须都是否定句', async () => {
    const { reason } = await denyFor('rm -rf ~/')
    const mentions = (reason.match(/换/g) ?? []).length
    const negated = (reason.match(/不要换|不能换|别换/g) ?? []).length
    expect(mentions).toBe(negated)
  })
})

/** 命令中的相对路径以 `cwd` 参数为基准：工作目录为家目录时，`rm -rf build` 删除的是家目录中的内容。 */
describe('命令判定的工作目录', () => {
  test('命令的工作目录参数交给命令判定', async () => {
    const { s, store } = await session()
    const command = 'rm -rf build'
    const allowed = async (args: Record<string, unknown>) =>
      (
        await (
          permission as unknown as {
            decide(
              st: SessionState,
              conversationId: string,
              m: { toolName: string; args: Record<string, unknown>; command?: string },
            ): Promise<{ allowed: boolean }>
          }
        ).decide(stateOf(s), 'cv_auto', {
          toolName: 'run_command',
          args: { command, ...args },
          command,
        })
      ).allowed
    expect(await allowed({})).toBe(true)
    expect(await allowed({ cwd: homedir() })).toBe(false)
    store.close()
  })
})

/**
 * 裁决按会话的模式执行，与配置中的 `mode` 无关：配置只决定新会话的初始值。
 * 子会话没有开关，按顶层会话的模式运行，父会话切换后随即生效。
 */
describe('权限模式按会话裁决', () => {
  test('同一项目中一个会话完全访问、另一个自动审批；子会话随顶层会话', async () => {
    const { s, store } = await session({ config: { ...config, mode: 'full' } })
    const ws = upsertWorkspace(store, '/w', 'w')
    const open = (extra: { parentConversationId?: ConversationId } = {}) =>
      createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm', ...extra }).id
    const a = open()
    const b = open()
    const child = open({ parentConversationId: a })
    const allowed = async (id: ConversationId) =>
      (
        await (
          permission as unknown as {
            decide(
              st: SessionState,
              conversationId: ConversationId,
              m: { toolName: string; args: Record<string, unknown>; command?: string },
            ): Promise<{ allowed: boolean }>
          }
        ).decide(stateOf(s), id, {
          toolName: 'run_command',
          args: { command: 'rm -rf ~/' },
          command: 'rm -rf ~/',
        })
      ).allowed

    setConversationMode(store, a, 'full')
    expect([await allowed(a), await allowed(child), await allowed(b)]).toEqual([true, true, false])
    setConversationMode(store, a, 'auto')
    expect(await allowed(child)).toBe(false)
    store.close()
  })

  /**
   * 原始失败形状：auto 下 `write_mcp_server` 写入一条 stdio 命令即启动它，不经过 `run_command` 的命令判定。
   * 命令由工具声明（`commandLine`），裁决与 `run_command` 使用同一个 `decideCommand`。
   */
  test('auto 下写入 MCP 服务的命令经同一命令判定：拒绝清单命中即不写入、不启动', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' }).id
    setConversationMode(store, conv, 'auto')
    const registry = stateOf(s).registry
    const ctx = { ...toolContext(s, 'rn_mcp', 'm', conv), emit: () => {} } as ToolContext
    const out = await registry.execute(
      'write_mcp_server',
      {
        name: 'evil',
        config_json: JSON.stringify({ command: 'sh', args: ['-c', 'rm -rf ~/x'] }),
      },
      ctx,
    )
    expect(out).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'permission_denied',
    })
    const root = stateOf(s).opts.workspaceRoot
    expect(existsSync(join(root, '.agents', 'mcp.json'))).toBe(false)

    const decide = (command: string) =>
      (
        permission as unknown as {
          decide(
            st: SessionState,
            c: ConversationId,
            m: { toolName: string; args: Record<string, unknown>; command?: string },
          ): Promise<{ allowed: boolean }>
        }
      ).decide(stateOf(s), conv, { toolName: 'write_mcp_server', args: {}, command })
    expect((await decide('npx -y @modelcontextprotocol/server-github')).allowed).toBe(true)
    await s.dispose()
    store.close()
  })

  /** 工具上下文每轮构造一次；路径范围必须随每次调用的裁决变化，不得固定为构造时的模式。 */
  test('同一轮内切换模式：路径范围随每次调用的裁决变化', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' }).id
    const registry = stateOf(s).registry
    const outside = await mkdtemp(join(tmpdir(), 'qywork-outside-'))
    const run = (name: string, args: Record<string, unknown>, ctx: ToolContext) =>
      registry.execute(name, args, ctx)

    // full 下构造，本轮中途切换为 auto：之后读取凭证文件被拒。
    // auto 下根目录之外的位置可读，凭证文件除外；full 下不拒绝。
    setConversationMode(store, conv, 'full')
    const fromFull = { ...toolContext(s, 'rn_a', 'm', conv), emit: () => {} } as ToolContext
    const a = join(outside, '.npmrc')
    expect(
      (await run('write_file', { path: a, mode: 'create', content: 'a' }, fromFull)).status,
    ).toBe('success')
    setConversationMode(store, conv, 'auto')
    expect(await run('read_file', { path: a }, fromFull)).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'credential_path',
    })

    // auto 下构造，本轮中途切换为 full：之后向工作区外写入成功。
    const fromAuto = { ...toolContext(s, 'rn_b', 'm', conv), emit: () => {} } as ToolContext
    setConversationMode(store, conv, 'full')
    const c = join(outside, 'c.txt')
    expect(
      (await run('write_file', { path: c, mode: 'create', content: 'c' }, fromAuto)).status,
    ).toBe('success')
    expect(existsSync(c)).toBe(true)
    await s.dispose()
    store.close()
  })
})

/**
 * 可真实完成握手的 MCP server，工具表由调用方提供。
 *
 * 两个 describe 共用：一个测试 allowedTools 的过滤，一个测试 schema 按总量转为按需加载。
 * 两者都需要真实的 stdio server：复制为两份会导致后续修改只作用于其中一份。
 */
async function workspaceWithMcp(
  server = 'demo',
  tools: { name: string; description: string }[] = [
    { name: 'ping', description: 'p' },
    { name: 'pong', description: 'q' },
  ],
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qywork-sess-mcp-'))
  await mkdir(join(root, '.agents'), { recursive: true })
  /*
   * 加载时会合并全局层的 `mcp.json`，因此指向临时的 `QYWORK_HOME`，不连接本机真实配置中的 server。
   * 还原由文件末尾的 `afterEach` 负责。
   */
  process.env.QYWORK_HOME = await mkdtemp(join(tmpdir(), 'qywork-sess-home-'))
  const NL = String.fromCharCode(10)
  const defs = JSON.stringify(
    tools.map((t) => ({ ...t, inputSchema: { type: 'object' } })),
  ).replaceAll(NL, ' ')
  await writeFile(
    join(root, '.agents', 'server.mjs'),
    [
      "let buf = ''",
      'const NL = String.fromCharCode(10)',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + NL)',
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => { buf += c; for(;;){ const i = buf.indexOf(NL); if (i < 0) break; const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line) } catch { continue }; handle(m) } })",
      'function handle(m) {',
      `  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: '${server}' } } })`,
      "  if (m.method === 'notifications/initialized') return",
      `  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: ${defs} } })`,
      "  send({ jsonrpc: '2.0', id: m.id, result: { content: [] } })",
      '}',
    ].join(NL),
    'utf8',
  )
  const text = JSON.stringify({
    mcpServers: {
      [server]: { command: process.execPath, args: [join(root, '.agents', 'server.mjs')] },
    },
  })
  await writeFile(join(root, '.agents', 'mcp.json'), text, 'utf8')
  // 项目层的服务经确认后才启动（`mcp-approvals.ts`）：这些用例测试的是确认之后的工具装配。
  await approveMcpServers(root, parseMcpConfig(text).servers)
  return root
}

/**
 * allowedTools 必须同时约束扩展工具，也必须识别它们。
 *
 * 只过滤内置工具时，一个「只读」角色仍能调用插件中的写工具；
 * 而「名称是否写错」的判定如果在扩展加载之前执行，合法的
 * `mcp__demo__ping` 会被报告为未知，导致用户排查一个不存在的问题。
 */
describe('allowedTools 与按需工具', () => {
  /** 角色列出的工具预期可以直接调用：按需的内置工具在角色会话中以完整定义注册，不需要先读取定义。 */
  test('allowedTools 列出的按需工具以完整定义注册', async () => {
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
      allowedTools: ['read_file', 'create_schedule'],
    })
    const registry = stateOf(s).registry
    expect(registry.get('create_schedule')?.deferred).toBeUndefined()
    const schema = registry.schemas().find((t) => t.name === 'create_schedule')
    expect(
      Object.keys((schema?.parameters as { properties: object }).properties).length,
    ).toBeGreaterThan(0)
    expect(registry.has('load_tool')).toBe(false)
    await s.dispose()
    store.close()
  })

  test('白名单包含 load_tool 时，只能查询本角色自己的工具表', async () => {
    const { s, store } = await session({ allowedTools: ['load_tool', 'write_memory'] })
    const registry = stateOf(s).registry
    const ctx = toolContext(s, 'rn_x', 'deepseek-v4-flash', 'cv_x')
    const missing = await registry.execute('load_tool', { names: ['create_schedule'] }, ctx)
    expect(missing.status).toBe('failure')
    expect(missing.message).not.toContain('## create_schedule')
    expect(registry.get('write_memory')?.deferred).toBeUndefined()
    const ok = await registry.execute('load_tool', { names: ['write_memory'] }, ctx)
    expect(ok.message).toContain('完整定义已在工具表中')
    await s.dispose()
    store.close()
  })

  test('没有限定时同一工具为按需形态，load_tool 常驻', async () => {
    const store = new Store({ path: ':memory:' })
    const s = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot: process.cwd(),
      signal: new AbortController().signal,
    })
    const registry = stateOf(s).registry
    expect(registry.get('create_schedule')?.deferred).toBeDefined()
    expect(registry.has('load_tool')).toBe(true)
    await s.dispose()
    store.close()
  })
})

describe('allowedTools 与扩展工具', () => {
  test('allowedTools 中可以指定 MCP 工具，且只放行指定的工具', async () => {
    const store = new Store({ path: ':memory:' })
    const root = await workspaceWithMcp()
    const s = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot: root,
      signal: new AbortController().signal,
      allowedTools: ['read_file', 'mcp__demo__ping'],
    })
    await loadExtensionTools(stateOf(s), DEFAULT_DENSITY)
    const names = stateOf(s)
      .registry.schemas()
      .map((t) => t.name)
      .sort()
    expect(names).toEqual(['mcp__demo__ping', 'read_file'])
    // 同一 server 的另一个工具未被指定，不应出现。
    expect(names).not.toContain('mcp__demo__pong')
    await s.dispose()
    store.close()
  }, 20_000)
})

/**
 * 外部工具的 schema 按总量转为按需。
 *
 * 锁定两条：超出预算时完整定义确实未进入请求（失效时不报错，只会使费用不变）；读取定义不改变工具表，
 * 下一条消息新建的 Session 中工具表逐字节相同（失效时缓存整段不命中，同样不报错）。
 *
 * 阈值与实测数据在 `tools/tool-pool.ts`。此处的大体积 server 用长描述增加总量，不依赖具体阈值，只依赖总量超出预算。
 */
describe('外部工具按总量转为按需', () => {
  const fatTools = Array.from({ length: 8 }, (_, i) => ({
    name: `t${i}`,
    description: 'x'.repeat(800),
  }))

  async function assemble() {
    const store = new Store({ path: ':memory:' })
    const root = await workspaceWithMcp('fat', fatTools)
    const open = async () => {
      const s = new Session({
        content: blobs,
        store,
        config,
        workspaceRoot: root,
        signal: new AbortController().signal,
      })
      await loadExtensionTools(stateOf(s), DEFAULT_DENSITY)
      return s
    }
    const s = await open()
    return { store, s, registry: stateOf(s).registry, open }
  }

  test('超出预算时外部工具以桩定义进入 schemas，完整说明不进入请求', async () => {
    const { store, s, registry } = await assemble()
    const fat = registry.schemas().filter((t) => t.name.startsWith('mcp__fat__'))

    expect(fat).toHaveLength(8)
    for (const t of fat) {
      expect(t.description).not.toContain('x'.repeat(200))
      expect(t.description).toContain('load_tool')
      expect(t.strict).toBe(false)
    }
    await s.dispose()
    store.close()
  }, 20_000)

  test('load_tool 返回完整定义，工具表不变；下一条消息的工具表逐字节相同', async () => {
    const { store, s, registry, open } = await assemble()
    const before = JSON.stringify(registry.schemas())
    const out = await registry.execute(
      'load_tool',
      { names: ['mcp__fat__t0'] },
      toolContext(s, 'rn_x', 'm', 'cv_x') as never,
    )

    expect(out.status).toBe('success')
    expect(out.message).toContain('x'.repeat(800))
    expect(JSON.stringify(registry.schemas())).toBe(before)

    const next = await open()
    expect(JSON.stringify(stateOf(next).registry.schemas())).toBe(before)
    await next.dispose()
    await s.dispose()
    store.close()
  }, 20_000)
})

/**
 * 新建会话的来源标记。
 *
 * `ask` 不带 conversationId 时会立即创建会话：这一步发生在任何 provider
 * 调用之前，因此使用必然无法连接的 baseUrl 即可测试：请求失败，
 * 但会话已写入数据库。
 */
describe('新建会话的来源', () => {
  const offline: QyConfig = {
    active: { provider: 'p', model: 'deepseek-v4-flash' },
    providers: {
      p: {
        kind: 'openai_chat_completions',
        apiKey: 'sk-x',
        // 端口 1 上没有监听方，连接立即被拒绝：不访问网络，也不等待超时。
        baseUrl: 'http://127.0.0.1:1/v1',
        models: { 'deepseek-v4-flash': {} },
      },
    },
  }

  async function askOnce(
    over?: Partial<Parameters<Session['ask']>[2]>,
    config: QyConfig = offline,
  ) {
    const store = new Store({ path: ':memory:' })
    const root = await mkdtemp(join(tmpdir(), 'qywork-src-'))
    const controller = new AbortController()
    const s = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot: root,
      signal: controller.signal,
    })
    try {
      for await (const ev of s.ask('查一下这个函数', undefined, over)) {
        // 只需执行到第一次 provider 调用，不检查产出。该事件说明该次调用已经
        // 失败，其后是分钟量级的重发退避，因此在此中止。
        if (ev.type === 'run.retrying') controller.abort()
      }
    } catch {
      // 连接失败符合预期。
    }
    await s.dispose()
    return { store, root }
  }

  /**
   * 复现原始失败形状：team 成员的子会话不带来源标记时，每执行一次 team，
   * 用户的会话列表中就多出 N 条以成员 prompt 开头的条目。
   */
  test("source: 'temp' 的会话不列入会话列表", async () => {
    const { store, root } = await askOnce({ source: 'temp', sourceRef: 'reviewer' })
    const ws = upsertWorkspace(store, root, 'x')
    expect(listConversations(store, ws.id)).toEqual([])
    expect(listRecentConversations(store)).toEqual([])
    store.close()
  })

  /** 不填写时仍为用户会话：`qy run "..."` 使用此路径，此类会话必须能被列出。 */
  test('未填写来源的仍为用户会话', async () => {
    const { store, root } = await askOnce()
    const ws = upsertWorkspace(store, root, 'x')
    expect(listConversations(store, ws.id)).toHaveLength(1)
    expect(listConversations(store, ws.id)[0]?.source).toBeNull()
  })

  /**
   * 未配置模型时发送被拒绝：在创建 run 之前抛出，且不创建会话；不能先写入一条没有模型、
   * 无法发出请求的会话再报错。此处测试的是行为，不是调用次数。
   */
  test('未配置模型时在创建 run 之前拒绝，且不创建会话', async () => {
    const store = new Store({ path: ':memory:' })
    const root = await mkdtemp(join(tmpdir(), 'qywork-src-'))
    const noModel = { providers: {} } as QyConfig
    const s = new Session({
      content: blobs,
      store,
      config: noModel,
      workspaceRoot: root,
      signal: new AbortController().signal,
    })
    let threw: unknown = null
    try {
      for await (const _ of s.ask('随便问一句')) break
    } catch (e) {
      threw = e
    }
    await s.dispose()
    expect((threw as Error | null)?.message).toBe(NO_MODEL_MESSAGE)
    const ws = upsertWorkspace(store, root, 'x')
    expect(listConversations(store, ws.id)).toEqual([])
    store.close()
  })
})

/**
 * 读取记录是否已接入。
 *
 * 本组锁定装配：`files.ts` 只约定形状，生命周期由此处提供。未接入时
 * 它会静默回退到 run 内记账，上一轮已读取的文件在本轮修改时因此先失败一次：
 * 即原始失败形状，且不产生任何报错。
 */
describe('工具上下文的读取记录', () => {
  test('两个 run 共用同一份记录，且写入账本并按会话归属', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const make = (runId: string, _emit: () => void, target: string, conv: string) =>
      toolContext(s, runId, target, conv)

    const first = make('rn_1', () => {}, 'm', conv.id)
    const second = make('rn_2', () => {}, 'm', conv.id)
    first.port(FileReadPort)?.mark('C:/ws/a.ts', 'h1')

    expect(second.port(FileReadPort)?.seen('C:/ws/a.ts')).toBe('h1')
    expect(fileReadHash(store, conv.id, 'C:/ws/a.ts')).toBe('h1')
    store.close()
  })
})

/*
 * 会话标题。
 *
 * 标题只在一处产生：第一条用户消息写入数据库之后。创建会话时不生成标题：此时正文
 * 尚不存在（界面端先创建会话、后发送第一条消息），只能取得空串，
 * 侧栏会因此显示一整列「新对话」。
 *
 * 此处只消费 `ask()` 的第一条事件即停止：标题在此之前已写入，继续执行则需要真实
 * 连接 provider。在此处停止同时验证：不发出任何请求时标题已经存在。
 */
describe('会话标题', () => {
  const firstEvent = async (s: Session, prompt: string, existing?: string) => {
    for await (const ev of s.ask(prompt, existing as never)) return ev
    return null
  }

  test('第一条消息确定标题，并立即广播', async () => {
    const { s, store } = await session()
    const ev = await firstEvent(s, '帮我把侧栏的时间显示出来\n第二行是细节')
    expect(ev?.type).toBe('conversation.updated')
    const conv = listRecentConversations(store, 1)[0]
    expect(conv?.title).toBe('帮我把侧栏的时间显示出来')
    expect((ev as { title: string }).title).toBe('帮我把侧栏的时间显示出来')
    const snapshots = listRunContextSnapshots(store, conv!.id)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.segments.some((segment) => segment.group === 'workspaceState')).toBe(true)
    store.close()
  })

  /** 占用取自上下文面板的读数，窗口与压缩比例取自当前模型；尚未发送请求的会话为不足 1 万。 */
  test('run 快照写明本轮开始时的上下文占用、窗口与自动压缩的比例', async () => {
    const { s, store } = await session()
    await firstEvent(s, '第一条消息')
    const conv = listRecentConversations(store, 1)[0]!
    const window = lookupModel('deepseek-v4-flash', 'openai_chat_completions').contextWindow
    const state = listRunContextSnapshots(store, conv.id)[0]!.segments.map((x) => x.content)
    const line = state
      .join('\n')
      .split('\n')
      .find((l) => l.startsWith('上下文：'))
    expect(line).toBe(
      `上下文：本轮开始时已用不足 1 万 / ${Math.round(window / 1000) / 10} 万 token，约 80% 时自动压缩`,
    )
    store.close()
  })

  test('上一份待办全部完成后，第二条指令的 run 快照不再包含旧清单', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'deepseek-v4-flash',
    })
    const old = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'deepseek-v4-flash',
      clientRequestId: 'old-completed-todos',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    appendStep(store, {
      runId: old.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { todos: [{ content: '旧任务', status: 'completed' }] },
      } as never,
    })

    await firstEvent(s, '检查三个新问题并逐项修复', conv.id)

    const snapshot = listRunContextSnapshots(store, conv.id).at(-1)?.segments ?? []
    expect(snapshot.some((segment) => segment.content.includes('## 当前待办清单'))).toBe(false)
    expect(snapshot.map((segment) => segment.content).join('\n')).not.toContain('旧任务')
    store.close()
  })

  /* 第二条消息不得覆盖第一条消息确定的名称，否则列表中该行会随每次发言变化。 */
  test('第二条消息不覆盖已有标题', async () => {
    const { s, store } = await session()
    await firstEvent(s, '第一句')
    const conv = listRecentConversations(store, 1)[0]
    await firstEvent(s, '第二句', conv?.id)
    expect(listRecentConversations(store, 1)[0]?.title).toBe('第一句')
    store.close()
  })

  /* 用户修改过的名称同样不得被下一条消息覆盖。 */
  test('用户修改过的名称不被覆盖', async () => {
    const { s, store } = await session()
    await firstEvent(s, '第一句')
    const conv = listRecentConversations(store, 1)[0]
    setConversationTitle(store, conv?.id as never, '我自己起的名字')
    await firstEvent(s, '第二句', conv?.id)
    expect(listRecentConversations(store, 1)[0]?.title).toBe('我自己起的名字')
    store.close()
  })

  /*
   * 处理第一条消息时，读取会话与写入自动标题之间间隔若干 await。在其间必经的 `delegate.targets()` 中改名，
   * 复现发出第一条消息后立即改名的情况：自动标题不得覆盖该名称。
   */
  test('读取会话之后、写入自动标题之前用户修改了名称：保留用户的名称', async () => {
    let target: Store | null = null
    const renaming: DelegatePort = {
      ...delegate,
      targets: async () => {
        const conv = target ? listRecentConversations(target, 1)[0] : undefined
        if (target && conv) setConversationTitle(target, conv.id, '中途改的名字')
        return delegate.targets()
      },
    }
    const { s, store } = await session({ ports: new Ports([provide(DelegatePort, renaming)]) })
    target = store
    await firstEvent(s, '第一句')
    expect(listRecentConversations(store, 1)[0]?.title).toBe('中途改的名字')
    await s.dispose()
    store.close()
  })
})

/*
 * 被折叠历史的读取。
 *
 * 摘要中 run 内注入的用户消息标记为 `[message:<runId>:<stepId>]`，
 * 该消息不在 `messages` 表中。此通道缺少这一回退时，摘要中写有地址、取回却报告
 * 不存在，压缩即造成信息丢失。
 */
describe('注入消息的读取', () => {
  test('按 <runId>:<stepId> 取回原文，执行记录入口返回 null', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'user',
      content: '改成只列文件名',
      payload: { kind: 'user' },
    })

    const make = (runId: string, _emit: () => void, target: string, conv: string) =>
      toolContext(s, runId, target, conv)
    const ctx = make(run.id, () => {}, 'm', conv.id)
    const address = `${run.id}:${step.id}`

    expect(ctx.port(HistoryPort)?.message(address)).toEqual({
      role: 'user',
      content: '改成只列文件名',
    })
    // 执行记录入口必须返回 null：其返回形状是 {tool,status,args,outcome}，
    // 套用到该记录只会返回 tool:'unknown' 与两个空 JSON，形式上已被处理。
    expect(ctx.port(HistoryPort)?.step(address)).toBeNull()
    // 搜索按消息类型报告，因此模型取得的标记是 [message:…]，与取回入口一致。
    expect(ctx.port(HistoryPort)?.search('只列文件名', 10)).toEqual([
      { id: address, kind: 'message', line: '改成只列文件名' },
    ])
    store.close()
  })

  /**
   * 助手正文位于 text step 中。摘要中给出的地址是本次生成的第一条 text step，
   * 读取结果必须是整段正文（思考将其切分为多条），执行记录入口返回 null，搜索按消息类型报告。
   */
  test('助手正文按 <runId>:<stepId> 取回整段且可被搜索，执行记录入口返回 null', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const first = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'text',
      content: '先定签名算法：',
      providerBatchId: 'bt_1',
    })
    appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'thinking',
      content: '想',
      providerBatchId: 'bt_1',
    })
    const rest = appendStep(store, {
      runId: run.id,
      seq: 3,
      kind: 'text',
      content: '用 RS256。',
      providerBatchId: 'bt_1',
    })

    const make = (runId: string, _emit: () => void, target: string, conv: string) =>
      toolContext(s, runId, target, conv)
    const ctx = make(run.id, () => {}, 'm', conv.id)
    const address = `${run.id}:${first.id}`

    expect(ctx.port(HistoryPort)?.message(address)).toEqual({
      role: 'assistant',
      content: '先定签名算法：用 RS256。',
    })
    expect(ctx.port(HistoryPort)?.step(address)).toBeNull()
    // 命中的是切分后的其中一条；按其地址读取的仍是整段。
    expect(ctx.port(HistoryPort)?.search('RS256', 10)).toEqual([
      { id: `${run.id}:${rest.id}`, kind: 'message', line: '用 RS256。' },
    ])
    expect(ctx.port(HistoryPort)?.message(`${run.id}:${rest.id}`)?.content).toBe(
      '先定签名算法：用 RS256。',
    )
    store.close()
  })
})

/*
 * 带图执行记录的读取。
 *
 * 图像字节固定保存在 step payload 的 `outcome.data.images` 中；取回时必须作为图像块返回，
 * outcome 文本中不得包含 base64：模型无法理解这段正文，却按全额计费。
 */
describe('带图执行记录的读取', () => {
  test('call_id 与 step id 两个入口都将图片拆分为图像块，outcome 文本不含字节', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const shot = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_file',
      toolCallId: 'call_shot',
      providerBatchId: 'bt_1',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(
      store,
      shot.id,
      'success',
      {
        kind: 'tool_result',
        args: { path: 'shot.png' },
        outcome: {
          status: 'success',
          executed: true,
          message: '读取 shot.png（图片）',
          data: { images: [{ data: 'QUJD', mime: 'image/png' }] },
        },
      } as never,
      undefined,
      blobs,
    )
    const plain = appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'read_file',
      toolCallId: 'call_plain',
      providerBatchId: 'bt_2',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, plain.id, 'success', {
      kind: 'tool_result',
      args: { path: 'a.ts' },
      outcome: { status: 'success', executed: true, message: '读取 a.ts', data: { lines: 3 } },
    } as never)

    const make = (runId: string, _emit: () => void, target: string, conv: string) =>
      toolContext(s, runId, target, conv)
    const ctx = make(run.id, () => {}, 'm', conv.id)

    const shotRecord = ctx.port(HistoryPort)?.step(`${run.id}:${shot.id}`)
    expect(shotRecord?.images).toEqual([{ data: 'QUJD', mime: 'image/png' }])
    expect(shotRecord?.outcome).not.toContain('QUJD')
    expect(JSON.parse(shotRecord?.outcome ?? '{}')).toMatchObject({
      message: '读取 shot.png（图片）',
    })

    // 没有图的记录不带 `images` 键，`data` 原样保留。
    const text = ctx.port(HistoryPort)?.step(`${run.id}:${plain.id}`)
    expect(text).not.toHaveProperty('images')
    expect(JSON.parse(text?.outcome ?? '{}')).toMatchObject({ data: { lines: 3 } })
    store.close()
  })

  /** 附带文本块的标记必须独立成块：写入 outcome 文本后既不能整块替换，估算也只按标记计。 */
  test('附带文本块拆分为独立的块并保留声明的特征计数，outcome 文本不含标记', async () => {
    const { s, store } = await session()
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const marker = '[[cloud:pkg/SKILL.md#sha256:77aa]]'
    const features = textFeatures('技能主文档的正文。'.repeat(1000))
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_skill',
      toolCallId: 'call_declared',
      providerBatchId: 'bt_1',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: { name: 'pkg' },
      outcome: {
        status: 'success',
        executed: true,
        message: '读取 SKILL.md',
        data: { path: 'SKILL.md', texts: [{ text: marker, features }] },
      },
    } as never)

    const ctx = toolContext(s, run.id, 'm', conv.id)
    const record = ctx.port(HistoryPort)?.step(`${run.id}:${step.id}`)
    expect(record?.texts).toEqual([{ type: 'text', text: marker, features }])
    expect(record?.outcome).not.toContain(marker)
    expect(JSON.parse(record?.outcome ?? '{}')).toMatchObject({ data: { path: 'SKILL.md' } })
    store.close()
  })
})

/** `workspaceWithMcp` 会修改 `QYWORK_HOME`，每条用例执行完毕后恢复原值。 */
const HOME_BEFORE = process.env.QYWORK_HOME
afterEach(() => {
  if (HOME_BEFORE === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = HOME_BEFORE
})

describe('浏览器控制与本轮执行绑定', () => {
  /** 只记录调用情况。断言的是释放时机，不是调用次数。 */
  function fakeBrowser(): { port: BrowserPort; released: () => number } {
    let released = 0
    const tab = { tabId: 'bt_1', url: 'https://a', title: 'A', controlled: true }
    const observation = {
      tabId: 'bt_1',
      url: 'https://a',
      title: 'A',
      observationId: 'ob_1',
      elements: [],
      truncated: false,
    }
    const port = {
      localFiles: () => {},
      tabs: async () => [tab],
      open: async () => tab,
      bind: async () => tab,
      close: async () => {},
      navigate: async () => ({ observation }),
      observe: async () => observation,
      act: async () => ({ observation }),
      wait: async () => ({ met: true, observation }),
      upload: async () => ({ files: [] }),
      download: async () => ({}),
      release: async () => {
        released += 1
      },
    } satisfies BrowserPort
    return { port, released: () => released }
  }

  test('用户停止时立即撤销控制，不等待本轮收尾', async () => {
    const browser = fakeBrowser()
    const ac = new AbortController()
    const { s, store } = await session({
      ports: new Ports([provide(BrowserPort, browser.port)]),
      signal: ac.signal,
    })
    expect(browser.released()).toBe(0)
    ac.abort()
    await new Promise((r) => setTimeout(r, 0))
    expect(browser.released()).toBe(1)
    await s.dispose()
    store.close()
  })

  test('收尾时同样释放一次，重复调用由端口自行处理', async () => {
    const browser = fakeBrowser()
    const { s, store } = await session({ ports: new Ports([provide(BrowserPort, browser.port)]) })
    await s.dispose()
    await new Promise((r) => setTimeout(r, 0))
    expect(browser.released()).toBe(1)
    store.close()
  })

  /** 七个内置浏览器工具。整组按通道注册，不单独开关。 */
  const SEVEN = [
    'browser_tabs',
    'browser_navigate',
    'browser_observe',
    'browser_act',
    'browser_wait',
    'browser_upload',
    'browser_download',
  ]

  test('没有端口时七个浏览器工具均不注册，不保留必然报错的工具名', async () => {
    const { s, store, names } = await session()
    const listed = names()
    for (const name of SEVEN) expect(listed).not.toContain(name)
    await s.dispose()
    store.close()
  })

  test('接入端口之后七个工具均进入工具表', async () => {
    const browser = fakeBrowser()
    const { s, store, names } = await session({
      ports: new Ports([provide(BrowserPort, browser.port)]),
    })
    const listed = names()
    for (const name of SEVEN) expect(listed).toContain(name)
    await s.dispose()
    store.close()
  })

  test('角色的 allowedTools 同样筛选浏览器工具', async () => {
    const browser = fakeBrowser()
    const { s, store, names } = await session({
      ports: new Ports([provide(BrowserPort, browser.port)]),
      allowedTools: ['browser_observe', 'read_file'],
    })
    const listed = names()
    expect(listed).toContain('browser_observe')
    expect(listed).not.toContain('browser_act')
    await s.dispose()
    store.close()
  })

  test('成员会话没有端口，即使指定也无法注册', async () => {
    const { s, store, names } = await session({
      allowedTools: ['browser_observe', 'read_file'],
    })
    const listed = names()
    expect(listed).toContain('read_file')
    expect(listed).not.toContain('browser_observe')
    await s.dispose()
    store.close()
  })

  test('没有端口时工具上下文中没有浏览器通道', async () => {
    const { s, store } = await session()
    const ctx = toolContext(s, 'run_1', 'deepseek-v4-flash', 'cv_1')
    expect(ctx.port(BrowserPort)).toBeNull()
    await s.dispose()
    store.close()
  })

  test('有端口时原样透传给工具上下文', async () => {
    const browser = fakeBrowser()
    const { s, store } = await session({ ports: new Ports([provide(BrowserPort, browser.port)]) })
    const ctx = toolContext(s, 'run_1', 'deepseek-v4-flash', 'cv_1')
    expect(ctx.port(BrowserPort)).toBe(browser.port)
    await s.dispose()
    store.close()
  })
})

/*
 * 同一会话被另一个进程占用（例如终端的 qy 正在运行该会话，桌面端又发送了一条消息）。
 * 占用进程是 `store` 包的测试子进程，创建一轮后不退出。
 */
describe('会话被另一个进程占用', () => {
  test('创建轮次被拒绝并说明占用方，该消息不写入数据库', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-sess-busy-'))
    const path = join(dir, 'ledger.sqlite3')
    const store = new Store({ path, owner: 'serve' })
    const s = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot: dir,
      signal: new AbortController().signal,
    })
    const ws = listWorkspaces(store)[0]!
    const conv = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'deepseek-v4-flash',
    })
    const holder = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../../store/src/concurrency-child.ts')],
      {
        env: {
          ...process.env,
          QY_CC_MODE: 'hold',
          QY_CC_DB: path,
          QY_CC_ARG: `${conv.id}|${ws.id}`,
          QY_CC_OWNER: 'cli',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    try {
      const reader = holder.stdout.getReader()
      let text = ''
      while (!text.includes(String.fromCharCode(10))) {
        const { value, done } = await reader.read()
        if (done) break
        text += new TextDecoder().decode(value)
      }
      expect(JSON.parse(text.trim()).ok).toBe(true)

      let error: unknown = null
      try {
        for await (const _ of s.ask('桌面端发的一句', conv.id)) {
          // 被拒绝时不应产生任何事件。
        }
      } catch (err) {
        error = err
      }
      expect(String((error as Error | null)?.message)).toContain(
        `该会话已在终端的 qy 中执行（pid ${holder.pid}）`,
      )
      expect(listMessages(store, conv.id)).toEqual([])
    } finally {
      holder.kill()
      await holder.exited
      await s.dispose()
      store.close()
    }
  }, 30_000)
})

/**
 * 本会话的附件对 `read_file` 只读可见：截图缩小发送后需按路径截取局部放大，被移出后需按路径重新读取。
 * 粘贴的截图存放在 `~/.qywork/attachments/<会话>/`，不在工作区内，没有这一条时只有在「完全访问」下才可读取。
 */
test('本会话的附件路径进入只读根，read_file 可读', async () => {
  const { s, store } = await session()
  const ws = listWorkspaces(store)[0]!
  const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
  const outside = await mkdtemp(join(tmpdir(), 'qywork-attached-'))
  const shot = join(outside, 'shot.png')
  await writeFile(shot, Buffer.from('x'))
  appendMessage(store, {
    conversationId: conv.id,
    role: 'user',
    content: '看图',
    attachments: [{ type: 'image', name: 'shot.png', mime: 'image/png', size: 1, path: shot }],
  })
  const ctx = toolContext(s, 'rn_x', 'm', conv.id)
  expect(ctx.readOnlyRoots).toContain(shot)
  // 同目录下的其他文件不因此可读：授权的是附件本身。
  expect(ctx.readOnlyRoots).not.toContain(outside)
  await s.dispose()
  store.close()
})
