/**
 * 后台闲时压缩调度。
 *
 * 默认开启，用户在系统设置中关闭（`idleCompaction` 为 false）后不执行。
 * 定时扫描近期活跃、当前空闲的主会话：当该会话最近一次已完成主请求距今超过缓存有效期
 * （1 小时缓存档取 65 分钟，5 分钟缓存档取 6 分钟）且上下文占用超过门槛、请求未被既有压缩覆盖时，
 * 经由 `compactConversation` 在后台执行同一套压缩与广播流程，前台界面直接显示
 * 既有的压缩状态与完成文案，不新增状态或第二套压缩路径。
 *
 * 已归档的会话不参与：选取时排除，压缩进行中归档时经信号撤销，不再发送摘要请求，也不写入结果。
 */

import {
  type CompactionManifest,
  type ConversationId,
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
  idleCompactionMinTokensOf,
  idleCompactionMinTokensProblems,
  log,
} from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import type { Store } from '@qywork/store'
import type { EventBus } from './bus.ts'

/** 后台扫描周期：每 60 秒检查一次。 */
export const IDLE_COMPACTION_TICK_MS = 60_000
/** 5 分钟缓存档的闲置判定阈值（5 分钟 + 1 分钟余量）。 */
export const IDLE_5M_TTL_MS = 6 * 60_000
/** 1 小时缓存档的闲置判定阈值（60 分钟 + 5 分钟余量）。 */
export const IDLE_1H_TTL_MS = 65 * 60_000
/** 只扫描最近 24 小时内活跃过的会话，避免应用重启后回扫历史陈旧会话。 */
const RECENT_WINDOW_MS = 24 * 60 * 60_000

export interface IdleCompactionDeps {
  store: Store
  config: QyConfig
  canStart?: () => boolean
  isBusy: (conversationId: ConversationId) => boolean
  /** `signal` 中止表示撤销这次压缩（会话已归档）。 */
  compact: (
    conversationId: ConversationId,
    signal: AbortSignal,
  ) => Promise<{ ok: true } | { ok: false; message: string; reasonCode?: string }>
  now?: () => number
}

interface CandidateRow {
  conversation_id: string
  request_id: string
  completed_at: number
  anchored: number
  inference_end: number | null
  provider_output_tokens: number | null
  provider_input_tokens: number | null
  provider_cached_tokens: number | null
  provider_cache_write_tokens: number | null
  provider_cache_write_1h_tokens: number | null
  occupancy_tokens: number | null
  measured_input_tokens: number
  compaction_manifest: string | null
}

function requestTokens(row: CandidateRow): number {
  if (row.anchored && row.inference_end !== null) return row.inference_end
  const providerTotal =
    (row.provider_input_tokens ?? 0) +
    (row.provider_cached_tokens ?? 0) +
    (row.provider_cache_write_tokens ?? 0)
  if (row.anchored && providerTotal > 0) return providerTotal + (row.provider_output_tokens ?? 0)
  return row.occupancy_tokens ?? row.measured_input_tokens
}

function alreadyCompactedFor(manifestJson: string | null, requestId: string): boolean {
  if (!manifestJson) return false
  try {
    const manifest = JSON.parse(manifestJson) as CompactionManifest
    // 压缩以最近发送的请求为界；该请求中断时，最近成功请求可能早于此界限。
    const boundary = manifest.contextAfter?.basedOnProviderRequestId
    return boundary != null && requestId <= boundary
  } catch {
    return false
  }
}

export interface IdleCompactionState {
  attempted: Set<string>
  /** 当前开启窗口的起始时刻（服务启动时已开启，或开关从未开启变为开启时记录）；关闭时置为 null。 */
  enabledSince: number | null
  /** 进行中的压缩及其撤销句柄；每次只执行一条。 */
  active: { conversationId: ConversationId; controller: AbortController } | null
}

/** 创建后台闲时压缩运行态。启动时若已开启开关，以当前时刻作为起点，不回扫启动前已闲置的旧会话。 */
export function createIdleCompactionState(enabled = false, now = Date.now()): IdleCompactionState {
  return { attempted: new Set(), enabledSince: enabled ? now : null, active: null }
}

/** 选出一条满足闲时压缩条件的候选会话，每次最多返回一条，避免并发压缩冲击接口。 */
export function findIdleCompactionCandidate(
  store: Store,
  now: number,
  isBusy: (id: ConversationId) => boolean,
  attempted: ReadonlySet<string>,
  enabledSince: number | null = null,
  minTokens = IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
): { conversationId: ConversationId; requestId: string } | null {
  const since = now - RECENT_WINDOW_MS
  const rows = store.db
    .query<CandidateRow, [number]>(
      `WITH latest AS (
         SELECT
           r.conversation_id,
           p.id AS request_id,
           p.completed_at,
           ROW_NUMBER() OVER (PARTITION BY r.conversation_id ORDER BY p.completed_at DESC, p.rowid DESC) AS rn
         FROM provider_requests p
         JOIN runs r ON r.id = p.run_id
         JOIN conversations c ON c.id = r.conversation_id
         WHERE c.parent_conversation_id IS NULL AND c.archived_at IS NULL
           AND p.purpose = 'turn'
           AND p.status = 'received'
           AND p.completed_at IS NOT NULL
           AND p.completed_at >= ?
       )
       SELECT
         latest.conversation_id, latest.request_id, latest.completed_at,
         p.anchored, json_extract(p.diagnostic, '$.inference.endTokens') AS inference_end,
         p.provider_input_tokens, p.provider_output_tokens, p.provider_cached_tokens,
         p.provider_cache_write_tokens, p.provider_cache_write_1h_tokens, p.occupancy_tokens,
         p.measured_input_tokens, c.compaction_manifest
       FROM latest
       JOIN provider_requests p ON p.id = latest.request_id
       JOIN conversations c ON c.id = latest.conversation_id
       WHERE latest.rn = 1 AND p.provider_name = c.provider AND p.model = c.model
       ORDER BY latest.completed_at DESC`,
    )
    .all(since)

  for (const row of rows) {
    const conversationId = row.conversation_id as ConversationId
    if (isBusy(conversationId)) continue
    if (attempted.has(row.request_id)) continue
    if (alreadyCompactedFor(row.compaction_manifest, row.request_id)) continue
    const ttl = (row.provider_cache_write_1h_tokens ?? 0) > 0 ? IDLE_1H_TTL_MS : IDLE_5M_TTL_MS
    const idleAt = row.completed_at + ttl
    if (now < idleAt) continue
    // 只处理开关开启（或服务启动）之后新进入闲置状态的会话，不回扫此前已经闲置的历史旧会话。
    if (enabledSince !== null && idleAt < enabledSince) continue
    if (requestTokens(row) <= minTokens) continue
    return { conversationId, requestId: row.request_id }
  }
  return null
}

/** 执行一次闲时压缩扫描。开关关闭或正在更新时直接跳过。 */
export async function tickIdleCompaction(
  deps: IdleCompactionDeps,
  state: IdleCompactionState,
): Promise<boolean> {
  const now = deps.now ? deps.now() : Date.now()
  if (deps.config.idleCompaction === false) {
    state.enabledSince = null
    return false
  }
  if (state.enabledSince === null) {
    state.enabledSince = now
  }
  if (deps.canStart?.() === false) return false
  const problems = idleCompactionMinTokensProblems(deps.config.idleCompactionMinTokens)
  if (problems.length) {
    log.warn('idle-compaction', `闲时压缩触发阈值不合法，本次跳过：${problems.join('；')}`)
    return false
  }
  const minTokens = idleCompactionMinTokensOf(deps.config.idleCompactionMinTokens)
  const hit = findIdleCompactionCandidate(
    deps.store,
    now,
    deps.isBusy,
    state.attempted,
    state.enabledSince,
    minTokens,
  )
  if (!hit) return false
  // 先登记本次请求号再发起，避免压缩失败或无可折叠内容时每个周期重复尝试同一条会话。
  state.attempted.add(hit.requestId)
  if (state.attempted.size > 500) {
    const oldest = state.attempted.values().next().value
    if (oldest) state.attempted.delete(oldest)
  }
  const controller = new AbortController()
  state.active = { conversationId: hit.conversationId, controller }
  try {
    const res = await deps.compact(hit.conversationId, controller.signal)
    if (!res.ok) {
      // 会话恰好刚变为忙碌时退回登记，等本次运行结束后再按最新请求重新评估。其他失败保留登记：
      // 接口不可用时退回登记会使每个扫描周期都重试并报错一次。
      if (res.reasonCode === 'busy') state.attempted.delete(hit.requestId)
      return false
    }
    return true
  } catch (err) {
    log.warn(
      'idle-compaction',
      `后台闲时压缩失败：${err instanceof Error ? err.message : String(err)}`,
      { conversationId: hit.conversationId },
    )
    return false
  } finally {
    state.active = null
  }
}

/** 启动后台闲时压缩定时器，`unref()` 使其不阻止进程退出。监听归档事件，撤销该会话进行中的压缩。 */
export function startIdleCompaction(
  deps: IdleCompactionDeps & { bus: Pick<EventBus, 'subscribe'> },
  tickMs = IDLE_COMPACTION_TICK_MS,
): { stop(): void } {
  const state = createIdleCompactionState(
    deps.config.idleCompaction !== false,
    deps.now ? deps.now() : Date.now(),
  )
  const off = deps.bus.subscribe({
    id: `idle-compaction-${crypto.randomUUID()}`,
    origin: 'cli',
    conversations: null,
    send({ event }) {
      if (event.type !== 'conversation.archived' || !state.active) return
      const { conversationId, controller } = state.active
      if (event.conversationIds.includes(conversationId)) controller.abort()
    },
  })
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void tickIdleCompaction(deps, state)
      .catch((err) => {
        log.error(
          'idle-compaction',
          `后台闲时压缩扫描失败：${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        running = false
      })
  }, tickMs)
  timer.unref?.()
  return {
    stop() {
      clearInterval(timer)
      off()
    },
  }
}
