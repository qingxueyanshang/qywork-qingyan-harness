/**
 * 画布上的图片、视频封面与 Art 页面封面只保留按显示宽度缩小的静态预览。
 * 不要把原图直链交给 `<img>`：五十张 4K 原图的进程树内存增量约 1.5 GB。
 * 视频只解码开头一帧，不为未选中的卡片保留播放器。
 */

import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { scaledFileUrl } from '../../lib/client.ts'
import { IconArt, IconImage, IconVideo } from '../Icons.tsx'
import { artPoster } from './art.ts'
import { POSTER_AT, previewFrame } from './frame.ts'

/** 档位是 2 的幂，最小 256、最大 4096。放大越过更高一档时才重新解码，缩小时不重新解码。 */
const MIN_TIER = 256
const MAX_TIER = 4096
/** 同时解码的数量上限：每次解码期间原文件与完整画面同时占用内存。 */
const PARALLEL = 4
/** 缩放停止该时长后才按新档位解码，连续滚动滚轮时不逐档解码。 */
const SETTLE_MS = 150

export function tierOf(px: number): number {
  let t = MIN_TIER
  while (t < px && t < MAX_TIER) t *= 2
  return t
}

let active = 0
type PreviewKind = 'image' | 'video'
const waiting: Record<PreviewKind, (() => void)[]> = { image: [], video: [] }

/** 图片缩放和视频取帧共用并发上限。优先将名额交给另一类预览，避免整批大图阻塞后面的取帧。 */
export async function limited<T>(kind: PreviewKind, work: () => Promise<T>): Promise<T> {
  if (active < PARALLEL) active += 1
  else await new Promise<void>((resolve) => waiting[kind].push(resolve))
  try {
    return await work()
  } finally {
    const other = kind === 'image' ? 'video' : 'image'
    const next = waiting[other].shift() ?? waiting[kind].shift()
    if (next) next()
    else active -= 1
  }
}

/** 解码框：以设备像素计的宽高，媒体按 `object-fit: cover` 填满该框。 */
export interface DecodeBox {
  w: number
  h: number
}

/**
 * 按 cover 方式填满一个框所需的解码宽度：按宽度填满需要框宽，按高度填满需要框高按画面宽高比
 * 换算的宽度，取两者中的较大值。不要只按框宽：横图放入偏竖的框时按高度填满，只解码到框宽的
 * 位图会被放大而模糊。
 */
export function coverWidth(box: DecodeBox, natural: DecodeBox): number {
  return Math.ceil(Math.max(box.w, (box.h * natural.w) / natural.h))
}

/** 等比缩小到 `width` 宽；原画面窄于该宽度时保持原尺寸。 */
async function shrink(
  source: ImageBitmap | HTMLVideoElement,
  natural: number,
  width: number,
): Promise<ImageBitmap> {
  if (natural <= width && source instanceof ImageBitmap) return source
  return createImageBitmap(source, { resizeWidth: Math.min(width, natural), resizeQuality: 'high' })
}

/**
 * 获取图片并等比缩小到填满 `box` 所需的宽度。`url` 为工作区文件的直链：按框的长边取服务端缩小的版本（`scaledFileUrl`），
 * 远程访问时卡片不传输原图；图片与框的宽高比一致时，长边宽度不小于填满框所需的宽度。
 */
async function imageAtSize(url: string, box: DecodeBox, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const res = await fetch(scaledFileUrl(url, Math.max(box.w, box.h)), signal ? { signal } : {})
  if (!res.ok) throw new Error(`图片读取失败：${res.status}`)
  const blob = await res.blob()
  const full = await createImageBitmap(blob)
  const width = coverWidth(box, { w: full.width, h: full.height })
  const bitmap = await shrink(full, full.width, width)
  if (bitmap !== full) full.close()
  return { bitmap, jpeg: bitmap === full && blob.type === 'image/jpeg' ? blob : null }
}

export function decodeImage(url: string, box: DecodeBox): Promise<ImageBitmap> {
  return limited('image', async () => (await imageAtSize(url, box)).bitmap)
}

/** 静态图片共用节点层，避免每张图单独占一个合成层。已缩小的 JPEG 直接显示，动图只取首帧。 */
function thumbnail(url: string, box: DecodeBox, signal: AbortSignal): Promise<Blob> {
  return limited('image', async () => {
    const { bitmap, jpeg } = await imageAtSize(url, box, signal)
    try {
      signal.throwIfAborted()
      if (jpeg) return jpeg
      const surface = document.createElement('canvas')
      paint(surface, bitmap)
      return await new Promise<Blob>((resolve, reject) => {
        surface.toBlob((data) => {
          surface.width = 0
          if (data) resolve(data)
          else reject(new Error('缩略图绘制失败'))
        })
      })
    } finally {
      bitmap.close()
    }
  })
}

/**
 * 取卡片封面或时间线入点画面并等比缩小到填满 `box` 所需的宽度，同时返回时长与原画面比例。
 */
export function decodeVideo(
  url: string,
  box: DecodeBox,
  signal?: AbortSignal,
  at = POSTER_AT,
): Promise<{ bitmap: ImageBitmap; duration: number; ratio: number }> {
  return limited('video', async () => {
    signal?.throwIfAborted()
    const frame = await previewFrame(url, at, Math.max(box.w, box.h), signal)
    const { source, width, height, duration } = frame
    const ratio = width / height
    if (source instanceof ImageBitmap) return { bitmap: source, duration, ratio }
    try {
      const bitmap = await shrink(source, width, coverWidth(box, { w: width, h: height }))
      return { bitmap, duration, ratio }
    } finally {
      frame.release()
    }
  })
}

/** 取 Art 页面的封面（`artPoster`，按地址缓存）并等比缩小到填满 `box` 所需的宽度。 */
export function decodeArt(url: string, box: DecodeBox, signal?: AbortSignal): Promise<ImageBitmap> {
  return limited('image', async () => {
    signal?.throwIfAborted()
    const full = await createImageBitmap(await artPoster(url))
    const small = await shrink(full, full.width, coverWidth(box, { w: full.width, h: full.height }))
    if (small !== full) full.close()
    return small
  })
}

/** 把位图交给画布，位图随之失效。 */
export function paint(canvas: HTMLCanvasElement, bitmap: ImageBitmap): void {
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('bitmaprenderer')?.transferFromImageBitmap(bitmap)
}

/**
 * `width` / `height` 是框的设备像素宽高（CSS 尺寸 × 缩放 × `devicePixelRatio`）。档位按框的长边确定，
 * 解码宽度按填满框所需的宽度确定（`coverWidth`）。视频绘制开头一帧，时长经 `onDuration` 报告。
 * 解码失败时显示类别图标。
 */
export function Bitmap(props: {
  src: string
  width: number
  height: number
  kind?: 'image' | 'video' | 'art'
  visible?: boolean
  onDuration?: (seconds: number) => void
}) {
  let preview!: HTMLCanvasElement | HTMLImageElement
  const attach = (el: HTMLCanvasElement | HTMLImageElement) => {
    preview = el
  }
  const [failed, setFailed] = createSignal(false)
  // 地址与类别经 memo 取值：`props.src` 的取值依赖整个画布文档，不经 memo 隔离时，画布上任何一处修改都会触发重新解码。
  const src = createMemo(() => props.src)
  const kind = createMemo(() => props.kind ?? 'image')
  let painted: { url: string; tier: number; aspect: number; kind: string } | undefined
  // 宽高比单独计算并取到千分位：缩放只改变框的大小、不改变比例，解码只随档位与比例重新执行；
  // 不取整时宽高各乘缩放后再相除，末位误差会使每次缩放都重新解码。
  const aspect = createMemo(() => Math.round((props.width / props.height) * 1000) / 1000)
  const tier = createMemo(() =>
    props.visible === false ? 0 : tierOf(Math.max(props.width, props.height)),
  )
  // 只复用已绘制的档位。首次适配前的临时比例不参与解码，平移离开预加载区后释放像素缓冲。
  const clear = () => {
    if (!painted) return
    if (preview instanceof HTMLImageElement) {
      URL.revokeObjectURL(preview.src)
      preview.removeAttribute('src')
    } else {
      preview.width = 0
      preview.height = 0
    }
    painted = undefined
  }
  onCleanup(clear)
  createEffect(() => {
    const url = src()
    const long = tier()
    if (!long) return clear()
    const r = aspect()
    const box = r >= 1 ? { w: long, h: long / r } : { w: long * r, h: long }
    const k = kind()
    if (
      painted?.url === url &&
      painted.kind === k &&
      painted.tier >= long &&
      painted.aspect === r
    ) {
      setFailed(false)
      return
    }
    const abort = new AbortController()
    const timer = setTimeout(() => {
      const work =
        k === 'video'
          ? decodeVideo(url, box, abort.signal).then((r) => {
              if (!abort.signal.aborted) props.onDuration?.(r.duration)
              return r.bitmap
            })
          : k === 'art'
            ? decodeArt(url, box, abort.signal)
            : thumbnail(url, box, abort.signal)
      work.then(
        (result) => {
          if (abort.signal.aborted) {
            if (!(result instanceof Blob)) result.close()
            return
          }
          if (result instanceof Blob && preview instanceof HTMLImageElement) {
            const old = preview.src
            preview.src = URL.createObjectURL(result)
            if (old) URL.revokeObjectURL(old)
          } else if (result instanceof ImageBitmap && preview instanceof HTMLCanvasElement) {
            paint(preview, result)
          }
          painted = { url, tier: long, aspect: r, kind: k }
          setFailed(false)
        },
        () => {
          if (!abort.signal.aborted) setFailed(true)
        },
      )
    }, SETTLE_MS)
    onCleanup(() => {
      clearTimeout(timer)
      abort.abort()
    })
  })
  return (
    <>
      <Show
        when={kind() === 'image'}
        fallback={
          <canvas
            ref={attach}
            width={0}
            height={0}
            class="canvas-bitmap"
            classList={{ failed: failed() }}
          />
        }
      >
        <img
          ref={attach}
          alt=""
          draggable={false}
          class="canvas-bitmap"
          classList={{ failed: failed() }}
        />
      </Show>
      <Show when={failed()}>
        <span class="canvas-bitmap-failed">
          <Show
            when={props.kind === 'video'}
            fallback={
              <Show when={props.kind === 'art'} fallback={<IconImage size={20} />}>
                <IconArt size={20} />
              </Show>
            }
          >
            <IconVideo size={20} />
          </Show>
        </span>
      </Show>
    </>
  )
}
