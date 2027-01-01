/**
 * 摘要生成器：使用会话当前的 provider 档案，独立于主循环发送一次请求。
 *
 * 自动触发与手动 `/compact` 共用此实现。两份装配会逐渐偏离，且偏离难以
 * 发现：两条路径都能产出摘要，无法判断口径已经不同。
 */

import type { Summarizer } from '@qywork/agent'
import { buildAdapter, type ProviderProfile } from '@qywork/ai'
import { type SummaryOptions, summarizeWith } from './mobile/summarize.ts'

export interface SummarizerOptions extends SummaryOptions {
  profile: () => ProviderProfile
}

export function makeSummarizer(opts: SummarizerOptions): Summarizer {
  return summarizeWith(() => buildAdapter(opts.profile()), opts)
}
