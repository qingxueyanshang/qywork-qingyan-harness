/** 隔离页面仅处理宿主传入的文档字节，不访问文件系统或控制端。 */
import { renderLayout } from '../../../packages/tools/src/office/mobile-document.ts'
import {
  opaqueRgb,
  type PdfImage,
  packImagePdf,
} from '../../../packages/tools/src/office/mobile-pdf-data.ts'
import { renderDocx } from '../../web/src/render/docx.ts'
import type { PageOut } from '../../web/src/render/page.ts'
import { renderPptx } from '../../web/src/render/pptx.ts'
import { renderXlsx } from '../../web/src/render/xlsx.ts'

const engines = { docx: renderDocx, pptx: renderPptx, xlsx: renderXlsx }
interface Job {
  data: string
  format: keyof typeof engines
  action: 'view' | 'pdf'
  pages?: string[]
  region?: { left: number; top: number; width: number; height: number }
  save: boolean
}

function encode(bytes: Uint8Array) {
  const blocks: string[] = []
  for (let i = 0; i < bytes.length; i += 16384)
    blocks.push(String.fromCharCode(...bytes.subarray(i, i + 16384)))
  return btoa(blocks.join(''))
}

function png(canvas: HTMLCanvasElement) {
  const encoded = canvas.toDataURL('image/png')
  if (!encoded.startsWith('data:image/png;base64,')) throw new Error('页面编码失败')
  return encoded.slice(encoded.indexOf(',') + 1)
}

function view({ canvas, key, label }: PageOut, job: Job) {
  const r = job.region
  const { width, height } = canvas
  const x = r ? Math.round(width * r.left) : 0,
    y = r ? Math.round(height * r.top) : 0
  const w = r ? Math.round(width * Math.min(1, r.left + r.width)) - x : width
  const h = r ? Math.round(height * Math.min(1, r.top + r.height)) - y : height
  if (w < 1 || h < 1) throw new Error('所选区域没有像素')
  const copy = (scale: number) => {
    if (!r && scale === 1) return png(canvas)
    const dest = document.createElement('canvas')
    dest.width = Math.max(1, Math.round(w * scale))
    dest.height = Math.max(1, Math.round(h * scale))
    try {
      const context = dest.getContext('2d', { alpha: false })
      if (!context) throw new Error('无法创建页面图')
      context.drawImage(canvas, x, y, w, h, 0, 0, dest.width, dest.height)
      return png(dest)
    } finally {
      dest.width = 0
    }
  }
  const scale = Math.min(r ? 4 : 1, 1568 / Math.max(w, h))
  const data = copy(scale)
  return {
    key,
    label: r ? `${label} · 局部` : label,
    mime: 'image/png',
    data,
    ...(job.save ? { original: scale === 1 ? data : copy(1) } : {}),
  }
}

async function pdfImage(canvas: HTMLCanvasElement): Promise<PdfImage> {
  const { width, height } = canvas
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法读取原页面')
  // 逐行带回读并压缩，避免 WebKit 在一次同步跨进程调用中复制整页。每块都必须完整且不透明。
  const rows = Math.max(1, Math.floor((1024 * 1024) / (4 * width)))
  let y = 0
  const pixels = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const count = Math.min(rows, height - y)
      const rgba = context.getImageData(0, y, width, count).data
      const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength)
      controller.enqueue(opaqueRgb(bytes, width, count))
      y += count
      if (y === height) controller.close()
    },
  })
  const stream = pixels.pipeThrough(new CompressionStream('deflate'))
  return { width, height, data: new Uint8Array(await new Response(stream).arrayBuffer()) }
}

async function officeRender(job: Job) {
  const bytes = Uint8Array.from(atob(job.data), (c) => c.charCodeAt(0))
  const layout = await renderLayout(job.format, bytes)
  const pages: string[] = []
  const selected = new Map<string, ReturnType<typeof view>>()
  const images: PdfImage[] = []
  const summary = await engines[job.format](bytes, async (page) => {
    const { key, canvas } = page
    try {
      pages.push(key)
      if (job.action === 'pdf') images.push(await pdfImage(canvas))
      else if (job.pages?.length ? job.pages.includes(key) : pages.length === 1)
        selected.set(key, view(page, job))
      return true
    } finally {
      canvas.width = 0
    }
  })
  if (!pages.length || (layout.format === 'pptx' && pages.length !== layout.slides))
    throw new Error('没有完整的渲染页')
  const meta = { ...summary, totalPages: pages.length }
  if (job.action === 'pdf') {
    if (summary.unsupported)
      throw new Error(`渲染器未显示以下内容，未导出 PDF：${summary.unsupported}`)
    return {
      ...meta,
      pdf: encode(packImagePdf(images, layout.format === 'pptx' ? layout.points : null)),
    }
  }
  const wanted = job.pages?.length ? job.pages : [pages[0]!]
  return {
    ...meta,
    images: wanted.map((key) => {
      const image = selected.get(key)
      if (!image) throw new Error(`未找到页面：${key}。Excel 请使用「工作表名:页码」。`)
      return image
    }),
  }
}

Object.assign(globalThis, { officeRender })
