/** 输入框顶部的当前目标栏。完成后的目标不再显示。 */

import type { Goal } from '@qywork/core'
import { createSignal, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import { deleteGoal, interrupt, isRunning, resumeGoal, state } from '../lib/store/index.ts'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { IconTrash } from './Icons.tsx'

/** 暂停时由「继续」表示可恢复，受阻时保留具体原因。 */
function goalNote(goal: Goal): string | null {
  if (goal.status === 'blocked') return `受阻：${goal.blockedReason ?? '未提供理由'}`
  if (goal.status === 'active' && isRunning()) return '自动继续中'
  return null
}

export function GoalChip() {
  const live = () => {
    const g = state.goal
    return g && g.conversationId === state.activeConversation && g.status !== 'completed' ? g : null
  }

  // 确认框只属于当前快照，切换会话或收到新版本时关闭。
  return (
    <Show when={live()} keyed>
      {(goal) => {
        const [confirming, setConfirming] = createSignal(false)
        return (
          <div class="goal-chip">
            <div class="goal-line">
              <span class="goal-label">目标</span>
              <span class="goal-text truncate" data-tip={goal.objective}>
                {goal.objective}
              </span>
              <Show when={goalNote(goal)}>
                {(note) => (
                  <span
                    class="goal-note truncate"
                    classList={{ blocked: goal.status === 'blocked' }}
                    data-tip={note()}
                  >
                    {note()}
                  </span>
                )}
              </Show>
              <div class="followup-actions">
                <button
                  class="followup-act"
                  type="button"
                  onClick={() => (isRunning() ? interrupt() : resumeGoal())}
                >
                  {isRunning() ? '停止' : '继续'}
                </button>
                <button
                  class="followup-act icon danger"
                  type="button"
                  aria-label="删除目标"
                  data-tip="删除"
                  onClick={() => setConfirming(true)}
                >
                  <IconTrash size={16} />
                </button>
              </div>
            </div>
            <Portal>
              <ConfirmDialog
                open={confirming()}
                title="删除目标？"
                confirmLabel="删除"
                danger
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                  setConfirming(false)
                  deleteGoal(goal)
                }}
              />
            </Portal>
          </div>
        )
      }}
    </Show>
  )
}
