import type { ConversationView, RequestProjection, TranscriptItem } from './store/state.ts'

/** 进度通知比保活响应头更准确。推送中断后，已确认的等待起点仍然有效。 */
export function waitingStart(
  r: Pick<RequestProjection, 'transfer' | 'waitingSince' | 'headersAt'>,
): number | null {
  return r.transfer?.waitingSince ?? r.waitingSince ?? (r.transfer ? null : r.headersAt)
}

/** 同一响应的并行工具可以按任意顺序结束。新请求开始后不再读取旧批次。 */
export function currentTools(v: ConversationView): TranscriptItem[] {
  if (v.request || v.error) return []
  const items = v.transcript
  const last = items.at(-1)
  if (last?.kind !== 'tool' || (v.runId && last.toolRunId !== v.runId)) return []
  let start = items.length - 1
  while (start > 0 && last.batchId && items[start - 1]?.batchId === last.batchId) start--
  return items.slice(start)
}
