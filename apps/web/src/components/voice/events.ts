import type { EventEnvelope } from '@qywork/core'

/** 只关联本机活动通话的最近一句。新的发言、插话、切换或结束均撤销旧播报。 */
interface VoiceReply {
  conversation: string
  requestId: string
  speak: (text: string) => void
  rejected: () => void
}

let pending:
  | (VoiceReply & { run: string | null; step: string | null; text: string; seq: number })
  | null = null

export function waitForVoiceReply(reply: VoiceReply): () => void {
  const entry = { ...reply, run: null, step: null, text: '', seq: -1 }
  pending = entry
  return () => {
    if (pending === entry) pending = null
  }
}

export function voiceRejected(requestId?: string): void {
  const entry = pending
  if (!entry || requestId !== entry.requestId) return
  pending = null
  entry.rejected()
}

/** 运行中追加的发言只关联其后的公开正文。后续人工输入改变归属时不再自动播报。 */
export function voiceEvent(frame: EventEnvelope): void {
  const entry = pending
  if (!entry || frame.conversationId !== entry.conversation || frame.seq <= entry.seq) return
  entry.seq = frame.seq
  const event = frame.event
  if (event.type === 'run.started' || event.type === 'message.injected') {
    const matches =
      event.type === 'run.started'
        ? event.clientRequestId === entry.requestId &&
          event.conversationId === entry.conversation &&
          !event.userMessage?.origin
        : event.followUpId === entry.requestId && !event.origin
    if (matches && !entry.run) entry.run = event.runId
    else if (entry.run && !matches && !(event.type === 'message.injected' && event.origin))
      pending = null
    return
  }
  if (!entry.run || !('runId' in event) || event.runId !== entry.run) return
  if (event.type === 'text.delta') {
    if (entry.step !== event.stepId) {
      entry.step = event.stepId
      entry.text = ''
    }
    entry.text += event.delta
  } else if (event.type === 'tool.started' || event.type === 'run.retrying') {
    entry.text = ''
  } else if (event.type === 'run.error') {
    pending = null
  } else if (event.type === 'run.finished') {
    pending = null
    if (event.status === 'done' && entry.text.trim()) entry.speak(entry.text.trim())
  }
}
