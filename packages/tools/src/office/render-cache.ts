/**
 * 渲染缓存：`RenderPort` 的结果写入 `<cache_dir>/<sha256>/`，格式与 worker 读取的清单相同（`render.py` 的 `render`、`view`）。
 * worker 只读取缓存中的页面图并按 `region` 裁出局部，不自行渲染 docx、xlsx、pptx。
 *
 * `manifest.json` 最后写入：该文件存在即表示本份渲染完整，worker 与本模块都据此判断缓存命中。
 * 缓存按文件字节的哈希区分，同一哈希的文件不重复渲染。
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolContext } from '@qywork/agent'
import { NO_RENDERER, type RenderedSheet, type RenderFormat, RenderPort } from './render-port.ts'

/** 清单中记录的渲染器，与 worker 中办公软件渲染时记录的字段相同。 */
const RENDERER = { progid: 'qywork-ooxml', product: 'QyWork', version: null }

/** 渲染结果的摘要：页数（xlsx 为各工作表的页数）与未显示的内容。 */
export interface RenderSummary {
  readonly pages: number
  readonly sheets: readonly RenderedSheet[] | null
  readonly unsupported: string | null
}

interface Manifest {
  readonly pages: readonly unknown[]
  readonly sheets: readonly RenderedSheet[] | null
  readonly unsupported?: string | null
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
  if (cached !== null) return summary(JSON.parse(cached) as Manifest)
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
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  return summary(manifest)
}

function summary(m: Manifest): RenderSummary {
  return { pages: m.pages.length, sheets: m.sheets, unsupported: m.unsupported ?? null }
}
