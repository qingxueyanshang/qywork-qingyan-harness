/** 运行面板的数值写法。各卡片共用，同一类数值在面板中只有一种写法。 */

import { formatCosts } from '@qywork/core'
import { compact } from '../../lib/step-view.ts'

/**
 * 数值不存在时显示的文字。
 *
 * 使用术语，不使用符号：一条横线无法区分零、省略与未取得。`N/A` 是数据表中「此处无可用值」的通用写法。
 * 它覆盖两种情形，均表示数值不存在而不是数值为 0：接口未返回该字段（缓存相关字段为 `null`），
 * 以及该模型没有计价（金额为 0）。
 */
export const NA = 'N/A'

/** 金额合计。没有任何计价时表示没有价目，显示 N/A 而不是零元。 */
export function money(cost: Record<string, number>): string {
  return Object.values(cost).some((v) => v > 0) ? formatCosts(cost) : NA
}

/** 读数中的计数，缩写为 K/M。 */
export function maybeCount(n: number | null): string {
  return n === null ? NA : compact(n)
}

/** 表格中的计数，写全。 */
export function num(n: number | null): string {
  return n === null ? NA : n.toLocaleString()
}

/** 相对上一次请求的变化量，带正负号；没有变化写 0。 */
export function signed(n: number): string {
  if (n === 0) return '0'
  return `${n > 0 ? '+' : '−'}${compact(Math.abs(n))}`
}

/** 比例，保留一位小数。 */
export function percent(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : NA
}

/** 时长：45s、3m12s、1h02m。 */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

/** 行首的时间。当天只显示时分，非当天加上日期；不另设日期分隔行，以免清单被分成多段。 */
export function clockOf(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** 把一轮的费用按币种累加。不跨币种相加。 */
export function addCosts(
  acc: Record<string, number>,
  costs: Record<string, number>,
): Record<string, number> {
  const out = { ...acc }
  for (const [cur, v] of Object.entries(costs)) out[cur] = (out[cur] ?? 0) + v
  return out
}

/** 累加可能缺失的计数。两侧均缺失时保持 `null`。 */
export function addMaybe(acc: number | null, v: number | null | undefined): number | null {
  return v === null || v === undefined ? acc : (acc ?? 0) + v
}
