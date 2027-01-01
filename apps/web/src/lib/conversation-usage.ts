import { type ConversationUsageResponse, type RunUsage, USAGE_LOOKUP_MS } from '@qywork/core'
import {
  type Accessor,
  createComputed,
  createContext,
  createMemo,
  createSignal,
  onCleanup,
  type Resource,
  useContext,
} from 'solid-js'
import { runAmount } from './step-view.ts'
import { client, state, viewOf } from './store/index.ts'

/** 会话流与运行面板同时刷新时共用在途查询，不缓存已经结束的请求。 */
const pending = new Map<string, { read: Promise<ConversationUsageResponse>; confirm?: string }>()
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

/** 只在轮次、用量或生成账目变化时查账。思考和工具步骤不改变实扣。 */
export function usageKey(id: string) {
  const view = viewOf(id)
  return `${id}:${view.runId ?? ''}:${view.runSeq}:${view.usage?.turns.length ?? 0}:${view.usageSeq ?? 0}:${state.canvasUsageVersion}`
}

export function readConversationUsage(
  id: string,
  confirm?: string,
): Promise<ConversationUsageResponse> {
  // 一轮结束时，尚未返回的运行中快照不包含该轮的结算，不能由收尾读数复用。
  const key = usageKey(id)
  const active = pending.get(key)
  if (active) {
    // 旧读取可能在到期前就已发出。确认时须重新取一次，各处金额共用该次确认。
    if (!confirm || active.confirm === confirm) return active.read
    return active.read
      .catch(() => undefined)
      .then((result) =>
        result?.cloud?.requests[confirm] !== undefined
          ? result
          : readConversationUsage(id, confirm),
      )
  }
  const read = client
    .api<ConversationUsageResponse>(`/api/conversations/${id}/usage`)
    .then((data) => {
      if (data.cloud && key === usageKey(id)) {
        for (const receive of readers) receive(id, data)
      }
      return data
    })
    .finally(() => pending.delete(key))
  pending.set(key, confirm ? { read, confirm } : { read })
  return read
}

export const SettledRuns = createContext<Accessor<ConversationUsageResponse['cloud']>>()
/** 用量超时事件会触发一次账本刷新。旧快照没有金额，不能据此断定最终未扣款。 */
export const ChargeState = createContext<Accessor<Resource<unknown>['state']>>(
  () => 'ready' as const,
)

/** 同一会话只安排一次复查，读数条与已展开的请求行共用在途的账本查询。 */
const checks = new Map<string, { users: number; timer: ReturnType<typeof setTimeout> }>()
function followAmount(id: string, at: number) {
  let check = checks.get(id)
  if (!check) {
    const schedule = () =>
      setTimeout(
        async () => {
          try {
            await readConversationUsage(id)
          } catch {
            // 网络故障不代表未扣费，仍按原请求的期限复查。
          }
          if (check && checks.get(id) === check) check.timer = schedule()
        },
        Math.min(30_000, 3000 + Math.max(0, Date.now() - at) / 2),
      )
    check = { users: 0, timer: schedule() }
    checks.set(id, check)
  }
  check.users++
  let active = true
  const release = () => {
    if (!active) return
    active = false
    if (--check.users) return
    clearTimeout(check.timer)
    checks.delete(id)
  }
  const expiry = setTimeout(release, at + USAGE_LOOKUP_MS - Date.now())
  onCleanup(() => {
    clearTimeout(expiry)
    release()
  })
}

/** 响应结束后短暂保留进行中的显示，避免快速结算时闪现「正在核对」。 */
const CHARGE_GRACE_MS = 500

export function createChargeGrace(ended: Accessor<number | undefined>) {
  const completed = createMemo(ended)
  const [expired, setExpired] = createSignal(0)
  return createMemo(() => {
    expired()
    const end = completed()
    if (end === undefined) return false
    const left = client.localTime(end) + CHARGE_GRACE_MS - Date.now()
    if (left < 0) return false
    const timer = setTimeout(() => setExpired((n) => n + 1), left + 1)
    onCleanup(() => clearTimeout(timer))
    return true
  })
}

/** 只为尚无实扣的请求计时。开关面板与重读账本不重置截止时间。 */
export function createChargeWait(
  ended: Accessor<number | undefined>,
  scope: Accessor<string | null>,
  pendingUsage: Accessor<boolean>,
  attemptId: Accessor<string | undefined>,
  latestEnd = ended,
) {
  const completed = createMemo(ended)
  const grace = createChargeGrace(completed)
  const ledger = useContext(ChargeState)
  const attempt = createMemo(attemptId)
  const awaitingUsage = createMemo(pendingUsage)
  // 等待文案按首笔缺款判断；整条会话的查账期限以最后一笔未结算请求为准。
  const latest = createMemo(latestEnd)
  createComputed(() => {
    const id = scope()
    const end = latest()
    if (!id || end === undefined) return
    const at = client.localTime(end)
    if (at + USAGE_LOOKUP_MS > Date.now()) followAmount(id, at)
  })
  // 截止时即使仍在等用量也要查账。用量转为终态后，旧查询不能证明该次尝试没有扣款。
  const verified = createMemo(() => {
    const end = completed()
    const request = attempt()
    const id = scope()
    if (end === undefined || !request) return
    const at = client.localTime(end)
    const left = at + USAGE_LOOKUP_MS - Date.now()
    const waiting = awaitingUsage()
    const [done, setDone] = createSignal(!id && left <= 0)
    let current = true
    const timer = setTimeout(
      async () => {
        if (id) {
          // 待回报期间的查询只接收已经入账的金额，不能为之后的终态作缺报判定。
          const data = await readConversationUsage(id, waiting ? undefined : request).catch(
            () => undefined,
          )
          if (data?.cloud?.requests[request] !== undefined) return
        }
        if (current && !waiting) setDone(true)
      },
      Math.max(0, left),
    )
    onCleanup(() => {
      current = false
      clearTimeout(timer)
    })
    return done
  })
  return createMemo<string | null>(() => {
    if (grace()) return ''
    const checked = verified()
    if (!checked) return null
    if (awaitingUsage()) return '正在核对'
    if (ledger() === 'pending') return ''
    return checked() ? '—' : '正在核对'
  })
}

export const UsageScope = createContext<Accessor<string | null>>(() => null)

/** 旧的小计不代表新请求已结算；按尝试编号检查本轮是否仍缺金额。 */
export function createRunAmount(
  usage: Accessor<RunUsage | null>,
  surface: 'transcript' | 'panel',
  scope = useContext(UsageScope),
) {
  const unpaid = (t: RunUsage['turns'][number]) => t.cloudAttemptId && t.costUsd === null
  const missing = () => usage()?.turns.find(unpaid)
  const waiting = createChargeWait(
    () => missing()?.at,
    scope,
    () => missing()?.usageStatus === 'pending',
    () => missing()?.cloudAttemptId,
    () => usage()?.turns.findLast(unpaid)?.at,
  )
  return createMemo<string | null>((previous) => {
    const u = usage()
    if (!u) return null
    const wait = waiting()
    // 同轮上一笔已经结算时，短暂等待新请求的金额不应清空已显示的小计。
    if (wait === '' && u.turns.some((t) => t.cloudAttemptId && t.costUsd !== null))
      return previous ?? ''
    return wait ?? runAmount(u, surface === 'panel')
  })
}

export function settledUsage(
  id: string | null,
  usage: RunUsage | null,
  cloud: ConversationUsageResponse['cloud'],
) {
  if (!id || !usage) return usage
  const cost = cloud?.runs[id]
  const chargeEstimates = cloud?.estimated?.[id]
  if (cost === undefined && !chargeEstimates && !usage.turns.some((t) => t.cloudAttemptId))
    return usage
  // 本机历史可能只补齐了金额。平台金额和估算标记必须来自同一次查询。
  const turns = usage.turns.map((t) => {
    if (!t.cloudAttemptId) return t
    const amount =
      cloud?.requests[t.cloudAttemptId] ?? (t.chargeEstimated !== undefined ? t.costUsd : null)
    return t.costUsd === amount ? t : { ...t, costUsd: amount }
  })
  return {
    ...usage,
    turns,
    cost: cost ?? (hasSettledCharges(usage) ? usage.cost : 0),
    currency: 'CREDIT' as const,
    ...(chargeEstimates ? { chargeEstimates } : {}),
  }
}

/** 只有逐笔实扣与结算方式都已随轮次保存，才能直接显示云端确认的读数。 */
export function hasSettledCharges(usage: RunUsage) {
  const turns = usage.turns.filter((t) => t.cloudAttemptId)
  return (
    turns.length > 0 && turns.every((t) => t.costUsd !== null && t.chargeEstimated !== undefined)
  )
}

export function useSettledUsage(id: Accessor<string | null>, usage: Accessor<RunUsage | null>) {
  const amounts = useContext(SettledRuns)
  if (!amounts) return usage
  return () => {
    const u = usage()
    const runId = id()
    const cloud = amounts()
    // 运行中的账本可能早于最后一笔实扣。只有覆盖本轮全部尝试的账本才能更新已结算的读数。
    if (
      u &&
      runId &&
      hasSettledCharges(u) &&
      (cloud?.runs[runId] === undefined ||
        u.turns.some((t) => t.cloudAttemptId && cloud.requests[t.cloudAttemptId] === undefined))
    )
      return u
    return settledUsage(runId, u, cloud)
  }
}
