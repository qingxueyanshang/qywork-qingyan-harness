/**
 * 演示文稿的字体：用到的字体名（调用方据此预先取得字体），以及绘制时的字体来源 `SlideFonts`
 * （排版规则见 `../../drawingml/text/fonts.ts`）。
 *
 * - 字体来源除排版度量外另带内嵌点阵与 ClearType 字形：WPS 演示的形状、表格与图表文字按 GDI 的点阵条件绘制
 *   （`slideGlyphs`），其余字号在显示器使用 ClearType 时按 ClearType 绘制（`slideClearType`）。
 * - 公式按数学字体（`MATH_SETTINGS_DEFAULTS.font` 的 `SlideFace.math`）与各字体的 TrueType 轮廓排版（`slideMath`）。
 */

import { collectChartFonts } from '../../drawingml/chart/resolve.ts'
import { collectDiagramFonts } from '../../drawingml/diagram/resolve.ts'
import {
  type ClearTypeGlyph,
  collectTextFonts,
  MISSING_LATIN,
  type PaintFace,
  presentationFontNames,
  type ScreenGlyph,
  type ScreenText,
  type TextClearType,
} from '../../drawingml/text/fonts.ts'
import type { TextMathFonts } from '../../drawingml/text/math.ts'
import {
  type EmbeddedBitmaps,
  emboldenBitmap,
  type GlyphOutlines,
  type PixelVerticalMetrics,
  readEmbeddedBitmaps,
  readFaces,
  readGlyphOutlines,
  readMetrics,
  readPixelVerticalMetrics,
  readVerticalMetrics,
} from '../../font/index.ts'
import { fillBitmap } from '../../glyph/bitmap.ts'
import {
  type ClearTypeDisplay,
  type ClearTypeGlyphs,
  type GlyphRun,
  paintGlyphRuns,
  readClearTypeGlyphs,
} from '../../glyph/cleartype/index.ts'
import { MATH_SETTINGS_DEFAULTS, type MathFont, readMathFont } from '../../math/index.ts'
import type { MetafileFace, MetafileFonts } from '../../metafile/index.ts'
import {
  ALL_STYLES,
  type FontMatch,
  type FontSource,
  type HostFamilies,
  pickStyle,
  type StyleMask,
} from '../../text/index.ts'
import type { Presentation, Shape } from '../model.ts'

/** 形状与表格的文字记录样式（`styles`）；图表与 SmartArt 的字体另加入 `all`，按全部样式取得。 */
function addShape(
  out: Set<string>,
  s: Shape,
  styles: Map<string, StyleMask>,
  all: Set<string>,
): void {
  const whole = (collect: (into: Set<string>) => void) => {
    const names = new Set<string>()
    collect(names)
    for (const name of names) {
      out.add(name)
      all.add(name)
    }
  }
  if (s.kind === 'shape' && s.text !== null) collectTextFonts(out, s.text, styles)
  else if (s.kind === 'chart') whole((into) => collectChartFonts(into, s.chart))
  else if (s.kind === 'diagram') whole((into) => collectDiagramFonts(into, s.diagram))
  else if (s.kind === 'group') for (const c of s.children) addShape(out, c, styles, all)
  else if (s.kind === 'table') {
    for (const row of s.rows) for (const cell of row.cells) collectTextFonts(out, cell.text, styles)
  }
}

/**
 * 演示文稿本身使用的字体名（含图元文件文字的字体），不含替代规则所用的字体名与 `MISSING_LATIN`：
 * 调用方据此列出主机没有的字体。
 */
export function documentFonts(p: Presentation): string[] {
  const out = new Set<string>()
  for (const slide of p.slides) for (const s of slide.shapes) addShape(out, s, new Map(), new Set())
  for (const name of p.metafileFonts) out.add(name)
  out.delete('')
  return [...out]
}

/**
 * 演示文稿中出现的全部字体名（含图元文件文字的字体），以及主机没有其中的字体名时 WPS 演示的替代规则所用的字体名
 * （`presentationFontNames`，`host` 为主机字体的族名），按首次出现的顺序，不含空串；末项为 `MISSING_LATIN`。
 *
 * 给出 `styles` 时写入每个字体名需要的字形样式：文本框与表格的字段按其粗斜体（见 `collectTextFonts`），替代字体随原字体名；
 * 图表、SmartArt、图元文件与 `MISSING_LATIN` 为全部样式。调用方只取得排版会选用的字体文件（`facesForStyles`）。
 */
export function presentationFonts(
  p: Presentation,
  host: HostFamilies,
  styles?: Map<string, StyleMask>,
): string[] {
  const out = new Set<string>()
  const runStyles = new Map<string, StyleMask>()
  const all = new Set<string>()
  for (const slide of p.slides) for (const s of slide.shapes) addShape(out, s, runStyles, all)
  for (const name of p.metafileFonts) {
    out.add(name)
    all.add(name)
  }
  for (const name of [...out]) {
    for (const n of presentationFontNames(name, host)) {
      out.add(n)
      // 替代字体与度量字体按原字体名的样式选用。
      runStyles.set(n, (runStyles.get(n) ?? 0) | (runStyles.get(name) ?? ALL_STYLES))
      if (all.has(name)) all.add(n)
    }
  }
  out.delete(MISSING_LATIN)
  out.add(MISSING_LATIN)
  all.add(MISSING_LATIN)
  if (styles) {
    for (const name of out) {
      styles.set(name, all.has(name) ? ALL_STYLES : (runStyles.get(name) ?? ALL_STYLES))
    }
  }
  return [...out]
}

/** 幻灯片字体：排版度量之外另带内嵌点阵与 ppem 下的纵向度量。 */
export interface SlideFace extends FontMatch {
  readonly italic: boolean
  /** 内嵌点阵；字体没有点阵时为 `null`。 */
  readonly bitmaps: EmbeddedBitmaps | null
  /** ppem 下的 GDI 纵向度量：点阵超出基线以上 `ascent`、以下 `descent` 的行不绘制。 */
  readonly pixelVertical: (ppem: number) => PixelVerticalMetrics
  /** ClearType 字形；字体没有 TrueType 轮廓时为 `null`。 */
  readonly clearType: ClearTypeGlyphs | null
  /** TrueType 字形轮廓（公式中普通文字的墨迹与按轮廓绘制的字形）；CFF 轮廓的字体为 `null`。 */
  readonly outlines: GlyphOutlines | null
  /** 数学字体（带 `MATH` 表与 TrueType 轮廓）；其他字体为 `null`。 */
  readonly math: MathFont<null> | null
}

export interface SlideFonts extends FontSource {
  face(name: string, bold: boolean, italic: boolean): SlideFace | null
  readonly fallback: SlideFace
  /** 主机字体的族名：主机没有的字体名按 WPS 演示的规则替代（`FaceCache` 的 `presentation`）。 */
  readonly families: HostFamilies
  /** 族名（`FontMatch.family`）为 `family` 的各字形；绘制时按族名取得点阵。 */
  family(family: string): readonly SlideFace[]
}

/**
 * 按字体名登记的幻灯片字体（`SlideFonts`），宿主读取字体后交给它。`add` 登记的字体（还原的嵌入字体）此后的查询即可取得；
 * 缺少字体时的字体在创建时选定，此后不变。
 */
export class SlideFontSet implements SlideFonts {
  private readonly byName = new Map<string, SlideFace[]>()
  private readonly byFamily = new Map<string, SlideFace[]>()

  private constructor(
    fonts: ReadonlyMap<string, readonly SlideFace[]>,
    readonly fallback: SlideFace,
    readonly families: HostFamilies,
  ) {
    for (const [name, list] of fonts) for (const font of list) this.add(name, font)
  }

  /**
   * `fonts` 为各字体名的字形。缺少字体与缺字时的字体为 `fallbacks` 中第一个有字体的字体名按常规字形选取的结果；
   * 都没有字体时为 `null`。
   */
  static of(
    fonts: ReadonlyMap<string, readonly SlideFace[]>,
    fallbacks: readonly string[],
    families: HostFamilies,
  ): SlideFontSet | null {
    for (const name of fallbacks) {
      const fallback = pickStyle(fonts.get(name) ?? [], false, false)
      if (fallback !== null) return new SlideFontSet(fonts, fallback, families)
    }
    return null
  }

  /** 字体名 `name` 增加一个字形；`family` 的结果中同一字形只列一次。 */
  add(name: string, font: SlideFace): void {
    this.byName.set(name, [...(this.byName.get(name) ?? []), font])
    const same = this.byFamily.get(font.family) ?? []
    if (!same.includes(font)) this.byFamily.set(font.family, [...same, font])
  }

  face(name: string, bold: boolean, italic: boolean): SlideFace | null {
    return pickStyle(this.byName.get(name) ?? [], bold, italic)
  }

  family(family: string): readonly SlideFace[] {
    return this.byFamily.get(family) ?? []
  }
}

/** 读取字体字节（字体合集取第一个字体）；没有字体时为 `null`，字体表不完整时抛出 `FontFormatError`。 */
export function readSlideFace(
  bytes: Uint8Array,
  family: string,
  bold: boolean,
  italic: boolean,
): SlideFace | null {
  const sfnt = readFaces(bytes)[0]
  if (!sfnt) return null
  return {
    face: { metrics: readMetrics(bytes, sfnt), vertical: readVerticalMetrics(bytes, sfnt) },
    family,
    bold,
    italic,
    bitmaps: readEmbeddedBitmaps(bytes, sfnt),
    pixelVertical: readPixelVerticalMetrics(bytes, sfnt),
    clearType: readClearTypeGlyphs(bytes, sfnt),
    outlines: readGlyphOutlines(bytes, sfnt),
    math: readMathFont(bytes, 0, null),
  }
}

/** 幻灯片文字中公式所用的字体：数学字体取 `MATH_SETTINGS_DEFAULTS.font` 的常规字形，轮廓按族名与字形取得。 */
export function slideMath(fonts: SlideFonts): TextMathFonts {
  return {
    font: fonts.face(MATH_SETTINGS_DEFAULTS.font, false, false)?.math ?? null,
    outlines: (face) => familyFace(fonts, face)?.outlines ?? null,
  }
}

/**
 * 幻灯片文字的单色字形：WPS 演示对形状、表格与图表文字按 GDI 的点阵条件（`EmbeddedBitmaps.screenMode`）不做平滑，
 * 实测宋体 9–13 磅（含粗体、斜体）与新宋体 10.5 磅不平滑、14 磅为平滑的轮廓，形状文字与图表文字相同。
 * 字形取自 `EmbeddedBitmaps.glyph`（点阵、提示后的轮廓、合成斜体的倾斜轮廓）；请求粗体而字体不是粗体时按 GDI 的方式加粗。
 */
export function slideGlyphs(fonts: SlideFonts): ScreenText {
  return { bitmap: (face, codePoint, ppem) => slideBitmap(fonts, face, codePoint, ppem) }
}

/** 族名与字形对应的幻灯片字体：先取字形相同的，再取斜体相同的，最后取第一个。 */
function familyFace(
  fonts: SlideFonts,
  face: { readonly family: string; readonly bold: boolean; readonly italic: boolean },
): SlideFace | undefined {
  const list = fonts.family(face.family)
  return (
    list.find((x) => x.bold === face.bold && x.italic === face.italic) ??
    list.find((x) => x.italic === face.italic) ??
    list[0]
  )
}

function slideBitmap(
  fonts: SlideFonts,
  face: { readonly family: string; readonly bold: boolean; readonly italic: boolean },
  codePoint: number,
  ppem: number,
): ScreenGlyph | null {
  const f = familyFace(fonts, face)
  if (!f?.bitmaps?.screenMode(ppem)) return null
  const raw = f.bitmaps.glyph(ppem, f.face.metrics.glyphId(codePoint), face.italic && !f.italic)
  if (raw === null) return null
  const { ascent, descent } = f.pixelVertical(ppem)
  return { glyph: face.bold && !f.bold ? emboldenBitmap(raw) : raw, ascent, descent }
}

/**
 * 幻灯片文字的 ClearType 字形（`TextClearType`，写入 `target` 的像素）：字体没有 TrueType 轮廓或没有该字时为 `null`。
 * 请求粗体或斜体而字体没有该字形时按 GDI 的方式合成。`deferred` 为真时各段文字暂存到 `flush` 时一并混合，
 * 调用方须在其后的每次非文字绘制之前调用 `flush`；为假时每段文字立即混合。
 */
export function slideClearType(
  fonts: SlideFonts,
  display: ClearTypeDisplay,
  target: TextClearType['target'],
  deferred: boolean,
): TextClearType {
  let pending: GlyphRun[] = []
  return {
    target,
    paint(runs) {
      if (deferred) pending.push(...runs)
      else paintGlyphRuns(target, runs, display)
    },
    flush() {
      if (pending.length === 0) return
      paintGlyphRuns(target, pending, display)
      pending = []
    },
    glyph: (face: PaintFace, codePoint: number, ppem: number): ClearTypeGlyph | null => {
      const f = familyFace(fonts, face)
      const glyphs = f?.clearType
      if (!f || !glyphs) return null
      const id = f.face.metrics.glyphId(codePoint)
      if (id === 0) return null
      const { ascent, descent } = f.pixelVertical(ppem)
      const glyph = glyphs.glyph(id, ppem, face.bold && !f.bold, face.italic && !f.italic)
      return { glyph, ascent, descent }
    },
  }
}

/** `OS/2.ulCodePageRange1` 的第 31 位：符号字符集。 */
const SYMBOL_CODE_PAGE = 0x80000000

function quote(family: string): string {
  return `"${family.replace(/["\\]/g, '')}"`
}

/**
 * 图元文件中文字的字体：按字体名与字形取得幻灯片字体，主机没有时为 `null`（由图元文件按其替代规则另取），`fallback` 为
 * `SlideFonts.fallback`。字形按幻灯片文字的点阵条件绘制（`slideGlyphs`），其余按族名交给浏览器；请求粗体或斜体而字体没有
 * 该字形时由点阵或浏览器合成。
 */
export function slideMetafileFonts(fonts: SlideFonts): MetafileFonts {
  const cache = new Map<string, MetafileFace>()
  const resolve = (key: string, f: SlideFace, bold: boolean, italic: boolean): MetafileFace => {
    const known = cache.get(key)
    if (known !== undefined) return known
    const v = f.face.vertical
    const paint = { family: f.family, bold, italic }
    const css = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}`
    const out: MetafileFace = {
      vertical: (ppem) => f.pixelVertical(ppem),
      emPerCell: v.unitsPerEm / (v.winAscent + v.winDescent || v.unitsPerEm),
      averageWidth: v.averageWidth / v.unitsPerEm,
      symbol: (v.codePages & SYMBOL_CODE_PAGE) !== 0,
      advance: (cp, ppem) => f.face.metrics.advance(cp, ppem),
      draw: (c, text, x, baseline, ppem) => {
        const g = slideBitmap(fonts, paint, text.codePointAt(0)!, ppem)
        if (g !== null) {
          fillBitmap(c, g.glyph, x, baseline, g.ascent, g.descent)
          return
        }
        c.font = `${css}${ppem}px ${quote(f.family)}`
        c.fillText(text, x, baseline)
      },
    }
    cache.set(key, out)
    return out
  }
  return {
    face: (name, bold, italic) => {
      const f = fonts.face(name, bold, italic)
      return f === null ? null : resolve(`${name}|${bold}|${italic}`, f, bold, italic)
    },
    fallback: (bold, italic) => resolve(`\u0000|${bold}|${italic}`, fonts.fallback, bold, italic),
  }
}
