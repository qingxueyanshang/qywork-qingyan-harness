import type { ConversationUsageResponse, RunUsage } from '@qywork/core'
import { type Accessor, createContext, onCleanup, useContext } from 'solid-js'
import { client, state, viewOf } from './store/index.ts'

/** 会话流与运行面板同时刷新时共用在途查询，不缓存已经结束的请求。 */
const pending = new Map<string, Promise<ConversationUsageResponse>>()
const readers = new Set<(id: string, data: ConversationUsageResponse) => void>()

/** 两个区域独立挂载，后打开的区域取得迟报结算时，同步已经显示的读数。 */
export function onConversationUsage(
  scope: Accessor<string | null>,
  apply: (data: ConversationUsageResponse) => void,
) {
  const receive = (id: string, data: ConversationUsageResponse) => {
    if (scope() === id) apply(data)
  }
  readers.add(receive)
  onCleanup(() => readers.delete(receive))
}

function usageKey(id: string) {
  const view = viewOf(id)
  return `${id}:${view.runId ?? ''}:${view.transcript.length}:${view.usage?.turns.length ?? 0}:${state.canvasUsageVersion}`
}

export function readConversationUsage(id: string): Promise<ConversationUsageResponse> {
  // 一轮结束时，尚未返回的运行中快照不包含该轮的结算，不能由收尾读数复用。
  const key = usageKey(id)
  const active = pending.get(key)
  if (active) return active
  const read = client
    .api<ConversationUsageResponse>(`/api/conversations/${id}/usage`)
    .then((data) => {
      if (data.cloud && key === usageKey(id)) {
        for (const receive of readers) receive(id, data)
      }
      return data
    })
    .finally(() => pending.delete(key))
  pending.set(key, read)
  return read
}

export const SettledRuns = createContext<Accessor<Record<string, number> | undefined>>()

export function settledUsage(
  id: string | null,
  usage: RunUsage | null,
  amounts: Record<string, number> | undefined,
) {
  const cost = id ? amounts?.[id] : undefined
  return cost === undefined || !usage ? usage : { ...usage, cost, currency: 'CREDIT' as const }
}

export function useSettledUsage(id: Accessor<string | null>, usage: Accessor<RunUsage | null>) {
  const amounts = useContext(SettledRuns)
  return () => settledUsage(id(), usage(), amounts?.())
}
