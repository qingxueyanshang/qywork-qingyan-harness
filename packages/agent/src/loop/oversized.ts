/** 超限后仅替换本次无法投递的内容，不改写附件或工具执行记录。 */
import type { ContentBlock, MediaSource, WireMessage } from '@qywork/ai'

const READ_TOOLS = new Set([
  'read_file',
  'read_office',
  'view_office',
  'read_resource',
  'read_history',
])

function readResult(m: WireMessage): Record<string, unknown> | null {
  if (m.role !== 'tool' || !m._record || typeof m.content !== 'string') return null
  try {
    const env = JSON.parse(m.content)
    return env?.status === 'success' && READ_TOOLS.has(env.tool) && env.result ? env : null
  } catch {
    return null
  }
}

/** 区分同一文件的多次读取。媒体按原始引用匹配，纯文本只处理尚未送达的读取结果。 */
export function deferInputs(messages: WireMessage[], deferred: Set<MediaSource | string>): boolean {
  const before = deferred.size
  const answered = messages.findLastIndex((m) => m.role === 'assistant')
  for (const [i, m] of messages.entries()) {
    if ((m.role !== 'tool' && m.role !== 'user') || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b.type === 'text') continue
      deferred.add(b.source)
      if (i > answered && m._record) deferred.add(m._record)
    }
  }
  if (deferred.size > before) return true
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'assistant') break
    if (m._record && readResult(m)) deferred.add(m._record)
  }
  return deferred.size > before
}

/** 只替换最后一条 assistant 消息之后尚未被接受的输入：其中的媒体与读取类工具结果。 */
export function deferLatestInputs(
  messages: WireMessage[],
  deferred: Set<MediaSource | string>,
): boolean {
  const before = deferred.size
  const answered = messages.findLastIndex((m) => m.role === 'assistant')
  for (let i = answered + 1; i < messages.length; i++) {
    const m = messages[i]!
    if ((m.role !== 'tool' && m.role !== 'user') || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b.type === 'text') continue
      deferred.add(b.source)
      if (m._record) deferred.add(m._record)
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'assistant') break
    if (m._record && readResult(m)) deferred.add(m._record)
  }
  return deferred.size > before
}

function mediaNote(b: Exclude<ContentBlock, { type: 'text' }>): string {
  const type = b.type === 'image' ? '图片' : b.type === 'audio' ? '音频' : '视频'
  const path = b.source.kind === 'path' ? ` ${b.source.path}` : ''
  const bytes = b.type === 'image' ? b.attachmentBytes : b.meta?.bytes
  return `${type}${path}${bytes === undefined ? '' : `（${bytes} 字节）`}`
}

const REASON = '请求体过大，本次未发送以下内容。请按任务需要分批读取或在本地处理。'

export function projectDeferred(
  m: WireMessage,
  deferred: ReadonlySet<MediaSource | string>,
): WireMessage {
  if (m._record && deferred.has(m._record)) {
    const env = readResult(m)
    if (env)
      return {
        ...m,
        content: JSON.stringify({
          step_id: m._record,
          tool: env.tool,
          executed: env.executed,
          status: 'failure',
          summary: '请求体过大，读取结果未送达。请缩小读取范围或在本地处理。',
          resources: env.resources,
        }),
      }
  }
  if (!Array.isArray(m.content)) return m
  const omitted: string[] = []
  const content = m.content.filter((b) => {
    if (b.type === 'text' || !deferred.has(b.source)) return true
    omitted.push(mediaNote(b))
    return false
  })
  if (!omitted.length) return m
  const note = `${REASON}${omitted.join('、')}`
  const first = content[0]
  if (m.role === 'tool' && first?.type === 'text') {
    // 保留非读取类工具的执行状态，避免模型重复执行有副作用的操作。
    const env = JSON.parse(first.text)
    if (m._record && deferred.has(m._record) && READ_TOOLS.has(env.tool)) env.status = 'failure'
    content[0] = {
      type: 'text',
      text: JSON.stringify({ ...env, step_id: m._record, delivery_error: note }),
    }
  } else {
    content.unshift({ type: 'text', text: note })
  }
  return { ...m, content }
}
