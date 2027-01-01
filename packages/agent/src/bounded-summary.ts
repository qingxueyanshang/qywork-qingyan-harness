import { estimateText, type TokenDensity } from '@qywork/ai/text'
import type { CompactionCut } from '@qywork/core'
import type { SinkPort } from './registry.ts'

/** 对已经完整生成的正文作展示裁剪，不再请求模型。返回 null 表示预算不足以容纳完整的回查地址。 */
export function fitSummaryDraft(
  draft: string,
  limit: number,
  density: TokenDensity,
  through: CompactionCut,
  sink?: Pick<SinkPort, 'land'>,
): string | null {
  const text = draft.trim()
  if (estimateText(text, density) <= limit) return text
  const source = `[message:${through.messageId}]`
  const ref = sink?.land({
    toolName: 'compaction',
    sourceType: 'summary',
    body: new TextEncoder().encode(draft),
    mimeType: 'text/plain; charset=utf-8',
  }).resourceId
  const note = ref ? `摘要节选；完整摘要：read_resource ${ref}` : `摘要节选；原记录：${source}`
  const pointer = estimateText(note, density) <= limit ? note : (ref ?? source)
  let room = limit - estimateText(pointer, density)
  if (room < 0) return null

  // 按完整条目选择，按原顺序显示；章节名随正文保留，避免把「未完成」的事项变成无上下文的结论。
  const entries: { index: number; title: string; body: string; rank: number }[] = []
  const seen = new Set<string>()
  let title = '',
    lines: string[] = [],
    fence = ''
  const flush = () => {
    const body = lines.join('\n').trim()
    lines = []
    if (!body || seen.has(`${title}\n${body}`)) return
    seen.add(`${title}\n${body}`)
    const rank = /用户要求|未完成|未解决|当前状态/.test(title)
      ? 0
      : /已完成|产出/.test(title)
        ? 1
        : 2
    entries.push({ index: entries.length, title, body, rank })
  }
  for (const line of text.split(/\r?\n/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      lines.push(line)
      if (mark?.startsWith(fence)) fence = ''
      continue
    }
    if (mark) {
      fence = mark
      lines.push(line)
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      flush()
      title = line.trim()
      continue
    }
    if (!line.trim()) {
      flush()
      continue
    }
    if (/^(?:[-*+]\s|\d+[.)、]\s*)/.test(line)) flush()
    lines.push(line)
  }
  flush()
  const selected: typeof entries = []
  for (const entry of entries.sort((a, b) => a.rank - b.rank || b.index - a.index)) {
    // 每个标题按每个条目计一次，分段计量向上取整，不会为它们少留空间。
    const cost = estimateText(`\n\n${entry.title ? `${entry.title}\n` : ''}${entry.body}`, density)
    if (cost > room) continue
    selected.push(entry)
    room -= cost
  }
  let lastTitle = ''
  const preview = selected
    .sort((a, b) => a.index - b.index)
    .map((e) => {
      const head = e.title && e.title !== lastTitle ? `${e.title}\n` : ''
      lastTitle = e.title
      return head + e.body
    })
  const result = [pointer, ...preview].join('\n\n')
  return estimateText(result, density) <= limit ? result : pointer
}
