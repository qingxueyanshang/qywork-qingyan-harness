/** 从历史页的完整响应恢复展示区间。按原请求识别协议，不使用会话当前设置。 */
import { anthropicProgress, stepProgress, thinkingSource } from '@qywork/ai'
import type { ProviderKind, Step, StepId, ThinkingProgress } from '@qywork/core'
import type { Store } from '@qywork/store'

export function historyThinkingProgress(store: Store, steps: Step[]): ThinkingProgress[] {
  const batches = new Map<string, Step[]>()
  for (const step of steps) {
    if (step.kind !== 'thinking' || !step.providerBatchId) continue
    const batch = batches.get(step.providerBatchId) ?? []
    batch.push(step)
    batches.set(step.providerBatchId, batch)
  }
  const ids = [...batches]
    .filter(([, batch]) => {
      const payload = batch.at(-1)?.payload
      return payload?.kind === 'response_reasoning' && payload.reasoning?.items?.length >= 2
    })
    .map(([id]) => id)
  if (!ids.length) return []
  const requests = store.db
    .query<{ id: string; run_id: string; provider_kind: ProviderKind | null }, [string]>(
      `SELECT id, run_id, provider_kind FROM provider_requests
       WHERE id IN (SELECT value FROM json_each(?)) AND purpose = 'turn'
         AND status = 'received' AND finish_reason = 'tool_use'`,
    )
    .all(JSON.stringify(ids))
  const result: ThinkingProgress[] = []
  for (const request of requests) {
    const batch = batches.get(request.id)!
    const snapshot = batch.at(-1)!
    if (
      snapshot.payload?.kind !== 'response_reasoning' ||
      snapshot.content ||
      batch.some((s) => s.runId !== request.run_id || s.status !== 'done')
    )
      continue
    const items = snapshot.payload.reasoning.items
    const ranges = anthropicProgress(request.provider_kind, items)
    if (!ranges.length) continue
    const visible = batch.slice(0, -1)
    if (visible.some((s) => s.payload || !s.content)) continue
    const starts: { stepId: StepId; start: number }[] = []
    let text = ''
    for (const s of visible) {
      starts.push({ stepId: s.id, start: text.length })
      text += s.content
    }
    result.push(...stepProgress(thinkingSource(items), ranges, text, starts))
  }
  return result
}
