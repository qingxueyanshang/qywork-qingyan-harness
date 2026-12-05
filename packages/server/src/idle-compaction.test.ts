import { describe, expect, test } from 'bun:test'
import { type ConversationId, emptyBreakdown, emptyOmitted } from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import {
  createConversation,
  createRun,
  openProviderRequest,
  Store,
  setCompactionManifest,
  settleProviderRequest,
  upsertWorkspace,
} from '@qywork/store'
import {
  IDLE_1H_TTL_MS,
  IDLE_5M_TTL_MS,
  IDLE_MIN_OCCUPANCY_TOKENS,
  tickIdleCompaction,
} from './idle-compaction.ts'

const baseConfig = (): QyConfig => ({ providers: {} })

function seedConversation(opts: {
  store: Store
  completedAt: number
  inputTokens: number
  cacheWrite1h?: number
  compactedSameRequest?: boolean
}) {
  const ws = upsertWorkspace(opts.store, '/tmp/idle-test', 'idle-test')
  const conv = createConversation(opts.store, {
    workspaceId: ws.id,
    title: '闲时测试',
    provider: 'p',
    model: 'm',
    mode: 'auto',
  })
  const run = createRun(opts.store, {
    conversationId: conv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    clientRequestId: `req:${crypto.randomUUID()}`,
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const { id: reqId } = openProviderRequest(opts.store, {
    runId: run.id,
    turnIndex: 0,
    retryIndex: 0,
    purpose: 'turn',
    providerName: 'p',
    providerKind: 'anthropic_messages',
    model: 'm',
    measuredInputTokens: opts.inputTokens,
    occupancyTokens: opts.inputTokens,
    requestBytes: 100_000,
    payloadHash: 'hash',
    cacheRouteFingerprint: 'route',
    sentCategories: emptyBreakdown(),
    omittedCategories: emptyOmitted(),
  })
  settleProviderRequest(opts.store, reqId, 'received', {
    inputTokens: opts.inputTokens,
    outputTokens: 100,
    cachedTokens: 0,
    cacheWriteTokens: opts.cacheWrite1h ?? 0,
    ...(opts.cacheWrite1h !== undefined ? { cacheWrite1hTokens: opts.cacheWrite1h } : {}),
  })
  opts.store.db
    .query('UPDATE provider_requests SET completed_at = ? WHERE id = ?')
    .run(opts.completedAt, reqId)

  if (opts.compactedSameRequest) {
    setCompactionManifest(opts.store, conv.id, {
      revision: 1,
      createdAt: opts.completedAt + 1000,
      compactedMessageCount: 2,
      summaries: [],
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: {
        total: 10_000,
        measured: 10_000,
        model: 'm',
        basedOnProviderRequestId: reqId,
      },
    })
  }
  return { conv, reqId }
}

describe('后台闲时压缩调度', () => {
  test('开关默认关闭时不触发', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS + 10_000,
    })
    const called: ConversationId[] = []
    const fired = await tickIdleCompaction(
      {
        store,
        config: baseConfig(),
        isBusy: () => false,
        compact: async (id) => {
          called.push(id)
          return { ok: true }
        },
        now: () => now,
      },
      new Set(),
    )
    expect(fired).toBe(false)
    expect(called).toEqual([])
    store.close()
  })

  test('开启后：5 分钟档超闲置阈值且占用达门槛时触发一次，同一请求不重复触发', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    const { conv } = seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 5_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS + 20_000,
    })
    const called: ConversationId[] = []
    const attempted = new Set<string>()
    const deps = {
      store,
      config: { ...baseConfig(), idleCompaction: true },
      isBusy: () => false,
      compact: async (id: ConversationId) => {
        called.push(id)
        return { ok: true as const }
      },
      now: () => now,
    }
    expect(await tickIdleCompaction(deps, attempted)).toBe(true)
    expect(called).toEqual([conv.id])
    // 同一请求已被登记，下一个周期不再重复触发
    expect(await tickIdleCompaction(deps, attempted)).toBe(false)
    expect(called).toEqual([conv.id])
    store.close()
  })

  test('1 小时缓存档未满 65 分钟不触发，满 65 分钟后触发', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    const { conv } = seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 60_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS + 20_000,
      cacheWrite1h: 50_000,
    })
    const called: ConversationId[] = []
    const attempted = new Set<string>()
    expect(
      await tickIdleCompaction(
        {
          store,
          config: { ...baseConfig(), idleCompaction: true },
          isBusy: () => false,
          compact: async (id) => {
            called.push(id)
            return { ok: true }
          },
          now: () => now,
        },
        attempted,
      ),
    ).toBe(false)
    expect(
      await tickIdleCompaction(
        {
          store,
          config: { ...baseConfig(), idleCompaction: true },
          isBusy: () => false,
          compact: async (id) => {
            called.push(id)
            return { ok: true }
          },
          now: () => now + IDLE_1H_TTL_MS,
        },
        attempted,
      ),
    ).toBe(true)
    expect(called).toEqual([conv.id])
    store.close()
  })

  test('忙碌、低占用或已针对该请求压缩过的会话均跳过', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    const busy = seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS + 10_000,
    })
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS - 1,
    })
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_MIN_OCCUPANCY_TOKENS + 10_000,
      compactedSameRequest: true,
    })
    const called: ConversationId[] = []
    const fired = await tickIdleCompaction(
      {
        store,
        config: { ...baseConfig(), idleCompaction: true },
        isBusy: (id) => id === busy.conv.id,
        compact: async (id) => {
          called.push(id)
          return { ok: true }
        },
        now: () => now,
      },
      new Set(),
    )
    expect(fired).toBe(false)
    expect(called).toEqual([])
    store.close()
  })
})
