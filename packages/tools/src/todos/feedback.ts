/** 只依据本轮连续的清单提交和权限裁决引导下一步，不以提交次数决定轮次终态。 */
import { DelegatePort, type ToolContext, todoSequence } from '@qywork/agent/loop'
import type { TodoItem } from '@qywork/core'

/** 条目由 parseTodos 归一化，所有字段均为字符串。 */
export function sameTodo(a: TodoItem, b: TodoItem): boolean {
  const keys = Object.keys(a) as (keyof TodoItem)[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

function open(item: TodoItem): boolean {
  return item.status === 'pending' || item.status === 'in_progress'
}

/** 待执行与进行中之间的切换不表示任务已经执行。 */
function sameWork(a: TodoItem, b: TodoItem): boolean {
  return open(a) && open(b) ? a.content === b.content : sameTodo(a, b)
}

export function reviewSubmission(ctx: ToolContext, prior: TodoItem[], todos: TodoItem[]): string {
  const sequence = todoSequence(ctx.state)
  if (!sequence) return ''
  const need = sequence.permissionNeed?.()
  const index = sequence.deniedIndex ?? prior.findIndex((item) => item.status === 'in_progress')
  const target = todos[index]
  const before = prior[index]
  // 只有本轮原有的唯一可执行项可以自动标为受阻。多项未完成时由模型判断依赖关系。
  if (
    need &&
    before &&
    target &&
    before.content === target.content &&
    prior.length === todos.length &&
    prior.every((item, i) => i === index || sameTodo(item, todos[i]!)) &&
    !ctx.port(DelegatePort)?.inflight().length
  ) {
    const othersOpen = prior.some((item, i) => i !== index && open(item))
    sequence.deniedIndex = index
    if (othersOpen && open(target)) {
      return '被拒绝的操作未执行。请标明需要用户授权的条目，继续处理不依赖该操作的工作。'
    }
    if (!othersOpen && target.status === 'blocked' && target.blocker === 'user_only') {
      sequence.repeats = 0
      return '已记录受阻条件。请直接告知用户需要完成的操作，无需再次提交清单。'
    }
    if (!othersOpen && target.status !== 'blocked' && target.status !== 'failed') {
      const attempt = ++sequence.repeats
      if (before.status === 'blocked' || attempt >= 3) {
        todos[index] =
          before.status === 'blocked'
            ? before
            : { ...target, status: 'blocked', blocker: 'user_only', need }
        return `第 ${index + 1} 项已标为受阻。请直接说明被拒绝的操作尚未执行，并请用户${todos[index].need}。无需再次提交清单。`
      }
      // 权限拒绝不是完成凭据，保留尚未解决的状态。
      if (target.status === 'completed') todos[index] = before
      if (attempt === 1) {
        return `上次操作因权限不足未执行，不能据此标记完成。若该操作必需，请将第 ${index + 1} 项标为 blocked，blocker 填 user_only，need 填「${need}」。`
      }
      return `当前目标：${target.content}\n清单中 ${prior.filter((t) => t.status === 'completed').length}/${prior.length} 项已标为完成。被拒绝的操作仍未执行。请记录受阻条件并请用户${need}，不得改用其他写法执行同一操作。`
    }
  }

  delete sequence.permissionNeed
  delete sequence.deniedIndex
  if (prior.length !== todos.length || !prior.every((item, i) => sameWork(item, todos[i]!))) {
    sequence.repeats = 0
    return ''
  }
  if (
    !sequence.repeats &&
    !prior.some((item) => item.status === 'in_progress') &&
    todos.some((item) => item.status === 'in_progress')
  )
    return ''
  const current = todos.find((item) => item.status === 'in_progress') ?? todos.find(open)
  if (!current) return '清单已无可执行项。请根据实际结果回复用户。'
  if (++sequence.repeats === 1) return '请直接执行下一项操作，取得新结果后再更新清单。'
  return `尚未解决：${current.content}\n请核对最近的执行结果，继续可执行的工作；确需用户协助时，记录受阻原因和所需操作。`
}
