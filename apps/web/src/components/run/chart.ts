/**
 * 趋势图与缓存图共用的横向布局与选择操作。两张图的每列最小宽度不同（`TREND_STEP`、`MIN_STEP`），列数不同，不逐列对齐；
 * 选中项相同，各自标出选中请求所在的列。
 */

import { type Accessor, createMemo, createSignal, onCleanup, onMount } from 'solid-js'
import type { RunMonitor } from './controller.ts'
import { type Column, columnOf, columnsFor } from './model.ts'

/** 左侧刻度的宽度。 */
export const AXIS = 32
/** 每列至少占用的宽度。请求更多时相邻请求合为一列，渲染的列数不超过宽度除以该值。 */
export const MIN_STEP = 3
/**
 * 趋势图每列至少占用的宽度，柱之间留 `TREND_GAP` 的间隔。不要改回 `MIN_STEP`：趋势图每列按十个分组堆叠，
 * 列宽 3px 时请求多的会话成为数百根细柱，每根再切为十段，用户认为观感差；缓存图每列只有三段，保持 3px。
 */
export const TREND_STEP = 10
export const TREND_GAP = 3
/** 单根柱的最大宽度：请求很少时柱不随面板加宽无限变粗。 */
export const MAX_BAR = 16
/** 图形区上方留给压缩标记，下方留给序号与选中标记。 */
export const TOP = 18
export const BOTTOM = 16

/**
 * 容器的内容尺寸。图形按容器尺寸绘制，容器的尺寸由卡片排布决定，不由图形决定：
 * 图形绝对定位于容器之内，不参与容器的尺寸计算，否则面板缩小时容器无法随之缩小。
 */
export function createBoxSize(): {
  ref: (el: HTMLElement) => void
  size: Accessor<{ width: number; height: number }>
} {
  const [size, setSize] = createSignal({ width: 0, height: 0 })
  let el: HTMLElement | undefined
  onMount(() => {
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect
      if (r) setSize({ width: Math.floor(r.width), height: Math.floor(r.height) })
    })
    if (el) ro.observe(el)
    onCleanup(() => ro.disconnect())
  })
  return {
    ref: (e) => {
      el = e
    },
    size,
  }
}

/** 一张图的横向布局：列、列宽、柱宽与各列柱的左边。`minStep` 是每列至少占用的宽度，`gap` 是柱之间的间隔。 */
export function createColumns(
  monitor: RunMonitor,
  width: Accessor<number>,
  minStep = MIN_STEP,
  gap = 1,
) {
  const columns = createMemo((): Column[] =>
    columnsFor(monitor.requests().length, Math.floor((width() - AXIS) / minStep)),
  )
  const step = () => (width() - AXIS) / Math.max(1, columns().length)
  const bar = () => Math.min(MAX_BAR, step() > gap + 1 ? step() - gap : step() * 0.75)
  const xOf = (col: number) => AXIS + col * step() + (step() - bar()) / 2
  const selected = () => columnOf(columns(), monitor.index())

  /** 点击位置所在的列。整列高度都可点中，比柱本身宽。 */
  const onClick = (e: MouseEvent) => {
    const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
    const c = columns()[Math.floor((e.clientX - box.left - AXIS) / step())]
    if (c) monitor.pick(monitor.requests()[c.index]!.id)
  }

  /** 左右方向键逐次移动，Home 与 End 到首尾。按请求移动，不按列移动。 */
  const onKeyDown = (e: KeyboardEvent) => {
    const rs = monitor.requests()
    if (rs.length === 0) return
    const to =
      e.key === 'ArrowLeft'
        ? monitor.index() - 1
        : e.key === 'ArrowRight'
          ? monitor.index() + 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? rs.length - 1
              : null
    if (to === null) return
    e.preventDefault()
    monitor.pick(rs[Math.max(0, Math.min(rs.length - 1, to))]!.id)
  }

  return { columns, step, bar, xOf, selected, onClick, onKeyDown }
}
