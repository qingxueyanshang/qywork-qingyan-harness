/**
 * 覆盖 `run/series.ts`（请求序列的整段与增量读取）与 `run/model.ts`（趋势图的列、压缩标记、未命中合计、耗时构成）。
 *
 * 锁定的失败形状：运行中每完成一次请求只读取新增部分，进行中的请求在结束后重新读取；
 * 请求数远多于图宽时，渲染的列数不超过宽度能容纳的数量。
 */
import { describe, expect, test } from 'bun:test'
import type {
  ConversationId,
  MonitorCompaction,
  MonitorRequest,
  MonitorRequestDetail,
  ProviderRequestId,
  ProviderRequestStatus,
} from '@qywork/core'
import { emptyBreakdown } from '@qywork/core'
import { ApiError } from '../../lib/client.ts'
import {
  cacheColumn,
  columnOf,
  columnsFor,
  compactionMarks,
  deltaOf,
  hitRateOf,
  missTotals,
  pickedIndex,
  timingTotals,
} from './model.ts'
import { readSeries, settledTail } from './series.ts'

const CV = 'cv_1' as ConversationId

function req(n: number, status: ProviderRequestStatus = 'received'): MonitorRequest {
  return {
    id: `pr_${String(n).padStart(3, '0')}` as ProviderRequestId,
    runId: 'rn_1' as MonitorRequest['runId'],
    turnIndex: n,
    retryIndex: 0,
    status,
    createdAt: 1_000 * n,
    breakdown: { ...emptyBreakdown(), historyMessages: 100 * n },
    estimated: false,
    compactAt: 160_000,
    cacheMiss: null,
  }
}

function detail(id: ProviderRequestId, toolMs: number | null = null): MonitorRequestDetail {
  return {
    id,
    sentAt: 0,
    headersAt: 100,
    waitingSince: null,
    contentWaitMs: 0,
    toolArgumentMs: 0,
    firstContentAt: 400,
    completedAt: 1_000,
    usage: null,
    omitted: { historyOriginal: 0, intermediateOriginal: 0 },
    toolMs,
    retryWaitMs: null,
    cost: null,
  }
}

test('已接收的请求仍有待核对用量时，增量刷新从该请求开始', () => {
  const first = req(1)
  const pending = { ...req(2), usagePending: true as const }
  expect(settledTail([first, pending, req(3), req(4)])).toBe(first)
  expect(settledTail([pending, req(3)])).toBeNull()
})

function compaction(createdAt: number): MonitorCompaction {
  return {
    createdAt,
    trigger: 'automatic',
    summarized: true,
    occupancy: 9_000,
    occupancyAfter: 2_000,
  }
}

/** 模拟服务端：按 `after` 截取，与 `/requests`、`/request-details` 的约定相同。 */
function server(requests: MonitorRequest[], compactions: MonitorCompaction[]) {
  const calls: string[] = []
  const api = async <T>(path: string): Promise<T> => {
    calls.push(path)
    const after = /after=([^&]+)/.exec(path)?.[1] ?? null
    const start = after === null ? 0 : requests.findIndex((r) => r.id === after) + 1
    if (after !== null && start === 0) throw new ApiError(422, path, '')
    const since = start > 0 ? requests[start - 1]!.createdAt : null
    const rows = requests.slice(start)
    if (path.includes('/request-details')) {
      return { details: rows.map((r) => detail(r.id)) } as T
    }
    return {
      requests: rows,
      compactions: compactions.filter((c) => since === null || c.createdAt > since),
      tools: [{ toolName: 'read_file', calls: requests.length, durationMs: 0 }],
      compactionMs: 50,
    } as T
  }
  return { api, calls }
}

describe('请求序列', () => {
  test('同一会话内只读取最后一条已结束请求之后的部分，进行中的请求重新读取并替换', async () => {
    const rows = [req(1), req(2), req(3, 'in_flight')]
    const { api, calls } = server(rows, [compaction(1_500)])
    const first = await readSeries(api, CV, null)
    expect(first.requests.map((r) => r.status)).toEqual(['received', 'received', 'in_flight'])

    // 第 3 次请求结束，第 4 次请求发出，其间压缩一次。
    rows[2] = req(3)
    rows.push(req(4, 'in_flight'))
    const s = server(rows, [compaction(1_500), compaction(3_500)])
    const next = await readSeries(s.api, CV, first)
    expect(s.calls.every((p) => p.includes('after=pr_002'))).toBe(true)
    expect(next.requests.map((r) => `${r.id}:${r.status}`)).toEqual([
      'pr_001:received',
      'pr_002:received',
      'pr_003:received',
      'pr_004:in_flight',
    ])
    expect(next.compactions.map((c) => c.createdAt)).toEqual([1_500, 3_500])
    expect([...next.details.keys()]).toEqual(next.requests.map((r) => r.id))
    expect(next.tools[0]!.calls).toBe(4)
    expect(calls).toHaveLength(2)
  })

  test('请求结束后工具才完成，下一次增量读取更新工具耗时而不重复计算请求', async () => {
    const rows = [req(1), req(2)]
    const first = await readSeries(server(rows, []).api, CV, null)
    const second = server([...rows, req(3, 'in_flight')], [])
    const next = await readSeries(
      async <T>(path: string) => {
        const data = await second.api<T>(path)
        if (path.includes('/request-details'))
          (data as { details: MonitorRequestDetail[] }).details[0]!.toolMs = 3_000
        return data
      },
      CV,
      first,
    )
    expect(second.calls.every((p) => p.includes('after=pr_001'))).toBe(true)
    expect(next.requests.map((r) => String(r.id))).toEqual(['pr_001', 'pr_002', 'pr_003'])
    expect(next.details.get(rows[1]!.id)?.toolMs).toBe(3_000)
  })

  test('切换会话时整段读取', async () => {
    const { api } = server([req(1)], [])
    const first = await readSeries(api, CV, null)
    const s = server([req(7)], [])
    const other = await readSeries(s.api, 'cv_2' as ConversationId, first)
    expect(s.calls.some((p) => p.includes('after='))).toBe(false)
    expect(other.requests.map((r) => String(r.id))).toEqual(['pr_007'])
  })

  test('服务端拒绝增量起点时整段读取，本地序列整体替换', async () => {
    const { api } = server([req(1), req(2)], [])
    const first = await readSeries(api, CV, null)
    // 回退删除了第 2 次请求之后又产生了新的请求。
    const s = server([req(1), req(5)], [])
    const next = await readSeries(s.api, CV, first)
    expect(next.requests.map((r) => String(r.id))).toEqual(['pr_001', 'pr_005'])
  })

  test('增量起点是第一条未结束请求之前的那一条', () => {
    expect(settledTail([req(1), req(2, 'in_flight'), req(3)])?.id).toBe(
      'pr_001' as ProviderRequestId,
    )
    expect(settledTail([req(1, 'pending')])).toBeNull()
    expect(settledTail([req(1), req(2, 'rejected')])?.id).toBe('pr_002' as ProviderRequestId)
  })
})

describe('趋势图与耗时', () => {
  test('请求多于可容纳的列数时相邻请求合为一列，列数不超过上限且覆盖全部请求', () => {
    const cols = columnsFor(1_000, 120)
    expect(cols.length).toBeLessThanOrEqual(120)
    expect(cols[0]!.first).toBe(0)
    expect(cols.at(-1)!.index).toBe(999)
    for (let i = 1; i < cols.length; i++) expect(cols[i]!.first).toBe(cols[i - 1]!.index + 1)
    expect(columnOf(cols, 999)).toBe(cols.length - 1)
    expect(columnsFor(5, 120).map((c) => c.index)).toEqual([0, 1, 2, 3, 4])
  })

  test('压缩标在其后第一次请求上，旧记录不给回收量，其后没有请求的记录不标', () => {
    const marks = compactionMarks(
      [req(1), req(2), req(3)],
      [compaction(1_500), { ...compaction(2_000), occupancyAfter: null }, compaction(9_000)],
    )
    expect(marks).toEqual([
      { index: 1, reclaimed: 7_000 },
      { index: 1, reclaimed: null },
    ])
  })

  test('未命中按原因合计，六类都在结果中，没有归因的请求不计入', () => {
    const miss = (newContent: number, cacheExpiry: number) => ({
      newContent,
      compaction: 0,
      modelSwitch: 0,
      toolChange: 0,
      cacheExpiry,
      other: 0,
    })
    expect(
      missTotals([
        { ...req(1), cacheMiss: miss(300, 0) },
        { ...req(2), cacheMiss: miss(100, 400) },
        req(3),
      ]),
    ).toEqual({
      newContent: 400,
      compaction: 0,
      modelSwitch: 0,
      toolChange: 0,
      cacheExpiry: 400,
      other: 0,
    })
  })

  test('合并的列按其中各次请求之和计算缓存构成，未回报命中量的请求不计入', () => {
    const rows = [req(1), req(2), req(3)]
    const usage = (input: number, cached: number | null, cacheWrite: number | null) => ({
      input,
      output: 1,
      cached,
      cacheWrite,
      cacheWrite1h: null,
    })
    const details = new Map([
      [rows[0]!.id, { ...detail(rows[0]!.id), usage: usage(100, 900, 0) }],
      [rows[1]!.id, { ...detail(rows[1]!.id), usage: usage(800, 0, 200) }],
      [rows[2]!.id, { ...detail(rows[2]!.id), usage: usage(50, null, null) }],
    ])
    expect(cacheColumn(rows, details, { first: 0, index: 2 })).toEqual({
      read: 900,
      uncached: 900,
      write: 200,
    })
    expect(cacheColumn(rows, details, { first: 2, index: 2 })).toBeNull()
    const row = details.get(rows[1]!.id)!
    expect(hitRateOf(row)).toBe(0)
    const missing: MonitorRequestDetail = {
      ...row,
      usage: { ...row.usage, cacheReadMissing: true },
    }
    expect(hitRateOf(missing)).toBeNull()
    expect(cacheColumn(rows, new Map([[row.id, missing]]), { first: 1, index: 1 })).toBeNull()
  })

  test('耗时：首笔在途时按当前请求计时，静默段转为等待；结束后不重复累加', () => {
    const row = req(1, 'in_flight')
    const open = {
      ...detail(row.id),
      sentAt: 0,
      headersAt: null,
      firstContentAt: null,
      completedAt: null,
    }
    const details = new Map([[row.id, open]])
    const current = {
      requestId: row.id,
      backoffUntil: null,
      sentAt: 0,
      headersAt: 5966,
      waitingSince: null,
      firstContentAt: 16044,
      lastContentAt: 88867,
      lastContentKind: 'thinking' as const,
      contentWaitMs: 0,
      toolArgumentMs: 0,
    }
    const during = { request: current, now: 338000 }
    expect(timingTotals([row], details, 0, during)).toEqual({
      request: 5966,
      wait: 259211,
      output: 72823,
      tools: 0,
      retry: 0,
      compaction: 0,
    })
    expect(
      timingTotals([row], details, 0, {
        request: { ...current, requestId: 'pr_other' },
        now: 338000,
      }).wait,
    ).toBe(0)
    const before = { ...current, firstContentAt: null, lastContentAt: null, lastContentKind: null }
    expect(
      timingTotals([row], details, 0, { request: { ...before, headersAt: null }, now: 5000 })
        .request,
    ).toBe(5000)
    expect(timingTotals([row], details, 0, { request: before, now: 9000 }).wait).toBe(3034)
    const done = {
      ...open,
      ...current,
      completedAt: 359066,
      contentWaitMs: 269747,
      toolArgumentMs: 452,
      toolMs: 25,
    }
    expect(timingTotals([req(1)], new Map([[row.id, done]]), 0, during)).toEqual({
      request: 5966,
      wait: 279825,
      output: 72823,
      tools: 477,
      retry: 0,
      compaction: 0,
    })
  })

  test('耗时：收包期间已有保活头仍是发送，重试中只计已等待的部分', () => {
    const row = req(1, 'in_flight')
    const d = { ...detail(row.id), completedAt: null, firstContentAt: null }
    const current = {
      requestId: row.id,
      backoffUntil: null,
      headersAt: 100,
      waitingSince: null,
      transfer: { stage: 'received' as const, waitingSince: null },
      firstContentAt: null,
      lastContentAt: null,
      lastContentKind: null,
      contentWaitMs: 0,
      toolArgumentMs: 0,
    }
    const t = timingTotals([row], new Map([[row.id, d]]), 0, { request: current, now: 3500 })
    expect(t).toMatchObject({ request: 3500, wait: 0 })
    const backoff = { ...current, phase: 'backoff' as const, backoffUntil: 8000, backoffAt: 2000 }
    const retry = (now: number) =>
      timingTotals([req(1, 'rejected')], new Map([[row.id, detail(row.id)]]), 0, {
        request: backoff,
        now,
      })
    expect(retry(4500).retry).toBe(3500)
    expect(retry(12000).retry).toBe(7000)
  })

  test('耗时：执行中的并行工具取最长一次，累加前一波次，不重复计入账本中的时长', () => {
    const row = req(1)
    const details = new Map([[row.id, detail(row.id, 3500)]])
    const base = { kind: 'tool' as const, text: '', batchId: row.id }
    const tools = [
      { ...base, id: 'a', waveIndex: 0, durationMs: 2000 },
      { ...base, id: 'b', waveIndex: 1, toolStartedAt: 3000, status: 'running' as const },
      { ...base, id: 'c', waveIndex: 1, durationMs: 1500 },
    ]
    expect(timingTotals([row], details, 0, { request: null, tools, now: 6000 }).tools).toBe(5000)
    expect(timingTotals([row], details, 0, { request: null, tools, now: 3200 }).tools).toBe(3500)
    expect(
      timingTotals([row], details, 0, {
        request: null,
        tools: tools.map((t) => ({ ...t, batchId: 'other' })),
        now: 6000,
      }).tools,
    ).toBe(3500)
  })

  test('耗时：没有进度的记录按响应头分段；首段缺失时等到结束，未完成的请求不计', () => {
    const rows = [req(1), req(2), req(3)]
    const t = timingTotals(
      rows,
      new Map([
        [rows[0]!.id, detail(rows[0]!.id, 700)],
        [rows[1]!.id, { ...detail(rows[1]!.id), firstContentAt: null }],
        [rows[2]!.id, { ...detail(rows[2]!.id), completedAt: null }],
      ]),
      250,
    )
    expect(t).toEqual({
      request: 200,
      wait: 300 + 900,
      output: 600,
      retry: 0,
      tools: 700,
      compaction: 250,
    })
  })

  test('耗时：转发优先于保活响应头，停顿和工具调用从输出扣除，合计不变', () => {
    const row = req(1)
    const d = {
      ...detail(row.id, 7_000),
      headersAt: 5_000,
      waitingSince: 20_000,
      firstContentAt: 60_000,
      contentWaitMs: 35_000,
      toolArgumentMs: 4_000,
      completedAt: 105_000,
    }
    const t = timingTotals([row], new Map([[row.id, d]]), 2_000)
    expect(t).toEqual({
      request: 20_000,
      wait: 75_000,
      output: 6_000,
      tools: 11_000,
      retry: 0,
      compaction: 2_000,
    })
    expect(Object.values(t).reduce((sum, n) => sum + n, 0)).toBe(114_000)
  })

  test('耗时：进度晚于首段或无分界时，不虚构等待；时钟回拨不会产生负值', () => {
    const row = req(1)
    for (const waitingSince of [null, 600]) {
      const d = { ...detail(row.id), headersAt: null, waitingSince }
      expect(timingTotals([row], new Map([[row.id, d]]), 0)).toMatchObject({
        request: 400,
        wait: 0,
        output: 600,
      })
      expect(timingTotals([row], new Map([[row.id, { ...d, completedAt: -1 }]]), 0)).toMatchObject({
        request: 0,
        wait: 0,
        output: 0,
      })
    }
  })

  test('耗时：未取得结果的请求整段与重发前的退避计为失败与重试，不计入等待与输出', () => {
    const rows = [req(1, 'rejected'), req(2, 'uncertain'), req(3)]
    const t = timingTotals(
      rows,
      new Map([
        [rows[0]!.id, detail(rows[0]!.id)],
        [rows[1]!.id, { ...detail(rows[1]!.id), firstContentAt: null, retryWaitMs: 4_000 }],
        [rows[2]!.id, { ...detail(rows[2]!.id), retryWaitMs: 8_000 }],
      ]),
      0,
    )
    expect(t).toEqual({
      request: 100,
      wait: 300,
      output: 600,
      retry: 1_000 + 4_000 + 1_000 + 8_000,
      tools: 0,
      compaction: 0,
    })
  })

  test('增量为相对上一次请求的变化，没有上一次时为本次的值', () => {
    expect(deltaOf(req(3).breakdown, req(2).breakdown).historyMessages).toBe(100)
    expect(deltaOf(req(3).breakdown, null).historyMessages).toBe(300)
  })

  test('点选的请求不在序列中时选中最后一次请求', () => {
    const rows = [req(1), req(2)]
    expect(pickedIndex(rows, 'pr_001' as ProviderRequestId)).toBe(0)
    expect(pickedIndex(rows, 'pr_009' as ProviderRequestId)).toBe(1)
    expect(pickedIndex(rows, null)).toBe(1)
  })
})
