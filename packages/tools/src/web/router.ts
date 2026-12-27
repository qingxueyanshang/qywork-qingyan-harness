/**
 * 联网搜索的来源选择器：按顺序尝试来源，失败时在同一次调用中改用下一个，并暂停不可用的来源。
 *
 * 不变量：
 * - 来源的状态只有本对象的 `health` 一份，处理器不保存状态。
 * - 每次调用每个来源至多尝试一次。暂停中的来源排在其余来源之后，仍会尝试：只有一个来源时不因暂停而不发请求。
 * - 来源不可用（`down`）时暂停 1 分钟，同一来源连续失败时翻倍，上限 30 分钟；该来源任一次成功即清零。
 *   请求本身不被接受（如搜索词过长）时改用下一个来源，但不暂停。
 * - 没有结果属于成功，不改用其他来源。
 */

import type { Currency, ImageSearchQuery } from '@qywork/core'
import type { SearchFailure, SearchHit, SearchSourceName } from './port.ts'
import { SEARCH_HANDLERS, type SearchSource, type SourceResult } from './sources.ts'

/** 首次暂停的时长。 */
const PAUSE_BASE_MS = 60_000
/** 暂停时长的上限。 */
const PAUSE_MAX_MS = 30 * 60_000

export type RoutedSearch =
  | {
      ok: true
      source: SearchSource
      hits: SearchHit[]
      charge: { cost: number; currency: Currency } | null
      failures: SearchFailure[]
    }
  | { ok: false; failures: SearchFailure[] }

/** 按来源名分派的处理器。测试中注入，以脱离网络验证切换。 */
export type SearchHandlers = Record<
  SearchSourceName,
  (
    source: SearchSource,
    query: string | ImageSearchQuery,
    count: number,
    signal: AbortSignal,
  ) => Promise<SourceResult>
>

export class SearchRouter {
  private readonly health = new Map<SearchSourceName, { failures: number; until: number }>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly handlers: SearchHandlers = SEARCH_HANDLERS as SearchHandlers,
  ) {}

  /** 来源当前是否处于暂停中。 */
  paused(name: SearchSourceName): boolean {
    return (this.health.get(name)?.until ?? 0) > this.now()
  }

  async search(
    sources: readonly SearchSource[],
    query: string | ImageSearchQuery,
    count: number,
    signal: AbortSignal,
  ): Promise<RoutedSearch> {
    const ordered = [
      ...sources.filter((s) => !this.paused(s.name)),
      ...sources.filter((s) => this.paused(s.name)),
    ]
    const failures: SearchFailure[] = []
    for (const source of ordered) {
      if (typeof query !== 'string' && source.name !== 'cloud' && source.name !== 'deepseek')
        continue
      const result = await this.attempt(source, query, count, signal)
      if (result.ok) {
        this.health.delete(source.name)
        return { ok: true, source, hits: result.hits, charge: result.charge, failures }
      }
      failures.push({ source: source.name, reason: result.reason, timeout: result.timeout })
      if (result.down) this.pause(source.name)
      if (signal.aborted) break
    }
    return { ok: false, failures }
  }

  private pause(name: SearchSourceName): void {
    const failures = (this.health.get(name)?.failures ?? 0) + 1
    const ms = Math.min(PAUSE_BASE_MS * 2 ** (failures - 1), PAUSE_MAX_MS)
    this.health.set(name, { failures, until: this.now() + ms })
  }

  /** 处理器抛出的异常（如成功状态码下的正文无法解析）按来源不可用处理，不中断其余来源的尝试。 */
  private async attempt(
    source: SearchSource,
    query: string | ImageSearchQuery,
    count: number,
    signal: AbortSignal,
  ): Promise<SourceResult> {
    try {
      return await this.handlers[source.name](source, query, count, signal)
    } catch {
      // 读取正文期间停止时同样抛出，此时不暂停该来源。
      if (signal.aborted) return { ok: false, reason: '已停止', down: false, timeout: false }
      return { ok: false, reason: '响应无法解析', down: true, timeout: false }
    }
  }
}
