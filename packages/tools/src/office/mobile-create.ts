/** 结构化输入只生成可编辑的段落、文本框和单元格，不接受脚本、外部关系或任意 XML。 */
import { NS } from '@qywork/ooxml/opc'
import { strToU8, zipSync } from 'fflate'
import { column, type Input, type Recalculation, recalculate, validFormula } from './mobile-calc.ts'

export type DocumentFormat = 'docx' | 'pptx' | 'xlsx'
const base = 'http://schemas.openxmlformats.org'
export const word = `${base}/wordprocessingml/2006/main`
export const drawing = `${base}/drawingml/2006/main`
export const spreadsheet = `${base}/spreadsheetml/2006/main`
export const presentation = `${base}/presentationml/2006/main`
const types = 'application/vnd.openxmlformats-officedocument.'
export const mainTypes = {
  docx: `${types}wordprocessingml.document.main+xml`,
  pptx: `${types}presentationml.presentation.main+xml`,
  xlsx: `${types}spreadsheetml.sheet.main+xml`,
}

export function xml(value: string): string {
  if (
    typeof value !== 'string' ||
    /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value)
  ) {
    throw new Error('文字含 XML 无法保存的字符')
  }
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;')
}

export function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  ) {
    throw new Error(`仅接受以下字段：${keys.join('、')}`)
  }
  return value as Record<string, unknown>
}

export function list(value: unknown, key: string): unknown[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${key} 必须是非空数组`)
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('请提供文字内容')
  return xml(value.replaceAll('\r\n', '\n'))
}

/** 只允许同表引用和算术。普通字符串即使以等号开头也按文字保存。 */
export function cellData(
  value: unknown,
  prefix = '',
): { type: string; content: string; input: Input } {
  const v = `${prefix}v`
  if (value === null) return { type: 'n', content: '', input: null }
  if (typeof value === 'boolean')
    return { type: 'b', content: `<${v}>${Number(value)}</${v}>`, input: 'ignore' }
  if (typeof value === 'number' && Number.isFinite(value))
    return { type: 'n', content: `<${v}>${value}</${v}>`, input: value }
  if (typeof value === 'string') {
    if (value.length > 32767) throw new Error('单元格文字超过 Excel 的长度限制')
    return {
      type: 'inlineStr',
      input: 'ignore',
      content: `<${prefix}is><${prefix}t xml:space="preserve">${xml(value)}</${prefix}t></${prefix}is>`,
    }
  }
  const { formula } = record(value, ['formula'])
  if (typeof formula !== 'string' || !formula || formula.length > 8192 || !validFormula(formula)) {
    throw new Error(
      '公式仅支持同表单元格和数字的四则运算，或 SUM、MIN、MAX、AVERAGE、COUNT 单区域函数，不加等号',
    )
  }
  return { type: 'n', content: `<${prefix}f>${xml(formula)}</${prefix}f>`, input: { formula } }
}

function relationships(entries: [string, string][]) {
  const items = entries.map(
    ([kind, target], i) =>
      `<Relationship Id="rId${i + 1}" Type="${NS.relationships}/${kind}" Target="${target}"/>`,
  )
  return `<Relationships xmlns="${base}/package/2006/relationships">${items.join('')}</Relationships>`
}

/** ZIP 成员名称由固定部件名和序号组成，不使用文档标题或工作表名。 */
class DocumentParts {
  private files: Record<string, Uint8Array> = {}
  private overrides: string[] = []

  add(path: string, content: string, type?: string) {
    this.files[path] = strToU8(content)
    if (type) this.overrides.push(`<Override PartName="/${path}" ContentType="${type}"/>`)
  }

  finish(main: string) {
    this.add('_rels/.rels', relationships([['officeDocument', main]]))
    this.add(
      '[Content_Types].xml',
      `<Types xmlns="${base}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${this.overrides.join('')}</Types>`,
    )
    return zipSync(this.files)
  }
}

function document(paragraphs: unknown[]) {
  const parts = new DocumentParts()
  const body = paragraphs.map((s, i) => {
    const title = i === 0 && paragraphs.length > 1
    const style = title ? '<w:b/><w:color w:val="163451"/><w:sz w:val="36"/>' : '<w:sz w:val="24"/>'
    return `<w:p><w:pPr><w:spacing w:after="160" w:line="360" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="${title ? '黑体' : '宋体'}"/>${style}</w:rPr><w:t xml:space="preserve">${text(s)}</w:t></w:r></w:p>`
  })
  parts.add(
    'word/document.xml',
    `<w:document xmlns:w="${word}"><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    mainTypes.docx,
  )
  parts.add('word/_rels/document.xml.rels', relationships([['styles', 'styles.xml']]))
  parts.add(
    'word/styles.xml',
    `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr></w:style></w:styles>`,
    `${types}wordprocessingml.styles+xml`,
  )
  return parts.finish('word/document.xml')
}

function workbook(sheets: unknown[], summary: Recalculation) {
  const parts = new DocumentParts()
  const names = new Set<string>()
  const entries = sheets.map((sheet, i) => {
    const { name, rows } = record(sheet, ['name', 'rows'])
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 31 ||
      /[\\/:?*[\]\r\n\t]|^'|'$/.test(name) ||
      names.has(name.toUpperCase())
    ) {
      throw new Error('工作表名称无效或重复')
    }
    names.add(name.toUpperCase())
    const data = list(rows, 'rows')
    if (data.length > 1048576) throw new Error('工作表超出 Excel 行数限制')
    const inputs = new Map<string, Input>()
    const rowsOfCells = data.map((row, r) => {
      if (!Array.isArray(row) || !row.length || row.length > 16384)
        throw new Error('每行须为不超过 16384 列的数组')
      return row.map((item, c) => {
        const address = `${column(c + 1)}${r + 1}`
        const { type, content, input } = cellData(item)
        inputs.set(address, input)
        return { address, type, content }
      })
    })
    const cache = recalculate(inputs, summary)
    const body = rowsOfCells.map((row, r) => {
      const cells = row.map(({ address, type, content }) => {
        const value = cache.get(address)
        return `<c r="${address}" t="${type}">${content}${value === undefined ? '' : `<v>${value}</v>`}</c>`
      })
      return `<row r="${r + 1}">${cells.join('')}</row>`
    })
    parts.add(
      `xl/worksheets/sheet${i + 1}.xml`,
      `<worksheet xmlns="${spreadsheet}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultColWidth="18" defaultRowHeight="18"/><sheetData>${body.join('')}</sheetData></worksheet>`,
      `${types}spreadsheetml.worksheet+xml`,
    )
    return `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
  })
  parts.add(
    'xl/workbook.xml',
    `<workbook xmlns="${spreadsheet}" xmlns:r="${NS.relationships}"><bookViews><workbookView/></bookViews><sheets>${entries.join('')}</sheets><calcPr calcMode="auto" fullCalcOnLoad="1"/></workbook>`,
    mainTypes.xlsx,
  )
  parts.add(
    'xl/_rels/workbook.xml.rels',
    relationships(entries.map((_, i) => ['worksheet', `worksheets/sheet${i + 1}.xml`])),
  )
  return parts.finish('xl/workbook.xml')
}

const slideNamespaces = `xmlns:p="${presentation}" xmlns:a="${drawing}" xmlns:r="${NS.relationships}"`
const group =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
function textBox(title: boolean, value: string) {
  const lines = value
    .split('\n')
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="zh-CN" sz="${title ? 3400 : 2200}" b="${title ? 1 : 0}"><a:solidFill><a:srgbClr val="${title ? '153B59' : '304B5F'}"/></a:solidFill><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/></a:rPr><a:t>${line}</a:t></a:r></a:p>`,
    )
  return `<p:sp><p:nvSpPr><p:cNvPr id="${title ? 2 : 3}" name="${title ? '标题' : '正文'}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="720000" y="${title ? 420000 : 1700000}"/><a:ext cx="10752000" cy="${title ? 1150000 : 4600000}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${lines.join('')}</p:txBody></p:sp>`
}

function deck(slides: unknown[]) {
  const parts = new DocumentParts()
  const blank = `<p:cSld><p:spTree>${group}</p:spTree></p:cSld>`
  parts.add(
    'ppt/slideLayouts/slideLayout1.xml',
    `<p:sldLayout ${slideNamespaces} type="blank" preserve="1">${blank}</p:sldLayout>`,
    `${types}presentationml.slideLayout+xml`,
  )
  parts.add(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    relationships([['slideMaster', '../slideMasters/slideMaster1.xml']]),
  )
  parts.add(
    'ppt/slideMasters/slideMaster1.xml',
    `<p:sldMaster ${slideNamespaces}>${blank}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    `${types}presentationml.slideMaster+xml`,
  )
  parts.add(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    relationships([
      ['slideLayout', '../slideLayouts/slideLayout1.xml'],
      ['theme', '../theme/theme1.xml'],
    ]),
  )
  parts.add('ppt/theme/theme1.xml', theme(), `${types}theme+xml`)
  const rels: [string, string][] = [['slideMaster', 'slideMasters/slideMaster1.xml']]
  const ids = slides.map((slide, i) => {
    const { title, body } = record(slide, ['title', 'body'])
    const boxes =
      textBox(true, text(title)) + (body === undefined ? '' : textBox(false, text(body)))
    const path = `slide${i + 1}.xml`
    parts.add(
      `ppt/slides/${path}`,
      `<p:sld ${slideNamespaces}><p:cSld><p:spTree>${group}${boxes}</p:spTree></p:cSld></p:sld>`,
      `${types}presentationml.slide+xml`,
    )
    parts.add(
      `ppt/slides/_rels/${path}.rels`,
      relationships([['slideLayout', '../slideLayouts/slideLayout1.xml']]),
    )
    rels.push(['slide', `slides/${path}`])
    return `<p:sldId id="${i + 256}" r:id="rId${i + 2}"/>`
  })
  parts.add(
    'ppt/presentation.xml',
    `<p:presentation ${slideNamespaces}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${ids.join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    mainTypes.pptx,
  )
  parts.add('ppt/_rels/presentation.xml.rels', relationships(rels))
  return parts.finish('ppt/presentation.xml')
}

function theme() {
  const colors = {
    dk1: '172E40',
    lt1: 'FFFFFF',
    dk2: '37566D',
    lt2: 'F1F6FA',
    accent1: '176483',
    accent2: '218575',
    accent3: 'E08A44',
    accent4: '9B6598',
    accent5: '688845',
    accent6: '5A81C3',
    hlink: '125FC4',
    folHlink: '804889',
  }
  const palette = Object.entries(colors)
    .map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`)
    .join('')
  const fonts = '<a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface="Arial"/>'
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
  const lines = [6350, 12700, 19050].map((w) => `<a:ln w="${w}">${fill}</a:ln>`).join('')
  return `<a:theme xmlns:a="${drawing}" name="海蓝"><a:themeElements><a:clrScheme name="海蓝">${palette}</a:clrScheme><a:fontScheme name="常规"><a:majorFont>${fonts}</a:majorFont><a:minorFont>${fonts}</a:minorFont></a:fontScheme><a:fmtScheme name="常规"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${lines}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
}

export function createDocument(
  format: DocumentFormat,
  args: Record<string, unknown>,
  summary: Recalculation,
) {
  const [key, build] = (
    { docx: ['paragraphs', document], pptx: ['slides', deck], xlsx: ['sheets', workbook] } as const
  )[format]
  return build(list(record(args, [key])[key], key), summary)
}
