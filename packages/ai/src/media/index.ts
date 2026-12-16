/**
 * 生成适配器的唯一构造入口：按 `profile.kind` 分派一次，之后调用方只使用 `MediaAdapter`。
 * 登记的协议与渠道（`extension.ts`）由解析规格时得出的构造方式构造，内置协议按下方的分派构造。
 * 具体类不导出，理由与对话适配器（`../factory.ts`）相同。
 */

import { isBuiltinMediaKind } from '@qywork/core'

import { ArkAudioAdapter } from './adapters/ark-audio.ts'
import { ArkVideosAdapter } from './adapters/ark-videos.ts'
import {
  DashScopeImagesAdapter,
  DashScopeSpeechAdapter,
  DashScopeVideosAdapter,
} from './adapters/dashscope.ts'
import { GeminiMediaAdapter, GeminiSpeechAdapter, VeoVideosAdapter } from './adapters/google.ts'
import { KlingImagesAdapter, KlingVideosAdapter } from './adapters/kling.ts'
import { MiMoSpeechAdapter } from './adapters/mimo.ts'
import {
  MiniMaxImagesAdapter,
  MiniMaxSpeechAdapter,
  MiniMaxVideosAdapter,
} from './adapters/minimax.ts'
import { OpenAIImagesAdapter } from './adapters/openai-images.ts'
import { OpenAISpeechAdapter } from './adapters/openai-speech.ts'
import { OpenAIVideosAdapter } from './adapters/openai-videos.ts'
import { PixVerseVideosAdapter } from './adapters/pixverse.ts'
import { CloudMediaAdapter } from './adapters/qywork.ts'
import { XaiImagesAdapter, XaiVideosAdapter } from './adapters/xai.ts'
import { resolveMediaModel } from './catalog.ts'
import { reportingRetries } from './http.ts'
import type { MediaAdapter, MediaProfile } from './types.ts'

/**
 * 各协议的 `run` 在此统一包装：运行期间请求的重试等待回报给 `opts.onRetry`，重试与查询失败的日志带上 `opts.logFields`，
 * 适配器不需要各自传递。
 */
export function buildMediaAdapter(profile: MediaProfile): MediaAdapter {
  const adapter = construct(profile)
  const run = adapter.run.bind(adapter)
  adapter.run = (req, opts) => reportingRetries(opts, () => run(req, opts))
  const resumeImage = adapter.resumeImage?.bind(adapter)
  if (resumeImage)
    adapter.resumeImage = (result, opts) => reportingRetries(opts, () => resumeImage(result, opts))
  return adapter
}

function construct(profile: MediaProfile): MediaAdapter {
  const { spec, adapter } = resolveMediaModel(profile.model, profile.kind, profile.spec)
  if (adapter) return adapter(profile, spec)
  if (!isBuiltinMediaKind(profile.kind)) throw new Error(`生成协议 ${profile.kind} 未登记`)
  switch (profile.kind) {
    case 'gemini_images':
    case 'gemini_videos':
      return new GeminiMediaAdapter(profile, spec)
    case 'veo_videos':
      return new VeoVideosAdapter(profile, spec)
    case 'xai_images':
      return new XaiImagesAdapter(profile, spec)
    case 'xai_videos':
      return new XaiVideosAdapter(profile, spec)
    case 'openai_images':
      return new OpenAIImagesAdapter(profile, spec)
    case 'dashscope_images':
      return new DashScopeImagesAdapter(profile, spec)
    case 'openai_videos':
      return new OpenAIVideosAdapter(profile, spec)
    case 'ark_audio':
      return new ArkAudioAdapter(profile, spec)
    case 'ark_videos':
      return new ArkVideosAdapter(profile, spec)
    case 'dashscope_videos':
      return new DashScopeVideosAdapter(profile, spec)
    case 'kling_images':
      return new KlingImagesAdapter(profile, spec)
    case 'kling_videos':
      return new KlingVideosAdapter(profile, spec)
    case 'openai_speech':
      return new OpenAISpeechAdapter(profile, spec)
    case 'dashscope_speech':
      return new DashScopeSpeechAdapter(profile, spec)
    case 'minimax_speech':
      return new MiniMaxSpeechAdapter(profile, spec)
    case 'minimax_images':
      return new MiniMaxImagesAdapter(profile, spec)
    case 'minimax_videos':
      return new MiniMaxVideosAdapter(profile, spec)
    case 'pixverse_videos':
      return new PixVerseVideosAdapter(profile, spec)
    case 'mimo_speech':
      return new MiMoSpeechAdapter(profile, spec)
    case 'gemini_speech':
      return new GeminiSpeechAdapter(profile, spec)
    case 'qywork_images':
    case 'qywork_videos':
    case 'qywork_speech':
      return new CloudMediaAdapter(profile, spec)
  }
}
