/**
 * 联网搜索端口的实现：按配置列出本次可用的来源，交给进程内唯一的选择器，有花费时记账。
 *
 * 来源顺序固定为云端、DeepSeek 官方接口、DuckDuckGo、内置浏览器：已登录时使用云端；有 DeepSeek 官方接口的 Key 时
 * 可用 DeepSeek 搜索；DuckDuckGo 不需要凭证，始终列出；内置浏览器可用时列在最后，国内网络下 DuckDuckGo 无法访问时由它取得结果。
 * 来源每次调用时按当前配置列出，登录、退出与添加 Key 后下一次搜索即生效。
 */

import { isDeepSeekOfficial, lookupModel, officialBaseUrl } from '@qywork/ai'
import { CLOUD_PROVIDER, FETCH_SPEND_KIND, type MediaSpend, SEARCH_SPEND_KIND } from '@qywork/core'
import {
  type BrowserSearchPort,
  FETCH_SOURCE_LABEL,
  fetchPageFrom,
  SEARCH_SOURCE_LABEL,
  type SearchOutcome,
  type SearchPort,
  SearchRouter,
  type SearchSource,
} from '@qywork/tools'
import type { QyConfig } from '../config.ts'

/** 来源的暂停状态在进程内共享：一个来源不可用时，其他会话的下一次搜索同样先尝试其余来源。 */
const router = new SearchRouter()

/** `browser` 是内置浏览器的搜索端口，装配方未提供时没有该来源。 */
export function makeSearchPort(
  config: QyConfig,
  onSpend?: (spend: MediaSpend) => void,
  browser?: BrowserSearchPort,
): SearchPort {
  return {
    async fetchPage(url, signal) {
      const result = await fetchPageFrom(searchSources(config), url, signal)
      if (!result.ok) return result
      const { source, charge, failures, title, content } = result
      if (charge.cost > 0)
        onSpend?.({
          kind: FETCH_SPEND_KIND,
          provider: source.provider,
          model: FETCH_SOURCE_LABEL[source.name],
          output: 'fetch',
          quantity: 1,
          ...charge,
          at: Date.now(),
        })
      return { ok: true, source: source.name, title, content, failures }
    },
    async search(query, count, signal): Promise<SearchOutcome> {
      const routed = await router.search(searchSources(config, browser), query, count, signal)
      if (!routed.ok) return routed
      const { source, hits, charge, failures } = routed
      // 花费的 `model` 写来源名称：逐请求表与用量页据此区分云端与用户自己的 Key。
      if (charge && onSpend && 'provider' in source) {
        onSpend({
          kind: SEARCH_SPEND_KIND,
          provider: source.provider,
          model: SEARCH_SOURCE_LABEL[source.name],
          output: 'search',
          quantity: 1,
          cost: charge.cost,
          currency: charge.currency,
          at: Date.now(),
        })
      }
      return { ok: true, source: source.name, hits, failures }
    },
  }
}

/** 本次可用的来源，按尝试顺序排列。 */
export function searchSources(config: QyConfig, browser?: BrowserSearchPort): SearchSource[] {
  const sources: SearchSource[] = []
  const cloud = config.providers[CLOUD_PROVIDER]
  if (cloud?.apiKey && cloud.baseUrl) {
    sources.push({
      name: 'cloud',
      provider: CLOUD_PROVIDER,
      origin: cloud.baseUrl.replace(/\/+$/, ''),
      key: cloud.apiKey,
    })
  }
  const deepseek = deepseekKeyOf(config)
  if (deepseek) sources.push({ name: 'deepseek', ...deepseek })
  sources.push({ name: 'duckduckgo' })
  if (browser) sources.push({ name: 'browser', page: browser })
  return sources
}

/**
 * 第一个指向 DeepSeek 官方端点且有 Key 的接口。未填地址的接口按其模型在模型库中的厂商取官方端点，
 * 与发送对话请求时的地址一致；第三方接口的 Key 不用于搜索，单独搜索接口只有官方端点提供。
 */
function deepseekKeyOf(config: QyConfig): { provider: string; key: string } | null {
  for (const [name, p] of Object.entries(config.providers)) {
    if (name === CLOUD_PROVIDER || !p.apiKey) continue
    const urls = p.baseUrl
      ? [p.baseUrl]
      : Object.entries(p.models).map(([id, m]) =>
          officialBaseUrl(lookupModel(id, m.kind ?? p.kind)),
        )
    if (urls.some(isDeepSeekOfficial)) return { provider: name, key: p.apiKey }
  }
  return null
}
