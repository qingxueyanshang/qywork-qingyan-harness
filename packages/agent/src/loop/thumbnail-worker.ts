/** 请求图片的编解码只在计算线程执行。每次处理后立即释放原图与缩略图的像素。 */
import { parentPort } from 'node:worker_threads'
import { PhotonImage, resize, SamplingFilter } from '@silvia-odwyer/photon-node'

export interface ImageJob {
  key: string
  bytes: Uint8Array
  mime: string
  /** 零表示保持原尺寸重新压缩。 */
  edge: number
}

export interface EncodedImage {
  data: string
  mime: string
}

export interface ImageReply {
  key: string
  result: EncodedImage | null
}

function opaqueOf(pixels: Uint8Array): boolean {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! < 255) return false
  }
  return true
}

function encode({ bytes, mime, edge }: ImageJob): EncodedImage | null {
  let original: PhotonImage | undefined
  let small: PhotonImage | undefined
  try {
    original = PhotonImage.new_from_byteslice(bytes)
    const width = original.get_width()
    const height = original.get_height()
    if (edge && Math.max(width, height) > edge) {
      const scale = edge / Math.max(width, height)
      small = resize(
        original,
        Math.max(1, Math.round(width * scale)),
        Math.max(1, Math.round(height * scale)),
        SamplingFilter.Lanczos3,
      )
    }
    const image = small ?? original
    const opaque = opaqueOf(image.get_raw_pixels())
    const encoded = opaque ? image.get_bytes_jpeg(edge ? 75 : 85) : edge ? image.get_bytes() : null
    // 原尺寸重压以实际发送的 base64 长度判定是否节省；长度相同时缓存原文。
    const unit = edge ? 1 : 3
    if (encoded && Math.ceil(encoded.length / unit) < Math.ceil(bytes.length / unit)) {
      return {
        data: Buffer.from(encoded).toString('base64'),
        mime: opaque ? 'image/jpeg' : 'image/png',
      }
    }
    return { data: Buffer.from(bytes).toString('base64'), mime }
  } catch {
    return null
  } finally {
    small?.free()
    original?.free()
  }
}

parentPort!.on('message', (job: ImageJob) => {
  parentPort!.postMessage({ key: job.key, result: encode(job) } satisfies ImageReply)
})
