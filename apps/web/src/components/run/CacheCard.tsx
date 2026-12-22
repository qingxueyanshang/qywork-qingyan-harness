import { For, Show } from 'solid-js'
import { createChargeGrace } from '../../lib/conversation-usage.ts'
import { cacheTip, compact } from '../../lib/step-view.ts'
import { IconTarget } from '../Icons.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import { AXIS, BOTTOM, createBoxSize, createColumns, TOP } from './chart.ts'
import type { RunMonitor } from './controller.ts'
import { NA, percent } from './format.ts'
import {
  cacheColumn,
  hitRateOf,
  liveRequest,
  MISS_CAUSES,
  MISS_LABEL,
  missTotals,
} from './model.ts'

/** 三类输入的颜色，与「本会话」环形图相同：越深单价越高。 */
const READ = 'var(--data-neutral-3)'
const UNCACHED = 'var(--data-neutral-2)'
const WRITE = 'var(--data-neutral-1)'

/**
 * 缓存命中：每次主请求的输入中命中、未命中与写入各占的比例，以及全部未命中按原因的合计。
 * 范围是本会话自身的主请求，与上下文趋势相同；两图在同一列中上下排列时列逐列对齐，选中项相同。
 *
 * 每列是百分比堆叠，自下而上为命中、未命中、写入：命中下降的请求显示为深色部分升高。
 * 原因列表的行集与行序固定，零值也显示。
 */
export function CacheCard(props: {
  monitor: RunMonitor
  platform: boolean
  estimated?: boolean | null
}) {
  const m = props.monitor
  const box = createBoxSize()
  const selected = () => {
    const r = m.selected()
    return r ? m.series()?.details.get(r.id) : undefined
  }
  const rate = () => {
    const detail = selected()
    if (props.estimated || detail?.usage?.cacheReadMissing) return '—'
    const v = hitRateOf(detail, props.platform)
    return v === null ? null : `${(v * 100).toFixed(1)}%`
  }
  const firstPending = () => m.requests().find((r) => r.usagePending)
  const grace = createChargeGrace(() => {
    const row = firstPending()
    return row ? (m.series()?.details.get(row.id)?.completedAt ?? undefined) : undefined
  })
  const checking = () => !!firstPending() && !grace()
  const pending = () =>
    !checking() &&
    m.requests().some((r) => liveRequest(r)) &&
    !m.requests().some((r) => r.cacheMiss)
  const misses = () => missTotals(m.requests())
  const missSum = () => MISS_CAUSES.reduce((n, c) => n + misses()[c], 0)

  return (
    <section class="run-card run-a-cache">
      <header class="run-card-head">
        <IconTarget size={14} />
        <span class="run-card-title">缓存命中</span>
        <Show when={m.selected()}>
          <span
            class="run-card-note"
            data-tip={
              checking() || props.estimated === null
                ? undefined
                : cacheTip(props.estimated, selected()?.usage?.cacheReadMissing)
            }
          >
            {checking()
              ? '正在核对'
              : `第 ${m.index() + 1} 次请求${rate() ? ` · 命中 ${rate()}` : ''}`}
          </span>
        </Show>
      </header>
      <div class="run-card-meta">
        <span class="run-key">
          <i class="run-swatch" style={{ background: READ }} />
          缓存命中
        </span>
        <span class="run-key">
          <i class="run-swatch" style={{ background: UNCACHED }} />
          未命中
        </span>
        <span class="run-key">
          <i class="run-swatch" style={{ background: WRITE }} />
          缓存写入
        </span>
      </div>
      <div class="run-chart run-chart-cache" ref={box.ref}>
        <Show
          when={!m.seriesError()}
          fallback={<LoadState error={m.seriesError()} onRetry={m.retry} />}
        >
          <Show when={box.size().width > 0 && box.size().height > 0}>
            <Chart monitor={m} width={box.size().width} height={box.size().height} />
          </Show>
        </Show>
      </div>
      <div class="run-card-sub">未命中原因</div>
      <ul class="run-causes">
        <For each={MISS_CAUSES}>
          {(c) => (
            <li>
              <span class="run-cause-name">{MISS_LABEL[c]}</span>
              <span class="run-cause-track">
                <i
                  style={{
                    width: missSum() > 0 ? `${(misses()[c] / missSum()) * 100}%` : '0',
                    background: UNCACHED,
                  }}
                />
              </span>
              <span class="run-cause-value">{pending() ? NA : compact(misses()[c])}</span>
              <span class="run-cause-share">
                {pending() ? '' : checking() && !missSum() ? '0%' : percent(misses()[c], missSum())}
              </span>
            </li>
          )}
        </For>
      </ul>
    </section>
  )
}

function Chart(props: { monitor: RunMonitor; width: number; height: number }) {
  const m = props.monitor
  const plot = () => props.height - TOP - BOTTOM
  const { columns, bar, xOf, selected, onClick, onKeyDown } = createColumns(m, () => props.width)
  const yOf = (share: number) => TOP + plot() * (1 - share)

  const stacks = () => {
    const s = m.series()
    if (!s) return []
    return columns().flatMap((c, col) => {
      const v = cacheColumn(m.requests(), s.details, c)
      if (!v) return []
      const total = v.read + v.uncached + v.write
      if (total <= 0) return []
      const parts = [
        { share: v.read / total, color: READ },
        { share: v.uncached / total, color: UNCACHED },
        { share: v.write / total, color: WRITE },
      ]
      let at = 0
      return [
        {
          x: xOf(col),
          rects: parts.flatMap((p) => {
            at += p.share
            const h = p.share * plot()
            return h < 0.5 ? [] : [{ y: yOf(at), h, color: p.color }]
          }),
        },
      ]
    })
  }

  return (
    <svg
      class="run-trend"
      width={props.width}
      height={props.height}
      viewBox={`0 0 ${props.width} ${props.height}`}
      role="img"
      aria-label="逐请求缓存命中比例"
      tabindex="0"
      onKeyDown={onKeyDown}
      onClick={onClick}
    >
      <For each={[1, 0.5, 0]}>
        {(t) => (
          <>
            <line class="run-grid-line" x1={AXIS} x2={props.width} y1={yOf(t)} y2={yOf(t)} />
            <text class="run-axis" x={AXIS - 5} y={yOf(t) + 3} text-anchor="end">
              {`${t * 100}%`}
            </text>
          </>
        )}
      </For>
      <Show when={selected() !== -1}>
        <rect
          class="run-trend-pick"
          x={xOf(selected()) - 1}
          y={TOP - 4}
          width={bar() + 2}
          height={plot() + 4}
          rx="2"
        />
        <path
          class="run-trend-caret"
          d={`M${xOf(selected()) + bar() / 2 - 3} ${props.height - BOTTOM + 7} l3 -4 l3 4z`}
        />
      </Show>
      <For each={stacks()}>
        {(c) => (
          <For each={c.rects}>
            {(r) => <rect x={c.x} y={r.y} width={bar()} height={r.h} style={{ fill: r.color }} />}
          </For>
        )}
      </For>
    </svg>
  )
}
