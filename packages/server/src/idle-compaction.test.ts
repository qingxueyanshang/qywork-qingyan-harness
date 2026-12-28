/**
 * 覆盖 `idle-compaction.ts`：候选会话的选取、开关与阈值、失败后的登记，以及会话归档时撤销进行中的压缩
 * （经真实的 `compactConversation`、`RunManager`、归档接口与本地 HTTP 端点执行）。
 */
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  type ConversationId,
  emptyBreakdown,
  emptyOmitted,
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
} from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import type { QyConfig } from '@qywork/runtime'
import {
  appendMessage,
  archiveConversation,
  ContentStore,
  createConversation,
  createRun,
  finishRun,
  getConversation,
  listRuns,
  markProviderRequestSent,
  openProviderRequest,
  Store,
  setCompactionManifest,
  settleProviderRequest,
  upsertWorkspace,
} from '@qywork/store'
import { type ApiDeps, handleApi } from './api/index.ts'
import { EventBus } from './bus.ts'
import {
  createIdleCompactionState,
  findIdleCompactionCandidate,
  IDLE_1H_TTL_MS,
  IDLE_5M_TTL_MS,
  startIdleCompaction,
  tickIdleCompaction,
} from './idle-compaction.ts'
import { compactConversation } from './run-control.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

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

  test('未配置开关时默认触发，明确关闭时不触发', async () => {
    const now = 1_700_000_000_000
    for (const [setting, expected] of [
      [{}, 1],
      [{ idleCompaction: true }, 1],
      [{ idleCompaction: false }, 0],
    ] as const) {
      const store = new Store({ path: ':memory:' })
      try {
        seedConversation({
          store,
          completedAt: now - IDLE_5M_TTL_MS - 10_000,
          inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 10_000,
        })
        let calls = 0
        const fired = await tickIdleCompaction(
          {
            store,
            config: { ...baseConfig(), ...setting },
            isBusy: () => false,
            compact: async () => {
              calls++
              return { ok: true }
            },
            now: () => now,
          },
          createIdleCompactionState(true, now - IDLE_5M_TTL_MS - 20_000),
        )
        expect(fired).toBe(expected === 1)
        expect(calls).toBe(expected)
      } finally {
        store.close()
      }
    }
  })

  /** 原始失败形状：任何失败都撤销登记，接口不可用的会话每个扫描周期重试一次，直至超出 24 小时。 */
  test('压缩失败后不按同一请求重复尝试，只有会话被占用时重新评估', async () => {
    const now = 1_700_000_000_000
    for (const [reasonCode, expected] of [
      ['no_api_key', 1],
      ['summary_error', 1],
      ['aborted', 1],
      ['busy', 3],
    ] as const) {
      const store = new Store({ path: ':memory:' })
      try {
        seedConversation({
          store,
          completedAt: now - IDLE_5M_TTL_MS - 10_000,
          inputTokens: IDLE_COMPACTION_MIN_TOKENS_DEFAULT + 10_000,
        })
        let calls = 0
        const deps = {
          store,
          config: { ...baseConfig(), idleCompaction: true },
          isBusy: () => false,
          compact: async () => {
            calls++
            return { ok: false as const, message: '未完成', reasonCode }
          },
          now: () => now,
        }
        const state = createIdleCompactionState(true, now - IDLE_5M_TTL_MS - 20_000)
        for (let i = 0; i < 3; i++) expect(await tickIdleCompaction(deps, state)).toBe(false)
        expect([reasonCode, calls]).toEqual([reasonCode, expected])
      } finally {
        store.close()
      }
    }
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

/**
 * 原始失败形状：扫描只在选取时排除已归档的会话。压缩开始之后归档，摘要请求照常发送，
 * 结果写入已归档的会话。
 */
describe('会话归档时撤销进行中的闲时压缩', () => {
  /** 一条已闲置、占用超过阈值且有可折叠历史的会话，以及按真实装配启动的后台调度。 */
  function harness(onSummary: (signal: AbortSignal) => Promise<void> | void) {
    const model = 'claude-opus-5-5'
    let requests = 0
    const provider = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        await req.text()
        requests++
        await onSummary(req.signal)
        return new Response(
          [
            { choices: [{ delta: { content: '材料已整理。' }, finish_reason: null }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
          ]
            .map((row) => `data: ${JSON.stringify(row)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const store = new Store({ path: ':memory:' })
    const content = new ContentStore(':memory:')
    const bus = new EventBus()
    const subagents = new SubagentRegistry()
    const runs = new RunManager(store, bus, subagents)
    const config: QyConfig = {
      providers: {
        p: {
          kind: 'openai_chat_completions',
          apiKey: 'test',
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: { [model]: {} },
        },
      },
    }
    const ws = upsertWorkspace(store, resolve('.tmp/idle-archive'), 'idle-archive')
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model })
    for (let i = 0; i < 5; i++)
      appendMessage(store, {
        conversationId: conv.id,
        role: 'user',
        content: `条目${i}。${'核对材料。'.repeat(i === 0 ? 80_000 : 500)}`,
      })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model,
      clientRequestId: 'req:idle-archive',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const { id: requestId } = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 0,
      retryIndex: 0,
      purpose: 'turn',
      providerName: 'p',
      providerKind: 'openai_chat_completions',
      model,
      measuredInputTokens: 310_000,
      occupancyTokens: 310_000,
      requestBytes: 100_000,
      payloadHash: 'hash',
      cacheRouteFingerprint: 'route',
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
    })
    markProviderRequestSent(store, requestId)
    settleProviderRequest(store, requestId, 'received', {
      inputTokens: 310_000,
      outputTokens: 100,
      cachedTokens: 0,
      cacheWriteTokens: 0,
    })
    finishRun(store, run.id, { status: 'done', stopReason: 'completed' })

    const deps = { store, content, config, bus, runs, subagents }
    const phases: string[] = []
    let onStage: ((stage: string) => void) | null = null
    bus.subscribe({
      id: 'observe',
      origin: 'cli',
      conversations: null,
      send({ event }) {
        if (event.type !== 'compaction') return
        phases.push(event.reasonCode ?? event.stage ?? event.phase)
        if (event.stage) onStage?.(event.stage)
      },
    })
    // 首次取时刻作为开启起点，其后的扫描位于闲置阈值之后。
    const startedAt = Date.now()
    let reads = 0
    let scheduler: ReturnType<typeof startIdleCompaction> | null = null
    return {
      store,
      conv,
      phases,
      runs,
      deps,
      requests: () => requests,
      manifest: () => getConversation(store, conv.id)?.compactionManifest ?? null,
      /** 闲时压缩写入的 run；第一条是准备历史所用的一轮。 */
      compactions: () => listRuns(store, conv.id).slice(1),
      onStage: (fn: (stage: string) => void) => {
        onStage = fn
      },
      start() {
        scheduler = startIdleCompaction(
          {
            store,
            config,
            bus,
            now: () => (reads++ === 0 ? startedAt : startedAt + IDLE_5M_TTL_MS + 60_000),
            isBusy: (id) => runs.isBusy(id),
            compact: (id, signal) =>
              compactConversation(id, deps, { trigger: 'automatic', signal }),
          },
          5,
        )
      },
      async archive(scope: 'conversation' | 'workspace') {
        const url = new URL(
          scope === 'conversation'
            ? `http://127.0.0.1/api/conversations/${conv.id}/archive`
            : `http://127.0.0.1/api/workspaces/${ws.id}/archive`,
        )
        const res = await handleApi(
          url,
          new Request(url.href, { method: 'POST' }),
          deps as unknown as ApiDeps,
        )
        expect(res?.status).toBe(200)
      },
      async close() {
        scheduler?.stop()
        await until(() => !runs.isBusy(conv.id), '压缩结束', 10_000)
        store.close()
        content.close()
        await provider.stop(true)
      },
    }
  }

  test.each(['conversation', 'workspace'] as const)(
    '摘要请求进行中归档（%s）：请求中止，不写入压缩结果，也不再次发起',
    async (scope) => {
      let cancelled = false
      const h = harness(async (signal) => {
        await h.archive(scope)
        await until(() => signal.aborted, '摘要请求已中止', 5_000)
        cancelled = true
      })
      try {
        h.start()
        await until(() => h.compactions()[0]?.finishedAt != null, '闲时压缩结束', 10_000)
        await until(() => cancelled, '端点观察到请求中止', 5_000)
        expect(h.phases.at(-1)).toBe('aborted')
        expect(h.manifest()).toBeNull()
        // 留出数个扫描周期，确认已归档的会话不再被选中。
        await Bun.sleep(60)
        expect(h.requests()).toBe(1)
        expect(h.compactions().map((r) => r.status)).toEqual(['interrupted'])
      } finally {
        await h.close()
      }
    },
    20_000,
  )

  test('准备阶段归档：不发送摘要请求', async () => {
    const h = harness(() => {})
    try {
      // 在准备事件中同步归档：经归档接口时中间有多个 await，生效时压缩已进入下一阶段。
      h.onStage((stage) => {
        if (stage !== 'preparing' || !archiveConversation(h.store, h.conv.id)) return
        h.deps.bus.publish({
          type: 'conversation.archived',
          workspaceId: h.conv.workspaceId,
          conversationIds: [h.conv.id],
        })
      })
      h.start()
      await until(() => h.compactions()[0]?.finishedAt != null, '闲时压缩结束', 10_000)
      expect(h.phases).toEqual(['preparing', 'aborted'])
      expect(h.requests()).toBe(0)
      expect(h.manifest()).toBeNull()
    } finally {
      await h.close()
    }
  }, 20_000)

  test('归档其他会话不影响进行中的闲时压缩', async () => {
    const h = harness(async () => {
      h.deps.bus.publish({
        type: 'conversation.archived',
        workspaceId: h.conv.workspaceId,
        conversationIds: ['cv_other' as ConversationId],
      })
    })
    try {
      h.start()
      await until(() => h.compactions()[0]?.finishedAt != null, '闲时压缩结束', 10_000)
      expect(h.phases.at(-1)).toBe('done')
      expect(h.manifest()).not.toBeNull()
    } finally {
      await h.close()
    }
  }, 20_000)

  test('手动压缩期间归档：压缩照常完成', async () => {
    const h = harness(() => h.archive('conversation'))
    try {
      expect(await compactConversation(h.conv.id, h.deps)).toMatchObject({ ok: true })
      expect(h.requests()).toBe(1)
      expect(h.manifest()).not.toBeNull()
    } finally {
      await h.close()
    }
  }, 20_000)
})
