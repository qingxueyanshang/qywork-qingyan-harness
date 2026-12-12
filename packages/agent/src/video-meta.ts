/**
 * 视频文件的字节数、时长与画面尺寸。只读取容器索引，不解码画面：ISO 媒体容器（mp4 / mov / m4v）的 `moov`，
 * Matroska（mkv / webm）开头的 `Info` 与 `Tracks`。容器按文件开头的标识字节判断，不按扩展名判断。
 * 估算、投递额度与画布尺寸共用。同步读取只扫描有限数量的索引窗口，不按媒体总长度分配内存。
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { VideoMeta } from '@qywork/ai'
import { matroskaMetadataOf, mediaBoxAt, movieMetadataOf } from '@qywork/core'

/** `moov` 只存储索引，长视频也在数 MB 以内；超过此值视为异常文件，不读取。 */
const MAX_MOOV = 64 * 1024 * 1024
// 连续的小块共用一个窗口。跳过媒体数据不消耗扫描额度，块头最多读取 1 MiB。
const HEADER_WINDOW = 4096
const HEADER_WINDOWS = 256
/** Matroska 的 `Info` 与 `Tracks` 位于第一个 `Cluster` 之前，文件开头这一段足以包含它们。 */
const MATROSKA_HEAD = 1024 * 1024
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3]
const CACHE_LIMIT = 256
const cache = new Map<string, VideoMeta>()

/**
 * 在顶层逐个读取 box 头以跳过 `mdat` 等较大的 box，找到 `moov` 后整块读入并解析。`moov` 位于文件末尾时同样能找到。
 * 不是 ISO 容器或无法读取时返回 null。
 */
export function movieMetadataOfFile(abs: string): ReturnType<typeof movieMetadataOf> | null {
  let fd: number
  try {
    fd = openSync(abs, 'r')
  } catch {
    return null
  }
  try {
    return moovOf(fd, fstatSync(fd).size)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function moovOf(fd: number, total: number): ReturnType<typeof movieMetadataOf> | null {
  const head = new Uint8Array(HEADER_WINDOW)
  let start = 0
  let end = 0
  let windows = 0
  let at = 0
  while (at + 8 <= total) {
    if (at + Math.min(16, total - at) > end) {
      if (++windows > HEADER_WINDOWS) return null
      start = at
      end = start + readSync(fd, head, 0, head.length, start)
      if (end - start < Math.min(16, total - at)) return null
    }
    const box = mediaBoxAt(head, at - start, total - at)
    if (!box) return null
    if (box.type === 'moov') {
      if (box.size > MAX_MOOV) return null
      const body = new Uint8Array(box.size - box.header)
      if (readSync(fd, body, 0, body.length, at + box.header) !== body.length) return null
      return movieMetadataOf(body)
    }
    at += box.size
  }
  return null
}

function containerOf(fd: number, total: number): ReturnType<typeof movieMetadataOf> | null {
  const magic = new Uint8Array(EBML_MAGIC.length)
  readSync(fd, magic, 0, magic.length, 0)
  if (!EBML_MAGIC.every((b, i) => magic[i] === b)) return moovOf(fd, total)
  const head = new Uint8Array(Math.min(total, MATROSKA_HEAD))
  return matroskaMetadataOf(head.subarray(0, readSync(fd, head, 0, head.length, 0)))
}

/**
 * 估算用的视频信息。文件不存在时返回 null；时长不为正数或无法读取画面尺寸时对应项为 null。
 * 按路径、修改时间与大小缓存：请求装配每一步都会对历史中的视频调用本函数。
 */
export function videoMetaOf(abs: string): VideoMeta | null {
  let fd: number
  try {
    fd = openSync(abs, 'r')
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return null
    const key = `${abs}|${info.mtimeMs}|${info.size}`
    const hit = cache.get(key)
    if (hit) return hit
    let movie: ReturnType<typeof movieMetadataOf> | null = null
    try {
      movie = containerOf(fd, info.size)
    } catch {
      // 读取中途出错按无法读取处理：时长与尺寸为 null，字节数仍有效。
    }
    const meta: VideoMeta = {
      bytes: info.size,
      seconds: movie?.duration && movie.duration > 0 ? movie.duration : null,
      size: movie?.pixels ? { width: movie.pixels.w, height: movie.pixels.h } : null,
      audio: movie?.audio === true,
    }
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, meta)
    return meta
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}
