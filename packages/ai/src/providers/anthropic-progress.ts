/** 原生思考的只读展示投影。签名、锚点和条目顺序均参与模型回放，不在条目上标注。 */
import type { ProviderKind, ResponseReasoning, StepId, ThinkingProgress } from '@qywork/core'

type Ranges = ThinkingProgress['ranges']

/** 摘要模式没有单独的进度标记。只推断同一工具前连续完整的普通思考中的末块。 */
export function anthropicProgress(
  provider: ProviderKind | null,
  items: ResponseReasoning['items'],
): Ranges {
  if (provider !== 'anthropic_messages' || !Array.isArray(items)) return []
  const ranges: Ranges = []
  const seen = new Set<string>()
  let offset = 0
  for (let i = 0; i < items.length; ) {
    const anchor = items[i]?.beforeToolUse
    const first = i
    let valid = typeof anchor === 'string' && anchor.trim() !== ''
    if (typeof anchor === 'string') {
      if (seen.has(anchor)) return []
      seen.add(anchor)
    }
    let start = offset
    do {
      const item = items[i++]
      start = offset
      if (item?.type === 'redacted_thinking') {
        valid = false
        continue
      }
      if (item?.type !== 'thinking' || typeof item.thinking !== 'string') return []
      offset += item.thinking.length
      if (
        item.beforeText !== undefined ||
        !item.thinking.trim() ||
        typeof item.signature !== 'string' ||
        !item.signature.trim()
      )
        valid = false
    } while (i < items.length && items[i]?.beforeToolUse === anchor)
    if (valid && i - first >= 2) ranges.push([start, offset])
  }
  return ranges
}

export function thinkingSource(items: ResponseReasoning['items']): string {
  return items.map((b) => b.thinking ?? '').join('')
}

/** 正文通道切换会新开思考步骤。缺签名的块未进入原生条目，须按完整原文核对偏移。 */
export function stepProgress(
  source: string,
  ranges: Ranges,
  text: string,
  steps: { stepId: StepId; start: number }[],
): ThinkingProgress[] {
  if (!ranges.length || source !== text) return []
  const result: ThinkingProgress[] = []
  let i = 0
  for (const [index, { stepId, start }] of steps.entries()) {
    const end = steps[index + 1]?.start ?? text.length
    const local: Ranges = []
    while (i < ranges.length && ranges[i]![0] < end) {
      const [from, to] = ranges[i++]!
      if (from <= start || to > end) return []
      local.push([from - start, to - start])
    }
    if (local.length) result.push({ stepId, length: end - start, ranges: local })
  }
  return result
}
