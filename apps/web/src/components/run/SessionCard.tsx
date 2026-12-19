import type { Run, UsageTotals } from '@qywork/core'
import { createMemo } from 'solid-js'
import { compact, hasModelUsage } from '../../lib/step-view.ts'
import { IconCoins, IconLoop, IconTarget } from '../Icons.tsx'
import { Donut } from './Donut.tsx'
import { addCosts, addMaybe, money, NA, percent } from './format.ts'

/**
 * 本会话：金额、轮次、命中率与 token 构成。范围与账本相同，含子会话的轮次与压缩摘要调用。
 *
 * 运行中的轮次只补入尚未结算的模型费用。生成与联网工具的费用在收到用量时即入账，不能随轮次再加一次。
 *
 * 环形图按单价区分三类输入，颜色越深单价越高：缓存写入、未命中、缓存命中；输出另用一种颜色。
 * 上游未回报命中或写入时该项为 N/A，不计入环形图。
 */
export function SessionCard(props: { runs: Run[]; ledger: UsageTotals }) {
  // 首次实报前只有轮次的初始合计，不能将它作为已确认的零用量。
  const pending = () =>
    props.ledger.entries === 0 &&
    props.runs.some((r) => r.finishedAt === null) &&
    !props.runs.some((r) => hasModelUsage(r.usage))
  const totals = createMemo(() =>
    props.runs
      .filter((r) => r.finishedAt === null)
      .reduce(
        (acc, r) => ({
          input: acc.input + (r.usage?.inputTokens ?? 0),
          output: acc.output + (r.usage?.outputTokens ?? 0),
          cost: addCosts(
            acc.cost,
            r.usage && r.usage.cost > 0 ? { [r.usage.currency]: r.usage.cost } : {},
          ),
          cached: addMaybe(acc.cached, r.usage?.cachedTokens),
          cacheWrite: addMaybe(acc.cacheWrite, r.usage?.cacheWriteTokens),
        }),
        {
          input: props.ledger.inputTokens,
          output: props.ledger.outputTokens,
          cost: { ...props.ledger.cost },
          cached: props.ledger.cachedTokens,
          cacheWrite: props.ledger.cacheWriteTokens,
        },
      ),
  )

  /**
   * 缓存命中率。分母为「未命中 + 命中 + 写入」：`inputTokens` 只包含未命中的部分，
   * 以它为分母算出的比例偏高，命中率高时可超过 100%。
   * 与读数条中的命中率含义不同：读数条按最后一次调用计算，此处按整个会话计算。
   */
  const hit = () => {
    const t = totals()
    if (t.cached === null) return NA
    return percent(t.cached, t.input + t.cached + (t.cacheWrite ?? 0))
  }

  const parts = () => {
    const t = totals()
    return [
      {
        key: 'uncached',
        label: '未命中',
        value: t.input,
        color: 'var(--data-neutral-2)',
        text: pending() ? NA : compact(t.input),
      },
      {
        key: 'write',
        label: '缓存写入',
        value: t.cacheWrite ?? 0,
        color: 'var(--data-neutral-1)',
        text: t.cacheWrite === null ? NA : compact(t.cacheWrite),
      },
      {
        key: 'read',
        label: '缓存命中',
        value: t.cached ?? 0,
        color: 'var(--data-neutral-3)',
        text: t.cached === null ? NA : compact(t.cached),
      },
      {
        key: 'output',
        label: '输出',
        value: t.output,
        color: 'var(--data-output)',
        text: pending() ? NA : compact(t.output),
      },
    ]
  }
  const sum = () => parts().reduce((n, p) => n + p.value, 0)

  return (
    <section class="run-card run-a-sum">
      <header class="run-card-head">
        <IconCoins size={14} />
        <span class="run-card-title">本会话</span>
        {/* 边界：外部 CLI 是本机的另一个进程，其费用由其他服务商计费，此处无法取得。 */}
        <span class="run-card-note">不含外部 CLI</span>
        <span class="run-card-right run-sum-cost">{money(totals().cost)}</span>
      </header>
      <div class="run-stats">
        <div class="run-stat">
          <span class="run-tile">
            <IconLoop size={13} />
          </span>
          <span class="run-stat-label">轮次</span>
          <span class="run-stat-value">{props.runs.length}</span>
        </div>
        <div class="run-stat">
          <span class="run-tile">
            <IconTarget size={13} />
          </span>
          <span class="run-stat-label">命中率</span>
          <span class="run-stat-value">{hit()}</span>
        </div>
      </div>
      <Donut
        parts={parts()}
        center={pending() ? NA : compact(sum())}
        caption="token"
        label="token 构成"
      />
    </section>
  )
}
