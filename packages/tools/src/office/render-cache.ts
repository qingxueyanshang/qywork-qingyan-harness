/**
 * 渲染缓存：`RenderPort` 的结果写入 `<cache_dir>/<sha256>/`，格式与 worker 读取的清单相同（`render.py` 的 `render`、`view`）。
 * worker 只读取缓存中的页面图并按 `region` 裁出局部，不自行渲染 docx、xlsx、pptx。
 *
 * `manifest.json` 最后写入：该文件存在即表示本份渲染完整，worker 与本模块都据此判断缓存命中。
 * 缓存按文件字节的哈希区分，同一哈希的文件不重复渲染；以其他字体代替了缺少的字体的渲染结果除外，
 * 安装字体后再次查看须重新绘制。
 */

import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolContext } from '@qywork/agent'
import { NO_RENDERER, type RenderedSheet, type RenderFormat, RenderPort } from './render-port.ts'

/** 清单中记录的渲染器，与 worker 中办公软件渲染时记录的字段相同。 */
const RENDERER = { progid: 'qywork-ooxml', product: 'QyWork', version: null }

/** 渲染结果的摘要：页数（xlsx 为各工作表的页数）、未显示的内容与主机缺少的字体。 */
export interface RenderSummary {
  readonly pages: number
  readonly sheets: readonly RenderedSheet[] | null
  readonly unsupported: string | null
  readonly missingFonts: readonly string[]
}

interface Manifest {
  readonly pages: readonly unknown[]
  readonly sheets: readonly RenderedSheet[] | null
  readonly unsupported?: string | null
  readonly missing_fonts?: readonly string[]
}

/**
 * 确保 `path`（字节哈希 `sha`）的渲染缓存存在。失败时为一句原因（没有渲染窗口、渲染窗口未响应、渲染失败）。
 */
export async function ensureRendered(
  ctx: Pick<ToolContext, 'port' | 'signal'>,
  path: string,
  format: RenderFormat,
  cacheDir: string,
  sha: string,
): Promise<RenderSummary | string> {
  const dir = join(cacheDir, sha)
  const cached = await readFile(join(dir, 'manifest.json'), 'utf8').catch(() => null)
  const reuse = cached === null ? null : (JSON.parse(cached) as Manifest)
  if (reuse !== null && !reuse.missing_fonts?.length) return summary(reuse)
  const port = ctx.port(RenderPort)
  if (!port) return NO_RENDERER
  const result = await port.render(path, format, ctx.signal)
  if (!result.ok) return result.message
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const pages = []
  for (const [i, page] of result.pages.entries()) {
    const png = join(dir, `page-${i + 1}.png`)
    await writeFile(png, page.png)
    pages.push({
      key: page.key,
      label: page.label,
      png,
      width: page.width,
      height: page.height,
      ...(page.range !== null ? { range: page.range } : {}),
    })
  }
  const manifest = {
    sha256: sha,
    format,
    dpi: 200,
    pages,
    sheets: result.sheets,
    pdf: null,
    renderer: RENDERER,
    unsupported: result.unsupported,
    missing_fonts: result.missingFonts,
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  return summary(manifest)
}

/**
 * 把渲染缓存中 `sha` 的页面图复制到 `dir`（已判定可写的绝对路径）：`page-01.png` 起按页码命名（xlsx 的页按「工作表名-页码」），
 * 最后写入 `pages.json`（来源、哈希与各页）。目录中原有的 `page-*.png` 与 `pages.json` 先删除：读取方以 `pages.json` 判断
 * 一次保存已完成，旧文件留下时会被当作本次的页面。返回保存的文件（含 `pages.json`）。
 */
export async function savePages(
  cacheDir: string,
  sha: string,
  source: string,
  dir: string,
): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(cacheDir, sha, 'manifest.json'), 'utf8')) as {
    pages: { key: string; label: string; png: string; width: number; height: number }[]
  }
  await mkdir(dir, { recursive: true })
  for (const name of await readdir(dir)) {
    if (/^page-.*\.png$/i.test(name) || name === 'pages.json')
      await rm(join(dir, name), { force: true })
  }
  const saved: string[] = []
  const pages = []
  for (const page of manifest.pages) {
    const tag = /^\d+$/.test(page.key)
      ? page.key.padStart(2, '0')
      : page.key.replace(/[\\/:*?"<>|\s]+/g, '-')
    const file = join(dir, `page-${tag}.png`)
    await copyFile(page.png, file)
    saved.push(file)
    pages.push({
      key: page.key,
      label: page.label,
      file: `page-${tag}.png`,
      width: page.width,
      height: page.height,
    })
  }
  const index = join(dir, 'pages.json')
  await writeFile(index, JSON.stringify({ source, sha256: sha, pages }), 'utf8')
  return [...saved, index]
}

function summary(m: Manifest): RenderSummary {
  return {
    pages: m.pages.length,
    sheets: m.sheets,
    unsupported: m.unsupported ?? null,
    missingFonts: m.missing_fonts ?? [],
  }
}
