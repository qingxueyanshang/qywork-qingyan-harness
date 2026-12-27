/**
 * 交给模型之前缩小过大的图片。
 *
 * 先读取文件头，只处理确实超出上限的图片，不对读取到的每张图片重编码。实测（2026-08，photon 0.3.4）：
 * 1440×900 的网页截图为 485 KB，在上限内，重编码为 PNG 之后为 1174 KB，增大到 2.4 倍。
 * 浏览器与截图工具的 PNG 编码器优于该库，因此应原样通过。
 *
 * 具体做法：先从文件头读取宽高（数十字节，不解码），在上限内时不重编码为 PNG。
 * 唯一的例外是在上限内且超过 300 KB 的不透明 PNG：只尝试 JPEG，体积减小一半以上时才替换（`REENCODE_ABOVE_BYTES`）。
 *
 * 超出上限时才解码，输出取体积较小的编码。同一次实测：3200×2400、2764 KB 的图片缩放到长边 1568 之后，
 * PNG 为 1143 KB，JPEG(82) 为 88 KB。两者相差一个数量级，因此必须分别编码并取较小者；只输出 PNG 时压缩几乎无效。
 *
 * 1568 取自各 provider 对内联图片建议的长边；更大的图片也会被服务端缩小，
 * 本地先缩放可节省带宽与存储空间。
 */

import { type ImageSize, imageSizeOf } from '@qywork/core'

/**
 * 长边超过该值时才缩放。
 *
 * 这是图像长边上限的唯一声明。自行产生图像的工具（桌面采集）把它传给采集端，
 * 由采集端按同一数值缩放后返回：两处各设一个上限时，图像几何记录的尺寸与模型看到的
 * 尺寸会不一致。
 */
export const MAX_EDGE = 1568

/** 文件与网络图片的读取上限。10 MiB 图片经 Base64 编码后约为 13 MiB。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** JPEG 质量。82 是文字截图仍可清晰辨认且体积明显减小的取值。 */
const JPEG_QUALITY = 82

/**
 * 长边在上限内、但字节数超过本值的 PNG，再尝试一次 JPEG。
 *
 * 图片会保留在之后的每次请求中，每一步都要重新传输这些字节，第三方接口的
 * 响应头时间随请求体增大而增加。实测 1280×720 的渲染截图 PNG 为 560–670 KB，JPEG(82) 为 96–153 KB。
 * 体积减小一半以上时才替换：编码良好的 PNG 截图改用 JPEG 节省有限，还会引入压缩噪点。
 * 有透明像素时不替换：JPEG 没有透明通道，透明处会变为实色，画面与原图不符。
 */
const REENCODE_ABOVE_BYTES = 300 * 1024

/** 发送前按 `MAX_EDGE` 缩放后的宽高，长边在上限内时原样返回。`shrinkImage` 与估算附件图片共用此算式。 */
export function shrunkSize(size: ImageSize): ImageSize {
  const scale = MAX_EDGE / Math.max(size.width, size.height)
  if (scale >= 1) return size
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  }
}

/**
 * 必要时把图片缩放到长边 `MAX_EDGE`，或把在上限内的大 PNG 改为更小的 JPEG。
 *
 * 其余情况原样返回同一个引用，不重编码（见文件头的实测数据）。
 * 解码或缩放失败时同样原样返回：图片体积偏大只增加传输量，
 * 不应因此使一次 `read_file` 失败。
 */
export async function shrinkImage(
  bytes: Uint8Array,
  mime: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const size = imageSizeOf(bytes)
  if (!size) return { bytes, mime }
  if (Math.max(size.width, size.height) <= MAX_EDGE) {
    if (mime !== 'image/png' || bytes.length <= REENCODE_ABOVE_BYTES) return { bytes, mime }
    try {
      const photon = await import('@silvia-odwyer/photon-node')
      const img = photon.PhotonImage.new_from_byteslice(bytes)
      const pixels = img.get_raw_pixels()
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! < 255) return { bytes, mime }
      const jpeg = img.get_bytes_jpeg(JPEG_QUALITY)
      return jpeg.length * 2 <= bytes.length ? { bytes: jpeg, mime: 'image/jpeg' } : { bytes, mime }
    } catch {
      return { bytes, mime }
    }
  }

  try {
    // 动态 import：photon 包含 2.2 MB 的 wasm，而绝大多数会话不会遇到超出上限的图片。
    const photon = await import('@silvia-odwyer/photon-node')
    const img = photon.PhotonImage.new_from_byteslice(bytes)
    const target = shrunkSize({ width: img.get_width(), height: img.get_height() })
    const out = photon.resize(img, target.width, target.height, photon.SamplingFilter.Lanczos3)
    // 两种编码都尝试，取较小者。实测两者相差一个数量级，只输出 PNG 时压缩几乎无效。
    const png = out.get_bytes()
    const jpeg = out.get_bytes_jpeg(JPEG_QUALITY)
    const best =
      jpeg.length < png.length
        ? { bytes: jpeg, mime: 'image/jpeg' }
        : { bytes: png, mime: 'image/png' }
    return best.bytes.length < bytes.length ? best : { bytes, mime }
  } catch {
    return { bytes, mime }
  }
}

/**
 * 按宽度缩小的图片：远程访问时界面按显示尺寸取图（服务端 `/api/files/raw` 的 `w`），原图只在放大查看时传输。
 *
 * 原图不宽于 `width` 或无法解码时原样返回。缩小后不透明时取 PNG 与 JPEG 中较小者（照片类 JPEG 小一个数量级，见文件头），
 * 有透明像素时只用 PNG；结果不小于原文件时返回原文件。
 */
export async function imageAtWidth(
  bytes: Uint8Array,
  mime: string,
  width: number,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const size = imageSizeOf(bytes)
  if (!size || size.width <= width) return { bytes, mime }
  try {
    const photon = await import('@silvia-odwyer/photon-node')
    const img = photon.PhotonImage.new_from_byteslice(bytes)
    const height = Math.max(1, Math.round((img.get_height() * width) / img.get_width()))
    const out = photon.resize(img, width, height, photon.SamplingFilter.Lanczos3)
    const png = out.get_bytes()
    let best = { bytes: png, mime: 'image/png' }
    const pixels = out.get_raw_pixels()
    let opaque = true
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i]! < 255) {
        opaque = false
        break
      }
    }
    if (opaque) {
      const jpeg = out.get_bytes_jpeg(JPEG_QUALITY)
      if (jpeg.length < png.length) best = { bytes: jpeg, mime: 'image/jpeg' }
    }
    return best.bytes.length < bytes.length ? best : { bytes, mime }
  } catch {
    return { bytes, mime }
  }
}

/**
 * 图片缩小发送时附在回执或附件说明中的一句，写明原图与发送尺寸。未缩小（含只改编码）时为空。
 *
 * 模型只看到缩小后的图，不说明时它会把无法看清的细节判为「没有」：实测白字外的浅色描边
 * 在缩小图上 6 次都判为干净（见 `ZOOM_MAX`）。写明尺寸并指出 `region` 后，模型才会截取局部再判断。
 */
export function downscaleNote(
  source: ImageSize | null,
  sent: ImageSize | null,
  tool = 'read_file',
): string {
  if (!source || !sent) return ''
  if (Math.max(sent.width, sent.height) >= Math.max(source.width, source.height)) return ''
  return (
    `，原图 ${source.width}×${source.height}，缩小为 ${sent.width}×${sent.height} 发送；` +
    `细线、描边、小字无法看清时用 ${tool} 的 ${tool === 'read_file' ? 'range.region' : 'region'} 截取局部放大（填 0 到 1 的比例，不填像素）`
  )
}

/**
 * 局部放大的最大倍数。
 *
 * 缩小后的整图无法分辨细节：实测（2026-10-20，deepseek-flash，2560×1360 的 WPS 截图）缩到长边 1568 后，
 * 胶囊标签白字外一至两像素的浅色描边 6 次都判为「干净」，同一块按原尺寸截出后 6 次中 5 次找出。
 * 截取的区域通常只有数百像素，放大到长边 `MAX_EDGE` 才能充分利用模型的图像分辨率；超过 4 倍时
 * 插值只是平滑像素块，不再增加可辨认的细节。
 */
export const ZOOM_MAX = 4

/**
 * 局部图 PNG 的体积上限。截图与渲染页的局部 PNG 通常在 100–500 KB；照片类局部超过该值时
 * 改用 JPEG，避免单张局部使请求体与每一步重传的字节明显增加。
 */
const ZOOM_PNG_LIMIT = 1024 * 1024

/** 按图片宽高的比例（0 到 1）指定的区域，与 `view_office` 的 region 含义相同。 */
export interface ImageRegion {
  left: number
  top: number
  width: number
  height: number
}

export interface ZoomedImage {
  bytes: Uint8Array
  mime: string
  /** 截取范围，原图像素。 */
  box: { x: number; y: number; width: number; height: number }
  /** 原图尺寸。 */
  source: ImageSize
  /** 发送给模型的尺寸。 */
  size: ImageSize
  /** 发送尺寸与截取尺寸之比，大于 1 为放大。 */
  scale: number
}

/**
 * 按比例截取原图的一块，缩放到长边 `MAX_EDGE`（放大至多 `ZOOM_MAX` 倍）后编码。
 *
 * 从原图截取，不从已缩小的图截取：缩小时丢失的细节无法由放大恢复。
 * 局部图用 PNG，超过 `ZOOM_PNG_LIMIT` 且不透明时才改用 JPEG(90)：局部图用于查看细节，
 * JPEG 的块状噪点恰好落在待查看的细线和描边上。实测（2026-10-20，deepseek-flash）同一行胶囊标签
 * 存成 JPEG(90) 后 2 次都判为干净，原尺寸 PNG 2 次中 1 次找出浅色描边。
 * 无法解码时抛出错误，由调用方报告给模型：无法截取局部时不能改为发送整图而不加说明。
 */
export async function zoomImage(bytes: Uint8Array, region: ImageRegion): Promise<ZoomedImage> {
  const photon = await import('@silvia-odwyer/photon-node')
  const img = photon.PhotonImage.new_from_byteslice(bytes)
  const W = img.get_width()
  const H = img.get_height()
  const clamp = (v: number) => Math.min(1, Math.max(0, v))
  const x0 = Math.floor(clamp(region.left) * W)
  const y0 = Math.floor(clamp(region.top) * H)
  const x1 = Math.max(x0 + 1, Math.min(W, Math.ceil(clamp(region.left + region.width) * W)))
  const y1 = Math.max(y0 + 1, Math.min(H, Math.ceil(clamp(region.top + region.height) * H)))
  const crop = photon.crop(img, x0, y0, x1, y1)
  const cw = x1 - x0
  const ch = y1 - y0
  const scale = Math.min(ZOOM_MAX, MAX_EDGE / Math.max(cw, ch))
  const out =
    Math.abs(scale - 1) < 0.01
      ? crop
      : photon.resize(
          crop,
          Math.max(1, Math.round(cw * scale)),
          Math.max(1, Math.round(ch * scale)),
          photon.SamplingFilter.Lanczos3,
        )
  const png = out.get_bytes()
  let best = { bytes: png, mime: 'image/png' }
  if (png.length > ZOOM_PNG_LIMIT) {
    const pixels = out.get_raw_pixels()
    let opaque = true
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i]! < 255) {
        opaque = false
        break
      }
    }
    if (opaque) best = { bytes: out.get_bytes_jpeg(90), mime: 'image/jpeg' }
  }
  return {
    ...best,
    box: { x: x0, y: y0, width: cw, height: ch },
    source: { width: W, height: H },
    size: { width: out.get_width(), height: out.get_height() },
    scale: out.get_width() / cw,
  }
}
