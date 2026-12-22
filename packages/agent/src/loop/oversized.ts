/** 超限时只替换尚未送达的纯文本读取结果，不改写附件、媒体块或工具执行记录。 */
import type { MediaSource, WireMessage } from '@qywork/ai'

const READ_TOOLS = new Set([
  'read_file',
  'read_office',
  'view_office',
  'read_resource',
  'read_history',
])

function readNotice(m: WireMessage): string | null {
  if (m.role !== 'tool' || !m._record || typeof m.content !== 'string') return null
  try {
    const env = JSON.parse(m.content)
    if (env?.status !== 'success' || !READ_TOOLS.has(env.tool) || !env.result) return null
    const notice = JSON.stringify({
      step_id: m._record,
      tool: env.tool,
      executed: env.executed,
      status: 'failure',
      summary: '请求体过大，读取结果未送达。请缩小读取范围或在本地处理。',
      resources: env.resources,
    })
    // 只计读取正文，不将调用元数据和摘要的长度作为替换短结果的依据。
    const body =
      typeof env.result.content === 'string' ? env.result.content : JSON.stringify(env.result)
    return Buffer.byteLength(body) > Buffer.byteLength(notice) ? notice : null
  } catch {
    return null
  }
}

/** 有定位时只处理该记录；无定位的纯文本请求每次只处理最大的未送达读取结果。 */
export function deferRead(
  messages: WireMessage[],
  deferred: Set<MediaSource | string>,
  record?: string,
): boolean {
  if (
    !record &&
    messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type !== 'text'))
  )
    return false
  const answered = messages.findLastIndex((m) => m.role === 'assistant')
  const calls = messages[answered]?.toolCalls
  if (!calls) return false
  let selected: string | undefined
  let saved = 0
  for (const m of messages.slice(answered + 1)) {
    if (!m._record || deferred.has(m._record) || (record && m._record !== record)) continue
    if (typeof m.content !== 'string' || !calls.some((c) => c.id === m.toolCallId)) continue
    const notice = readNotice(m)
    if (!notice) continue
    const reduction = Buffer.byteLength(m.content) - Buffer.byteLength(notice)
    if (reduction > saved) {
      saved = reduction
      selected = m._record
    }
  }
  if (!selected) return false
  deferred.add(selected)
  return true
}

export function projectDeferred(
  m: WireMessage,
  deferred: ReadonlySet<MediaSource | string>,
): WireMessage {
  if (!m._record || !deferred.has(m._record)) return m
  const content = readNotice(m)
  return content ? { ...m, content } : m
}
