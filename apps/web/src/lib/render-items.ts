/**
 * 渲染投影：把线性的 transcript 归并为可读的分组。
 *
 * - 本轮进行中，最后一条用户消息、回复正文或轮次结算之后的记录逐条显示。
 * - 独立卡片分隔已结束的记录，但不触发执行期间的提前归组。
 * - 段首思考和含进度说明的思考独立成条，其余思考随工具收起。单个工具沿用自身的折叠行。
 * - 派发图独立显示，不含节点图的审查操作按普通工具归组。
 */

import { foldWorkflow, type NodeState, workflowGroupId, workflowTransitionOf } from '@qywork/core'
import { resultImages } from './step-view.ts'
import type { TranscriptItem } from './store/index.ts'

export type RenderItem =
  | { kind: 'user'; id: string; item: TranscriptItem }
  | { kind: 'text'; id: string; item: TranscriptItem }
  | { kind: 'thinking'; id: string; item: TranscriptItem }
  | { kind: 'tool'; id: string; item: TranscriptItem }
  | { kind: 'compaction'; id: string; item: TranscriptItem }
  | { kind: 'imageWarning'; id: string; item: TranscriptItem }
  | { kind: 'run'; id: string; item: TranscriptItem }
  | { kind: 'group'; id: string; members: TranscriptItem[] }

/**
 * 是否渲染为派发任务图卡片并独立成条。
 *
 * 工作流与子任务的派发图是子会话入口，审查操作只显示操作行；
 * `subagent` 携带 `command` 时是对已有子会话的控制操作（如上下文压缩），不启动新派发，按普通工具行归组。
 */
export function isDelegateCardItem(item: Pick<TranscriptItem, 'toolName' | 'args'>): boolean {
  if (item.toolName === 'workflow') return !isWorkflowReviewCall(item)
  if (item.toolName === 'subagent') return item.args?.command == null
  return false
}

/** 对已有工作流的审查调用：参数带 workflowId、不含节点图。 */
export function isWorkflowReviewCall(item: Pick<TranscriptItem, 'toolName' | 'args'>): boolean {
  return item.toolName === 'workflow' && typeof item.args?.workflowId === 'string'
}

/** 只有生产者明确要求内联展示、且结果中确有合法图片时，图片工具才独立成条。 */
function carriesPresentedImages(item: TranscriptItem): boolean {
  return (
    item.outcome?.presentation?.images === 'inline' && resultImages(item.outcome.data).length > 0
  )
}

export function buildRenderItems(transcript: TranscriptItem[], live = false): RenderItem[] {
  transcript = collapseWorkflowItems(transcript)
  const out: RenderItem[] = []
  let segment: TranscriptItem[] = []

  const lastBoundary = live
    ? transcript.findLastIndex((m) => m.kind === 'user' || m.kind === 'text' || m.kind === 'run')
    : transcript.length

  const flush = () => {
    if (segment.length === 0) return

    const first = segment[0]!
    if (first.kind === 'thinking') {
      out.push({ kind: 'thinking', id: first.id, item: first })
      segment.shift()
    }
    const head = segment[0]
    if (head?.kind === 'tool' && segment.length === 1) {
      out.push({ kind: 'tool', id: head.id, item: head })
    } else if (head) {
      out.push({ kind: 'group', id: head.id, members: segment })
    }
    segment = []
  }

  for (const [index, item] of transcript.entries()) {
    // 回执只供模型使用，不打断相邻记录的分组。
    if (item.kind === 'receipt') continue
    if (
      index <= lastBoundary &&
      ((item.kind === 'thinking' && (item.interrupted || !item.progressRanges?.length)) ||
        (item.kind === 'tool' &&
          item.outcome?.errorKind !== 'invalid_image' &&
          !isDelegateCardItem(item) &&
          !carriesPresentedImages(item)))
    ) {
      segment.push(item)
      continue
    }
    flush()
    out.push({ kind: item.kind, id: item.id, item })
  }
  flush()
  return out
}

/**
 * 一个 workflow 在 transcript 中可以有多次工具调用，但在界面上始终是一张卡片。
 * 此处只归并已写入现有 tool step 的事实，不保存界面专用状态。
 */
export function collapseWorkflowItems(transcript: TranscriptItem[]): TranscriptItem[] {
  const groups = new Map<string, Array<{ item: TranscriptItem; index: number }>>()
  transcript.forEach((item, index) => {
    if (item.kind !== 'tool' || item.toolName !== 'workflow') return
    const id = workflowGroupId({
      stepId: item.id,
      ...(item.args ? { args: item.args } : {}),
      ...(item.outcome ? { outcome: item.outcome } : {}),
    })
    const rows = groups.get(id)
    if (rows) rows.push({ item, index })
    else groups.set(id, [{ item, index }])
  })

  const hidden = new Set<number>()
  const replacements = new Map<number, TranscriptItem>()
  for (const [workflowId, rows] of groups) {
    const records = rows.map(({ item }) => ({
      stepId: item.id,
      ...(item.args ? { args: item.args } : {}),
      ...(item.outcome ? { outcome: item.outcome } : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(item.nodes ? { nodes: item.nodes } : {}),
    }))
    const folded = foldWorkflow(records, workflowId)
    if (!folded.ok) continue
    const first = rows[0]!.item
    let anchor = rows[0]!
    const cliOutput: Record<string, string> = {}
    let hasCliOutput = false
    for (const row of rows) {
      if (dispatchesWorkflowNodes(row.item)) anchor = row
      if (row.item.cliOutput) {
        Object.assign(cliOutput, row.item.cliOutput)
        hasCliOutput = true
      }
    }
    for (const row of rows) {
      if (row === anchor) continue
      // 审查调用保留在发生的位置：否则审批前后的两条思考在界面上相邻，审批步骤不显示。
      if (!row.item.workflowContext && isWorkflowReviewCall(row.item)) continue
      hidden.add(row.index)
    }
    replacements.set(anchor.index, {
      ...anchor.item,
      id: workflowId,
      ...(first.args ? { args: first.args } : {}),
      ...(hasCliOutput ? { cliOutput } : {}),
      workflow: folded.projection,
    })
  }

  return transcript.flatMap((item, index) => {
    if (hidden.has(index)) return []
    return [replacements.get(index) ?? item]
  })
}

/** 该次 workflow 调用是否实际派发了节点：未派发节点的收尾批准只原地更新卡片状态，不搬移卡片位置。 */
function dispatchesWorkflowNodes(item: TranscriptItem): boolean {
  if (!item.args?.workflowId) return true
  if (item.args.decision === 'revise') return true
  const transition = workflowTransitionOf(item.outcome)
  if (transition) return transition.dispatched.length > 0
  return Object.keys(item.nodes ?? {}).length > 0
}

/** 会话流末尾的后台任务摘要与派发任务卡片共用节点状态；再次派发时只取每个子会话的最新状态。 */
export function delegationStatus(transcript: TranscriptItem[]): string | null {
  const states = new Map<string, NodeState>()
  const reviews: string[] = []
  for (const item of collapseWorkflowItems(transcript)) {
    if (item.kind !== 'tool' || !isDelegateCardItem(item)) continue
    for (const [id, state] of Object.entries(item.workflow?.states ?? item.nodes ?? {})) {
      states.set(state.subagentId ?? `${item.id}:${id}`, state)
    }
    const workflow = item.workflow
    const checkpoint = workflow?.nodes.find((node) => node.id === workflow.checkpointId)
    if (checkpoint?.kind === 'checkpoint') reviews.push(checkpoint.label)
  }
  const active = [...states.values()].filter((state) => state.phase === 'working')
  if (active.length) return `等待子任务返回：${active.map((state) => state.label).join('、')}`
  const queued = [...states.values()].filter((state) => state.phase === 'queued')
  if (queued.length) return `子任务排队中：${queued.map((state) => state.label).join('、')}`
  return reviews.length ? `等待主会话审查：${reviews.join('、')}` : null
}

/**
 * 分组标题：按开头首次出现的顺序，每个开头写「开头 N 次」，以逗号连接。
 * 分组标题组件只追加失败总数。执行结果与增删行数只在展开后的调用行显示。
 *
 * 运行中同样显示摘要。不要添加「只要有一个工具在运行，整组标题就改为『正在…』」这类前置分支：
 * 一个工具组通常包含多类动作，以其中一项作为整组标题无法描述整组；本轮当前所处的阶段已由读数条显示。
 * 计数随工具陆续启动而增长。
 */
export function groupTitle(members: TranscriptItem[]): string {
  const counts = new Map<string, number>()
  for (const m of members) {
    const label = m.kind === 'thinking' ? '思考' : m.kind === 'tool' ? m.action?.head : undefined
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([head, n]) => `${head} ${n} 次`).join('，')
}

/**
 * 单行工具的第二段：动词加对象。对象取执行后确定的名称（`outcome.subject`），没有时取调用时记录的对象；
 * 两者都没有时只显示动词。
 *
 * `action` 随每个 step 写入数据库：未注册的调用不会成为 step（`agent/loop/tool-wave.ts` 在编排批次之前拦截），
 * 历史记录的开头、动词与对象由迁移 81 写入。缺少 `action` 时返回空字符串，使缺陷在界面上可见。
 */
export function actionDetail(item: TranscriptItem): string {
  const a = item.action
  if (!a) return ''
  const object = item.outcome?.subject ?? a.object
  return object ? `${a.verb} ${object}` : a.verb
}

/**
 * 判定两个包装对象是否指向同一份内容：id 与 kind 相同，且底层仍指向同一条 transcript 条目
 * （工具组卡片则要求成员相同且顺序相同）。
 *
 * `<For>` 按引用配对，而 `buildRenderItems` 每轮都产出全新的包装对象。行的 DOM 不能
 * 直接绑定到包装对象：包装对象一旦替换，整行即销毁重建，而 `<details>` 的展开状态是
 * 存储在节点上的原生状态，节点销毁后状态随之丢失。因此 `TranscriptRows` 为每个 id
 * 提供一个固定的外壳，外壳中的信号依据本判据决定是否更新；store 的条目是代理对象，
 * 原地修改字段时引用不变，行内文本由细粒度响应自行更新，无需替换包装对象。
 */
export function sameRenderItem(a: RenderItem, b: RenderItem): boolean {
  if (a.id !== b.id || a.kind !== b.kind) return false
  if (a.kind === 'group' && b.kind === 'group') {
    return a.members.length === b.members.length && a.members.every((m, i) => m === b.members[i])
  }
  if (a.kind === 'group' || b.kind === 'group') return false
  return a.item === b.item
}
