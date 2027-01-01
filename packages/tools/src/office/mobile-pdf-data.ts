/** 移动端共用的图像型 PDF。只写入各页实际渲染的无损 RGB 数据，不另排文字。 */
export interface PdfImage {
  width: number
  height: number
  data: Uint8Array
}

/** 仅处理不透明的白底画布。传入解码副本，移除 Alpha 通道时不另分配整页内存。 */
export function opaqueRgb<T extends ArrayBufferLike>(
  pixels: Uint8Array<T>,
  width: number,
  height: number,
) {
  if (pixels.length !== width * height * 4) throw new Error('页面图像尺寸不符')
  let n = 0
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] !== 255) throw new Error('渲染页含透明像素，无法无损导出 PDF')
    pixels[n++] = pixels[i]!
    pixels[n++] = pixels[i + 1]!
    pixels[n++] = pixels[i + 2]!
  }
  return pixels.subarray(0, n)
}

/** 幻灯片受渲染宽度上限约束，纸张尺寸直接用文稿中的磅数；其余页面按渲染器的 200 dpi 换算。 */
export function packImagePdf(
  pages: readonly PdfImage[],
  slide: { width: number; height: number } | null,
) {
  if (!pages.length) throw new Error('没有可导出的页面')
  const parts: Uint8Array[] = []
  const offsets = [0]
  const encoder = new TextEncoder()
  let size = 0
  const append = (value: string | Uint8Array) => {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value
    parts.push(bytes)
    size += bytes.length
  }
  const object = (fields: string, stream?: Uint8Array) => {
    const id = offsets.length
    offsets.push(size)
    append(`${id} 0 obj\n<< ${fields}`)
    if (stream) {
      append(` /Length ${stream.length} >>\nstream\n`)
      append(stream)
      append('\nendstream')
    } else append(' >>')
    append('\nendobj\n')
  }
  append('%PDF-1.4\n%')
  append(Uint8Array.of(0xe2, 0xe3, 0xcf, 0xd3, 10))
  object('/Type /Catalog /Pages 2 0 R')
  // 每页依次写入页面、图像和绘制指令三个对象，交叉引用按实际字节位置记录。
  const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')
  object(`/Type /Pages /Count ${pages.length} /Kids [${kids}]`)
  for (const page of pages) {
    const width = slide?.width ?? (page.width * 72) / 200
    const height = slide?.height ?? (page.height * 72) / 200
    if (width > 14400 || height > 14400 || width < 1 || height < 1)
      throw new Error('页面尺寸超出 PDF 支持的范围')
    const w = width.toFixed(4),
      h = height.toFixed(4)
    const id = offsets.length
    object(
      `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R`,
    )
    object(
      `/Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
      page.data,
    )
    object('', encoder.encode(`q\n${w} 0 0 ${h} 0 0 cm\n/Im Do\nQ`))
  }
  const xref = size
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`)
  for (const pos of offsets.slice(1)) append(`${String(pos).padStart(10, '0')} 00000 n \n`)
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  const output = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    output.set(part, at)
    at += part.length
  }
  return output
}
