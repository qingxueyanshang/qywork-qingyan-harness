/** 移动端共用的结构化文档参数与回执。文件权限、版本和提交由执行宿主处理。 */
import type { ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import type { Recalculation } from './mobile-calc.ts'
import type { DocumentFormat } from './mobile-create.ts'

const guides = {
  docx: '新建：{"path":"报告.docx","paragraphs":["标题","第一段正文"]}。每项一段，多段时首段使用标题样式。修改：{"path":"报告.docx","edits":[{"target":"P2","value":"修改后的正文"}]}。简单段落按首个文本段的样式替换，不处理域或图形，不回填目录页码。',
  pptx: '新建：{"path":"演示.pptx","slides":[{"title":"标题","body":"正文"}]}。每页含标题和可选正文，均为可编辑文本框。修改：{"path":"演示.pptx","edits":[{"target":"S1:T2","value":"修改后的正文"}]}。按页码和页内文本段编号定位，不修改版式。',
  xlsx: '新建：{"path":"明细.xlsx","sheets":[{"name":"统计","rows":[["单价","数量","合计"],[2,3,{"formula":"A2*B2"}]]}]}。修改：{"path":"明细.xlsx","edits":[{"target":"统计!B2","value":4}]}。值可为数字、文本、布尔、null 或公式对象。公式不加等号，支持本表单元格、数字、四则运算和 SUM、MIN、MAX、AVERAGE、COUNT 单区域函数。保存时重算支持的本表数值公式；循环、除零、跨表和不支持的公式不写缓存。读取只显示已有缓存。',
}
export const pathField = {
  type: 'string',
  description: '当前项目中的 .docx、.pptx 或 .xlsx 文件路径',
}
const string = { type: 'string' }
const cell = {
  anyOf: [
    string,
    { type: 'number' },
    { type: 'boolean' },
    { type: 'null' },
    {
      type: 'object',
      properties: { formula: string },
      required: ['formula'],
      additionalProperties: false,
    },
  ],
}
const array = (items: object) => ({ type: 'array', minItems: 1, items })
export const target = (args: Record<string, unknown>) =>
  typeof args.path === 'string' ? args.path : null
const common = { category: 'office', facet: '文档' } as const

export const guideSpec: Omit<ToolSpec, 'fn'> = {
  ...common,
  name: 'read_office_guide',
  verb: '读取',
  object: (args) => `${String(args.format)} 制作说明`,
  summary: '获取移动文档制作说明',
  description: '制作或修改文件前读取对应格式的操作说明。',
  parameters: {
    type: 'object',
    properties: { format: { type: 'string', enum: Object.keys(guides) } },
    required: ['format'],
    additionalProperties: false,
  },
  permissionEffect: 'read',
  parallelSafe: true,
}

export const readSpec: Omit<ToolSpec, 'fn'> = {
  ...common,
  name: 'read_office',
  verb: '读取',
  summary: '读取 Word / PPT / Excel 的结构与文字',
  description: '读取正文段落、幻灯片文本段或单元格和公式缓存。修改前须先读取；不渲染页面。',
  parameters: {
    type: 'object',
    properties: {
      path: pathField,
      range: { type: 'string', description: 'Word 段落 P1-P5、PPT 页码 1-3 或 Excel 工作表名' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  permissionEffect: 'read',
  targetExtractor: target,
  parallelSafe: true,
}

export const writeSpec: Omit<ToolSpec, 'fn'> = {
  ...common,
  name: 'write_office',
  verb: '制作',
  summary: '以结构化内容制作或修改 Word / PPT / Excel',
  description:
    '先用 read_office_guide 读取对应格式说明。新建时按后缀提供 paragraphs、slides 或 sheets 之一。已有文件须先用 read_office 读取，再仅提供 edits。Excel 保存时仅重算支持的本表数值公式。不执行脚本、不渲染、不导出 PDF。',
  parameters: {
    type: 'object',
    properties: {
      path: pathField,
      paragraphs: array(string),
      slides: array({
        type: 'object',
        properties: { title: string, body: string },
        required: ['title'],
        additionalProperties: false,
      }),
      sheets: array({
        type: 'object',
        properties: { name: string, rows: array(array(cell)) },
        required: ['name', 'rows'],
        additionalProperties: false,
      }),
      edits: array({
        type: 'object',
        properties: {
          target: { type: 'string', description: '读取结果中的 P1、S1:T1 或 统计!A1 等编号' },
          value: cell,
        },
        required: ['target', 'value'],
        additionalProperties: false,
      }),
    },
    required: ['path'],
    additionalProperties: false,
  },
  requireOneOf: [['paragraphs', 'slides', 'sheets', 'edits']],
  permissionEffect: 'write',
  targetExtractor: target,
  parallelSafe: false,
}

export function mobileGuide(
  format: unknown,
  pages = '本机不提供页面渲染或 PDF 导出。',
): ToolOutcome {
  if (format !== 'docx' && format !== 'pptx' && format !== 'xlsx')
    return { status: 'failure', executed: false, message: '格式须为 docx、pptx 或 xlsx' }
  return {
    status: 'success',
    message: `使用 write_office 的结构化参数，不执行脚本。新建不覆盖；修改前用 read_office 读取原件和目标编号。${guides[format]}查看页面需要执行端提供文档渲染服务且模型接受图片。${pages}`,
  }
}

export function savedDocument(
  path: string,
  format: DocumentFormat,
  edit: boolean,
  sha256: string,
  bytes: number,
  recalculation: Recalculation,
): ToolOutcome {
  const { calculated, skipped } = recalculation
  const note =
    calculated || skipped
      ? `已重算 ${calculated} 个公式。${skipped ? `${skipped} 个公式未能重算，已保留公式但未写入缓存。` : ''}`
      : ''
  return {
    status: 'success',
    message: `已${edit ? '修改' : '创建'} ${path}。${note}未渲染页面或导出 PDF。`,
    data: { path, format, sha256, bytes, ...(format === 'xlsx' ? { recalculation } : {}) },
    fileChanges: [{ path, changeType: edit ? 'modified' : 'created' }],
  }
}
