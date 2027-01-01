/**
 * xlsx 的逐页渲染：可见工作表按已用区域（含值或样式的单元格与图片、形状、图表）分页，先向下、再向右，
 * 每页不超过 `PAGE_WIDTH` × `PAGE_HEIGHT`（工作表像素，100% 显示比例），按 `DPI / 96` 放大绘制。
 * 分页按页面大小划分，不读取打印区域与分页符：自研引擎不实现打印排版。图表工作表为一页，区域为图表区。
 * 隐藏的工作表不渲染，在清单中标为隐藏。字体与预览相同：缺少的字体按替代规则取得（`substituteFont`）。
 */

import { decodePicture } from '@qywork/ooxml/drawingml'
import {
  anchorRect,
  colName,
  createScene,
  FontSet,
  fallbackFonts,
  type LoadedFace,
  loadFace,
  type PageScene,
  type PaintContext,
  type PaintRegion,
  paintRegion,
  parseXlsx,
  type SheetScene,
  substituteFont,
} from '@qywork/ooxml/xlsx'
import { xlsxBoundary } from '../components/office/boundary.ts'
import { hostFamilies, hostFont } from './fonts.ts'
import {
  boundaryList,
  createCanvas,
  type DocSummary,
  DPI,
  decoder,
  type Emit,
  pageCanvas,
  type SheetOut,
} from './page.ts'

/** 每页的最大尺寸（工作表像素）：放大到 200 dpi 后约为 2400 × 3300 像素。 */
const PAGE_WIDTH = 1150
const PAGE_HEIGHT = 1580
const SCALE = DPI / 96

async function loadFonts(names: readonly string[]): Promise<LoadedFace[]> {
  const out: LoadedFace[] = []
  const missing: string[] = []
  for (const name of names) {
    const found = await hostFont(name)
    if (!found.length) missing.push(name)
    for (const f of found) out.push(loadFace(f.bytes, name))
  }
  for (const name of new Set(missing.map(substituteFont))) {
    if (names.includes(name)) continue
    for (const f of await hostFont(name)) out.push(loadFace(f.bytes, name))
  }
  return out
}

/** 区域端点所在的单元格；区域右缘、下缘落在网格线上时取前一格。 */
function cellRange(scene: SheetScene, r: PaintRegion): string {
  const { cols, rows } = scene.geometry
  const c0 = cols.indexAt(r.x)
  const r0 = rows.indexAt(r.y)
  const c1 = Math.max(c0, cols.indexAt(r.x + r.width - 0.5))
  const r1 = Math.max(r0, rows.indexAt(r.y + r.height - 0.5))
  return `${colName(c0)}${r0 + 1}:${colName(c1)}${r1 + 1}`
}

/** 工作表的已用区域（工作表像素）：单元格与绘图对象所占范围的并集；空表为 null。 */
function usedExtent(scene: SheetScene): { width: number; height: number } | null {
  const { cols, rows } = scene.geometry
  const sheet = scene.sheet
  let width = sheet.maxCol >= 0 ? cols.offset(sheet.maxCol + 1) : 0
  let height = sheet.maxRow >= 0 ? rows.offset(sheet.maxRow + 1) : 0
  for (const d of scene.drawings) {
    const rect =
      d.kind === 'chart'
        ? d.rect
        : d.kind === 'shape'
          ? d.shape.bounds
          : anchorRect(scene.geometry, sheet.images[d.index]!.anchor)
    width = Math.max(width, rect.x + rect.width)
    height = Math.max(height, rect.y + rect.height)
  }
  return width > 0 && height > 0 ? { width, height } : null
}

/** 把 [0, total) 按网格线切成每段不超过 `limit` 的区间；单个单元格超过 `limit` 时独占一段。 */
function cuts(total: number, limit: number, at: (x: number) => number): [number, number][] {
  const out: [number, number][] = []
  let start = 0
  while (start < total) {
    let end = Math.min(total, start + limit)
    if (end < total) {
      // 回退至所在单元格的起点，使一页不在单元格中间截断；回退后与起点重合时该单元格宽于 limit，此时按 limit 截断。
      const snapped = at(end)
      if (snapped > start) end = snapped
    }
    out.push([start, end])
    start = end
  }
  return out
}

function regions(scene: PageScene): PaintRegion[] {
  if (scene.kind === 'chartsheet') {
    const rect = scene.charts[0]?.rect
    return rect ? [{ x: rect.x, y: rect.y, width: rect.width, height: rect.height }] : []
  }
  const used = usedExtent(scene)
  if (!used) return []
  const { cols, rows } = scene.geometry
  const xs = cuts(used.width, PAGE_WIDTH, (x) => cols.offset(cols.indexAt(x)))
  const ys = cuts(used.height, PAGE_HEIGHT, (y) => rows.offset(rows.indexAt(y)))
  const out: PaintRegion[] = []
  for (const [x0, x1] of xs) {
    for (const [y0, y1] of ys) out.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 })
  }
  return out
}

export async function renderXlsx(bytes: Uint8Array<ArrayBuffer>, emit: Emit): Promise<DocSummary> {
  const parsed = await parseXlsx(bytes)
  if (!parsed.ok) throw new Error(`无法解析：${parsed.failure.kind}`)
  const workbook = parsed.value
  const fallbacks = fallbackFonts(workbook, await hostFamilies())
  const faces = await loadFonts([...new Set([...workbook.fontNames, ...fallbacks])])
  if (!faces.length) throw new Error('主机上没有可用于排版的字体')
  const fonts = new FontSet(faces, fallbacks)
  const missingFonts = workbook.fontNames.filter((name) => !faces.some((f) => f.family === name))
  const sheets: SheetOut[] = []
  const notes: string[] = []
  for (const sheet of workbook.sheets) {
    if (sheet.state !== 'visible') {
      sheets.push({ name: sheet.name, pages: 0, ranges: null, hidden: true })
      continue
    }
    const scene = createScene(workbook, sheet, fonts)
    const images =
      sheet.kind === 'worksheet'
        ? await Promise.all(
            sheet.images.map((img) => decodePicture(img.bytes.slice(), img.contentType, decoder)),
          )
        : []
    const pages = regions(scene)
    const ranges: string[] = []
    for (const [i, region] of pages.entries()) {
      const { canvas, ctx } = pageCanvas((region.width + 1) * SCALE, (region.height + 1) * SCALE)
      ctx.scale(SCALE, SCALE)
      paintRegion(ctx as unknown as PaintContext, scene, region, {
        images,
        createCanvas,
        clearType: null,
      })
      const range = scene.kind === 'worksheet' ? cellRange(scene, region) : null
      if (range) ranges.push(range)
      const n = i + 1
      const key = `${sheet.name}:${n}`
      const label = `${sheet.name} 第 ${n} 页${range ? `（${range}）` : ''}`
      if (!(await emit({ key, label, range, canvas })))
        return { sheets: null, unsupported: null, missingFonts }
    }
    sheets.push({
      name: sheet.name,
      pages: pages.length,
      ranges: scene.kind === 'worksheet' ? ranges : null,
    })
    const undecoded = images.filter((im) => im === null).length
    const note = xlsxBoundary(workbook.unsupported, sheet.unsupported, undecoded)
    if (note) notes.push(`${sheet.name}：${boundaryList(note)}`)
  }
  return { sheets, unsupported: notes.length ? notes.join('；') : null, missingFonts }
}
