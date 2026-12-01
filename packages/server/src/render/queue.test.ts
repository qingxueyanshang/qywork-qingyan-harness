/**
 * 覆盖 `render/queue.ts`：没有渲染窗口时立即答复、领取与交回、取消后丢弃、领取与交回的期限、超时后渲染窗口仍在处理时的等待；
 * 以及 `api/render.ts` 的接口经队列交付任务、文件与页面。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NO_RENDERER } from '@qywork/tools'
import { handleRenderApi } from '../api/render.ts'
import type { ApiRequestDeps } from '../api/types.ts'
import { RenderQueue } from './queue.ts'

const FAST = { poll: 200, pickup: 100, progress: 150 }
const signal = () => new AbortController().signal
const page = (key: string) => ({
  key,
  label: `第 ${key} 页`,
  width: 2,
  height: 2,
  range: null,
  png: new Uint8Array([1]),
})

describe('渲染队列', () => {
  test('不是由桌面端启动且渲染窗口从未领取任务：立即答复没有渲染窗口', async () => {
    const q = new RenderQueue(false, FAST)
    expect(await q.render('/x/a.pptx', 'pptx', signal())).toEqual({
      ok: false,
      message: NO_RENDERER,
    })
  })

  test('领取、交回各页并完成：结果按交回顺序包含全部页面', async () => {
    const q = new RenderQueue(true, FAST)
    const pending = q.render('/x/a.pptx', 'pptx', signal())
    const job = await q.next(signal())
    expect(job).toMatchObject({ format: 'pptx', name: 'a.pptx' })
    expect(q.file(job!.id)).toBe('/x/a.pptx')
    expect(q.page(job!.id, page('1'))).toBe(true)
    expect(q.page(job!.id, page('2'))).toBe(true)
    expect(q.done(job!.id, null, '图表 1', ['微软雅黑'])).toBe(true)
    const got = await pending
    expect(got.ok && got.pages.map((p) => p.key)).toEqual(['1', '2'])
    expect(got.ok && got.unsupported).toBe('图表 1')
    expect(got.ok && got.missingFonts).toEqual(['微软雅黑'])
    // 结束后的交回被拒绝，渲染窗口据此停止。
    expect(q.page(job!.id, page('3'))).toBe(false)
    expect(q.file(job!.id)).toBeNull()
  })

  test('正在等待领取的渲染窗口立即取得新任务', async () => {
    const q = new RenderQueue(true, { ...FAST, poll: 5_000 })
    const waiting = q.next(signal())
    const pending = q.render('/x/b.docx', 'docx', signal())
    const job = await waiting
    expect(job?.format).toBe('docx')
    q.fail(job!.id, '无法解析：corrupt')
    expect(await pending).toEqual({ ok: false, message: '页面渲染失败：无法解析：corrupt' })
  })

  test('调用方取消后任务结束，渲染窗口之后的交回被拒绝', async () => {
    const q = new RenderQueue(true, FAST)
    const ctrl = new AbortController()
    const pending = q.render('/x/a.pptx', 'pptx', ctrl.signal)
    const job = await q.next(signal())
    ctrl.abort()
    expect(await pending).toEqual({ ok: false, message: '渲染已取消' })
    expect(q.page(job!.id, page('1'))).toBe(false)
  })

  test('无人领取或领取后不再交回：到期答复渲染窗口未响应', async () => {
    const q = new RenderQueue(true, FAST)
    const unclaimed = await q.render('/x/a.pptx', 'pptx', signal())
    expect(unclaimed.ok).toBe(false)
    expect(!unclaimed.ok && unclaimed.message).toContain('渲染窗口未响应')
    const pending = q.render('/x/a.pptx', 'pptx', signal())
    await q.next(signal())
    const stalled = await pending
    expect(!stalled.ok && stalled.message).toContain('渲染窗口未响应')
  })

  /**
   * 原始失败形状（macOS 持续集成）：首个任务超时后渲染窗口仍在处理它，其后的任务只等待 `pickup` 即答复未响应，
   * 模型重试数次后停止，渲染窗口始终来不及领取。渲染窗口再次请求领取之前，新任务按「正在处理其他任务」等待。
   */
  test('已领取的任务超时后渲染窗口仍在处理它：其后的任务等待到渲染窗口再次领取', async () => {
    const q = new RenderQueue(true, FAST)
    const first = q.render('/x/a.docx', 'docx', signal())
    await q.next(signal())
    expect((await first).ok).toBe(false)
    const second = q.render('/x/b.docx', 'docx', signal())
    // 长于 pickup（100），短于 pickup + progress（250）。
    await Bun.sleep(160)
    const job = await q.next(signal())
    expect(job?.name).toBe('b.docx')
    q.page(job!.id, page('1'))
    q.done(job!.id, null, null, [])
    expect((await second).ok).toBe(true)
  })

  test('没有交回任何页面就报告完成：按失败答复', async () => {
    const q = new RenderQueue(true, FAST)
    const pending = q.render('/x/empty.xlsx', 'xlsx', signal())
    const job = await q.next(signal())
    q.done(job!.id, [], null, [])
    expect(await pending).toEqual({ ok: false, message: '页面渲染失败：文件中没有可渲染的页面' })
  })

  test('领取请求到期时没有任务：返回 null', async () => {
    const q = new RenderQueue(true, FAST)
    expect(await q.next(signal())).toBeNull()
  })
})

describe('渲染接口', () => {
  test('领取任务、读取文件、交回页面与完成，任务结束后返回 410', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-render-api-'))
    const file = join(dir, 'a.pptx')
    await writeFile(file, 'bytes')
    const renders = new RenderQueue(true, { ...FAST, progress: 5_000 })
    const d = { renders } as unknown as ApiRequestDeps
    const call = (path: string, init: RequestInit = {}) => {
      const url = new URL(`http://127.0.0.1${path}`)
      return handleRenderApi(url, new Request(url.href, init), d)
    }
    const pending = renders.render(file, 'pptx', signal())
    const job = (await (await call('/api/render/next'))!.json()) as { id: string }
    expect(await (await call(`/api/render/file?job=${job.id}`))!.text()).toBe('bytes')
    const head = { key: '1', label: '第 1 页', width: 3, height: 4, range: null }
    const posted = await call(
      `/api/render/page?job=${job.id}&key=1&label=${encodeURIComponent('第 1 页')}&width=3&height=4`,
      {
        method: 'POST',
        body: new Uint8Array([9, 9]),
      },
    )
    expect(posted!.status).toBe(200)
    await call(`/api/render/done?job=${job.id}`, {
      method: 'POST',
      body: JSON.stringify({ sheets: null, unsupported: null }),
    })
    const got = await pending
    expect(got.ok && got.pages[0]).toMatchObject({ ...head, png: new Uint8Array([9, 9]) })
    expect((await call(`/api/render/file?job=${job.id}`))!.status).toBe(410)
  })
})
