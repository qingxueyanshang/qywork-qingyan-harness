/** 安卓逐页解码渲染队列交回的 PNG，压缩期间接受取消。 */
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import { opaqueRgb, type PdfImage, packImagePdf } from './mobile-pdf-data.ts'
import type { RenderedPage } from './render-port.ts'

const compress = promisify(deflate)

export async function imagePdf(
  pages: readonly RenderedPage[],
  slide: { width: number; height: number } | null,
  signal: AbortSignal,
) {
  const { PhotonImage } = await import('@silvia-odwyer/photon-node')
  const images: PdfImage[] = []
  for (const { width, height, png } of pages) {
    signal.throwIfAborted()
    const image = PhotonImage.new_from_byteslice(png)
    let pixels: Uint8Array
    try {
      pixels = image.get_raw_pixels()
    } finally {
      image.free()
    }
    const data = await compress(opaqueRgb(pixels, width, height))
    signal.throwIfAborted()
    images.push({ width, height, data })
  }
  return packImagePdf(images, slide)
}
