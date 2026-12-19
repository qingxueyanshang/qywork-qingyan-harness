import { For } from 'solid-js'
import { NA } from './format.ts'

/** 环形图的一段。`text` 是图例中的数值写法，`share` 由组件按 `value` 计算。 */
export interface DonutPart {
  key: string
  label: string
  value: number
  color: string
  text: string
  tip?: string
}

const R = 38
const WIDTH = 12
const CIRC = 2 * Math.PI * R
/** 段与段之间的间隔（沿圆周的长度）。短于两倍间隔的段不留间隔，否则整段消失。 */
const GAP = 2

/**
 * 环形图与图例。图例按段的顺序列出名称、数值与占比，颜色只用于色块，文字一律用正文色。
 *
 * 从十二点方向顺时针绘制；合计为 0 时只绘制底环，图例照常列出全部行，行数不随数据变化。
 */
export function Donut(props: {
  parts: DonutPart[]
  center: string
  caption: string
  label: string
}) {
  const total = () => props.parts.reduce((n, p) => n + Math.max(0, p.value), 0)
  const arcs = () => {
    let at = 0
    return props.parts.flatMap((p) => {
      const len = total() > 0 ? (Math.max(0, p.value) / total()) * CIRC : 0
      const start = at
      at += len
      if (len <= 0) return []
      const gap = len > 2 * GAP ? GAP : 0
      return [{ key: p.key, color: p.color, len: len - gap, start }]
    })
  }
  const share = (v: number) => (total() > 0 ? `${((v / total()) * 100).toFixed(1)}%` : '0%')

  return (
    <div class="run-donut">
      <svg width="96" height="96" viewBox="0 0 96 96" role="img" aria-label={props.label}>
        <circle class="run-donut-track" cx="48" cy="48" r={R} fill="none" stroke-width={WIDTH} />
        <For each={arcs()}>
          {(a) => (
            <circle
              cx="48"
              cy="48"
              r={R}
              fill="none"
              stroke-width={WIDTH}
              style={{ stroke: a.color }}
              stroke-dasharray={`${a.len} ${CIRC}`}
              stroke-dashoffset={String(-a.start)}
              transform="rotate(-90 48 48)"
            />
          )}
        </For>
        <text class="run-donut-big" x="48" y="49" text-anchor="middle">
          {props.center}
        </text>
        <text class="run-donut-small" x="48" y="63" text-anchor="middle">
          {props.caption}
        </text>
      </svg>
      <ul class="run-legend">
        <For each={props.parts}>
          {(p) => (
            <li data-tip={p.tip}>
              <i class="run-swatch" style={{ background: p.color }} />
              <span class="run-legend-name">{p.label}</span>
              <span class="run-legend-value">{p.text}</span>
              <span class="run-legend-share">{p.text === NA ? '' : share(p.value)}</span>
            </li>
          )}
        </For>
      </ul>
    </div>
  )
}
