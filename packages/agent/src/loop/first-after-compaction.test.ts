/**
 * 压后首个请求的约束范围。
 *
 * 覆盖范围：`loop/run-state.ts` 的 `firstAfterCompaction` 状态、`loop/compact.ts` 的置位与
 * `loop/turn-end.ts` 的 `settleResponse` 清除，以及 `loop/tool-wave.ts` 的投递额度。
 *
 * 迟报用量（工具调用 + usage.lookup）不写入锚点，修复前压后首个请求的硬顶对后续每个请求持续生效。
 */
import { describe, expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter, ProviderEvent, WireMessage, WireToolCall } from '@qywork/ai'
import { estimateMessages, estimateRequestForSpec, lookupModel, ProviderError } from '@qywork/ai'
import type { CompactionOutcome } from '../compaction.ts'
import { batchRemaining, COMPACTION_HARD_CAP_TOKENS } from '../delivery.ts'
import type { CompactionPort } from '../index.ts'
import { AgentLoop } from '../index.ts'
import { ToolRegistry } from '../registry.ts'
import { baseCtx, call, noopPersistence } from './fixtures.test-helper.ts'

const spec = lookupModel('claude-opus-5', 'anthropic_messages')
const SOFT_LIMIT = 800_000
const SUMMARY_TEXT = '摘'.repeat(120_000)
const historyMessage: WireMessage = {
  role: 'user',
  content: '旧历史',
  _messageId: 'ms_old',
}

type FirstUsage = 'immediate' | 'deferred' | 'missing'

function compacted(
  total: number,
  measured: number,
): Extract<CompactionOutcome, { status: 'compacted' }> {
  return {
    status: 'compacted',
    summarized: false,
    manifest: {
      revision: 1,
      summaries: [],
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
      contextAfter: { basedOnProviderRequestId: null, model: spec.id, total, measured },
    },
  }
}

function registryWith(rooms: number[]): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register({
    name: 'grab',
    description: '记录投递额度并返回较大的结果。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    verb: '读取',
    category: 'context',
    facet: '测试',
    summary: '测试夹具',
    permissionEffect: 'internal_control',
    async fn(_args, ctx) {
      rooms.push(batchRemaining(ctx))
      return { status: 'success', message: '结果'.repeat(10_000) }
    },
  })
  return registry
}

function usageEvent(mode: FirstUsage): ProviderEvent | null {
  if (mode === 'missing') return null
  const usage = {
    source: 'provider' as const,
    inputTokens: 140_000,
    outputTokens: 5,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: 0,
  }
  if (mode === 'immediate') return { type: 'usage', usage }
  return {
    type: 'usage',
    usage,
    lookup: { responseId: 'resp_1', read: async () => 'pending' },
  }
}

function scriptedAdapter(mode: FirstUsage): LlmAdapter {
  let turn = 0
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      const first = turn++ === 0
      yield { type: 'request_prepared', measuredInputTokens: estimateRequestForSpec(req, spec) }
      yield { type: 'response_started', headersAt: Date.now() }
      if (first) {
        const calls: WireToolCall[] = [call('grab')]
        yield { type: 'tool_calls', calls, at: Date.now() }
        const usage = usageEvent(mode)
        if (usage) yield usage
        yield { type: 'done', stopReason: 'tool_use', rawStopReason: 'tool_use' }
      } else {
        yield { type: 'text_delta', delta: '完成', at: Date.now() }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'end_turn' }
      }
    },
  }
}

/** 压缩投影：把旧历史替换为一段摘要，新产生的 transcript 保留。 */
function projectHistory(messages: WireMessage[]): WireMessage[] {
  return messages.map((m) => (m._messageId === 'ms_old' ? { ...m, content: SUMMARY_TEXT } : m))
}

async function runAfterCompaction(mode: FirstUsage) {
  const rooms: number[] = []
  const sent: number[] = []
  const errors: string[] = []
  const state = { runs: 0, folded: false }
  const compaction: CompactionPort = {
    project: (messages) => (state.folded ? projectHistory(messages) : messages),
    async run(input) {
      state.runs++
      const base = input.estimatedOccupancy - estimateMessages([historyMessage], spec.density)
      const projected = input.measure(projectHistory)
      state.folded = true
      return compacted(140_000, base + projected)
    },
  }
  const persist = noopPersistence()
  persist.openRequest = (input) => {
    sent.push(input.occupancyTokens!)
    return `pr_${sent.length}`
  }
  const loop = new AgentLoop({
    adapter: scriptedAdapter(mode),
    registry: registryWith(rooms),
    systemPrompt: 'sys',
    persist,
    makeToolContext: (runId) => baseCtx(runId),
    compaction,
    sleep: async () => {},
  })
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_first_after' as never,
    history: [historyMessage],
    anchor: {
      tokens: 900_000,
      throughMessageId: 'ms_old' as never,
      model: spec.id,
      headTokens: 0,
      prompt: 900_000,
      measured: 0,
      envelopeFingerprint: null,
    },
    signal: new AbortController().signal,
  })) {
    if (ev.type === 'run.error') errors.push(ev.message)
  }
  return { rooms, sent, errors, runs: state.runs }
}

test('摘要失败后仍超过软阈值：同批工具仍能投递结果，小幅增长不立即重复压缩', async () => {
  const rooms: number[] = []
  const requests: ChatRequest[] = []
  const adapter = scriptedAdapter('missing')
  let attempts = 0
  const loop = new AgentLoop({
    adapter: {
      ...adapter,
      stream(req) {
        requests.push(req)
        return adapter.stream(req)
      },
    },
    registry: registryWith(rooms),
    systemPrompt: 'sys',
    persist: noopPersistence(),
    makeToolContext: baseCtx,
    compaction: {
      project: (messages) => messages,
      async run() {
        attempts++
        return { status: 'failed', reasonCode: 'summary_error', message: '请求超时' }
      },
    },
  })
  const events = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_partial' as never,
    history: [historyMessage],
    contextEstimate: {
      basedOnProviderRequestId: null,
      model: spec.id,
      total: 850_000,
      measured: 1,
    },
    signal: new AbortController().signal,
  }))
    events.push(ev)
  expect(attempts).toBe(1)
  expect(events.find((e) => e.type === 'compaction' && e.phase === 'failed')).toMatchObject({
    reasonCode: 'summary_error',
    message: '请求超时',
  })
  expect(rooms[0]).toBeGreaterThan(0)
  expect(rooms[0]).toBeLessThan(150_000)
  expect(requests).toHaveLength(2)
  expect(requests[1]?.messages.at(-1)?.role).toBe('tool')
  expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
})

describe('自动压缩失败后仍能在同一轮恢复', () => {
  for (const { partial, window } of [
    { partial: false, window: 1_050_000 },
    { partial: true, window: 1_050_000 },
    { partial: false, window: 610_000 },
  ]) {
    test(`${partial ? '仅完成收纳' : '未产生投影'}：窗口 ${window} 内持续增长可重新压缩`, async () => {
      const rooms: number[] = []
      const sent: number[] = []
      const attempts: number[] = []
      const persist = noopPersistence()
      persist.openRequest = (row) => {
        sent.push(row.occupancyTokens!)
        return `pr_${sent.length}`
      }
      const totals = [490_606, 501_000, window === 610_000 ? 550_000 : 651_000]
      const history = [{ ...historyMessage, content: '历'.repeat(409_000) }]
      const project = (messages: WireMessage[]) =>
        attempts.length > 1 ? messages.filter((m) => m._messageId !== 'ms_old') : messages
      const adapter: LlmAdapter = {
        ...scriptedAdapter('immediate'),
        spec: { ...spec, contextWindow: window },
        async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
          yield { type: 'request_prepared', measuredInputTokens: estimateRequestForSpec(req, spec) }
          const n = sent.length
          if (n > totals.length) {
            yield { type: 'text_delta', delta: '完成', at: Date.now() }
            yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
            return
          }
          yield { type: 'tool_calls', calls: [call('grab', { page: n })], at: Date.now() }
          yield {
            type: 'usage',
            usage: {
              source: 'provider',
              inputTokens: totals[n - 1]!,
              outputTokens: 5,
              cachedTokens: null,
              cacheWriteTokens: null,
              reasoningTokens: 0,
            },
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        },
      }
      const loop = new AgentLoop({
        adapter,
        registry: registryWith(rooms),
        systemPrompt: 'sys',
        persist,
        makeToolContext: baseCtx,
        compaction: {
          project,
          async run(i) {
            attempts.push(sent.length)
            if (attempts.length > 1) return compacted(90_000, i.measure(project))
            const failure = { reasonCode: 'summary_error', message: 'HTTP 400 请求无效' }
            if (!partial) return { status: 'failed', ...failure }
            return { ...compacted(483_434, i.estimatedOccupancy), ...failure }
          },
        },
      })
      const events = []
      for await (const ev of loop.run({
        compactPercent: window === 610_000 ? 75 : 45,
        runId: 'rn_resume' as never,
        history,
        anchor: {
          tokens: 485_238,
          throughMessageId: 'ms_old' as never,
          model: spec.id,
          headTokens: 0,
          prompt: 485_238,
          measured: 452_020,
          envelopeFingerprint: null,
        },
        signal: new AbortController().signal,
      }))
        events.push(ev)
      expect(attempts).toEqual([0, 3])
      expect(sent).toHaveLength(4)
      expect(sent[3]).toBeLessThan(COMPACTION_HARD_CAP_TOKENS)
      expect(rooms).toHaveLength(3)
      expect(rooms.every((room) => room > 0)).toBe(true)
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
    })
  }
})

describe('压后首个请求完成响应后解除硬顶约束', () => {
  for (const mode of ['deferred', 'immediate', 'missing'] as const) {
    test(`首个请求完成后（用量${mode}），占用在硬顶与软阈值之间的请求不压缩、不被拒绝，投递额度按软阈值计算`, async () => {
      const { rooms, sent, errors, runs } = await runAfterCompaction(mode)
      expect(sent).toHaveLength(2)
      expect(sent[0]!).toBeLessThan(COMPACTION_HARD_CAP_TOKENS)
      expect(sent[1]!).toBeGreaterThan(COMPACTION_HARD_CAP_TOKENS)
      expect(sent[1]!).toBeLessThan(SOFT_LIMIT)
      expect(runs).toBe(1)
      expect(errors).toEqual([])
      expect(rooms).toHaveLength(1)
      expect(rooms[0]!).toBeGreaterThan(500_000)
    })
  }
})

describe('压后首个请求被拒绝或失败时状态保持', () => {
  /** 413 被拒后由 413 分支压缩到 16 万，重发按首个请求硬顶拦截，不再发出第二次请求。 */
  test('首个请求 413 后被拒：压缩后重发仍按首个请求硬顶拦截', async () => {
    const rooms: number[] = []
    const sent: number[] = []
    const errors: string[] = []
    const bigHistory: WireMessage = {
      role: 'user',
      content: '历'.repeat(20_000),
      _messageId: 'ms_old',
    }
    const state = { runs: 0, folded: false }
    const compaction: CompactionPort = {
      project: (messages) =>
        state.folded ? messages.filter((m) => m._messageId !== 'ms_old') : messages,
      async run(input) {
        state.runs++
        const base = input.estimatedOccupancy - estimateMessages([bigHistory], spec.density)
        const projected = input.measure(() => [])
        state.folded = true
        return compacted(160_000, base + projected)
      },
    }
    const registry = registryWith(rooms)
    const initial = estimateRequestForSpec(
      {
        model: spec.id,
        system: [{ text: 'sys' }],
        messages: [bigHistory],
        tools: registry.schemas(),
        maxOutputTokens: spec.maxOutputTokens,
      },
      spec,
    )
    let attempts = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec,
      async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
        attempts++
        yield { type: 'request_prepared', measuredInputTokens: 0 }
        throw new ProviderError({
          provider: 'anthropic_messages',
          status: 413,
          code: 'invalid_request',
          message: 'Request Entity Too Large',
        })
      },
    }
    const persist = noopPersistence()
    persist.openRequest = (input) => {
      sent.push(input.occupancyTokens!)
      return `pr_${sent.length}`
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => baseCtx(runId),
      compaction,
    })
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_rejected' as never,
      history: [bigHistory],
      contextEstimate: {
        basedOnProviderRequestId: null,
        model: spec.id,
        total: 130_000,
        measured: initial,
      },
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'run.error') errors.push(ev.message)
    }
    expect(attempts).toBe(1)
    expect(state.runs).toBe(1)
    expect(sent).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('压后首个请求预计 160,000 token')
    expect(errors[0]).toContain('未发送')
  })

  /** 首个请求流中途出错（正文已显示）：状态不清除，续发的请求仍按压后首个请求判断。 */
  test('首个请求中途出错后续发：状态保持，占用越过硬顶时仍由压后首个请求拦截', async () => {
    const rooms: number[] = []
    const sent: number[] = []
    const errors: string[] = []
    const state = { runs: 0, folded: false }
    const compaction: CompactionPort = {
      project: (messages) => (state.folded ? projectHistory(messages) : messages),
      async run(input) {
        state.runs++
        if (state.runs > 1) return { status: 'skipped', reasonCode: 'nothing_to_fold' }
        const base = input.estimatedOccupancy - estimateMessages([historyMessage], spec.density)
        const projected = input.measure(projectHistory)
        state.folded = true
        return compacted(149_000, base + projected)
      },
    }
    let attempts = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec,
      async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        attempts++
        if (attempts > 1) {
          yield { type: 'request_prepared', measuredInputTokens: estimateRequestForSpec(req, spec) }
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'end_turn' }
          return
        }
        yield { type: 'request_prepared', measuredInputTokens: estimateRequestForSpec(req, spec) }
        yield { type: 'response_started', headersAt: Date.now() }
        yield { type: 'text_delta', delta: '中断前的正文。'.repeat(1000), at: Date.now() }
        throw new ProviderError({
          provider: 'anthropic_messages',
          status: 503,
          code: 'provider_unavailable',
          message: 'HTTP 503 服务不可用',
        })
      },
    }
    const persist = noopPersistence()
    persist.openRequest = (input) => {
      sent.push(input.occupancyTokens!)
      return `pr_${sent.length}`
    }
    const loop = new AgentLoop({
      adapter,
      registry: registryWith(rooms),
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => baseCtx(runId),
      compaction,
      sleep: async () => {},
    })
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_interrupted' as never,
      history: [historyMessage],
      anchor: {
        tokens: 900_000,
        throughMessageId: 'ms_old' as never,
        model: spec.id,
        headTokens: 0,
        prompt: 900_000,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'run.error') errors.push(ev.message)
    }
    expect(attempts).toBe(1)
    expect(sent).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('压后首个请求预计')
    expect(errors[0]).toContain('未发送')
  })
})
