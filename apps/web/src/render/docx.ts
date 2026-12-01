/**
 * docx 的逐页渲染：按自研引擎的分页绘制每一页，每磅 `DPI / 72` 像素。
 * 字体与预览相同：主机字体按文档用到的字体名取得，缺少字体与缺少字形时的字体为 `fallbackFont`，都没有时取文档字体中
 * 主机已有的第一个；文档的嵌入字体以新的族名注册，
 * 排版时以其家族名引用，绘制时换算为注册的族名。
 */

import {
  type DocxFace,
  DocxFonts,
  documentFonts,
  embeddedFaces,
  type FaceRef,
  layoutPages,
  loadDocxFace,
  type PageContext,
  paintPage,
  parseDocx,
  requiredFonts,
} from '@qywork/ooxml/docx'
import { decodePicture } from '@qywork/ooxml/drawingml'
import { fallbackFont } from '@qywork/ooxml/text'
import { docxBoundary } from '../components/office/boundary.ts'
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

/** 嵌入字体族名的序号，使每次注册的族名不同。 */
let embeddedSerial = 0

export async function renderDocx(bytes: Uint8Array<ArrayBuffer>, emit: Emit): Promise<DocSummary> {
  const parsed = await parseDocx(bytes)
  if (!parsed.ok) throw new Error(`无法解析：${parsed.failure.kind}`)
  const doc = parsed.value
  const host = await hostFamilies()
  const faces: DocxFace[] = []
  const preferred = fallbackFont(host)
  const candidates = [
    ...new Set([...(preferred === null ? [] : [preferred]), ...requiredFonts(doc, host)]),
  ]
  for (const name of candidates) {
    for (const f of await hostFont(name)) faces.push(loadDocxFace(f.bytes, name))
  }
  const fallback = candidates.find((name) => faces.some((f) => f.family === name))
  if (fallback === undefined) throw new Error('主机上没有可用于排版的字体')
  const embedded = new Map<string, string>()
  for (const f of embeddedFaces(doc, host)) {
    const family = embedded.get(f.family) ?? `${f.family} ${++embeddedSerial}`
    if (!(await register(family, f.bytes.slice(), f.bold, f.italic))) continue
    embedded.set(f.family, family)
    faces.push(loadDocxFace(f.bytes, f.family))
  }
  const fonts = new DocxFonts(faces, fallback)
  const { pages } = layoutPages(doc, fonts, host)
  const images = await Promise.all(
    pages.images.map((im) => decodePicture(im.bytes, im.contentType, decoder)),
  )
  const names = new Map([...embedded].map(([name, family]) => [family, name]))
  const css = (ref: FaceRef): FaceRef => {
    const family = embedded.get(ref.family)
    return family === undefined ? ref : { ...ref, family }
  }
  const scale = DPI / 72
  for (const [i, page] of pages.pages.entries()) {
    const { canvas, ctx } = pageCanvas(page.width * scale, page.height * scale)
    paintPage(
      ctx as unknown as PageContext,
      page,
      {
        faces: pages.faces.map(css),
        draw: (ref) => fonts.draw({ ...ref, family: names.get(ref.family) ?? ref.family }),
      },
      {
        images,
        parts: pages.images.map((im) => im.part),
        createCanvas,
      },
      scale,
      null,
    )
    const n = String(i + 1)
    if (!(await emit({ key: n, label: `第 ${n} 页`, range: null, canvas }))) break
  }
  const hiddenMath = pages.pages.reduce((n, p) => n + p.hiddenMath, 0)
  return {
    sheets: null,
    unsupported: boundaryList(docxBoundary(doc.unsupported, hiddenMath)),
    // 嵌入字体以文档中的字体名读入 `faces`，与主机字体一同计为已有。
    missingFonts: documentFonts(doc).filter((name) => !faces.some((f) => f.family === name)),
  }
}
