/**
 * PixVerse 视频生成。
 *
 * 覆盖范围：`media/adapters/pixverse.ts` 的素材上传、提交、查询与结果解析，`catalog-pixverse-video.ts` 的参数约束与按秒计价，
 * `@qywork/core` 的 `defaultMediaKind` 对 PixVerse 官方地址的取值，以及 PixVerse 业务码的错误归类（`errors.ts`）。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { defaultMediaKind } from '@qywork/core'
import { upstreamFailureCode } from '../errors.ts'
import { lookupMediaModel, mediaCost, quoteMedia } from './catalog.ts'
import { buildMediaAdapter } from './index.ts'
import { validateMediaCall } from './params.ts'
import type { MediaError } from './types.ts'

const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])
const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46])

interface Seen {
  method: string
  path: string
  apiKey: string | null
  trace: string | null
  json?: Record<string, unknown>
  form?: Record<string, { name: string; bytes: number[] }>
}

let server: ReturnType<typeof Bun.serve>
let seen: Seen[] = []
let uploadSeq = 0
let submitReply: () => Response = () => Response.json({ ErrCode: 0, Resp: { video_id: 9001 } })
let uploadReply: (() => Response) | undefined
/** 每次查询依次取一个应答，取到最后一个后持续使用该应答。 */
let polls: (() => Response)[] = []
const origin = () => `http://127.0.0.1:${server.port}`

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/files/out.mp4') return new Response(MP4)
      const entry: Seen = {
        method: req.method,
        path: url.pathname,
        apiKey: req.headers.get('api-key'),
        trace: req.headers.get('ai-trace-id'),
      }
      if (req.method === 'POST') {
        const type = req.headers.get('content-type') ?? ''
        if (type.includes('application/json')) {
          entry.json = (await req.json()) as Record<string, unknown>
        } else if (type.includes('multipart/form-data')) {
          const form = await req.formData()
          entry.form = {}
          for (const [key, value] of form.entries()) {
            if (typeof value === 'string') entry.form[key] = { name: value, bytes: [] }
            else
              entry.form[key] = {
                name: value.name,
                bytes: [...new Uint8Array(await value.arrayBuffer())],
              }
          }
        }
      }
      seen.push(entry)
      if (url.pathname.endsWith('/upload')) {
        if (uploadReply) return uploadReply()
        uploadSeq += 1
        const id = 100 + uploadSeq
        return Response.json({
          ErrCode: 0,
          ErrMsg: 'success',
          Resp: url.pathname.includes('/image/')
            ? { img_id: id, img_url: `${origin()}/files/img.png` }
            : { media_id: id, media_type: 'video', media_url: `${origin()}/files/v.mp4` },
        })
      }
      if (req.method === 'POST') return submitReply()
      if (req.method === 'GET') {
        if (!polls.length) return new Response('', { status: 500 })
        const next = polls.length > 1 ? polls.shift()! : polls[0]!
        return next()
      }
      return new Response('', { status: 404 })
    },
  })
})
afterAll(() => server.stop(true))
beforeEach(() => {
  seen = []
  uploadSeq = 0
  uploadReply = undefined
  submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9001 } })
  polls = []
})

const opts = (extra: Record<string, unknown> = {}) => ({
  signal: new AbortController().signal,
  ...extra,
})

/** 取出本次调用的失败；调用成功时使测试失败。 */
function rejection(run: Promise<unknown>): Promise<MediaError> {
  return run.then(
    () => {
      throw new Error('应当失败')
    },
    (e: unknown) => e as MediaError,
  )
}

describe('PixVerse V7 目录与参数', () => {
  test('官方地址的视频默认使用 PixVerse 协议', () => {
    expect(defaultMediaKind('video', 'https://app-api.pixverse.ai')).toBe('pixverse_videos')
    expect(defaultMediaKind('video', 'https://relay.example.com/v1')).toBe('openai_videos')
    const spec = lookupMediaModel('pixverse-v7', 'pixverse_videos')
    expect(spec.catalogued).toBe(true)
    expect(spec.apiModel).toBe('v7')
  })

  test('文生视频不接受 auto，参考生视频接受 auto，图生视频不发送画幅', () => {
    const spec = lookupMediaModel('pixverse-v7', 'pixverse_videos')
    const none = { images: 0, videos: 0 }
    expect(validateMediaCall(spec, 'text_to_video', { aspect_ratio: 'auto' }, none)).toHaveLength(1)
    expect(validateMediaCall(spec, 'text_to_video', { quality: '2k', duration: 60 }, none)).toEqual(
      [],
    )
    expect(validateMediaCall(spec, 'text_to_video', { duration: 61 }, none)).toHaveLength(1)
    expect(
      validateMediaCall(
        spec,
        'image_to_video',
        { aspect_ratio: '16:9' },
        { ...none, firstFrames: 1 },
      ),
    ).toHaveLength(1)
    expect(
      validateMediaCall(
        spec,
        'reference_to_video',
        { aspect_ratio: 'auto' },
        { images: 1, videos: 0 },
      ),
    ).toEqual([])
    expect(
      validateMediaCall(spec, 'reference_to_video', {}, { images: 31, videos: 0 }).join('\n'),
    ).toContain('最多接受 30 张')
    expect(
      validateMediaCall(spec, 'video_to_video', {}, { images: 0, videos: 6 }).join('\n'),
    ).toContain('最多接受 5 个参考视频')
    expect(
      validateMediaCall(spec, 'reference_to_video', {}, { images: 0, videos: 0, audios: 6 }).join(
        '\n',
      ),
    ).toContain('最多接受 5 段参考音频')
    expect(
      validateMediaCall(spec, 'reference_to_video', {}, { images: 0, videos: 0, audios: 1 }).join(
        '\n',
      ),
    ).toContain('参考音频必须与参考图或参考视频同时提供')
    expect(
      validateMediaCall(spec, 'reference_to_video', {}, { images: 1, videos: 0, audios: 1 }),
    ).toEqual([])
  })

  test('按输出分辨率与秒数计价，有参考视频时发送前不估算', () => {
    const v7 = lookupMediaModel('pixverse-v7', 'pixverse_videos')
    expect(mediaCost(v7, { seconds: 10, resolution: '1080p' })).toEqual({
      cost: 320 / 225,
      currency: 'USD',
    })
    expect(mediaCost(v7, { seconds: 10, inputSeconds: 8, resolution: '720p' }).cost).toBeCloseTo(
      288 / 225,
      10,
    )
    expect(
      quoteMedia(v7, { quality: '2k', duration: 5 }, { images: 0, videos: 0 })?.cost,
    ).toBeCloseTo(300 / 225, 10)
    expect(
      quoteMedia(v7, { quality: '480p', duration: 5 }, { images: 2, videos: 0 })?.cost,
    ).toBeCloseTo(40 / 225, 10)
    expect(quoteMedia(v7, { quality: '720p', duration: 5 }, { images: 0, videos: 1 })).toBeNull()
    expect(mediaCost(v7, { seconds: 5, resolution: '360p' }).cost).toBe(0)
  })

  test('业务码按 PixVerse 的错误码归类，其他上游不按此归类', () => {
    expect(upstreamFailureCode('pixverse', [{ ErrCode: 10005 }], '')).toBe('auth_failed')
    expect(upstreamFailureCode('pixverse', [{ ErrCode: 500044 }], '')).toBe('rate_limited')
    expect(upstreamFailureCode(null, [{ ErrCode: 10005 }], '')).toBeNull()
  })
})

describe('pixverse_videos', () => {
  const adapter = (model = 'pixverse-v7') =>
    buildMediaAdapter({ kind: 'pixverse_videos', model, apiKey: 'px-key', baseUrl: origin() })
  const succeeded = (resp: Record<string, unknown>) => () =>
    Response.json({ ErrCode: 0, ErrMsg: 'success', Resp: resp })
  const textCall = {
    operation: 'text_to_video' as const,
    prompt: '海边日落',
    inputs: [],
    params: { quality: '720p', duration: 5 },
  }

  test('文生视频提交 model、参数与提示词；查询经过生成中后取回视频，按回报的积分折算金额', async () => {
    polls = [
      succeeded({ id: 9001, status: 5, credits: 0 }),
      succeeded({
        id: 9001,
        status: 1,
        url: `${origin()}/files/out.mp4`,
        quality: '1080p',
        duration: 10,
        has_audio: true,
        credits: 320,
        outputWidth: 1920,
        outputHeight: 1080,
      }),
    ]
    // 任务查询的首次间隔（5 秒）缩短为 1 毫秒；请求静默上限等其余计时器保持原值。
    const original = globalThis.setTimeout
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => original(fn, ms === 5_000 ? 1 : ms)) as typeof setTimeout)
    let out: Awaited<ReturnType<ReturnType<typeof adapter>['run']>>
    try {
      out = await adapter().run(
        {
          operation: 'text_to_video',
          prompt: '海边日落',
          inputs: [],
          params: {
            quality: '1080p',
            duration: 10,
            aspect_ratio: '16:9',
            generate_audio_switch: true,
            seed: 42,
          },
        },
        opts(),
      )
    } finally {
      timers.mockRestore()
    }
    const post = seen.find((s) => s.path === '/openapi/v2/video/text/generate')!
    expect(post.apiKey).toBe('px-key')
    expect(post.trace).toBeTruthy()
    expect(post.json).toEqual({
      model: 'v7',
      prompt: '海边日落',
      quality: '1080p',
      duration: 10,
      aspect_ratio: '16:9',
      generate_audio_switch: true,
      seed: 42,
    })
    const query = seen.find(
      (s) => s.method === 'GET' && s.path === '/openapi/v2/video/result/9001',
    )!
    expect(query.apiKey).toBe('px-key')
    expect(query.trace).toBeTruthy()
    expect(query.trace).not.toBe(post.trace)
    expect(out.files[0]?.bytes).toEqual(MP4)
    expect(out.files[0]?.mime).toBe('video/mp4')
    expect(out.usage).toEqual({
      seconds: 10,
      resolution: '1080p',
      audio: true,
      billed: { amount: 320 / 225, currency: 'USD' },
    })
    expect(mediaCost(adapter().spec, out.usage!)).toEqual({
      cost: 320 / 225,
      currency: 'USD',
    })
  })

  test('必填的输出参数省略时按目录默认值补齐，三类操作的画幅缺省值分别处理', async () => {
    const done = (id: number) => () =>
      Response.json({
        ErrCode: 0,
        Resp: {
          id,
          status: 1,
          url: `${origin()}/files/out.mp4`,
          quality: '720p',
          duration: 5,
          credits: 80,
        },
      })
    submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9004 } })
    polls = [done(9004)]
    await adapter().run(
      { operation: 'text_to_video', prompt: '海', inputs: [], params: {} },
      opts(),
    )
    expect(seen.find((s) => s.path === '/openapi/v2/video/text/generate')?.json).toEqual({
      model: 'v7',
      prompt: '海',
      quality: '720p',
      duration: 5,
      aspect_ratio: '16:9',
    })

    seen = []
    submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9005 } })
    polls = [done(9005)]
    await adapter().run(
      {
        operation: 'image_to_video',
        prompt: '海',
        inputs: [{ role: 'first_frame', bytes: PNG, mime: 'image/png', path: '/w/a.png' }],
        params: {},
      },
      opts(),
    )
    expect(seen.find((s) => s.path === '/openapi/v2/video/img/generate')?.json).toEqual({
      model: 'v7',
      prompt: '海',
      quality: '720p',
      duration: 5,
      img_id: 101,
    })

    seen = []
    submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9006 } })
    polls = [done(9006)]
    await adapter().run(
      {
        operation: 'reference_to_video',
        prompt: '海',
        inputs: [{ role: 'reference', bytes: PNG, mime: 'image/png', path: '/w/a.png' }],
        params: {},
      },
      opts(),
    )
    expect(seen.find((s) => s.path === '/openapi/v2/video/fusion/generate')?.json).toEqual({
      model: 'v7',
      prompt: '海',
      quality: '720p',
      duration: 5,
      aspect_ratio: 'auto',
      image_references: [{ img_id: 102, ref_name: 'image_1' }],
    })
  })

  test('首帧生视频先上传图像，提交 img_id 且不发送画幅', async () => {
    submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9002 } })
    polls = [
      succeeded({
        id: 9002,
        status: 1,
        url: `${origin()}/files/out.mp4`,
        quality: '720p',
        duration: 5,
        credits: 80,
      }),
    ]
    const out = await adapter().run(
      {
        operation: 'image_to_video',
        prompt: '风吹头发',
        inputs: [{ role: 'first_frame', bytes: PNG, mime: 'image/png', path: '/w/frame.png' }],
        params: { quality: '720p', duration: 5 },
      },
      opts(),
    )
    const upload = seen.find((s) => s.path === '/openapi/v2/image/upload')!
    expect(upload.form).toEqual({ image: { name: 'frame.png', bytes: [...PNG] } })
    const post = seen.find((s) => s.path === '/openapi/v2/video/img/generate')!
    expect(post.json).toEqual({
      model: 'v7',
      prompt: '风吹头发',
      quality: '720p',
      duration: 5,
      img_id: 101,
    })
    expect(out.usage).toEqual({
      seconds: 5,
      resolution: '720p',
      billed: { amount: 80 / 225, currency: 'USD' },
    })
  })

  test('参考生视频上传图像、视频与音频，按类别编号 ref_name 并提交到 fusion 端点', async () => {
    submitReply = () => Response.json({ ErrCode: 0, Resp: { video_id: 9003 } })
    polls = [
      succeeded({
        id: 9003,
        status: 1,
        url: `${origin()}/files/out.mp4`,
        quality: '1080p',
        duration: 5,
        credits: 160,
      }),
    ]
    await adapter().run(
      {
        operation: 'video_to_video',
        prompt: '@image_1 在 @video_1 的场景中，配 @audio_1',
        inputs: [
          { role: 'video', bytes: MP4, mime: 'video/mp4', path: '/w/clip.mp4' },
          { role: 'reference', bytes: PNG, mime: 'image/png', path: '/w/a.png' },
          { role: 'audio', bytes: WAV, mime: 'audio/wav', path: '/w/a.wav' },
        ],
        params: { quality: '1080p', duration: 5, aspect_ratio: 'auto' },
      },
      opts(),
    )
    const uploads = seen.filter((s) => s.path.endsWith('/upload'))
    expect(uploads.map((s) => Object.keys(s.form!)[0])).toEqual(['file', 'image', 'file'])
    const fusion = seen.find((s) => s.path === '/openapi/v2/video/fusion/generate')!
    expect(fusion.json).toEqual({
      model: 'v7',
      prompt: '@image_1 在 @video_1 的场景中，配 @audio_1',
      quality: '1080p',
      duration: 5,
      aspect_ratio: 'auto',
      image_references: [{ img_id: 102, ref_name: 'image_1' }],
      video_references: [{ video_media_id: 101, ref_name: 'video_1' }],
      audio_references: [{ audio_media_id: 103, ref_name: 'audio_1' }],
    })
  })

  test('ErrCode 非 0 按接口拒绝报告，保留原文与失败码', async () => {
    submitReply = () =>
      Response.json({
        ErrCode: 400017,
        ErrMsg: 'Invalid parameter',
        Error: {
          Type: 'FIELD_VALUE_INVALID',
          Message: "Field 'quality' has an unsupported value",
          Param: { Fields: ['quality'] },
        },
      })
    const err = await rejection(adapter().run(textCall, opts()))
    expect(err.message).toBe("接口拒绝生成：400017：Field 'quality' has an unsupported value")
    expect(err.pendingTaskId).toBeUndefined()

    submitReply = () => Response.json({ ErrCode: 10005, ErrMsg: 'API key is unregistered' })
    const denied = await rejection(adapter().run(textCall, opts()))
    expect(denied.code).toBe('auth_failed')
  })

  test('上传被拒绝时报告素材上传失败，不提交生成', async () => {
    uploadReply = () =>
      Response.json({
        ErrCode: 500032,
        ErrMsg: 'Invalid image format',
        Error: { Type: 'INVALID_IMAGE_FORMAT', Message: 'Invalid image format', Param: {} },
      })
    const err = await rejection(
      adapter().run(
        {
          operation: 'image_to_video',
          prompt: 'p',
          inputs: [{ role: 'first_frame', bytes: PNG, mime: 'image/png', path: '/w/frame.png' }],
          params: { quality: '720p', duration: 5 },
        },
        opts(),
      ),
    )
    expect(err.message).toBe('素材上传失败，未提交生成：接口拒绝上传：500032：Invalid image format')
    expect(seen.some((s) => s.path === '/openapi/v2/video/img/generate')).toBe(false)
  })

  test('任务状态 7 与 8 为终态失败，未知状态保留任务号', async () => {
    polls = [succeeded({ id: 9001, status: 7 })]
    let err = await rejection(adapter().run(textCall, opts()))
    expect(err.message).toBe('远端任务失败：内容审核未通过')
    expect(err.pendingTaskId).toBeUndefined()

    polls = [succeeded({ id: 9001, status: 8 })]
    err = await rejection(adapter().run(textCall, opts()))
    expect(err.message).toBe('远端任务失败：生成失败')

    polls = [succeeded({ id: 9001, status: 9 })]
    err = await rejection(adapter().run(textCall, opts()))
    expect(err.message).toContain('无法确认远端任务状态：9')
    expect(err.pendingTaskId).toBe('9001')
  })

  test('查询时 ErrCode 非 0 结束等待并保留任务号', async () => {
    polls = [
      () =>
        Response.json({
          ErrCode: 500085,
          ErrMsg: 'You can only query content generated by your account',
        }),
    ]
    const err = await rejection(adapter().run(textCall, opts()))
    expect(err.message).toContain(
      '任务查询失败：接口查询：500085：You can only query content generated by your account',
    )
    expect(err.pendingTaskId).toBe('9001')
  })
})
