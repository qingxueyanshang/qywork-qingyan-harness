/** 覆盖方舟音频的目录识别、素材与参数校验、同步请求、产物下载和计量。 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { defaultMediaKind, mediaKindOutput } from '@qywork/core'
import { findMediaModel, mediaCost } from './catalog.ts'
import { buildMediaAdapter } from './index.ts'
import { validateMediaCall } from './params.ts'
import type { MediaInput } from './types.ts'

const id = 'doubao-seed-audio-1-5-261128'
const spec = findMediaModel(id)!
const prompt = '旁白说：“欢迎收听。”'
const mp3 = new Uint8Array([73, 68, 51, 4, 0, 0])
const inputs: MediaInput[] = [
  { role: 'audio', path: 'a.mp3', mime: 'audio/mpeg', bytes: mp3 },
  { role: 'audio', path: 'b.wav', mime: 'audio/wav', bytes: new Uint8Array([1, 2]) },
]
let server: ReturnType<typeof Bun.serve>
let posts: unknown[]
let downloads: (string | null)[]
let body: Record<string, unknown>
const origin = () => `http://127.0.0.1:${server.port}`
const run = (refs: MediaInput[] = [], params: Record<string, unknown> = {}) =>
  buildMediaAdapter({
    model: id,
    kind: spec.kind,
    baseUrl: `${origin()}/api/v3/`,
    apiKey: 'test',
  }).run(
    { operation: 'speech', prompt, inputs: refs, params },
    { signal: AbortSignal.timeout(5000) },
  )

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/file') {
        downloads.push(req.headers.get('authorization'))
        return new Response(mp3, { headers: { 'content-type': 'application/octet-stream' } })
      }
      if (req.method !== 'POST' || path !== '/api/v3/contents/generations')
        return new Response('Not Found', { status: 404 })
      if (req.headers.get('authorization') !== 'Bearer test')
        return new Response(null, { status: 401 })
      posts.push(await req.json())
      return Response.json(body)
    },
  })
})
afterAll(() => server.stop(true))
beforeEach(() => {
  posts = []
  downloads = []
  body = { id: 'cg-example', content: { audios: [{ url: `${origin()}/file` }] } }
})

test('文生音频使用方舟同步接口，无用量时不估算费用', async () => {
  expect(defaultMediaKind('audio', 'https://ark.cn-beijing.volces.com/api/v3')).toBe(spec.kind)
  expect(mediaKindOutput(spec.kind)).toBe('audio')
  expect(spec.mention?.audio).toBe('@音频{n}')
  const result = await run()
  expect(posts).toEqual([{ model: id, content: [{ type: 'text', text: prompt }] }])
  expect(result.files).toEqual([{ bytes: mp3, mime: 'audio/mpeg' }])
  expect(downloads).toEqual([null])
  expect(result.usage?.seconds).toBeUndefined()
  expect(spec.price?.cost(result.usage ?? {})).toBeNull()
})

test('参考音频保持次序，按原始时长而非变速后时长计费', async () => {
  body.usage = { duration_ms: 30060, final_duration_ms: 15030 }
  const result = await run(inputs, {
    output_format: 'mp3',
    watermark: false,
    speech_rate: 100,
    sample_rate: 48000,
  })
  expect(posts).toEqual([
    {
      model: id,
      content: [
        { type: 'text', text: prompt },
        {
          type: 'audio_url',
          audio_url: { url: `data:audio/mp3;base64,${Buffer.from(mp3).toString('base64')}` },
          role: 'reference_audio',
        },
        {
          type: 'audio_url',
          audio_url: { url: 'data:audio/wav;base64,AQI=' },
          role: 'reference_audio',
        },
      ],
      output_format: 'mp3',
      watermark: false,
      audio_config: { speech_rate: 100, sample_rate: 48000 },
    },
  ])
  expect(result.usage?.seconds).toBe(30.06)
  expect(mediaCost(spec, result.usage!)).toEqual({ cost: 0.501, currency: 'CNY' })
})

test('仅接受文本与最多六段参考音频，并校验格式、大小、提示词长度和采样率', () => {
  const none = { images: 0, videos: 0 }
  expect(validateMediaCall(spec, 'speech', {}, { ...none, audios: 6 })).toEqual([])
  for (const counts of [{ audios: 7 }, { images: 1 }, { videos: 1 }, { firstFrames: 1 }]) {
    expect(validateMediaCall(spec, 'speech', {}, { ...none, ...counts }).length).toBeGreaterThan(0)
  }
  const config = { output_format: 'ogg_opus' }
  expect(validateMediaCall(spec, 'speech', { ...config, sample_rate: 48000 }, none)).toEqual([])
  expect(validateMediaCall(spec, 'speech', { ...config, sample_rate: 44100 }, none).length).toBe(1)
  expect(
    validateMediaCall(
      spec,
      'speech',
      {},
      { ...none, audios: 1 },
      {
        prompt: '长'.repeat(10001),
        inputs: [{ role: 'audio', mime: 'audio/ogg', size: 15 * 1024 * 1024 + 1 }],
      },
    ),
  ).toHaveLength(3)
})

test('接口报错保留原文，无产物的同步响应不会被当成待取回任务', async () => {
  body = { error: { code: 'InvalidParameter', message: '参数无效' } }
  await expect(run()).rejects.toThrow('InvalidParameter：参数无效')
  body = { id: 'cg-example', content: {} }
  await expect(run()).rejects.toThrow('接口没有返回音频地址')
  expect(downloads).toEqual([])
})
