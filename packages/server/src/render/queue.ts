/**
 * 页面渲染的任务队列：工具提交渲染任务（`RenderPort`），桌面端的后台渲染窗口经 `/api/render/*` 领取任务、读取文件、
 * 逐页交回 PNG 并报告完成。队列只在内存中，服务重启时进行中的任务以失败结束，由工具报告。
 *
 * - 渲染窗口以等待领取（`next`）的请求表明在线。由桌面端启动时（`expectRenderer`）渲染窗口随外壳创建，
 *   任务等待它领取；否则从未领取过任务时判定为没有渲染窗口（命令行运行），立即答复。
 * - 等待领取的任务在 `pickup` 内未被领取即判定为未响应；渲染窗口正在处理其他任务时另加 `progress`。
 * - 已领取的任务连续 `progress` 没有交回页面即判定为未响应：一页通常在一秒内绘制完成。
 * - 任务被调用方取消后，渲染窗口随后交回的页面与结果被丢弃。
 */

import { randomUUID } from 'node:crypto'
import {
  NO_RENDERER,
  type RenderedPage,
  type RenderedSheet,
  type RenderFormat,
  type RenderResult,
} from '@qywork/tools'

/** 队列的三个期限（毫秒）。测试注入较短的值，不按真实时间等待。 */
export interface RenderLimits {
  /** 领取请求的最长等待时间。服务端连接的空闲上限为 255 秒，此值远小于它。 */
  readonly poll: number
  /** 任务等待渲染窗口领取的时间（页面重新加载、外壳刚启动）。 */
  readonly pickup: number
  /** 已领取的任务两次交回之间的最长间隔。 */
  readonly progress: number
}

const LIMITS: RenderLimits = { poll: 25_000, pickup: 15_000, progress: 90_000 }

const NOT_RESPONDING = '渲染窗口未响应，本次未渲染页面；文件的读取、制作与结构检查不受影响。'

/** 交给渲染窗口的任务说明。文件字节经 `/api/render/file` 读取。 */
export interface RenderJobInfo {
  readonly id: string
  readonly format: RenderFormat
  readonly name: string
}

interface Job extends RenderJobInfo {
  readonly path: string
  readonly pages: RenderedPage[]
  readonly finish: (result: RenderResult) => void
  timer: ReturnType<typeof setTimeout> | null
}

export class RenderQueue {
  private readonly waiting: Job[] = []
  private readonly active = new Map<string, Job>()
  private readonly pollers = new Set<(job: Job | null) => void>()
  private everOnline = false

  /** `expectRenderer`：由桌面端启动，渲染窗口随外壳创建，启动后的首个任务等待它领取。 */
  constructor(
    private readonly expectRenderer: boolean,
    private readonly limits: RenderLimits = LIMITS,
  ) {}

  /** 提交一份文件的渲染；`signal` 中止时以失败结束且不再等待。 */
  render(path: string, format: RenderFormat, signal: AbortSignal): Promise<RenderResult> {
    if (!this.everOnline && !this.expectRenderer) {
      return Promise.resolve({ ok: false, message: NO_RENDERER })
    }
    return new Promise<RenderResult>((resolve) => {
      const name = path.split(/[\\/]/).pop() ?? path
      let settled = false
      const job: Job = {
        id: randomUUID(),
        format,
        name,
        path,
        pages: [],
        timer: null,
        finish: (result) => {
          if (settled) return
          settled = true
          if (job.timer) clearTimeout(job.timer)
          signal.removeEventListener('abort', abort)
          this.active.delete(job.id)
          const i = this.waiting.indexOf(job)
          if (i >= 0) this.waiting.splice(i, 1)
          resolve(result)
        },
      }
      const abort = () => job.finish({ ok: false, message: '渲染已取消' })
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      const poller = this.pollers.values().next().value
      if (poller) {
        this.pollers.delete(poller)
        this.start(job)
        poller(job)
        return
      }
      this.waiting.push(job)
      job.timer = setTimeout(
        () => job.finish({ ok: false, message: NOT_RESPONDING }),
        this.active.size > 0 ? this.limits.pickup + this.limits.progress : this.limits.pickup,
      )
    })
  }

  /** 渲染窗口领取下一个任务；`poll` 内没有任务或 `signal` 中止时为 null。 */
  next(signal: AbortSignal): Promise<RenderJobInfo | null> {
    this.everOnline = true
    const job = this.waiting.shift()
    if (job) {
      this.start(job)
      return Promise.resolve(info(job))
    }
    return new Promise((resolve) => {
      const done = (got: Job | null) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.pollers.delete(done)
        resolve(got ? info(got) : null)
      }
      const cancel = () => done(null)
      const timer = setTimeout(cancel, this.limits.poll)
      signal.addEventListener('abort', cancel, { once: true })
      this.pollers.add(done)
    })
  }

  /** 进行中任务的文件路径；任务不存在（已结束或已取消）时为 null。 */
  file(id: string): string | null {
    return this.active.get(id)?.path ?? null
  }

  /** 交回一页。任务不存在时返回 false，渲染窗口据此停止该任务。 */
  page(id: string, page: RenderedPage): boolean {
    const job = this.active.get(id)
    if (!job) return false
    job.pages.push(page)
    this.arm(job)
    return true
  }

  done(
    id: string,
    sheets: readonly RenderedSheet[] | null,
    unsupported: string | null,
    missingFonts: readonly string[],
  ): boolean {
    const job = this.active.get(id)
    if (!job) return false
    if (job.pages.length === 0) {
      job.finish({ ok: false, message: '页面渲染失败：文件中没有可渲染的页面' })
      return true
    }
    job.finish({ ok: true, pages: job.pages, sheets, unsupported, missingFonts })
    return true
  }

  fail(id: string, message: string): boolean {
    const job = this.active.get(id)
    if (!job) return false
    job.finish({ ok: false, message: `页面渲染失败：${message}` })
    return true
  }

  private start(job: Job): void {
    this.active.set(job.id, job)
    this.arm(job)
  }

  private arm(job: Job): void {
    if (job.timer) clearTimeout(job.timer)
    job.timer = setTimeout(
      () => job.finish({ ok: false, message: NOT_RESPONDING }),
      this.limits.progress,
    )
  }
}

function info(job: Job): RenderJobInfo {
  return { id: job.id, format: job.format, name: job.name }
}
