import { CONTENT_SILENCE_MS } from '@qywork/core'
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js'
import { currentTools } from '../../lib/request-progress.ts'
import { client, isRunning, state, view } from '../../lib/store/index.ts'
import { IconClock } from '../Icons.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import type { RunMonitor } from './controller.ts'
import { Donut } from './Donut.tsx'
import { duration } from './format.ts'
import { timingTotals } from './model.ts'

/**
 * 耗时构成只统计本会话，不含子会话。失败的请求与退避等待单列。
 *
 * 工具执行取各请求按波次合并后的时长之和，不取各工具累计时长之和：后者把同一波次的并行调用分别计入，
 * 合计会远大于实际经过的时间。颜色与上下文分组对应：工具执行用工具的颜色，压缩用会话摘要的颜色。
 */
export function TimingCard(props: { monitor: RunMonitor }) {
  // 模型响应结束后工具和退避仍需计时。只订阅阶段变化，不随每一帧内容重绘。
  const active = createMemo(() => {
    if (!isRunning() || state.connection !== 'ready') return null
    const v = view()
    const req = v.request
    if (req)
      return `${req.requestId}:${req.phase}:${req.transfer?.stage ?? ''}:${req.lastContentKind ?? ''}`
    const tools = currentTools(v)
    return tools.some((item) => item.status === 'running') ? tools.at(-1)?.id : null
  })
  const [now, setNow] = createSignal(0)
  createEffect(() => {
    if (!active()) return
    const tick = () => setNow(Date.now() - client.localTime(0))
    tick()
    const timer = setInterval(tick, 1000)
    onCleanup(() => clearInterval(timer))
  })
  const parts = createMemo(() => {
    const s = props.monitor.series()
    const at = active() ? now() : 0
    // 终态比合并刷新先到。即使时钟已停，也使用本批已回报的时长，直到明细接管。
    const t = untrack(() => {
      const v = view()
      const tools = currentTools(v)
      return timingTotals(
        s?.requests ?? [],
        s?.details ?? new Map(),
        s?.compactionMs ?? 0,
        at || tools.length ? { request: v.request, tools, now: at } : undefined,
      )
    })
    return [
      {
        key: 'request',
        label: '发送请求',
        value: t.request,
        color: 'var(--data-neutral-1)',
        tip: '从发出到云端发起模型请求。没有云端进度时，以收到响应头为界。',
      },
      {
        key: 'wait',
        label: '等待响应',
        value: t.wait,
        color: 'var(--data-neutral-2)',
        tip: `等待首段内容，以及输出中达到 ${CONTENT_SILENCE_MS / 1000} 秒的整段停顿。`,
      },
      {
        key: 'output',
        label: '输出',
        value: t.output,
        color: 'var(--data-output)',
        tip: '模型输出思考和回复正文的时间。',
      },
      {
        key: 'retry',
        label: '失败与重试',
        value: t.retry,
        color: 'var(--warning)',
        tip: '失败请求的耗时及重试前的等待时间。',
      },
      {
        key: 'tools',
        label: '工具执行',
        value: t.tools,
        color: 'var(--ctx-tools)',
        tip: '接收调用参数和执行工具的时间。同批并行执行按最长一次计算。',
      },
      {
        key: 'compaction',
        label: '压缩',
        value: t.compaction,
        color: 'var(--ctx-summary)',
        tip: '生成会话摘要的请求耗时。',
      },
    ].map((p) => ({ ...p, text: duration(p.value) }))
  })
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
