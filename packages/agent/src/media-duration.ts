/**
 * 工作区中媒体文件的播放时长（秒）。视频取 ISO 容器 `mvhd` 中的时长（`movieMetadataOfFile`），音频按文件头与帧头计算
 * （`audioDurationOf`）。画布的生成结果、时间线片段的校验与生成工具的回执共用此函数，不另行解析。
 * 不是这两类文件、无法识别或读取失败时返回 null，调用方不显示时长。
 */

import { readFileSync, statSync } from 'node:fs'
import type { AudioMeta } from '@qywork/ai'
import { audioDurationOf, mimeOf } from '@qywork/core'
import { movieMetadataOfFile } from './video-meta.ts'

const VIDEO_RE = /\.(mp4|mov|m4v)$/i
const cache = new Map<string, AudioMeta>()
/** MP3 与 AAC 逐帧累加，须读入整个文件；超过该大小不读取。语音与配乐远小于此值。 */
const MAX_AUDIO = 64 * 1024 * 1024

export function mediaDurationOfFile(abs: string): number | null {
  try {
    if (VIDEO_RE.test(abs)) return movieMetadataOfFile(abs)?.duration ?? null
    return audioMetaOf(abs)?.seconds ?? null
  } catch {
    return null
  }
}

/** 历史消息反复投影时只复用同一文件版本的时长，不缓存音频字节。 */
export function audioMetaOf(abs: string): AudioMeta | null {
  try {
    const info = statSync(abs)
    if (!info.isFile()) return null
    const key = `${abs}|${info.mtimeMs}|${info.size}`
    const hit = cache.get(key)
    if (hit) return hit
    const mime = mimeOf(abs)
    let seconds: number | null = null
    if (mime === 'audio/mp4') seconds = movieMetadataOfFile(abs)?.duration ?? null
    else if (mime.startsWith('audio/') && mime !== 'audio/pcm' && info.size <= MAX_AUDIO) {
      seconds = audioDurationOf(readFileSync(abs))
    }
    const meta = { bytes: info.size, seconds }
    if (cache.size >= 256) cache.delete(cache.keys().next().value!)
    cache.set(key, meta)
    return meta
  } catch {
    return null
  }
}
