/** 覆盖 Session 附件、Responses 原生视频续接、read_file 和重新打开会话后的 HTTP 请求历史。 */
import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide } from '@qywork/agent'
import type { AgentEvent, Attachment, ConversationId } from '@qywork/core'
import { ContentStore, Store } from '@qywork/store'
import { OfficePort } from '@qywork/tools'
import { Session } from '../session.ts'

type Item = Record<string, unknown> & { type: string; content?: Record<string, unknown>[] }
const inputs: Item[][] = []
const model = 'gpt-6.3-astra'
const marker = 'NOTE_CONTENT_7246'
const followUp = '依据上一轮的画面、音轨和笔记继续回答。'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
// 8 kHz、8 位单声道静音，独立于视频音轨。
const wav = Buffer.concat([
  Buffer.from(
    '52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000',
    'hex',
  ),
  Buffer.alloc(8000, 128),
])
const metadata = { duration_seconds: 4, width: 640, height: 360, source_fps: 24, has_audio: true }
const segment = {
  frames: [
    { timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,/9j/AA==' },
    { timestamp_seconds: 1.5, image_url: 'data:image/jpeg;base64,/9j/AQ==' },
  ],
  audio: { start_seconds: 1, audio_url: 'data:audio/wav;base64,QUJD' },
}
const ordinary = {
  type: 'function_call',
  name: 'read_file',
  call_id: 'call_note',
  arguments: JSON.stringify({ path: 'note.txt' }),
}

/** 发送前需要可解析的时长和尺寸；画面和音轨由测试解码器提供。 */
function mp4() {
  const box = (type: string, ...parts: Buffer[]) => {
    const bytes = Buffer.concat([Buffer.alloc(8), ...parts])
    bytes.writeUInt32BE(bytes.length, 0)
    bytes.write(type, 4)
    return bytes
  }
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(metadata.duration_seconds * 1000, 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeInt32BE(0x10000, 40)
  tkhd.writeUInt32BE(metadata.width * 65536, 76)
  tkhd.writeUInt32BE(metadata.height * 65536, 80)
  const hdlr = Buffer.alloc(24)
  hdlr.write('soun', 8)
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000')),
    box('mdat', Buffer.alloc(4096)),
    box(
      'moov',
      box('mvhd', mvhd),
      box('trak', box('tkhd', tkhd)),
      box('trak', box('mdia', box('hdlr', hdlr))),
    ),
  ])
}

function videoCalls(video_id: string) {
  const meta = {
    type: 'video_metadata_call',
    id: 'vmc_1',
    call_id: 'call_meta',
    execution: 'client',
    video_id,
  }
  const read = {
    type: 'video_read_call',
    id: 'vrc_2',
    call_id: 'call_segment',
    status: 'completed',
    video_id,
    start_seconds: 1,
    end_seconds: 2,
    modalities: ['frames', 'audio'],
    frames: { fps: 2, size: { width: 320, height: 180 } },
    compression: 0.05,
  }
  return { meta, read }
}

function reply(item?: Item) {
  const output = item ? [item] : []
  const usage = { input_tokens: 5000, output_tokens: 12 }
  const events = [
    item
      ? { type: 'response.output_item.done', output_index: 0, item }
      : { type: 'response.output_text.delta', output_index: 0, delta: '分析完成' },
    { type: 'response.completed', response: { status: 'completed', output, usage } },
  ]
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function media(input: Item[]) {
  return input.flatMap((item) =>
    (item.content ?? []).filter((part) =>
      ['input_video_reference', 'input_audio', 'input_image'].includes(String(part.type)),
    ),
  )
}

let videoId: string
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'qywork-video-replay-'))
  const worker = join(root, 'decoder.ts')
  // 仅模拟解码器。视频引用的授权、读取、协议装配和会话持久化均经过实际实现。
  await writeFile(
    worker,
    `const { action, call, call_dir } = await Bun.file(process.argv[2]).json()
     const outputs = ${JSON.stringify({ video_metadata_call: metadata, video_read_call: segment })}
     await Bun.write(call_dir + '/response.json', JSON.stringify({ ok: true, action, output: outputs[call.type] }))`,
  )
  const app = { available: false, reason: '' }
  const office: OfficePort = {
    python: process.execPath,
    worker,
    apps: { docx: app, xlsx: app, pptx: app },
    enabled: () => true,
    videoDecoder: true,
  }
  const clip = mp4()
  await writeFile(join(root, 'clip.mp4'), clip)
  await writeFile(join(root, 'talk.wav'), wav)
  await writeFile(join(root, 'chart.png'), png)
  await writeFile(join(root, 'note.txt'), marker)
  const attachments: Attachment[] = [
    { type: 'video', name: 'clip.mp4', path: 'clip.mp4', mime: 'video/mp4', size: clip.length },
    { type: 'file', name: 'talk.wav', path: 'talk.wav', mime: 'audio/wav', size: wav.length },
    { type: 'image', name: 'chart.png', path: 'chart.png', mime: 'image/png', size: png.length },
  ]
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { input } = (await request.json()) as { input: Item[] }
      const n = inputs.push(input)
      if (n === 1) {
        const id = media(input).find((part) => part.type === 'input_video_reference')?.video_id
        if (typeof id !== 'string' || !id) return new Response('缺少视频引用', { status: 400 })
        videoId = id
        return reply(videoCalls(id).meta)
      }
      if (n === 2) return reply(videoCalls(videoId).read)
      if (n === 3) return reply({ ...ordinary, id: 'fc_note', status: 'completed' })
      return reply()
    },
  })
  const ask = async (id?: ConversationId) => {
    const store = new Store({ path: join(root, 'session.sqlite3') })
    const content = new ContentStore(join(root, 'content.sqlite3'))
    const session = new Session({
      store,
      content,
      workspaceRoot: root,
      signal: new AbortController().signal,
      allowedTools: ['read_file'],
      ports: new Ports([provide(OfficePort, office)]),
      config: {
        active: { provider: 'relay', model },
        providers: {
          relay: {
            kind: 'openai_responses',
            apiKey: 'test',
            baseUrl: `http://127.0.0.1:${provider.port}/v1`,
            models: { [model]: {} },
          },
        },
      },
    })
    try {
      const events: AgentEvent[] = []
      for await (const event of session.ask(
        id ? followUp : '分析附件，读取 note.txt。',
        id,
        id ? undefined : { attachments },
      )) {
        events.push(event)
      }
      expect(events.filter((e) => e.type === 'run.error' || e.type === 'run.retrying')).toEqual([])
      expect(events.find((e) => e.type === 'run.finished')?.status).toBe('done')
      const started = events.find((e) => e.type === 'run.started')
      if (!started) throw new Error('缺少会话标识')
      return started.conversationId
    } finally {
      await session.dispose()
      content.close()
      store.close()
    }
  }
  try {
    const id = await ask()
    expect(inputs).toHaveLength(4)
    expect(await ask(id)).toBe(id)
    expect(inputs).toHaveLength(5)
  } finally {
    await provider.stop(true)
  }
}, 20000)

function nativePairs() {
  const { meta, read } = videoCalls(videoId)
  return [
    meta,
    {
      type: 'video_metadata_call_output',
      execution: 'client',
      call_id: meta.call_id,
      output: metadata,
    },
    { ...read, execution: 'client' },
    {
      type: 'video_read_call_output',
      execution: 'client',
      call_id: read.call_id,
      status: 'completed',
      output: segment,
    },
  ]
}

test('协议内续接按顺序发送元数据、画面和音轨的原生调用及输出', () => {
  const pairs = nativePairs()
  expect(inputs[1]).toEqual([...inputs[0]!, ...pairs.slice(0, 2)])
  expect(inputs[2]).toEqual([...inputs[0]!, ...pairs])
})

test('每次请求各保留一份独立音频、图片和视频引用，普通工具仅有 read_file 及对应结果', () => {
  for (const input of inputs) {
    expect(media(input)).toEqual([
      { type: 'input_video_reference', execution: 'client', video_id: videoId },
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${wav.toString('base64')}` },
      { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` },
    ])
  }
  for (const input of inputs.slice(3)) {
    const tools = input.filter((item) => item.type.startsWith('function_call'))
    expect(tools).toEqual([
      ordinary,
      {
        type: 'function_call_output',
        call_id: ordinary.call_id,
        output: expect.stringContaining(marker),
      },
    ])
  }
})

function expectReplay(input: Item[]) {
  const history = input.filter(
    (item) =>
      item.content?.some((part) => part.type === 'input_video_reference') ||
      item.type.startsWith('video_') ||
      item.type.startsWith('function_call'),
  )
  const pairs = nativePairs()
  expect(history.map((item) => item.type)).toEqual([
    'message',
    ...pairs.map((item) => item.type),
    'function_call',
    'function_call_output',
  ])
  expect(history.slice(1, -2)).toEqual(pairs)
}

test('普通工具执行后的请求在 read_file 之前原样保留两组视频调用及输出', () => {
  expectReplay(inputs[3]!)
})

test('重新打开会话且不再附加文件时，原生视频调用及输出仍按原顺序回放', () => {
  const input = inputs[4]!
  expect(JSON.stringify(input.at(-1)?.content)).toContain(followUp)
  expectReplay(input)
})
