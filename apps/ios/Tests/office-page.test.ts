/** 覆盖 iOS 离线页读取画布和 PDF 图像封装。画布按行标记颜色，模拟整页回读失败的 WebKit。 */
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { inflateSync } from 'node:zlib'
import { writeDocument } from '../../../packages/tools/src/office/mobile-document.ts'

test('PDF 按行分块回读，保留末行且不接受中途损坏的页面', async () => {
  const renderer = resolve(import.meta.dir, '../../web/src/render')
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../Local/office-page.ts')],
    target: 'browser',
    format: 'iife',
    files: {
      [resolve(renderer, 'docx.ts')]: `export async function renderDocx(_, emit) {
        await emit({ key:'1', canvas: globalThis.page() }); return {}
      }`,
      [resolve(renderer, 'pptx.ts')]: 'export function renderPptx() {}',
      [resolve(renderer, 'xlsx.ts')]: 'export function renderXlsx() {}',
    },
  })
  const width = 1024,
    height = 535
  let damaged = false
  function getImageData(x: number, y: number, w: number, h: number) {
    if (x !== 0 || w !== width || 4 * w * h > 1024 * 1024) throw Error('读取范围超限')
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < h; i++) {
      data.fill((y + i) % 251, i * w * 4, (i + 1) * w * 4)
    }
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    if (damaged && y > 0) data[3] = 0
    return { data }
  }
  const render = runInNewContext(`${await build.outputs[0]!.text()}\nglobalThis.officeRender`, {
    page: () => ({ width, height, getContext: () => ({ getImageData }) }),
    TextEncoder,
    TextDecoder,
    ReadableStream,
    CompressionStream,
    DecompressionStream,
    Response,
    atob,
    btoa,
  })
  const data = await writeDocument('docx', { paragraphs: ['内容'] })
  const job = { format: 'docx', action: 'pdf', data: Buffer.from(data).toString('base64') }
  const pdf = Buffer.from((await render(job)).pdf, 'base64')
  const pos = pdf.indexOf('stream\n')
  expect(pos).toBeGreaterThan(0)
  const rgb = inflateSync(pdf.subarray(pos + 7, pdf.indexOf('\nendstream', pos)))
  const expected = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) expected.fill(y % 251, y * width * 3, (y + 1) * width * 3)
  expect(rgb.equals(expected)).toBe(true)
  damaged = true
  await expect(render(job)).rejects.toThrow('透明像素')
})
