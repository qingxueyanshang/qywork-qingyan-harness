/**
 * 上下文面板的投影。
 *
 * 覆盖范围：`context-panel.ts` 全部，以及 `store/repos/provider-requests.ts` 中 provider_requests
 * 相关的函数（`openProviderRequest` / `markProviderRequestSent` /
 * `settleProviderRequest` / `latestSentProviderRequest` /
 * `latestAnchoredProviderRequest`）。
 *
 * 本组测试针对用户实测报告的问题：上下文占用无故下降，
 * 实测从 33% 降至 20%，而会话内容没有任何变化。根因不是计算错误，而是
 * `total = max(全量估算, provider真值)` 混用了两种计量口径：锚点失效时，
 * 显示值从真值口径降为系统性偏低的估算口径。
 *
 * 因此其中最重要的测试验证的不是计算正确，而是锚点失效时不更换计量口径。
 */

import { describe, expect, test } from 'bun:test'
import { breakdownOf, softLimit } from '@qywork/agent'
import { estimateJson, estimateRequestForSpec, lookupModel } from '@qywork/ai'
import { emptyBreakdown, emptyOmitted, type ProviderKind } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  createConversation,
  createRun,
  latestAnchoredProviderRequest,
  latestSentProviderRequest,
  listProviderRequests,
  markProviderRequestSent,
  openProviderRequest,
  Store,
  setCompactionManifest,
  settleProviderRequest,
  upsertWorkspace,
} from '@qywork/store'
import {
  contextBasis,
  contextPanel,
  routeEstimateFactor,
  switchHistoryDelta,
} from './context-panel.ts'

const sum = (b: Record<string, number>) => Object.values(b).reduce((n, v) => n + v, 0)

/** 夹具中的会话与逐请求账都记在模型 `m` 上。 */
const M = (contextWindow: number) => ({
  id: 'm',
  contextWindow,
  providerName: 'p',
  providerKind: 'openai_chat_completions' as const,
})

function prepare(model: {
  id: string
  contextWindow: number
  providerName: string
  providerKind: ProviderKind
}) {
  return () => ({
    providerName: model.providerName,
    fingerprint: 'new-envelope',
    definitions: null,
    system: [{ text: '当前系统提示' }],
    tools: [{ name: 'read_file', description: '读取文件', parameters: { type: 'object' } }],
    adapter: {
      spec: { ...lookupModel(model.id, model.providerKind), contextWindow: model.contextWindow },
      kind: model.providerKind,
      transmits: { effort: false },
    },
  })
}

function fixture() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, 'C:/ws', 'ws')
  const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
  const run = createRun(store, {
    conversationId: conv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    clientRequestId: 'req-1',
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  return { store, conversationId: conv.id, runId: run.id, workspaceId: ws.id }
}

let turn = 0
function send(
  store: Store,
  runId: ReturnType<typeof createRun>['id'],
  opts: {
    measured: number
    purpose?: 'turn' | 'summary'
    /** 发出时的运行中读数；未提供时表示迁移前的旧行或摘要请求。 */
    occupancy?: number
    categories?: Partial<ReturnType<typeof emptyBreakdown>>
    fingerprint?: string
    providerName?: string
    providerKind?: ProviderKind
    /** 缺省为 10 MB：夹具回报的输入量都远小于它，回执因此可作为锚点。 */
    requestBytes?: number
  },
) {
  const row = openProviderRequest(store, {
    runId,
    turnIndex: turn++,
    retryIndex: 0,
    purpose: opts.purpose ?? 'turn',
    providerName: opts.providerName ?? 'p',
    providerKind: opts.providerKind ?? 'openai_chat_completions',
    model: 'm',
    measuredInputTokens: opts.measured,
    ...(opts.occupancy !== undefined ? { occupancyTokens: opts.occupancy } : {}),
    sentCategories: { ...emptyBreakdown(), ...opts.categories },
    omittedCategories: emptyOmitted(),
    payloadHash: `h${turn}`,
    requestBytes: opts.requestBytes ?? 10_000_000,
    ...(opts.fingerprint ? { cacheRouteFingerprint: opts.fingerprint } : {}),
  })
  markProviderRequestSent(store, row.id)
  return row.id
}

describe('逐请求账', () => {
  test('恢复多次推理的末段窗口，占用不包含重复前缀', () => {
    const { store, conversationId, runId } = fixture()
    try {
      const id = send(store, runId, { measured: 120_000 })
      settleProviderRequest(
        store,
        id,
        'received',
        {
          inputTokens: 143_000,
          cachedTokens: 118_000,
          cacheWriteTokens: 0,
          outputTokens: 21_000,
          inference: { firstInput: 120_000, lastInput: 141_000, endTokens: 142_000 },
        },
        null,
        '',
        null,
        true,
      )
      const panel = contextPanel(store, conversationId, M(300_000), 80)
      expect(panel.total).toBe(142_000)
      expect(panel.source).toBe('actual')
      expect(sum(panel.breakdown)).toBe(panel.total)
      expect(panel.total).toBeLessThan(panel.compactAt)
    } finally {
      store.close()
    }
  })

  test('pending 状态的行不计为已发送：面板不把尚未发出的请求视为当前上下文', () => {
    const { store, conversationId, runId } = fixture()
    openProviderRequest(store, {
      runId,
      turnIndex: 99,
      retryIndex: 0,
      model: 'm',
      measuredInputTokens: 1234,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h',
    })
    expect(latestSentProviderRequest(store, conversationId)).toBeNull()
    // 未发送 = 未占用；窗口是模型的属性，仍可报告，面板显示 0 / 1M。
    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.total).toBe(0)
    expect(panel.percent).toBe(0)
    expect(panel.limit).toBe(1_000_000)
    expect(panel.freeSpace).toBe(1_000_000)
  })

  test('没有 usage 回报时四个字段保留 null，不写入 0', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 500 })
    settleProviderRequest(store, id, 'received', null, null)

    const row = latestSentProviderRequest(store, conversationId)
    expect(row?.providerInputTokens).toBeNull()
    // 缺失必须保留 null；全零回执也不能成为有效锚点。
    expect(latestAnchoredProviderRequest(store, conversationId)).toBeNull()
  })
})

describe('上下文面板', () => {
  test('压缩后的在途、失败与无 usage 请求不复用压缩前锚点，新回执到达后恢复真值', () => {
    const { store, conversationId, runId } = fixture()
    const first = send(store, runId, { measured: 827_548, occupancy: 602_487 })
    settleProviderRequest(
      store,
      first,
      'received',
      { inputTokens: 2436, cachedTokens: 599_040, outputTokens: 1011, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )
    // 压缩前最后一次发送失败，真值回执比快照的来源请求还要早。
    const failed = send(store, runId, { measured: 827_548, occupancy: 602_487 })
    settleProviderRequest(store, failed, 'rejected', null, 'invalid_request')
    const snapshot = {
      basedOnProviderRequestId: failed,
      model: 'm',
      total: 184_162,
      measured: 252_957,
    }
    setCompactionManifest(store, conversationId, {
      revision: 1,
      summaries: [],
      compactedMessageCount: 17,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: snapshot,
      // 同一毫秒内发生的回执也不能越过来源请求的边界。
      createdAt: latestAnchoredProviderRequest(store, conversationId)!.sentAt!,
    })
    const model = M(1_000_000)
    expect(contextBasis(store, conversationId, model).anchored).toBeNull()
    expect(contextBasis(store, conversationId, model).compacted).toEqual(snapshot)
    expect(contextPanel(store, conversationId, model, 80)).toMatchObject({
      percent: 18.4,
      source: 'estimated',
    })
    // 已完成的摘要不是主请求，在途和被拒的主请求均不解除首笔限制。
    const summary = send(store, runId, { measured: 100, purpose: 'summary' })
    settleProviderRequest(store, summary, 'received', null)
    for (const status of ['rejected', 'received'] as const) {
      const next = send(store, runId, { measured: 253_561, occupancy: 184_766 })
      expect(contextBasis(store, conversationId, model).pendingFirstAfterCompaction).toBe(true)
      expect(contextPanel(store, conversationId, model, 80)).toMatchObject({
        total: 184_766,
        source: 'estimated',
      })
      settleProviderRequest(
        store,
        next,
        status,
        null,
        status === 'rejected' ? 'invalid_request' : null,
      )
      const basis = contextBasis(store, conversationId, model)
      expect(basis.anchored).toBeNull()
      expect(basis.compacted).toEqual(snapshot)
      expect(basis.pendingFirstAfterCompaction).toBe(status !== 'received')
      expect(contextPanel(store, conversationId, model, 80)).toMatchObject({
        total: 184_766,
        source: 'estimated',
      })
    }
    expect(
      contextBasis(store, conversationId, { ...model, providerName: 'other' }).compacted,
    ).toBeNull()
    expect(contextBasis(store, conversationId, { ...model, id: 'other' }).compacted).toBeNull()
    const calibrated = send(store, runId, { measured: 253_561, occupancy: 184_766 })
    settleProviderRequest(
      store,
      calibrated,
      'received',
      { inputTokens: 177_506, outputTokens: 3907, cachedTokens: 0, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )
    expect(contextBasis(store, conversationId, model).compacted).toBeNull()
    expect(contextPanel(store, conversationId, model, 80)).toMatchObject({
      total: 181_413,
      percent: 18.1,
      source: 'actual',
    })
    store.close()
  })

  test('手动压缩后采用 manifest 的派生读数，发出新请求后立即恢复使用逐请求账', () => {
    const { store, conversationId, runId } = fixture()
    const first = send(store, runId, {
      measured: 100_000,
      categories: { historyMessages: 80_000, systemPrompt: 20_000 },
    })
    settleProviderRequest(
      store,
      first,
      'received',
      { inputTokens: 100_000, outputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    setCompactionManifest(store, conversationId, {
      revision: 1,
      summaries: [],
      compactedMessageCount: 0,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: {
        basedOnProviderRequestId: first,
        model: 'm',
        total: 40_000,
        measured: 39_000,
      },
      createdAt: Date.now(),
    })

    const compacted = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(compacted.total).toBe(40_000)
    expect(compacted.measured).toBe(39_000)
    expect(compacted.percent).toBe(4)
    expect(compacted.source).toBe('estimated')
    expect(sum(compacted.breakdown)).toBe(40_000)

    const second = send(store, runId, { measured: 45_000 })
    settleProviderRequest(
      store,
      second,
      'received',
      { inputTokens: 45_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    const refreshed = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(refreshed.total).toBe(45_500)
    expect(refreshed.source).toBe('actual')
    store.close()
  })

  /**
   * 真值口径：input + cached + cacheWrite + output。
   *
   * 只取 `inputTokens` 是错误的：三个适配器已将其统一为排除缓存的口径，
   * 而在冻结前缀设计下，第二轮起的主要部分正是 cache_read。遗漏它会使 100k 的会话
   * 显示为不到 1%，真值下限因此始终低于估算，无法发挥作用。
   */
  test('总数取四项之和，不是只取 inputTokens', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 100 })
    settleProviderRequest(
      store,
      id,
      'received',
      { inputTokens: 1000, outputTokens: 500, cachedTokens: 8000, cacheWriteTokens: 200 },
      null,
      '',
      null,
      true,
    )

    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.total).toBe(9700)
    expect(panel.source).toBe('actual')
    expect(panel.freeSpace).toBe(1_000_000 - 9700)
  })

  /**
   * 本组最重要的测试。
   *
   * 第二次请求未取得 usage（第三方接口未回报、超时、被拒绝都会导致这种情况）。此时面板
   * 必须继续显示上一个真值锚点，而不是退回本地估算。
   *
   * 退回估算即用户报告的 33%→20%：会话内容只增不减，读数却下降三成，
   * 且界面上没有任何说明。
   */
  test('锚点失效时不更换计量口径：仍显示上一次真值，不退回估算', () => {
    const { store, conversationId, runId } = fixture()

    const first = send(store, runId, { measured: 3000 })
    settleProviderRequest(
      store,
      first,
      'received',
      { inputTokens: 20_000, outputTokens: 1000, cachedTokens: 12_000, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    const anchored = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(anchored.total).toBe(33_000)

    // 第二次请求已发出，但 provider 未回报 usage。本地测得值远低于真值；发出时的运行中读数
    // 是锚点真值 33,000 加其后增量 200。
    const second = send(store, runId, { measured: 3200, occupancy: 33_200 })
    settleProviderRequest(store, second, 'received', null, null)

    const after = contextPanel(store, conversationId, M(1_000_000), 80)
    // 与运行中读数条数值相同，不退回本地估算 3,200。
    expect(after.total).toBe(33_200)
    expect(after.source).toBe('projected')
    // 分组明细取最近一次已发送的请求，与锚点的判据不同；
    // 对账会把差额分摊到可变桶，因此各桶之和恒等于总数。
    expect(sum(after.breakdown)).toBe(33_200)
  })

  /**
   * 在途请求读取发出时的运行中读数，面板不另行计算。面板另用「上次输入真值 + 本地估算差」计算时，
   * 实测同一时刻读数条为 13.6%、面板为 8.2%、真值为 6.1%。
   */
  test('在途请求与读数条数值相同；未记录读数的旧行退回估算并如实标注', () => {
    const { store, conversationId, runId } = fixture()
    const first = send(store, runId, { measured: 89_651 })
    settleProviderRequest(
      store,
      first,
      'received',
      { inputTokens: 2, outputTokens: 106_692, cachedTokens: 0, cacheWriteTokens: 28_803 },
      null,
      '',
      null,
      true,
    )
    send(store, runId, { measured: 143_310, occupancy: 135_600 })
    const inFlight = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(inFlight.total).toBe(135_600)
    expect(inFlight.source).toBe('projected')

    send(store, runId, { measured: 150_000 })
    const legacy = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(legacy.total).toBe(150_000)
    expect(legacy.source).toBe('estimated')
  })

  /**
   * 各行之和必须等于标题中的总数。
   *
   * 不要用「各组之和略小于总数：总数含请求体本身的结构开销」解释差额：
   * 该说法错误，差额中有真实内容（tool call 参数、思考正文），且结构性地包含
   * 上一轮的输出 token。错误的解释比没有解释危害更大。
   */
  test('对账：分组之和恒等于总数，且不改动可逐字计数的桶', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, {
      measured: 100,
      categories: {
        systemPrompt: 254,
        systemTools: 1519,
        memory: 823,
        historyMessages: 100,
        executionRecords: 300,
      },
    })
    settleProviderRequest(
      store,
      id,
      'received',
      { inputTokens: 5000, outputTokens: 1000, cachedTokens: null, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )

    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.total).toBe(6000)
    expect(sum(panel.breakdown)).toBe(6000)
    // 可逐字计数的三个桶保持原值：它们最准确，不参与分摊。
    expect(panel.breakdown.systemPrompt).toBe(254)
    expect(panel.breakdown.systemTools).toBe(1519)
    expect(panel.breakdown.memory).toBe(823)
  })

  test('对账：可变桶全为零时差额全部归入历史消息，不虚构执行记录', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 100, categories: { systemPrompt: 200 } })
    settleProviderRequest(
      store,
      id,
      'received',
      { inputTokens: 900, outputTokens: 0, cachedTokens: null, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )

    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.breakdown.executionRecords).toBe(0)
    expect(panel.breakdown.historyMessages).toBe(700)
    expect(sum(panel.breakdown)).toBe(900)
  })

  test('从未取得 usage 时才标为 estimated', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 4242 })
    settleProviderRequest(store, id, 'rejected', null, 'context_overflow')

    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.total).toBe(4242)
    expect(panel.source).toBe('estimated')
  })

  /** 1M 窗口下取整会把 2139 显示为 0%，因此保留一位小数。 */
  test('百分比保留一位小数', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 2139 })
    settleProviderRequest(store, id, 'received', null, null)

    expect(contextPanel(store, conversationId, M(1_000_000), 80).percent).toBe(0.2)
  })

  /**
   * `measured` 取各桶之和：两个数出自同一次装配，生产环境中必然相等
   * （`breakdownOf` 与 `estimateRequest` 计量的是同一个 `req`）。
   * 传入不一致的 `measured` 时，测试对象就从桶的传出变为对账分摊。
   */
  test('分组桶原样传出，键集与协议一致', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, {
      measured: 1519 + 6 + 823,
      categories: { systemTools: 1519, historyMessages: 6, memory: 823 },
    })
    settleProviderRequest(store, id, 'received', null, null)

    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.breakdown.systemTools).toBe(1519)
    expect(panel.breakdown.memory).toBe(823)
    // 落库使用 JSON，读取时必须补齐全部十个键：缺少键会使面板中对应行为 undefined。
    expect(Object.keys(panel.breakdown).sort()).toEqual(Object.keys(emptyBreakdown()).sort())
  })
})

/**
 * 触发线。
 *
 * 面板与 loop 必须给出相同的数值：显示一条不会触发的刻度比不显示更具误导性。
 */
/**
 * 更换模型后，之前的回执不再有效。
 *
 * 各家 tokenizer 对同一份内容计算出的 token 数相差可达 1.6 倍（中文实测 deepseek 0.69、
 * claude-opus-5-5 1.09 token/字）。不按模型判定锚点时，切换到另一个模型后面板仍以
 * 上一个模型的回执作为锚点并标为真值：分子按 A 的口径计量，分母是 B 的窗口。
 * 手动压缩使用同一个数值（`server/run-control.ts` 以 `contextPanel().total` 作为占用），
 * 数值偏低会导致压缩不足。
 */
describe('锚点按模型判定', () => {
  test('更换模型后不以上一个模型的回执作为锚点', async () => {
    const { store, conversationId, runId } = fixture()
    const first = send(store, runId, { measured: 3000 })
    settleProviderRequest(
      store,
      first,
      'received',
      { inputTokens: 20_000, outputTokens: 1000, cachedTokens: 12_000, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    // 同一个模型：照常锚定。
    expect(contextPanel(store, conversationId, M(1_000_000), 80).source).toBe('actual')

    // 会话切换到另一个模型：该回执描述的不是当前模型取得的上下文。
    const otherModel = { ...M(200_000), id: 'other' }
    const other = await contextPanel(store, conversationId, otherModel, 80, prepare(otherModel))
    expect(other.source).toBe('estimated')
    expect(other.total).not.toBe(33_000)
    expect(other.limit).toBe(200_000)
  })

  /**
   * 不向前查找同模型的回执。更早的回执描述的是更短的上下文，是另一份内容的
   * 真值；其误差比估算更难察觉，因为标签显示为实测值。
   */
  test('不回退到更早的同模型回执', async () => {
    const { store, conversationId, runId } = fixture()
    const early = send(store, runId, { measured: 1000 })
    settleProviderRequest(
      store,
      early,
      'received',
      { inputTokens: 5000, outputTokens: 100, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    // 中途换用其他模型执行了一轮，也取得了回执。
    const row = openProviderRequest(store, {
      runId,
      turnIndex: 900,
      retryIndex: 0,
      model: 'other',
      measuredInputTokens: 9000,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h-other',
    })
    markProviderRequestSent(store, row.id)
    settleProviderRequest(
      store,
      row.id,
      'received',
      { inputTokens: 30_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )

    // 会话当前模型为 `m`，而最近一条回执属于 `other`：退回估算，不使用 5100 那条回执。
    const panel = await contextPanel(store, conversationId, M(1_000_000), 80, prepare(M(1_000_000)))
    expect(panel.source).toBe('estimated')
    expect(panel.total).not.toBe(5100)
    expect(panel.total).not.toBe(30_500)
  })
})

describe('真值锚点按接口路线判定', () => {
  test('同模型更改窗口后，首请求与面板都不沿用旧窗口的计量依据', async () => {
    const { store, conversationId, runId } = fixture()
    try {
      const oldWindow = M(1_000_000),
        current = M(200_000)
      const id = send(store, runId, { measured: 60_000 })
      store.db
        .query('UPDATE provider_requests SET configuration=? WHERE id=?')
        .run(JSON.stringify({ contextWindow: oldWindow.contextWindow }), id)
      settleProviderRequest(
        store,
        id,
        'received',
        { inputTokens: 60_000, outputTokens: 100, cachedTokens: 0, cacheWriteTokens: 0 },
        null,
        'stop',
        null,
        true,
      )
      expect(contextBasis(store, conversationId, oldWindow).anchored?.id).toBe(id)
      expect(
        (await contextPanel(store, conversationId, current, 80, prepare(current))).source,
      ).toBe('estimated')
      expect(contextBasis(store, conversationId, current).anchored).toBeNull()
      const next = send(store, runId, { measured: 500, occupancy: 500 })
      store.db
        .query('UPDATE provider_requests SET configuration=? WHERE id=?')
        .run(JSON.stringify({ contextWindow: current.contextWindow }), next)
      settleProviderRequest(store, next, 'received', null, null)
      expect(contextBasis(store, conversationId, current).anchored).toBeNull()
    } finally {
      store.close()
    }
  })

  test('异路线只读重估采用当前摘要投影；新路线先无 usage 再取得真值', async () => {
    const { store, conversationId, runId } = fixture()
    const old = appendMessage(store, {
      conversationId,
      role: 'user',
      content: '旧记录。'.repeat(9000),
    })
    const first = send(store, runId, { measured: 177000, categories: { executionRecords: 177000 } })
    const route = { ...M(256000), providerName: 'relay-b' }
    const fold = { messageId: old.id }
    setCompactionManifest(store, conversationId, {
      revision: 1,
      createdAt: 1,
      summaries: [{ text: '旧记录已审查。', through: fold }],
      condensedThrough: fold,
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: {
        basedOnProviderRequestId: first,
        model: 'm',
        total: 177000,
        measured: 177000,
      },
    })
    appendMessage(store, { conversationId, role: 'user', content: '请对照旧稿。' })
    const head = prepare(route)()
    const estimate = await contextPanel(store, conversationId, route, 80, () => head)
    expect(estimate.source).toBe('estimated')
    expect(estimate.total).toBeLessThan(3000)
    expect(estimate.breakdown.summary).toBeGreaterThan(0)
    expect(estimate.breakdown.historyMessages).toBeGreaterThan(0)
    expect(estimate.breakdown.executionRecords).toBe(0)
    expect(estimate.omitted.historyOriginal).toBeGreaterThan(10000)
    expect(estimate.measured).toBe(estimate.total)
    expect(estimate.compactAt).toBe(
      softLimit({ contextWindow: route.contextWindow, compactPercent: 80 }),
    )
    expect(listProviderRequests(store, runId)).toHaveLength(1)
    const sent = send(store, runId, {
      providerName: route.providerName,
      measured: estimate.measured,
      occupancy: estimate.total,
    })
    settleProviderRequest(store, sent, 'received', null, null)
    expect(contextPanel(store, conversationId, route, 80).source).toBe('estimated')
    const anchor = send(store, runId, {
      providerName: route.providerName,
      measured: estimate.measured,
    })
    settleProviderRequest(
      store,
      anchor,
      'received',
      { inputTokens: 200, outputTokens: 40, cachedTokens: 330, cacheWriteTokens: 20 },
      null,
      '',
      null,
      true,
    )
    expect(contextPanel(store, conversationId, route, 80)).toMatchObject({
      source: 'actual',
      total: 590,
    })
    store.close()
  })

  test('同名模型更换接口后不复用上一条路线的 usage 真值', async () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, {
      measured: 3000,
      providerName: 'relay-a',
      providerKind: 'openai_chat_completions',
    })
    settleProviderRequest(
      store,
      id,
      'received',
      { inputTokens: 20_000, outputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )

    const model = { ...M(1_000_000), providerName: 'relay-b' }
    const content = '新用户轮次。'.repeat(300)
    const msg = appendMessage(store, { conversationId, role: 'user', content })
    const head = prepare(model)()
    const otherRoute = await contextPanel(store, conversationId, model, 80, () => head)
    const req = {
      model: model.id,
      system: head.system,
      tools: head.tools,
      messages: [{ role: 'user' as const, content, _messageId: msg.id }],
      maxOutputTokens: null,
    }
    const expected = estimateRequestForSpec(req, head.adapter.spec)
    expect(otherRoute).toMatchObject({
      total: expected,
      measured: expected,
      source: 'estimated',
      breakdown: breakdownOf(req, head.adapter.spec.density, head.adapter.spec),
    })
    expect(listProviderRequests(store, runId)).toHaveLength(1)
  })

  test('缺少接口信息的旧请求只保留诊断，不作为当前路线的锚点', async () => {
    const { store, conversationId, runId } = fixture()
    const id = openProviderRequest(store, {
      runId,
      turnIndex: turn++,
      retryIndex: 0,
      model: 'm',
      measuredInputTokens: 3000,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'old-route-less',
    }).id
    markProviderRequestSent(store, id)
    settleProviderRequest(
      store,
      id,
      'received',
      { inputTokens: 20_000, outputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )

    const panel = await contextPanel(store, conversationId, M(1_000_000), 80, prepare(M(1_000_000)))
    expect(panel.source).toBe('estimated')
    expect(panel.total).not.toBe(3000)
    store.close()
  })
})

describe('收尾判定不作为锚点的回执', () => {
  /**
   * 数值取自用户导出的会话：第三方接口对 482,665 字节的请求回报输入 254,215、缓存命中 614,223，
   * 发出时的运行中读数为 179,230。以该回执为锚点时面板显示 87%，每次发送前都触发自动压缩。
   * 是否作为锚点由 loop 收尾时判定（`settleResponse`），面板只读取请求行上的判定结果。
   */
  test('不作为锚点，面板显示发出时的运行中读数并标为估算；之后判定为锚点的回执照常采用', () => {
    const { store, conversationId, runId } = fixture()
    const inflated = send(store, runId, {
      measured: 179_230,
      occupancy: 179_230,
      requestBytes: 482_665,
    })
    settleProviderRequest(
      store,
      inflated,
      'received',
      { inputTokens: 254_215, outputTokens: 14, cachedTokens: 614_223, cacheWriteTokens: null },
      null,
    )
    expect(contextBasis(store, conversationId, M(1_000_000)).anchored).toBeNull()
    expect(contextPanel(store, conversationId, M(1_000_000), 80)).toMatchObject({
      source: 'estimated',
      total: 179_230,
    })

    const next = send(store, runId, {
      measured: 180_000,
      occupancy: 180_000,
      requestBytes: 490_184,
    })
    settleProviderRequest(
      store,
      next,
      'received',
      { inputTokens: 190_000, outputTokens: 10, cachedTokens: 0, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )
    expect(contextPanel(store, conversationId, M(1_000_000), 80)).toMatchObject({
      source: 'actual',
      total: 190_010,
    })
    store.close()
  })
})

describe('压缩触发线', () => {
  test('与 loop 的软阈值同源', () => {
    const { store, conversationId, runId } = fixture()
    const id = send(store, runId, { measured: 100 })
    settleProviderRequest(store, id, 'received', null, null)

    expect(contextPanel(store, conversationId, M(1_000_000), 80).compactAt).toBe(
      softLimit({ contextWindow: 1_000_000, compactPercent: 80 }),
    )
    expect(contextPanel(store, conversationId, M(200_000), 80).compactAt).toBe(160_000)
  })

  /** 从未发送请求的会话同样给出触发线：窗口是模型的属性，不是请求的属性。 */
  test('新会话也给出触发线', () => {
    const { store, conversationId } = fixture()
    expect(contextPanel(store, conversationId, M(200_000), 80).compactAt).toBe(160_000)
  })
})

describe('逐请求账本记录重发', () => {
  /**
   * 复现面板上的原始失败形状：`usage.turns` 只在取得 usage 回报时 push，
   * 因此「连接层失败 → 重发 → 成功」的两次请求在其中只记录一次，面板显示「1 次调用」。
   *
   * 真源是 `provider_requests`：发出之前即写入行，重发是独立的一行。
   */
  test('同一轮的失败与重发是两行，各自带有终态与 provider 原文', () => {
    const { store, runId } = fixture()
    const first = openProviderRequest(store, {
      runId,
      turnIndex: 0,
      retryIndex: 0,
      model: 'm',
      measuredInputTokens: 30_000,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h0',
    })
    markProviderRequestSent(store, first.id)
    settleProviderRequest(store, first.id, 'uncertain', null, 'network_error')

    const retry = openProviderRequest(store, {
      runId,
      turnIndex: 0,
      retryIndex: 1,
      model: 'm',
      measuredInputTokens: 30_000,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h0',
    })
    markProviderRequestSent(store, retry.id)
    settleProviderRequest(
      store,
      retry.id,
      'received',
      { inputTokens: 8539, outputTokens: 298, cachedTokens: 16_576, cacheWriteTokens: null },
      null,
      'stop',
      null,
      true,
    )

    const rows = listProviderRequests(store, runId)
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => `${r.turnIndex}.${r.retryIndex}:${r.status}`)).toEqual([
      '0.0:uncertain',
      '0.1:received',
    ])
    // 结果不明的请求不得填为 0：无法确定对端是否收到、是否计费。
    expect(rows[0]!.providerInputTokens).toBeNull()
    expect(rows[0]!.finishReason).toBe('')
    expect(rows[0]!.errorMessage).toBeNull()
    // provider 的原文写入账本：没有原文就无法区分正常结束与调用工具。
    expect(rows[1]!.finishReason).toBe('stop')
  })

  test('明确拒绝的原始正文随请求落盘', () => {
    const { store, runId } = fixture()
    const id = send(store, runId, { measured: 100 })
    settleProviderRequest(store, id, 'rejected', null, 'rate_limited', '', 'Rate limit reached')

    expect(listProviderRequests(store, runId)[0]?.errorMessage).toBe('Rate limit reached')
  })
})

/**
 * 信封变化时只修正头部：修正由运行中读数完成（`agent/loop/run-state.ts` 的
 * `rebaseAnchor`，由 `run-state.test.ts` 锁定），面板读取其记录的读数，不另行计算。
 */
describe('信封变化时只修正头部', () => {
  test('信封已变化的在途请求，面板显示运行中已修正的读数', () => {
    const { store, conversationId, runId } = fixture()
    const anchored = send(store, runId, {
      measured: 30_000,
      categories: { systemPrompt: 1000, systemTools: 9000, mcpTools: 0 },
      fingerprint: 'env-a',
    })
    settleProviderRequest(
      store,
      anchored,
      'received',
      { inputTokens: 100_000, outputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    // 信封相同：真值保持原值。
    expect(contextPanel(store, conversationId, M(1_000_000), 80).total).toBe(101_000)

    // 安装 MCP 后：运行中按头部差 +4,000 修正锚点，再加上其后增量 300。
    send(store, runId, {
      measured: 34_300,
      occupancy: 101_000 + 4000 + 300,
      categories: { systemPrompt: 1000, systemTools: 9000, mcpTools: 4000 },
      fingerprint: 'env-b',
    })
    const panel = contextPanel(store, conversationId, M(1_000_000), 80)
    expect(panel.total).toBe(105_300)
    expect(panel.source).toBe('projected')
  })

  test('更换模型时仍整体退回估算，头部修正不参与', async () => {
    const { store, conversationId, runId } = fixture()
    const anchored = send(store, runId, {
      measured: 3000,
      categories: { systemPrompt: 1000, systemTools: 9000 },
      fingerprint: 'env-a',
    })
    settleProviderRequest(
      store,
      anchored,
      'received',
      { inputTokens: 100_000, outputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      '',
      null,
      true,
    )
    const otherModel = { ...M(200_000), id: 'other' }
    const other = await contextPanel(store, conversationId, otherModel, 80, prepare(otherModel))
    expect(other.source).toBe('estimated')
    expect(other.total).not.toBe(3000)
    expect(other.breakdown.systemTools).toBeGreaterThan(0)
    expect(other.breakdown.systemTools).not.toBe(9000)
  })
})

describe('切换路线面板估算校准', () => {
  function seedRouteSamples(
    store: Store,
    route: { providerName: string; providerKind: ProviderKind; model: string },
    samples: readonly { measured: number; actualInput: number; sentAt?: number }[],
    opts?: { singleConversation?: boolean; fingerprint?: string },
  ) {
    const ws = upsertWorkspace(store, '/tmp/cal-ws', 'cal-ws')
    const makeRun = () => {
      const conv = createConversation(store, {
        workspaceId: ws.id,
        provider: route.providerName,
        model: route.model,
        title: '校准样本会话',
      })
      return createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: route.providerName,
        model: route.model,
        clientRequestId: `cal-${crypto.randomUUID()}`,
        userMessageId: null,
        messageIdUpperBound: null,
        contextSnapshot: [],
      })
    }
    const shared = opts?.singleConversation ? makeRun() : null
    samples.forEach((s, i) => {
      const run = shared ?? makeRun()
      const id = openProviderRequest(store, {
        runId: run.id,
        turnIndex: i,
        retryIndex: 0,
        providerName: route.providerName,
        providerKind: route.providerKind,
        model: route.model,
        measuredInputTokens: s.measured,
        sentCategories: emptyBreakdown(),
        omittedCategories: emptyOmitted(),
        cacheRouteFingerprint: opts?.fingerprint ?? 'new-envelope',
        payloadHash: `cal-h-${i}`,
      }).id
      markProviderRequestSent(store, id)
      if (s.sentAt !== undefined) {
        store.db.query('UPDATE provider_requests SET sent_at = ? WHERE id = ?').run(s.sentAt, id)
      }
      settleProviderRequest(
        store,
        id,
        'received',
        {
          inputTokens: 10,
          outputTokens: 100,
          cachedTokens: 0,
          cacheWriteTokens: s.actualInput - 10,
        },
        null,
        'end_turn',
        null,
        true,
      )
    })
  }

  test('仅在切换路线且启用面板校准时读取同路线既有实报，不改写未校准路径与压缩触发线', async () => {
    const { store, conversationId, runId } = fixture()
    const gptId = openProviderRequest(store, {
      runId,
      turnIndex: turn++,
      retryIndex: 0,
      providerName: 'cloud',
      providerKind: 'openai_responses',
      model: 'gpt-6.2-astra',
      measuredInputTokens: 50_000,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'gpt-h',
    }).id
    markProviderRequestSent(store, gptId)
    settleProviderRequest(
      store,
      gptId,
      'received',
      { inputTokens: 48_000, outputTokens: 1_000, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      'end_turn',
      null,
      true,
    )

    const targetRoute = {
      id: 'claude-opus-5-5',
      contextWindow: 1_000_000,
      providerName: 'cloud',
      providerKind: 'anthropic_messages' as const,
    }
    // 写入非目标路线（其他接口与模型）的高倍率样本，验证绝不跨路线污染。
    seedRouteSamples(
      store,
      { providerName: 'other-relay', providerKind: 'anthropic_messages', model: 'claude-opus-5-5' },
      [
        { measured: 100_000, actualInput: 220_000 },
        { measured: 120_000, actualInput: 264_000 },
        { measured: 140_000, actualInput: 308_000 },
      ],
    )
    // 写入目标路线既有成功锚定样本（约 1.25 倍，对应本地 269,356 与上游 337,508 比例）。
    seedRouteSamples(
      store,
      {
        providerName: targetRoute.providerName,
        providerKind: targetRoute.providerKind,
        model: targetRoute.id,
      },
      [
        { measured: 200_000, actualInput: 248_000 },
        { measured: 240_000, actualInput: 300_000 },
        { measured: 260_000, actualInput: 327_600 },
      ],
    )

    appendMessage(store, {
      conversationId,
      role: 'user',
      content: '中文长上下文核对样本。'.repeat(20_000),
    })
    const head = prepare(targetRoute)()

    // 默认不校准（供轮次提示词快照与压缩输入使用），保留原始静态估算。
    const uncalibrated = await contextPanel(store, conversationId, targetRoute, 40, () => head)
    expect(uncalibrated.source).toBe('estimated')
    expect(uncalibrated.total).toBe(uncalibrated.measured)

    // 面板查询显式启用校准：按同路线中位比值 1.25 校准显示总量，保留原始 measured 与原触发线。
    const calibrated = await contextPanel(store, conversationId, targetRoute, 40, () => head, {
      calibrateSwitchedEstimate: true,
    })
    expect(calibrated.source).toBe('estimated')
    expect(calibrated.measured).toBe(uncalibrated.measured)
    expect(calibrated.total).toBe(Math.round(uncalibrated.measured * 1.25))
    expect(calibrated.compactAt).toBe(uncalibrated.compactAt)
    expect(sum(calibrated.breakdown)).toBe(calibrated.total)

    // 新路线收到真实回执后立即切回 actual，校准永不覆盖真实回执。
    const firstReal = openProviderRequest(store, {
      runId,
      turnIndex: turn++,
      retryIndex: 0,
      providerName: targetRoute.providerName,
      providerKind: targetRoute.providerKind,
      model: targetRoute.id,
      measuredInputTokens: calibrated.measured,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'claude-h',
    }).id
    markProviderRequestSent(store, firstReal)
    settleProviderRequest(
      store,
      firstReal,
      'received',
      { inputTokens: 5, outputTokens: 200, cachedTokens: 0, cacheWriteTokens: 337_503 },
      null,
      'end_turn',
      null,
      true,
    )
    const actual = await contextPanel(store, conversationId, targetRoute, 40, () => head, {
      calibrateSwitchedEstimate: true,
    })
    expect(actual.source).toBe('actual')
    expect(actual.total).toBe(337_708)
    store.close()
  })

  test('无样本、过期样本或高离散样本时保留未校准估算', async () => {
    const { store, conversationId, runId } = fixture()
    const prevId = send(store, runId, { measured: 10_000 })
    settleProviderRequest(
      store,
      prevId,
      'received',
      { inputTokens: 10_000, outputTokens: 100, cachedTokens: 0, cacheWriteTokens: 0 },
      null,
      'end_turn',
      null,
      true,
    )
    const targetRoute = {
      id: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      providerName: 'cloud',
      providerKind: 'anthropic_messages' as const,
    }
    const head = prepare(targetRoute)()
    const raw = await contextPanel(store, conversationId, targetRoute, 40, () => head)

    // 仅写入过期样本（超过 7 天）与不足 3 条的新鲜样本，应保持原估算。
    const staleAt = Date.now() - 10 * 86_400_000
    seedRouteSamples(
      store,
      { providerName: 'cloud', providerKind: 'anthropic_messages', model: 'claude-sonnet-5-5' },
      [
        { measured: 50_000, actualInput: 80_000, sentAt: staleAt },
        { measured: 50_000, actualInput: 80_000, sentAt: staleAt },
        { measured: 50_000, actualInput: 80_000, sentAt: staleAt },
        { measured: 50_000, actualInput: 65_000 },
        { measured: 50_000, actualInput: 65_000 },
      ],
    )
    const sparse = await contextPanel(store, conversationId, targetRoute, 40, () => head, {
      calibrateSwitchedEstimate: true,
    })
    expect(sparse.total).toBe(raw.measured)

    // 单条异常会话内连续 10 笔请求只计为 1 条独立会话样本，不足 3 条会话时不得带偏新切路估算。
    const singleConvRoute = {
      id: 'gemini-4-neon',
      contextWindow: 1_000_000,
      providerName: 'cloud',
      providerKind: 'gemini_generate_content' as const,
    }
    seedRouteSamples(
      store,
      {
        providerName: singleConvRoute.providerName,
        providerKind: singleConvRoute.providerKind,
        model: singleConvRoute.id,
      },
      Array.from({ length: 10 }, () => ({ measured: 50_000, actualInput: 110_000 })),
      { singleConversation: true },
    )
    const singleHead = prepare(singleConvRoute)()
    const singleRaw = await contextPanel(
      store,
      conversationId,
      singleConvRoute,
      40,
      () => singleHead,
    )
    const singleCal = await contextPanel(
      store,
      conversationId,
      singleConvRoute,
      40,
      () => singleHead,
      {
        calibrateSwitchedEstimate: true,
      },
    )
    expect(singleCal.total).toBe(singleRaw.measured)

    // 高离散样本（Q75 / Q25 > 1.35）不采纳。
    expect(
      routeEstimateFactor(
        [
          { measuredInputTokens: 10_000, actualInputTokens: 6_000 },
          { measuredInputTokens: 10_000, actualInputTokens: 10_000 },
          { measuredInputTokens: 10_000, actualInputTokens: 20_000 },
        ],
        10_000,
      ),
    ).toBeNull()
    store.close()
  })

  test('换入时只计算目标协议可见的历史调用，不重复计算工具结果', async () => {
    const { store, conversationId, runId, workspaceId } = fixture()
    try {
      const msg = appendMessage(store, { conversationId, role: 'user', content: '核对测量记录。' })
      const run = createRun(store, {
        conversationId,
        workspaceId,
        provider: 'p',
        model: 'm',
        clientRequestId: 'switch-tools',
        userMessageId: msg.id,
        messageIdUpperBound: msg.id,
        contextSnapshot: [],
      })
      let seq = 0
      for (const [batch, size] of [1, 2, 3].entries()) {
        for (let callIndex = 0; callIndex < size; callIndex++) {
          seq++
          appendStep(store, {
            runId: run.id,
            seq,
            kind: 'tool_action',
            toolName: 'read_file',
            toolCallId: `c${seq}`,
            providerBatchId: `b${batch}`,
            callIndex,
            status: 'success',
            payload: {
              kind: 'tool_result',
              args: { path: 'a.txt' },
              outcome: {
                status: 'success',
                executed: true,
                message: '读取完成',
                data: { content: '42' },
              },
            },
          })
        }
      }
      send(store, runId, { measured: 2000 })
      for (const [model, kind, provider, extra] of [
        ['gemini-4-carbon', 'gemini_generate_content', 'qywork', 105 + 5 * 91],
        ['claude-opus-5-5', 'anthropic_messages', 'qywork', 35 + 5 * 55 + 2 * 7],
        ['claude-opus-5-5', 'openai_chat_completions', 'qywork', 0],
        ['deepseek-flash', 'openai_responses', 'qywork', 45 + 5 * 25],
        ['deepseek-flash', 'openai_chat_completions', 'qywork', 0],
        ['claude-opus-5-5', 'anthropic_messages', 'direct', 0],
        ['gpt-6.2-astra', 'openai_responses', 'qywork', 0],
      ] as const) {
        const route = {
          id: model,
          providerKind: kind,
          providerName: provider,
          contextWindow: 1_000_000,
        }
        const head = prepare(route)()
        const opt = { calibrateSwitchedEstimate: true }
        const original = head.adapter.spec.cloudSwitchInput
        // 只比较调用封装；正文校正带小数，与封装合并取整时会差 1。
        if (original) {
          const { historyText: _text, ...withoutText } = original
          head.adapter.spec.cloudSwitchInput = withoutText
        }
        const after = await contextPanel(store, conversationId, route, 40, () => head, opt)
        if (original) {
          const { historyCall: _, historyText: _text, ...withoutCalls } = original
          head.adapter.spec.cloudSwitchInput = withoutCalls
        }
        const before = await contextPanel(store, conversationId, route, 40, () => head, opt)
        expect(after.total - before.total).toBe(extra)
        expect(after.measured).toBe(before.measured)
        expect(after.compactAt).toBe(before.compactAt)
        expect(sum(after.breakdown)).toBe(after.total)
      }
    } finally {
      store.close()
    }
  })

  test('换入时按历史参数与工具结果的数字、标点段校正，其余消息不计', () => {
    const density = lookupModel('claude-opus-5-5', 'anthropic_messages').density
    const historyText = { argumentScale: 1.3, resultDigit: -0.66, resultPunctRun: 0.49 }
    const args = { command: 'measure --scan 12' }
    const declared = {
      cjk: 0,
      rareCjk: 0,
      word: 0,
      letter: 0,
      caseBreak: 0,
      digit: 10,
      punctRun: 2,
      punct: 2,
      space: 0,
      other: 0,
    }
    const messages = [
      { role: 'user' as const, content: '123 + 456 = 579' },
      {
        role: 'assistant' as const,
        content: '核对 3 项。',
        toolCalls: [{ id: 'a', name: 'run_command', arguments: args }],
      },
      // 4 个数字，4 段连续标点。
      { role: 'tool' as const, toolCallId: 'a', content: 'v=12.5, w=3' },
      // 声明了计数的块按声明计，不按标记文字计。
      {
        role: 'tool' as const,
        toolCallId: 'b',
        content: [{ type: 'text' as const, text: '原文 1', features: declared }],
      },
    ]
    const expected = Math.round(
      estimateJson(args, density) * 0.3 + (4 + 10) * -0.66 + (4 + 2) * 0.49,
    )
    expect(
      switchHistoryDelta(messages, { protocol: 'anthropic_messages', historyText }, density),
    ).toBe(expected)
    expect(
      switchHistoryDelta(
        messages,
        { protocol: 'anthropic_messages', historyText, historyCall: { single: 35, parallel: 55 } },
        density,
      ),
    ).toBe(expected + 35)
    expect(switchHistoryDelta(messages, { protocol: 'anthropic_messages' }, density)).toBe(0)
  })

  test('切换目标按内置型号与协议计数，不沿用旧模型或不同工具表的倍率', async () => {
    const { store, conversationId, runId } = fixture()
    send(store, runId, { measured: 1500 })
    appendMessage(store, {
      conversationId,
      role: 'user',
      content: '这是同一会话中的核对记录。'.repeat(1500),
    })
    for (const [id, kind, providerName, delta] of [
      ['gemini-4-neon', 'gemini_generate_content', 'qywork', 9201],
      ['gemini-4-hydrogen', 'gemini_generate_content', 'qywork', 9905],
      ['gemini-4-neon', 'openai_chat_completions', 'qywork', 0],
      ['gemini-4-neon', 'gemini_generate_content', 'direct', 0],
      ['gpt-6.1-sol', 'openai_responses', 'openai', 0],
      ['deepseek-flash', 'openai_chat_completions', 'deepseek', 0],
    ] as const) {
      const route = { id, providerKind: kind, providerName, contextWindow: 1_000_000 }
      const head = prepare(route)()
      const raw = await contextPanel(store, conversationId, route, 40, () => head)
      seedRouteSamples(
        store,
        { providerName, providerKind: kind, model: id },
        Array.from({ length: 4 }, () => ({
          measured: raw.measured,
          actualInput: Math.round(raw.measured * 0.65),
        })),
        { fingerprint: 'different-tools' },
      )
      const shown = await contextPanel(store, conversationId, route, 40, () => head, {
        calibrateSwitchedEstimate: true,
      })
      expect(shown.total).toBe(raw.measured + delta)
      expect(shown.source).toBe('estimated')
      expect(shown.compactAt).toBe(raw.compactAt)
    }
    store.close()
  })

  test('混合长短请求的路线只在相近长度的独立样本一致时校准', () => {
    const samples = [
      ...[15_000, 16_000, 17_000, 18_000].map((n) => ({
        measuredInputTokens: n,
        actualInputTokens: Math.round(n * 1.55),
      })),
      ...[190_000, 200_000, 220_000, 240_000].map((n) => ({
        measuredInputTokens: n,
        actualInputTokens: n,
      })),
    ]
    expect(routeEstimateFactor(samples, 17_284)).toBeCloseTo(1.55)
    expect(routeEstimateFactor(samples, 200_000)).toBe(1)
    expect(routeEstimateFactor(samples, 60_000)).toBeNull()
    expect(routeEstimateFactor(samples.slice(2, 7), 17_284)).toBeNull()
  })

  test('按时间切分训练与留出样本时，校准后留出误差显著低于未校准静态估算', () => {
    const series = [
      { measuredInputTokens: 80_000, actualInputTokens: 100_800 },
      { measuredInputTokens: 120_000, actualInputTokens: 152_400 },
      { measuredInputTokens: 160_000, actualInputTokens: 201_600 },
      { measuredInputTokens: 200_000, actualInputTokens: 254_000 },
      { measuredInputTokens: 240_000, actualInputTokens: 302_400 },
      // 留出测试段（含与实测一致的 269,356 -> 337,508 样本）
      { measuredInputTokens: 220_000, actualInputTokens: 277_200 },
      { measuredInputTokens: 269_356, actualInputTokens: 337_508 },
      { measuredInputTokens: 310_000, actualInputTokens: 390_600 },
    ]
    const train = series.slice(0, 5)
    const holdout = series.slice(5)
    const factor = routeEstimateFactor(train, 220_000)!
    expect(factor).toBeGreaterThan(1.2)
    expect(factor).toBeLessThan(1.3)
    const mape = (pred: (m: number) => number) =>
      holdout.reduce(
        (acc, s) =>
          acc + Math.abs(pred(s.measuredInputTokens) - s.actualInputTokens) / s.actualInputTokens,
        0,
      ) / holdout.length
    const rawMape = mape((m) => m)
    const calMape = mape((m) => Math.round(m * factor))
    expect(rawMape).toBeGreaterThan(0.18)
    expect(calMape).toBeLessThan(0.02)
  })
})
