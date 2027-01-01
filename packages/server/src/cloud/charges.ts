/** 会话费用按云端结算核对。只回填尚未确认的模型费用与迟报，不改写生成费用或自接接口的账目。 */
import {
  CLOUD_PROVIDER,
  type ConversationId,
  type ConversationUsageResponse,
  log,
  type RunId,
} from '@qywork/core'
import { followRunCharges, type QyConfig, readCharges } from '@qywork/runtime'
import { fillRunCharges, type Store, savedCharges, usageEntries, usageTotals } from '@qywork/store'
import type { EventBus } from '../bus.ts'
import { type CloudAccount, cloudProviderOf } from './account.ts'

/** 后台跟进属于本机服务，不随面板挂载或会话切换重新启动。 */
export function watchCharges(bus: EventBus, store: Store, config: QyConfig, origin: string) {
  const active = new Map<RunId, AbortController>()
  const follow = (runId: RunId, cid: ConversationId) => {
    const profile = cloudProviderOf(config, origin)
    if (!profile?.apiKey || active.has(runId)) return
    const stop = new AbortController()
    active.set(runId, stop)
    void followRunCharges(store, runId, profile, stop.signal, (usage) => {
      bus.publish({ type: 'usage', runId, usage, settlement: true }, cid)
    })
      .catch((err) => log.error('usage', String(err)))
      .finally(() => active.delete(runId))
  }
  const resume = () => {
    if (!cloudProviderOf(config, origin)?.apiKey) return
    const pending = store.db
      .query<{ runId: RunId; cid: ConversationId }, [string]>(
        `SELECT DISTINCT r.id AS runId, r.conversation_id AS cid
       FROM runs r JOIN provider_requests p ON r.id = p.run_id
       WHERE r.finished_at IS NOT NULL AND r.inherited = 0 AND p.provider_name = ?
       AND json_extract(p.diagnostic, '$.usagePending') = 1`,
      )
      .all(CLOUD_PROVIDER)
    for (const p of pending) follow(p.runId, p.cid)
  }
  resume()
  const off = bus.subscribe({
    id: 'usage-settlement',
    origin: 'cli',
    conversations: null,
    send({ event, conversationId }) {
      if (
        event.type === 'run.finished' &&
        conversationId &&
        event.usage.turns.some((t) => t.usageStatus === 'pending')
      ) {
        follow(event.runId, conversationId)
      }
    },
  })
  return () => {
    off()
    for (const stop of active.values()) stop.abort()
  }
}

interface Attempt {
  id: string
  cloudId: string | null
  conversationId: string
  runId: string
  finished: number | null
  status: string
}

/** 收到响应头的请求按云端编号查询；在响应头之前断开的请求按发出时的本地编号查询。 */
async function chargesOf(account: Pick<CloudAccount, 'call'>, attempts: Attempt[], owner: object) {
  const keys = new Set<string>()
  for (const p of attempts) {
    keys.add(p.cloudId ?? p.id)
    // 未登记本地编号的历史请求只能按相同会话的缓存键核对，不能按账号的消费时间推断。
    if (!p.cloudId && p.status === 'uncertain') keys.add(p.conversationId)
  }
  return readCharges(keys, (path, init) => account.call(path, init), owner)
}

export function localLedger(
  store: Store,
  conversationId: ConversationId,
): ConversationUsageResponse {
  return {
    totals: usageTotals(store, { conversationId }),
    entries: usageEntries(store, { conversationId }),
  }
}

export async function conversationUsage(
  store: Store,
  conversationId: ConversationId,
  account: Pick<CloudAccount, 'call'> | null,
  profile?: QyConfig['providers'][string],
): Promise<ConversationUsageResponse> {
  const data = localLedger(store, conversationId)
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
  const saved = savedCharges(store, attempts)
  const missing = attempts.filter((p) => !saved.has(p.id))
  let rows: Awaited<ReturnType<typeof readCharges>> = new Map()
  if (account && missing.length) {
    try {
      rows = await chargesOf(account, missing, profile ?? account)
    } catch {
      // 离线时仍显示已确认的实扣，未返回的请求不记为零。
    }
  }
  if (!rows.size && !saved.size) return data
  const byId = new Map(attempts.map((p) => [p.id, p]))
  const byCloud = new Map(attempts.filter((p) => p.cloudId).map((p) => [p.cloudId, p]))
  const requests: Record<string, number> = {}
  const estimated: Record<string, Record<string, boolean>> = {}
  function mark(runId: string, attempt: string, value: boolean | undefined) {
    if (value === undefined) return
    estimated[runId] ??= {}
    estimated[runId]![attempt] = value
  }
  const micro = new Map<string, number>()
  const finished = new Set<string>()
  let unassigned = 0
  type Receipt = { micro: number; estimated?: boolean }
  const additions = new Map<string, Map<string, Receipt>>()
  function apply(p: Attempt, row: Receipt) {
    requests[p.id] = row.micro / 1e6
    mark(p.runId, p.id, row.estimated)
    micro.set(p.runId, (micro.get(p.runId) ?? 0) + row.micro)
    if (p.finished !== null) finished.add(p.runId)
  }
  for (const p of attempts) {
    const row = saved.get(p.id)
    if (row) apply(p, row)
  }
  for (const row of rows.values()) {
    const p = byCloud.get(row.id) ?? (row.attempt ? byId.get(row.attempt) : undefined)
    if (p) {
      if (requests[p.id] !== undefined) continue
      apply(p, row)
      let added = additions.get(p.runId)
      if (!added) {
        added = new Map()
        additions.set(p.runId, added)
      }
      added.set(p.id, row)
    } else if (row.conversation && !row.attempt && row.micro) {
      // 同一会话存在多个未取得响应头的轮次时，只计入会话合计，不把费用归到任意一轮。
      const missing = attempts.filter(
        (a) => a.conversationId === row.conversation && !a.cloudId && a.status === 'uncertain',
      )
      const only = missing[0]
      if (only && missing.every((a) => a.runId === only.runId)) {
        micro.set(only.runId, (micro.get(only.runId) ?? 0) + row.micro)
        mark(only.runId, row.id, row.estimated)
        if (only.finished !== null) finished.add(only.runId)
      } else if (only) unassigned += row.micro
    }
  }
  const runs: Record<string, number> = {}
  // 运行中显示已结算小计。轮次结束后须收齐所有成功请求，才能覆盖整轮账目。
  for (const p of attempts) {
    if (p.finished !== null && p.status === 'received' && requests[p.id] === undefined) {
      micro.delete(p.runId)
    }
  }
  let total = Math.round((data.totals.cost.CREDIT ?? 0) * 1e6) + unassigned
  for (const [id, amount] of micro) {
    runs[id] = amount / 1e6
    if (finished.has(id)) total += amount
  }
  for (const entry of data.entries) {
    if (entry.kind !== 'run' || !entry.runId || !micro.has(entry.runId)) continue
    const amount = runs[entry.runId]!
    if (entry.currency === 'CREDIT') {
      total -= Math.round(entry.cost * 1e6)
    }
    entry.cost = amount
    entry.currency = 'CREDIT'
  }
  for (const [id, added] of additions) {
    fillRunCharges(store, id, finished.has(id) ? runs[id] : undefined, added)
  }
  data.totals.cost.CREDIT = total / 1e6
  data.cloud = { runs, requests, ...(Object.keys(estimated).length ? { estimated } : {}) }
  return data
}
