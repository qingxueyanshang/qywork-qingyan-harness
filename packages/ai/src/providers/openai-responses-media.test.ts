/** 覆盖 openai-responses.ts 和 openai-responses-media.ts 的 HTTP SSE、媒体装配、无状态续接及逐次用量。 */
import { afterAll, beforeEach, expect, jest, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { lookupModel } from '../catalog.ts'
import { ProviderError } from '../errors.ts'
import { CLOUD_REQUEST_ID_HEADER } from '../transport.ts'
import type { ChatRequest, ContentBlock, ProviderEvent, ProviderProfile } from '../types.ts'
import { OpenAIResponsesAdapter } from './openai-responses.ts'
import { ResponsesMedia } from './openai-responses-media.ts'
import { fingerprintWireBody } from './prefix-fingerprint.ts'

type Item = Record<string, unknown>
type Body = { input: Item[]; tools?: Item[] }
type Reader = NonNullable<ProviderProfile['videoReader']>
let withRequestId = false
const raw: string[] = []
const bodies: Body[] = []
const requests: ((ids: string[]) => Item[])[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const text = await req.text()
    raw.push(text)
    const body: Body = JSON.parse(text)
    bodies.push(body)
    const ids = body.input.flatMap((item) =>
      Array.isArray(item.content)
        ? item.content
            .filter((part) => part.type === 'input_video_reference')
            .map((part) => part.video_id)
        : [],
    )
    const events = requests.shift()?.(ids)
    if (!events) return new Response('未预期的续接', { status: 400 })
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      {
        headers: {
          'content-type': 'text/event-stream',
          ...(withRequestId ? { [CLOUD_REQUEST_ID_HEADER]: 'example' } : {}),
        },
      },
    )
  },
})
afterAll(() => server.stop(true))
beforeEach(() => {
  withRequestId = false
  raw.length = bodies.length = requests.length = 0
})

const model = 'gpt-6.3-astra'
const video = (path: string): ContentBlock => ({
  type: 'video',
  mimeType: 'video/mp4',
  source: { kind: 'path', path },
  meta: null,
})
const audio: ContentBlock = {
  type: 'audio',
  mimeType: 'audio/wav',
  source: { kind: 'base64', data: 'QUJD' },
}
const image: ContentBlock = {
  type: 'image',
  mimeType: 'image/png',
  source: { kind: 'base64', data: 'MTIz' },
}
const first = 'D:/本地素材/甲.mp4'
const second = 'D:/本地素材/乙.mp4'
const metadata = { duration_seconds: 10, width: 640, height: 360, source_fps: 24, has_audio: true }
const media = {
  frames: [{ timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,QUJD' }],
  audio: { start_seconds: 1, audio_url: 'data:audio/wav;base64,MTIz' },
}
const metadataCall = (video_id: string) => ({
  type: 'video_metadata_call',
  id: 'vmc',
  call_id: 'm',
  execution: 'client',
  video_id,
})
const readCall = (video_id: string) => ({
  type: 'video_read_call',
  id: 'vrc',
  call_id: 'r',
  status: 'completed',
  video_id,
  compression: 0.05,
  start_seconds: 1,
  end_seconds: 2.5,
  modalities: ['frames', 'audio'],
  frames: { fps: 2, size: { width: 320, height: 180 } },
})
const ordinary = {
  type: 'function_call',
  name: 'read_file',
  call_id: 'c1',
  arguments: '{"path":"a.md"}',
}
const text = {
  type: 'message',
  role: 'assistant',
  id: 'a',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: '结束' }],
}
const videoTool = { type: 'video_read', execution: 'client' }
const tool = {
  name: 'read_file',
  description: '读取文件',
  parameters: { type: 'object', properties: {} },
}
const done = (output?: Item[], n = 1) => ({
  type: 'response.completed',
  response: {
    status: 'completed',
    output,
    usage: {
      input_tokens: n * 100,
      input_tokens_details: { cached_tokens: n, cache_write_tokens: n * 2 },
      output_tokens: n * 10,
      output_tokens_details: { reasoning_tokens: n * 3 },
    },
  },
})
const reply = () => [{ type: 'response.output_text.delta', delta: '结束' }, done([text])]
function adapter(videoReader?: Reader, name = model, maxRequestBytes?: number) {
  return new OpenAIResponsesAdapter(
    {
      kind: 'openai_responses',
      model: name,
      apiKey: '',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      ...(videoReader ? { videoReader } : {}),
      ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
    },
    lookupModel(name, 'openai_responses'),
  )
}
async function run(
  client: OpenAIResponsesAdapter,
  options: Partial<ChatRequest> = {},
  events: ProviderEvent[] = [],
) {
  for await (const ev of client.stream({
    model: client.spec.id,
    system: [],
    maxOutputTokens: 512,
    tools: [],
    messages: [{ role: 'user', content: [video(first)] }],
    ...options,
  }))
    events.push(ev)
  return events
}

test('仅音频和图片时发送 data URL，不声明视频工具；不支持的模型不能发送原生媒体', async () => {
  requests.push(reply)
  const client = adapter(async () => metadata)
  expect(client.transmits).toMatchObject({
    audio: true,
    video: true,
    mediaPaths: true,
    mediaUploadAbove: 0,
  })
  await run(client, { messages: [{ role: 'user', content: [audio, image] }] })
  expect(bodies[0]!.input[0]!.content).toEqual([
    { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD' },
    { type: 'input_image', image_url: 'data:image/png;base64,MTIz' },
  ])
  expect(bodies[0]).not.toHaveProperty('tools')
  expect(bodies[0]).not.toHaveProperty('parallel_tool_calls')
  expect(adapter().transmits).toMatchObject({ audio: true, video: false })
  await expect(run(adapter())).rejects.toThrow(/视频/)
  const other = adapter(async () => metadata, 'gpt-6.2-astra')
  await expect(run(other, { messages: [{ role: 'user', content: [audio] }] })).rejects.toThrow(
    /音频/,
  )
  await expect(run(other)).rejects.toThrow(/视频/)
  await expect(
    run(client, {
      messages: [
        { role: 'user', content: [{ ...audio, source: { kind: 'path', path: 'a.wav' } }] },
      ],
    }),
  ).rejects.toThrow(/base64/)
  await expect(
    run(client, {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'video',
              mimeType: 'video/mp4',
              meta: null,
              source: { kind: 'url', url: 'https://example.invalid/v' },
            },
          ],
        },
      ],
    }),
  ).rejects.toThrow(/本地路径/)
  expect(bodies).toHaveLength(1)
})

test('多视频按序回放输出和读取结果，分开报告各次 HTTP 的指纹、密文和用量', async () => {
  const reasoning = { type: 'reasoning', id: 'r1', encrypted_content: 'opaque-a', summary: [] }
  const nextReasoning = { ...reasoning, id: 'r2', encrypted_content: 'opaque-b' }
  const phase = {
    ...text,
    phase: 'commentary',
    content: [{ type: 'output_text', text: '检查片段' }],
  }
  let ids: string[] = []
  requests.push(
    (refs) => {
      ids = refs
      return [
        { type: 'response.output_item.done', output_index: 0, item: metadataCall('撤销的引用') },
        { type: 'response.reasoning_summary_text.delta', delta: '分析' },
        done([
          reasoning,
          phase,
          metadataCall(refs[1]!),
          { ...metadataCall(refs[0]!), id: 'vmc2', call_id: 'm2' },
        ]),
      ]
    },
    () => [
      { type: 'response.output_item.done', output_index: 1, item: readCall(ids[0]!) },
      { type: 'response.output_item.done', output_index: 0, item: nextReasoning },
      done(undefined, 2),
    ],
    () => [{ type: 'response.output_text.delta', delta: '结束' }, done([text], 3)],
  )
  const reads: string[] = []
  const signal = new AbortController().signal
  const events = await run(
    adapter(async (path, call, s) => {
      expect(s?.aborted).toBe(false)
      reads.push(path)
      if (call.type === 'video_metadata_call') return metadata
      expect(call).toEqual(readCall(ids[0]!))
      return media
    }),
    {
      signal,
      tools: [tool],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '比较视频' }, video(first), video(second)],
        },
      ],
    },
  )
  expect(reads).toEqual([second, first, first])
  const local = events.filter(
    (e) => e.type === 'client_tool_started' || e.type === 'client_tool_finished',
  )
  expect(local.map((e) => e.type)).toEqual(
    Array(3).fill(['client_tool_started', 'client_tool_finished']).flat(),
  )
  expect(
    local.filter((e) => e.type === 'client_tool_started').map((e) => [e.index, e.action.object]),
  ).toEqual([
    [0, '视频信息 乙.mp4'],
    [1, '视频信息 甲.mp4'],
    [0, '视频画面及音频 甲.mp4 00:01–00:02.5'],
  ])
  expect(local[1]).toMatchObject({
    outcome: { status: 'success', message: '时长 10 秒，640 × 360，24 帧/秒，有音频' },
  })
  expect(local[5]).toMatchObject({
    outcome: { status: 'success', message: '1 帧画面，已提取音频' },
  })
  expect(JSON.stringify(local)).not.toMatch(/本地素材|base64|encrypted_content|image_url|audio_url/)
  expect(new Set(ids).size).toBe(2)
  expect(ids.every((id) => Buffer.byteLength(id) <= 64)).toBe(true)
  expect(bodies).toHaveLength(3)
  for (const body of bodies) {
    expect(body).toMatchObject({
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      parallel_tool_calls: false,
    })
    expect(body).not.toHaveProperty('previous_response_id')
    expect(body.tools).toEqual([
      expect.objectContaining({ type: 'function', name: 'read_file' }),
      videoTool,
    ])
    expect(JSON.stringify(body)).not.toContain('本地素材')
  }
  expect(bodies[1]!.input).toEqual([
    ...bodies[0]!.input,
    reasoning,
    phase,
    metadataCall(ids[1]!),
    { ...metadataCall(ids[0]!), id: 'vmc2', call_id: 'm2' },
    ...['m', 'm2'].map((call_id) => ({
      type: 'video_metadata_call_output',
      execution: 'client',
      call_id,
      output: metadata,
    })),
  ])
  expect(bodies[2]!.input).toEqual([
    ...bodies[1]!.input,
    nextReasoning,
    { ...readCall(ids[0]!), execution: 'client' },
    {
      type: 'video_read_call_output',
      call_id: 'r',
      execution: 'client',
      status: 'completed',
      output: media,
    },
  ])
  expect(events.filter((e) => e.type === 'request_prepared').map((e) => e.continuation)).toEqual(
    raw.map((s, i) =>
      i === 0
        ? undefined
        : {
            payloadHash: createHash('sha256').update(s).digest('hex'),
            requestBytes: Buffer.byteLength(s),
          },
    ),
  )
  expect(events.filter((e) => e.type === 'request_prepared').map((e) => e.wirePrefix)).toEqual(
    bodies.map((b) => fingerprintWireBody('openai_responses', b)),
  )
  expect(events.filter((e) => e.type === 'usage').map((e) => e.usage)).toEqual(
    [1, 2, 3].map((n) => ({
      inputTokens: 97 * n,
      outputTokens: 10 * n,
      cachedTokens: n,
      cacheWriteTokens: 2 * n,
      reasoningTokens: 3 * n,
      source: 'provider',
    })),
  )
  expect(events.filter((e) => e.type === 'response_reasoning').map((e) => e.reasoning)).toEqual([
    { items: [reasoning], tokens: 3 },
    { items: [nextReasoning], tokens: 6 },
  ])
  expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta)).toEqual(['结束'])
  expect(events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta)).toEqual(['分析'])
  expect(
    events
      .filter((e) => ['request_prepared', 'response_started', 'usage', 'done'].includes(e.type))
      .map((e) => e.type),
  ).toEqual([...Array(3).fill(['request_prepared', 'response_started', 'usage']).flat(), 'done'])
  expect(events.at(-1)).toMatchObject({ stopReason: 'end_turn' })
})

test('read_file 的音视频排在整批工具回执之后，图片留在结果内，后续普通调用照常交付', async () => {
  requests.push(
    ([id]) => [done([metadataCall(id!)])],
    () => [done([ordinary], 2)],
  )
  const events = await run(
    adapter(async (path) => {
      expect(path).toBe(second)
      return metadata
    }),
    {
      tools: [tool],
      messages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: ['a', 'b'].map((id) => ({ id, name: 'read_file', arguments: {} })),
        },
        { role: 'tool', toolCallId: 'a', content: [audio, video(second)], tools: [tool] },
        { role: 'tool', toolCallId: 'b', content: [image] },
        { role: 'user', content: '说明' },
      ],
    },
  )
  const input = bodies[0]!.input
  expect(input.map((i) => i.type)).toEqual([
    'function_call',
    'function_call',
    'function_call_output',
    'function_call_output',
    'message',
    'additional_tools',
    'message',
  ])
  expect(input[2]!.output).toEqual([
    expect.objectContaining({ type: 'input_text' }),
    expect.objectContaining({ type: 'input_text' }),
  ])
  expect(input[3]!.output).toEqual([
    { type: 'input_image', image_url: 'data:image/png;base64,MTIz' },
  ])
  expect(input[4]!.role).toBe('user')
  expect(input[4]!.content).toContainEqual({
    type: 'input_audio',
    audio_url: 'data:audio/wav;base64,QUJD',
  })
  expect(input[4]!.content).toContainEqual({
    type: 'input_video_reference',
    execution: 'client',
    video_id: expect.any(String),
  })
  expect(events.find((e) => e.type === 'tool_calls')?.calls).toEqual([
    { id: 'c1', name: 'read_file', arguments: { path: 'a.md' } },
  ])
  expect(events.at(-1)).toMatchObject({ stopReason: 'tool_use' })
})

test('不同 stream 不共享路径映射，整批拒绝旧引用、路径、网址、托管文件和混合工具调用', async () => {
  let old = ''
  let reads = 0
  const client = adapter(async () => {
    reads++
    return metadata
  })
  requests.push(([id]) => {
    old = id!
    return [done([text])]
  })
  const events = await run(client)
  expect(events.find((e) => e.type === 'text_delta')?.delta).toBe('结束')
  for (const bad of [
    { video_id: old },
    { video_id: first },
    { video_id: 'https://example.invalid/v' },
    { video_id: null, path: first },
    { execution: 'server' },
    { file_id: 'file_1' },
    { status: 'in_progress' },
    { call_id: '' },
    ordinary,
  ]) {
    requests.push(([id]) => [done([metadataCall(id!), { ...readCall(id!), ...bad }])])
    const output: ProviderEvent[] = []
    await expect(
      run(client, { messages: [{ role: 'user', content: [video(second)] }] }, output),
    ).rejects.toBeInstanceOf(ProviderError)
    expect(output.filter((e) => e.type === 'usage')).toHaveLength(1)
    expect(output.some((e) => e.type === 'done')).toBe(false)
  }
  expect(reads).toBe(0)
})

test('读取诊断按原 call_id 返回；重复调用、未知引用和空回答不继续发送', async () => {
  requests.push(
    ([id]) => [done([readCall(id!)])],
    ([id]) => [done([readCall(id!)])],
    () => [done([])],
    () => [done([metadataCall('no_video')])],
  )
  let reads = 0
  const client = adapter(async () => {
    reads++
    return '没有可用的画面'
  })
  await expect(run(client)).rejects.toThrow(/重复/)
  expect(bodies[1]!.input.at(-1)).toMatchObject({
    type: 'video_read_call_output',
    call_id: 'r',
    output: '没有可用的画面',
  })
  await expect(run(client)).rejects.toThrow(/未返回回答/)
  await expect(run(client, { messages: [{ role: 'user', content: '无视频' }] })).rejects.toThrow(
    /未声明/,
  )
  expect(reads).toBe(1)
  expect(bodies).toHaveLength(4)
})

test('视频读取时权限已撤销，不调用解码器或续发请求', async () => {
  requests.push(([id]) => [done([metadataCall(id!)])])
  let reads = 0
  const client = adapter(async () => {
    reads++
    return metadata
  })
  const block: ContentBlock = {
    type: 'video',
    mimeType: 'video/mp4',
    meta: null,
    source: { kind: 'path', path: first, check: async () => false },
  }
  const events: ProviderEvent[] = []
  await expect(
    run(client, { messages: [{ role: 'user', content: [block] }] }, events),
  ).rejects.toThrow(/无权读取/)
  expect(reads).toBe(0)
  expect(events.at(-1)).toMatchObject({
    type: 'client_tool_finished',
    outcome: { status: 'failure', executed: false, message: expect.stringContaining('无权读取') },
  })
  expect(bodies).toHaveLength(1)
  expect(raw[0]).not.toContain(first)
})

test('同一批的 65 次快速读取只发出一次模型续接', async () => {
  requests.push(
    ([id]) => [
      done(
        Array.from({ length: 65 }, (_, i) => ({
          ...readCall(id!),
          id: `read_${i}`,
          call_id: `c${i}`,
        })),
      ),
    ],
    reply,
  )
  let reads = 0
  const events = await run(
    adapter(async () => {
      reads++
      return media
    }),
  )
  expect(reads).toBe(65)
  expect(bodies).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ type: 'done' })
})

test('连续读取不同区间可超过 64 批，累计实际读取超过 10 分钟也不停止', async () => {
  jest.useFakeTimers()
  try {
    const session = new ResponsesMedia(false, async () => {
      jest.advanceTimersByTime(150_000)
      return media
    })
    const id = session.content([video(first)], 'user')[0]!.video_id as string
    const input: Item[] = []
    const signal = new AbortController().signal
    for (let i = 0; i < 70; i++) {
      const call = { ...readCall(id), call_id: `c${i}`, start_seconds: i, end_seconds: i + 1 }
      await Array.fromAsync(session.appendResults(input, [call], [call], signal))
    }
    expect(input).toHaveLength(140)
    expect(input.at(-1)?.output).toEqual(media)
  } finally {
    jest.useRealTimers()
  }
})

test('重复批次按区间、参数和结果判定，忽略新调用编号，停止前已结算各次用量', async () => {
  for (let i = 0; i < 3; i++)
    requests.push(([id]) => [done([{ ...readCall(id!), id: `v${i}`, call_id: `c${i}` }])])
  const events: ProviderEvent[] = []
  await expect(
    run(
      adapter(async () => media),
      {},
      events,
    ),
  ).rejects.toThrow(/未取得新内容/)
  expect(bodies).toHaveLength(3)
  expect(events.filter((e) => e.type === 'usage')).toHaveLength(3)
})

test('同一区间的结果变化和调整采样参数都算进展，交替重复的短周期会停止', async () => {
  let change = 0
  const session = new ResponsesMedia(false, async () => ({
    frames: [{ timestamp_seconds: 1, image_url: `data:image/jpeg;base64,${change}` }],
  }))
  const id = session.content([video(first)], 'user')[0]!.video_id as string
  let n = 0
  const next = (fps: number) =>
    Array.fromAsync(
      session.appendResults([], [], [{ ...readCall(id), call_id: `r${n++}`, frames: { fps } }]),
    )
  for (change = 0; change < 4; change++) await next(1)
  for (const fps of [2, 3, 2, 3, 2]) await next(fps)
  await expect(next(3)).rejects.toThrow(/未取得新内容/)
})

test('自接接口出现同名请求头也不套用网关上限，内置接口缺少响应头仍按请求余量读取', async () => {
  const rooms: number[] = []
  const reader: Reader = async (_path, _call, _signal, room) => {
    rooms.push(room)
    return media
  }
  withRequestId = true
  requests.push(([id]) => [done([readCall(id!)])], reply)
  await run(adapter(reader))
  expect(rooms[0]).toBe(512 * 1024 * 1024 - 1)
  withRequestId = false
  requests.push(([id]) => [done([readCall(id!)])], reply)
  await run(adapter(reader, model, 4096))
  const call = { ...bodies[3]!.input[1]!, execution: 'client' }
  expect(rooms[1]).toBe(
    4096 - Buffer.byteLength(raw[2]!) - Buffer.byteLength(JSON.stringify(call)) - 1,
  )
  expect(raw[0]).toBe(raw[2])
  expect(raw[1]).toBe(raw[3])
})

test('续接按实际 UTF-8 字节扣除前缀和前一条结果，恰好容纳时保留全部内容', async () => {
  const rooms: number[] = []
  const session = new ResponsesMedia(false, async (_path, _call, _signal, room) => {
    rooms.push(room)
    return media
  })
  const id = session.content([video(first)], 'user')[0]!.video_id as string
  const calls = ['甲', '乙'].map((call_id) => ({ ...readCall(id), call_id }))
  const outputs = calls.map(({ call_id }) => ({
    type: 'video_read_call_output',
    execution: 'client',
    call_id,
    status: 'completed',
    output: media,
  }))
  const bytes = (v: Item) => Buffer.byteLength(JSON.stringify(v)) + 1
  const total = [...calls.map((c) => ({ ...c, execution: 'client' })), ...outputs].reduce(
    (s, x) => s + bytes(x),
    0,
  )
  const input: Item[] = []
  await Array.fromAsync(session.appendResults(input, calls, calls, undefined, total))
  expect(rooms).toEqual([bytes(outputs[0]!) + bytes(outputs[1]!), bytes(outputs[1]!)])
  expect(input.slice(-2)).toEqual(outputs)
})

test('网关剩余空间不足时回传诊断，不发送半份音画，下一批仍可调整', async () => {
  const session = new ResponsesMedia(false, async () => media)
  const id = session.content([video(first)], 'user')[0]!.video_id as string
  const input: Item[] = []
  const read = readCall(id)
  const size = Buffer.byteLength(JSON.stringify({ ...read, execution: 'client' })) + 1
  const events = await Array.fromAsync(
    session.appendResults(input, [read], [read], undefined, size + 220),
  )
  expect(events.at(-1)).toMatchObject({
    type: 'client_tool_finished',
    outcome: { status: 'failure', message: expect.stringContaining('剩余空间不足') },
  })
  expect(input.at(-1)?.output).toContain('剩余空间不足')
  const retry = { ...read, call_id: 'new', end_seconds: 2 }
  await Array.fromAsync(session.appendResults(input, [retry], [retry], undefined, 800))
  expect(input.at(-1)?.output).toEqual(media)
})

test('内联媒体体积超限不发出后续 HTTP', async () => {
  requests.push(
    ([id]) => [done([readCall(id!)])],
    ([id]) => [done([{ ...readCall(id!), id: 'vrc2', call_id: 'r2' }])],
  )
  // 第二批单独小于 512 MiB，合并首批音频后恰好达到上限。复用同一帧避免分配整份数据。
  const prefix = 'data:image/jpeg;base64,'
  const url = `${prefix}${'A'.repeat(1024 * 1024 - prefix.length)}`
  let reads = 0
  const client = adapter(async () => {
    reads++
    if (reads === 1) {
      const audio = 'data:audio/wav;base64,'
      return { audio: { start_seconds: 1, audio_url: audio.padEnd(1024 * 1024, 'A') } }
    }
    return { frames: Array(511).fill({ timestamp_seconds: 1, image_url: url }) }
  })
  await expect(run(client)).rejects.toThrow(/512 MiB/)
  expect(reads).toBe(2)
  expect(bodies).toHaveLength(2)
})

test('续接响应被截断时保留原终止状态，不读取未完成的片段', async () => {
  requests.push(
    ([id]) => [done([metadataCall(id!)])],
    ([id]) => [
      {
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ ...readCall(id!), status: 'incomplete' }],
          usage: { input_tokens: 21, output_tokens: 15 },
        },
      },
    ],
  )
  const events = await run(adapter(async () => metadata))
  expect(events.filter((e) => e.type === 'usage').map((e) => e.usage.outputTokens)).toEqual([
    10, 15,
  ])
  expect(events.at(-1)).toMatchObject({
    type: 'done',
    stopReason: 'max_tokens',
    rawStopReason: 'incomplete:max_output_tokens',
  })
  expect(bodies).toHaveLength(2)
})

test('续接流内报错时只交付该响应实际回报的用量，异常不重复附带', async () => {
  requests.push(
    ([id]) => [done([metadataCall(id!)])],
    () => [
      {
        type: 'response.failed',
        response: {
          error: { message: '上游未完成' },
          usage: { input_tokens: 19, output_tokens: 2 },
        },
      },
    ],
  )
  const events: ProviderEvent[] = []
  await expect(
    run(
      adapter(async () => metadata),
      {},
      events,
    ),
  ).rejects.toMatchObject({ message: '上游未完成', usage: undefined })
  expect(events.filter((e) => e.type === 'usage').map((e) => e.usage.inputTokens)).toEqual([97, 19])
  expect(events.some((e) => e.type === 'done')).toBe(false)
})

test('本地解码未返回时也可取消，不续发且不重复附带已交付的用量', async () => {
  const controller = new AbortController()
  const events: ProviderEvent[] = []
  requests.push(([id]) => [done([metadataCall(id!)])])
  const client = adapter(async (_path, _call, signal) => {
    expect(signal?.aborted).toBe(false)
    controller.abort()
    expect(signal?.aborted).toBe(true)
    return new Promise<never>(() => {})
  })
  await expect(run(client, { signal: controller.signal }, events)).rejects.toMatchObject({
    message: '已取消',
    usage: undefined,
  })
  expect(events.filter((e) => e.type === 'usage')).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({
    type: 'client_tool_finished',
    outcome: { status: 'failure', message: '视频读取已取消。' },
  })
  expect(bodies).toHaveLength(1)
})

test('相同视频版本与参数复用画面和音轨，改变采样或替换文件后重新解码', async () => {
  let reads = 0
  const open = (version: string) => {
    const session = new ResponsesMedia(true, async () => {
      reads++
      return media
    })
    const id = session.content(
      [
        {
          ...video(first),
          type: 'video',
          mimeType: 'video/mp4',
          meta: null,
          source: { kind: 'path', path: first, version },
        },
      ],
      'user',
    )[0]!.video_id as string
    return { session, id }
  }
  const { session, id } = open('v1')
  const call = readCall(id)
  const original: Item[] = []
  const events = await Array.fromAsync(session.appendResults(original, [call], [call]))
  const last = events.at(-1)!
  if (last.type !== 'client_tool_finished' || !last.saveVideo) throw new Error('缺少回执')
  const bytes: ContentBlock[] = []
  const { media: refs, ...videoReplay } = last.saveVideo((value, mimeType) => {
    const data = Buffer.from(value).toString('base64')
    bytes.push({
      type: mimeType.startsWith('audio/') ? 'audio' : 'image',
      mimeType,
      source: { kind: 'base64', data },
    })
    return { resourceId: `resource-${bytes.length}`, contentHash: `digest-${bytes.length}` }
  })
  expect(refs).toHaveLength(2)
  expect(JSON.stringify(videoReplay)).not.toContain('base64')
  const message = { role: 'assistant' as const, content: bytes, videoReplay }
  const restored = open('v1').session
  const input: Item[] = []
  restored.replay(message, input)
  expect(input).toEqual(original)
  const next = { ...call, call_id: 'other' }
  await Array.fromAsync(restored.appendResults(input, [next], [next]))
  expect(reads).toBe(1)
  expect(input.at(-1)).toMatchObject({ call_id: 'other', output: media })
  const finer = { ...call, call_id: 'finer', frames: { fps: 3 } }
  await Array.fromAsync(restored.appendResults(input, [finer], [finer]))
  expect(reads).toBe(2)
  const changed = open('v2').session
  const fresh: Item[] = []
  changed.replay(message, fresh)
  expect(fresh).toEqual([])
  await Array.fromAsync(changed.appendResults(fresh, [call], [call]))
  expect(reads).toBe(3)
})
