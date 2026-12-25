import type { ConversationId, RunId, TransferReading, TunnelControl } from '@qywork/core'
import type { EventBus } from '../bus.ts'

interface Pending {
  conversationId: ConversationId
  runId: RunId
  requestId: string
  transfer: TransferReading | null
}

/** 每轮只保留当前请求。重试与工具续接更换请求号，旧连接上迟到的推送不能更新新请求。 */
export function watchRequestProgress(bus: EventBus, onWaiting: (id: string, at: number) => void) {
  const pending = new Map<RunId, Pending>()
  const off = bus.subscribe({
    id: `request-progress-${crypto.randomUUID()}`,
    origin: 'cli',
    conversations: null,
    send({ event, conversationId }) {
      if (!conversationId) return
      switch (event.type) {
        case 'run.request':
          if (event.phase === 'sent') {
            pending.set(event.runId, {
              conversationId,
              runId: event.runId,
              requestId: event.requestId,
              transfer: null,
            })
          }
          break
        case 'text.delta':
        case 'thinking.delta':
        case 'tool.generating':
        case 'tool.started':
        case 'run.retrying':
        case 'run.error':
        case 'run.finished':
          if (event.runId) pending.delete(event.runId)
          break
      }
    },
  })
  const find = (id: string) => {
    for (const item of pending.values()) if (item.requestId === id) return item
  }
  const publish = (item: Pending, transfer: TransferReading | null) => {
    item.transfer = transfer
    const { conversationId, runId, requestId } = item
    bus.publish({ type: 'run.transfer', runId, requestId, transfer }, conversationId)
  }
  return {
    read: (id: string) => find(id)?.transfer ?? undefined,
    update(frame: Extract<TunnelControl, { type: 'request.progress' }>) {
      const item = find(frame.requestId)
      const { stage } = frame
      if (!item || item.transfer?.stage === stage) return
      // 收齐请求还要校验、预扣。发起上游请求后才开始等待，响应头、切换线路与回传不重新计时。
      let waitingSince = item.transfer?.waitingSince ?? null
      if (
        waitingSince === null &&
        stage !== 'queued' &&
        stage !== 'upload' &&
        stage !== 'received'
      ) {
        waitingSince = Date.now()
        onWaiting(item.requestId, waitingSince)
      }
      publish(item, { stage, waitingSince })
    },
    disconnected() {
      // 推送断开时不再描述上游的实时进度，已开始的等待仍沿用原时刻。
      for (const item of pending.values()) {
        const waitingSince = item.transfer?.waitingSince
        if (waitingSince !== undefined)
          publish(item, waitingSince === null ? null : { stage: 'received', waitingSince })
      }
    },
    stop() {
      off()
      pending.clear()
    },
  }
}
