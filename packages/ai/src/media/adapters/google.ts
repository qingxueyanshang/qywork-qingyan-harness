/** Gemini Interactions 的图片、视频生成与语音合成，以及 Veo 的长任务接口。 */
import type { MediaKind } from '@qywork/core'
import { geminiBaseUrl } from '../../providers/gemini.ts'
import type { MediaModelSpec } from '../catalog.ts'
import { count, defined, download, getJson, postJson, sniffMime } from '../http.ts'
import { resolveImages } from '../image-result.ts'
import {
  afterSubmit,
  failureDetail,
  pendingTask,
  postTask,
  type TaskState,
  waitTask,
} from '../task.ts'
import {
  type MediaAdapter,
  MediaError,
  type MediaFile,
  type MediaImageResult,
  type MediaInput,
  type MediaProfile,
  type MediaRequest,
  type MediaResult,
  type MediaRunOptions,
  type MediaUsage,
} from '../types.ts'

function connection(profile: MediaProfile) {
  return {
    base: geminiBaseUrl(profile.baseUrl),
    auth: { 'x-goog-api-key': profile.apiKey, ...profile.headers },
  }
}

/** 提交与查询的错误按 Gemini API 的错误码归类（`upstreamFailureCode`）：429 `RESOURCE_EXHAUSTED` 是限流。 */
const UPSTREAM = { vendor: 'google' } as const

/** 交互的终止状态及其说明。 */
const ENDED: Record<string, string> = {
  failed: '任务失败',
  cancelled: '任务已取消',
  incomplete: '任务结束但结果不完整',
}

/**
 * 交互未成功时的原因。接口参考把错误放在 `errors[]`，示例代码读取 `error`，两处都是官方字段。
 */
function interactionFailure(body: Record<string, unknown>): string {
  const error = (Array.isArray(body.errors) ? body.errors[0] : body.error) as
    | { code?: unknown; message?: unknown }
    | undefined
  const status = String(body.status ?? '')
  return failureDetail(error?.code, error?.message, ENDED[status] ?? `未知任务状态 ${status}`)
}

/** API 凭证只用于同源文件端点；其他结果地址按公开临时链接下载。 */
function readFile(
  uri: string,
  base: string,
  auth: Record<string, string>,
  signal: AbortSignal,
): Promise<MediaFile> {
  return download(uri, signal, new URL(uri).origin === new URL(base).origin ? auth : {})
}

function outputs(
  body: Record<string, unknown>,
  type: 'image' | 'video' | 'audio',
): Record<string, unknown>[] {
  const steps = Array.isArray(body.steps) ? (body.steps as Record<string, unknown>[]) : []
  return steps.flatMap((step) =>
    step.type === 'model_output' && Array.isArray(step.content)
      ? (step.content as Record<string, unknown>[]).filter((part) => part.type === type)
      : [],
  )
}

function usageOf(
  body: Record<string, unknown>,
  type: 'image' | 'video' | 'audio',
  images: number,
): MediaUsage {
  const u = (body.usage ?? {}) as Record<string, unknown>
  const modalities = Array.isArray(u.output_tokens_by_modality)
    ? (u.output_tokens_by_modality as Record<string, unknown>[])
    : []
  const media = count(modalities.find((m) => m.modality === type)?.tokens)
  const total = count(u.total_output_tokens)
  const thoughts = count(u.total_thought_tokens) ?? 0
  return defined<MediaUsage>({
    images: type === 'image' ? images : undefined,
    inputTokens:
      (count(u.total_cached_tokens) ?? 0) === 0 ? count(u.total_input_tokens) : undefined,
    outputTokens: total,
    outputMediaTokens: media,
    outputTextTokens:
      total !== undefined && media !== undefined && total >= media
        ? total - media + thoughts
        : undefined,
  })
}

export class GeminiMediaAdapter implements MediaAdapter {
  readonly kind: MediaKind

  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {
    this.kind = profile.kind
  }

  async run(req: MediaRequest, opts: MediaRunOptions): Promise<MediaResult> {
    const { base, auth } = connection(this.profile)
    const type = this.kind === 'gemini_images' ? 'image' : 'video'
    let taskId = opts.resumeTaskId
    let initial: Record<string, unknown> | undefined
    if (!taskId) {
      const ordered = [...req.inputs].sort((a, b) => {
        const rank = (i: MediaInput) =>
          i.role === 'first_frame' ? 0 : i.role === 'last_frame' ? 1 : 2
        return rank(a) - rank(b)
      })
      const { thinking_level, task, mask, ...format } = req.params
      if (mask && ordered[1]?.mime !== 'image/png') throw new MediaError('第二张图须为 PNG 蒙版')
      const input: Record<string, unknown>[] = ordered.map((i, index) => ({
        type: i.role === 'video' ? 'video' : 'image',
        data: Buffer.from(i.bytes).toString('base64'),
        mime_type: i.mime,
        ...(mask && index < 2
          ? {
              annotations: [
                { type: 'image_metadata', reference_type: index === 0 ? 'base_image' : 'mask' },
              ],
            }
          : {}),
      }))
      const sources: string[] = []
      const references: string[] = []
      let imageIndex = 0
      let referenceIndex = 0
      if (type === 'video') {
        for (const item of ordered) {
          if (item.role === 'video') continue
          imageIndex++
          if (item.role === 'first_frame') sources.push(`<FIRST_FRAME>@Image${imageIndex}`)
          else if (item.role === 'last_frame') sources.push(`<LAST_FRAME>@Image${imageIndex}`)
          else references.push(`<IMAGE_REF_${referenceIndex++}>@Image${imageIndex}`)
        }
      }
      const declarations = [
        ...(sources.length ? [`[# Sources ${sources.join(' ')}]`] : []),
        ...(references.length ? [`[# References ${references.join(' ')}]`] : []),
      ]
      if (task !== 'upscale')
        input.push({ type: 'text', text: [...declarations, req.prompt].join(' ') })
      const payload = {
        model: this.profile.model,
        input,
        response_format: { type, ...format },
        ...(task === 'svg_layering' ? { response_modalities: ['text', 'image'] } : {}),
        ...(task || thinking_level
          ? { generation_config: { thinking_level, ...(task ? { image_config: { task } } : {}) } }
          : {}),
        background: type === 'video',
        store: type === 'video',
      }
      // 图片使用同步生成，恢复保存输出引用；视频保存任务号。
      if (type === 'image') {
        initial = await postJson(
          `${base}/interactions`,
          payload,
          { 'api-revision': '2026-05-20', ...auth },
          opts.signal,
          {
            upstream: UPSTREAM,
          },
        )
        if (initial.status !== 'completed' || outputs(initial, type).length === 0) {
          throw new MediaError(
            initial.status === 'completed'
              ? '接口没有返回图片'
              : `接口没有返回图片：${interactionFailure(initial)}`,
          )
        }
        const sources: MediaImageResult['sources'] = outputs(initial, 'image').map((part) => {
          if (typeof part.data === 'string' && part.data)
            return {
              base64: part.data,
              mime: typeof part.mime_type === 'string' ? part.mime_type : 'image/png',
            }
          if (typeof part.uri === 'string') return { url: part.uri }
          throw new MediaError('Gemini 输出缺少文件内容或下载地址')
        })
        return this.resumeImage({ sources, usage: usageOf(initial, 'image', sources.length) }, opts)
      }
      const submitted = await postTask(
        `${base}/interactions`,
        payload,
        auth,
        opts,
        (body) => body.id,
        UPSTREAM,
      )
      initial = submitted.body
      taskId = submitted.taskId
    }
    const id = taskId
    return afterSubmit(id, opts.signal, async () => {
      const done = await waitTask<{ body: Record<string, unknown> }>(async () => {
        const body =
          initial ??
          (await getJson(`${base}/interactions/${encodeURIComponent(id)}`, auth, opts.signal, {
            upstream: UPSTREAM,
          }))
        initial = undefined
        const status = String(body.status ?? '')
        if (status === 'completed') {
          if (outputs(body, type).length === 0)
            throw new MediaError(`任务完成但没有返回${type === 'image' ? '图片' : '视频'}`)
          return { state: 'done', body }
        }
        if (ENDED[status])
          return {
            state: 'failed',
            message: interactionFailure(body),
            cancelled: status === 'cancelled',
          }
        return pendingTask(status, ['in_progress', 'queued'])
      }, opts)
      return this.readResult(done.body, type, base, auth, opts.signal)
    })
  }

  resumeImage(result: MediaImageResult, opts: MediaRunOptions): Promise<MediaResult> {
    const { base, auth } = connection(this.profile)
    return resolveImages(result, opts, (url) => readFile(url, base, auth, opts.signal))
  }

  private async readResult(
    body: Record<string, unknown>,
    type: 'image' | 'video',
    base: string,
    auth: Record<string, string>,
    signal: AbortSignal,
  ): Promise<MediaResult> {
    const files: MediaFile[] = []
    for (const part of outputs(body, type)) {
      if (typeof part.data === 'string' && part.data) {
        const bytes = new Uint8Array(Buffer.from(part.data, 'base64'))
        if (bytes.length === 0) throw new MediaError('Gemini 返回的文件内容为空')
        files.push({
          bytes,
          mime:
            sniffMime(bytes) ??
            (typeof part.mime_type === 'string'
              ? part.mime_type
              : `${type}/${type === 'image' ? 'png' : 'mp4'}`),
        })
      } else if (typeof part.uri === 'string') {
        files.push(await readFile(part.uri, base, auth, signal))
      } else throw new MediaError('Gemini 输出缺少文件内容或下载地址')
    }
    return { files, usage: usageOf(body, type, files.length) }
  }
}

/**
 * `gemini_speech`：Gemini 语音合成，同步调用 `POST {base}/interactions`。
 *
 * 朗读文本原样放入 `input` 的文字块；`style` 有值时作为该文字块的 `speech_metadata` 注记发送，不写入朗读文本。
 * 音色放入 `generation_config.speech_config`。不指定输出格式时接口返回带文件头的 WAV（24 kHz、单声道、16 位）。
 */
export class GeminiSpeechAdapter implements MediaAdapter {
  readonly kind = 'gemini_speech' as const

  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {}

  async run(req: MediaRequest, opts: MediaRunOptions): Promise<MediaResult> {
    const { base, auth } = connection(this.profile)
    const { style, voice } = req.params
    const body = await postJson(
      `${base}/interactions`,
      {
        model: this.profile.model,
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text: req.prompt,
                ...(typeof style === 'string' && style
                  ? { annotations: [{ type: 'speech_metadata', style }] }
                  : {}),
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            { voice: voice ?? this.spec.params.find((p) => p.name === 'voice')?.default },
          ],
        },
      },
      auth,
      opts.signal,
      { upstream: UPSTREAM },
    )
    const data = outputs(body, 'audio').find((part) => typeof part.data === 'string' && part.data)
      ?.data as string | undefined
    if (!data)
      throw new MediaError(
        body.status === 'completed' || body.status === undefined
          ? '接口没有返回音频'
          : `接口没有返回音频：${interactionFailure(body)}`,
      )
    const bytes = new Uint8Array(Buffer.from(data, 'base64'))
    return {
      files: [{ bytes, mime: sniffMime(bytes) ?? 'audio/wav' }],
      usage: usageOf(body, 'audio', 0),
    }
  }
}

const inline = (i: MediaInput) => ({
  inlineData: { mimeType: i.mime, data: Buffer.from(i.bytes).toString('base64') },
})

export class VeoVideosAdapter implements MediaAdapter {
  readonly kind = 'veo_videos' as const
  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {}

  async run(req: MediaRequest, opts: MediaRunOptions): Promise<MediaResult> {
    const { base, auth } = connection(this.profile)
    let taskId = opts.resumeTaskId
    if (!taskId) {
      const instance: Record<string, unknown> = { prompt: req.prompt }
      const refs = req.inputs.filter((i) => i.role === 'reference')
      if (refs.length)
        instance.referenceImages = refs.map((i) => ({ image: inline(i), referenceType: 'asset' }))
      for (const i of req.inputs) {
        if (i.role === 'first_frame') instance.image = inline(i)
        if (i.role === 'last_frame') instance.lastFrame = inline(i)
      }
      const submitted = await postTask(
        `${base}/models/${encodeURIComponent(this.profile.model)}:predictLongRunning`,
        {
          instances: [instance],
          parameters: req.params,
        },
        auth,
        opts,
        (body) => body.name,
        UPSTREAM,
      )
      taskId = submitted.taskId
    }
    const id = taskId
    return afterSubmit(id, opts.signal, async () => {
      const done = await waitTask<{ uris: string[] }>(
        async (): Promise<TaskState<{ uris: string[] }>> => {
          if (
            !/^models\/[\w.-]+\/operations\/[\w.-]+$/.test(id) &&
            !/^operations\/[\w.-]+$/.test(id)
          ) {
            throw new MediaError('无法识别 Veo 任务号格式')
          }
          const body = await getJson(`${base}/${id}`, auth, opts.signal, { upstream: UPSTREAM })
          // `error.code` 是 google.rpc.Code 的数值，不是 HTTP 状态码，只显示原文。
          const error = body.error as { message?: unknown } | undefined
          if (error)
            return { state: 'failed', message: failureDetail(undefined, error.message, '任务失败') }
          if (body.done !== true) {
            // 未完成的 Operation 可省略 done=false，但必须仍有原任务 name；空对象不是有效进度。
            if (body.done === false || (body.done === undefined && body.name === id))
              return { state: 'pending', status: 'created' }
            throw new MediaError('无法确认 Veo 任务状态')
          }
          const response = body.response as
            | {
                generateVideoResponse?: {
                  generatedSamples?: { video?: { uri?: unknown } }[]
                  raiMediaFilteredReasons?: string[]
                }
              }
            | undefined
          const result = response?.generateVideoResponse
          const uris = (result?.generatedSamples ?? []).flatMap((s) =>
            typeof s.video?.uri === 'string' ? [s.video.uri] : [],
          )
          if (!uris.length && !result?.raiMediaFilteredReasons?.length)
            throw new MediaError('任务完成但没有返回视频地址')
          return uris.length
            ? { state: 'done', uris }
            : {
                state: 'failed',
                message: `没有返回视频：${result?.raiMediaFilteredReasons?.join('；') ?? '空结果'}`,
              }
        },
        opts,
      )
      return {
        files: await Promise.all(done.uris.map((uri) => readFile(uri, base, auth, opts.signal))),
      }
    })
  }
}
