/** 选页、局部查看、导出参数与宿主的文件系统无关。 */
import type { ToolSpec } from '@qywork/agent/loop'
import type { ImageRegion } from '../image.ts'
import { pathField, target } from './mobile-specs.ts'

export const pageOptions = {
  pages: {
    type: 'array',
    items: { type: 'string' },
    description: '页码，可一次提供多页，默认第 1 页；xlsx 写「工作表名:页码」',
  },
  region: {
    type: 'object',
    properties: {
      left: { type: 'number' },
      top: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
    },
    required: ['left', 'top', 'width', 'height'],
    additionalProperties: false,
    description:
      '可选，按页面比例（0 到 1）指定局部区域，从原始渲染图裁剪并放大到长边 1568（至多 4 倍）。' +
      '整页图缩小发送，细线、描边、残影、小字要用它放大后再判断',
  },
  save_to: {
    type: 'string',
    description:
      '可选，把渲染出的页面原图（PNG，渲染分辨率，不缩放；给出 region 时为局部原图）保存到工作区。' +
      '一页时可写 .png 文件路径；写目录时每页保存为「文件名-p页码.png」，多页时必须写目录。' +
      '已存在的文件不覆盖，改名追加 -2、-3，回执写明保存位置',
  },
}

export function regionOf(v: unknown): ImageRegion | null {
  if (!v || typeof v !== 'object') return null
  const r = v as Record<string, unknown>
  const n = (k: string) => Math.min(1, Math.max(0, Number(r[k])))
  const out = { left: n('left'), top: n('top'), width: n('width'), height: n('height') }
  return Object.values(out).every(Number.isFinite) && out.width > 0 && out.height > 0 ? out : null
}

const common = {
  category: 'office',
  facet: '文档',
  permissionEffect: 'write',
  targetExtractor: target,
  parallelSafe: false,
} as const

export const viewSpec: Omit<ToolSpec, 'fn'> = {
  ...common,
  name: 'view_office',
  verb: '查看',
  summary: '查看 Word / PPT / Excel 页面',
  description:
    '将 Word / PPT / Excel 指定页面渲染为图片，可用 save_to 保存原图。当前模型须支持图片输入。不接受 PDF 原件。',
  parameters: {
    type: 'object',
    properties: { path: pathField, ...pageOptions },
    required: ['path'],
    additionalProperties: false,
  },
}

export const pdfSpec: Omit<ToolSpec, 'fn'> = {
  ...common,
  name: 'export_office_pdf',
  verb: '导出',
  summary: '将 Word / PPT / Excel 导出为图像型 PDF',
  description:
    '将本机 Word / PPT / Excel 的全部渲染页无损封装为图像型 PDF，不含可检索文字。仅在需要交付 PDF 时使用，查看页面用 view_office。',
  parameters: {
    type: 'object',
    properties: {
      path: pathField,
      output: {
        type: 'string',
        description: '可选，项目内 .pdf 路径；默认同目录同名，不覆盖已有文件',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
}
