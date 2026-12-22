/** 平台费用只取请求结算记录。用量迟报、重发与摘要均不改变扣款归属。 */
import { CLOUD_REQUEST_ID_HEADER, type ProviderProfile } from '@qywork/ai'
import {
  CLOUD_PROVIDER,
  type RunId,
  type RunUsage,
  USAGE_LOOKUP_MS,
  waitOrAbort,
} from '@qywork/core'
import { getRun, type Store, updateRunUsage } from '@qywork/store'

import type { QyConfig } from '../config.ts'
import { saveUsage } from '../request-persistence.ts'

type BillingProfile = Partial<Pick<ProviderProfile, 'baseUrl' | 'apiKey'>>

interface Charge {
  id: string
  attempt: string | null
  conversation: string | null
  micro: number
  estimated?: boolean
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
  responseId?: string | null
  completedAt?: number | null
}

/** 只查询本次调用的账号。流结束可能早于结算事务提交，只复查缺少结算的成功请求。 */
async function settled(profile: BillingProfile, attempts: Attempt[], stop?: AbortSignal) {
  const amounts = new Map<string, Charge>()
  if (!profile.baseUrl || !profile.apiKey || !attempts.length) return amounts
  const origin = profile.baseUrl
  const limit = AbortSignal.timeout(5000)
  const signal = stop ? AbortSignal.any([limit, stop]) : limit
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
        if (row) amounts.set(p.id, row)
      }
      pending = pending.filter((p) => {
        if (p.status !== 'received' || amounts.has(p.id)) return false
        // 超时后云端还要提交估算账目。仅在最后一次查账沿用收尾重试，不延长实报等待。
        if (stop)
          return !!p.responseId && !!p.completedAt && Date.now() >= p.completedAt + USAGE_LOOKUP_MS
        return !p.responseId || !delay
      })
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
  const micro = (await settled(profile, [{ id, cloudId: id, status: 'received' }])).get(id)?.micro
  return micro === undefined ? null : micro / 1e6
}

/** 已结算的响应只读取本账号的原请求，410 表示云端未取得实报。 */
async function responseUsage(
  profile: BillingProfile,
  id: string,
  requestId: string,
  signal: AbortSignal,
) {
  const key = profile.apiKey
  const res = await fetch(
    new URL(`/v1/responses/${encodeURIComponent(id)}/usage`, profile.baseUrl),
    {
      headers: { authorization: `Bearer ${key}`, [CLOUD_REQUEST_ID_HEADER]: requestId },
      signal,
      redirect: 'error',
    },
  )
  if (res.status !== 200) {
    await res.body?.cancel()
    return res.status === 410 ? null : undefined
  }
  const data = (await res.json()) as {
    id: string
    usage: {
      estimated?: boolean
      input_tokens: number
      output_tokens: number
      input_tokens_details: { cached_tokens: number }
      output_tokens_details: { reasoning_tokens: number }
      total_tokens: number
    }
  }
  if (data.id !== id) return undefined
  const u = data.usage
  const cached = u.input_tokens_details.cached_tokens
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? 0
  if (
    u.estimated ||
    ![u.input_tokens, u.output_tokens, cached, reasoning].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    cached > u.input_tokens ||
    reasoning > u.output_tokens ||
    (u.total_tokens != null && u.total_tokens !== u.input_tokens + u.output_tokens)
  )
    return undefined
  return {
    input: u.input_tokens - cached,
    output: u.output_tokens,
    cached,
    reasoning,
    cacheWrite: 0,
  }
}

/** 运行中只读取本次尝试。已经结算才查询实报，避免把预扣或网络故障当作估算。 */
export async function readPendingCharge(
  store: Store,
  runId: RunId,
  config: QyConfig,
  id: string,
  signal: AbortSignal,
) {
  const profile = config.providers[CLOUD_PROVIDER]
  if (!profile) return
  const attempt = store.db
    .query<
      Attempt,
      [string, string, string]
    >(`SELECT id, cloud_request_id AS cloudId,status, completed_at AS completedAt,
    json_extract(diagnostic,'$.usageResponseId') AS responseId FROM provider_requests
    WHERE run_id = ? AND id = ? AND provider_name = ? AND completed_at IS NOT NULL`)
    .get(runId, id, CLOUD_PROVIDER)
  if (!attempt?.responseId || !attempt.cloudId) return
  const charge = (await settled(profile, [attempt], signal)).get(id)
  if (!charge) return
  const report = charge.estimated
    ? null
    : await responseUsage(profile, attempt.responseId, attempt.cloudId, signal)
  if (report === undefined) return
  return {
    cost: charge.micro / 1e6,
    ...(charge.estimated !== undefined ? { estimated: charge.estimated } : {}),
    usage: report
      ? {
          inputTokens: report.input,
          outputTokens: report.output,
          cachedTokens: report.cached,
          cacheWriteTokens: report.cacheWrite,
          reasoningTokens: report.reasoning,
          source: 'provider' as const,
        }
      : null,
  }
}

function attemptsOf(store: Store, runId: RunId) {
  return store.db
    .query<Attempt, [string, string]>(
      `SELECT id, cloud_request_id AS cloudId, status, completed_at AS completedAt,
       CASE WHEN json_extract(diagnostic, '$.usagePending') = 1
         THEN json_extract(diagnostic, '$.usageResponseId') END AS responseId
     FROM provider_requests WHERE run_id = ? AND provider_name = ? AND sent_at IS NOT NULL`,
    )
    .all(runId, CLOUD_PROVIDER)
}

/** 同一轮的多次重发按尝试编号分别结算。尚未结算的预扣不计入总额。 */
async function reconcile(
  store: Store,
  runId: RunId,
  profile: BillingProfile,
  usage: RunUsage,
  attempts: Attempt[],
  amounts: Map<string, Charge>,
  stop?: AbortSignal,
) {
  const waiting = new Set(
    usage.turns.filter((t) => t.usageStatus === 'pending').map((t) => t.cloudAttemptId),
  )
  const reports = await Promise.all(
    attempts
      .filter((p) => waiting.has(p.id) && p.responseId && p.cloudId && amounts.has(p.id))
      .map(async (p) => {
        if (amounts.get(p.id)?.estimated) return { p, report: null }
        const limit = AbortSignal.timeout(5000)
        const signal = stop ? AbortSignal.any([limit, stop]) : limit
        const report = await responseUsage(profile, p.responseId!, p.cloudId!, signal).catch(
          () => undefined,
        )
        return { p, report }
      }),
  )
  if (stop?.aborted) return false
  usage.currency = 'CREDIT'
  usage.cost = attempts.some((p) => p.status === 'received' && !amounts.has(p.id))
    ? 0
    : [...amounts.values()].reduce((sum, row) => sum + row.micro, 0) / 1e6
  for (const t of usage.turns) {
    const row = t.cloudAttemptId ? amounts.get(t.cloudAttemptId) : undefined
    if (!row) continue
    t.costUsd = row.micro / 1e6
    if (row.estimated !== undefined) t.chargeEstimated = row.estimated
  }
  let changed = false
  for (const { p, report } of reports) {
    const turn = usage.turns.find((t) => t.cloudAttemptId === p.id && t.usageStatus === 'pending')
    if (!turn || report === undefined) continue
    if (report) Object.assign(turn, report, { source: 'provider', usageStatus: 'ok' })
    else {
      turn.usageStatus = 'missing'
      turn.cacheReadMissing = true
      turn.cached = 0
      turn.cacheWrite ??= 0
    }
    usage.inputTokens += turn.input
    usage.outputTokens += turn.output
    usage.reasoningTokens += turn.reasoning
    usage.cachedTokens = (usage.cachedTokens ?? 0) + (turn.cached ?? 0)
    usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (turn.cacheWrite ?? 0)
    saveUsage(store, runId, usage, { requestId: p.id, responseId: p.responseId!, turn })
    changed = true
  }
  return changed
}

/** 轮次结束时一次核对所有尝试。没有用量事件的断流请求也可能产生扣款。 */
export async function settleRunCharges(
  store: Store,
  runId: RunId,
  profile: ProviderProfile,
  usage: RunUsage,
) {
  const attempts = attemptsOf(store, runId)
  const amounts = await settled(profile, attempts)
  if (!amounts.size) return
  await reconcile(store, runId, profile, usage, attempts, amounts)
  updateRunUsage(store, runId, usage)
}

/** 只跟进未结算的响应。达到原响应的期限后再取一次最终账目，不因轮次结束或重开应用重新计时。 */
export async function followRunCharges(
  store: Store,
  runId: RunId,
  profile: BillingProfile,
  stop: AbortSignal,
  publish: (usage: RunUsage) => void,
) {
  const attempts = attemptsOf(store, runId)
  const amounts = new Map<string, Charge>()
  let pending = attempts.filter((p) => p.responseId && p.completedAt)
  let delay = 1000
  while (pending.length && !stop.aborted) {
    const started = Date.now()
    const rows = await settled(
      profile,
      attempts.filter(
        (p) =>
          !amounts.has(p.id) &&
          (!p.responseId || pending.includes(p)) &&
          (!amounts.size || p.status === 'received' || p.responseId),
      ),
      stop,
    )
    if (stop.aborted) return
    for (const [id, row] of rows) amounts.set(id, row)
    const run = getRun(store, runId)
    if (!run) return
    const changed = await reconcile(store, runId, profile, run.usage, attempts, amounts, stop)
    if (stop.aborted) return
    const waiting = new Set(
      run.usage.turns.filter((t) => t.usageStatus === 'pending').map((t) => t.cloudAttemptId),
    )
    const expired = pending.filter(
      (p) => waiting.has(p.id) && p.completedAt! + USAGE_LOOKUP_MS <= started,
    )
    for (const p of expired) {
      const turn = run.usage.turns.find((t) => t.cloudAttemptId === p.id)!
      turn.usageStatus = 'partial'
      turn.cacheReadMissing = true
      run.usage.inputTokens += turn.input
      run.usage.outputTokens += turn.output
      run.usage.reasoningTokens += turn.reasoning
      saveUsage(store, runId, run.usage, { requestId: p.id, responseId: p.responseId!, turn })
    }
    pending = pending.filter((p) => waiting.has(p.id) && p.completedAt! + USAGE_LOOKUP_MS > started)
    if (changed || expired.length) publish(run.usage)
    if (!pending.length) return
    const remaining = Math.min(...pending.map((p) => p.completedAt! + USAGE_LOOKUP_MS)) - Date.now()
    if (remaining > 0) await waitOrAbort(Math.min(delay, remaining), stop).catch(() => {})
    delay = Math.min(10000, delay * 2)
  }
}
