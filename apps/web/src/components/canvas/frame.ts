/**
 * 界面取帧与导出 PNG 在浏览器中执行。远程画布的静态预览优先用电脑解码，避免在手机上同时创建多个播放器。
 *
 * 视频元素必须设置 `crossOrigin = 'anonymous'`：服务端对 `/api/` 允许任意源（CORS `*`），
 * 绘制到 `<canvas>` 后画布不被污染，`toBlob` 才能导出；不设置时画布被跨源污染，导出直接抛错。
 */

import { frameFileUrl, scaledFileUrl } from '../../lib/client.ts'

/** 视频卡片的封面时刻（秒）：第 0 秒常为黑帧。 */
export const POSTER_AT = 0.1

/**
 * 截取的时刻：限定在 `[0, duration - 1/30]` 秒。定位到恰好 `duration` 时常无法解码出画面或得到黑帧。
 */
export function frameTime(at: number, duration: number): number {
  return Math.min(Math.max(0, at), Math.max(0, duration - 1 / 30))
}

function once(target: HTMLVideoElement, event: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const finish = (e: Event) => {
      target.removeEventListener(event, finish)
      target.removeEventListener('error', finish)
      signal?.removeEventListener('abort', finish)
      if (e.type === event) resolve()
      else reject(signal?.reason ?? new Error('视频加载失败'))
    }
    target.addEventListener(event, finish)
    target.addEventListener('error', finish)
    signal?.addEventListener('abort', finish)
  })
}

/** MP4 与 MOV 仅载入服务端裁出的帧片段。WebM 与 MKV 没有对应的样本表，由浏览器按需读取。 */
export function seekPreview(src: string, at: number, signal?: AbortSignal) {
  const path = new URL(src, location.href).searchParams.get('path') ?? ''
  // 部分解码器不能输出仅含一个样本的首帧。入点在封面之前时复用封面片段，仍按实际入点定位。
  const url = /\.(webm|mkv)$/i.test(path) ? src : frameFileUrl(src, Math.max(POSTER_AT, at))
  return seekVideo(url, at, signal)
}

// 电脑缺少视频解码库时，远程页面一次只借用一个解码器。实际播放和用户主动取帧不排队。
let decoderFree = Promise.resolve()

/** 静态预览与时间线缩略图共用。使用结束必须释放位图或视频及其解码名额。 */
export async function previewFrame(src: string, at: number, edge: number, signal?: AbortSignal) {
  let unlock: (() => void) | undefined
  if (window.parent !== window || matchMedia('(pointer: coarse)').matches) {
    const url = scaledFileUrl(frameFileUrl(src, at), Math.max(1, edge))
    const res = await fetch(url, signal ? { signal } : {})
    if (!res.ok) throw new Error(`视频预览读取失败：${res.status}`)
    if (res.status !== 204) {
      const blob = await res.blob()
      signal?.throwIfAborted()
      const source = await createImageBitmap(blob)
      return {
        source,
        width: source.width,
        height: source.height,
        duration: Number(res.headers.get('x-video-duration')),
        release: () => source.close(),
      }
    }
    const previous = decoderFree
    decoderFree = new Promise<void>((resolve) => {
      unlock = resolve
    })
    await previous
  }
  try {
    const video = await seekPreview(src, at, signal)
    return {
      source: video,
      width: video.videoWidth,
      height: video.videoHeight,
      duration: video.duration,
      release: () => {
        releaseVideo(video)
        unlock?.()
      },
    }
  } catch (error) {
    unlock?.()
    throw error
  }
}

/**
 * 载入视频并定位到指定时刻，返回停在该帧上的视频元素。
 * 使用后必须调用 `releaseVideo`：不释放时解码器一直被占用。
 */
async function seekVideo(src: string, at: number, signal?: AbortSignal): Promise<HTMLVideoElement> {
  signal?.throwIfAborted()
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.muted = true
  video.preload = 'auto'
  video.src = src
  try {
    await once(video, 'loadedmetadata', signal)
    await seekTo(video, at, signal)
    return video
  } catch (e) {
    releaseVideo(video)
    throw e
  }
}

/**
 * 定位到指定时刻，等到画面可绘制时才返回。
 * 不要只等待 `seeked`：解码器延后输出帧时它先于画面到达，此时 `drawImage` 绘制出空白、`createImageBitmap`
 * 报告「图像源不可用」。呈现回调必须在定位前注册：定位前后位置相同时不会再次呈现，但此时画面已存在，探测一次即可通过。
 */
async function seekTo(video: HTMLVideoElement, at: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  let presented = false
  const id = video.requestVideoFrameCallback?.(() => {
    presented = true
    video.dispatchEvent(new Event('framepresented'))
  })
  try {
    const seeked = once(video, 'seeked', signal)
    video.currentTime = frameTime(at, video.duration || 0)
    await seeked
    if (id === undefined) {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
        await once(video, 'loadeddata', signal)
    } else if (!(await drawable(video)) && !presented) await once(video, 'framepresented', signal)
    signal?.throwIfAborted()
  } finally {
    if (id !== undefined) video.cancelVideoFrameCallback(id)
  }
}

/** 当前画面是否可绘制：读取左上角 1×1 像素检测一次。 */
async function drawable(video: HTMLVideoElement): Promise<boolean> {
  try {
    const probe = await createImageBitmap(video, 0, 0, 1, 1)
    probe.close()
    return true
  } catch {
    return false
  }
}

export function releaseVideo(video: HTMLVideoElement): void {
  video.removeAttribute('src')
  video.load()
}

/** 载入视频、定位到指定时刻、绘制到画布并导出 PNG。 */
export async function captureVideoFrame(src: string, at: number): Promise<Blob> {
  const video = await seekVideo(src, at)
  const canvas = document.createElement('canvas')
  try {
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d')!.drawImage(video, 0, 0)
  } finally {
    releaseVideo(video)
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('导出图片失败'))),
      'image/png',
    ),
  )
}

/** 视频的时长（秒）与显示宽高（已按旋转转正）。无法读取的项为 0。 */
export interface VideoMeta {
  duration: number
  width: number
  height: number
}

/** 读取视频元数据，读取后即释放。 */
export async function videoMeta(src: string): Promise<VideoMeta> {
  const video = document.createElement('video')
  video.preload = 'metadata'
  video.muted = true
  video.src = src
  try {
    await once(video, 'loadedmetadata')
    return {
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      width: video.videoWidth,
      height: video.videoHeight,
    }
  } finally {
    releaseVideo(video)
  }
}

/**
 * 轨道按片段范围取帧，第一格取入点附近的画面，与视频卡共用封面。取帧工具已打开源视频，按整段逐格定位。
 * 格数按视频比例确定，格比视频窄时从画面中间截取。
 */
export async function drawFilmstrip(
  src: string,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  range?: { from: number; to: number },
): Promise<void> {
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.width || !canvas.height) return
  const first = range ? Math.min(range.from + POSTER_AT, (range.from + range.to) / 2) : 0
  const edge = Math.max(canvas.height * 2, 256)
  const full = range ? null : await seekVideo(src, 0, signal)
  let frame = full
    ? {
        source: full,
        width: full.videoWidth,
        height: full.videoHeight,
        duration: full.duration,
        release: () => releaseVideo(full),
      }
    : await previewFrame(src, first, edge, signal)
  try {
    const { width: vw, height: vh, duration } = frame
    if (!vw || !vh) return
    const from = range?.from ?? 0
    const span = (range?.to ?? duration) - from
    const count = Math.max(1, Math.ceil(canvas.width / ((canvas.height * vw) / vh)))
    const cell = canvas.width / count
    const sw = Math.min(vw, (vh * cell) / canvas.height)
    for (let i = 0; i < count && !signal.aborted; i++) {
      const at = from + ((i + 0.5) / count) * span
      if (frame.source instanceof HTMLVideoElement && frame.source.getAttribute('src') === src) {
        await seekTo(frame.source, at, signal)
      } else if (i > 0) {
        frame.release()
        frame = await previewFrame(src, at, edge, signal)
      }
      ctx.drawImage(frame.source, (vw - sw) / 2, 0, sw, vh, i * cell, 0, cell, canvas.height)
    }
  } finally {
    frame.release()
  }
}
