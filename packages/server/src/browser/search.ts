/**
 * 内置浏览器的联网搜索：在一个页会话中打开必应的结果页，按页面元素读取结果。它是联网搜索的最后一个来源。
 * 调用方以 hidden 方式创建该页（`BrowserCoordinator.searchPortFor`），它不出现在界面的页签条上。
 *
 * 约束：
 * - 使用 cn.bing.com：国内网络可直接访问。不要改用百度：连续搜索时第二次起即返回安全验证页。
 * - 文档解析完成（`readyState` 不为 `loading`）后才采用读取结果：解析期间结果列表可能不完整。
 * - 首次访问时必应以脚本重新加载一次结果页（地址带 `rdr=1`）以写入 Cookie。重新加载之前的页面已有完整结果，直接采用；
 *   既无结果也无「没有结果」标记的页面再等待 `SETTLE_MS`，其间的重新加载使读取重新开始。
 * - 请求频繁时必应返回空白页面（状态 200、正文为空），此时按 `BLANK_RELOAD_WAITS` 等待后重新加载。
 */

import type { BrowserSearchResult, SearchHit } from '@qywork/tools'
import { CdpCancelledError, CdpDisconnectedError } from './cdp.ts'
import type { PageHandle } from './page.ts'

export const BING_SEARCH_URL = 'https://cn.bing.com/search?q='

/** 读取页面状态的间隔。 */
const POLL_MS = 100
/** 文档解析完成后既无结果也无「没有结果」标记时，再等待的时长。 */
const SETTLE_MS = 2_000
/**
 * 空白页面时每次重新加载之前等待的毫秒数，项数即重新加载的次数上限。
 * 连续搜索的实测中空白页面在三次重新加载以内全部恢复，多数在第一次即恢复。
 */
const BLANK_RELOAD_WAITS = [0, 500, 1_000]

export interface PageSearchInput {
  query: string
  count: number
  signal: AbortSignal
  /** 整次搜索的截止时刻（`Date.now()` 毫秒）。 */
  deadline: number
}

interface RawItem {
  title: string
  url: string
  site: string
  snippet: string
}

interface PageState {
  ready: string
  host: string
  items: RawItem[]
  /** 页面中有「没有结果」的标记。 */
  none: boolean
  /** 文档已加载而正文没有任何元素。 */
  blank: boolean
}

/** 在页面中执行，读取结果页的状态与结果。 */
const READ_RESULTS = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
  const items = []
  for (const li of document.querySelectorAll('#b_results > li.b_algo')) {
    const a = li.querySelector('h2 a')
    if (!a) continue
    items.push({
      title: clean(a.textContent),
      url: a.href,
      site: clean(li.querySelector('.tptt')?.textContent),
      snippet: clean(li.querySelector('.b_caption p, p[class^="b_lineclamp"]')?.textContent),
    })
  }
  return {
    ready: document.readyState,
    host: location.hostname,
    items,
    none: document.querySelector('#b_results > li.b_no') !== null,
    blank: document.body !== null && document.body.childElementCount === 0,
  }
})()`

export async function searchBing(
  page: PageHandle,
  input: PageSearchInput,
): Promise<BrowserSearchResult> {
  const url = `${BING_SEARCH_URL}${encodeURIComponent(input.query)}`
  const left = () => Math.max(1, input.deadline - Date.now())
  let reloads = 0
  if (!(await navigate(page, url, left()))) return { ok: false, reason: '无法连接', timeout: false }
  let settledAt: number | null = null
  for (;;) {
    input.signal.throwIfAborted()
    if (Date.now() >= input.deadline) return { ok: false, reason: '请求超时', timeout: true }
    const state = await read(page, left())
    if (state && state.ready !== 'loading' && state.host.endsWith('bing.com')) {
      if (state.items.length > 0 || state.none) {
        return { ok: true, hits: hitsOf(state.items, input.count) }
      }
      const wait = state.blank ? BLANK_RELOAD_WAITS[reloads] : undefined
      if (wait !== undefined) {
        reloads += 1
        settledAt = null
        await Bun.sleep(Math.min(wait, left()))
        if (!(await navigate(page, url, left()))) {
          return { ok: false, reason: '无法连接', timeout: false }
        }
        continue
      }
      if (state.blank) return { ok: false, reason: '必应返回空白页面', timeout: false }
      settledAt ??= Date.now()
      if (Date.now() - settledAt >= SETTLE_MS) {
        return { ok: false, reason: '结果页面无法解析', timeout: false }
      }
    } else settledAt = null
    await Bun.sleep(POLL_MS)
  }
}

/** 导航到结果页。返回假表示导航失败（`errorText`，如域名无法解析、连接被拒绝）。 */
async function navigate(page: PageHandle, url: string, timeoutMs: number): Promise<boolean> {
  const res = await page.client.send<{ errorText?: string }>(
    'Page.navigate',
    { url },
    { sessionId: page.sessionId, timeoutMs },
  )
  return !res.errorText
}

/**
 * 读取页面状态。导航期间执行上下文被替换时读取失败，返回 null，由调用方继续等待。
 * 连接断开与控制撤销照常抛出：其后的每次读取都会失败，继续等待只会等到截止时刻。
 */
async function read(page: PageHandle, timeoutMs: number): Promise<PageState | null> {
  try {
    const res = await page.client.send<{ result?: { value?: PageState } }>(
      'Runtime.evaluate',
      { expression: READ_RESULTS, returnByValue: true },
      { sessionId: page.sessionId, timeoutMs },
    )
    return res.result?.value ?? null
  } catch (err) {
    if (err instanceof CdpDisconnectedError || err instanceof CdpCancelledError) throw err
    return null
  }
}

/** 取前 `count` 条 http(s) 结果；站点名称为空时省略。 */
function hitsOf(items: readonly RawItem[], count: number): SearchHit[] {
  return items
    .filter((i) => i.title && /^https?:\/\//.test(i.url))
    .slice(0, count)
    .map((i) => ({
      title: i.title,
      url: i.url,
      snippet: i.snippet,
      ...(i.site ? { site: i.site } : {}),
    }))
}
