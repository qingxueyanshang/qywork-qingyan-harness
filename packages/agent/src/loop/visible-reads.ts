import type { WireMessage } from '@qywork/ai'

/** 只引用同一次请求内仍以原精度提供的读取结果；历史账本、编辑校验与显式取回原文均不受影响。 */
export function projectVisibleReads(
  messages: WireMessage[],
  acceptsImages: boolean,
): WireMessage[] {
  const calls = new Map<string, string>()
  const visible = new Map<string, { envelope: string; image: string | null; record: string }>()
  return messages.map((m) => {
    if (m.role !== 'tool') {
      calls.clear()
      for (const call of m.toolCalls ?? []) {
        const a = call.arguments
        if (call.name === 'read_file' && typeof a.path === 'string') {
          calls.set(call.id, JSON.stringify([a.path, a.offset, a.limit, a.region, a.start, a.end]))
        }
      }
      return m
    }
    const key = m.toolCallId && calls.get(m.toolCallId)
    if (!key || !m._record) return m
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
    if (!previous || previous.envelope !== envelope || previous.image !== image) {
      visible.set(key, { envelope, image, record: m._record })
      return m
    }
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
    const { content: _content, ...range } = result ?? {}
    const content = JSON.stringify({
      ...e,
      result: { ...range, same_as: previous.record, note: '与本次上下文中该记录提供的内容相同。' },
    })
    return !image && content.length >= envelope.length ? m : { ...m, content }
  })
}
