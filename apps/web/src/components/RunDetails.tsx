import {
  CLOUD_PROVIDER,
  type ConversationId,
  type ConversationRunsResponse,
  type ConversationUsageResponse,
  type Run,
  type UsageTotals,
} from '@qywork/core'
import { createEffect, createMemo, createResource, Show } from 'solid-js'
import {
  ChargeState,
  onConversationUsage,
  readConversationUsage,
  settledUsage,
  usageKey,
} from '../lib/conversation-usage.ts'
import { currentTools } from '../lib/request-progress.ts'
import { createRefreshKey, loaded, suspendUntil } from '../lib/resource.ts'
import { sessionSignal } from '../lib/session.ts'
import { estimatedCharge } from '../lib/step-view.ts'
import { client, ledgerRevision, state, view } from '../lib/store/index.ts'
import { BrowseCard } from './run/BrowseCard.tsx'
import { CacheCard } from './run/CacheCard.tsx'
import { createRunMonitor } from './run/controller.ts'
import { LedgerLink, type RunListRow, RunsCard } from './run/RunsCard.tsx'
import { SessionCard } from './run/SessionCard.tsx'
import { TimingCard } from './run/TimingCard.tsx'
import { ToolsCard } from './run/ToolsCard.tsx'
import { TrendCard } from './run/TrendCard.tsx'
import { LoadState } from './settings/LoadState.tsx'

/**
 * 运行页：当前会话的费用、上下文与耗时。只做装配，各卡片在 `run/` 中，共用 `createRunMonitor` 的同一份状态。
 *
 * 只提供会话流无法提供的内容：跨轮次的合计、逐次请求的上下文构成与变化、单轮内逐次请求的明细。
 * 会话流每轮末尾的读数条已逐轮显示耗时、用量、命中率、金额与停止原因。
 *
 * 合计取自账本，不由 runs 相加得出：账本（`usage_ledger`）按会话 id 记录该会话产生的每一笔费用，
 * 包括手动画布生成与轮次之间的压缩摘要调用；由 runs 相加会遗漏这部分。
 *
 * 卡片分为两列：读数列（本会话、耗时、工具、轮次）与上下文列（趋势、缓存、浏览）。面板较宽时两列并排，各自伸展到面板底部；
 * 较窄时两列的卡片按 `order` 交错排为一列（`run.css` 的容器查询）。
 */
export default function RunDetails() {
  // 只合并同一会话的连续刷新；切换会话不等待。
  const scope = () => state.activeConversation as ConversationId | null
  const revision = () => `${ledgerRevision()}:${state.canvasUsageVersion}`
  const key = createRefreshKey(scope, revision)

  const active = createMemo(() => key().scope)
  const [runData, { refetch: refetchRuns }] = createResource(
    () => active() ?? '',
    async () => {
      const { scope, revision } = key()
      const data: ConversationRunsResponse = scope
        ? await client.api<ConversationRunsResponse>(`/api/conversations/${scope}/runs`)
        : { runs: [], childRuns: [], ledger: { totals: emptyTotals(), entries: [] } }
      return { ...data, scope, revision }
    },
  )
  const local = () => {
    const data = loaded(runData)
    return data?.scope === key().scope ? data : undefined
  }
  // 远程设备传输长会话时先显示已返回的轮次，再读取等待期间的最新版本。
  createEffect(() => {
    const data = local()
    if (data && !runData.loading && data.revision !== key().revision) void refetchRuns()
  })
  const chargeKey = createRefreshKey(scope, () => {
    const id = scope()
    return id ? usageKey(id) : ''
  })
  type Ledger = ConversationUsageResponse & { scope: string | null }
  const [ledger, { refetch: refetchLedger, mutate }] = createResource(
    chargeKey,
    async ({ scope }, { value }): Promise<Ledger> => {
      if (scope === null) return { scope, totals: emptyTotals(), entries: [] }
      const data = await readConversationUsage(scope)
      if (!data.cloud && scope === value?.scope && value.cloud)
        return { scope, ...data, cloud: value.cloud }
      return { scope, ...data }
    },
  )
  onConversationUsage(
    () => key().scope,
    (data) => {
      if (!ledger.loading) mutate({ ...data, scope: key().scope })
    },
  )
  suspendUntil(() => !runData.loading)
  // 请求切换、退避和工具结束不一定有新步骤或用量。只刷新监控数据，不随流式内容或计时重复查账。
  const monitorKey = createRefreshKey(scope, () => {
    const v = view()
    const req = v.request
    const running = currentTools(v).filter((t) => t.status === 'running').length
    return `${revision()}:${req?.requestId ?? ''}:${req?.phase === 'backoff'}:${running}`
  })
  const monitor = createRunMonitor(monitorKey)

  // 使用 `loaded()` 而不是 `data()`：后者出错时 `throw`，而本应用没有 `ErrorBoundary`。
  const bill = () => {
    const current = loaded(ledger)
    if (current?.scope !== key().scope) return local()?.ledger
    return ledger.loading ? (local()?.ledger ?? current) : current
  }
  const confirmed = () => {
    const current = loaded(ledger)
    return current?.scope === key().scope ? current.cloud : undefined
  }
  const settled = (run: Run): Run => {
    const usage = settledUsage(run.id, run.usage, confirmed())
    return usage && usage !== run.usage ? { ...run, usage } : run
  }
  const runs = createMemo(() => (local()?.runs ?? []).map(settled).reverse())
  const selectedRun = createMemo(() => {
    const q = monitor.selected()
    return q && runs().find((r) => r.id === q.runId)
  })
  const selectedEstimate = () => {
    const q = monitor.selected()
    const run = selectedRun()
    if (!q || !run) return null
    const usage = run.usage
    const turn = usage.turns.find((t) => t.cloudAttemptId === q.id)
    if (estimatedCharge(usage, q.id)) return true
    // 明细与账本独立刷新。只有实际回报过用量，才能说明未报告命中量的计费方式。
    if ((turn || run.provider === CLOUD_PROVIDER) && turn?.source !== 'provider') return null
    return false
  }
  /** 子会话的轮次：派发的子任务，费用计入当前会话。 */
  const childRuns = createMemo(() =>
    (local()?.childRuns ?? []).map((c) => ({ ...c, run: settled(c.run) })),
  )
  /**
   * 账本中不属于任何轮次的条目（手动压缩的摘要等）。轮次内的压缩请求是该轮的普通请求，
   * 显示在该轮的逐请求表中；带 runId 的账本行归属该轮，不单独成行。
   */
  const extras = createMemo(() =>
    (bill()?.entries ?? []).filter((e) => e.kind !== 'run' && e.runId === null),
  )

  /** 清单：本会话轮次、子会话轮次与不属于任何轮次的条目按时间倒序合并为一列。 */
  const rows = createMemo((): RunListRow[] =>
    [
      ...runs().map((r) => ({ at: r.createdAt, run: r, name: '', extra: null })),
      ...childRuns().map((c) => ({ at: c.run.createdAt, run: c.run, name: c.name, extra: null })),
      ...extras().map((e) => ({ at: e.occurredAt, run: null, name: '', extra: e })),
    ].sort((a, b) => b.at - a.at),
  )

  const [picked, setPicked] = sessionSignal<string | null>('qywork.runs.picked', null)

  const retry = () => {
    void refetchRuns()
    void refetchLedger()
  }

  return (
    <div class="run-panel">
      <div class="run-scroll">
        <Show
          when={local() && bill()}
          fallback={
            <div class="run-load">
              <LoadState error={runData.error ?? ledger.error} onRetry={retry} />
            </div>
          }
        >
          {/* 没有任何条目时留空：显示一排 0 会把「尚未开始」表达为「费用为零」。 */}
          <Show when={rows().length > 0}>
            <div class="run-grid">
              <div class="run-col run-col-side">
                <SessionCard
                  runs={[...runs(), ...childRuns().map((c) => c.run)]}
                  ledger={bill()!.totals}
                />
                <TimingCard monitor={monitor} />
                <ToolsCard tools={monitor.series()?.tools ?? []} />
                <ChargeState.Provider value={() => ledger.state}>
                  <RunsCard
                    rows={rows()}
                    charges={confirmed()?.requests}
                    revision={monitorKey().revision}
                    picked={picked()}
                    onPick={(id) => setPicked((cur) => (cur === id ? null : id))}
                  />
                </ChargeState.Provider>
              </div>
              <div class="run-col run-col-main">
                <TrendCard monitor={monitor} />
                <CacheCard
                  monitor={monitor}
                  platform={selectedRun()?.provider === CLOUD_PROVIDER}
                  estimated={selectedEstimate()}
                />
                <BrowseCard monitor={monitor} />
              </div>
            </div>
          </Show>
        </Show>
      </div>
      <LedgerLink revision={chargeKey().revision} />
    </div>
  )
}

/** 没有活动会话时的空合计。返回空合计而不是跳过获取，使界面结构保持不变。 */
function emptyTotals(): UsageTotals {
  return {
    entries: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: 0,
    cost: {},
  }
}
