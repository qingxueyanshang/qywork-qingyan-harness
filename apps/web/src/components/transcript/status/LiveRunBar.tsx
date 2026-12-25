import {
  CLOUD_PROVIDER,
  retryAttemptText,
  CONTENT_SILENCE_MS as SILENT_MS,
  type TransferReading,
} from '@qywork/core'
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from 'solid-js'
import { currentTools, waitingStart } from '../../../lib/request-progress.ts'
import {
  type ConversationView,
  client,
  state,
  type TranscriptItem,
} from '../../../lib/store/index.ts'
import { RunCard } from './RunCard.tsx'

const thinking = Symbol('thinking')

/** 只在悬停时说明等待位置。响应头与模型输出是两个不同的信号。 */
const waitTip: Record<TransferReading['stage'], string> = {
  queued: '云端正在等待接收请求',
  upload: '云端尚未收齐请求',
  received: '云端已收齐请求',
  forwarding: '云端已请求上游，尚未收到响应',
  upstream: '上游已响应，尚未收到模型输出',
  returning: '云端已收到响应，正在回传',
}

/** 会话流的最后一项是进行中的压缩。 */
function compacting(view: ConversationView): boolean {
  const items = view.transcript
  const last = items[items.length - 1]
  return last?.kind === 'compaction' && last.compaction?.phase === 'started'
}

/**
 * 本轮当前所处的阶段。
 *
 * 阶段只有一个来源：会话的当前请求投影（`store/state.ts` 的 `RequestProjection`）。
 * 实时事件与刷新快照按同一规则写入它，因此刷新前后该字段显示相同的文字。
 *
 * 该字段描述阶段，不描述动作。工具分组标题按开头计数（「文件读写 3 次，命令执行 1 次」），
 * 两者粒度不同、内容不重复。
 *
 * 接收调用参数时显示「正在生成」。工具启动后才显示「正在执行」，不再按模型输出间隔计时。
 * 已完成的工具卡片不能覆盖下一次请求的状态。
 *
 * 请求从发出时计时，等待响应从云端发起上游请求时计时。没有云端读数时沿用响应头作为分界。
 * 已有输出时才按 `lastContentAt` 计算内容间隔。缺少时刻时不显示秒数。
 */
function liveStatus(
  now: number,
  current: ConversationView,
): typeof thinking | string | { text: string; tip: string } {
  /*
   * 连接状态不是 ready 时，该字段不显示内容。
   *
   * 等待时长在字面上仍然成立，但会把服务端断开表述为响应缓慢：
   * 用户会继续等待，而此时服务端已不可用，停止按钮也无法生效。
   * 连接状态由顶部的连接横幅显示（含重试倒计时）；此处再显示一次即形成两份文案，
   * 日后会出现不一致。
   */
  if (state.connection !== 'ready' || current.error || compacting(current)) return ''
  if (currentTools(current).some((item) => item.status === 'running'))
    return { text: '正在执行…', tip: '工具正在运行' }

  const req = current.request
  // 刷新期间参数事件可能先于请求快照到达。快照到达后以本次请求的内容类别和时刻为准。
  const toolCall = { text: '正在生成…', tip: '正在接收调用参数，工具尚未启动' }
  if (!req) {
    if (current.generatingToolCall) return toolCall
    // 只有忙闲快照时不能推断正在请求，历史可能包含正在执行的工具或已结束的主轮次。
    if (current.runStartedAt === null && !current.runId && current.history.loading) return ''
    return '正在请求…'
  }
  // 等待服务恢复阶段的序号按恢复阶段计数，显示为第几次重试会与快速重发的次数混淆。
  const waiting = (message: string, progress?: string) => {
    const retry = req.attempt && !req.recovering ? retryAttemptText(req) : ''
    const text = [retry, message].filter(Boolean).join(' · ')
    return progress ? { text, tip: progress } : text
  }
  switch (req.phase) {
    case 'backoff': {
      // 等待 0 毫秒的首次重连没有倒计时。服务恢复阶段由同一模型的成功请求提前唤醒。
      const seconds = Math.ceil(((req.backoffUntil ?? now) - now) / 1000)
      if (req.recovering) return seconds > 0 ? `等待服务恢复 · 最多 ${seconds} 秒` : '等待服务恢复'
      return waiting(seconds > 0 ? `${seconds} 秒后` : '')
    }
    case 'sent':
    case 'headers': {
      const start = waitingStart(req)
      const sent = start !== null
      const label = sent ? '等待响应' : '正在请求'
      const since = start ?? req.sentAt
      return waiting(
        since !== null && now - since >= SILENT_MS
          ? `${label} · ${Math.round((now - since) / 1000)} 秒`
          : `${label}…`,
        req.transfer ? waitTip[req.transfer.stage] : sent ? '正在等待首段内容' : undefined,
      )
    }
    case 'content': {
      if (req.lastContentAt !== null && now - req.lastContentAt >= SILENT_MS) {
        return {
          text: `等待响应 · ${Math.round((now - req.lastContentAt) / 1000)} 秒`,
          tip: '已收到部分内容，正在等待下一段',
        }
      }
      if (req.lastContentKind === 'tool_arguments') {
        return current.generatingToolCall ? toolCall : '等待响应…'
      }
      if (req.lastContentKind === 'other') {
        const since = req.lastVisibleAt ?? waitingStart(req) ?? req.sentAt
        return {
          text:
            since !== null && now - since >= SILENT_MS
              ? `等待响应 · ${Math.round((now - since) / 1000)} 秒`
              : '等待响应…',
          tip: '仍在接收数据，尚无新的可见内容',
        }
      }
      if (req.lastContentKind === 'thinking') return thinking
      if (req.lastContentKind === 'text') return '正在回复…'
      return '等待响应…'
    }
  }
}

/** 同一会话列共用一个时钟。思考行只订阅阶段变化，不随每次计时更新。 */
export function createRunProgress(view: () => ConversationView, running: () => boolean) {
  const [now, setNow] = createSignal(Date.now())
  // 开始时刻到达时同步时钟，避免上一帧的 now 早于新的开始时刻。
  createEffect(
    on([running, () => view().runStartedAt], ([running]) => {
      if (!running) return
      setNow(Date.now())
      const t = setInterval(() => setNow(Date.now()), 100)
      onCleanup(() => clearInterval(t))
    }),
  )

  // 整轮起点已换算为本机时刻，请求事件与快照则保留服务端时刻。
  const status = createMemo(() =>
    running() ? liveStatus(now() - client.localTime(0), view()) : '',
  )
  const isThinking = createMemo(() => {
    if (status() !== thinking) return false
    const id = view().request?.thinkingStepId
    return !id || view().transcript.at(-1)?.id === id
  })
  const note = () => {
    const value = status()
    return value === thinking ? '正在思考…' : value
  }
  const elapsed = () => {
    const from = view().runStartedAt
    return from === null ? null : (now() - from) / 1000
  }
  return { running, isThinking, note, elapsed }
}

export function LiveRunBar(props: {
  conversationId: string
  view: ConversationView
  progress: ReturnType<typeof createRunProgress>
  finished?: TranscriptItem | undefined
}) {
  // 压缩期间只显示压缩进度，本轮计时不受读数条显隐影响。
  return (
    <Show when={props.finished || !compacting(props.view)}>
      <RunCard
        item={props.finished}
        view={props.view}
        elapsed={props.progress.elapsed()}
        running={props.progress.running()}
        platform={
          state.conversations.find((c) => c.id === props.conversationId)?.provider ===
          CLOUD_PROVIDER
        }
        liveNote={props.progress.note()}
      />
    </Show>
  )
}
