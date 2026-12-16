/**
 * PixVerse 开放平台的视频协议 `pixverse_videos`。
 *
 * 提交按操作选择端点：文生视频 `POST /openapi/v2/video/text/generate`，首帧 `POST /openapi/v2/video/img/generate`，
 * 参考素材 `POST /openapi/v2/video/fusion/generate`；查询 `GET /openapi/v2/video/result/{video_id}`。
 * 请求头 `API-KEY` 鉴权；每个请求（含上传与查询）使用新生成的 `Ai-trace-id`：它是追踪号，不是幂等键，不要复用。
 * 本机素材先上传：图像经 `POST /openapi/v2/image/upload` 的字段 `image`，视频与音频经 `POST /openapi/v2/media/upload`
 * 的字段 `file`，取 `Resp.img_id` 或 `Resp.media_id`。参考素材的 `ref_name` 按类别依次为 `image_1`、`video_1`、`audio_1`，
 * 与目录登记的 mention 一致。
 *
 * 提交与查询的 HTTP 200 正文在 `ErrCode` 非 0 时报告接口拒绝；任务 `status` 为数值：1 完成、5 生成中、7 审核未通过、8 生成失败。
 * 结果回报输出时长、分辨率、有无声音与消耗的积分；积分按官方价格页的 225 积分 = 1 美元折算为美元金额（`MediaUsage.billed`）。
 */

import { resolveMediaParam } from '@qywork/core'
import type { MediaModelSpec } from '../catalog.ts'
import {
  count,
  defined,
  download,
  getJson,
  type RequestPolicy,
  sendJson,
  uploadName,
} from '../http.ts'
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
  type MediaInput,
  type MediaProfile,
  type MediaRequest,
  type MediaResult,
  type MediaRunOptions,
  type MediaUsage,
} from '../types.ts'

const DEFAULT_BASE = 'https://app-api.pixverse.ai'
/** 提交与查询的业务码按 PixVerse 的错误码归类（`upstreamFailureCode`）。 */
const UPSTREAM = { vendor: 'pixverse' } as const
/** 官方价格页的积分与美元参考换算。 */
const CREDITS_PER_USD = 225
/** 接口标为必填的输出参数：调用时省略时按目录默认值补齐；图生视频的画幅由输入图片决定，不在其中。 */
const REQUIRED = ['quality', 'duration', 'aspect_ratio']

function baseOf(profile: MediaProfile): string {
  return (profile.baseUrl ?? '').trim().replace(/\/+$/, '') || DEFAULT_BASE
}

function headers(profile: MediaProfile): Record<string, string> {
  return { 'API-KEY': profile.apiKey, 'Ai-trace-id': crypto.randomUUID(), ...profile.headers }
}

/**
 * 正文的 `ErrCode` 非 0 为接口拒绝，说明取 `Error.Message`，其次 `ErrMsg`。
 * 上传阶段与生成阶段共用同一份判定，前缀说明阶段用途。
 */
function upstreamOf(what: string): NonNullable<RequestPolicy['upstream']> {
  return {
    ...UPSTREAM,
    refused(body) {
      const code = count(body.ErrCode)
      if (code === undefined || code === 0) return undefined
      const error = body.Error as { Message?: unknown } | undefined
      const message =
        typeof error?.Message === 'string' && error.Message.trim() ? error.Message : body.ErrMsg
      return `${what}：${failureDetail(code, message, '未提供原因')}`
    },
  }
}

/** 上传一份素材并返回素材编号。图像使用字段 `image`，视频与音频使用字段 `file`。 */
async function uploadAsset(
  profile: MediaProfile,
  input: MediaInput,
  image: boolean,
  signal: AbortSignal,
): Promise<number> {
  const form = new FormData()
  form.set(
    image ? 'image' : 'file',
    new Blob([input.bytes], { type: input.mime }),
    uploadName(input),
  )
  const body = await sendJson(
    `${baseOf(profile)}/openapi/v2/${image ? 'image' : 'media'}/upload`,
    { method: 'POST', headers: headers(profile), body: form },
    signal,
    { stage: 'upload', upstream: upstreamOf('接口拒绝上传') },
  )
  const resp = body.Resp as { img_id?: unknown; media_id?: unknown } | null | undefined
  const id = count(resp?.img_id ?? resp?.media_id)
  if (id === undefined || id <= 0)
    throw new MediaError('素材上传失败，未提交生成：接口没有返回素材编号')
  return id
}

/** 查询结果的计量；`credits` 是任务消耗的积分，按官方参考换算记为美元金额。 */
function taskUsage(resp: Record<string, unknown>): MediaUsage {
  const credits = count(resp.credits)
  return defined<MediaUsage>({
    seconds: count(resp.duration),
    resolution:
      typeof resp.quality === 'string' && resp.quality ? resp.quality.toLowerCase() : undefined,
    audio: typeof resp.has_audio === 'boolean' ? resp.has_audio : undefined,
    billed:
      credits === undefined ? undefined : { amount: credits / CREDITS_PER_USD, currency: 'USD' },
  })
}

export class PixVerseVideosAdapter implements MediaAdapter {
  readonly kind = 'pixverse_videos' as const

  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {}

  async run(req: MediaRequest, opts: MediaRunOptions): Promise<MediaResult> {
    const { signal } = opts
    const base = baseOf(this.profile)
    let taskId = opts.resumeTaskId
    if (!taskId) {
      const model = this.spec.apiModel ?? this.profile.model
      const params: Record<string, unknown> = { ...req.params }
      for (const p of this.spec.params) {
        if (!REQUIRED.includes(p.name) || params[p.name] !== undefined) continue
        if (p.operations && !p.operations.includes(req.operation)) continue
        const value = resolveMediaParam(p, req.operation, params).default
        if (value !== undefined) params[p.name] = value
      }
      const common = { model, ...params, ...(req.prompt ? { prompt: req.prompt } : {}) }
      let path: string
      let payload: Record<string, unknown>
      if (req.operation === 'text_to_video') {
        path = 'video/text/generate'
        payload = common
      } else if (req.operation === 'image_to_video') {
        const frame = req.inputs.find((input) => input.role === 'first_frame')
        if (!frame) throw new MediaError('首帧生视频缺少首帧图片')
        path = 'video/img/generate'
        payload = { ...common, img_id: await uploadAsset(this.profile, frame, true, signal) }
      } else {
        path = 'video/fusion/generate'
        payload = { ...common, ...(await this.references(req.inputs, signal)) }
      }
      const submitted = await postTask(
        `${base}/openapi/v2/${path}`,
        payload,
        headers(this.profile),
        opts,
        (body) => {
          const resp = body.Resp as { video_id?: unknown } | null | undefined
          const id = resp?.video_id
          return typeof id === 'number' || (typeof id === 'string' && id) ? String(id) : undefined
        },
        upstreamOf('接口拒绝生成'),
      )
      taskId = submitted.taskId
    }
    const id = taskId
    return afterSubmit(id, signal, async () => {
      const done = await waitTask(() => this.check(base, id, signal), opts)
      return {
        files: [await download(done.url, signal)],
        ...(done.usage ? { usage: done.usage } : {}),
      }
    })
  }

  /** 参考素材上传后按类别组成 `image_references`、`video_references`、`audio_references`；`ref_name` 按类别依次编号。 */
  private async references(
    inputs: MediaInput[],
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const image_references: Record<string, unknown>[] = []
    const video_references: Record<string, unknown>[] = []
    const audio_references: Record<string, unknown>[] = []
    for (const input of inputs) {
      if (input.role === 'reference') {
        const img_id = await uploadAsset(this.profile, input, true, signal)
        image_references.push({ img_id, ref_name: `image_${image_references.length + 1}` })
      } else if (input.role === 'video') {
        const video_media_id = await uploadAsset(this.profile, input, false, signal)
        video_references.push({
          video_media_id,
          ref_name: `video_${video_references.length + 1}`,
        })
      } else if (input.role === 'audio') {
        const audio_media_id = await uploadAsset(this.profile, input, false, signal)
        audio_references.push({
          audio_media_id,
          ref_name: `audio_${audio_references.length + 1}`,
        })
      } else {
        throw new MediaError('参考生视频的素材用途不受支持')
      }
    }
    return {
      ...(image_references.length ? { image_references } : {}),
      ...(video_references.length ? { video_references } : {}),
      ...(audio_references.length ? { audio_references } : {}),
    }
  }

  private async check(base: string, taskId: string, signal: AbortSignal): Promise<TaskState> {
    const body = await getJson(
      `${base}/openapi/v2/video/result/${encodeURIComponent(taskId)}`,
      headers(this.profile),
      signal,
      { upstream: upstreamOf('接口查询') },
    )
    const resp = (body.Resp ?? {}) as Record<string, unknown>
    const status = count(resp.status)
    if (status === 1) {
      const url = resp.url
      if (typeof url === 'string' && url) return { state: 'done', url, usage: taskUsage(resp) }
      throw new MediaError('任务成功但没有返回视频地址')
    }
    if (status === 5) return pendingTask('processing', ['processing'])
    if (status === 7) return { state: 'failed', message: '内容审核未通过' }
    if (status === 8) return { state: 'failed', message: '生成失败' }
    throw new MediaError(
      `无法确认远端任务状态：${status === undefined ? '接口未返回状态' : String(status)}`,
    )
  }
}
