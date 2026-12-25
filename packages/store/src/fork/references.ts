import type {
  CompactionCut,
  CompactionManifest,
  ConversationId,
  ResourceId,
  Step,
  StepPayload,
} from '@qywork/core'
import { isStoredToolImage } from '../tool-images.ts'

/** 只解析账本地址，不在用户原文、文件路径或工具正文中逐字替换 id。 */
export class SnapshotReferences {
  readonly ids = new Map<string, string>()

  require(id: string): string {
    const value = this.ids.get(id)
    if (value === undefined) throw new Error(`快照内缺少被引用的记录：${id}`)
    return value
  }

  address(value: string): string {
    return value.replace(/\b(?:cv|ms|rn|st|rs|gl)_\w+\b/g, (id) => this.ids.get(id) ?? id)
  }

  markers(text: string): string {
    // 摘要可能只容得下资源 id，或以 read_resource 命令指向完整摘要。
    if (this.ids.has(text) && text.startsWith('rs_')) return this.require(text)
    return text.replace(
      /\[(?:action|message):[\w:]+\]|\bread_resource\s+rs_\w+\b|\b(?:subagentId|workflowId|goal_id)[ =:]+`?(?:cv|st|gl)_\w+\b|\[workflow 回执\] st_\w+/g,
      (ref) => this.address(ref),
    )
  }

  cut(cut: CompactionCut): CompactionCut {
    return {
      messageId: this.require(cut.messageId) as typeof cut.messageId,
      ...(cut.step ? { step: this.address(cut.step) } : {}),
    }
  }

  manifest(copy: CompactionManifest): CompactionManifest {
    for (const block of copy.summaries) {
      block.text = this.markers(block.text)
      block.through = this.cut(block.through)
    }
    if (copy.condensedThrough) copy.condensedThrough = this.cut(copy.condensedThrough)
    if (copy.recentDialogueKeys)
      copy.recentDialogueKeys = copy.recentDialogueKeys.map((k) => this.address(k))
    for (const items of [copy.facts.userConstraints, copy.facts.openItems]) {
      for (const [i, value] of items.entries()) items[i] = this.markers(value)
    }
    if (copy.facts.resources)
      copy.facts.resources = copy.facts.resources.map((value) =>
        this.markers(value).replace(/rs_\w+$/, (id) => this.ids.get(id) ?? id),
      )
    delete copy.facts.activeTasks
    if (copy.contextAfter) copy.contextAfter.basedOnProviderRequestId = null
    return copy
  }
}

const REFERENCE_ARGS: Record<string, readonly string[]> = {
  read_history: ['message_id', 'step_id', 'subagent'],
  read_resource: ['resource_id'],
  workflow: ['workflowId'],
  subagent: ['subagent'],
  stop_subagent: ['subagent'],
  update_goal: ['goal_id'],
}

/** 传入从账本独立解码的 payload，只改写工具协议中的定位字段。 */
export function snapshotPayload(
  refs: SnapshotReferences,
  step: Step,
  mapPath: (path: string) => string,
): StepPayload | null {
  const copy = step.payload
  if (!copy) return null
  if (copy.kind === 'user') {
    for (const a of copy.attachments ?? []) a.path = mapPath(a.path)
  } else if (copy.kind === 'compaction') {
    if (copy.summaryCut) copy.summaryCut = refs.cut(copy.summaryCut)
    if (copy.condenseCut) copy.condenseCut = refs.cut(copy.condenseCut)
    if (copy.recentDialogueKeys)
      copy.recentDialogueKeys = copy.recentDialogueKeys.map((k) => refs.address(k))
  } else if (copy.kind === 'tool_call' || copy.kind === 'tool_result') {
    const keys: readonly string[] = REFERENCE_ARGS[step.toolName ?? ''] ?? []
    if (step.toolName === 'workflow' && Array.isArray(copy.args?.nodes)) {
      for (const node of copy.args.nodes)
        if (typeof node?.subagent === 'string')
          node.subagent = refs.ids.get(node.subagent) ?? node.subagent
    }
    for (const k of keys) {
      if (copy.args && typeof copy.args[k] === 'string') {
        const ref = copy.args[k]
        const mapped = refs.address(ref)
        copy.args[k] = mapped
        if (copy.action?.target === ref) copy.action.target = mapped
        if (copy.action?.object === ref) copy.action.object = mapped
      }
    }
    for (const node of Object.values(copy.nodes ?? {})) {
      if (node.subagentId) node.subagentId = refs.require(node.subagentId) as ConversationId
      delete node.usage
      if (node.output) node.output = refs.markers(node.output)
    }
    if (copy.kind === 'tool_result') {
      for (const part of copy.videoReplay?.media ?? []) {
        part.resourceId = refs.require(part.resourceId)
      }
      const { outcome } = copy
      const data = outcome.data
      const saved = new Map<string, string>()
      for (const resource of outcome.resources ?? []) {
        const original = resource.resourceId
        resource.resourceId = (refs.ids.get(original) ?? original) as ResourceId
        saved.set(original, resource.resourceId)
      }
      if (Array.isArray(data?.images))
        for (const image of data.images) {
          if (isStoredToolImage(image))
            image.resourceId = refs.ids.get(image.resourceId) ?? image.resourceId
        }
      if (saved.size) {
        const pointer = (text: string) =>
          text.replace(
            /(已保存[：为]\s*|完整(?:控件|选项|元素)表\s+)(rs_\w+)/g,
            (_, prefix: string, id: string) => prefix + (saved.get(id) ?? id),
          )
        outcome.message = pointer(outcome.message)
        for (const key of ['stdout', 'stderr', 'content']) {
          if (typeof data?.[key] === 'string') data[key] = pointer(data[key])
        }
        for (const record of [data, data?.observation]) {
          if (!record || typeof record !== 'object' || !('delivery' in record)) continue
          const delivery = record.delivery
          if (
            delivery &&
            typeof delivery === 'object' &&
            'resourceId' in delivery &&
            typeof delivery.resourceId === 'string'
          )
            delivery.resourceId = saved.get(delivery.resourceId) ?? delivery.resourceId
        }
      }
      if (step.toolName === 'read_history') {
        outcome.message = outcome.message.replace(/^读取(?:消息|执行记录) ([\w:]+)/, (ref) =>
          refs.address(ref),
        )
        if (Array.isArray(data?.hits))
          data.hits = data.hits.map((v) =>
            typeof v === 'string'
              ? v.replace(/^\[(?:message|action):[\w:]+\]/, (ref) => refs.address(ref))
              : v,
          )
      }
      if (step.toolName === 'workflow' && typeof data?.workflowId === 'string')
        data.workflowId = refs.address(data.workflowId)
      if (['subagent', 'stop_subagent', 'workflow'].includes(step.toolName ?? '')) {
        outcome.message = refs.markers(outcome.message)
        if (typeof data?.subagentId === 'string')
          data.subagentId = refs.ids.get(data.subagentId) ?? data.subagentId
      }
      if (step.toolName === 'read_goal' || step.toolName === 'update_goal') {
        outcome.message = outcome.message.replace(/^目标 gl_\w+/, (ref) => refs.address(ref))
        const goal = data?.goal
        if (goal && typeof goal === 'object') {
          if ('id' in goal && typeof goal.id === 'string')
            goal.id = refs.ids.get(goal.id) ?? goal.id
          if ('conversationId' in goal && typeof goal.conversationId === 'string')
            goal.conversationId = refs.ids.get(goal.conversationId) ?? goal.conversationId
        }
      }
    }
  }
  return copy
}
