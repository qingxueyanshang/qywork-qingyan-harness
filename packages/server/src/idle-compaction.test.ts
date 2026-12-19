import { describe, expect, test } from 'bun:test'
import {
  type ConversationId,
  emptyBreakdown,
  emptyOmitted,
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
} from '@qywork/core'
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
  createIdleCompactionState,
  findIdleCompactionCandidate,
  IDLE_1H_TTL_MS,
  IDLE_5M_TTL_MS,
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
  const request = {
    runId: run.id,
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
  } as const
  const { id: reqId } = openProviderRequest(opts.store, { ...request, turnIndex: 0 })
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
  return { conv, reqId, request }
}

describe('后台闲时压缩调度', () => {
  test('多次推理累计超过门槛时以末段窗口判断是否压缩', () => {
    const store = new Store({ path: ':memory:' })
    try {
      const now = Date.now()
      const { reqId, conv } = seedConversation({ store, completedAt: now, inputTokens: 300_000 })
      settleProviderRequest(
        store,
        reqId,
        'received',
        {
          inputTokens: 300_000,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 180,
          inference: { firstInput: 140_000, lastInput: 160_000, endTokens: 160_100 },
        },
        null,
        '',
        null,
        true,
      )
      const scan = (min: number) =>
        findIdleCompactionCandidate(
          store,
          now + IDLE_5M_TTL_MS + 10_000,
          () => false,
          new Set(),
          null,
          min,
        )
      expect(scan(200_000)).toBeNull()
      expect(scan(160_099)?.conversationId).toBe(conv.id)
    } finally {
      store.close()
    }
  })

  test('手动压缩已覆盖中断请求时不按更早的成功请求触发；之后的新成功请求仍可触发', () => {
    const store = new Store({ path: ':memory:' })
    const now = Date.now()
    const scanAt = now + IDLE_5M_TTL_MS + 10_000
    const candidate = () => findIdleCompactionCandidate(store, scanAt, () => false, new Set())
    try {
      const { conv, request } = seedConversation({ store, completedAt: now, inputTokens: 299_295 })
      const { id: interrupted } = openProviderRequest(store, { ...request, turnIndex: 1 })
      settleProviderRequest(store, interrupted, 'uncertain', null)
      setCompactionManifest(store, conv.id, {
        revision: 1,
        createdAt: Date.now(),
        compactedMessageCount: 1,
        summaries: [],
        facts: { filesTouched: [], openItems: [], userConstraints: [] },
        contextAfter: {
          total: 36_759,
          measured: 35_438,
          model: 'm',
          basedOnProviderRequestId: interrupted,
        },
      })
      expect(candidate()).toBeNull()

      const { id: next } = openProviderRequest(store, { ...request, turnIndex: 2 })
      settleProviderRequest(store, next, 'received', {
        inputTokens: 299_295,
        outputTokens: 100,
        cachedTokens: 0,
        cacheWriteTokens: 0,
      })
      expect(candidate()).toEqual({ conversationId: conv.id, requestId: next })
    } finally {
      store.close()
    }
  })
  test('按最新上下文总量而非新增量判断，默认 20 万以内不触发', async () => {
    for (const total of [33_844, 100_000, 199_999, 200_000, 200_001]) {
      const store = new Store({ path: ':memory:' })
      const now = 1_700_000_000_000
      try {
        const { reqId, conv } = seedConversation({
          store,
          inputTokens: total - 100,
          completedAt: now - IDLE_5M_TTL_MS - 1,
        })
        store.db.query('UPDATE provider_requests SET anchored=1 WHERE id=?').run(reqId)
        // 比较最近一次请求总量，不从中扣除上次压缩结果。
        setCompactionManifest(store, conv.id, {
          revision: 1,
          createdAt: now - IDLE_5M_TTL_MS - 1000,
          compactedMessageCount: 2,
          summaries: [],
          facts: { filesTouched: [], openItems: [], userConstraints: [] },
          contextAfter: {
            total: 199_999,
            measured: 199_999,
            model: 'm',
            basedOnProviderRequestId: null,
          },
        })
        const state = createIdleCompactionState(true, now - IDLE_5M_TTL_MS - 1000)
        let calls = 0
        const deps = {
          store,
          config: { ...baseConfig(), idleCompaction: true },
          now: () => now,
          isBusy: () => false,
          compact: async () => {
            calls++
            return { ok: true as const }
          },
        }
        await tickIdleCompaction(deps, state)
        await tickIdleCompaction(deps, state)
        expect(calls).toBe(total > 200_000 ? 1 : 0)
      } finally {
        store.close()
      }
    }
  })

  test('自定义闲时触发阈值生效；阈值不合法时跳过而不回退默认值', async () => {
    const now = 1_700_000_000_000
    for (const [configured, total, expected] of [
      [100_000, 150_000, 1],
      [300_000, 300_000, 0],
      [300_000, 300_001, 1],
      [125_000, 350_000, 0],
    ] as const) {
      const store = new Store({ path: ':memory:' })
      try {
        const { reqId } = seedConversation({
          store,
          inputTokens: total - 100,
          completedAt: now - IDLE_5M_TTL_MS - 1,
        })
        store.db.query('UPDATE provider_requests SET anchored=1 WHERE id=?').run(reqId)
        let calls = 0
        await tickIdleCompaction(
          {
            store,
            config: {
              ...baseConfig(),
              idleCompaction: true,
              idleCompactionMinTokens: configured,
            },
            now: () => now,
            isBusy: () => false,
            compact: async () => {
              calls++
              return { ok: true as const }
            },
          },
          createIdleCompactionState(true, now - IDLE_5M_TTL_MS - 1000),
        )
        expect(calls).toBe(expected)
      } finally {
        store.close()
      }
    }
  })

  test('归档后或切换接口后不以旧请求启动后台压缩', async () => {
    const now = 1_700_000_000_000
    for (const changed of ['archive', 'route', 'model']) {
      const store = new Store({ path: ':memory:' })
      try {
        const { conv } = seedConversation({
          store,
          completedAt: now - IDLE_5M_TTL_MS - 1,
          inputTokens: 245_000,
        })
        if (changed === 'archive')
          store.db.query('UPDATE conversations SET archived_at=? WHERE id=?').run(now, conv.id)
        else if (changed === 'route')
          store.db.query('UPDATE conversations SET provider=? WHERE id=?').run('new-cloud', conv.id)
        else store.db.query('UPDATE conversations SET model=? WHERE id=?').run('new-model', conv.id)
        let calls = 0
        await tickIdleCompaction(
          {
            store,
            config: { ...baseConfig(), idleCompaction: true },
            isBusy: () => false,
            compact: async () => {
              calls++
              return { ok: true }
            },
            now: () => now,
          },
          createIdleCompactionState(true, now - IDLE_1H_TTL_MS),
        )
        expect(calls).toBe(0)
      } finally {
        store.close()
      }
    }
  })

  test('开关默认关闭时不触发', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 10_000,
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
      createIdleCompactionState(false, now),
    )
    expect(fired).toBe(false)
    expect(called).toEqual([])
    store.close()
  })

  test('开启后：开启前已闲置的历史旧会话不回扫，开启后进入闲置状态的会话触发一次且不重复', async () => {
    const store = new Store({ path: ':memory:' })
    const enabledAt = 1_700_000_000_000
    // 开启前 2 小时就已完成的旧会话：开启时早已过 5 分钟有效期，不得被回扫。
    seedConversation({
      store,
      completedAt: enabledAt - 2 * 60 * 60_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 50_000,
    })
    // 开启前 1 分钟刚完成的会话：开启时仍在缓存期内，5 分钟后进入闲置状态，应当触发。
    const { conv: warmConv } = seedConversation({
      store,
      completedAt: enabledAt - 60_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 20_000,
    })
    const called: ConversationId[] = []
    const state = createIdleCompactionState(false, enabledAt)
    let currentNow = enabledAt
    const config: QyConfig = { ...baseConfig(), idleCompaction: true }
    const deps = {
      store,
      config,
      isBusy: () => false,
      compact: async (id: ConversationId) => {
        called.push(id)
        return { ok: true as const }
      },
      now: () => currentNow,
    }
    // 刚开启时：旧会话被跳过，热会话尚未到闲置阈值。
    expect(await tickIdleCompaction(deps, state)).toBe(false)
    expect(called).toEqual([])
    expect(state.enabledSince).toBe(enabledAt)

    // 热会话超过 5 分钟档阈值后新进入闲置，触发一次。
    currentNow = enabledAt + IDLE_5M_TTL_MS
    expect(await tickIdleCompaction(deps, state)).toBe(true)
    expect(called).toEqual([warmConv.id])
    // 同一请求已被登记，下一个周期不再重复触发。
    expect(await tickIdleCompaction(deps, state)).toBe(false)
    expect(called).toEqual([warmConv.id])
    store.close()
  })

  test('开关关闭后再重新开启，关闭期间已进入闲置状态的旧会话不回扫', async () => {
    const store = new Store({ path: ':memory:' })
    const t0 = 1_700_000_000_000
    const config: QyConfig = { ...baseConfig(), idleCompaction: false }
    const state = createIdleCompactionState(true, t0)
    let currentNow = t0 + 10_000
    const called: ConversationId[] = []
    const deps = {
      store,
      config,
      isBusy: () => false,
      compact: async (id: ConversationId) => {
        called.push(id)
        return { ok: true as const }
      },
      now: () => currentNow,
    }
    // 关掉开关，清空起点。
    expect(await tickIdleCompaction(deps, state)).toBe(false)
    expect(state.enabledSince).toBeNull()

    // 关闭期间完成并超过闲置阈值的会话。
    seedConversation({
      store,
      completedAt: t0 + 60_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 30_000,
    })
    // 30 分钟后重新打开开关，不回扫关闭期间超过闲置阈值的旧会话。
    currentNow = t0 + 30 * 60_000
    config.idleCompaction = true
    expect(await tickIdleCompaction(deps, state)).toBe(false)
    expect(called).toEqual([])
    expect(state.enabledSince).toBe(currentNow)
    store.close()
  })

  test('1 小时缓存档未满 65 分钟不触发，满 65 分钟后触发', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    const { conv } = seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 60_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 20_000,
      cacheWrite1h: 50_000,
    })
    const called: ConversationId[] = []
    const state = createIdleCompactionState(true, now)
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
        state,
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
        state,
      ),
    ).toBe(true)
    expect(called).toEqual([conv.id])
    store.close()
  })

  test('忙碌、低占用或已针对该请求压缩过的会话均跳过', async () => {
    const store = new Store({ path: ':memory:' })
    const now = 1_700_000_000_000
    const enabledAt = now - IDLE_5M_TTL_MS - 60_000
    const busy = seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 10_000,
    })
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT - 1,
    })
    seedConversation({
      store,
      completedAt: now - IDLE_5M_TTL_MS - 10_000,
      inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 10_000,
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
      createIdleCompactionState(true, enabledAt),
    )
    expect(fired).toBe(false)
    expect(called).toEqual([])
    store.close()
  })
})
