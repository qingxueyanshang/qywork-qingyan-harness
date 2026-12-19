/**
 * 运行面板的请求序列：本会话全部主请求、各自的明细、压缩记录、工具调用计数与压缩耗时。
 *
 * 切换会话时整段读取；同一会话内账本前进时只读取新增部分（`after`），并替换本地序列中该请求之后的部分。
 * `after` 取最后一条已结束的请求，不取最后一条：进行中的请求在结束时会改写状态与用量，必须重新读取。
 */

import type {
  ConversationId,
  ConversationRequestDetailsResponse,
  ConversationRequestsResponse,
  MonitorCompaction,
  MonitorRequest,
  MonitorRequestDetail,
  ProviderRequestId,
  ProviderRequestStatus,
  ToolCallTotal,
} from '@qywork/core'
import { ApiError } from '../../lib/client.ts'

export interface RequestSeries {
  conversationId: ConversationId
  /** 按创建顺序排列。 */
  requests: MonitorRequest[]
  details: ReadonlyMap<ProviderRequestId, MonitorRequestDetail>
  compactions: MonitorCompaction[]
  tools: ToolCallTotal[]
  compactionMs: number
}

type Api = <T>(path: string) => Promise<T>

/** 请求状态已结束时，待回报的用量仍须刷新。 */
const FINAL: ReadonlySet<ProviderRequestStatus> = new Set(['received', 'uncertain', 'rejected'])

/** 增量读取的起点：第一条未结束的请求之前的那一条。全部未结束或没有请求时为 null，即整段读取。 */
export function settledTail(requests: readonly MonitorRequest[]): MonitorRequest | null {
  const open = requests.findIndex((r) => r.usagePending || !FINAL.has(r.status))
  return (open === -1 ? requests.at(-1) : requests[open - 1]) ?? null
}

/**
 * 读取一次序列。`prev` 属于同一会话时增量读取并与之合并，否则整段读取。
 *
 * 服务端以 422 拒绝 `after`（该请求已不在本会话中，例如回退删除了其后的轮次）时整段读取：
 * 本地序列已与账本不一致，只能整体替换。
 */
export async function readSeries(
  api: Api,
  conversationId: ConversationId,
  prev: RequestSeries | null,
): Promise<RequestSeries> {
  // 回复先结束，随后的工具才陆续完成。保留最后一条成功请求在刷新范围内，避免遗漏工具耗时。
  const settled = prev?.conversationId === conversationId ? settledTail(prev.requests) : null
  const tail =
    settled?.status === 'received' && prev?.requests.at(-1) === settled
      ? (prev.requests.at(-2) ?? null)
      : settled
  if (!prev || !tail) return fetchSeries(api, conversationId, null, null)
  try {
    return await fetchSeries(api, conversationId, tail, prev)
  } catch (err) {
    if (err instanceof ApiError && err.status === 422) {
      return fetchSeries(api, conversationId, null, null)
    }
    throw err
  }
}

async function fetchSeries(
  api: Api,
  conversationId: ConversationId,
  tail: MonitorRequest | null,
  prev: RequestSeries | null,
): Promise<RequestSeries> {
  const query = tail ? `?after=${encodeURIComponent(tail.id)}` : ''
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`
  const [seq, det] = await Promise.all([
    api<ConversationRequestsResponse>(`${base}/requests${query}`),
    api<ConversationRequestDetailsResponse>(`${base}/request-details${query}`),
  ])
  if (!prev || !tail) {
    return {
      conversationId,
      requests: seq.requests,
      details: new Map(det.details.map((d) => [d.id, d])),
      compactions: seq.compactions,
      tools: seq.tools,
      compactionMs: seq.compactionMs,
    }
  }
  const keep = prev.requests.slice(0, prev.requests.indexOf(tail) + 1)
  const details = new Map<ProviderRequestId, MonitorRequestDetail>()
  for (const r of keep) {
    const d = prev.details.get(r.id)
    if (d) details.set(r.id, d)
  }
  for (const d of det.details) details.set(d.id, d)
  return {
    conversationId,
    requests: [...keep, ...seq.requests],
    details,
    compactions: [
      ...prev.compactions.filter((c) => c.createdAt <= tail.createdAt),
      ...seq.compactions,
    ],
    tools: seq.tools,
    compactionMs: seq.compactionMs,
  }
}
