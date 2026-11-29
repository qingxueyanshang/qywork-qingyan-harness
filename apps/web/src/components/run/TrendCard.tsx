import type { ContextBreakdown, MonitorRequest } from '@qywork/core'
import { createMemo, For, Show } from 'solid-js'
import { GROUP_COLOR } from '../../lib/context-groups.ts'
import { compact } from '../../lib/step-view.ts'
import { IconChartBars, IconPlus, IconSparkle, IconUser } from '../Icons.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import { AXIS, BOTTOM, createBoxSize, createColumns, TOP, TREND_GAP, TREND_STEP } from './chart.ts'
import type { RunMonitor } from './controller.ts'
import { clockOf, NA } from './format.ts'
import {
  breakdownTotal,
  type Column,
  columnOf,
  compactionMarks,
  deltaExtent,
  deltaOf,
  failedRequest,
  liveRequest,
  STACK_ORDER,
  totalScale,
} from './model.ts'

/** 趋势图上的一个压缩标记：剪刀的横坐标与回收量的位置；`label` 为 null 时只绘制剪刀。 */
interface MarkView {
  x: number
  label: { text: string; at: number; anchor: 'start' | 'end' } | null
}

/** 请求状态在摘要行中的写法；已完成的请求显示时刻。用词与逐请求表的「结果」列一致。 */
const STATUS_TEXT: Partial<Record<MonitorRequest['status'], string>> = {
  pending: '未发出',
  in_flight: '进行中',
  uncertain: '结果不明',
  rejected: '被拒绝',
}

/**
 * 上下文趋势：本会话每次主请求一列，按分组堆叠；绘制各次请求的触发线，压缩处标出回收量。
 * 全量显示每次请求的占用，增量显示相对上一次请求的变化（减少的部分绘制于零线以下）。
 *
 * 点击一列或用左右方向键选中请求，下方三行给出该请求所在轮次的用户消息、这次新进入的内容与这次的回复。
 * 图的尺寸取容器尺寸：容器在宽面板中随所在列伸展到面板底部，不随数据与选中项变化。
 */
export function TrendCard(props: { monitor: RunMonitor }) {
  const m = props.monitor
  const box = createBoxSize()
  const tools = () => (m.series()?.tools ?? []).reduce((n, t) => n + t.calls, 0)

  return (
    <section class="run-card run-a-trend">
      <header class="run-card-head">
        <IconChartBars size={14} />
        <span class="run-card-title">上下文趋势</span>
        <span class="run-card-right seg">
          <button
            type="button"
            class="seg-item"
            classList={{ active: m.mode() === 'total' }}
            onClick={() => m.setMode('total')}
          >
            全量
          </button>
          <button
            type="button"
            class="seg-item"
            classList={{ active: m.mode() === 'delta' }}
            onClick={() => m.setMode('delta')}
          >
            增量
          </button>
        </span>
      </header>
      <div class="run-card-meta">
        <span>
          请求 <b>{m.requests().length}</b>
        </span>
        <span>
          工具调用 <b>{tools()}</b>
        </span>
        <span>
          压缩 <b>{m.series()?.compactions.length ?? 0}</b>
        </span>
      </div>
      <div class="run-chart run-chart-trend" ref={box.ref}>
        <Show
          when={!m.seriesError()}
          fallback={<LoadState error={m.seriesError()} onRetry={m.retry} />}
        >
          <Show when={box.size().width > 0 && box.size().height > 0}>
            <Chart monitor={m} width={box.size().width} height={box.size().height} />
          </Show>
        </Show>
      </div>
      <Brief monitor={m} />
    </section>
  )
}

function Chart(props: { monitor: RunMonitor; width: number; height: number }) {
  const m = props.monitor
  const height = () => props.height
  const base = () => height() - BOTTOM
  const plot = () => base() - TOP
  const {
    columns,
    step,
    bar,
    xOf,
    selected: selCol,
    onClick,
    onKeyDown,
  } = createColumns(m, () => props.width, TREND_STEP, TREND_GAP)

  /** 列中显示的分组值：全量为该列最后一次请求的占用，增量为它相对该列第一次请求之前一次的变化。 */
  const valuesOf = (c: Column): ContextBreakdown => {
    const rs = m.requests()
    const cur = rs[c.index]!.breakdown
    return m.mode() === 'total' ? cur : deltaOf(cur, rs[c.first - 1]?.breakdown ?? null)
  }

  /** 纵轴：全量为 0 到上限；增量为零线上下各自的最大值。取派生值：每一段的计算都要读取，直接写成函数时增量模式按列数的平方重复计算。 */
  const axis = createMemo(() => {
    if (m.mode() === 'total') return { up: totalScale(m.requests()), down: 0 }
    let up = 0
    let down = 0
    for (const c of columns()) {
      const e = deltaExtent(valuesOf(c))
      up = Math.max(up, e.up)
      down = Math.max(down, e.down)
    }
    return { up: Math.max(1, up), down }
  })
  const zero = () => TOP + plot() * (axis().up / (axis().up + axis().down))
  const yOf = (v: number) => zero() - (v / (axis().up + axis().down)) * plot()

  const segments = (c: Column, col: number) => {
    const values = valuesOf(c)
    const out: { y: number; h: number; color: string }[] = []
    let up = zero()
    let down = zero()
    for (const g of STACK_ORDER) {
      const v = values[g]
      const h = (Math.abs(v) / (axis().up + axis().down)) * plot()
      if (h < 0.5) continue
      // 足够高的段之间留出一道底色间隔，相邻两段的边界在任何颜色组合下都可辨认。
      const gap = h >= 3 ? 1 : 0
      if (v > 0) {
        up -= h
        out.push({ y: up + gap, h: h - gap, color: GROUP_COLOR[g] })
      } else {
        out.push({ y: down, h: h - gap, color: GROUP_COLOR[g] })
        down += h
      }
    }
    return { x: xOf(col), top: up, bottom: down, out }
  }

  /** 触发线：相邻且数值相同的列连成一段；早于该字段的旧请求没有触发线。只在全量模式下绘制。 */
  const trigger = () => {
    if (m.mode() !== 'total') return ''
    const rs = m.requests()
    let d = ''
    let last: number | null = null
    columns().forEach((c, col) => {
      const at = rs[c.index]!.compactAt
      const x0 = AXIS + col * step()
      if (at === null) {
        last = null
        return
      }
      const y = yOf(at)
      d += last === at ? ` H${x0 + step()}` : ` M${x0} ${y} H${x0 + step()}`
      last = at
    })
    return d.trim()
  }

  const marks = () => {
    if (m.mode() !== 'total') return []
    const series = m.series()
    if (!series) return []
    /** 已占用到的横坐标：标记与数值都不与左侧已绘制的内容重叠。 */
    let used = -Infinity
    return compactionMarks(m.requests(), series.compactions).flatMap((mk): MarkView[] => {
      const x = xOf(columnOf(columns(), mk.index)) + bar() / 2
      if (x - 5 < used) return []
      const left = used
      used = x + 5
      const text = mk.reclaimed === null ? null : `−${compact(mk.reclaimed)}`
      // 数值约按每个字符 5.6px 估算宽度：右侧空间不足时放在标记左侧，两侧空间都不足时只绘制标记。
      const w = text === null ? 0 : text.length * 5.6
      if (text === null) return [{ x, label: null }]
      if (x + 7 + w <= props.width) {
        used = x + 7 + w + 4
        return [{ x, label: { text, at: x + 7, anchor: 'start' } }]
      }
      return [{ x, label: x - 7 - w >= left ? { text, at: x - 7, anchor: 'end' } : null }]
    })
  }

  const ticks = () =>
    m.mode() === 'total'
      ? [axis().up, axis().up / 2, 0]
      : [axis().up, 0, ...(axis().down > 0 ? [-axis().down] : [])]

  return (
    <svg
      class="run-trend"
      width={props.width}
      height={height()}
      viewBox={`0 0 ${props.width} ${height()}`}
      role="img"
      aria-label="逐请求上下文占用"
      tabindex="0"
      onKeyDown={onKeyDown}
      onClick={onClick}
    >
      <For each={ticks()}>
        {(t) => (
          <>
            <line class="run-grid-line" x1={AXIS} x2={props.width} y1={yOf(t)} y2={yOf(t)} />
            <text class="run-axis" x={AXIS - 5} y={yOf(t) + 3} text-anchor="end">
              {t === 0 ? '0' : `${t < 0 ? '−' : ''}${compact(Math.abs(t))}`}
            </text>
          </>
        )}
      </For>
      <Show when={selCol() !== -1}>
        <rect
          class="run-trend-pick"
          x={xOf(selCol()) - 2}
          y={TOP - 4}
          width={bar() + 4}
          height={plot() + 4}
          rx="3"
        />
      </Show>
      <For each={columns()}>
        {(c, col) => {
          const r = () => m.requests()[c.index]!
          const s = () => segments(c, col())
          return (
            <g classList={{ 'run-trend-failed': failedRequest(r()) }}>
              <For each={s().out}>
                {(seg) => (
                  <rect
                    x={s().x}
                    y={seg.y}
                    width={bar()}
                    height={seg.h}
                    style={{ fill: seg.color }}
                  />
                )}
              </For>
              <Show when={liveRequest(r())}>
                <rect
                  class="run-trend-live"
                  x={s().x - 0.5}
                  y={s().top - 0.5}
                  width={bar() + 1}
                  height={Math.max(1, s().bottom - s().top) + 1}
                  rx="1"
                />
              </Show>
              <Show when={r().status === 'rejected'}>
                <text
                  class="run-trend-x"
                  x={s().x + bar() / 2}
                  y={s().top - 3}
                  text-anchor="middle"
                >
                  ×
                </text>
              </Show>
            </g>
          )
        }}
      </For>
      <Show when={trigger()}>
        <path class="run-trigger" d={trigger()} />
      </Show>
      <For each={marks()}>
        {(mk) => (
          <g class="run-trend-mark">
            <g transform={`translate(${mk.x - 5} ${TOP - 15}) scale(0.42)`}>
              <circle cx="6.5" cy="6.5" r="2.8" />
              <circle cx="6.5" cy="17.5" r="2.8" />
              <path d="M8.8 8.3 19.5 17M8.8 15.7 19.5 7" />
            </g>
            <Show when={mk.label}>
              {(l) => (
                <text class="run-axis" x={l().at} y={TOP - 6} text-anchor={l().anchor}>
                  {l().text}
                </text>
              )}
            </Show>
          </g>
        )}
      </For>
      <Show when={selCol() !== -1}>
        <path
          class="run-trend-caret"
          d={`M${xOf(selCol()) + bar() / 2 - 3} ${base() + 7} l3 -4 l3 4z`}
        />
      </Show>
      <Show when={columns().length > 0}>
        <text class="run-axis" x={AXIS} y={height() - 3}>
          1
        </text>
        <text class="run-axis" x={props.width} y={height() - 3} text-anchor="end">
          {m.requests().length}
        </text>
      </Show>
      {/* 悬停区域覆盖整列高度，提示给出请求序号与占用；点击由整张图按横坐标换算列（`onPointer`）。 */}
      <For each={columns()}>
        {(c, col) => (
          <rect
            class="run-trend-hit"
            x={AXIS + col() * step()}
            y={TOP - 4}
            width={step()}
            height={plot() + 4}
            data-tip={`第 ${c.index + 1} 次请求 · ≈${compact(breakdownTotal(m.requests()[c.index]!.breakdown))}`}
          />
        )}
      </For>
    </svg>
  )
}

/** 选中请求的三行摘要。条目读取完成之前保留行，文字留空，卡片高度不变。 */
function Brief(props: { monitor: RunMonitor }) {
  const m = props.monitor
  const items = () => {
    const it = m.items()
    return it && it.requestId === m.selected()?.id ? it : null
  }
  const head = () => {
    const r = m.selected()
    if (!r) return null
    return {
      n: m.index() + 1,
      state: STATUS_TEXT[r.status] ?? clockOf(r.createdAt),
      total: `${r.estimated ? '≈' : ''}${compact(breakdownTotal(r.breakdown))}`,
    }
  }
  const text = (v: string | null | undefined) => (items() ? (v ?? NA) : '')

  return (
    <div class="run-brief">
      <div class="run-brief-head">
        <Show when={head()}>
          {(h) => (
            <>
              <b>第 {h().n} 次请求</b>
              <span>
                {h().state} · {h().total}
              </span>
            </>
          )}
        </Show>
      </div>
      <div class="run-brief-row">
        <span class="run-tile">
          <IconUser size={12} />
        </span>
        <span class="run-brief-key">用户消息</span>
        <span class="run-brief-text truncate">{text(items()?.userMessage)}</span>
      </div>
      <div class="run-brief-row">
        <span class="run-tile">
          <IconPlus size={12} />
        </span>
        <span class="run-brief-key">新进入</span>
        <span class="run-brief-text truncate">{text(items()?.entered)}</span>
      </div>
      <div class="run-brief-row">
        <span class="run-tile">
          <IconSparkle size={12} />
        </span>
        <span class="run-brief-key">回复</span>
        <span class="run-brief-text truncate">{text(items()?.reply)}</span>
      </div>
    </div>
  )
}
