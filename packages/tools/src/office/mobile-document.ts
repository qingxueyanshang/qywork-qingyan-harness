/** 无文件系统依赖的移动文档处理。按包关系与原有顺序定位目标，修改前核对每个目标。 */
import { canonicalNamespace, NS, type OpcResult, openPackage } from '@qywork/ooxml/opc'
import { XmlScanner } from '@qywork/ooxml/xml'
import { openZip } from '@qywork/ooxml/zip'
import { strToU8, zipSync } from 'fflate'
import { type Input, type Recalculation, recalculate } from './mobile-calc.ts'
import {
  cellData,
  createDocument,
  type DocumentFormat,
  drawing,
  list,
  mainTypes,
  presentation,
  record,
  spreadsheet,
  word,
  xml,
} from './mobile-create.ts'

interface Element {
  name: string
  namespace: string
  local: string
  attrs: Map<string, string>
  relation: string | null
  children: (Element | string)[]
  /** 仅由 cellData 生成，不能来自调用参数。 */
  cell?: string
}

/** 不展开 AlternateContent：重写时须保留未选中分支和原有命名空间。 */
function parse(source: string): Element {
  const scanner = new XmlScanner(source)
  const stack: Element[] = []
  let root: Element | undefined
  const resolve = (prefix: string) => {
    const attr = prefix ? `xmlns:${prefix}` : 'xmlns'
    for (let i = stack.length - 1; i >= 0; i--) {
      const value = stack[i]!.attrs.get(attr)
      if (value !== undefined) return canonicalNamespace(value)
    }
    return ''
  }
  for (let event = scanner.next(); event; event = scanner.next()) {
    if (event === 'end') stack.pop()
    else if (event === 'text') stack.at(-1)!.children.push(scanner.text)
    else {
      const attrs = new Map<string, string>()
      for (let i = 0; i < scanner.attrCount; i++)
        attrs.set(scanner.attrName(i), scanner.attrValue(i))
      const node: Element = {
        name: scanner.name,
        local: scanner.local,
        namespace: '',
        attrs,
        relation: null,
        children: [],
      }
      stack.at(-1)?.children.push(node)
      stack.push(node)
      node.namespace = resolve(scanner.prefix)
      for (const [key, value] of attrs) {
        if (key.endsWith(':id') && resolve(key.slice(0, -3)) === NS.relationships)
          node.relation = value
      }
      root ??= node
    }
  }
  if (!root) throw new Error('文档部件缺少根元素')
  return root
}

function serialize(node: Element | string): string {
  if (typeof node === 'string') return xml(node)
  const attrs = [...node.attrs]
    .map(([k, v]) => ` ${k}="${xml(v).replaceAll('\n', '&#10;').replaceAll('\t', '&#9;')}"`)
    .join('')
  const body = node.cell ?? node.children.map(serialize).join('')
  return `<${node.name}${attrs}>${body}</${node.name}>`
}

function elements(root: Element, namespace: string, local: string): Element[] {
  const found: Element[] = []
  const visit = (node: Element) => {
    if (node.namespace === namespace && node.local === local) found.push(node)
    for (const child of node.children) if (typeof child !== 'string') visit(child)
  }
  visit(root)
  return found
}

function content(node?: Element) {
  return node?.children.filter((c) => typeof c === 'string').join('') ?? ''
}

function checked<T>(result: OpcResult<T>): NonNullable<T> {
  if (!result.ok || result.value == null) {
    throw new Error(
      !result.ok && result.failure.kind === 'encrypted'
        ? '不支持加密文档'
        : '文档损坏或缺少必要部件',
    )
  }
  return result.value
}

function selection(range: string | undefined, size: number, prefix: string) {
  if (!range) return (_n: number) => true
  const m = new RegExp(`^${prefix}([1-9][0-9]*)(?:-${prefix}([1-9][0-9]*))?$`, 'i').exec(range)
  const from = Number(m?.[1]),
    to = Number(m?.[2] ?? m?.[1])
  if (!m || from > to || to > size) throw new Error(`范围无效：共 ${size} 项`)
  return (n: number) => n >= from && n <= to
}

function readCell(node: Element, strings: string[]) {
  const formula = elements(node, spreadsheet, 'f')[0]
  const value = content(elements(node, spreadsheet, 'v')[0])
  if (formula) return `=${content(formula) || '共享公式'}（${value ? `缓存：${value}` : '无缓存'}）`
  switch (node.attrs.get('t')) {
    case 'inlineStr':
      return elements(node, spreadsheet, 't').map(content).join('')
    case 's': {
      const shared = strings[Number(value)]
      if (!value || shared === undefined) throw new Error('工作表中的共享字符串不存在')
      return shared
    }
    case 'b':
      return value === '1' ? 'TRUE' : 'FALSE'
    default:
      return value
  }
}

function originalInput(cell: Element, formula: Element | undefined): Input {
  if (formula)
    return { formula: (formula.attrs.get('t') ?? 'normal') === 'normal' ? content(formula) : '' }
  const type = cell.attrs.get('t') ?? 'n'
  if (['s', 'inlineStr', 'str', 'b'].includes(type)) return 'ignore'
  if (type !== 'n') return 'unknown'
  const raw = content(elements(cell, spreadsheet, 'v')[0]).trim()
  if (!raw) return null
  return Number.isFinite(Number(raw)) ? Number(raw) : 'unknown'
}

/** 公式节点和原有格式保持不变；旧值无论能否重算都不能沿用。 */
function writeCache(cell: Element, value: number | undefined) {
  const prefix = cell.name.slice(0, -1)
  if (cell.cell !== undefined) {
    if (value !== undefined) cell.cell += `<${prefix}v>${value}</${prefix}v>`
    return
  }
  cell.children = cell.children.filter(
    (child) => typeof child === 'string' || child.namespace !== spreadsheet || child.local !== 'v',
  )
  cell.attrs.delete('t')
  if (value === undefined) return
  const index = cell.children.findIndex(
    (child) => typeof child !== 'string' && child.namespace === spreadsheet && child.local === 'f',
  )
  cell.children.splice(index + 1, 0, {
    name: `${prefix}v`,
    namespace: spreadsheet,
    local: 'v',
    attrs: new Map(),
    relation: null,
    children: [String(value)],
  })
}

async function openDocument(format: DocumentFormat, data: Uint8Array<ArrayBuffer>) {
  const pkg = checked(await openPackage(data))
  const main = checked(await pkg.relationships('/')).part('officeDocument')
  if (
    !main ||
    pkg.contentType(main) !== mainTypes[format] ||
    pkg.parts.some((p) => /vbaProject|macrosheet/i.test(p))
  )
    throw new Error('文档类型不符或包含宏')
  return { pkg, main }
}

/** 校验实际格式。幻灯片数量、尺寸与工作表的可见性取原件，不由渲染回执决定。 */
export async function renderLayout(format: DocumentFormat, data: Uint8Array<ArrayBuffer>) {
  const { pkg, main } = await openDocument(format, data)
  if (format === 'docx') return { format } as const
  const root = parse(checked(await pkg.text(main)))
  if (format === 'xlsx') {
    const sheets = elements(root, spreadsheet, 'sheet').map((s) => ({
      name: s.attrs.get('name'),
      hidden: (s.attrs.get('state') ?? 'visible') !== 'visible',
    }))
    return { format, sheets } as const
  }
  const size = elements(root, presentation, 'sldSz')[0]
  const width = Number(size?.attrs.get('cx')) / 12700
  const height = Number(size?.attrs.get('cy')) / 12700
  return {
    format,
    slides: elements(root, presentation, 'sldId').length,
    points: width > 0 && height > 0 && Number.isFinite(width + height) ? { width, height } : null,
  } as const
}

type Edits = Map<string, unknown>

/** 以同一组标识读取和修改，不能在读取后按文件名重新推断页序或表名。 */
async function processParts(
  format: DocumentFormat,
  data: Uint8Array<ArrayBuffer>,
  range?: string,
  edits?: Edits,
  summary?: Recalculation,
) {
  const { pkg, main } = await openDocument(format, data)
  if (edits && pkg.parts.some((p) => p.toLowerCase().startsWith('/_xmlsignatures/')))
    throw new Error('不修改已签名的文档')
  const load = async (part: string) => parse(checked(await pkg.text(part)))
  const doc = await load(main)
  const [namespace, root] = {
    docx: [word, 'document'],
    pptx: [presentation, 'presentation'],
    xlsx: [spreadsheet, 'workbook'],
  }[format]
  if (doc.namespace !== namespace || doc.local !== root) throw new Error('文档主部件与格式不符')
  const rels = checked(await pkg.relationships(main))
  const changed = new Map<string, Uint8Array>()
  const save = (part: string, root: Element) => changed.set(part.slice(1), strToU8(serialize(root)))
  const output: string[] = []
  const applied = new Set<string>()
  const item = (id: string, value: string, apply: (replacement: unknown) => void) => {
    if (!edits) output.push(`${id} ${value}`)
    else if (edits.has(id)) {
      if (applied.has(id)) throw new Error(`目标不唯一：${id}`)
      apply(edits.get(id))
      applied.add(id)
    }
  }
  const replace = (runs: Element[], value: unknown) => {
    if (typeof value !== 'string' || !runs.length)
      throw new Error('只能修改已有文字，替换值须是字符串')
    for (const [i, run] of runs.entries()) {
      run.children = [i === 0 ? value : '']
      if (run.namespace === word) run.attrs.set('xml:space', 'preserve')
    }
  }
  if (format === 'docx') {
    const settings = rels.part('settings')
    if (edits && settings && elements(await load(settings), word, 'documentProtection').length)
      throw new Error('不修改受保护的文档')
    const body = elements(doc, word, 'body')[0]
    if (!body) throw new Error('文档缺少正文')
    const paragraphs = elements(body, word, 'p')
    const selected = selection(range, paragraphs.length, 'P')
    output.push(`正文共 ${paragraphs.length} 段，含表格内段落`)
    for (const [i, p] of paragraphs.entries()) {
      if (!selected(i + 1)) continue
      const runs = elements(p, word, 't')
      item(`P${i + 1}`, runs.map(content).join(''), (value) => {
        if (
          ['fldChar', 'fldSimple', 'drawing', 'pict', 'br', 'tab', 'del', 'ins'].some(
            (k) => elements(p, word, k).length,
          ) ||
          elements(p, word, 'p').length !== 1
        )
          throw new Error(`P${i + 1} 包含复杂对象，不能整段替换`)
        replace(runs, value)
      })
    }
    if (edits) save(main, doc)
  } else {
    const slides = format === 'pptx'
    const entries = slides
      ? elements(doc, presentation, 'sldId')
      : elements(doc, spreadsheet, 'sheet')
    const selected = slides
      ? selection(range, entries.length, '')
      : (n: number) => !range || entries[n - 1]?.attrs.get('name') === range
    if (!entries.length || !entries.some((_, i) => selected(i + 1)))
      throw new Error('未找到指定页面或工作表')
    output.push(
      slides
        ? `共 ${entries.length} 页`
        : `共 ${entries.length} 张工作表，本次读取显示已有公式缓存，不执行重算`,
    )
    const shared = rels.part('sharedStrings')
    const strings =
      !slides && shared
        ? elements(await load(shared), spreadsheet, 'si').map((si) =>
            elements(si, spreadsheet, 't').map(content).join(''),
          )
        : []
    if (edits && !slides && elements(doc, spreadsheet, 'workbookProtection').length)
      throw new Error('不修改受保护的工作簿')
    for (const [i, entry] of entries.entries()) {
      if (!selected(i + 1)) continue
      const rel = rels.byId(entry.relation ?? '')
      if (!rel?.part || rel.kind !== (slides ? 'slide' : 'worksheet'))
        throw new Error('页面或工作表的关系无效')
      const part = await load(rel.part)
      if (slides && (part.namespace !== presentation || part.local !== 'sld'))
        throw new Error('幻灯片部件无效')
      const before = applied.size
      let invalidated = false
      if (slides) {
        const runs = elements(part, drawing, 't')
        output.push(`第 ${i + 1} 页，${runs.length} 个文本段`)
        for (const [j, run] of runs.entries())
          item(`S${i + 1}:T${j + 1}`, content(run), (value) => replace([run], value))
      } else {
        const name = entry.attrs.get('name')
        if (!name) throw new Error('工作表缺少名称')
        output.push(`工作表：${name}`)
        const sheet = elements(part, spreadsheet, 'sheetData')[0]
        if (!sheet) throw new Error('工作表缺少数据区')
        if (edits && elements(part, spreadsheet, 'sheetProtection').length)
          throw new Error('不修改受保护的工作表')
        const inputs = new Map<string, Input>()
        const formulas = new Map<string, Element>()
        // 数据表和数组的其他单元格可能包含旧的派生值，不按数值常量参与计算。
        let unsafeInputs = ['0', 'false'].includes(
          elements(doc, spreadsheet, 'calcPr')[0]?.attrs.get('fullPrecision') ?? '',
        )
        for (const c of elements(sheet, spreadsheet, 'c')) {
          const address = c.attrs.get('r')
          if (!address) throw new Error('单元格缺少地址')
          const id = `${name}!${address}`
          const formula = elements(c, spreadsheet, 'f')[0]
          let input = originalInput(c, formula)
          if (formula && ['array', 'dataTable'].includes(formula.attrs.get('t') ?? ''))
            unsafeInputs = true
          item(id, readCell(c, strings), (value) => {
            if (formula && (formula.attrs.get('t') ?? 'normal') !== 'normal')
              throw new Error(`不修改特殊公式：${id}`)
            const next = cellData(value, c.name.slice(0, -1))
            if (
              formula &&
              rels.part('calcChain') &&
              !next.content.startsWith(`<${c.name.slice(0, -1)}f>`)
            )
              throw new Error('有计算链时不能删除公式')
            c.attrs.set('t', next.type)
            c.cell = next.content
            input = next.input
          })
          if (summary) {
            if (inputs.has(address)) throw new Error(`单元格地址重复：${id}`)
            inputs.set(address, input)
            if (input !== null && typeof input === 'object') formulas.set(address, c)
          }
        }
        if (summary && formulas.size) {
          if (unsafeInputs)
            for (const address of formulas.keys()) inputs.set(address, { formula: '' })
          const cache = recalculate(inputs, summary)
          for (const [address, c] of formulas) writeCache(c, cache.get(address))
          invalidated = true
        }
      }
      if (invalidated || before !== applied.size) save(rel.part, part)
    }
    if (!slides && edits) {
      const calc = elements(doc, spreadsheet, 'calcPr')[0]
      if (calc) {
        calc.attrs.set('fullCalcOnLoad', '1')
        save(main, doc)
      }
    }
  }
  if (edits)
    for (const key of edits.keys()) if (!applied.has(key)) throw new Error(`未找到修改目标：${key}`)
  return { output: output.join('\n'), changed }
}

export async function inspectDocument(
  format: DocumentFormat,
  bytes: Uint8Array,
  range?: string,
): Promise<string> {
  return (await processParts(format, new Uint8Array(bytes), range)).output
}

export async function writeDocument(
  format: DocumentFormat,
  args: Record<string, unknown>,
  source?: Uint8Array,
  summary: Recalculation = { calculated: 0, skipped: 0 },
): Promise<Uint8Array> {
  summary.calculated = 0
  summary.skipped = 0
  if (!source) return createDocument(format, args, summary)
  const edits: Edits = new Map()
  for (const raw of list(record(args, ['edits']).edits, 'edits')) {
    const { target, value } = record(raw, ['target', 'value'])
    if (typeof target !== 'string' || !target || value === undefined || edits.has(target))
      throw new Error('修改目标缺失、重复或没有提供替换值')
    edits.set(target, value)
  }
  const bytes = new Uint8Array(source)
  const { changed } = await processParts(format, bytes, undefined, edits, summary)
  const original = checked(openZip(bytes))
  const files: Record<string, Uint8Array> = Object.create(null)
  const seen = new Set<string>()
  for (const path of original.paths) {
    if (path.endsWith('/')) continue
    const key = path.toLowerCase()
    if (
      seen.has(key) ||
      path.split('/').some((p) => !p || p === '.' || p === '..') ||
      path.includes('\\') ||
      key === '__proto__'
    )
      throw new Error('文档包含重复或无效的部件名')
    seen.add(key)
    files[path] = changed.get(path) ?? checked(await original.bytes(path))
    changed.delete(path)
  }
  if (changed.size) throw new Error('无法确定修改部件的原始路径')
  return zipSync(files)
}
