/** 平台费用只取请求结算记录。用量迟报、重发与摘要均不改变扣款归属。 */
import type { ProviderProfile } from '@qywork/ai'
import { CLOUD_PROVIDER, type RunId, type RunUsage, waitOrAbort } from '@qywork/core'
import { type Store, updateRunUsage } from '@qywork/store'

interface Charge {
  id: string
  attempt: string | null
  conversation: string | null
  micro: number
}

type Read = (path: string, init: RequestInit) => Promise<Charge[]>

/** 会话明细和本轮收尾共用同一查询。多个键命中同一笔流水时只计一次。 */
export async function readCharges(keys: Set<string>, read: Read) {
  const ids = [...keys]
  const rows = new Map<string, Charge>()
  for (let i = 0; i < ids.length; i += 500) {
    const batch = await read('/v1/requests/charges', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ids.slice(i, i + 500)),
    })
    for (const row of batch) {
      if (Number.isSafeInteger(row.micro) && row.micro >= 0) rows.set(row.id, row)
    }
  }
  return rows
}

interface Attempt {
  id: string
  cloudId: string | null
  status: string
}

/** 只查询本次调用的账号。流结束可能早于结算事务提交，只复查缺少结算的成功请求。 */
async function settled(profile: ProviderProfile, attempts: Attempt[]) {
  const amounts = new Map<string, number>()
  if (!profile.baseUrl || !profile.apiKey || !attempts.length) return amounts
  const origin = profile.baseUrl
  const signal = AbortSignal.timeout(5000)
  const read: Read = async (path, init) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${profile.apiKey}`)
    const res = await fetch(new URL(path, origin), { ...init, headers, signal, redirect: 'error' })
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(String(res.status))
    }
    return (await res.json()) as Charge[]
  }
  try {
    let pending = attempts
    for (const delay of [0, 150, 500, 1200]) {
      if (delay) await waitOrAbort(delay, signal)
      const rows = await readCharges(new Set(pending.map((p) => p.cloudId ?? p.id)), read)
      const byAttempt = new Map(
        [...rows.values()].filter((r) => r.attempt).map((r) => [r.attempt, r]),
      )
      for (const p of pending) {
        const row = p.cloudId ? rows.get(p.cloudId) : byAttempt.get(p.id)
        if (row) amounts.set(p.id, row.micro)
      }
      pending = pending.filter((p) => p.status === 'received' && !amounts.has(p.id))
      if (!pending.length) break
    }
  } catch {
    // 结算不可用时保留已确认的金额，不重发模型请求。
  }
  return amounts
}

/** 画布的每次模型响应独立计费，视频续接只使用当次响应头的编号。 */
export async function generationCharge(profile: ProviderProfile, id: string | undefined) {
  if (!id) return null
  const micro = (await settled(profile, [{ id, cloudId: id, status: 'received' }])).get(id)
  return micro === undefined ? null : micro / 1e6
}

/** 轮次结束时一次核对所有尝试。没有用量事件的断流请求也可能产生扣款。 */
export async function settleRunCharges(
  store: Store,
  runId: RunId,
  profile: ProviderProfile,
  usage: RunUsage,
) {
  const attempts = store.db
    .query<Attempt, [string, string]>(
      `SELECT id, cloud_request_id AS cloudId, status FROM provider_requests
       WHERE run_id = ? AND provider_name = ? AND sent_at IS NOT NULL`,
    )
    .all(runId, CLOUD_PROVIDER)
  const amounts = await settled(profile, attempts)
  if (!amounts.size) return
  usage.turns = usage.turns.map((turn) => {
    const micro = turn.cloudAttemptId ? amounts.get(turn.cloudAttemptId) : undefined
    return micro === undefined ? turn : { ...turn, costUsd: micro / 1e6 }
  })
  usage.currency = 'CREDIT'
  usage.cost = attempts.some((p) => p.status === 'received' && !amounts.has(p.id))
    ? 0
    : [...amounts.values()].reduce((sum, micro) => sum + micro, 0) / 1e6
  updateRunUsage(store, runId, usage)
}
