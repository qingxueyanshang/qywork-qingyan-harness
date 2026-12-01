/**
 * 排版与绘制共用的字体集：排版宽度只取自字体文件，绘制以 `family` 引用调用方注册的同名 `FontFace`。
 *
 * - `source` 交给 `layoutDocument`。请求粗体而字体没有粗体字形时，返回已按仿粗体换算（`emboldened`）的字形并标为粗体，
 *   使排版结果中的每个 `TextFace` 都是本字体集登记过的对象，分页时可由 `ref` 取回字体与字形。
 * - 主机没有的字体由 `layoutDocument` 按替代字体（`../resolve/fonts.ts` 的 `substitutes`）排版并记入 `missingFonts`，
 *   没有替代字体时改用 `fallback`。WPS 按自带度量排版的字体（`../../text/wps-fonts.ts`）由 `source.metric` 给出：度量取自
 *   数据表，字形登记为数据表中的绘制字体。字体集中有该字体名的字体（嵌入字体）时由 `source.face` 给出，`fixed` 的字体
 *   上下沿取数据表（`wpsExtentFace`）。
 * - 平滑字号的 ClearType 字形取自 `DocxFace.clearType`（`../../glyph/cleartype/`）。
 * - 带 `MATH` 表与 TrueType 轮廓的字体另读取为数学字体（`DocxFace.math`），供公式排版（`source.math`）与按轮廓绘制；
 *   公式中的普通文字按其字体的轮廓取墨迹（`source.outlines`）。
 * - `blockFonts` 列出段落用到的字体名，含公式中的字符属性与数学字体（文档所需的全部字体名见 `requiredFonts`）。
 * - 文档的嵌入字体按 `embeddedFaces` 选出后由调用方与主机字体一同交给字体集，族名为其家族名。
 */

import {
  type EmbeddedBitmaps,
  type GlyphHinting,
  type GlyphOutlines,
  localFamilyName,
  type PixelVerticalMetrics,
  readEmbeddedBitmaps,
  readFaces,
  readGlyphHinting,
  readGlyphOutlines,
  readHead,
  readMetrics,
  readPixelAdvances,
  readPixelVerticalMetrics,
  readVerticalMetrics,
  type SfntFace,
  tableBytes,
} from '../../font/index.ts'
import { type ClearTypeGlyphs, readClearTypeGlyphs } from '../../glyph/cleartype/index.ts'
import { type MathArg, type MathFont, readMathFont } from '../../math/index.ts'
import {
  addStyle,
  emboldened,
  type FontMatch,
  type HostFamilies,
  pickStyle,
  type StyleMask,
  styleBit,
  type TextFace,
  WPS_METRIC_FONTS,
  type WpsMetricFont,
  type WpsWriterFont,
  wpsExtentFace,
  wpsMetricFace,
} from '../../text/index.ts'
import { type DocxFontSource, EMOJI_FALLBACK, emojiFallback } from '../layout.ts'
import type { Block, DocxDocument, RunProps } from '../model.ts'
import type { FaceRef } from '../page/model.ts'

export interface DocxFace {
  /** CSS 族名，与调用方注册的 `FontFace` 族名相同。 */
  readonly family: string
  readonly bold: boolean
  readonly italic: boolean
  readonly text: TextFace
  /** ppem 下的纵向度量，与 GDI `GetTextMetrics` 一致。 */
  readonly pixelVertical: (ppem: number) => PixelVerticalMetrics
  /** ppem 下的整数前进宽度；字体表无法确定时为 `null`。 */
  readonly pixelAdvance: (codePoint: number, ppem: number) => number | null
  /** 内嵌点阵；字体没有点阵时为 `null`。 */
  readonly bitmaps: EmbeddedBitmaps | null
  /** TrueType 字形轮廓；CFF 轮廓的字体为 `null`。 */
  readonly outlines: GlyphOutlines | null
  /** ClearType 字形；CFF 轮廓的字体与可变字体为 `null`（见 `readClearTypeGlyphs`）。 */
  readonly clearType: ClearTypeGlyphs | null
  /** 单色字形的指令提示（图元文件文字，见 `paint.ts`）；没有 TrueType 轮廓的字体为 `null`。 */
  readonly hinting: GlyphHinting | null
  /** `gasp` 表在 ppem 下要求灰度平滑（`GASP_DOGRAY`）；没有 `gasp` 表时为真。 */
  readonly grayscale: (ppem: number) => boolean
  /** 数学字体：`font` 为本字体的 `text`。字体没有 `MATH` 表或没有 TrueType 轮廓时为 `null`。 */
  readonly math: MathFont<TextFace> | null
}

/** 读取字体文件（或 TTC 中的第 `index` 个字体）。结构不完整时抛出 `FontFormatError`。 */
export function loadDocxFace(bytes: Uint8Array, family: string, index = 0): DocxFace {
  const face = readFaces(bytes)[index]
  if (!face) throw new RangeError(`字体文件中没有第 ${index} 个字体`)
  const head = readHead(tableBytes(bytes, face, 'head'))
  const text: TextFace = {
    metrics: readMetrics(bytes, face),
    vertical: readVerticalMetrics(bytes, face),
  }
  return {
    family,
    bold: head.bold,
    italic: head.italic,
    text,
    pixelVertical: readPixelVerticalMetrics(bytes, face),
    pixelAdvance: readPixelAdvances(bytes, face),
    bitmaps: readEmbeddedBitmaps(bytes, face),
    outlines: readGlyphOutlines(bytes, face),
    clearType: readClearTypeGlyphs(bytes, face),
    hinting: readGlyphHinting(bytes, face),
    grayscale: readGrayscaleRanges(bytes, face),
    math: readMathFont(bytes, index, text),
  }
}

const GASP_DOGRAY = 0x0002

/** `gasp` 表的 `GASP_DOGRAY`：ppem 超出最后一条记录时按最后一条记录。 */
function readGrayscaleRanges(bytes: Uint8Array, face: SfntFace): (ppem: number) => boolean {
  if (!face.tables.has('gasp')) return () => true
  const t = tableBytes(bytes, face, 'gasp')
  const v = new DataView(t.buffer, t.byteOffset, t.byteLength)
  const count = t.byteLength >= 4 ? Math.min(v.getUint16(2), (t.byteLength - 4) >> 2) : 0
  const ranges: [max: number, gray: boolean][] = []
  for (let i = 0; i < count; i++)
    ranges.push([v.getUint16(4 + 4 * i), (v.getUint16(6 + 4 * i) & GASP_DOGRAY) !== 0])
  return (ppem) => (ranges.find(([max]) => ppem <= max) ?? ranges.at(-1))?.[1] ?? true
}

function key(name: string): string {
  return name.trim().toLowerCase()
}

/** 排版与绘制所用的嵌入字体：`family` 为文档引用它所用的字体名。 */
export interface EmbeddedFace {
  readonly family: string
  readonly bold: boolean
  readonly italic: boolean
  readonly bytes: Uint8Array
}

/**
 * 排版与绘制所用的嵌入字体：每个嵌入字体以其按主机界面语言取的家族名（`localFamilyName`）为字体名，主机有该字体名时不使用。
 * WPS 实测（构造文档 f2-emb、f2-emb3：Comic Sans MS 与等线改名后嵌入，中文界面）：
 * - 字体表条目的 `w:name` 不起作用：家族名为 QyEmbInner、`w:name` 为 QyEmbB 时，字段字体 QyEmbB 按主机没有替代，QyEmbInner
 *   使用该嵌入字体；家族名为 FZXiaoBiaoSong-B05S（英文）与方正小标宋简体（简体中文）时，方正小标宋简体使用该嵌入字体，
 *   FZXiaoBiaoSong-B05S 按主机没有替代。
 * - 主机有的字体名（Arial）使用主机字体。
 * - WPS 按自带度量排版的字体名（Helvetica、Arial Narrow、Helvetica Neue、方正小标宋简体）使用嵌入字体的字形与宽度。
 * - 只嵌入粗体的字体名，常规字段同样使用该粗体字形；请求粗体而只嵌入常规字形时按仿粗体。
 */
export function embeddedFaces(doc: DocxDocument, host: HostFamilies): EmbeddedFace[] {
  const present = new Set(host.names)
  const out: EmbeddedFace[] = []
  for (const f of doc.embeddedFonts) {
    const face = readFaces(f.bytes)[0]!
    const family = localFamilyName(tableBytes(f.bytes, face, 'name'), host.language)
    if (family === null || present.has(key(family))) continue
    out.push({ family, bold: f.bold, italic: f.italic, bytes: f.bytes })
  }
  return out
}

/** 排版按字段的 `bold`、`italic` 选用 ascii、hAnsi、eastAsia 三处的字体，按 `boldCs`、`italicCs` 选用 cs 的字体。 */
function addRunFonts(out: Set<string>, p: RunProps, styles?: Map<string, StyleMask>): void {
  out.add(p.fonts.ascii)
  out.add(p.fonts.hAnsi)
  out.add(p.fonts.eastAsia)
  out.add(p.fonts.cs)
  const latin = styleBit(p.bold, p.italic)
  addStyle(styles, p.fonts.ascii, latin)
  addStyle(styles, p.fonts.hAnsi, latin)
  addStyle(styles, p.fonts.eastAsia, latin)
  addStyle(styles, p.fonts.cs, styleBit(p.boldCs, p.italicCs))
}

/** 公式中的字符属性（字段与结构的 `ctrlPr`）用到的字体名。公式中的字形样式另有规则，不记录样式。 */
function addMathFonts(out: Set<string>, nodes: MathArg<RunProps>): void {
  for (const n of nodes) {
    if (n.kind === 'unsupported') continue
    if (n.props !== null) addRunFonts(out, n.props)
    switch (n.kind) {
      case 'run':
        break
      case 'f':
        addMathFonts(out, n.num)
        addMathFonts(out, n.den)
        break
      case 'sSup':
      case 'sSub':
      case 'sSubSup':
        addMathFonts(out, n.base)
        addMathFonts(out, n.sub)
        addMathFonts(out, n.sup)
        break
      case 'rad':
        addMathFonts(out, n.degree)
        addMathFonts(out, n.base)
        break
      case 'nary':
        addMathFonts(out, n.sub)
        addMathFonts(out, n.sup)
        addMathFonts(out, n.base)
        break
      case 'd':
        for (const a of n.items) addMathFonts(out, a)
        break
      case 'eqArr':
        for (const a of n.rows) addMathFonts(out, a)
        break
      case 'func':
        addMathFonts(out, n.name)
        addMathFonts(out, n.base)
        break
      case 'limLow':
      case 'limUpp':
        addMathFonts(out, n.base)
        addMathFonts(out, n.limit)
        break
      case 'acc':
      case 'bar':
      case 'box':
        addMathFonts(out, n.base)
        break
    }
  }
}

/**
 * 块中字段、段落标记、编号与公式用到的字体名；有公式时含数学字体 `mathFont`。给出 `styles` 时另记录字段、段落标记与编号
 * 用到的字形样式；公式与其中的字段不记录，调用方按需要全部样式处理。`emoji` 为真时，含表情字符的字段另加入表情回退字体。
 */
export function blockFonts(
  blocks: readonly Block[],
  mathFont: string,
  out: Set<string> = new Set(),
  styles?: Map<string, StyleMask>,
  emoji = true,
): Set<string> {
  for (const b of blocks) {
    if (b.kind !== 'paragraph') continue
    addRunFonts(out, b.mark, styles)
    if (b.numbering !== null) addRunFonts(out, b.numbering.props, styles)
    for (const r of b.runs) {
      addRunFonts(out, r.props, styles)
      if (emoji)
        for (const ch of r.text) if (emojiFallback(ch.codePointAt(0)!)) out.add(EMOJI_FALLBACK)
      if (r.math === undefined) continue
      out.add(mathFont)
      addMathFonts(out, r.math.zone.nodes)
    }
  }
  return out
}

export class DocxFonts {
  private readonly byName = new Map<string, DocxFace[]>()
  private readonly matches = new Map<string, FontMatch | null>()
  /** `metricMatch` 的结果：键同 `matches`，另含字段部分。 */
  private readonly metrics = new Map<string, FontMatch | null>()
  private readonly refIndex = new Map<TextFace, number>()
  private readonly refList: FaceRef[] = []
  /** 已登记字形所属的字体。 */
  private readonly owners = new Map<TextFace, DocxFace>()
  private readonly fallbackFace: DocxFace
  readonly source: DocxFontSource

  /** `fallback` 为缺字与缺少字体时使用的字体（常规字形），须在 `faces` 中。 */
  constructor(faces: readonly DocxFace[], fallback: string) {
    for (const f of faces) {
      const list = this.byName.get(key(f.family)) ?? []
      list.push(f)
      this.byName.set(key(f.family), list)
    }
    const fb = this.pick(fallback, false, false)
    if (fb === null) throw new RangeError(`字体集中没有回退字体：${fallback}`)
    this.fallbackFace = fb
    this.register(fb.text, fb, false, false)
    this.source = {
      face: (name, bold, italic) => this.match(name, bold, italic),
      metric: (name, part, bold, italic) => this.metricMatch(name, part, bold, italic),
      math: (name) => this.mathFont(name),
      outlines: (face) => this.owners.get(face)?.outlines ?? null,
      fallback: { face: fb.text, family: fb.family, bold: fb.bold },
    }
  }

  private pick(name: string, bold: boolean, italic: boolean): DocxFace | null {
    return pickStyle(this.byName.get(key(name)) ?? [], bold, italic)
  }

  private register(text: TextFace, f: DocxFace, bold: boolean, italic: boolean): void {
    this.refIndex.set(text, this.refList.length)
    this.owners.set(text, f)
    this.refList.push({
      family: f.family,
      bold: f.bold,
      italic: f.italic,
      syntheticBold: bold && !f.bold,
      syntheticItalic: italic && !f.italic,
    })
  }

  private match(name: string, bold: boolean, italic: boolean): FontMatch | null {
    const id = `${key(name)}\u0000${bold ? 1 : 0}${italic ? 1 : 0}`
    const cached = this.matches.get(id)
    if (cached !== undefined) return cached
    const f = this.pick(name, bold, italic)
    let m: FontMatch | null = null
    if (f !== null) {
      // 合成字形与按数据表取上下沿的字形各用一个新的 `TextFace` 对象，使 `ref` 能按对象区分；度量与原字形相同（仿粗体与
      // 上下沿除外）。
      const syntheticBold = bold && !f.bold
      const syntheticItalic = italic && !f.italic
      const metric = WPS_METRIC_FONTS.get(name)
      let text = metric?.writer?.fixed === true ? wpsExtentFace(metric, f.text) : f.text
      if (syntheticBold) text = emboldened(text)
      else if (syntheticItalic && text === f.text)
        text = { metrics: text.metrics, vertical: text.vertical }
      if (text !== f.text) this.register(text, f, bold, italic)
      else if (!this.refIndex.has(text)) this.register(text, f, false, false)
      // 已按仿粗体换算的字形标为粗体，`layoutDocument` 不再换算一次。
      m = { face: text, family: f.family, bold: bold || f.bold }
    }
    this.matches.set(id, m)
    return m
  }

  /**
   * WPS 按自带度量排版的字体（`WPS_METRIC_FONTS` 的 `writer`）：度量见 `wpsMetricFace`，西文部分的字形取自 `asciiDraw`，
   * 东亚部分取自 `other`，按所请求的字形选取，没有该字形时合成。
   */
  private metricMatch(
    name: string,
    part: 'latin' | 'eastAsia',
    bold: boolean,
    italic: boolean,
  ): FontMatch | null {
    const id = `${key(name)}\u0000${part}${bold ? 1 : 0}${italic ? 1 : 0}`
    let m = this.metrics.get(id)
    if (m === undefined) {
      const font = WPS_METRIC_FONTS.get(name)
      m =
        font === undefined || font.writer === null
          ? null
          : this.metricFace(font, font.writer, part, bold, italic)
      this.metrics.set(id, m)
    }
    return m
  }

  private metricFace(
    font: WpsMetricFont,
    host: WpsWriterFont,
    part: 'latin' | 'eastAsia',
    bold: boolean,
    italic: boolean,
  ): FontMatch | null {
    const extent = part === 'latin' ? font.latin : font.eastAsia
    const owner = this.pick(part === 'latin' ? host.asciiDraw : host.other, bold, italic)
    const other = this.pick(host.other, bold, italic)
    const ascii = typeof host.ascii === 'string' ? this.pick(host.ascii, bold, italic) : null
    if (extent === null || owner === null || other === null) return null
    if (typeof host.ascii === 'string' && ascii === null) return null
    const base = wpsMetricFace(host, extent, other.text, ascii?.text ?? null, owner.text)
    const text = bold && !owner.bold ? emboldened(base) : base
    this.register(text, owner, bold, italic)
    return { face: text, family: owner.family, bold: bold || owner.bold }
  }

  /** 字体名对应的常规字形的数学字体，登记其字形后返回。 */
  private mathFont(name: string): MathFont<TextFace> | null {
    const f = this.pick(name, false, false)
    if (f === null || f.math === null) return null
    if (!this.refIndex.has(f.text)) this.register(f.text, f, false, false)
    return f.math
  }

  /** 缺字与缺少字体时使用的字体。 */
  get fallback(): DocxFace {
    return this.fallbackFace
  }

  /** 已登记的字形，供分页结果引用。 */
  get refs(): readonly FaceRef[] {
    return this.refList
  }

  /**
   * 排版结果中字形的登记序号。未登记的字形只可能是 `layoutDocument` 对缺少的字体在请求粗体时
   * 由回退字体换算的仿粗体，按回退字体的仿粗体登记。
   */
  ref(face: TextFace): number {
    const known = this.refIndex.get(face)
    if (known !== undefined) return known
    this.register(face, this.fallbackFace, true, false)
    return this.refList.length - 1
  }

  /**
   * 按字体名与字形取得字体文件本身的字形（与排版的选取规则相同，不合成），登记后返回序号；主机没有该字体时为 `null`。
   * 供图表与 SmartArt 的文字按字体名取字体（`GraphicFonts`），仿粗体由其文字排版自行处理。
   */
  named(name: string, bold: boolean, italic: boolean): number | null {
    const f = this.pick(name, bold, italic)
    if (f === null) return null
    if (!this.refIndex.has(f.text)) this.register(f.text, f, false, false)
    return this.refIndex.get(f.text)!
  }

  /** 按登记的族名与字形取得绘制用的字体。 */
  draw(ref: FaceRef): DocxFace | null {
    const list = this.byName.get(key(ref.family))
    return list?.find((f) => f.bold === ref.bold && f.italic === ref.italic) ?? null
  }
}
