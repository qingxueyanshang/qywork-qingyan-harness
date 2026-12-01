/**
 * 后台渲染窗口：外壳在启动时创建的不显示的窗口加载本页（`render.html`），以自研引擎渲染 Office 文件的页面。
 *
 * 本页循环向本机服务领取任务（`/api/render/next`，队列见服务端 `render/queue.ts`），读取文件，逐页绘制并交回 PNG，
 * 最后报告完成或失败。一次只处理一个任务。完成过任务且随后一次领取等待到期（服务空闲）时重新加载本页，
 * 释放已注册的字体与解码的图片。
 */

import { call } from './api.ts'
import { renderDocx } from './docx.ts'
import type { DocSummary, Emit } from './page.ts'
import { renderPptx } from './pptx.ts'
import { renderXlsx } from './xlsx.ts'

interface Job {
  readonly id: string
  readonly format: 'docx' | 'xlsx' | 'pptx'
  readonly name: string
}

const RENDERERS: Record<
  Job['format'],
  (bytes: Uint8Array<ArrayBuffer>, emit: Emit) => Promise<DocSummary>
> = {
  docx: renderDocx,
  xlsx: renderXlsx,
  pptx: renderPptx,
}

/** 服务不可达时（重启中）重试的间隔。 */
const RETRY_MS = 2000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function png(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('页面图编码失败'))),
      'image/png',
    ),
  )
}

async function run(job: Job): Promise<void> {
  const q = `job=${encodeURIComponent(job.id)}`
  try {
    const file = await call(`/api/render/file?${q}`)
    if (file.status === 410) return
    if (!file.ok) throw new Error(`无法读取 ${job.name}（${file.status}）`)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const summary = await RENDERERS[job.format](bytes, async (page) => {
      // 页的说明放在查询串中：请求头只能是 Latin-1，页标签含中文。
      const meta = new URLSearchParams({
        key: page.key,
        label: page.label,
        width: String(page.canvas.width),
        height: String(page.canvas.height),
        ...(page.range !== null ? { range: page.range } : {}),
      })
      const res = await call(`/api/render/page?${q}&${meta}`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: await png(page.canvas),
      })
      return res.ok
    })
    await call(`/api/render/done?${q}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(summary),
    })
  } catch (e) {
    await call(`/api/render/fail?${q}`, {
      method: 'POST',
      body: e instanceof Error ? e.message : String(e),
    }).catch(() => {})
  }
}

async function loop(): Promise<void> {
  let worked = false
  for (;;) {
    let res: Response
    try {
      res = await call('/api/render/next')
    } catch {
      await sleep(RETRY_MS)
      continue
    }
    if (res.status === 204) {
      if (worked) location.reload()
      continue
    }
    if (!res.ok) {
      await sleep(RETRY_MS)
      continue
    }
    await run((await res.json()) as Job)
    worked = true
  }
}

void loop()
