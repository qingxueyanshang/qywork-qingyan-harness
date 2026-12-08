import type { WireMessage } from '@qywork/ai'

import { projectSearchContext, type VisibleSource as Source } from './visible-search.ts'

// 只索引本次请求中实际发送的行。前次已收起的正文或仅由引用构成的行不会成为引用来源。
function reuseLines(
  sources: Source[],
  record: string,
  original: string,
  envelope: Record<string, unknown>,
  result: Record<string, unknown>,
): string | null {
  const { startLine: start, endLine: end, content, ...meta } = result
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    typeof content !== 'string' ||
    end < start ||
    typeof result.totalLines !== 'number'
  )
    return null
  const rows = content.split('\n')
  if (rows.length !== end - start + 1 || rows.some((r, i) => !r.startsWith(`${start + i}\t`)))
    return null
  const previous = new Array<string | undefined>(rows.length)
  for (const src of sources) {
    const lo = Math.max(start, src.start),
      hi = Math.min(end, src.start + src.rows.length - 1)
    for (let n = lo; n <= hi; n++)
      if (src.rows[n - src.start] === rows[n - start]) previous[n - start] = src.record
  }
  if (previous.some(Boolean)) {
    const references: { startLine: number; endLine: number; step_id: string }[] = []
    const fresh: Source[] = []
    for (let i = 0; i < rows.length; ) {
      const from = i,
        id = previous[i++]
      while (i < rows.length && previous[i] === id) i++
      if (id) references.push({ startLine: start + from, endLine: start + i - 1, step_id: id })
      else fresh.push({ start: start + from, rows: rows.slice(from, i), record })
    }
    const projected = JSON.stringify({
      ...envelope,
      result: {
        ...meta,
        startLine: start,
        endLine: end,
        ...(fresh.length ? { content: fresh.flatMap((s) => s.rows).join('\n') } : {}),
        same_ranges: references,
        note: '相同行见所列记录，其余行保留原文。',
      },
    })
    if (projected.length < original.length) {
      sources.push(...fresh)
      return projected
    }
  }
  sources.push({ start, rows, record })
  return null
}

/** 只引用同一次请求内仍以原精度提供的读取结果；历史账本、编辑校验与显式取回原文均不受影响。 */
export function projectVisibleReads(
  messages: WireMessage[],
  acceptsImages: boolean,
): WireMessage[] {
  const calls = new Map<string, { key: string; path: string; offset: unknown }>()
  const sources = new Map<string, Source[]>()
  const searches = new Set<string>()
  const visible = new Map<string, { envelope: string; image: string | null; record: string }>()
  return messages.map((m) => {
    if (m.role !== 'tool') {
      calls.clear()
      searches.clear()
      for (const call of m.toolCalls ?? []) {
        if (call.name === 'grep') searches.add(call.id)
        const a = call.arguments
        if (call.name === 'read_file' && typeof a.path === 'string') {
          calls.set(call.id, {
            path: a.path,
            offset: a.offset,
            key: JSON.stringify([a.path, a.offset, a.limit, a.line, a.region, a.start, a.end]),
          })
        }
      }
      return m
    }
    if (m.toolCallId && searches.has(m.toolCallId)) return projectSearchContext(m, sources)
    const call = m.toolCallId && calls.get(m.toolCallId)
    if (!call || !m._record) return m
    const key = call.key
    let envelope: string
    let image: string | null = null
    if (typeof m.content === 'string') {
      envelope = m.content
    } else {
      const [text, block] = m.content
      if (
        !acceptsImages ||
        m.content.length !== 2 ||
        text?.type !== 'text' ||
        block?.type !== 'image' ||
        block.thumbnail ||
        block.source.kind !== 'resource' ||
        !block.source.contentHash
      )
        return m
      envelope = text.text
      image = block.source.contentHash
    }
    const previous = visible.get(key)
    const identical = previous?.envelope === envelope && previous.image === image
    let e: Record<string, unknown>
    try {
      e = JSON.parse(envelope)
    } catch {
      return m
    }
    if (
      !e ||
      e.tool !== 'read_file' ||
      e.status !== 'success' ||
      !e.executed ||
      e.result_omitted ||
      e.images_omitted ||
      e.images_reduced
    )
      return m
    const result = e.result as Record<string, unknown> | undefined
    if (!image && (typeof result?.content !== 'string' || result.preview)) return m
    if (!identical) {
      if (!image && result && (call.offset == null || call.offset === result.startLine)) {
        const spans = sources.get(call.path) ?? []
        sources.set(call.path, spans)
        const projected = reuseLines(spans, m._record, envelope, e, result)
        if (projected) return { ...m, content: projected }
      }
      visible.set(key, { envelope, image, record: m._record })
      return m
    }
    const { content: _content, ...range } = result ?? {}
    const content = JSON.stringify({
      ...e,
      result: { ...range, same_as: previous.record, note: '与本次上下文中该记录提供的内容相同。' },
    })
    return !image && content.length >= envelope.length ? m : { ...m, content }
  })
}
