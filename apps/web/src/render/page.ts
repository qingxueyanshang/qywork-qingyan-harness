/** 三种格式的渲染器共用的输出约定与画布、图片解码。 */

import type { CreateCanvas, ImageDecoder, PaintCanvas } from '@qywork/ooxml/drawingml'

/** 页面图的分辨率：每英寸 200 像素，与 PDF 原件的栅格化相同。 */
export const DPI = 200

/** 一页渲染结果。`key` 为页码（xlsx 为「工作表名:页码」），`range` 只有 xlsx 的页有。 */
export interface PageOut {
  readonly key: string
  readonly label: string
  readonly range: string | null
  readonly canvas: HTMLCanvasElement
}

/** 交回一页；任务已结束（被取消）时为 false，渲染器随即停止。 */
export type Emit = (page: PageOut) => Promise<boolean>

export interface SheetOut {
  readonly name: string
  readonly pages: number
  readonly ranges: readonly string[] | null
  readonly hidden?: true
}

export interface DocSummary {
  readonly sheets: readonly SheetOut[] | null
  /** 引擎未显示的内容清单（「图表 2、SmartArt 1」）；全部显示时为 null。 */
  readonly unsupported: string | null
  /** 文件本身使用而主机没有、文件也未嵌入的字体名；页面中这些文字以其他字体绘制。 */
  readonly missingFonts: readonly string[]
}

/** 白底的不透明画布。 */
export function pageCanvas(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('无法创建画布')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  return { canvas, ctx }
}

/** 引擎声明的 Canvas 子集与 DOM 的类型无法互相赋值，按结构转换；运行时接口相同。 */
export const createCanvas: CreateCanvas = (width, height) =>
  new OffscreenCanvas(Math.max(1, width), Math.max(1, height)) as unknown as PaintCanvas

export const decoder: ImageDecoder = {
  file: (bytes, type) => createImageBitmap(new Blob([bytes.slice()], { type })),
  pixels: (width, height, data) => createImageBitmap(new ImageData(data, width, height)),
}

/** 能力边界一行（`boundary.ts`，「未显示：…」）中的清单部分。 */
export function boundaryList(text: string | null): string | null {
  return text === null ? null : text.replace(/^未显示：/, '')
}
