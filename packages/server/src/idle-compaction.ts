/**
 * 后台闲时压缩调度。
 *
 * 用户在系统设置中开启 `idleCompaction` 后生效（默认关闭）。
 * 定时扫描近期活跃、当前空闲的主会话：当该会话最近一次已完成主请求距今超过缓存有效期
 * （1 小时缓存档取 65 分钟，5 分钟缓存档取 6 分钟）且上下文占用达到门槛、尚未针对该请求
 * 压缩过时，经由 `compactConversation` 在后台执行同一套压缩与广播流程，前台界面直接显示
 * 既有的压缩状态与完成文案，不新增状态或第二套压缩路径。
 */

import { type CompactionManifest, type ConversationId, log } from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import type { Store } from '@qywork/store'

/** 后台扫描周期：每 60 秒检查一次。 */
export const IDLE_COMPACTION_TICK_MS = 60_000
/** 5 分钟缓存档的闲置判定阈值（5 分钟 + 1 分钟余量）。 */
export const IDLE_5M_TTL_MS = 6 * 60_000
/** 1 小时缓存档的闲置判定阈值（60 分钟 + 5 分钟余量）。 */
export const IDLE_1H_TTL_MS = 65 * 60_000
/** 仅在上下文占用达到该门槛时才触发后台闲时压缩，避免小对话产生无意义摘要费用。 */
export const IDLE_MIN_OCCUPANCY_TOKENS = 40_000
/** 只扫描最近 24 小时内活跃过的会话，避免应用重启后回扫历史陈旧会话。 */
const RECENT_WINDOW_MS = 24 * 60 * 60_000

export interface IdleCompactionDeps {
  store: Store
  config: QyConfig
  canStart?: () => boolean
  isBusy: (conversationId: ConversationId) => boolean
  compact: (
    conversationId: ConversationId,
  ) => Promise<{ ok: true } | { ok: false; message: string }>
  now?: () => number
}

interface CandidateRow {
  conversation_id: string
  request_id: string
  completed_at: number
  provider_input_tokens: number | null
  provider_cached_tokens: number | null
  provider_cache_write_tokens: number | null
  provider_cache_write_1h_tokens: number | null
  occupancy_tokens: number | null
  measured_input_tokens: number
  compaction_manifest: string | null
}

function requestTokens(row: CandidateRow): number {
  const providerTotal =
    (row.provider_input_tokens ?? 0) +
    (row.provider_cached_tokens ?? 0) +
    (row.provider_cache_write_tokens ?? 0)
  if (providerTotal > 0) return providerTotal
  return row.occupancy_tokens ?? row.measured_input_tokens
}

function alreadyCompactedFor(manifestJson: string | null, requestId: string): boolean {
  if (!manifestJson) return false
  try {
    const manifest = JSON.parse(manifestJson) as CompactionManifest
    return manifest.contextAfter?.basedOnProviderRequestId === requestId
  } catch {
    return false
  }
}

/** 选出一条满足闲时压缩条件的候选会话，每次最多返回一条，避免并发压缩冲击接口。 */
export function findIdleCompactionCandidate(
  store: Store,
  now: number,
  isBusy: (id: ConversationId) => boolean,
  attempted: ReadonlySet<string>,
): { conversationId: ConversationId; requestId: string } | null {
  const since = now - RECENT_WINDOW_MS
  const rows = store.db
    .query<CandidateRow, [number]>(
      `WITH latest AS (
         SELECT
           r.conversation_id,
           p.id AS request_id,
           p.completed_at,
           p.provider_input_tokens,
           p.provider_cached_tokens,
           p.provider_cache_write_tokens,
           p.provider_cache_write_1h_tokens,
           p.occupancy_tokens,
           p.measured_input_tokens,
           c.compaction_manifest,
           ROW_NUMBER() OVER (PARTITION BY r.conversation_id ORDER BY p.completed_at DESC, p.rowid DESC) AS rn
         FROM provider_requests p
         JOIN runs r ON r.id = p.run_id
         JOIN conversations c ON c.id = r.conversation_id
         WHERE c.parent_conversation_id IS NULL
           AND p.purpose = 'turn'
           AND p.status = 'received'
           AND p.completed_at IS NOT NULL
           AND p.completed_at >= ?
       )
       SELECT
         conversation_id,
         request_id,
         completed_at,
         provider_input_tokens,
         provider_cached_tokens,
         provider_cache_write_tokens,
         provider_cache_write_1h_tokens,
         occupancy_tokens,
         measured_input_tokens,
         compaction_manifest
       FROM latest
       WHERE rn = 1
       ORDER BY completed_at DESC
       LIMIT 20`,
    )
    .all(since)

  for (const row of rows) {
    const conversationId = row.conversation_id as ConversationId
    if (isBusy(conversationId)) continue
    if (attempted.has(row.request_id)) continue
    if (alreadyCompactedFor(row.compaction_manifest, row.request_id)) continue
    const idleFor = now - row.completed_at
    const ttl = (row.provider_cache_write_1h_tokens ?? 0) > 0 ? IDLE_1H_TTL_MS : IDLE_5M_TTL_MS
    if (idleFor < ttl) continue
    if (requestTokens(row) < IDLE_MIN_OCCUPANCY_TOKENS) continue
    return { conversationId, requestId: row.request_id }
  }
  return null
}

/** 执行一次闲时压缩扫描。开关关闭或正在更新时直接跳过。 */
export async function tickIdleCompaction(
  deps: IdleCompactionDeps,
  attempted: Set<string>,
): Promise<boolean> {
  if (deps.config.idleCompaction !== true) return false
  if (deps.canStart?.() === false) return false
  const now = deps.now ? deps.now() : Date.now()
  const hit = findIdleCompactionCandidate(deps.store, now, deps.isBusy, attempted)
  if (!hit) return false
  // 先登记本次请求号再发起，避免压缩失败或无可折叠内容时每个周期重复尝试同一条会话。
  attempted.add(hit.requestId)
  if (attempted.size > 500) {
    const oldest = attempted.values().next().value
    if (oldest) attempted.delete(oldest)
  }
  try {
    const res = await deps.compact(hit.conversationId)
    if (!res.ok) {
      // 会话恰好刚变为忙碌时退回登记，等本次运行结束后再按最新请求重新评估。
      attempted.delete(hit.requestId)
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
  }
}

/** 启动后台闲时压缩定时器，`unref()` 使其不阻止进程退出。 */
export function startIdleCompaction(
  deps: IdleCompactionDeps,
  tickMs = IDLE_COMPACTION_TICK_MS,
): { stop(): void } {
  const attempted = new Set<string>()
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void tickIdleCompaction(deps, attempted)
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
    },
  }
}
