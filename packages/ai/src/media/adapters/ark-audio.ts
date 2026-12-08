/** 方舟音频生成同步返回下载地址；响应中的 id 不是可轮询的任务号。 */
import type { MediaModelSpec } from '../catalog.ts'
import { count, download, postJson } from '../http.ts'
import { failureDetail } from '../task.ts'
import {
  type MediaAdapter,
  MediaError,
  type MediaProfile,
  type MediaRequest,
  type MediaResult,
  type MediaRunOptions,
} from '../types.ts'
import { arkVideoContent } from './ark-videos.ts'

export class ArkAudioAdapter implements MediaAdapter {
  readonly kind = 'ark_audio' as const

  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {}

  async run(req: MediaRequest, { signal }: MediaRunOptions): Promise<MediaResult> {
    const base =
      this.profile.baseUrl?.trim().replace(/\/+$/, '') || 'https://ark.cn-beijing.volces.com/api/v3'
    const { output_format, watermark, ...audioConfig } = req.params
    const body = await postJson(
      `${base}/contents/generations`,
      {
        model: this.profile.model,
        content: arkVideoContent(req),
        output_format,
        watermark,
        ...(Object.keys(audioConfig).length ? { audio_config: audioConfig } : {}),
      },
      { authorization: `Bearer ${this.profile.apiKey}`, ...this.profile.headers },
      signal,
      { upstream: { vendor: 'volcengine' } },
    )
    const error = body.error as { code?: unknown; message?: unknown } | undefined
    if (error) throw new MediaError(failureDetail(error.code, error.message, '音频生成失败'))
    const content = body.content as { audios?: { url?: unknown }[] } | undefined
    const url = content?.audios?.[0]?.url
    if (typeof url !== 'string' || !url) throw new MediaError('接口没有返回音频地址')
    const ms = count((body.usage as { duration_ms?: unknown } | undefined)?.duration_ms)
    return {
      files: [await download(url, signal)],
      ...(ms === undefined ? {} : { usage: { seconds: ms / 1000 } }),
    }
  }
}
