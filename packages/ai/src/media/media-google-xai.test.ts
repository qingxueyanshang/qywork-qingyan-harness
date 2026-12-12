/** Google 与 xAI 生成接口的请求、任务恢复、错误终态及计价回归。 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  canvasGenerationParams,
  defaultMediaKind,
  hasGenerationInput,
  type MediaKind,
  mediaKindOutput,
} from '@qywork/core'
import {
  cloudModelSpec,
  findMediaModel,
  lookupMediaModel,
  mediaCatalog,
  mediaCost,
  quoteMedia,
} from './catalog.ts'
import { download } from './http.ts'
import { buildMediaAdapter } from './index.ts'
import { validateMediaCall } from './params.ts'
import { MediaError, type MediaRequest } from './types.ts'
import { meterMedia } from './units.ts'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const MP4 = new Uint8Array([0, 0, 0, 24, ...Buffer.from('ftypisom')])
let server: ReturnType<typeof Bun.serve>
let requests: {
  path: string
  method: string
  key: string | null
  auth: string | null
  body?: Record<string, unknown>
}[] = []
let reply: (path: string, method: string) => Response
const base = () => `http://127.0.0.1:${server.port}`
const signal = () => new AbortController().signal
const request = (over: Partial<MediaRequest> = {}): MediaRequest => ({
  operation: 'generate',
  prompt: '一只猫',
  params: {},
  inputs: [],
  ...over,
})
const input = (role: 'reference' | 'first_frame' | 'last_frame') => ({
  role,
  mime: 'image/png',
  bytes: PNG,
  path: '/workspace/a.png',
})
const adapter = (kind: MediaKind, model: string) =>
  buildMediaAdapter({ kind, model, baseUrl: `${base()}/v1beta`, apiKey: 'test-secret' })
const block = (type: 'image' | 'video') => ({
  type,
  mime_type: type === 'image' ? 'image/png' : 'video/mp4',
  data: Buffer.from(type === 'image' ? PNG : MP4).toString('base64'),
})
const completed = (type: 'image' | 'video' = 'image') => ({
  id: 'task-1',
  status: 'completed',
  steps: [
    { type: 'thought', content: [block(type)] },
    { type: 'user_input', content: [block(type)] },
    { type: 'model_output', content: [{ type: 'text', text: '完成' }, block(type)] },
  ],
  usage: {
    total_input_tokens: 100,
    total_output_tokens: 1120,
    total_thought_tokens: 10,
    output_tokens_by_modality: [{ modality: type, tokens: 1100 }],
  },
})

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      requests.push({
        path,
        method: req.method,
        key: req.headers.get('x-goog-api-key'),
        auth: req.headers.get('authorization'),
        ...(req.method === 'POST' ? { body: (await req.json()) as Record<string, unknown> } : {}),
      })
      return reply(path, req.method)
    },
  })
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  reply = (path) => (path === '/video.mp4' ? new Response(MP4) : Response.json(completed()))
})

describe('Google 与 xAI 目录', () => {
  test('当前生成型号均已收录，类别与参数对应原生协议', () => {
    const ids = [
      'gemini-3.1-flash-lite-image',
      'gemini-3.1-flash-image',
      'gemini-3-pro-image',
      'gemini-nano-banana-2.1',
      'gemini-nano-banana-3',
      'gemini-omni-1.2-flash',
      'gemini-omni-1.1-flash',
      'veo-3.1-generate-preview',
      'veo-3.1-fast-generate-preview',
      'veo-3.1-lite-generate-preview',
      'grok-imagine-image-2.0',
      'grok-imagine-video-1.5',
      'grok-imagine-video-1.5-lite',
    ]
    for (const id of ids) {
      const spec = findMediaModel(id)!
      expect(spec.catalogued).toBe(true)
      expect(mediaCatalog().filter((m) => m.id === id)).toHaveLength(1)
      expect(mediaKindOutput(spec.kind)).toBe(/image|banana/.test(id) ? 'image' : 'video')
      expect(buildMediaAdapter({ kind: spec.kind, model: id, apiKey: 'key' }).spec.id).toBe(id)
    }
    expect(findMediaModel('gemini-2.5-flash-image')).toBeUndefined()
    expect(findMediaModel('veo-3.1-lite-generate-preview')!.operations).not.toContain(
      'reference_to_video',
    )
  })

  test('已收录模型默认使用目录协议，自定义地址不改变生成能力', () => {
    expect(defaultMediaKind('image', 'https://generativelanguage.googleapis.com/v1beta')).toBe(
      'gemini_images',
    )
    expect(
      defaultMediaKind('video', 'https://generativelanguage.googleapis.com/v1beta', 'veo_videos'),
    ).toBe('veo_videos')
    expect(
      defaultMediaKind(
        'video',
        'https://generativelanguage.googleapis.com/v1beta',
        'gemini_videos',
      ),
    ).toBe('gemini_videos')
    expect(defaultMediaKind('image', 'https://api.x.ai/v1')).toBe('xai_images')
    expect(defaultMediaKind('video', 'https://api.x.ai/v1')).toBe('xai_videos')
    expect(defaultMediaKind('video', 'https://relay.example/v1', 'veo_videos')).toBe('veo_videos')
    expect(defaultMediaKind('image', 'https://api.x.ai.evil.example/v1', 'xai_images')).toBe(
      'xai_images',
    )
    for (const spec of mediaCatalog()) {
      expect(
        defaultMediaKind(mediaKindOutput(spec.kind), 'https://relay.example/v1', spec.kind),
      ).toBe(spec.kind)
      expect(defaultMediaKind(mediaKindOutput(spec.kind), undefined, spec.kind)).toBe(spec.kind)
    }
    expect(lookupMediaModel('grok-imagine-video-1.5', 'openai_videos').price).toBeUndefined()
  })

  test('联合规格约束在发送前拒绝，Veo Lite 不允许 4k', () => {
    const none = { images: 0, videos: 0 }
    expect(
      validateMediaCall(
        findMediaModel('veo-3.1-fast-generate-preview')!,
        'text_to_video',
        { resolution: '1080p', durationSeconds: 4 },
        none,
      ),
    ).toHaveLength(1)
    expect(
      validateMediaCall(
        findMediaModel('veo-3.1-lite-generate-preview')!,
        'text_to_video',
        { resolution: '4k' },
        none,
      ),
    ).toHaveLength(1)
    expect(
      validateMediaCall(
        findMediaModel('grok-imagine-video-1.5')!,
        'first_last_frame',
        { resolution: '1080p' },
        none,
      ),
    ).toHaveLength(1)
    expect(
      validateMediaCall(
        findMediaModel('grok-imagine-video-1.5')!,
        'reference_to_video',
        { resolution: '720p', duration: 15 },
        { images: 7, videos: 0 },
      ),
    ).toEqual([])
    expect(
      validateMediaCall(
        findMediaModel('gemini-3.1-flash-lite-image')!,
        'generate',
        { image_size: '4K' },
        none,
      ),
    ).toHaveLength(1)
  })

  test('报价使用官方档位，Grok 自动质量不编造报价', () => {
    expect(
      quoteMedia(
        findMediaModel('veo-3.1-fast-generate-preview')!,
        { resolution: '1080p', durationSeconds: 8 },
        { images: 0, videos: 0 },
      ),
    ).toEqual({ cost: 0.96, currency: 'USD' })
    expect(
      quoteMedia(
        findMediaModel('grok-imagine-image-2.0')!,
        { n: 2, resolution: '2k', quality: 'medium' },
        { images: 2, videos: 0 },
      )?.cost,
    ).toBeCloseTo(0.18)
    expect(
      quoteMedia(findMediaModel('grok-imagine-image-2.0')!, {}, { images: 0, videos: 0 }),
    ).toBeNull()
    expect(mediaCost(findMediaModel('veo-3.1-fast-generate-preview')!, {}).cost).toBe(0)
  })

  test('Nano Banana 2.1 与 Omni 1.2 Flash 按各自的 token 单价计价', () => {
    const usage = { inputTokens: 1_000_000, outputTextTokens: 1_000_000, outputMediaTokens: 1e6 }
    expect(mediaCost(findMediaModel('gemini-nano-banana-2.1')!, usage).cost).toBeCloseTo(39)
    expect(mediaCost(findMediaModel('gemini-omni-1.2-flash')!, usage).cost).toBeCloseTo(22.5)
    expect(mediaCost(findMediaModel('gemini-omni-1.1-flash')!, usage).cost).toBeCloseTo(28)
    const none = { images: 0, videos: 0 }
    const banana = findMediaModel('gemini-nano-banana-2.1')!
    expect(validateMediaCall(banana, 'generate', { image_size: '4K' }, none)).toEqual([])
    expect(validateMediaCall(banana, 'generate', { image_size: '512' }, none)).toHaveLength(1)
  })

  test('Nano Banana 按型号区分画幅、分辨率、思考档位和透明背景', () => {
    const model = findMediaModel('gemini-nano-banana-3')!
    expect(model.displayName).toBe('Nano Banana 3')
    expect(model.inputs.maxImages).toBe(14)
    expect(model.params.find((p) => p.name === 'aspect_ratio')?.values).toHaveLength(14)
    const none = { images: 0, videos: 0 }
    const options = {
      image_size: '8K',
      aspect_ratio: '8:1',
      background: 'transparent',
      thinking_level: 'high',
    }
    expect(validateMediaCall(model, 'generate', options, none)).toEqual([])
    for (const bad of [
      { mime_type: 'image/jpeg' },
      { image_size: '512' },
      { thinking_level: 'low' },
      { task: 'upscale' },
    ])
      expect(
        validateMediaCall(model, 'generate', { ...options, ...bad }, none).length,
      ).toBeGreaterThan(0)
    const previous = findMediaModel('gemini-nano-banana-2.1')!
    expect(validateMediaCall(previous, 'generate', options, none)).toHaveLength(2)
    expect(validateMediaCall(previous, 'generate', { thinking_level: 'medium' }, none)).toEqual([])
    for (const id of ['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image']) {
      const spec = findMediaModel(id)!
      expect(validateMediaCall(spec, 'generate', { thinking_level: 'high' }, none)).toEqual([])
      expect(validateMediaCall(spec, 'generate', { thinking_level: 'medium' }, none)).toHaveLength(
        1,
      )
    }
    expect(findMediaModel('gemini-3-pro-image')!.params.map((p) => p.name)).not.toContain(
      'thinking_level',
    )
    expect(
      mediaCost(model, { inputTokens: 1e6, outputTextTokens: 1e6, outputMediaTokens: 1e6 }).cost,
    ).toBe(39)
    expect(
      mediaCost(model, { inputTokens: 0, outputTextTokens: 0, outputMediaTokens: 11340 }).cost,
    ).toBeCloseTo(0.3402)
  })

  test('Nano Banana 3 放大与分层按任务默认档位报价和计量', () => {
    const model = { id: 'gemini-nano-banana-3', kind: 'gemini_images' as const }
    const unitPrice = { '1K': 0.1, '2K': 0.2, '4K': 0.4, '8K': 0.8 }
    const spec = cloudModelSpec(model.id, model.kind)
    const cloud = lookupMediaModel('sample', 'qywork_images', {
      cloud: { spec, unit: 'request', unitPrice },
    })
    for (const [params, resolution] of [
      [{}, '1K'],
      [{ task: 'upscale' }, '2K'],
      [{ task: 'svg_layering' }, '2K'],
      [{ task: 'upscale', image_size: '8K' }, '8K'],
    ] as const) {
      expect(meterMedia(model, 'request', unitPrice, { params, prompt: '' })).toEqual({
        units: 1,
        resolution,
      })
      expect(quoteMedia(cloud, params, { images: 1, videos: 0 })?.cost).toBe(unitPrice[resolution])
    }
  })

  test('Grok 视频 Lite 只对 480p 且没有输入图片的请求报价，不提供首尾帧与参考图', () => {
    const lite = findMediaModel('grok-imagine-video-1.5-lite')!
    const none = { images: 0, videos: 0 }
    expect(lite.operations).toEqual(['text_to_video', 'image_to_video'])
    expect(quoteMedia(lite, { duration: 10 }, none)).toEqual({ cost: 0.2, currency: 'USD' })
    expect(quoteMedia(lite, { duration: 10, resolution: '720p' }, none)).toBeNull()
    expect(quoteMedia(lite, { duration: 10 }, { images: 1, videos: 0 })).toBeNull()
  })
})

describe('Gemini Interactions', () => {
  test('Google 文件跳转到产物存储时不转发自定义凭证', async () => {
    let receivedKey: string | null = null
    const storage = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        receivedKey = req.headers.get('x-goog-api-key')
        return new Response(MP4)
      },
    })
    try {
      reply = () =>
        new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${storage.port}/video.mp4` },
        })
      const result = await download(`${base()}/files/video`, signal(), {
        'x-goog-api-key': 'test-secret',
      })
      expect(requests[0]!.key).toBe('test-secret')
      expect(receivedKey).toBeNull()
      expect(result.bytes).toEqual(MP4)
    } finally {
      await storage.stop(true)
    }
  })

  test('参考图按原生输入发送，只读取 model_output 图片并按模态计费', async () => {
    const tasks: string[] = []
    const a = adapter('gemini_images', 'gemini-3.1-flash-image')
    const result = await a.run(
      request({
        operation: 'edit',
        inputs: [input('reference')],
        params: { aspect_ratio: '16:9', image_size: '2K' },
      }),
      {
        signal: signal(),
        onTask: (id) => {
          tasks.push(id)
        },
      },
    )
    expect(requests[0]).toMatchObject({
      path: '/v1beta/interactions',
      key: 'test-secret',
      auth: null,
      body: {
        model: 'gemini-3.1-flash-image',
        background: false,
        store: false,
        response_format: { type: 'image', aspect_ratio: '16:9', image_size: '2K' },
      },
    })
    expect(requests[0]!.body!.input).toEqual([block('image'), { type: 'text', text: '一只猫' }])
    expect(tasks).toEqual([])
    expect(result.files).toEqual([{ bytes: PNG, mime: 'image/png' }])
    expect(mediaCost(a.spec, result.usage!).cost).toBeCloseTo(
      (100 * 0.5 + 30 * 3 + 1100 * 60) / 1e6,
    )
  })

  test('Nano Banana 3 区分思考参数、透明背景与同步请求的后台开关', async () => {
    const a = adapter('gemini_images', 'gemini-nano-banana-3')
    const format = {
      aspect_ratio: '1:4',
      image_size: '8K',
      background: 'transparent',
      mime_type: 'image/png',
    }
    await a.run(request({ params: { ...format, thinking_level: 'high' } }), { signal: signal() })
    expect(requests[0]!.body).toEqual({
      model: a.spec.id,
      input: [{ type: 'text', text: '一只猫' }],
      background: false,
      store: false,
      generation_config: { thinking_level: 'high' },
      response_format: { type: 'image', ...format },
    })
  })

  test('Nano Banana 3 放大只发送原图，移除参考图后恢复普通提示词要求', async () => {
    const a = adapter('gemini_images', 'gemini-nano-banana-3')
    const values = {
      task: 'upscale',
      aspect_ratio: '4:3',
      thinking_level: 'high',
      image_size: '1K',
    }
    const panel = canvasGenerationParams('image', ['reference'], values, a.spec.params)
    expect(panel.active).toEqual({ task: 'upscale' })
    expect(panel.acceptsPrompt).toBe(false)
    expect(hasGenerationInput('', panel.active, panel.resolved)).toBe(true)
    expect(panel.resolved.find((p) => p.name === 'image_size')?.default).toBe('2K')
    const empty = canvasGenerationParams('image', [], values, a.spec.params)
    expect(empty.acceptsPrompt).toBe(true)
    expect(hasGenerationInput('', empty.active, empty.resolved)).toBe(false)
    const counts = { images: 1, videos: 0 }
    const content = {
      prompt: '',
      inputs: [{ role: 'reference' as const, mime: 'image/png', size: PNG.length }],
    }
    expect(validateMediaCall(a.spec, 'edit', values, counts, content)).toHaveLength(3)
    expect(validateMediaCall(a.spec, 'edit', panel.active, counts, content)).toEqual([])
    expect(
      validateMediaCall(a.spec, 'edit', panel.active, counts, { ...content, prompt: '不允许' }),
    ).toHaveLength(1)
    const params = { ...panel.active, image_size: '4K' }
    await a.run(request({ operation: 'edit', params, prompt: '', inputs: [input('reference')] }), {
      signal: signal(),
    })
    expect(requests[0]!.body).toMatchObject({
      input: [block('image')],
      generation_config: { image_config: { task: 'upscale' } },
    })
    expect(requests[0]!.body!.response_format).toEqual({ type: 'image', image_size: '4K' })
  })

  test('Nano Banana 3 分层 SVG 和 PNG 预览均按原格式取回', async () => {
    const a = adapter('gemini_images', 'gemini-nano-banana-3')
    const svg = Buffer.from('<svg><text>图层</text></svg>')
    reply = () =>
      Response.json({
        ...completed(),
        steps: [
          {
            type: 'model_output',
            content: [
              { type: 'image', mime_type: 'image/svg+xml', data: svg.toString('base64') },
              block('image'),
            ],
          },
        ],
      })
    const params = { task: 'svg_layering', image_size: '2K', thinking_level: 'medium' }
    const result = await a.run(request({ params }), { signal: signal() })
    expect(requests[0]!.body).toMatchObject({
      response_modalities: ['text', 'image'],
      generation_config: { image_config: { task: 'svg_layering' }, thinking_level: 'medium' },
    })
    expect(requests[0]!.body!.response_format).toEqual({ type: 'image', image_size: '2K' })
    expect(result.files.map((f) => f.mime)).toEqual(['image/svg+xml', 'image/png'])
    expect(Buffer.from(result.files[0]!.bytes)).toEqual(svg)
  })

  test('Nano Banana 3 蒙版只标记前两张输入，其他参考图不变', async () => {
    const a = adapter('gemini_images', 'gemini-nano-banana-3')
    const params = { mask: true }
    const images = [input('reference'), input('reference'), input('reference')]
    const options = { operation: 'edit' as const, params, inputs: images }
    expect(validateMediaCall(a.spec, 'edit', params, { images: 1, videos: 0 })).toHaveLength(1)
    expect(
      validateMediaCall(
        a.spec,
        'edit',
        { ...params, task: 'svg_layering' },
        { images: 2, videos: 0 },
      ),
    ).toHaveLength(1)
    await a.run(request(options), { signal: signal() })
    expect(requests[0]!.body!.input).toEqual([
      ...['base_image', 'mask'].map((reference_type) => ({
        ...block('image'),
        annotations: [{ type: 'image_metadata', reference_type }],
      })),
      block('image'),
      { type: 'text', text: '一只猫' },
    ])
    expect(requests[0]!.body!.response_format).toEqual({ type: 'image' })
    images[1]!.mime = 'image/jpeg'
    await expect(a.run(request(options), { signal: signal() })).rejects.toThrow('PNG 蒙版')
    expect(requests).toHaveLength(1)
  })

  test('缺少模态计量时金额未知，不把全部 token 当作图像 token', async () => {
    reply = () => Response.json({ ...completed(), usage: { total_output_tokens: 1120 } })
    const a = adapter('gemini_images', 'gemini-3-pro-image')
    const result = await a.run(request(), { signal: signal() })
    expect(mediaCost(a.spec, result.usage!).cost).toBe(0)
  })

  test('Omni 首尾帧排序与原生指代一致，接续只查询已有任务', async () => {
    reply = () => Response.json(completed('video'))
    const a = adapter('gemini_videos', 'gemini-omni-1.1-flash')
    const result = await a.run(
      request({
        operation: 'first_last_frame',
        inputs: [input('last_frame'), input('first_frame')],
        params: { resolution: '720p' },
      }),
      { signal: signal() },
    )
    const body = requests[0]!.body!
    expect(body.response_format).toEqual({ type: 'video', resolution: '720p' })
    expect((body.input as { text?: string }[])[2]!.text).toBe(
      '[# Sources <FIRST_FRAME>@Image1 <LAST_FRAME>@Image2] 一只猫',
    )
    expect(result.files).toEqual([{ bytes: MP4, mime: 'video/mp4' }])
    requests = []
    await a.run(request(), { signal: signal(), resumeTaskId: 'task-1' })
    expect(requests.map((r) => [r.method, r.path])).toEqual([
      ['GET', '/v1beta/interactions/task-1'],
    ])
  })

  /** 原始失败形状：查询遇到一次网络波动即结束等待，远端仍在生成的任务只能事后取回。 */
  test('远端失败与空产物是终态；查询遇到可重发的失败时继续查询，被拒绝时保留任务号', async () => {
    const a = adapter('gemini_videos', 'gemini-omni-1.1-flash')
    for (const [body, message] of [
      [{ id: 'task-1', status: 'failed', error: { message: 'blocked' } }, '远端任务失败：blocked'],
      [
        {
          id: 'task-1',
          status: 'failed',
          errors: [{ code: 'content_blocked', message: 'blocked' }],
        },
        '远端任务失败：content_blocked：blocked',
      ],
      [{ id: 'task-1', status: 'cancelled' }, '远端任务失败：任务已取消'],
    ] as const) {
      reply = () => Response.json(body)
      const err = await a.run(request(), { signal: signal() }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(MediaError)
      expect((err as MediaError).message).toBe(message)
      expect((err as MediaError).pendingTaskId).toBeUndefined()
    }
    let queries = 0
    reply = (path) => {
      if (path === '/video.mp4') return new Response(MP4)
      queries++
      return queries === 1
        ? new Response('unavailable', { status: 503 })
        : Response.json(completed('video'))
    }
    // 任务查询的首次间隔（5 秒）缩短为 1 毫秒；请求静默上限等其余计时器保持原值。
    const original = globalThis.setTimeout
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => original(fn, ms === 5_000 ? 1 : ms)) as typeof setTimeout)
    try {
      const result = await a.run(request(), { signal: signal(), resumeTaskId: 'task-1' })
      expect(result.files).toEqual([{ bytes: MP4, mime: 'video/mp4' }])
      expect(queries).toBe(2)
    } finally {
      timers.mockRestore()
    }
    reply = () => new Response('not found', { status: 404 })
    const err = await a
      .run(request(), { signal: signal(), resumeTaskId: 'task-1' })
      .catch((e: unknown) => e)
    expect((err as MediaError).pendingTaskId).toBe('task-1')
  })

  test('Omni 首帧与参考图组合按实际图片顺序声明用途', async () => {
    reply = () => Response.json(completed('video'))
    const a = adapter('gemini_videos', 'gemini-omni-1.1-flash')
    expect(
      validateMediaCall(a.spec, 'reference_to_video', {}, { images: 1, videos: 0, firstFrames: 1 }),
    ).toEqual([])
    await a.run(
      request({
        operation: 'reference_to_video',
        inputs: [input('reference'), input('first_frame')],
      }),
      { signal: signal() },
    )
    expect((requests[0]!.body!.input as { text?: string }[])[2]!.text).toBe(
      '[# Sources <FIRST_FRAME>@Image1] [# References <IMAGE_REF_0>@Image2] 一只猫',
    )
  })

  test('URI 产物从同源文件接口携带 key 下载', async () => {
    reply = (path) =>
      path === '/video.mp4'
        ? new Response(MP4)
        : Response.json({
            ...completed('video'),
            steps: [
              { type: 'model_output', content: [{ type: 'video', uri: `${base()}/video.mp4` }] },
            ],
          })
    const result = await adapter('gemini_videos', 'gemini-omni-1.1-flash').run(request(), {
      signal: signal(),
    })
    expect(result.files[0]!.bytes).toEqual(MP4)
    expect(requests[1]!.key).toBe('test-secret')
  })
})

describe('Veo 长任务', () => {
  const id = 'models/veo-3.1-generate-preview/operations/task-1'
  const a = () => adapter('veo_videos', 'veo-3.1-generate-preview')
  test('首尾帧进入 instances，轮询取得视频并支持原任务恢复', async () => {
    reply = (path, method) =>
      method === 'POST'
        ? Response.json({ name: id })
        : path === '/video.mp4'
          ? new Response(MP4)
          : Response.json({
              done: true,
              response: {
                generateVideoResponse: {
                  generatedSamples: [{ video: { uri: `${base()}/video.mp4` } }],
                },
              },
            })
    const result = await a().run(
      request({
        operation: 'first_last_frame',
        inputs: [input('first_frame'), input('last_frame')],
        params: { durationSeconds: 8, resolution: '1080p' },
      }),
      { signal: signal() },
    )
    expect(requests[0]!.path).toBe('/v1beta/models/veo-3.1-generate-preview:predictLongRunning')
    expect(requests[0]!.body).toMatchObject({
      instances: [
        {
          prompt: '一只猫',
          image: { inlineData: { mimeType: 'image/png' } },
          lastFrame: { inlineData: { mimeType: 'image/png' } },
        },
      ],
      parameters: { durationSeconds: 8, resolution: '1080p' },
    })
    expect(requests[1]!.path).toBe(`/v1beta/${id}`)
    expect(result.files[0]!.bytes).toEqual(MP4)
    expect(result.usage).toBeUndefined()
    requests = []
    await a().run(request(), { signal: signal(), resumeTaskId: id })
    expect(requests.every((r) => r.method === 'GET')).toBe(true)
  })

  test('参考图带 asset 类型，远端过滤作为明确失败返回', async () => {
    reply = (_path, method) =>
      Response.json(
        method === 'POST'
          ? { name: id }
          : {
              done: true,
              response: { generateVideoResponse: { raiMediaFilteredReasons: ['filtered'] } },
            },
      )
    await expect(
      a().run(request({ operation: 'reference_to_video', inputs: [input('reference')] }), {
        signal: signal(),
      }),
    ).rejects.toThrow('filtered')
    expect(requests[0]!.body).toMatchObject({
      instances: [
        {
          referenceImages: [
            { referenceType: 'asset', image: { inlineData: { mimeType: 'image/png' } } },
          ],
        },
      ],
    })
  })
})

describe('xAI 生成', () => {
  /** 未请求 `b64_json` 时 xAI 返回 imgen.x.ai 上的临时地址；此处用一个无法连接的地址代替。 */
  test('图片编辑发送 JSON images，图片内容随响应返回，实际扣费优先于目录价目', async () => {
    reply = () =>
      Response.json({
        data: [
          requests.at(-1)?.body?.response_format === 'b64_json'
            ? { b64_json: Buffer.from(PNG).toString('base64'), mime_type: 'image/jpeg' }
            : { url: 'http://127.0.0.1:1/unreachable.png' },
        ],
        usage: { cost_in_usd_ticks: 987000000 },
      })
    const a = adapter('xai_images', 'grok-imagine-image-2.0')
    const result = await a.run(
      request({
        operation: 'edit',
        inputs: [input('reference'), input('reference')],
        params: { quality: 'medium', resolution: '2k' },
      }),
      { signal: signal() },
    )
    expect(requests[0]).toMatchObject({
      path: '/v1beta/images/edits',
      key: null,
      auth: 'Bearer test-secret',
      body: {
        images: [
          {
            type: 'image_url',
            url: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`,
          },
          { type: 'image_url' },
        ],
      },
    })
    expect(requests).toHaveLength(1)
    expect(result.files[0]!.bytes).toEqual(PNG)
    expect(mediaCost(a.spec, result.usage!).cost).toBeCloseTo(0.0987)
    requests = []
    await a.run(request(), { signal: signal() })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.path).toBe('/v1beta/images/generations')
    expect(requests[0]!.body!.images).toBeUndefined()
  })

  test('视频使用 request_id，首尾帧是独立字段，同源下载携带 API key', async () => {
    reply = (path, method) =>
      method === 'POST'
        ? Response.json({ request_id: 'xai-task' })
        : path === '/video.mp4'
          ? new Response(MP4)
          : Response.json({
              status: 'done',
              video: { url: `${base()}/video.mp4`, duration: 8, respect_moderation: true },
              usage: { cost_in_usd_ticks: 1000000000 },
            })
    const a = adapter('xai_videos', 'grok-imagine-video-1.5')
    const result = await a.run(
      request({
        operation: 'first_last_frame',
        inputs: [input('first_frame'), input('last_frame')],
        params: { duration: 8, resolution: '720p' },
      }),
      { signal: signal() },
    )
    expect(requests[0]).toMatchObject({
      path: '/v1beta/videos/generations',
      body: {
        duration: 8,
        resolution: '720p',
        image: { url: expect.stringContaining('data:') },
        last_frame: { url: expect.stringContaining('data:') },
      },
    })
    expect(requests[1]!.path).toBe('/v1beta/videos/xai-task')
    expect(requests[2]!.auth).toBe('Bearer test-secret')
    expect(result.usage!.seconds).toBe(8)
    expect(mediaCost(a.spec, result.usage!).cost).toBe(0.1)
    requests = []
    await a.run(request(), { signal: signal(), resumeTaskId: 'xai-task' })
    expect(requests.every((r) => r.method === 'GET')).toBe(true)
  })

  test('相对结果地址按接口解析，同源下载带鉴权，恢复任务不重新提交', async () => {
    const a = adapter('xai_videos', 'grok-imagine-video-1.5')
    for (const url of ['/v1beta/videos/xai-task/content', 'videos/xai-task/content']) {
      requests = []
      reply = (path) =>
        path.endsWith('/content')
          ? requests.at(-1)?.auth === 'Bearer test-secret'
            ? new Response(MP4)
            : new Response(null, { status: 401 })
          : Response.json({ status: 'done', video: { url } })
      const result = await a.run(request(), { signal: signal(), resumeTaskId: 'xai-task' })
      expect(requests.map((r) => [r.method, r.path])).toEqual([
        ['GET', '/v1beta/videos/xai-task'],
        ['GET', '/v1beta/videos/xai-task/content'],
      ])
      expect(result.files[0]?.bytes).toEqual(MP4)
    }
  })

  test('外域结果与跨域下载跳转均不携带接口凭证', async () => {
    const credentials: { auth: string | null; key: string | null }[] = []
    const storage = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        credentials.push({
          auth: req.headers.get('authorization'),
          key: req.headers.get('x-goog-api-key'),
        })
        return new Response(MP4)
      },
    })
    try {
      const external = `http://127.0.0.1:${storage.port}/video.mp4`
      const a = buildMediaAdapter({
        kind: 'xai_videos',
        model: 'grok-imagine-video-1.5',
        baseUrl: `${base()}/v1`,
        apiKey: 'test-secret',
        headers: { 'x-goog-api-key': 'custom-secret' },
      })
      for (const url of [external, '/v1/videos/xai-task/content']) {
        requests = []
        reply = (path) =>
          path.endsWith('/content')
            ? new Response(null, { status: 302, headers: { location: external } })
            : Response.json({ status: 'done', video: { url } })
        const result = await a.run(request(), { signal: signal(), resumeTaskId: 'xai-task' })
        expect(result.files[0]?.bytes).toEqual(MP4)
        if (url.startsWith('/'))
          expect(requests.at(-1)).toMatchObject({
            auth: 'Bearer test-secret',
            key: 'custom-secret',
          })
      }
      expect(credentials).toEqual([
        { auth: null, key: null },
        { auth: null, key: null },
      ])
    } finally {
      await storage.stop(true)
    }
  })

  test('xAI 失败、过期、审核失败均不作为可取回任务', async () => {
    const a = adapter('xai_videos', 'grok-imagine-video-1.5')
    for (const [body, message] of [
      [
        { status: 'failed', error: { code: 'invalid_argument', message: 'invalid' } },
        '远端任务失败：invalid_argument：invalid',
      ],
      [{ status: 'expired' }, '远端任务失败：任务已过期'],
      [
        { status: 'done', video: { respect_moderation: false, url: `${base()}/video.mp4` } },
        '远端任务失败：视频未通过内容审核',
      ],
    ] as const) {
      reply = () => Response.json(body)
      const err = await a
        .run(request(), { signal: signal(), resumeTaskId: 'xai-task' })
        .catch((e: unknown) => e)
      expect(err).toBeInstanceOf(MediaError)
      expect((err as MediaError).message).toBe(message)
      expect((err as MediaError).pendingTaskId).toBeUndefined()
    }
  })
})
