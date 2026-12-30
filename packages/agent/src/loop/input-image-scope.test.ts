/**
 * 工具图片与附件图片在后续请求中的保留范围。
 *
 * 覆盖范围：`loop/index.ts` 的 `buildRequest` 媒体去留（媒体只在历史压缩的收纳中移出），
 * `loop/oversized.ts` 的 `deferRead` 与 Responses 协议中带 `input[N]` 的 413 分支，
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
  buildAdapter,
  CLOUD_MAX_REQUEST_BYTES,
  DEFAULT_DENSITY,
  estimateRequest,
  lookupModel,
  ProviderError,
} from '@qywork/ai'
import { type AgentEvent, CLOUD_PROVIDER } from '@qywork/core'
import { type CompactionOutcome, condenseMessage, IMAGES_OMITTED } from '../compaction.ts'
import { AgentLoop } from '../index.ts'
import type { SinkPort, ToolContextBase } from '../registry.ts'
import { ToolRegistry } from '../registry.ts'
import type { LoopPersistence, RunInput } from './types.ts'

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

/** 记录请求账的字节数与指纹，以及已结束的压缩记录数。 */
function ledgerPersistence(): {
  persist: LoopPersistence
  rows: {
    requestBytes: number
    payloadHash: string
    purpose: string
    occupancyTokens: number | undefined
  }[]
  records: () => number
  compactionOccupancies: number[]
} {
  let requests = 0
  let compactionRecords = 0
  const rows: {
    requestBytes: number
    payloadHash: string
    purpose: string
    occupancyTokens: number | undefined
  }[] = []
  const compactionOccupancies: number[] = []
  return {
    rows,
    compactionOccupancies,
    records: () => compactionRecords,
    persist: {
      ...persistence(),
      recordCompaction: (_runId, _seq, payload) => {
        if (payload.phase !== 'started') {
          compactionRecords++
          if (typeof payload.occupancy === 'number') compactionOccupancies.push(payload.occupancy)
        }
      },
      openRequest: (input) => {
        rows.push({
          requestBytes: input.requestBytes,
          payloadHash: input.payloadHash,
          purpose: input.purpose,
          occupancyTokens: input.occupancyTokens,
        })
        return `pr_${++requests}`
      },
    },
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
function shot(
  callId: string,
  batchId: string | null,
  bytes: string,
  mime = 'image/png',
): WireMessage {
  const content: ContentBlock[] = [
    { type: 'text', text: envelopeOf(callId) },
    { type: 'image', mimeType: mime, source: { kind: 'base64', data: bytes } },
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
    run?: () => Promise<{ status: 'skipped'; reasonCode: 'nothing_to_fold' } | CompactionOutcome>
  },
  sink: SinkPort | null = null,
  registry = new ToolRegistry(),
  anchor?: RunInput['anchor'],
  mediaRecovery?: RunInput['mediaRecovery'],
): Promise<AgentEvent[]> {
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
  const events: AgentEvent[] = []
  for await (const event of loop.run({
    compactPercent: 80,
    runId: runId as never,
    history,
    signal: new AbortController().signal,
    ...(anchor ? { anchor } : {}),
    mediaRecovery,
  })) {
    events.push(event)
  }
  return events
}

function imagesIn(req: ChatRequest | undefined): string[] {
  return imageBlocks(req).map((b) => b.data)
}

function imageBlocks(req: ChatRequest | undefined): { data: string; mime: string }[] {
  const out: { data: string; mime: string }[] = []
  for (const m of req?.messages ?? []) {
    if (typeof m.content === 'string') continue
    for (const b of m.content) {
      if (b.type === 'image' && b.source.kind === 'base64')
        out.push({ data: b.source.data, mime: b.mimeType })
    }
  }
  return out
}

/** 工具结果消息中的图片块与信封。 */
function toolImage(
  req: ChatRequest | undefined,
  callId: string,
): { data: string; mime: string; envelope: Record<string, unknown> } | undefined {
  const m = req?.messages.find((x) => x.role === 'tool' && x.toolCallId === callId)
  if (!m || !Array.isArray(m.content)) return undefined
  const text = m.content.find((b) => b.type === 'text')
  const block = m.content.find((b) => b.type === 'image')
  if (!text || text.type !== 'text' || !block || block.type !== 'image') return undefined
  if (block.source.kind !== 'base64') return undefined
  return {
    data: block.source.data,
    mime: block.mimeType,
    envelope: JSON.parse(text.text) as Record<string, unknown>,
  }
}

const PHOTO_WIDTH = 800
const PHOTO_HEIGHT = 600
const THUMB_HEIGHT = 576

let photosPromise: Promise<string[]> | undefined

/** 带噪声的渐变 JPEG(100)。重新压缩为 JPEG(85) 后字节更小；尺寸大于缩略图长边。 */
function photoSet(): Promise<string[]> {
  photosPromise ??= (async () => {
    const photon = await import('@silvia-odwyer/photon-node')
    const out: string[] = []
    for (let tag = 0; tag < 4; tag++) {
      const pixels = new Uint8Array(PHOTO_WIDTH * PHOTO_HEIGHT * 4)
      let seed = 12345 + tag * 7919
      for (let i = 0; i < pixels.length; i += 4) {
        const p = i / 4
        const x = p % PHOTO_WIDTH
        const y = (p - x) / PHOTO_WIDTH
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        const noise = ((((seed >> 16) & 31) - 16) * 12) / 16 + tag * 17
        const clip = (v: number): number => Math.max(0, Math.min(255, Math.round(v)))
        pixels[i] = clip(40 + (x / PHOTO_WIDTH) * 180 + noise)
        pixels[i + 1] = clip(30 + (y / PHOTO_HEIGHT) * 200 + noise)
        pixels[i + 2] = clip(60 + (x / PHOTO_WIDTH) * (y / PHOTO_HEIGHT) * 150 + noise)
        pixels[i + 3] = 255
      }
      const bytes = new photon.PhotonImage(pixels, PHOTO_WIDTH, PHOTO_HEIGHT).get_bytes_jpeg(100)
      out.push(Buffer.from(bytes).toString('base64'))
    }
    return out
  })()
  return photosPromise
}

async function dimensionsOf(data: string): Promise<[number, number]> {
  const photon = await import('@silvia-odwyer/photon-node')
  const img = photon.PhotonImage.new_from_byteslice(Buffer.from(data, 'base64'))
  return [img.get_width(), img.get_height()]
}

function photoWave(batchId: string, prefix: string, data: string[]): WireMessage[] {
  return [
    callsMessage(
      batchId,
      data.map((_, i) => `${prefix}_${i}`),
    ),
    ...data.map((bytes, i) => shot(`${prefix}_${i}`, batchId, bytes, 'image/jpeg')),
  ]
}

function photoHistory(photos: string[]): WireMessage[] {
  return [
    USER,
    ...photoWave('pr_old', 'old', photos.slice(0, 2)),
    ...photoWave('pr_new', 'new', photos.slice(2)),
  ]
}

const USER: WireMessage = { role: 'user', content: '看一下', _group: 'historyMessages' }

/** PNG 文件头，记录 1470×1088 像素；估算读取尺寸需要合法的图片头。 */
const BIG_HEADER = 'iVBORw0KGgoAAAANSUhEUgAABb4AAARA'

/** 解码后约 `mb` MB 的 base64，以前缀区分图片。 */
const big = (tag: string, mb: number): string =>
  BIG_HEADER + tag + 'A'.repeat(Math.ceil((mb * 1024 * 1024 * 4) / 3))
const tagOf = (data: string): string => data.slice(BIG_HEADER.length).replace(/A+$/, '')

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

test('图片无法解码时不以空图或相同请求重试，保留 413 失败', async () => {
  const adapter = capturingAdapter()
  adapter.stream = async function* (req) {
    adapter.seen.push(req)
    yield {
      type: 'request_prepared',
      measuredInputTokens: estimateRequest(req, adapter.spec.density),
    }
    throw rejecting(undefined)
  }
  const events = await askOnce(
    adapter,
    persistence(),
    [USER, ...bigWave('pr_one', 'one', 1.2), ...bigWave('pr_two', 'two', 1.2)],
    'rn_recovery',
  )
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'failed' })
  expect(adapter.seen).toHaveLength(1)
  expect(imagesIn(adapter.seen[0]).map(tagOf)).toEqual(['one', 'two'])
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

/** 使用可解码的 PNG，尾部填充数据保持各引用的测试体积与可辨识性。 */
const storedPng = (size: number, tag: number) => {
  const bytes = Buffer.alloc(size, tag)
  bytes.write(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  return bytes
}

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
 * 原始失败形状：历史中的工具图片在装配时全部解码为 base64（实测一条会话 526 MB），而旧实现按体积上限移出媒体。
 * 引用形态下只在发送前读取请求中的图片：保留原图的图片，以及缩小为缩略图的图片的原图。
 */
test('正文库中的工具图片：发送前只读取请求中保留的图片', async () => {
  const MB = 1024 * 1024
  const tags = ['one', 'two', 'three', 'four']
  const bodies = new Map(tags.map((t, i) => [`rs_${t}`, storedPng(Math.round(2.8 * MB), i + 1)]))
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

test('内置请求压缩未完成时，超限引用不替换为成功说明，不发送主请求', async () => {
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
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'failed' })
  expect(events.filter((e) => e.type === 'compaction' && e.phase === 'failed')).toHaveLength(1)
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'run.error', message: expect.stringContaining('256 MB') }),
  )
  expect(adapter.seen).toHaveLength(0)
  expect(JSON.stringify(result.content)).toContain('rs_large')
})

test('历史工具图片被截断时仅替换该项，保留前后图片和原始引用', async () => {
  const a = storedPng(80, 1)
  const b = storedPng(80, 2)
  const bodies = new Map([
    ['a', a],
    ['cut', a.subarray(0, 45)],
    ['b', b],
  ])
  const adapter = capturingAdapter()
  const history = [
    USER,
    callsMessage('pr', [...bodies.keys()]),
    ...Array.from(bodies, ([id, bytes]) => storedShot(id, 'pr', id, bytes.length)),
  ]
  await askOnce(adapter, persistence(), history, 'rn_damaged', undefined, blobSink(bodies))
  expect(imagesIn(adapter.seen[0])).toEqual([a.toString('base64'), b.toString('base64')])
  const cut = adapter.seen[0]?.messages.find((m) => m.toolCallId === 'cut')
  expect(cut?.content).toContainEqual({
    type: 'text',
    text: expect.stringContaining('无法解码，未发送'),
  })
  expect(JSON.stringify(history[3]?.content)).toContain('"resourceId":"cut"')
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
  const shotBytes = storedPng(3000, 9)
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

test('413 第④步：音频占大头时历史压缩收纳轮次的音频，请求体变小后重发', async () => {
  const MB = 1024 * 1024
  const audio: ContentBlock = {
    type: 'audio',
    mimeType: 'audio/wav',
    source: { kind: 'base64', data: 'A'.repeat(Math.ceil((MB * 4) / 3)) },
    meta: { seconds: 10, bytes: MB },
  }
  const base = lookupModel('gpt-6.3-astra', 'openai_responses')
  const seen: ChatRequest[] = []
  let condensed = false
  let attempts = 0
  const adapter: LlmAdapter = {
    kind: 'openai_responses',
    transmits: { effort: false, audio: true, video: true, mediaPaths: true, mediaUploadAbove: 0 },
    spec: { ...base, vision: true },
    async *stream(req) {
      seen.push(req)
      attempts++
      if (attempts === 1) {
        throw new ProviderError({
          provider: 'openai_responses',
          status: 413,
          code: 'invalid_request',
          message: 'Request Entity Too Large',
        })
      }
      yield { type: 'request_prepared', measuredInputTokens: estimateRequest(req, base.density) }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
  const history: WireMessage[] = [
    { role: 'user', content: '听录音', _group: 'historyMessages' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c0', name: 'read_file', arguments: {} }],
      _group: 'executionRecords',
    },
    {
      role: 'tool',
      toolCallId: 'c0',
      content: [{ type: 'text', text: envelopeOf('c0') }, audio],
      _group: 'executionRecords',
    },
    { role: 'assistant', content: '已听到', _group: 'executionRecords' },
    { role: 'user', content: '继续', _group: 'historyMessages' },
  ]
  const outcome: CompactionOutcome = {
    status: 'compacted',
    summarized: false,
    manifest: {
      revision: 1,
      summaries: [],
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    },
  }
  await askOnce(adapter, ledgerPersistence().persist, history, 'rn_audio_413', {
    project: (messages) => (condensed ? messages.map((m) => condenseMessage(m)) : messages),
    run: async () => {
      condensed = true
      return outcome
    },
  })
  expect(attempts).toBe(2)
  expect(JSON.stringify(seen[0]?.messages)).toContain('"type":"audio"')
  expect(JSON.stringify(seen[1]?.messages)).not.toContain('"type":"audio"')
  expect(JSON.stringify(seen[1]?.messages)).toContain('audio_omitted')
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

test('其他协议没有可验证的 input 下标，不能替换最新一批图片', async () => {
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
  expect(summaries).toBe(1)
  expect(attempts).toBe(1)
  expect(imagesIn(adapter.seen[0])).toEqual(['FIRSTA', 'FIRSTB', 'SECONDA', 'SECONDB'])
})

test('Responses 按实际 input 条目定位本批大文本，保留同批图片和其他读取结果', async () => {
  const text = (id: string, content: string): WireMessage => ({
    role: 'tool',
    toolCallId: id,
    _record: `r:${id}`,
    content: JSON.stringify({
      tool: 'read_file',
      status: 'success',
      executed: true,
      result: { content },
    }),
  })
  const calls = (ids: string[]): WireMessage => ({
    role: 'assistant',
    content: '读取文件',
    toolCalls: ids.map((id) => ({ id, name: 'read_file', arguments: { path: id } })),
  })
  const history = [
    USER,
    calls(['old']),
    text('old', '历史'.repeat(500)),
    calls(['a', 'b', 'short', 'pic']),
    text('a', '第一份'.repeat(800)),
    text('b', '第二份'.repeat(500)),
    text('short', '短文本'),
    shot('pic', 'pr_new', (await photoSet())[0]!, 'image/jpeg'),
  ]
  for (const target of ['b', 'short', 'old', 'pic', 'missing']) {
    const bodies: { call_id?: string; type: string; output?: unknown }[][] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const { input } = (await request.json()) as { input: (typeof bodies)[number] }
        bodies.push(input)
        if (bodies.length === 1) {
          const index =
            target === 'missing'
              ? 99
              : input.findIndex((i) => i.type === 'function_call_output' && i.call_id === target)
          return Response.json(
            { error: { message: 'request too large', param: `input[${index}]` } },
            { status: 413 },
          )
        }
        const events = [
          { type: 'response.output_text.delta', delta: '完成' },
          { type: 'response.completed', response: { status: 'completed', output: [] } },
        ]
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    try {
      const adapter = buildAdapter({
        kind: 'openai_responses',
        model: 'gpt-6.3-astra',
        apiKey: '',
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
      })
      const events = await askOnce(adapter, persistence(), history, `rn_param_${target}`)
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
      expect(bodies).toHaveLength(2)
      const outputs = bodies.map((items) =>
        Object.fromEntries(
          items.filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output]),
        ),
      )
      for (const id of ['old', 'a', 'short']) expect(outputs[1]![id]).toBe(outputs[0]![id])
      if (target === 'b') {
        expect(outputs[1]!.b).toContain('读取结果未送达')
        expect(outputs[1]!.pic).toEqual(outputs[0]!.pic)
      } else {
        expect(outputs[1]!.b).toBe(outputs[0]!.b)
        expect(JSON.stringify(outputs[1]!.pic)).toContain('input_image')
        expect(JSON.stringify(outputs[1]!.pic).length).toBeLessThan(
          JSON.stringify(outputs[0]!.pic).length,
        )
      }
    } finally {
      await server.stop(true)
    }
  }
}, 20_000)

test('音视频不占缩略图预算，连续 413 且压缩跳过时保留三类媒体并失败', async () => {
  const photo = (await photoSet())[0]!
  const audio = Buffer.alloc(3 * 1024 * 1024, 1).toString('base64')
  const video = Buffer.alloc(1024 * 1024, 2).toString('base64')
  const mixed: WireMessage = {
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/jpeg', source: { kind: 'base64', data: photo } },
      {
        type: 'audio',
        mimeType: 'audio/wav',
        source: { kind: 'base64', data: audio },
        meta: { seconds: 30, bytes: 3 * 1024 * 1024 },
      },
      { type: 'video', mimeType: 'video/mp4', source: { kind: 'base64', data: video }, meta: null },
    ],
  }
  const spec = lookupModel('glm-5.3-flashx', 'openai_chat_completions')
  const seen: ChatRequest[] = []
  const adapter: LlmAdapter = {
    kind: 'openai_chat_completions',
    transmits: { effort: false, audio: true, video: true },
    spec: {
      ...spec,
      vision: true,
      video: true,
      audio: true,
      density: {
        ...spec.density,
        audio: lookupModel('gpt-6.3-astra', 'openai_responses').density.audio!,
      },
    },
    async *stream(req) {
      seen.push(req)
      yield { type: 'request_prepared', measuredInputTokens: estimateRequest(req, spec.density) }
      throw rejecting(undefined)
    },
  }
  const events = await askOnce(
    adapter,
    persistence(),
    [mixed, { role: 'assistant', content: '已收到' }, USER],
    'rn_mixed',
  )
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'failed' })
  expect(seen).toHaveLength(3)
  expect(await dimensionsOf(imagesIn(seen[2])[0]!)).toEqual([768, THUMB_HEIGHT])
  for (const req of seen) {
    const content = req.messages[0]!.content
    if (!Array.isArray(content)) throw new Error('缺少媒体')
    expect(content.filter((b) => b.type === 'image')).toHaveLength(1)
    for (const [type, data] of [
      ['audio', audio],
      ['video', video],
    ] as const) {
      const block = content.find((b) => b.type === type)
      expect(
        block &&
          block.type !== 'text' &&
          block.source.kind === 'base64' &&
          block.source.data === data,
      ).toBe(true)
    }
  }
})

test('不带 param 的 413 在请求没有图片时直接进入历史压缩', async () => {
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  let summaries = 0
  let records = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  const persist: LoopPersistence = {
    ...persistence(),
    recordCompaction: (_runId, _seq, payload) => {
      if (payload.phase !== 'started') records++
    },
  }
  await askOnce(
    adapter,
    persist,
    [
      USER,
      { role: 'assistant', content: '已完成', _group: 'executionRecords' },
      { role: 'user', content: '继续', _group: 'historyMessages' },
    ],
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
  expect(records).toBe(1)
  expect(attempts).toBe(1)
})

test('首次 413 将全部图片按原尺寸重新压缩，最新一批同样压缩，不触发历史压缩', async () => {
  const photos = await photoSet()
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  let summaries = 0
  const { persist, rows, records } = ledgerPersistence()
  await askOnce(adapter, persist, photoHistory(photos), 'rn_recompress', {
    project: (messages) => messages,
    run: async () => {
      summaries++
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    },
  })
  expect(summaries).toBe(0)
  expect(records()).toBe(0)
  expect(rows).toHaveLength(2)
  expect(rows[1]!.requestBytes).toBeLessThan(rows[0]!.requestBytes)
  expect(rows[1]!.payloadHash).not.toBe(rows[0]!.payloadHash)
  const sentBase64 = imageBlocks(adapter.seen[1]).reduce((n, b) => n + b.data.length, 0)
  expect(rows[1]!.requestBytes).toBeGreaterThanOrEqual(sentBase64)
  expect(await dimensionsOf(imagesIn(adapter.seen[0])[0]!)).toEqual([PHOTO_WIDTH, PHOTO_HEIGHT])
  const recompressed = await Promise.all(
    imageBlocks(adapter.seen[1]).map(async (b) => ({ ...b, size: await dimensionsOf(b.data) })),
  )
  expect(recompressed).toHaveLength(4)
  for (let i = 0; i < 4; i++) {
    expect(recompressed[i]!.mime).toBe('image/jpeg')
    expect(recompressed[i]!.size).toEqual([PHOTO_WIDTH, PHOTO_HEIGHT])
    expect(Buffer.from(recompressed[i]!.data, 'base64').length).toBeLessThan(
      Buffer.from(photos[i]!, 'base64').length,
    )
  }
  // 最新一批同样重新压缩：两条新工具结果没有 images_reduced，尺寸仍为原尺寸。
  for (const callId of ['new_0', 'new_1']) {
    const sent = toolImage(adapter.seen[1], callId)
    expect(sent?.envelope.images_reduced).toBeUndefined()
    expect(await dimensionsOf(sent!.data)).toEqual([PHOTO_WIDTH, PHOTO_HEIGHT])
  }
})

test('重新压缩后再次 413：已答复图片换为缩略图并带 images_reduced，最新一批仍按原尺寸压缩', async () => {
  const photos = await photoSet()
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts <= 2) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  let summaries = 0
  const { persist, rows, records } = ledgerPersistence()
  await askOnce(adapter, persist, photoHistory(photos), 'rn_thumbnail', {
    project: (messages) => messages,
    run: async () => {
      summaries++
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    },
  })
  expect(summaries).toBe(0)
  expect(records()).toBe(0)
  expect(rows).toHaveLength(3)
  for (const [i, resend] of [rows[1]!, rows[2]!].entries()) {
    expect(resend.requestBytes).toBeLessThan(rows[0]!.requestBytes)
    expect(resend.payloadHash).not.toBe(rows[0]!.payloadHash)
    const sentBase64 = imageBlocks(adapter.seen[i + 1]).reduce((n, b) => n + b.data.length, 0)
    expect(resend.requestBytes).toBeGreaterThanOrEqual(sentBase64)
  }
  expect(rows[2]!.requestBytes).toBeLessThan(rows[1]!.requestBytes)
  expect(rows[2]!.payloadHash).not.toBe(rows[1]!.payloadHash)
  for (const callId of ['old_0', 'old_1']) {
    const sent = toolImage(adapter.seen[2], callId)
    expect(sent?.envelope.images_reduced).toBeDefined()
    expect(sent?.mime).toBe('image/jpeg')
    expect(await dimensionsOf(sent!.data)).toEqual([768, THUMB_HEIGHT])
  }
  for (const [callId, original] of [
    ['new_0', photos[2]!],
    ['new_1', photos[3]!],
  ] as const) {
    const sent = toolImage(adapter.seen[2], callId)
    expect(sent?.envelope.images_reduced).toBeUndefined()
    expect(sent?.mime).toBe('image/jpeg')
    expect(await dimensionsOf(sent!.data)).toEqual([PHOTO_WIDTH, PHOTO_HEIGHT])
    expect(Buffer.from(sent!.data, 'base64').length).toBeLessThan(
      Buffer.from(original, 'base64').length,
    )
  }
})

test('缩略图后再次 413 进入历史压缩；两级媒体恢复沿用已有锚点，占用读数与压缩记录同源', async () => {
  const photos = await photoSet()
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts <= 3) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  let summaries = 0
  const { persist, rows, records, compactionOccupancies } = ledgerPersistence()
  // 已有锚点来自上一轮 provider 真值；两级媒体恢复只替换媒体字节，请求账与压缩记录继续使用该锚点。
  const anchor: RunInput['anchor'] = {
    tokens: 12_000,
    prompt: 12_000,
    measured: 12_000,
    throughMessageId: null,
    model: adapter.spec.id,
    headTokens: 0,
    envelopeFingerprint: null,
  }
  const events = await askOnce(
    adapter,
    persist,
    photoHistory(photos),
    'rn_after_thumbnail',
    {
      project: (messages) => messages,
      run: async () => {
        summaries++
        return { status: 'skipped', reasonCode: 'nothing_to_fold' }
      },
    },
    null,
    new ToolRegistry(),
    anchor,
  )
  expect(summaries).toBe(1)
  expect(records()).toBe(1)
  expect(attempts).toBe(3)
  expect(adapter.seen.map((r) => imagesIn(r).length)).toEqual([4, 4, 4])
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'failed' })
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'run.error', message: 'request too large' }),
  )
  expect(rows).toHaveLength(3)
  expect(rows[1]!.occupancyTokens).toBe(rows[0]!.occupancyTokens)
  expect(rows[2]!.occupancyTokens).toBe(rows[0]!.occupancyTokens)
  expect(compactionOccupancies).toEqual([rows[0]!.occupancyTokens!])
})

test('沿用原尺寸重压后遇到 413 直接发送缩略图，下轮继续沿用缩略图预算', async () => {
  const history = photoHistory(await photoSet())
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  adapter.stream = async function* (req) {
    if (!adapter.seen.length) {
      adapter.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  const saved: RunInput['mediaRecovery'][] = []
  const persist = persistence()
  persist.openRequest = (input) => {
    saved.push(input.configuration?.mediaRecovery)
    return `pr_${saved.length}`
  }
  const ask = (id: string, level: RunInput['mediaRecovery']) =>
    askOnce(adapter, persist, history, id, undefined, null, new ToolRegistry(), undefined, level)
  await ask('rn_recompress', { level: 'recompress' })
  expect(saved).toEqual([
    { level: 'recompress' },
    { level: 'thumbnail', budget: expect.any(Number) },
  ])
  expect(imagesIn(adapter.seen[0])).toHaveLength(4)
  expect(imagesIn(adapter.seen[1])).not.toEqual(imagesIn(adapter.seen[0]))
  await ask('rn_thumbnail', saved[1])
  expect(saved).toHaveLength(3)
  expect(saved[2]).toEqual(saved[1])
  expect(imagesIn(adapter.seen[2])).toHaveLength(4)
  expect(imagesIn(adapter.seen[2])).toEqual(imagesIn(adapter.seen[1]))
})

test('没有传入恢复记录的新运行从原图开始，不受其他运行的 413 影响', async () => {
  const photos = await photoSet()
  const history = photoHistory(photos)
  const recovered = capturingAdapter()
  const next = recovered.stream.bind(recovered)
  let attempts = 0
  recovered.stream = async function* (req) {
    attempts++
    if (attempts === 1) {
      recovered.seen.push(req)
      throw rejecting(undefined)
    }
    yield* next(req)
  }
  await askOnce(recovered, persistence(), history, 'rn_recovered')
  expect(imagesIn(recovered.seen[1])).not.toEqual(photos)

  const fresh = capturingAdapter()
  await askOnce(fresh, persistence(), history, 'rn_fresh')
  expect(imageBlocks(fresh.seen[0]).map((b) => b.data)).toEqual(photos)
})

test('无法定位的 input 下标按顺序重压与缩小图片，保留全部图片', async () => {
  const photos = await photoSet()
  const adapter = capturingAdapter()
  const next = adapter.stream.bind(adapter)
  let attempts = 0
  let summaries = 0
  adapter.stream = async function* (req) {
    attempts++
    if (attempts <= 2) {
      adapter.seen.push(req)
      throw rejecting('input[99]')
    }
    yield* next(req)
  }
  await askOnce(adapter, persistence(), photoHistory(photos), 'rn_param_nothing', {
    project: (messages) => messages,
    run: async () => {
      summaries++
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    },
  })
  expect(summaries).toBe(0)
  expect(attempts).toBe(3)
  expect(adapter.seen.map((r) => imagesIn(r).length)).toEqual([4, 4, 4])
  expect(toolImage(adapter.seen[2], 'old_0')?.envelope.images_reduced).toBeDefined()
})
