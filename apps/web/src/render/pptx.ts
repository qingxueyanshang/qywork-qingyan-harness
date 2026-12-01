/**
 * pptx 的逐页渲染：每张幻灯片绘制为宽度不超过 `MAX_WIDTH` 的页面图。
 * 字体：主机字体按文件中的字体名取得；主机没有的字体取文件中的嵌入字体；缺少字体与缺少字形时使用宋体，与预览相同。
 */

import { decodePicture, type PaintPicture } from '@qywork/ooxml/drawingml'
import {
  fieldDate,
  paintSlide,
  parsePptx,
  presentationFonts,
  readEmbeddedFonts,
  readImages,
  readSlideFace,
  type SlideContext,
  type SlideFace,
  SlideFontSet,
  slideImages,
} from '@qywork/ooxml/pptx'
import { pptxBoundary } from '../components/office/boundary.ts'
import { hostFamilies, hostFont, register } from './fonts.ts'
import {
  boundaryList,
  createCanvas,
  type DocSummary,
  DPI,
  decoder,
  type Emit,
  pageCanvas,
} from './page.ts'

const FALLBACK = '宋体'
const EMU_PER_INCH = 914400
const EMU_PER_PX = 9525
/** 页面图的最大宽度（像素）：16:9 按 200 dpi 约为 2667，限制在该上限以内。 */
const MAX_WIDTH = 2400

export async function renderPptx(bytes: Uint8Array<ArrayBuffer>, emit: Emit): Promise<DocSummary> {
  const parsed = await parsePptx(bytes)
  if (!parsed.ok) throw new Error(`无法解析：${parsed.failure.kind}`)
  const presentation = parsed.value
  const families = await hostFamilies()
  const loaded = new Map<string, SlideFace[]>()
  for (const name of new Set([...presentationFonts(presentation, families), FALLBACK])) {
    const faces: SlideFace[] = []
    for (const f of await hostFont(name)) {
      const face = readSlideFace(f.bytes, name, f.bold, f.italic)
      if (face !== null) faces.push(face)
    }
    loaded.set(name, faces)
  }
  const missing = presentation.embeddedFonts.filter((f) => !loaded.get(f.typeface)?.length)
  for (const f of (await readEmbeddedFonts(bytes, missing)).fonts) {
    if (!(await register(f.typeface, f.bytes.slice(), f.bold, f.italic))) continue
    const face = readSlideFace(f.bytes, f.typeface, f.bold, f.italic)
    if (face !== null) loaded.set(f.typeface, [...(loaded.get(f.typeface) ?? []), face])
  }
  const fonts = SlideFontSet.of(loaded, [FALLBACK], families)
  if (fonts === null) throw new Error('本机没有宋体，无法绘制文字')

  const width = Math.min(MAX_WIDTH, Math.round((presentation.width / EMU_PER_INCH) * DPI))
  const height = Math.round((width * presentation.height) / presentation.width)
  const scale = width / (presentation.width / EMU_PER_PX)
  const date = fieldDate(new Date())
  for (const [i, slide] of presentation.slides.entries()) {
    const images = new Map<string, PaintPicture | null>()
    for (const [part, img] of await readImages(bytes, slideImages(slide))) {
      images.set(part, await decodePicture(img.bytes.slice(), img.contentType, decoder))
    }
    const { canvas, ctx } = pageCanvas(width, height)
    paintSlide(
      ctx as unknown as SlideContext,
      presentation,
      slide,
      { fonts, image: (part) => images.get(part) ?? null, createCanvas, clearType: null, date },
      scale,
    )
    const n = String(i + 1)
    if (!(await emit({ key: n, label: `第 ${n} 页`, range: null, canvas }))) break
  }
  return { sheets: null, unsupported: boundaryList(pptxBoundary(presentation.unsupported)) }
}
