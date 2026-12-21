/**
 * 工具图片与附件图片在后续请求中的保留范围。
 *
 * 覆盖范围：`loop/index.ts` 的 `buildRequest` 媒体去留（`loop/request.ts` 的 `evictedMedia`），
 * `loop/oversized.ts` 的 `deferLatestInputs` 与 `loop/attempt.ts` 中带 `input[N]` 的 413 分支，
 * 以及它与 `materialize` 能力过滤、`compaction.ts` 收纳的先后关系；正文库引用形态的工具图片只在发送前读取保留的那些，
 * 轮内的工具消息由 `settleTool` 返回的记录生成（`loop/tool-wave.ts`）。
 *
 * 断言针对适配器实际收到的请求：去留、投影、能力过滤三个步骤都在它之前，
 * 只检查装配中间结果会遗漏「模型不接受图片、图片被替换为文字注记」这一分支。
 * 三种协议的序列化不丢失图片由 `runtime/input-image-recovery.test.ts` 通过真实 HTTP 锁定。
 */

import { expect, test } from 'bun:test'
import type {
  ChatRequest,
  ContentBlock,
  LlmAdapter,
  ProviderEvent,
  WireMessage,
  WireToolCall,
} from '@qywork/ai'
import {
  CLOUD_MAX_REQUEST_BYTES,
  DEFAULT_DENSITY,
  estimateRequest,
  lookupModel,
  ProviderError,
} from '@qywork/ai'
import { CLOUD_PROVIDER } from '@qywork/core'
import { condenseMessage, IMAGES_OMITTED } from '../compaction.ts'
import { AgentLoop } from '../index.ts'
import type { SinkPort, ToolContextBase } from '../registry.ts'
import { ToolRegistry } from '../registry.ts'
import type { LoopPersistence } from './types.ts'

function persistence(): LoopPersistence {
  let seq = 0
  let requests = 0
  return {
    nextSeq: () => ++seq,
    markImagesUndelivered: () => [],
    markRequestHeaders: () => {},
    markRequestFirstEvent: () => {},
    markRequestContent: () => {},
    recordRequestDiagnostic: () => {},
    landUserStep: () => `st_user_${seq}`,
    openTextStep: () => `st_text_${seq}`,
    openThinkingStep: () => `st_think_${seq}`,
    failThinkingSteps: () => {},
    appendText: () => {},
    openToolStep: () => `st_tool_${seq}`,
    markExecuting: () => {},
    settleTool: (_stepId, _status, outcome) => outcome,
    saveUsage: () => {},
    recordCompaction: () => {},
    openRequest: () => `pr_${++requests}`,
    markRequestSent: () => {},
    settleRequest: () => {},
  }
}

/** 一轮即结束的模拟适配器，原样保存它收到的请求。 */
function capturingAdapter(opts: { vision: boolean | null } = { vision: true }): LlmAdapter & {
  seen: ChatRequest[]
} {
  const base = lookupModel('claude-opus-5', 'anthropic_messages')
  const seen: ChatRequest[] = []
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec: { ...base, vision: opts.vision },
    seen,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      seen.push(req)
      yield { type: 'request_prepared', measuredInputTokens: estimateRequest(req, base.density) }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
}

function baseCtx(runId: string, sink: SinkPort | null = null): ToolContextBase {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv',
    runId,
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink,
    port: () => null,
    signal: new AbortController().signal,
    requestPermission: async () => ({ allowed: true }),
  }
}

function envelopeOf(callId: string): string {
  return JSON.stringify({
    call_id: callId,
    tool: 'screenshot',
    status: 'success',
    executed: true,
    summary: '截图完成',
  })
}

/** 一条带图片的工具结果，结构与生产代码中 `toolResultContent` 的产物相同。 */
function shot(callId: string, batchId: string | null, bytes: string): WireMessage {
  const content: ContentBlock[] = [
    { type: 'text', text: envelopeOf(callId) },
    { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: bytes } },
  ]
  return {
    role: 'tool',
    toolCallId: callId,
    content,
    _group: 'executionRecords',
    ...(batchId === null ? {} : { _batch: batchId }),
  }
}

function callsMessage(batchId: string | null, callIds: string[]): WireMessage {
  return {
    role: 'assistant',
    content: '',
    toolCalls: callIds.map((id) => ({ id, name: 'screenshot', arguments: {} })),
    _group: 'executionRecords',
    ...(batchId === null ? {} : { _batch: batchId }),
  }
}

/** 包含两张图片的工具波次。 */
function wave(batchId: string, prefix: string): WireMessage[] {
  return [
    callsMessage(batchId, [`${prefix}_1`, `${prefix}_2`]),
    shot(`${prefix}_1`, batchId, `${prefix.toUpperCase()}A`),
    shot(`${prefix}_2`, batchId, `${prefix.toUpperCase()}B`),
  ]
}

async function askOnce(
  adapter: LlmAdapter,
  persist: LoopPersistence,
  history: WireMessage[],
  runId: string,
  compaction?: {
    project: (m: WireMessage[]) => WireMessage[]
    run?: () => Promise<{ status: 'skipped'; reasonCode: 'nothing_to_fold' }>
  },
  sink: SinkPort | null = null,
  registry = new ToolRegistry(),
): Promise<void> {
  const loop = new AgentLoop({
    adapter,
    registry,
    systemPrompt: 'sys',
    makeToolContext: (id) => baseCtx(id, sink),
    persist,
    ...(compaction
      ? {
          compaction: {
            project: compaction.project,
            run:
              compaction.run ??
              (async () => ({ status: 'skipped' as const, reasonCode: 'nothing_to_fold' })),
          },
        }
      : {}),
  })
  for await (const _ of loop.run({
    compactPercent: 80,
    runId: runId as never,
    history,
    signal: new AbortController().signal,
  })) {
    // 断言针对适配器收到的请求。
  }
}

function imagesIn(req: ChatRequest | undefined): string[] {
  const out: string[] = []
  for (const m of req?.messages ?? []) {
    if (typeof m.content === 'string') continue
    for (const b of m.content) {
      if (b.type === 'image' && b.source.kind === 'base64') out.push(b.source.data)
    }
  }
  return out
}

const USER: WireMessage = { role: 'user', content: '看一下', _group: 'historyMessages' }

/** 解码后约 `mb` MB 的 base64，以前缀区分图片。 */
const big = (tag: string, mb: number): string =>
  tag + 'A'.repeat(Math.ceil((mb * 1024 * 1024 * 4) / 3))
const tagOf = (data: string): string => data.replace(/A+$/, '')

/** 包含一张图片的工具波次。 */
function bigWave(batchId: string, tag: string, mb: number): WireMessage[] {
  return [callsMessage(batchId, [tag]), shot(tag, batchId, big(tag, mb))]
}

test('总量在上限内时更早批次的图片均保留在请求中', async () => {
  const adapter = capturingAdapter()
  await askOnce(
    adapter,
    persistence(),
    [USER, ...wave('pr_old', 'first'), ...wave('pr_new', 'second')],
    'rn_keep',
  )
  expect(imagesIn(adapter.seen[0])).toEqual(['FIRSTA', 'FIRSTB', 'SECONDA', 'SECONDB'])
})

test('没有请求体拒绝时，四批共十一兆字节的图片全部按原精度发送', async () => {
  const adapter = capturingAdapter()
  await askOnce(
    adapter,
    persistence(),
    [
      USER,
      ...bigWave('pr_1', 'one', 2.8),
      ...bigWave('pr_2', 'two', 2.8),
      ...bigWave('pr_3', 'three', 2.8),
      ...bigWave('pr_4', 'four', 2.8),
    ],
    'rn_evict',
  )
  expect(imagesIn(adapter.seen[0]).map(tagOf)).toEqual(['one', 'two', 'three', 'four'])
})

test('实际 413 才缩减已发送的历史画面；保留最新画面，连续拒绝不无限重发', async () => {
  for (const alwaysReject of [false, true]) {
    const adapter = capturingAdapter()
    const next = adapter.stream.bind(adapter)
    let attempts = 0
    adapter.stream = async function* (req) {
      attempts++
      if (attempts === 1 || alwaysReject) {
        adapter.seen.push(req)
        throw new ProviderError({
          provider: 'anthropic_messages',
          status: 413,
          code: 'invalid_request',
          message: 'Request Entity Too Large',
        })
      }
      yield* next(req)
    }
    await askOnce(
      adapter,
      persistence(),
      [USER, ...bigWave('pr_one', 'one', 1.2), ...bigWave('pr_two', 'two', 1.2)],
      'rn_recovery',
    )
    expect(attempts).toBe(alwaysReject ? 3 : 2)
    if (alwaysReject) {
      expect(imagesIn(adapter.seen[2])).toEqual([])
      expect(JSON.stringify(adapter.seen[2]?.messages)).toContain('请求体过大')
    }
    expect(imagesIn(adapter.seen[0]).map(tagOf)).toEqual(['one', 'two'])
    expect(imagesIn(adapter.seen[1]).map(tagOf)).toEqual(['two'])
    expect(JSON.stringify(adapter.seen[1]?.messages[2]?.content)).toContain('images_reduced')
  }
})

/** 附件图片与工具图片共用同一预算：在上限内时历史轮次的附件仍保留在请求中。 */
test('历史用户消息的附件图片在上限内时保留在请求中', async () => {
  const adapter = capturingAdapter()
  const attached: WireMessage = {
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/jpeg', source: { kind: 'base64', data: 'PHOTO' } },
      { type: 'text', text: '这是上一轮发的图' },
    ],
    _group: 'historyMessages',
  }
  await askOnce(adapter, persistence(), [attached, ...wave('pr_gen', 'shot')], 'rn_attach')
  expect(imagesIn(adapter.seen[0])).toEqual(['PHOTO', 'SHOTA', 'SHOTB'])
})

/**
 * 能力过滤只在请求副本上把图片替换为文字注记：历史不变，切换回支持图片的模型时原图仍在。
 */
test('模型不接受图片时替换为文字注记，切换回支持图片的模型时仍带原图', async () => {
  const history = [USER, ...wave('pr_gen', 'shot')]
  const blind = capturingAdapter({ vision: false })
  await askOnce(blind, persistence(), history, 'rn_blind')
  expect(imagesIn(blind.seen[0])).toEqual([])

  const seeing = capturingAdapter()
  await askOnce(seeing, persistence(), history, 'rn_seeing')
  expect(imagesIn(seeing.seen[0])).toEqual(['SHOTA', 'SHOTB'])
})

/** 收纳移除图片、保留文字，信封标记 images_omitted。 */
test('压缩收纳带图片的结果后请求中没有图片，信封带标记', async () => {
  const adapter = capturingAdapter()
  await askOnce(adapter, persistence(), [USER, ...wave('pr_gen', 'shot')], 'rn_condensed', {
    project: (messages) => messages.map((m) => condenseMessage(m)),
  })
  expect(imagesIn(adapter.seen[0])).toEqual([])
  const tools = (adapter.seen[0]?.messages ?? []).filter((m) => m.role === 'tool')
  for (const t of tools) {
    expect(JSON.parse(String(t.content))).toMatchObject({ images_omitted: IMAGES_OMITTED })
  }
})

/** 正文库的替身：记录发送前读取了哪些引用。 */
function blobSink(bodies: Map<string, Buffer>): SinkPort & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    land: () => {
      throw new Error('本组不写入正文库')
    },
    read: (resourceId, start, length) => {
      reads.push(resourceId)
      return bodies.get(resourceId)?.subarray(start, start + length) ?? null
    },
    stat: () => null,
  }
}

/** 一条引用正文库图片的工具结果，结构与写入账本后由 `toolResultContent` 生成的相同。 */
function storedShot(
  callId: string,
  batchId: string,
  resourceId: string,
  bytes: number,
): WireMessage {
  return {
    role: 'tool',
    toolCallId: callId,
    content: [
      { type: 'text', text: envelopeOf(callId) },
      {
        type: 'image',
        mimeType: 'image/png',
        source: { kind: 'resource', resourceId, bytes, size: null },
      },
    ],
    _group: 'executionRecords',
    _batch: batchId,
  }
}

/**
 * 原始失败形状：历史中的工具图片在装配时全部解码为 base64（实测一条会话 526 MB），而请求只携带约 8 MB。
 * 引用形态下只在发送前读取请求中的图片：保留原图的图片，以及缩小为缩略图的图片的原图。
 */
test('正文库中的工具图片：发送前只读取请求中保留的图片', async () => {
  const MB = 1024 * 1024
  const tags = ['one', 'two', 'three', 'four']
  const bodies = new Map(tags.map((t, i) => [`rs_${t}`, Buffer.alloc(Math.round(2.8 * MB), i + 1)]))
  const sink = blobSink(bodies)
  const adapter = capturingAdapter()
  await askOnce(
    adapter,
    persistence(),
    [
      USER,
      ...tags.flatMap((t, i) => [
        callsMessage(`pr_${i}`, [t]),
        storedShot(t, `pr_${i}`, `rs_${t}`, bodies.get(`rs_${t}`)!.byteLength),
      ]),
    ],
    'rn_stored',
    undefined,
    sink,
  )
  // 未发生拒绝，正文库中的历史图片按原精度交付。
  expect(sink.reads).toEqual(['rs_one', 'rs_two', 'rs_three', 'rs_four'])
  expect(imagesIn(adapter.seen[0])).toEqual(
    tags.map((t) => bodies.get(`rs_${t}`)!.toString('base64')),
  )
  const sent = (adapter.seen[0]?.messages ?? []).flatMap((m) =>
    typeof m.content === 'string' ? [] : m.content,
  )
  expect(sent.some((b) => b.type !== 'text' && b.source.kind === 'resource')).toBe(false)
})

test('内置请求按编码后大小预检；压缩未完成时，超限引用不展开且工具状态与地址保留', async () => {
  expect(CLOUD_MAX_REQUEST_BYTES).toBe(256 * 1024 * 1024)
  const id = 'rn_over'
  const sink = blobSink(new Map())
  const adapter = capturingAdapter()
  const loop = new AgentLoop({
    providerName: CLOUD_PROVIDER,
    adapter,
    registry: new ToolRegistry(),
    systemPrompt: 'sys',
    persist: persistence(),
    makeToolContext: () => baseCtx(id, sink),
    compaction: {
      project: (messages) => messages,
      run: async (input) => {
        expect(input.trigger).toBe('recovery')
        return { status: 'failed', reasonCode: 'summary_failed', message: '摘要失败' }
      },
    },
  })
  const result = { ...storedShot('file', 'pr', 'rs_large', 193 * 1024 * 1024), _record: 'r:s' }
  const events = []
  for await (const event of loop.run({
    runId: id as never,
    history: [USER, callsMessage('pr', ['file']), result],
    compactPercent: 80,
    signal: new AbortController().signal,
  }))
    events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
  expect(events.filter((e) => e.type === 'compaction' && e.phase === 'failed')).toHaveLength(1)
  expect(sink.reads).toEqual([])
  expect(adapter.seen).toHaveLength(1)
  const tool = adapter.seen[0]!.messages.at(-1)!
  expect(tool.toolCallId).toBe('file')
  expect(JSON.stringify(tool.content)).toContain('请求体过大')
  expect(JSON.stringify(tool.content)).toContain('success')
  expect(JSON.stringify(tool.content)).toContain('r:s')
  expect(JSON.stringify(result.content)).toContain('rs_large')
})

test('正文缺失的引用替换为文字说明，不发送空图片', async () => {
  const adapter = capturingAdapter()
  await askOnce(
    adapter,
    persistence(),
    [USER, callsMessage('pr_gone', ['gone']), storedShot('gone', 'pr_gone', 'rs_gone', 100)],
    'rn_gone',
    undefined,
    blobSink(new Map()),
  )
  const tool = adapter.seen[0]?.messages.find((m) => m.role === 'tool')
  expect(imagesIn(adapter.seen[0])).toEqual([])
  expect(tool?.content).toContainEqual({ type: 'text', text: '［图片：已不存在］' })
})

/**
 * 轮内的工具消息由写入账本的记录生成：执行器返回的字节不留在上下文中，下一次请求从正文库读取。
 * 改为用执行器的结果生成时，长任务中每张截图的 base64 都在整个 run 期间常驻内存。
 */
test('轮内的工具图片写入账本后以引用进入上下文，下一次请求从正文库读取', async () => {
  const shotBytes = Buffer.alloc(3000, 9)
  const bodies = new Map<string, Buffer>()
  const sink = blobSink(bodies)
  const persist: LoopPersistence = {
    ...persistence(),
    // 与 `settleToolStep` 相同：字节移入正文库，记录中只留引用。
    settleTool: (_stepId, _status, outcome) => {
      const images = (outcome.data?.images ?? []) as { data: string; mime: string }[]
      return {
        ...outcome,
        data: {
          ...outcome.data,
          images: images.map((img, i) => {
            const body = Buffer.from(img.data, 'base64')
            bodies.set(`rs_live_${i}`, body)
            return { resourceId: `rs_live_${i}`, mime: img.mime, bytes: body.byteLength }
          }),
        },
      }
    },
  }
  const registry = new ToolRegistry()
  registry.register({
    name: 'screenshot',
    description: '截图。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    verb: '读取',
    category: 'context',
    facet: '测试',
    summary: '测试夹具',
    permissionEffect: 'read',
    async fn() {
      return {
        status: 'success',
        message: '截图完成',
        data: { images: [{ data: shotBytes.toString('base64'), mime: 'image/png' }] },
      }
    },
  })
  const base = capturingAdapter()
  const call: WireToolCall = { id: 'c_shot', name: 'screenshot', arguments: {} }
  let turn = 0
  const adapter: typeof base = {
    ...base,
    async *stream(req) {
      base.seen.push(req)
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      if (turn++ === 0) {
        yield { type: 'tool_calls', calls: [call], at: Date.now() }
        yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        return
      }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
  await askOnce(adapter, persist, [USER], 'rn_live', undefined, sink, registry)
  expect(base.seen).toHaveLength(2)
  expect(sink.reads).toEqual(['rs_live_0'])
  expect(imagesIn(base.seen[1])).toEqual([shotBytes.toString('base64')])
})

function rejecting(param: string | undefined) {
  return new ProviderError({
    provider: 'anthropic_messages',
    status: 413,
    code: 'invalid_request',
    message: 'request too large',
    ...(param === undefined ? {} : { detail: { providerParam: param } }),
  })
}

test('带 input[N] 的 413 只替换最新未回答输入，不压缩且历史媒体保留', async () => {
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  let summaries = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting('input[7]')
    }
    yield* next(req)
  }
  await askOnce(
    adapter,
    persistence(),
    [USER, ...wave('pr_old', 'first'), ...wave('pr_new', 'second')],
    'rn_param_image',
    {
      project: (messages) => messages,
      run: async () => {
        summaries++
        return { status: 'skipped', reasonCode: 'nothing_to_fold' }
      },
    },
  )
  expect(summaries).toBe(0)
  expect(attempts).toBe(2)
  expect(imagesIn(adapter.seen[0])).toEqual(['FIRSTA', 'FIRSTB', 'SECONDA', 'SECONDB'])
  expect(imagesIn(adapter.seen[1])).toEqual(['FIRSTA', 'FIRSTB'])
  expect(JSON.stringify(adapter.seen[1]?.messages)).toContain('请求体过大')
})

test('带 input[N] 的 413 也替换最新的读取类工具结果', async () => {
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting('input[8]')
    }
    yield* next(req)
  }
  const read: WireMessage = {
    role: 'tool',
    toolCallId: 'read_new',
    content: JSON.stringify({
      call_id: 'read_new',
      tool: 'read_file',
      status: 'success',
      executed: true,
      result: { content: '很长的读取结果' },
    }),
    _record: 'st_read_new',
    _group: 'executionRecords',
    _batch: 'pr_new',
  }
  await askOnce(
    adapter,
    persistence(),
    [USER, ...wave('pr_old', 'first'), callsMessage('pr_new', ['read_new']), read],
    'rn_param_read',
    {
      project: (messages) => messages,
      run: async () => ({ status: 'skipped', reasonCode: 'nothing_to_fold' }),
    },
  )
  expect(attempts).toBe(2)
  expect(imagesIn(adapter.seen[1])).toEqual(['FIRSTA', 'FIRSTB'])
  const latest = adapter.seen[1]?.messages.at(-1)
  expect(String(latest?.content)).toContain('请求体过大，读取结果未送达')
})

test('不带 param 的 413 仍然先压缩', async () => {
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  let summaries = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  await askOnce(
    adapter,
    persistence(),
    [USER, ...wave('pr_old', 'first'), ...wave('pr_new', 'second')],
    'rn_no_param',
    {
      project: (messages) => messages,
      run: async () => {
        summaries++
        return { status: 'skipped', reasonCode: 'nothing_to_fold' }
      },
    },
  )
  expect(summaries).toBe(1)
  expect(attempts).toBeGreaterThan(1)
})

test('带 param 但最新输入没有可替换内容时回到原有顺序', async () => {
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  let summaries = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting('input[6]')
    }
    yield* next(req)
  }
  await askOnce(
    adapter,
    persistence(),
    [
      USER,
      ...wave('pr_old', 'first'),
      { role: 'assistant', content: '已完成', _group: 'executionRecords' },
      { role: 'user', content: '继续', _group: 'historyMessages' },
    ],
    'rn_param_nothing',
    {
      project: (messages) => messages,
      run: async () => {
        summaries++
        return { status: 'skipped', reasonCode: 'nothing_to_fold' }
      },
    },
  )
  expect(summaries).toBe(1)
  expect(attempts).toBeGreaterThan(1)
})
