/**
 * 请求装配时替换原图的缩略图（`request.ts` 的 `materialize`），以及请求体超限后
 * 按原尺寸重新压缩的图片。
 *
 * 实测（2026-10，photon 0.3.4）：1568×882 的幻灯片页缩小到长边 768、JPEG(75) 为 45–85 KB，
 * 40 张平均约 55 KB，标题与正文仍可辨认。同一输入两次生成的字节相同。
 */
import { createHash } from 'node:crypto'
import { THUMBNAIL_EDGE } from '@qywork/ai'

/**
 * 缩略图像素尺寸未知时每张缩略图的后备估算字节数，原图更小时按原图计。
 *
 * 已知尺寸时由 `request.ts` 的 `thumbnailBlockBytes` 按缩略图像素与实测密度估算。
 * 这是估算值：实际字节在解码之后才能得到，而装配时同步计算，且必须只依赖消息序列。
 */
export const THUMBNAIL_BYTES = 64 * 1024

const THUMBNAIL_QUALITY = 75

const RECOMPRESS_QUALITY = 85

/** 进程内缓存的缩略图数。 */
const CACHE_LIMIT = 128

/** 进程内缓存的重新压缩结果数。按单张约 0.5 MB 计，常驻内存约 128 MB；与缩略图缓存分开。 */
const RECOMPRESS_CACHE_LIMIT = 256

const cache = new Map<string, { data: string; mime: string }>()

const recompressCache = new Map<string, { data: string; mime: string }>()

/** 解码图片。动态 import：photon 包含 2.2 MB 的 wasm，没有缩略图或重新压缩的会话不加载。 */
async function decode(bytes: Uint8Array) {
  const photon = await import('@silvia-odwyer/photon-node')
  return { photon, img: photon.PhotonImage.new_from_byteslice(bytes) }
}

/** 像素是否全部不透明。 */
function opaqueOf(pixels: Uint8Array): boolean {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! < 255) return false
  }
  return true
}

/**
 * 生成图片的缩略图，返回 base64 与 MIME 类型；无法解码时返回 null。
 *
 * 输出必须逐字稳定：缩略图位于缓存断点之前，每次构造请求都重新物化。缓存按原图内容的哈希索引，
 * 不按正文库 id 索引：附件图片没有 id。有透明像素时输出 PNG，JPEG 没有透明通道；
 * 编码结果不小于原图时返回原图。
 */
export async function thumbnailOf(
  bytes: Uint8Array,
  mime: string,
): Promise<{ data: string; mime: string } | null> {
  const key = createHash('sha1').update(bytes).digest('hex')
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  let out: { data: string; mime: string }
  try {
    const { photon, img } = await decode(bytes)
    const width = img.get_width()
    const height = img.get_height()
    const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(width, height))
    const small =
      scale < 1
        ? photon.resize(
            img,
            Math.max(1, Math.round(width * scale)),
            Math.max(1, Math.round(height * scale)),
            photon.SamplingFilter.Lanczos3,
          )
        : img
    const opaque = opaqueOf(small.get_raw_pixels())
    const encoded = opaque
      ? { bytes: small.get_bytes_jpeg(THUMBNAIL_QUALITY), mime: 'image/jpeg' }
      : { bytes: small.get_bytes(), mime: 'image/png' }
    const best = encoded.bytes.length < bytes.length ? encoded : { bytes, mime }
    out = { data: Buffer.from(best.bytes).toString('base64'), mime: best.mime }
  } catch {
    return null
  }
  cache.set(key, out)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  return out
}

/**
 * 按原尺寸重新压缩图片，返回 base64 与 MIME 类型；无法解码时返回 null。
 *
 * 输出必须逐字稳定：请求体超限后的恢复在每次重发前重新调用。不透明图片编码为 JPEG(85)；
 * 有透明像素的图像不转 JPEG，编码结果不小于原图时也返回原图，两者均沿用输入的 MIME 类型。
 * 缓存按原图内容的哈希索引，与缩略图缓存分开。
 */
export async function recompressedOf(
  bytes: Uint8Array,
  mime: string,
): Promise<{ data: string; mime: string } | null> {
  const key = createHash('sha1').update(bytes).digest('hex')
  const hit = recompressCache.get(key)
  if (hit) {
    recompressCache.delete(key)
    recompressCache.set(key, hit)
    return hit
  }
  let out: { data: string; mime: string }
  try {
    const { img } = await decode(bytes)
    const jpeg = opaqueOf(img.get_raw_pixels()) ? img.get_bytes_jpeg(RECOMPRESS_QUALITY) : null
    const best =
      jpeg && jpeg.length < bytes.length ? { bytes: jpeg, mime: 'image/jpeg' } : { bytes, mime }
    out = { data: Buffer.from(best.bytes).toString('base64'), mime: best.mime }
  } catch {
    return null
  }
  recompressCache.set(key, out)
  if (recompressCache.size > RECOMPRESS_CACHE_LIMIT) {
    recompressCache.delete(recompressCache.keys().next().value!)
  }
  return out
}
