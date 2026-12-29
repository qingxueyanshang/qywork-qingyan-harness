/** 会话列表请求期间收到的事件，按服务端快照序号合并；不保留已结束请求的记录。 */
import type { AgentEvent, ConversationSummary } from '@qywork/core'

type ListEvent = Extract<
  AgentEvent,
  {
    type:
      | 'conversation.created'
      | 'conversation.updated'
      | 'conversation.archived'
      | 'conversation.deleted'
  }
>
type Change = { seq: number; event: ListEvent }
const pending = new Set<Change[]>()

export function noteListChange(seq: number, event: ListEvent): void {
  for (const changes of pending) changes.push({ seq, event })
}

export function applyListChange(
  list: ConversationSummary[],
  ws: string | undefined,
  ev: ListEvent,
): void {
  if (ev.type === 'conversation.created') {
    const c = ev.conversation
    if (c.workspaceId === ws && !list.some((v) => v.id === c.id)) list.unshift(c)
    return
  }
  if (ev.type === 'conversation.archived' || ev.type === 'conversation.deleted') {
    if (ws !== ev.workspaceId) return
    const removed = new Set(ev.conversationIds)
    for (let i = list.length - 1; i >= 0; i--) if (removed.has(list[i]!.id)) list.splice(i, 1)
    return
  }
  const c = list.find((v) => v.id === ev.conversationId)
  if (!c || c.updatedAt > ev.updatedAt) return
  Object.assign(c, {
    provider: ev.provider,
    model: ev.model,
    title: ev.title,
    mode: ev.mode,
    updatedAt: ev.updatedAt,
  })
}

export async function readListSnapshot<
  T extends { conversations: ConversationSummary[]; seq: number } | null,
>(
  read: () => Promise<T>,
  workspaceId: (snapshot: NonNullable<T>) => string | undefined,
): Promise<T> {
  const changes: Change[] = []
  pending.add(changes)
  try {
    const snapshot = await read()
    if (!snapshot) return snapshot
    const ws = workspaceId(snapshot)
    for (const { seq, event } of changes) {
      if (seq > snapshot.seq) applyListChange(snapshot.conversations, ws, event)
    }
    return snapshot
  } finally {
    pending.delete(changes)
  }
}
