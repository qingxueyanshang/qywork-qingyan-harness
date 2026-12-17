/**
 * 模型广场（`/api/v1/model-plaza`）的价格折算。
 *
 * 该格式按分组给出倍率（`rate_multiplier`），型号给出每 token 的基础价与长上下文分档（`intervals`）；
 * 实扣为基础价 × 分组倍率。站点以「$」显示金额，本处按美元记账，账本与站点显示的金额相同。
 *
 * - 基础价与分档都与模型库的官方价一致时返回倍率：长上下文档由模型库按倍率计算，与站点的分档计价相同。
 * - 否则返回单价，站点的分档随单价一并返回（`longContext`）。
 * - 同名型号的分组报价不一致时，以当前接口型号列表明示的基础价匹配分组。
 *   匹配后价格仍不唯一、分组开启高峰加价或不按 token 计费时，价格不明。
 */

import type { Currency, ProviderKind } from '@qywork/core'
import { lookupModel, priceAt } from '../catalog.ts'
import type { ChatPrice } from './pricing.ts'

/** 拉取得到的对话价格：四项单价，或模型库官方价的倍率。 */
export type PulledPrice = ChatPrice | { scale: number; currency: Currency }

type Json = Record<string, unknown>

const PER_MILLION = 1e6
const round = (n: number) => Math.round(n * 1e6) / 1e6
const same = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)

interface Rates {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 每百万 token 的四项价格。输入或输出缺失时为 null；缓存两项缺失时为 0（站点不收该项）。 */
function ratesOf(p: Json, base?: Rates): Rates | null {
  // 分档的价格可写为基础价的倍数（`*_multiplier`），没有价格也没有倍数时沿用基础价。
  const at = (key: string, fallback: number | undefined) => {
    const price = num(p[`${key}_price`])
    if (price !== null) return price * PER_MILLION
    const mult = num(p[`${key}_multiplier`])
    if (mult !== null && fallback !== undefined) return mult * fallback
    return fallback ?? null
  }
  const input = at('input', base?.input)
  const output = at('output', base?.output)
  if (input === null || output === null) return null
  return {
    input,
    output,
    cacheRead: at('cache_read', base?.cacheRead) ?? 0,
    cacheWrite: at('cache_write', base?.cacheWrite) ?? 0,
  }
}

/** 一个型号在一个分组中的价格：基础价与高于基础价的各档（第一个进入该档的提示词 token 数）。 */
interface Listing {
  rate: number
  base: Rates
  tiers: { from: number; rates: Rates }[]
}

function listingOf(group: Json, model: Json): Listing | null {
  const pricing = obj(model.pricing)
  const rate = num(group.rate_multiplier)
  if (!pricing || rate === null || rate <= 0) return null
  if (group.peak_rate_enabled === true || pricing.billing_mode !== 'token') return null
  const base = ratesOf(pricing)
  if (!base) return null
  const tiers: Listing['tiers'] = []
  if (group.long_context_pricing_enabled === true && Array.isArray(pricing.intervals)) {
    for (const raw of pricing.intervals) {
      const interval = obj(raw)
      const min = num(interval?.min_tokens)
      if (!interval || min === null || min <= 0) continue
      const rates = ratesOf(interval, base)
      if (!rates) return null
      // `min_tokens` 是上一档的上限，提示词超过它才进入本档。
      tiers.push({ from: min + 1, rates })
    }
  }
  return { rate, base, tiers }
}

const sameRates = (a: Rates, b: Rates) =>
  same(a.input, b.input) &&
  same(a.output, b.output) &&
  same(a.cacheRead, b.cacheRead) &&
  same(a.cacheWrite, b.cacheWrite)

/** 基础价与各档都与模型库的官方价一致，且模型库没有站点不执行的时段折扣。 */
function matchesCatalog(id: string, kind: ProviderKind, listing: Listing): boolean {
  const spec = lookupModel(id, kind)
  if (spec.catalogued === false || spec.offPeak || (spec.pricing.currency ?? 'USD') !== 'USD')
    return false
  const official = (promptTokens: number): Rates | null => {
    const p = priceAt(spec, { promptTokens })
    if (p.input === null || p.output === null) return null
    return {
      input: p.input,
      output: p.output,
      cacheRead: p.cacheRead ?? 0,
      cacheWrite: p.cacheWrite5m ?? 0,
    }
  }
  const base = official(0)
  if (!base || !sameRates(base, listing.base)) return false
  // 两边的分档须一一对应：站点的每一档在模型库中有相同的价格，模型库的每一档在站点中也有。
  const thresholds = new Set([
    ...listing.tiers.map((t) => t.from),
    ...(spec.longContext ?? []).map((t) => t.thresholdTokens),
  ])
  for (const from of thresholds) {
    const site = [...listing.tiers].reverse().find((t) => t.from <= from)?.rates ?? listing.base
    const mine = official(from)
    if (!mine || !sameRates(site, mine)) return false
  }
  return true
}

function sameListing(a: Listing, b: Listing): boolean {
  return (
    same(a.rate, b.rate) &&
    sameRates(a.base, b.base) &&
    a.tiers.length === b.tiers.length &&
    a.tiers.every((t, i) => t.from === b.tiers[i]!.from && sameRates(t.rates, b.tiers[i]!.rates))
  )
}

/** 型号列表按百万 token 报基础价，仅用于区分同名分组；结算仍按广场的分组倍率和分档。 */
function resolveListing(all: (Listing | null)[], pricing: unknown): Listing | null {
  const first = all[0]
  if (!first || !all.every((l) => l !== null)) return null
  if (all.every((l) => sameListing(l, first))) return first
  const p = obj(pricing)
  if (p?.unit !== 'USD/1M tokens') return null
  const input = num(p.input)
  const output = num(p.output)
  if (input === null || output === null || input <= 0 || output <= 0) return null
  const matches = (value: unknown, rate: number) =>
    value == null || (typeof value === 'number' && Number.isFinite(value) && same(value, rate))
  let match: Listing | null = null
  for (const listing of all) {
    const { base } = listing
    if (!same(base.input, input) || !same(base.output, output)) continue
    if (!matches(p.cache_read, base.cacheRead) || !matches(p.cache_write, base.cacheWrite)) continue
    if (match && !sameListing(match, listing)) return null
    match = listing
  }
  return match
}

/** 广场中各型号的价格；广场格式无法识别时返回 null。`kind` 是接口的协议，按它查询模型库。 */
export function plazaPrices(
  body: unknown,
  kind: ProviderKind,
  models: readonly Json[] = [],
): Map<string, PulledPrice> | null {
  const groups = obj(obj(body)?.data)?.groups
  if (!Array.isArray(groups)) return null
  const listings = new Map<string, (Listing | null)[]>()
  for (const g of groups) {
    const group = obj(g)
    if (!group || !Array.isArray(group.models)) continue
    for (const m of group.models) {
      const model = obj(m)
      if (typeof model?.name !== 'string') continue
      listings.set(model.name, [...(listings.get(model.name) ?? []), listingOf(group, model)])
    }
  }
  const quotes = new Map<string, unknown>()
  for (const m of models) {
    if (typeof m.id === 'string' && !quotes.has(m.id)) quotes.set(m.id, m.pricing)
  }
  const prices = new Map<string, PulledPrice>()
  for (const [id, all] of listings) {
    const first = resolveListing(all, quotes.get(id))
    if (!first) continue
    if (matchesCatalog(id, kind, first)) {
      prices.set(id, { scale: first.rate, currency: 'USD' })
      continue
    }
    const by = (n: number) => round(n * first.rate)
    const tiers = first.tiers.filter((t) => !sameRates(t.rates, first.base))
    prices.set(id, {
      input: by(first.base.input),
      output: by(first.base.output),
      cacheRead: by(first.base.cacheRead),
      cacheWrite: by(first.base.cacheWrite),
      currency: 'USD',
      ...(tiers.length
        ? {
            longContext: tiers.map((t) => {
              const input = by(t.rates.input)
              const output = by(t.rates.output)
              const cacheRead = by(t.rates.cacheRead)
              const over = (t.from - 1).toLocaleString('en-US')
              return {
                thresholdTokens: t.from,
                input,
                output,
                cacheRead,
                cacheWrite5m: by(t.rates.cacheWrite),
                cacheWrite1h: by(t.rates.cacheWrite),
                note: `提示词超过 ${over} token 后整条请求按 $${input} / $${output}（缓存 $${cacheRead}）计价`,
              }
            }),
          }
        : {}),
    })
  }
  return prices
}
