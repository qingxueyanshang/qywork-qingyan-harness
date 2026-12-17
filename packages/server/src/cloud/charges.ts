/** 会话费用只读投影。云端结算替换模型费用，不改写本机收到的用量、生成费用或自接接口的账目。 */
import { CLOUD_PROVIDER, type ConversationId, type ConversationUsageResponse } from '@qywork/core'
import { type Store, usageEntries, usageTotals } from '@qywork/store'
import type { CloudAccount } from './account.ts'

interface Attempt {
  id: string
  cloudId: string | null
  conversationId: string
  runId: string
  finished: number | null
  status: string
}
interface Charge {
  id: string
  attempt: string | null
  conversation: string | null
  micro: number
}

/** 收到响应头的请求按云端编号查询；在响应头之前断开的请求按发出时的本地编号查询。 */
async function chargesOf(account: Pick<CloudAccount, 'call'>, attempts: Attempt[]) {
  const keys = new Set<string>()
  for (const p of attempts) {
    keys.add(p.cloudId ?? p.id)
    // 未登记本地编号的历史请求只能按相同会话的缓存键核对，不能按账号的消费时间推断。
    if (!p.cloudId && p.status === 'uncertain') keys.add(p.conversationId)
  }
  const ids = [...keys]
  const rows = new Map<string, Charge>()
  for (let i = 0; i < ids.length; i += 500) {
    const batch = await account.call<Charge[]>('/v1/requests/charges', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ids.slice(i, i + 500)),
    })
    for (const row of batch) rows.set(row.id, row)
  }
  return rows
}

export async function conversationUsage(
  store: Store,
  conversationId: ConversationId,
  account: Pick<CloudAccount, 'call'> | null,
): Promise<ConversationUsageResponse> {
  const data: ConversationUsageResponse = {
    totals: usageTotals(store, { conversationId }),
    entries: usageEntries(store, { conversationId }),
  }
  if (!account) return data
  const attempts = store.db
    .query<Attempt, [string, string, string]>(
      `SELECT p.id, p.cloud_request_id AS cloudId, p.status, r.id AS runId,
              r.conversation_id AS conversationId, r.finished_at AS finished
         FROM runs r JOIN provider_requests p ON p.run_id = r.id
        WHERE (r.conversation_id = ? OR r.conversation_id IN
               (SELECT id FROM conversations WHERE parent_conversation_id = ?))
          AND r.inherited = 0 AND p.provider_name = ? AND p.sent_at IS NOT NULL`,
    )
    .all(conversationId, conversationId, CLOUD_PROVIDER)
  if (!attempts.length) return data
  let rows: Map<string, Charge>
  try {
    rows = await chargesOf(account, attempts)
  } catch {
    // 离线时仍可查阅本机记录，不能将未取得的结算当成零消费。
    return data
  }
  if (!rows.size) return data
  const byId = new Map(attempts.map((p) => [p.id, p]))
  const byCloud = new Map(attempts.filter((p) => p.cloudId).map((p) => [p.cloudId, p]))
  const requests: Record<string, number> = {}
  const micro = new Map<string, number>()
  const finished = new Set<string>()
  let unassigned = 0
  for (const row of rows.values()) {
    const p = byCloud.get(row.id) ?? (row.attempt ? byId.get(row.attempt) : undefined)
    if (p) {
      requests[p.id] = row.micro / 1e6
      micro.set(p.runId, (micro.get(p.runId) ?? 0) + row.micro)
      if (p.finished !== null) finished.add(p.runId)
    } else if (row.conversation && !row.attempt && row.micro) {
      // 同一会话存在多个未取得响应头的轮次时，只计入会话合计，不把费用归到任意一轮。
      const missing = attempts.filter(
        (a) => a.conversationId === row.conversation && !a.cloudId && a.status === 'uncertain',
      )
      const only = missing[0]
      if (only && missing.every((a) => a.runId === only.runId)) {
        micro.set(only.runId, (micro.get(only.runId) ?? 0) + row.micro)
        if (only.finished !== null) finished.add(only.runId)
      } else if (only) unassigned += row.micro
    }
  }
  const runs: Record<string, number> = {}
  // 结算按请求异步写入。未收齐已回报用量的请求时，不用部分金额覆盖整轮。
  for (const p of attempts) {
    if (p.status === 'received' && requests[p.id] === undefined) micro.delete(p.runId)
  }
  let total = Math.round((data.totals.cost.CREDIT ?? 0) * 1e6) + unassigned
  for (const [id, amount] of micro) {
    runs[id] = amount / 1e6
    if (finished.has(id)) total += amount
  }
  for (const entry of data.entries) {
    if (entry.kind !== 'run' || !entry.runId || !micro.has(entry.runId)) continue
    if (entry.currency === 'CREDIT') total -= Math.round(entry.cost * 1e6)
    entry.cost = runs[entry.runId]!
    entry.currency = 'CREDIT'
  }
  data.totals.cost.CREDIT = total / 1e6
  data.cloud = { runs, requests }
  return data
}
