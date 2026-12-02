/** 联网搜索端口：`web_search` 经它取得结果，来源的选择、切换与记账由实现方负责。 */

import { definePort } from '@qywork/agent'

/** 一条搜索结果。`date`（RFC 3339）与 `site`（站点名称）只有 DeepSeek 搜索提供。 */
export interface SearchHit {
  title: string
  url: string
  snippet: string
  date?: string
  site?: string
}

/** 搜索来源：云端（DeepSeek 搜索接口，按积分计费）、DeepSeek 官方接口（用户自己的 Key）、DuckDuckGo。 */
export type SearchSourceName = 'cloud' | 'deepseek' | 'duckduckgo'

/** DeepSeek 搜索接口对搜索词的上限：128 个字符。云端与 DeepSeek 两个来源超过时不发请求。 */
export const DEEPSEEK_QUERY_MAX = 128

/** 来源在说明中的名称。 */
export const SEARCH_SOURCE_LABEL: Record<SearchSourceName, string> = {
  cloud: '云端搜索',
  deepseek: 'DeepSeek 搜索',
  duckduckgo: 'DuckDuckGo',
}

/** 一个来源的一次失败。`reason` 是一句书面中文，直接写入工具结果。 */
export interface SearchFailure {
  source: SearchSourceName
  reason: string
  /** 失败由超时造成。 */
  timeout: boolean
}

/**
 * 一次搜索的结果。成功时 `failures` 是在成功的来源之前失败的来源，按尝试顺序排列；
 * 失败时是全部尝试过的来源。没有结果属于成功（`hits` 为空），不改用其他来源。
 */
export type SearchOutcome =
  | { ok: true; source: SearchSourceName; hits: SearchHit[]; failures: SearchFailure[] }
  | { ok: false; failures: SearchFailure[] }

export interface SearchPort {
  search(query: string, count: number, signal: AbortSignal): Promise<SearchOutcome>
}

export const SearchPort = definePort<SearchPort>('search')
