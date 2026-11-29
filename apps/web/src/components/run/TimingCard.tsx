import { Show } from 'solid-js'
import { IconClock } from '../Icons.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import type { RunMonitor } from './controller.ts'
import { Donut } from './Donut.tsx'
import { duration } from './format.ts'
import { timingTotals } from './model.ts'

/**
 * 耗时构成：本会话主请求的等待响应与输出、失败与重试、工具执行、压缩。范围是本会话自身的轮次，不含子会话。
 * 等待响应与输出只统计取得结果的请求；被拒或结果未知的请求整段与重发前的退避等待单列为失败与重试。
 *
 * 工具执行取各请求按波次合并后的时长之和，不取各工具累计时长之和：后者把同一波次的并行调用分别计入，
 * 合计会远大于实际经过的时间。颜色与上下文分组对应：工具执行用工具的颜色，压缩用会话摘要的颜色。
 */
export function TimingCard(props: { monitor: RunMonitor }) {
  const totals = () => {
    const s = props.monitor.series()
    return s ? timingTotals(s.requests, s.details, s.compactionMs) : null
  }
  const parts = () => {
    const t = totals() ?? { wait: 0, output: 0, retry: 0, tools: 0, compaction: 0 }
    return [
      { key: 'wait', label: '等待响应', value: t.wait, color: 'var(--data-neutral-2)' },
      { key: 'output', label: '输出', value: t.output, color: 'var(--data-output)' },
      { key: 'retry', label: '失败与重试', value: t.retry, color: 'var(--warning)' },
      { key: 'tools', label: '工具执行', value: t.tools, color: 'var(--ctx-tools)' },
      { key: 'compaction', label: '压缩', value: t.compaction, color: 'var(--ctx-summary)' },
    ].map((p) => ({ ...p, text: duration(p.value) }))
  }
  const sum = () => parts().reduce((n, p) => n + p.value, 0)

  return (
    <section class="run-card run-a-time">
      <header class="run-card-head">
        <IconClock size={14} />
        <span class="run-card-title">耗时构成</span>
      </header>
      <Show
        when={!props.monitor.seriesError()}
        fallback={<LoadState error={props.monitor.seriesError()} onRetry={props.monitor.retry} />}
      >
        <Donut parts={parts()} center={duration(sum())} caption="合计" label="耗时构成" />
      </Show>
    </section>
  )
}
