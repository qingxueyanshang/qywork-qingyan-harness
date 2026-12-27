/**
 * 联网搜索的四个来源，每个来源一个处理器，以来源名为键。
 *
 * 云端与 DeepSeek 两个来源的地址固定，不来自模型，因此直接使用 `fetch`，不经 `safeFetch`：
 * 后者拒绝回环地址，本机开发时云端地址是 `http://localhost:<端口>`。DuckDuckGo 沿用 `safeFetch`。
 */

import {
  DEEPSEEK_SEARCH_PRICE,
  httpStatusName,
  readWebPage,
  searchHits,
  transportFailureKind,
} from '@qywork/ai'
import type {
  CloudFetchRequest,
  CloudSearchHit,
  CloudSearchRequest,
  CloudSearchResponse,
  Currency,
  ImageSearchQuery,
} from '@qywork/core'
import { safeFetch } from '../net-safety.ts'
import { htmlToText } from '../web.ts'
import {
  type BrowserSearchPort,
  DEEPSEEK_QUERY_MAX,
  type FetchFailure,
  type FetchOutcome,
  type FetchSourceName,
  type SearchHit,
  type SearchSourceName,
} from './port.ts'

/** 一次调用可用的来源。`provider` 是该来源在配置中的接口名，记账时写入花费。 */
export type SearchSource =
  | { name: 'cloud'; provider: string; origin: string; key: string }
  | { name: 'deepseek'; provider: string; key: string }
  | { name: 'duckduckgo' }
  | { name: 'browser'; page: BrowserSearchPort }

/**
 * 一个来源的一次搜索。`down` 为真表示来源本身不可用（连接失败、超时、服务端错误、限流、凭证或余额），
 * 选择器据此暂停该来源；为假表示只是本次请求不被接受（如搜索词过长），换用其他来源仍可能成功。
 */
export type SourceResult =
  | { ok: true; hits: SearchHit[]; charge: { cost: number; currency: Currency } | null }
  | { ok: false; reason: string; down: boolean; timeout: boolean }

type SourceFailure = Extract<SourceResult, { ok: false }>

type Handler<N extends SearchSourceName> = (
  source: Extract<SearchSource, { name: N }>,
  query: N extends 'cloud' | 'deepseek' ? string | ImageSearchQuery : string,
  count: number,
  signal: AbortSignal,
) => Promise<SourceResult>

/** 云端与 DeepSeek 搜索的请求时限。两者正常在 2 秒内返回。 */
const API_TIMEOUT_MS = 15_000
/** 本地图片上传与检索共用时限。 */
const UPLOAD_TIMEOUT_MS = 60_000
/** DuckDuckGo 的请求时限。国内网络下它连接失败或无响应，时限过长会使每次切换前多等待这段时间。 */
const DUCKDUCKGO_TIMEOUT_MS = 8_000

const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search'

function searchBody(query: string | ImageSearchQuery, count: number): CloudSearchRequest | null {
  if (typeof query !== 'string') return { ...query, count }
  return [...query].length > DEEPSEEK_QUERY_MAX ? null : { query, count }
}

function toHit(r: CloudSearchHit): SearchHit {
  return {
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    ...(r.date ? { date: r.date } : {}),
    ...(r.site ? { site: r.site } : {}),
    ...(r.image ? { image: r.image } : {}),
  }
}

export const SEARCH_HANDLERS: { [N in SearchSourceName]: Handler<N> } = {
  cloud: async (source, query, count, signal) => {
    const body = searchBody(query, count)
    if (!body) return tooLong()
    const res = await postSearch(`${source.origin}/v1/tools/search`, source.key, body, signal)
    if (!(res instanceof Response)) return res
    if (!res.ok) return httpFailure(res.status, await errorMessage(res))
    const data = (await res.json()) as CloudSearchResponse
    if (typeof query !== 'string' && data.results.some((r) => !r.image))
      return { ok: false, reason: '未返回图片搜索结果', down: false, timeout: false }
    return {
      ok: true,
      hits: data.results.map(toHit),
      charge: data.credits > 0 ? { cost: data.credits, currency: 'CREDIT' } : null,
    }
  },

  deepseek: async (source, query, count, signal) => {
    const body = searchBody(query, count)
    if (!body) return tooLong()
    const res = await postSearch(DEEPSEEK_SEARCH_URL, source.key, body, signal)
    if (!(res instanceof Response)) return res
    if (!res.ok) return httpFailure(res.status, DEEPSEEK_STATUS[res.status] ?? null)
    const hits = searchHits(await res.json(), typeof query === 'string' ? undefined : query.type)
    if (!hits) return { ok: false, reason: '响应无法解析', down: true, timeout: false }
    return {
      ok: true,
      hits: hits.map(toHit),
      // 只对有结果的请求计费，与 DeepSeek 的计费规则一致。
      charge: hits.length
        ? { cost: DEEPSEEK_SEARCH_PRICE.perRequest, currency: DEEPSEEK_SEARCH_PRICE.currency }
        : null,
    }
  },

  duckduckgo: async (_source, query, count, signal) => {
    const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
    let res: Awaited<ReturnType<typeof safeFetch>>
    try {
      res = await safeFetch(endpoint, {
        signal,
        maxBytes: 2 * 1024 * 1024,
        timeoutMs: DUCKDUCKGO_TIMEOUT_MS,
      })
    } catch (err) {
      return transportFailure(err, signal)
    }
    if (res.blocked) return { ok: false, reason: res.blocked.message, down: true, timeout: false }
    if (!res.ok) return httpFailure(res.status, null)
    const html = new TextDecoder('utf-8').decode(res.body)
    const hits = parseDuckDuckGo(html, count)
    // 页面中有结果容器却一条也未解析出，说明页面结构已变，该来源不可用；没有容器才是确实没有结果。
    if (hits.length === 0 && (html.includes('result__a') || html.includes('result__url'))) {
      return { ok: false, reason: '结果页面无法解析', down: true, timeout: false }
    }
    return { ok: true, hits, charge: null }
  },

  // 页面的加载、等待与读取由实现方完成（服务端的浏览器协调器），时限也由它控制。
  browser: async (source, query, count, signal) => {
    const result = await source.page.search(query, count, signal)
    if (result.ok) return { ok: true, hits: result.hits, charge: null }
    if (signal.aborted) return { ok: false, reason: '已停止', down: false, timeout: false }
    return { ok: false, reason: result.reason, down: true, timeout: result.timeout }
  },
}

/** 读取正文沿用本机的 30 秒时限；网关先于电脑端结束等待。单页没有正文不影响其他网页。 */
export async function fetchPageFrom(
  sources: readonly SearchSource[],
  url: string,
  signal: AbortSignal,
): Promise<
  | {
      ok: true
      source: Extract<SearchSource, { name: FetchSourceName }>
      title: string
      content: string
      charge: { cost: number; currency: Currency }
      failures: FetchFailure[]
    }
  | Extract<FetchOutcome, { ok: false }>
> {
  const failures: FetchFailure[] = []
  for (const source of sources) {
    if (signal.aborted) break
    if (source.name !== 'deepseek' && source.name !== 'cloud') continue
    const endpoint =
      source.name === 'cloud'
        ? `${source.origin}/v1/tools/fetch`
        : 'https://api.deepseek.com/v1/tools/fetch'
    const body: CloudFetchRequest = { url }
    try {
      const res = await postJson(endpoint, source.key, body, signal, 30000)
      if (!(res instanceof Response)) {
        failures.push({ source: source.name, reason: res.reason, timeout: res.timeout })
        continue
      }
      const page = await readWebPage(res)
      const cost = source.name === 'cloud' ? page?.credits : DEEPSEEK_SEARCH_PRICE.perRequest
      if (page && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
        return {
          ok: true,
          source,
          title: page.title,
          content: page.content,
          charge: {
            cost,
            currency: source.name === 'cloud' ? 'CREDIT' : DEEPSEEK_SEARCH_PRICE.currency,
          },
          failures,
        }
      }
      const reason =
        res.status === 200 ? '未取得有效正文' : `HTTP ${res.status} ${httpStatusName(res.status)}`
      failures.push({
        source: source.name,
        reason,
        timeout: res.status === 408 || res.status === 504,
      })
    } catch (err) {
      const failure = transportFailure(err, signal)
      failures.push({ source: source.name, reason: failure.reason, timeout: failure.timeout })
    }
  }
  return { ok: false, failures }
}

/** DeepSeek 搜索接口的状态码说明；其错误正文为英文，不直接转述。 */
const DEEPSEEK_STATUS: Record<number, string> = {
  401: 'API Key 无效',
  402: '账户余额不足',
  429: '请求过于频繁',
}

function tooLong(): SourceResult {
  return {
    ok: false,
    reason: `搜索词超过 ${DEEPSEEK_QUERY_MAX} 个字符`,
    down: false,
    timeout: false,
  }
}

function postSearch(url: string, key: string, body: CloudSearchRequest, signal: AbortSignal) {
  const upload = body.type === 'image_to_image' && 'base64' in body.image
  return postJson(url, key, body, signal, upload ? UPLOAD_TIMEOUT_MS : API_TIMEOUT_MS)
}

async function postJson(
  url: string,
  key: string,
  body: unknown,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response | SourceFailure> {
  try {
    return await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
  } catch (err) {
    return transportFailure(err, signal)
  }
}

/** 400、413、422 是请求本身不被接受，不暂停来源；其余状态码表示来源不可用。 */
function httpFailure(status: number, message: string | null): SourceFailure {
  return {
    ok: false,
    reason: message ?? `HTTP ${status} ${httpStatusName(status)}`,
    down: status !== 400 && status !== 413 && status !== 422,
    timeout: false,
  }
}

/** 云端网关的错误正文 `{ error: { message } }`，说明为中文；读取失败时返回 null。 */
async function errorMessage(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } }
    return typeof body.error?.message === 'string' ? body.error.message : null
  } catch {
    return null
  }
}

const TRANSPORT_REASON = {
  tls: 'TLS 握手失败',
  closed: '网络连接中断',
  timeout: '请求超时',
  unreachable: '无法连接',
} as const

function transportFailure(err: unknown, signal: AbortSignal): SourceFailure {
  if (signal.aborted) return { ok: false, reason: '已停止', down: false, timeout: false }
  const kind =
    err instanceof Error && err.name === 'TimeoutError'
      ? 'timeout'
      : (transportFailureKind(err) ?? 'unreachable')
  return { ok: false, reason: TRANSPORT_REASON[kind], down: true, timeout: kind === 'timeout' }
}

/**
 * 解析 DuckDuckGo 的 HTML 结果页。
 *
 * 它的链接包了一层跳转（`/l/?uddg=<编码后的真实地址>`），必须解码：
 * 把跳转链接交给模型，它下一步 web_fetch 获取的会是跳转页而不是目标页。
 */
export function parseDuckDuckGo(html: string, limit: number): SearchHit[] {
  const out: SearchHit[] = []
  const blockRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi

  for (;;) {
    if (out.length >= limit) break
    const m = blockRe.exec(html)
    if (!m) break
    const href = decodeRedirect(m[1]!)
    const title = htmlToText(m[2]!).replace(/\s+/g, ' ').trim()
    if (!href || !title) continue

    // 摘要位于结果块之后，尽量提取，未提取到不视为失败。
    const tail = html.slice(m.index, m.index + 2000)
    const snipMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(tail)
    const snippet = snipMatch ? htmlToText(snipMatch[1]!).replace(/\s+/g, ' ').trim() : ''

    out.push({ title, url: href, snippet: snippet.slice(0, 300) })
  }
  return out
}

function decodeRedirect(href: string): string {
  const decoded = href.replace(/&amp;/g, '&')
  const m = /[?&]uddg=([^&]+)/.exec(decoded)
  if (m) {
    try {
      return decodeURIComponent(m[1]!)
    } catch {
      return ''
    }
  }
  if (decoded.startsWith('//')) return `https:${decoded}`
  return decoded.startsWith('http') ? decoded : ''
}
