/** 覆盖 cloud/charges.ts：多次重发、断流、子会话、其他会话、未结束轮次与非模型费用。 */
import { expect, test } from 'bun:test'
import {
  CLOUD_PROVIDER,
  type ConversationId,
  emptyBreakdown,
  emptyOmitted,
  type RunId,
} from '@qywork/core'
import {
  createConversation,
  createRun,
  finishRun,
  getRun,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  recordUsage,
  Store,
  settleProviderRequest,
  updateRunUsage,
  upsertWorkspace,
  usageTotals,
} from '@qywork/store'
import { conversationUsage } from './charges.ts'

test('收尾后迟到的实扣在收齐时回填，离线读取和导出沿用同一金额', async () => {
  const store = new Store({ path: ':memory:' })
  try {
    const workspaceId = upsertWorkspace(store, '/tmp/late', 'late').id
    const model = { workspaceId, provider: CLOUD_PROVIDER, model: 'm' }
    const conversationId = createConversation(store, model).id
    const run = createRun(store, {
      ...model,
      conversationId,
      userMessageId: null,
      messageIdUpperBound: null,
      clientRequestId: crypto.randomUUID(),
      contextSnapshot: [],
    })
    for (const turnIndex of [0, 1]) {
      const { id } = openProviderRequest(store, {
        runId: run.id,
        turnIndex,
        retryIndex: 0,
        model: 'm',
        providerName: CLOUD_PROVIDER,
        measuredInputTokens: 50,
        sentCategories: emptyBreakdown(),
        omittedCategories: emptyOmitted(),
        payloadHash: 's',
      })
      markProviderRequestSent(store, id)
      markProviderRequestHeaders(store, id, Date.now(), `rq_${turnIndex}`)
      settleProviderRequest(store, id, 'received', null)
      run.usage.turns.push({
        cloudAttemptId: id,
        turnIndex,
        input: 50,
        output: 1,
        cached: 0,
        cacheWrite: 0,
        reasoning: 0,
        source: 'provider',
        usageStatus: 'ok',
        costUsd: null,
        at: Date.now(),
      })
    }
    run.usage.currency = 'CREDIT'
    run.usage.inputTokens = 100
    updateRunUsage(store, run.id, run.usage)
    finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
    const entry = {
      ...model,
      conversationId,
      runId: run.id,
      inputTokens: 100,
      outputTokens: 2,
      currency: 'CREDIT' as const,
    }
    recordUsage(store, { ...entry, kind: 'run', cost: 0 })
    recordUsage(store, { ...entry, kind: 'media', cost: 0.1 })
    const rows = [{ id: 'rq_0', micro: 650001 }]
    const read = () =>
      conversationUsage(store, conversationId, {
        async call<T>() {
          return rows as T
        },
      })
    expect((await read()).cloud?.runs[run.id]).toBeUndefined()
    expect(getRun(store, run.id)?.usage.cost).toBe(0)
    rows.push({ id: 'rq_1', micro: 0 })
    expect((await read()).cloud?.runs[run.id]).toBe(0.650001)
    expect((await read()).totals.cost.CREDIT).toBe(0.750001)
    const saved = getRun(store, run.id)!.usage
    expect(saved.cost).toBe(0.650001)
    expect(saved.turns.map((t) => t.costUsd)).toEqual([0.650001, 0])
    expect(saved.inputTokens).toBe(100)
    const offline = await conversationUsage(store, conversationId, null)
    expect(offline.totals.cost.CREDIT).toBeCloseTo(0.750001, 6)
    expect(offline.entries).toHaveLength(2)
  } finally {
    store.close()
  }
})

test('会话金额只替换本会话与子会话的云端模型费用，断流重发分开结算', async () => {
  const store = new Store({ path: ':memory:' })
  try {
    const ws = upsertWorkspace(store, '/tmp/charges', 'charges')
    const model = { workspaceId: ws.id, provider: CLOUD_PROVIDER, model: 'm' }
    const parent = createConversation(store, model)
    const child = createConversation(store, {
      ...model,
      parentConversationId: parent.id,
      source: 'temp',
      sourceRef: 'build',
    })
    const other = createConversation(store, model)
    const start = (conversationId: ConversationId) =>
      createRun(store, {
        ...model,
        conversationId,
        userMessageId: null,
        messageIdUpperBound: null,
        clientRequestId: crypto.randomUUID(),
        contextSnapshot: [],
      })
    const send = (
      runId: RunId,
      retryIndex: number,
      cloudId: string | null,
      status: 'received' | 'uncertain' | 'rejected',
    ) => {
      const { id } = openProviderRequest(store, {
        runId,
        turnIndex: 0,
        retryIndex,
        model: 'm',
        providerName: CLOUD_PROVIDER,
        measuredInputTokens: 18,
        sentCategories: emptyBreakdown(),
        omittedCategories: emptyOmitted(),
        payloadHash: 'same',
      })
      markProviderRequestSent(store, id)
      if (cloudId) markProviderRequestHeaders(store, id, Date.now(), cloudId)
      settleProviderRequest(store, id, status, null)
      return id
    }
    const main = start(parent.id)
    const a = send(main.id, 0, 'rq_a', 'uncertain')
    const b = send(main.id, 1, null, 'uncertain')
    const c = send(main.id, 2, 'rq_c', 'rejected')
    const d = send(main.id, 3, 'rq_d', 'received')
    finishRun(store, main.id, { status: 'done', stopReason: 'completed' })
    const common = {
      ...model,
      conversationId: parent.id,
      runId: main.id,
      inputTokens: 0,
      outputTokens: 0,
      currency: 'CREDIT' as const,
    }
    recordUsage(store, { ...common, kind: 'run', cost: 0.4, inputTokens: 500 })
    recordUsage(store, { ...common, kind: 'media', cost: 0.00215 })
    recordUsage(store, { ...common, kind: 'summary', runId: null, currency: 'USD', cost: 0.1 })
    const sub = start(child.id)
    send(sub.id, 0, 'rq_e', 'received')
    finishRun(store, sub.id, { status: 'done', stopReason: 'completed' })
    recordUsage(store, {
      ...common,
      kind: 'run',
      runId: sub.id,
      conversationId: child.id,
      cost: 0.5,
    })
    send(start(other.id).id, 0, 'rq_other', 'received')
    const live = start(parent.id)
    const charged = send(live.id, 0, 'rq_live', 'received')
    const pending = send(live.id, 1, 'rq_late', 'received')
    const rows = [
      { id: 'rq_a', attempt: a, micro: 100000, estimated: true },
      { id: 'rq_b', attempt: b, micro: 200000, estimated: false },
      { id: 'rq_c', attempt: c, micro: 0 },
      { id: 'rq_d', attempt: d, micro: 400001 },
      { id: 'rq_e', micro: 510000 },
      { id: 'rq_live', micro: 90000 },
    ]
    const read = () =>
      conversationUsage(store, parent.id, {
        async call<T>(path: string, init?: RequestInit) {
          expect(path).toBe('/v1/requests/charges')
          const keys = JSON.parse(String(init?.body))
          expect(keys).toContain(b)
          expect(keys).not.toContain('rq_other')
          return [...rows, rows[0]] as T
        },
      })
    const result = await read()
    expect(result.totals.inputTokens).toBe(500)
    expect(result.totals.cost).toEqual({ CREDIT: 1.212151, USD: 0.1 })
    expect(result.cloud?.runs).toEqual({ [main.id]: 0.700001, [sub.id]: 0.51, [live.id]: 0.09 })
    expect(result.cloud?.requests).toMatchObject({ [a]: 0.1, [b]: 0.2, [c]: 0, [d]: 0.400001 })
    expect(result.cloud?.estimated).toEqual({ [main.id]: { [a]: true, [b]: false } })
    // 运行中只计已结算的请求，不把预扣当作实扣，也不写入已结束轮次的账本。
    expect(result.cloud?.requests[charged]).toBe(0.09)
    expect(result.cloud?.requests[pending]).toBeUndefined()
    rows.push({ id: 'rq_late', micro: 107640 })
    const updated = await read()
    expect(updated.cloud?.runs[live.id]).toBe(0.19764)
    expect(updated.totals).toEqual(result.totals)
    expect(getRun(store, live.id)?.usage.cost).toBe(0)
    expect(usageTotals(store, { conversationId: parent.id }).cost.CREDIT).toBeCloseTo(0.90215, 6)
    expect(
      (
        await conversationUsage(store, parent.id, {
          async call() {
            throw new Error('offline')
          },
        })
      ).cloud,
    ).toBeUndefined()
  } finally {
    store.close()
  }
})
