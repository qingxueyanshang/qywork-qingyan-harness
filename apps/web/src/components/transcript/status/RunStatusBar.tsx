import { formatCosts, type RunUsage, runCosts, type StopReason } from '@qywork/core'
import { Show } from 'solid-js'
import { createRunAmount } from '../../../lib/conversation-usage.ts'
import { cacheTip, compact, hitRate, hitTip, stopReasonLabel } from '../../../lib/step-view.ts'
import { hideChatCredits } from '../../../lib/store/index.ts'
import { failureSummary } from './run-failure.ts'

/**
 * Run 收尾条：停止原因、实际用量与耗时，每轮一条。
 *
 * 数据由 props 传入，而不是读取运行中的 view：读取 `ConversationView.usage` /
 * `runStartedAt` 等会话级字段时，整个会话只有一条，第二轮执行完毕会覆盖第一轮的读数，
 * 刷新后一条也不保留。这些数字逐轮保存在 `runs` 表中，每轮一个条目、由投影层从 run 行重建。
 *
 * 执行完毕的轮次由 `RunCard` 传入 run 行的字段；运行中的轮次没有 run 行可读，
 * 由 `<LiveRunBar />` 读取实时状态渲染同一外壳。
 *
 * 必须遵守三条口径：
 * - 正常完成不另外显示「已完成」；只有异常停止与错误正文占用该字段。
 * - 缓存命中未知（该次调用没有用量回报）时显示 `N/A`，不显示 0。
 *   只取最后一次调用，不以上一轮的数值填补当前缺失。
 * - 显示金额时，执行中只显示非零小计，收尾已确认未扣款的轮次显示零积分。
 */
export function RunStatusBar(props: {
  usage: RunUsage | null
  stopReason: StopReason | null
  /** 单位为秒。null 表示没有可信的起止时刻，不显示该字段。 */
  elapsed: number | null
  running: boolean
  platform?: boolean
  /**
   * 运行时该字段显示的内容。
   *
   * 会话列共用的时钟负责静默判定，直接读取 `Date.now()` 不会触发界面更新。
   */
  liveNote?: string | { text: string; tip: string }
  /** 错误正文或停止依据（`stopDetail`），没有时为 null。显示时它替代停止原因，而不是与停止原因并列显示。 */
  errorMessage?: string | null
  errorCode?: string | null
}) {
  // 重连时空闲快照可能先于结束记录到达。忙闲只控制动画与阶段文字，收尾读数以本轮停止原因为准。
  const trackedAmount = createRunAmount(() => props.usage, 'transcript')
  const amount = () => {
    if (hideChatCredits() !== false || !props.usage) return null
    if (props.stopReason !== null) return trackedAmount()
    const costs = runCosts(props.usage)
    return Object.keys(costs).length ? formatCosts(costs) : null
  }
  // 首次用量到达前还没有“最后一次调用”的命中记录：运行中隐藏，不能先把 N/A 显示成报错。
  // 已结束但 usage 为空（如模型在 usage 生成前报错）仍显示 N/A，见下方收尾条约定。
  const hit = () => {
    const u = props.usage
    if (props.stopReason === null && !u?.turns.length) return null
    return u ? hitRate(u) : 'N/A'
  }
  const hitDescription = () => {
    const tip = props.usage && hitTip(props.usage)
    if (tip && tip !== cacheTip(true, false)) return tip
    return '最后一次模型调用的缓存命中占输入总量的比例'
  }
  const live = () => {
    const note = props.liveNote
    return typeof note === 'string' ? { text: note, tip: note } : note
  }
  const normal = () => !props.stopReason || props.stopReason === 'completed'
  /**
   * 停止原因的文字。
   *
   * 本轮只显示一个停止原因。故障编号、请求号和此前的失败原文保留在悬停提示中。
   *
   * 以等待用户回复或完成结束的一轮，正文是待办中受阻项的条件与失败项的原因（`agent/loop/turn-end.ts` 的 `stopDetail`），
   * 待办清单每一行下方已显示同一内容：读数条不显示该正文，等待用户回复只显示停止原因的名称，完成不显示。
   */
  const detail = () =>
    props.stopReason === 'awaiting_user' || props.stopReason === 'completed'
      ? null
      : props.errorMessage?.trim() || null
  const reason = () => {
    if (props.running || !props.stopReason || props.stopReason === 'completed') return null
    const message = detail()
    if (props.stopReason === 'provider_error') {
      return failureSummary(message ?? '', props.errorCode) || stopReasonLabel(props.stopReason)
    }
    // 进程退出、输出截断等已有明确的停止原因；中断来源单独保留。
    if (props.stopReason === 'user_interrupt' && message) return message
    return stopReasonLabel(props.stopReason) ?? message
  }
  // 全局提示优先展示错误原文。没有原文时，仅为当前列宽下被截断的名称提供全文。
  // WebKit 触屏需要元素自身监听 click，轻点文本才会触发文档上的提示。
  const prepareReasonTip = ({ currentTarget: el }: { currentTarget: HTMLSpanElement }) => {
    if (detail()) return
    if (el.scrollWidth > el.clientWidth) el.dataset.tip = el.textContent!
    else delete el.dataset.tip
  }

  return (
    <div class="run-strip" classList={{ done: !props.running, abnormal: !normal() }}>
      {/* 运行指示条：运行时星点流动、五段依次提亮，执行完毕后暂停动画并降低亮度。
          「运行中」与「已执行完毕」必须在视野边缘即可区分，仅靠文字变化无法做到。
          五段分别编写：每段各有一条错开延时的动画与各自的星点数。 */}
      <span class="run-galaxy" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
        <span />
      </span>

      <span class="run-readout">
        <span class="run-values">
          {/* 本轮开始的确认到达前保留耗时列，避免确认到达时后续读数发生位移。 */}
          <Show when={props.running || props.elapsed !== null}>
            <span
              class="run-metric run-elapsed"
              data-tip={props.elapsed === null ? undefined : '本轮耗时'}
              aria-hidden={props.elapsed === null}
            >
              {props.elapsed === null ? '' : `${props.elapsed.toFixed(1)}s`}
            </span>
          </Show>
          <Show when={props.usage}>
            {(usage) => (
              <>
                <span class="run-metric" data-tip="输入 / 输出 token">
                  ↓{compact(usage().inputTokens)} ↑{compact(usage().outputTokens)}
                </span>
                <Show when={amount()}>
                  {(amount) => <span class="run-metric run-cost">{amount()}</span>}
                </Show>
              </>
            )}
          </Show>
          {/* 模型在 usage 生成前报错时，同样必须明确显示为未知。
            口径（取最后一次调用、区分 null 与 0）只由 `hitRate` 维护。 */}
          <Show when={hit()}>
            {(rate) => (
              <span class="run-metric" data-tip={hitDescription()}>
                命中 {rate()}
              </span>
            )}
          </Show>
        </span>
        {/*
         * 「正在思考…」等运行状态位于金额之后，与停止原因占用同一字段。
         *
         * 不要把它悬浮在输入区上方：那里没有预留位置，它出现与消失会推动整个输入框，
         * 即尺寸随内容变化。该字段的用途是显示本轮状态：运行时说明正在进行的操作，
         * 执行完毕后说明停止原因，位置与语义一致。
         */}
        <Show when={props.running && live()?.text}>
          <span class="run-live" data-tip={live()?.tip}>
            {live()?.text}
          </span>
        </Show>
        {/* 停止原因排在末位：它长度不定，排在最前会把后续读数整体右移，
            出错的轮次与正常轮次的列无法对齐。排在末位时，前面各字段的位置固定。 */}
        <Show when={reason()}>
          <span
            class="run-reason"
            data-tip={detail() ?? undefined}
            on:pointerover={prepareReasonTip}
            on:click={prepareReasonTip}
          >
            {reason()}
          </span>
        </Show>
      </span>
    </div>
  )
}
