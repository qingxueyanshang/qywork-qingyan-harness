/**
 * 后台渲染窗口的接口（队列见 `render/queue.ts`）：
 *
 * - `GET /api/render/next`：领取下一个任务，最长等待 `POLL_MS`；没有任务时为 204。
 * - `GET /api/render/file?job=<编号>`：任务文件的字节。路径由提交任务的工具解析与判定，本接口不接受路径参数。
 * - `POST /api/render/page?job=<编号>&key=&label=&width=&height=[&range=]`：交回一页，正文为 PNG。
 * - `POST /api/render/done?job=<编号>`：任务完成，正文为 `{ sheets, unsupported, missingFonts }`。
 * - `POST /api/render/fail?job=<编号>`：任务失败，正文为原因。
 *
 * 任务已结束（完成、失败或被调用方取消）时后三项返回 410，渲染窗口据此停止该任务。
 */

import type { RenderedSheet } from '@qywork/tools'
import type { ApiHandler } from './types.ts'
import { json } from './types.ts'

export const handleRenderApi: ApiHandler = async (url, req, d) => {
  if (!url.pathname.startsWith('/api/render/')) return null
  const queue = d.renders
  const id = url.searchParams.get('job') ?? ''
  const gone = () => json({ error: 'gone', message: '任务已结束' }, 410)
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /api/render/next': {
      const job = await queue.next(req.signal)
      return job ? json(job) : new Response(null, { status: 204 })
    }
    case 'GET /api/render/file': {
      const path = queue.file(id)
      return path ? new Response(Bun.file(path)) : gone()
    }
    case 'POST /api/render/page': {
      // 页的说明放在查询串中：请求头只能是 Latin-1，页标签含中文。
      const q = url.searchParams
      const ok = queue.page(id, {
        key: q.get('key') ?? '',
        label: q.get('label') ?? '',
        width: Number(q.get('width')),
        height: Number(q.get('height')),
        range: q.get('range'),
        png: new Uint8Array(await req.arrayBuffer()),
      })
      return ok ? json({ ok: true }) : gone()
    }
    case 'POST /api/render/done': {
      const body = (await req.json()) as {
        sheets: RenderedSheet[] | null
        unsupported: string | null
        missingFonts?: unknown
      }
      const missing = Array.isArray(body.missingFonts)
        ? body.missingFonts.filter((n): n is string => typeof n === 'string').slice(0, 100)
        : []
      return queue.done(id, body.sheets ?? null, body.unsupported ?? null, missing)
        ? json({ ok: true })
        : gone()
    }
    case 'POST /api/render/fail':
      return queue.fail(id, (await req.text()).slice(0, 2000)) ? json({ ok: true }) : gone()
    default:
      return null
  }
}
