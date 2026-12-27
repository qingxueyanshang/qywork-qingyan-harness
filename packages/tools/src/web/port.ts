/** 联网搜索端口：`web_search` 经它取得结果，来源的选择、切换与记账由实现方负责。 */

import { definePort } from '@qywork/agent'
import type { CloudSearchHit, ImageSearchQuery } from '@qywork/core'

/** 一条搜索结果。`date`（RFC 3339）只有 DeepSeek 搜索提供；`site`（站点名称）由 DeepSeek 搜索与必应提供。 */
export interface SearchHit {
  title: string
  url: string
  snippet: string
  date?: string
  site?: string
  image?: NonNullable<CloudSearchHit['image']>
}

/** 搜索来源：云端（DeepSeek 搜索接口，按积分计费）、DeepSeek 官方接口（用户自己的 Key）、DuckDuckGo、内置浏览器中的必应。 */
export type SearchSourceName = 'cloud' | 'deepseek' | 'duckduckgo' | 'browser'

/** 网页搜索的搜索词上限，图片搜索另行校验。 */
export const DEEPSEEK_QUERY_MAX = 128

/** 来源在说明中的名称。 */
export const SEARCH_SOURCE_LABEL: Record<SearchSourceName, string> = {
  cloud: '云端搜索',
  deepseek: 'DeepSeek 搜索',
  duckduckgo: 'DuckDuckGo',
  browser: '必应（内置浏览器）',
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

export const FETCH_SOURCE_LABEL = {
  cloud: '云端网页读取',
  deepseek: 'DeepSeek 网页读取',
  local: '本机读取',
} as const
export type FetchSourceName = Exclude<keyof typeof FETCH_SOURCE_LABEL, 'local'>
export interface FetchFailure {
  source: FetchSourceName
  reason: string
  timeout: boolean
}
export type FetchOutcome =
  | { ok: true; source: FetchSourceName; title: string; content: string; failures: FetchFailure[] }
  | { ok: false; failures: FetchFailure[] }

export interface SearchPort {
  /** 只尝试已配置的抓取接口，本机读取由 web_fetch 负责。 */
  fetchPage(url: string, signal: AbortSignal): Promise<FetchOutcome>
  search(
    query: string | ImageSearchQuery,
    count: number,
    signal: AbortSignal,
  ): Promise<SearchOutcome>
}

export const SearchPort = definePort<SearchPort>('search')

/** 内置浏览器的一次搜索。失败时 `reason` 是一句书面中文。 */
export type BrowserSearchResult =
  | { ok: true; hits: SearchHit[] }
  | { ok: false; reason: string; timeout: boolean }

/**
 * 在内置浏览器的隐藏页中搜索，作为联网搜索的最后一个来源。由装配方在内置浏览器可用时提供；
 * 未提供时没有该来源。实现不抛出，失败写入结果。
 */
export interface BrowserSearchPort {
  search(query: string, count: number, signal: AbortSignal): Promise<BrowserSearchResult>
}

export const BrowserSearchPort = definePort<BrowserSearchPort>('browser-search')
