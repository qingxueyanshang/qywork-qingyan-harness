import { For, Show } from 'solid-js'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { failureSummary } from './run-failure.ts'

/**
 * 上下文压缩事件。
 *
 * 压缩不能静默发生：用户需要能据此判断模型为何不再记得之前的内容。
 * 收纳和摘要的结果在同一行显示，主请求的结果由读数条单独报告。
 */
export function CompactionCard(props: { item: TranscriptItem }) {
  const c = () => props.item.compaction
  const label = () => {
    const phase = c()?.phase
    if (phase === 'started') return '正在压缩上下文'
    if (c()?.reasonCode === 'aborted') return '压缩已中断'
    if (phase === 'skipped') return compactionSkipLabel(c()?.reasonCode)
    if (phase === 'failed' || (c()?.summarized === false && c()?.reasonCode)) {
      const prefix = phase === 'failed' ? '压缩失败' : '上下文已收纳，摘要失败'
      const reason = compactionFailureLabel(c()?.reasonCode, c()?.message)
      return reason ? `${prefix}：${reason}` : prefix
    }
    if (c()?.summarized === false) return '上下文已收纳，未调用模型'
    const n = c()?.compactedMessages
    return n ? `上下文已压缩，折叠 ${n} 轮` : '上下文已压缩'
  }
  return (
    <div
      class="compaction"
      classList={{ failed: c()?.phase === 'failed' && c()?.reasonCode !== 'aborted' }}
    >
      <span class="truncate" data-tip={c()?.message}>
        {label()}
      </span>
      <Show when={c()?.phase === 'started'}>
        <div class="compaction-progress" role="progressbar" aria-label="正在压缩上下文">
          <For each={['preparing', 'summarizing', 'saving']}>
            {(stage, index) => (
              <span
                classList={{
                  complete:
                    index() < (c()?.stage === 'saving' ? 2 : c()?.stage === 'summarizing' ? 1 : 0),
                  active: stage === (c()?.stage ?? 'preparing'),
                }}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

/** 没有可压缩的内容。这不是失败，因此不以红色显示，措辞也不含「失败」。 */
function compactionSkipLabel(code: string | undefined): string {
  const map: Record<string, string> = { nothing_to_fold: '无可压缩内容' }
  return (code && map[code]) || '无可压缩内容'
}

/** 模型错误与主请求复用相同的短提示。压缩本身的原因码不直接显示。 */
function compactionFailureLabel(code?: string, message?: string): string {
  const map: Record<string, string> = {
    summary_empty: '摘要为空或被截断',
    no_headroom: '没有可用空间',
    not_smaller: '摘要未比原内容更短',
    over_budget: '摘要过长',
    no_reduction: '请求未变小',
  }
  if (code && map[code]) return map[code]
  const reason = failureSummary(message ?? '', code)
  if (reason === '余额不足') return '接口余额不足'
  if (reason.startsWith('请求超时') || reason.startsWith('HTTP 408 ')) return '请求超时'
  return reason || (code === 'summary_error' ? '摘要调用出错' : '')
}
