/**
 * 运行面板图形的数据计算：趋势图的列、纵轴上限、压缩标记、未命中归因合计、相邻请求的分组差，以及耗时构成。
 * 纯函数，不读取界面状态。
 */

import type {
  CacheMissCause,
  ContextBreakdown,
  ContextGroup,
  MonitorCompaction,
  MonitorRequest,
  MonitorRequestDetail,
  ProviderRequestId,
} from '@qywork/core'
import { batchToolDuration, CONTEXT_GROUPS, contentTiming } from '@qywork/core'
import { waitingStart } from '../../lib/request-progress.ts'
import type { RequestProjection, TranscriptItem } from '../../lib/store/state.ts'

/** 已结束但没有取得结果的请求。 */
export function failedRequest(r: MonitorRequest): boolean {
  return r.status === 'rejected' || r.status === 'uncertain'
}

/** 尚未结束的请求。 */
export function liveRequest(r: MonitorRequest): boolean {
  return r.status === 'pending' || r.status === 'in_flight'
}

export function breakdownTotal(b: ContextBreakdown): number {
  let n = 0
  for (const g of CONTEXT_GROUPS) n += b[g]
  return n
}

/**
 * 趋势图的一列。请求数超过可容纳的列数时，相邻的若干次请求合为一列，
 * 该列显示其中最后一次请求（`index`），`first` 是该列第一次请求的下标。
 * 渲染的列数因此不超过 `slots`，与会话的请求数无关。
 */
export interface Column {
  index: number
  first: number
}

export function columnsFor(count: number, slots: number): Column[] {
  if (count === 0 || slots <= 0) return []
  const size = Math.ceil(count / Math.max(1, Math.floor(slots)))
  const out: Column[] = []
  for (let first = 0; first < count; first += size) {
    out.push({ first, index: Math.min(count, first + size) - 1 })
  }
  return out
}

/** 包含下标 `index` 的列；没有列时为 -1。 */
export function columnOf(columns: readonly Column[], index: number): number {
  return columns.findIndex((c) => c.first <= index && index <= c.index)
}

/** 全量模式的纵轴上限：各次请求占用与触发线中的最大值，取整到便于读刻度的数值。 */
export function totalScale(requests: readonly MonitorRequest[]): number {
  let max = 0
  for (const r of requests) max = Math.max(max, breakdownTotal(r.breakdown), r.compactAt ?? 0)
  return niceCeil(max)
}

/** 向上取整到 1、2、5 乘以 10 的幂。0 取 1，避免除以 0。 */
export function niceCeil(n: number): number {
  if (n <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(n))
  for (const m of [1, 2, 5, 10]) if (m * p >= n) return m * p
  return 10 * p
}

/** 两次请求之间各分组的变化量。没有上一次请求时为本次的值。 */
export function deltaOf(cur: ContextBreakdown, prev: ContextBreakdown | null): ContextBreakdown {
  const out = { ...cur }
  if (!prev) return out
  for (const g of CONTEXT_GROUPS) out[g] = cur[g] - prev[g]
  return out
}

/** 增量模式下一列的正向合计与负向合计（负值以正数返回）。 */
export function deltaExtent(d: ContextBreakdown): { up: number; down: number } {
  let up = 0
  let down = 0
  for (const g of CONTEXT_GROUPS) {
    if (d[g] > 0) up += d[g]
    else down -= d[g]
  }
  return { up, down }
}

/**
 * 压缩标记。每条改写了 manifest 的压缩记录标在其后第一次请求上（创建时刻不早于该记录），
 * 与缓存未命中归因确定压缩位置的判据相同。`reclaimed` 是压缩前后占用之差；旧记录缺少任一项时为 null，不显示数值。
 * 其后还没有请求的记录不标。
 */
export interface CompactionMark {
  index: number
  reclaimed: number | null
}

export function compactionMarks(
  requests: readonly MonitorRequest[],
  compactions: readonly MonitorCompaction[],
): CompactionMark[] {
  const out: CompactionMark[] = []
  for (const c of compactions) {
    const index = requests.findIndex((r) => r.createdAt >= c.createdAt)
    if (index === -1) continue
    out.push({
      index,
      reclaimed:
        c.occupancy === null || c.occupancyAfter === null
          ? null
          : Math.max(0, c.occupancy - c.occupancyAfter),
    })
  }
  return out
}

/** 未命中各类的名称。键与 `CacheMissCause` 一一对应，用词与方案中的分类名称一致。 */
export const MISS_LABEL: Record<CacheMissCause, string> = {
  newContent: '新增内容',
  compaction: '压缩',
  modelSwitch: '切换模型',
  toolChange: '工具变化',
  cacheExpiry: '缓存过期',
  other: '其他',
}

/** 未命中的六类，固定顺序。列表中的行集与行序不随数据变化，零值也显示。 */
export const MISS_CAUSES: readonly CacheMissCause[] = [
  'newContent',
  'compaction',
  'modelSwitch',
  'toolChange',
  'cacheExpiry',
  'other',
]

/** 全部请求的未命中按原因合计（token）。没有归因的请求不计入。 */
export function missTotals(requests: readonly MonitorRequest[]): Record<CacheMissCause, number> {
  const out = Object.fromEntries(MISS_CAUSES.map((c) => [c, 0])) as Record<CacheMissCause, number>
  for (const r of requests) {
    if (r.usagePending || !r.cacheMiss) continue
    for (const c of MISS_CAUSES) out[c] += r.cacheMiss[c]
  }
  return out
}

/**
 * 一列的缓存构成：命中、未命中、写入的 token 合计。合并的列取其中各次请求之和，不取最后一次：
 * 只取最后一次时，列内其他请求的整段未命中不会显示。列内没有任何用量回报，或上游未回报命中量时为 null。
 */
export interface CacheColumn {
  read: number
  uncached: number
  write: number
}

export function cacheColumn(
  requests: readonly MonitorRequest[],
  details: ReadonlyMap<ProviderRequestId, MonitorRequestDetail>,
  c: Column,
): CacheColumn | null {
  let found = false
  const out: CacheColumn = { read: 0, uncached: 0, write: 0 }
  for (let i = c.first; i <= c.index; i++) {
    if (requests[i]!.usagePending) continue
    const u = details.get(requests[i]!.id)?.usage
    if (!u || u.cached === null || u.cacheReadMissing) continue
    found = true
    out.read += u.cached
    out.uncached += u.input
    out.write += u.cacheWrite ?? 0
  }
  return found ? out : null
}

/** 一次请求的命中率（命中 ÷ 输入总量）；没有用量或未回报命中量时为 null。 */
export function hitRateOf(d: MonitorRequestDetail | undefined, platform = false): number | null {
  const u = d?.usage
  if (!u || u.cached === null || u.cacheReadMissing) return null
  // 平台仅交付已有工具时没有新推理，本次没有可显示的命中率。
  if (platform && u.input === 0 && u.cached === 0 && u.cacheWrite === 0 && u.output === 0)
    return null
  const total = u.input + u.cached + (u.cacheWrite ?? 0)
  return total > 0 ? u.cached / total : u.cached === 0 ? 0 : null
}

/**
 * 耗时构成（毫秒）。在途请求按同一请求号的实时投影拆分；失败的往返与重试等待单独统计。
 * 与状态栏一致：按云端发起模型请求的通知分段，没有通知时取响应头；两者都没有则保持请求阶段。
 * 首段到达后，等待下一段和接收工具调用参数的时长分别归入等待和工具，不重复计入输出。
 */
export interface TimingTotals {
  request: number
  wait: number
  output: number
  retry: number
  tools: number
  compaction: number
}

export function timingTotals(
  requests: readonly MonitorRequest[],
  details: ReadonlyMap<ProviderRequestId, MonitorRequestDetail>,
  compactionMs: number,
  live?: {
    request: Pick<
      RequestProjection,
      | 'requestId'
      | 'transfer'
      | 'backoffAt'
      | 'backoffUntil'
      | 'headersAt'
      | 'waitingSince'
      | 'firstContentAt'
      | 'lastContentAt'
      | 'lastContentKind'
      | 'contentWaitMs'
      | 'toolArgumentMs'
    > | null
    tools?: readonly TranscriptItem[]
    now: number
  },
): TimingTotals {
  const t: TimingTotals = {
    request: 0,
    wait: 0,
    output: 0,
    retry: 0,
    tools: 0,
    compaction: compactionMs,
  }
  for (const r of requests) {
    const d = details.get(r.id)
    if (!d) continue
    const batch = live?.tools
    // 同一批次的已完成调用可能已在账本中，不能再加一遍。
    let toolMs = d.toolMs ?? 0
    if (batch?.[0]?.batchId === r.id && live) {
      const now = live.now
      const elapsed = batchToolDuration(
        batch.flatMap((item) => {
          if (item.waveIndex === undefined) return []
          const durationMs =
            item.status === 'running' && item.toolStartedAt !== undefined
              ? Math.max(0, now - item.toolStartedAt)
              : item.durationMs
          return durationMs === undefined ? [] : [{ waveIndex: item.waveIndex, durationMs }]
        }),
      )
      toolMs = Math.max(toolMs, elapsed)
    }
    t.tools += toolMs
    t.retry += d.retryWaitMs ?? 0
    if (d.sentAt === null) continue
    const req = live?.request?.requestId === r.id ? live.request : null
    // 下一笔发出后，退避由新请求的 retryWaitMs 接管。
    if (
      req?.backoffAt !== undefined &&
      req.backoffUntil !== null &&
      live &&
      r === requests.at(-1)
    ) {
      const start = Math.max(req.backoffAt, d.completedAt ?? req.backoffAt)
      t.retry += Math.max(0, Math.min(live.now, req.backoffUntil) - start)
    }
    const current = d.completedAt === null && liveRequest(r) ? req : null
    const until = d.completedAt ?? (current ? (current.backoffAt ?? live?.now) : undefined)
    if (until === undefined) continue
    const end = Math.max(d.sentAt, until)
    if (failedRequest(r) || current?.backoffAt !== undefined) {
      t.retry += end - d.sentAt
      continue
    }
    // 进度和内容来自不同连接。迟到的读数不能越过首段或请求结束时刻。
    const first = Math.max(
      d.sentAt,
      Math.min(end, d.firstContentAt ?? current?.firstContentAt ?? end),
    )
    const boundary = current
      ? waitingStart({ ...current, headersAt: current.headersAt ?? d.headersAt })
      : d.headersAt
    const since = Math.max(d.sentAt, Math.min(first, d.waitingSince ?? boundary ?? first))
    const spans = current ? contentTiming(current, end) : d
    const pauses = Math.min(end - first, spans.contentWaitMs)
    const args = Math.min(end - first - pauses, spans.toolArgumentMs)
    t.request += since - d.sentAt
    t.wait += first - since + pauses
    t.output += end - first - pauses - args
    t.tools += args
  }
  return t
}

/** 选中的请求：用户点选的请求，没有点选或点选的请求已不在序列中时为最后一次请求。 */
export function pickedIndex(
  requests: readonly MonitorRequest[],
  picked: ProviderRequestId | null,
): number {
  if (picked !== null) {
    const i = requests.findIndex((r) => r.id === picked)
    if (i !== -1) return i
  }
  return requests.length - 1
}

/** 分组在列表与图例中的排列：与 `CONTEXT_GROUPS` 相同。趋势柱自下而上按相反顺序堆叠，使相对稳定的信封部分位于底部。 */
export const STACK_ORDER: readonly ContextGroup[] = [...CONTEXT_GROUPS].reverse()
