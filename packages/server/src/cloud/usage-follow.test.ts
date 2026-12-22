/** 覆盖本机服务轮末跟进、进程重开、最终账本与原请求、轮次、合计的同步。 */
import { expect, test } from 'bun:test'
import { CLOUD_REQUEST_ID_HEADER } from '@qywork/ai'
import {
  CLOUD_PROVIDER,
  emptyBreakdown,
  emptyOmitted,
  type RunUsage,
  USAGE_LOOKUP_MS,
} from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import {
  createConversation,
  createRun,
  finishRun,
  getRun,
  listProviderRequests,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  recordProviderRequestDiagnostic,
  recordUsage,
  Store,
  settleProviderRequest,
  updateRunUsage,
  upsertWorkspace,
  usageTotals,
} from '@qywork/store'
import { EventBus } from '../bus.ts'
import { watchCharges } from './charges.ts'

for (const mode of [
  '实报',
  '估算',
  '重开',
  '超时结算',
  '超时后延迟入账',
  '零扣费',
  '账本离线',
] as const) {
  test(`后台核对：${mode}，重发不覆盖同一编号下的前次尝试`, async () => {
    const store = new Store({ path: ':memory:' })
    const bus = new EventBus()
    const reads: string[][] = []
    const delayed = mode === '超时后延迟入账'
    const expired = delayed || mode === '超时结算' || mode === '账本离线'
    const estimated = delayed || mode === '估算' || mode === '超时结算'
    const micro = mode === '零扣费' ? 0 : 123456
    const gateway = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (new URL(req.url).pathname === '/v1/requests/charges') {
          reads.push((await req.json()) as string[])
          if (mode === '账本离线') return new Response(null, { status: 503 })
          if (delayed)
            return Response.json(
              reads.length === 1
                ? [{ id: 'rq_rejected', micro: 0 }]
                : [{ id: 'rq_current', micro, estimated: true }],
            )
          return Response.json([
            { id: 'rq_rejected', micro: 0 },
            { id: 'rq_current', micro },
          ])
        }
        if (
          req.headers.get(CLOUD_REQUEST_ID_HEADER) !== 'rq_current' ||
          new URL(req.url).pathname !== '/v1/responses/resp_current/usage'
        )
          return new Response(null, { status: 400 })
        if (estimated) return new Response(null, { status: 410 })
        const zero = mode === '零扣费'
        return Response.json({
          id: 'resp_current',
          usage: {
            input_tokens: zero ? 0 : 100,
            output_tokens: zero ? 0 : 5,
            input_tokens_details: { cached_tokens: zero ? 0 : 70 },
            output_tokens_details: { reasoning_tokens: zero ? 0 : 2 },
            total_tokens: zero ? 0 : 105,
          },
        })
      },
    })
    const origin = gateway.url.origin
    const config: QyConfig = {
      providers: {
        [CLOUD_PROVIDER]: {
          kind: 'openai_responses',
          baseUrl: origin,
          apiKey: 'fixture',
          models: {},
        },
      },
    }
    const ws = upsertWorkspace(store, '/tmp/follow', 'follow')
    const model = { provider: CLOUD_PROVIDER, model: 'm', workspaceId: ws.id }
    const cid = createConversation(store, model).id
    const run = createRun(store, {
      ...model,
      conversationId: cid,
      contextSnapshot: [],
      clientRequestId: 'a',
      userMessageId: null,
      messageIdUpperBound: null,
    })
    const finished = Promise.withResolvers<RunUsage>()
    let events = 0
    bus.subscribe({
      id: 'view',
      origin: 'desktop',
      conversations: null,
      send({ event }) {
        if (event.type === 'usage' && event.settlement && event.runId === run.id) {
          events++
          finished.resolve(event.usage)
        }
      },
    })
    let off = watchCharges(bus, store, config, origin)
    try {
      const at = Date.now() - (expired ? USAGE_LOOKUP_MS : 0)
      for (const retryIndex of [0, 1]) {
        const { id } = openProviderRequest(store, {
          runId: run.id,
          turnIndex: 0,
          retryIndex,
          model: 'm',
          providerName: CLOUD_PROVIDER,
          measuredInputTokens: 100,
          sentCategories: emptyBreakdown(),
          omittedCategories: emptyOmitted(),
          payloadHash: 'test',
        })
        markProviderRequestSent(store, id)
        markProviderRequestHeaders(store, id, at, retryIndex ? 'rq_current' : 'rq_rejected')
        settleProviderRequest(store, id, retryIndex ? 'received' : 'rejected', null)
        if (!retryIndex) continue
        store.db.query('UPDATE provider_requests SET completed_at = ? WHERE id = ?').run(at, id)
        recordProviderRequestDiagnostic(store, id, {
          usagePending: true,
          usageResponseId: 'resp_current',
        })
        run.usage.turns.push({
          at,
          turnIndex: 0,
          cloudAttemptId: id,
          input: 85,
          output: 8,
          reasoning: 0,
          cached: null,
          cacheWrite: null,
          costUsd: null,
          usageStatus: 'pending',
          source: 'estimated',
        })
      }
      run.usage.currency = 'CREDIT'
      updateRunUsage(store, run.id, run.usage)
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
      recordUsage(store, {
        ...model,
        kind: 'run',
        runId: run.id,
        conversationId: cid,
        inputTokens: 0,
        outputTokens: 0,
        cost: 0,
        currency: 'CREDIT',
      })
      if (mode === '重开') {
        off()
        off = watchCharges(bus, store, config, origin)
      } else
        for (let n = 0; n < 2; n++)
          bus.publish(
            {
              type: 'run.finished',
              runId: run.id,
              status: 'done',
              stopReason: 'completed',
              usage: run.usage,
              fileChanges: [],
            },
            cid,
          )
      const usage = await finished.promise
      const [first, last] = listProviderRequests(store, run.id)
      expect(first?.providerInputTokens).toBeNull()
      expect(last?.diagnostic?.usagePending).toBe(false)
      expect(last?.completedAt).toBe(at)
      expect(getRun(store, run.id)?.usage).toEqual(usage)
      expect(reads).toHaveLength(delayed ? 2 : 1)
      if (delayed) {
        expect(reads[1]).toEqual(['rq_current'])
        expect(usage.turns[0]?.chargeEstimated).toBe(true)
      }
      expect(events).toBe(1)
      expect(usageTotals(store).entries).toBe(1)
      if (mode === '账本离线') {
        expect(usage.turns[0]?.costUsd).toBeNull()
        expect(usage.turns[0]?.usageStatus).toBe('partial')
        return
      }
      expect(usage.cost).toBe(micro / 1e6)
      expect(usage.turns[0]?.costUsd).toBe(usage.cost)
      expect(
        store.db
          .query("SELECT cost FROM usage_ledger WHERE kind='run' AND run_id = ?")
          .values(run.id),
      ).toEqual([[usage.cost]])
      expect(last?.diagnostic?.usageEstimated === true).toBe(estimated)
      expect(last?.providerCachedTokens).toBe(estimated || !micro ? 0 : 70)
      expect(usageTotals(store).inputTokens).toBe(estimated ? 85 : micro ? 30 : 0)
      expect(usageTotals(store).outputTokens).toBe(estimated ? 8 : micro ? 5 : 0)
      off()
      off = watchCharges(bus, store, config, origin)
      await Bun.sleep(5)
      expect(reads).toHaveLength(delayed ? 2 : 1)
    } finally {
      off()
      store.close()
      await gateway.stop(true)
    }
  })
}
