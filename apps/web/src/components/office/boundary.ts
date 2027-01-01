/**
 * 能力边界：自研引擎未显示的内容按种类计数，列为「未显示：图表 2、SmartArt 1」。
 * 预览（三种视图）与后台渲染页共用这里的名称与组合规则，同一份文件在两处列出的内容相同。
 */

import type {
  UnsupportedCounts as DocxCounts,
  UnsupportedKind as DocxKind,
} from '@qywork/ooxml/docx'
import type {
  UnsupportedCounts as PptxCounts,
  UnsupportedKind as PptxKind,
} from '@qywork/ooxml/pptx'
import type {
  UnsupportedCounts as XlsxCounts,
  UnsupportedKind as XlsxKind,
} from '@qywork/ooxml/xlsx'

/** 能力边界一行：按 `labels` 的顺序列出计数大于 0 的种类；都为 0 时为 `null`。 */
function boundaryText<K extends string>(
  counts: Partial<Record<K, number>>,
  labels: Readonly<Record<K, string>>,
): string | null {
  const parts: string[] = []
  for (const [kind, label] of Object.entries(labels) as [K, string][]) {
    const n = counts[kind] ?? 0
    if (n > 0) parts.push(`${label} ${n}`)
  }
  return parts.length > 0 ? `未显示：${parts.join('、')}` : null
}

/** 能力边界中各种类的名称，按此顺序列出。 */
const PPTX_LABEL: Record<PptxKind, string> = {
  chart: '图表',
  smartArt: 'SmartArt',
  ole: '嵌入对象',
  graphic: '其他对象',
  media: '音视频',
  ink: '墨迹',
  imageFormat: '图片',
  verticalText: '竖排文字',
  textWarp: '文字变形',
  tableStyle: '表格样式',
  effect3d: '三维效果',
  imageEffect: '图片效果',
  effect: '其他效果',
  math: '公式',
  animation: '动画',
  transition: '切换效果',
}

type BoundaryKind = Exclude<DocxKind, 'imageFormat' | 'vml'> | 'math'

/**
 * 能力边界中各种类的名称，按此顺序列出。无法绘制的图片格式（`imageFormat`）计入「图片」，无法转换的 VML（`vml`）
 * 计入「其他对象」：同一名称只列一次。
 */
const DOCX_LABEL: Record<BoundaryKind, string> = {
  picture: '图片',
  chart: '图表',
  smartArt: 'SmartArt',
  shape: '形状',
  group: '组合',
  canvas: '绘图画布',
  drawing: '其他对象',
  ole: '嵌入对象',
  math: '公式',
  contentPart: '墨迹',
  effect: '其他效果',
  frame: '图文框',
  floatingTable: '浮动表格',
  altChunk: '外部内容',
  subDocument: '子文档',
  footnote: '脚注',
  endnote: '尾注',
  comment: '批注',
  revision: '修订',
  dynamicField: '域',
  columns: '分栏',
  textDirection: '文字方向',
  lineNumbers: '行号',
  charGrid: '字符网格',
  artBorder: '艺术型页面边框',
  numberFormat: '编号格式',
  nesting: '嵌套过深的内容',
  decimalTab: '小数点对齐制表位',
  barTab: '竖线对齐制表位',
  ptab: '对齐方式选项卡',
  characterScale: '字符缩放',
  emphasisMark: '着重号',
  smallCaps: '小型大写字母',
  eastAsianLayout: '中文版式',
  fitText: '调整宽度',
  rtl: '从右向左',
  ruby: '拼音指南',
  softHyphen: '可选连字符',
}

/** 能力边界中各种类的名称，按此顺序列出。 */
const XLSX_LABEL: Record<XlsxKind, string> = {
  chart: '图表',
  otherSheet: '宏表与对话框表',
  graphic: '其他对象',
  textWarp: '文字变形',
  effect3d: '三维效果',
  effect: '其他效果',
  verticalText: '竖排文字',
  image: '图片',
  cellImage: '单元格内图片',
  pivotTable: '数据透视表',
  slicer: '切片器',
  sparkline: '迷你图',
  table: '表格样式',
  conditionalFormat: '条件格式',
  comment: '批注',
  control: '控件',
  oleObject: '嵌入对象',
}

/** pptx：全部幻灯片之和（`Presentation.unsupported`）。 */
export function pptxBoundary(unsupported: PptxCounts): string | null {
  return boundaryText(unsupported, PPTX_LABEL)
}

/** docx：`hiddenMath` 为各页未绘制的公式数之和；无法绘制的图片格式计入图片，无法转换的 VML 计入其他对象。 */
export function docxBoundary(u: DocxCounts, hiddenMath: number): string | null {
  return boundaryText<BoundaryKind>(
    {
      ...u,
      picture: (u.picture ?? 0) + (u.imageFormat ?? 0),
      drawing: (u.drawing ?? 0) + (u.vml ?? 0),
      math: hiddenMath,
    },
    DOCX_LABEL,
  )
}

/** xlsx 的一个工作表：工作簿级的宏表与对话框表一并列出，`undecodedImages` 为无法解码的图片数。 */
export function xlsxBoundary(
  book: XlsxCounts,
  sheet: XlsxCounts,
  undecodedImages: number,
): string | null {
  return boundaryText(
    {
      ...sheet,
      otherSheet: book.otherSheet ?? 0,
      image: (sheet.image ?? 0) + undecodedImages,
    },
    XLSX_LABEL,
  )
}
