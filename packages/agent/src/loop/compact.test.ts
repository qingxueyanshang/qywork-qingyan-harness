/**
 * 压缩与主循环的集成测试。
 *
 * `compaction.test.ts` 验证压缩算法本身；本文件验证**发送前检查 → 压缩 →
 * 重新装配**这条控制流确实能够执行。两者分开是因为前者是纯函数，后者需要构造占用压力，
 * 合在一起时，失败无法区分是算法错误还是调用链错误。
 *
 * 覆盖范围：`loop/compact.ts` 的压缩触发、容量恢复与压缩记录（含 `compaction.ts` 的 `compactionRecordOf`），
 * `loop/turn-end.ts` 的锚点准入，`loop/request.ts` 的 `assembleMessages`（压缩计量与发送的请求共用的装配）。其中「压缩后重发在账本中另记一行」用例接入真实
 * `Store`，同时覆盖 `store/repos/provider-requests.ts` 的 `openProviderRequest` 在同一轮多次发送时
 * 与 `uq_provider_run_turn` 的关系；其他用例都把该端口打桩为常量。
 */

import { describe, expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter, ProviderEvent, WireMessage } from '@qywork/ai'
import {
  builtinCatalog,
  classifyProviderError,
  DEFAULT_DENSITY,
  estimateMessages,
  estimateRequest,
  lookupModel,
} from '@qywork/ai'
import type { AgentEvent, MessageId, RunUsage } from '@qywork/core'
import { compactTierOf, RESEND_LIMIT } from '@qywork/core'
import {
  createConversation,
  createRun,
  listProviderRequests,
  markProviderRequestSent,
  openProviderRequest,
  Store,
  settleProviderRequest,
  upsertWorkspace,
} from '@qywork/store'
import type { CompactionOutcome } from '../compaction.ts'
import { stepStamp } from '../compaction.ts'
import { batchRemaining } from '../delivery.ts'
import type { CompactionPort, CompactionRunInput, LoopPersistence, ToolContext } from '../index.ts'
import { AgentLoop } from '../index.ts'
import { compactionEpoch, ToolRegistry } from '../registry.ts'
import { call, fakeAdapter } from './fixtures.test-helper.ts'
import { softLimit } from './request.ts'

/** 压缩 step 的写入快照，供进度与终态断言读取。 */
type RecordedCompaction = Parameters<LoopPersistence['recordCompaction']>[2]

function noopPersistence(recorded: RecordedCompaction[] = []): LoopPersistence {
  let seq = 0
  return {
    nextSeq: () => ++seq,
    markImagesUndelivered: () => [],
    markRequestHeaders: () => {},
    markRequestFirstEvent: () => {},
    markRequestContent: () => {},
    recordRequestDiagnostic: () => {},
    openTextStep: () => `st_${seq}`,
    openThinkingStep: () => `st_think_${seq}`,
    landUserStep: () => `st_user_${seq}`,
    failThinkingSteps: () => {},
    appendText: () => {},
    openToolStep: () => `st_${seq}`,
    markExecuting: () => {},
    settleTool: (_stepId, _status, outcome) => outcome,
    saveUsage: () => {},
    recordCompaction: (_runId, _seq, payload) => {
      recorded.push(payload)
    },
    openRequest: () => 'pr_test',
    markRequestSent: () => {},
    settleRequest: () => {},
  }
}

function makeCtx(): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv',
    runId: 'rn' as never,
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

function capacityError(): unknown {
  const err = new Error('prompt is too long: 213000 tokens > 200000 maximum') as Error & {
    status: number
  }
  err.status = 400
  return classifyProviderError('anthropic_messages', err)
}

function paramError(): unknown {
  const err = new Error('max_tokens must be less than or equal to 8192') as Error & {
    status: number
  }
  err.status = 400
  return classifyProviderError('anthropic_messages', err)
}

/** 前 N 次以给定错误失败，之后正常返回。用于验证「压缩后重发」确实发生。 */
function rejectingAdapter(rejectTimes: number, makeError = capacityError) {
  const state = { attempts: 0 }
  const adapter: LlmAdapter = {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec: lookupModel('claude-opus-5', 'anthropic_messages'),
    async *stream(_req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      state.attempts++
      if (state.attempts <= rejectTimes) throw makeError()
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      yield { type: 'text_delta', delta: '压缩后完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
  return { adapter, state }
}

/** 全程正常返回的 adapter。 */
function okAdapter(): LlmAdapter {
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec: lookupModel('claude-opus-5', 'anthropic_messages'),
    async *stream(_req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
}

const okOutcome: CompactionOutcome = {
  status: 'compacted',
  summarized: false,
  manifest: {
    revision: 1,
    summaries: [],
    compactedMessageCount: 0,
    facts: { filesTouched: [], openItems: [], userConstraints: [] },
    createdAt: 0,
  },
}

test.each([145_000, 150_000, 150_001])(
  '压后首请求按 manifest 估算 %i token：在硬顶内发送并切换真值，超过硬顶不发送',
  async (estimatedTotal) => {
    const spec = lookupModel('claude-opus-5', 'anthropic_messages')
    // 本地估算约 22 万：回报的输入量不超过估算的 1.5 倍加 2 万时，回执才作为锚点。
    const system = '系统提示。'.repeat(40_000)
    let compressed = false
    const recorded: number[] = []
    const persist = noopPersistence()
    persist.openRequest = (r) => {
      recorded.push(r.occupancyTokens!)
      return 'pr_compacted'
    }
    const loop = new AgentLoop({
      adapter: {
        kind: 'anthropic_messages',
        spec,
        transmits: { effort: true },
        async *stream(req) {
          expect(req.messages).toEqual([])
          yield {
            type: 'request_prepared',
            measuredInputTokens: estimateRequest(req, spec.density),
          }
          yield {
            type: 'usage',
            usage: {
              source: 'provider',
              inputTokens: 177_506,
              outputTokens: 3907,
              cachedTokens: 0,
              cacheWriteTokens: null,
              reasoningTokens: 0,
            },
          }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'end_turn' }
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: system,
      persist,
      makeToolContext: () => makeCtx(),
      compaction: {
        project: (messages) => (compressed ? [] : messages),
        async run() {
          compressed = true
          return {
            ...okOutcome,
            manifest: {
              ...okOutcome.manifest,
              contextAfter: {
                basedOnProviderRequestId: null,
                model: spec.id,
                total: estimatedTotal,
                measured: estimateRequest(
                  {
                    model: spec.id,
                    system: [{ text: system }],
                    messages: [],
                    tools: [],
                    maxOutputTokens: spec.maxOutputTokens,
                  },
                  spec.density,
                ),
              },
            },
          }
        },
      },
    })
    const readings: Extract<AgentEvent, { type: 'context' }>[] = []
    const errors: string[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_compacted' as never,
      history: [{ role: 'user', content: '旧历史', _messageId: 'ms_old' }],
      anchor: {
        tokens: 900_000,
        throughMessageId: 'ms_old',
        model: spec.id,
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'context') readings.push(ev)
      if (ev.type === 'run.error') errors.push(ev.message)
    }
    if (estimatedTotal > 150_000) {
      expect(recorded).toEqual([])
      expect(errors.join(' ')).toContain('未发送')
      return
    }
    expect(recorded).toEqual([estimatedTotal])
    expect(readings.map(({ tokens, source }) => ({ tokens, source }))).toEqual([
      { tokens: estimatedTotal, source: 'estimated' },
      { tokens: 181_413, source: 'actual' },
    ])
  },
)

/**
 * 成功压缩后增加输入导致首笔超过硬顶时先尝试压缩；摘要未完成时不按压缩成功的标准阻止发送。
 */
describe('压后首个请求超过硬顶时发送前再压缩一次', () => {
  const spec = lookupModel('claude-opus-5', 'anthropic_messages')
  const system = '系统提示。'.repeat(1_000)
  const measured = estimateRequest(
    {
      model: spec.id,
      system: [{ text: system }],
      messages: [],
      tools: [],
      maxOutputTokens: spec.maxOutputTokens,
    },
    spec.density,
  )
  const estimate = (total: number) => ({
    basedOnProviderRequestId: null,
    model: spec.id,
    total,
    measured,
  })
  const unreachable = '无法连接接口：检查接口地址与代理'
  const after = (total: number, extra: Partial<CompactionOutcome> = {}): CompactionOutcome =>
    ({
      ...okOutcome,
      ...extra,
      manifest: { ...okOutcome.manifest, contextAfter: estimate(total) },
    }) as CompactionOutcome

  async function runWith(before: number, outcome: CompactionOutcome) {
    const triggers: string[] = []
    const sent: number[] = []
    const errors: string[] = []
    const persist = noopPersistence()
    persist.openRequest = (r) => {
      sent.push(r.occupancyTokens!)
      return 'pr_after_compaction'
    }
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: system,
      persist,
      makeToolContext: () => makeCtx(),
      compaction: {
        project: () => [],
        async run(input) {
          triggers.push(input.trigger)
          return outcome
        },
      },
    })
    for await (const ev of loop.run({
      compactPercent: 60,
      runId: 'rn_after_compaction' as never,
      history: [{ role: 'user', content: '继续', _messageId: 'ms_continue' }],
      contextEstimate: estimate(before),
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'run.error') errors.push(ev.message)
    }
    return { triggers, sent, errors }
  }

  test('摘要补做成功：压缩后照常发送', async () => {
    expect(softLimit({ contextWindow: spec.contextWindow, compactPercent: 60 })).toBeGreaterThan(
      166_000,
    )
    expect(await runWith(166_000, after(66_000, { summarized: true }))).toEqual({
      triggers: ['recovery'],
      sent: [66_000],
      errors: [],
    })
  })

  test('补做摘要失败：只收纳或未产生新投影时均按窗口继续发送', async () => {
    const outcomes: CompactionOutcome[] = [
      after(166_000, { summarized: false, reasonCode: 'summary_error', message: unreachable }),
      { status: 'failed', reasonCode: 'summary_error', message: unreachable },
    ]
    for (const outcome of outcomes) {
      expect(await runWith(166_000, outcome)).toEqual({
        triggers: ['recovery'],
        sent: [166_000],
        errors: [],
      })
    }
  })

  test('自动压缩摘要失败：按完整窗口而非软阈值或压缩目标判断', async () => {
    const failed = { status: 'failed', reasonCode: 'summary_error', message: unreachable } as const
    expect(await runWith(650_000, failed)).toEqual({
      triggers: ['automatic'],
      sent: [650_000],
      errors: [],
    })
    const full = await runWith(spec.contextWindow, failed)
    expect(full.sent).toEqual([])
    expect(full.errors[0]).toContain('上下文超出模型窗口，未发送')
    expect(
      await runWith(spec.contextWindow, after(172_961, { reasonCode: 'insufficient_quota' })),
    ).toEqual({
      triggers: ['automatic'],
      sent: [172_961],
      errors: [],
    })
  })

  test('没有可压缩的内容：不发送，沿用必须保留内容超限的报错', async () => {
    expect(await runWith(166_000, { status: 'skipped', reasonCode: 'nothing_to_fold' })).toEqual({
      triggers: ['recovery'],
      sent: [],
      errors: [
        '压后首个请求预计 166,000 token，超过 150,000 token，未发送。请减少必须保留的输入后继续。',
      ],
    })
  })

  test('未超过硬顶：不压缩，直接发送', async () => {
    expect(await runWith(140_000, after(66_000, { summarized: true }))).toEqual({
      triggers: [],
      sent: [140_000],
      errors: [],
    })
  })
})

/**
 * 压缩计量回收量（`CompactionRunInput.measure`）与发送的请求是同一装配：普通请求的截图按原图计，
 * 不发送的思考正文不计。按账本原样估算时两者都按原样计入，回收量偏高，压缩后的读数低于下一次请求的估算。
 */
test('压缩计量的装配与发送的请求相同：保留原图并排除不回放的推理', async () => {
  const spec = lookupModel('claude-opus-5', 'anthropic_messages')
  const system = '系统提示。'
  const history: WireMessage[] = [{ role: 'user', content: '逐页截图', _messageId: 'ms_shots' }]
  for (let i = 0; i < 16; i++) {
    const id = `call_shot_${i}`
    const _step = stepStamp('rn_shots', i + 1)
    history.push(
      {
        role: 'assistant',
        content: '',
        reasoningContent: '检查页面布局与文字。'.repeat(50),
        toolCalls: [{ id, name: 'browser', arguments: { action: 'screenshot' } }],
        _messageId: 'ms_shots',
        _step,
      },
      {
        role: 'tool',
        toolCallId: id,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              call_id: id,
              tool: 'browser',
              status: 'success',
              executed: true,
              summary: `第 ${i} 页`,
            }),
          },
          {
            type: 'image',
            mimeType: 'image/png',
            source: {
              kind: 'resource',
              resourceId: `rs_shot_${i}`,
              bytes: 900_000,
              size: { width: 1920, height: 1080 },
            },
          },
        ],
        _messageId: 'ms_shots',
        _step,
      },
    )
  }
  history.push({
    role: 'assistant',
    content: '全部页面已检查。',
    _messageId: 'ms_shots',
    _step: stepStamp('rn_shots', 17),
  })
  let seen: { measured: number; estimated: number } | undefined
  const loop = new AgentLoop({
    adapter: fakeAdapter([null]),
    registry: new ToolRegistry(),
    systemPrompt: system,
    persist: noopPersistence(),
    makeToolContext: () => makeCtx(),
    compaction: {
      project: (messages) => messages,
      async run(input) {
        seen = {
          measured: input.measure((messages) => messages),
          estimated: input.estimatedOccupancy,
        }
        return { status: 'skipped', reasonCode: 'nothing_to_fold' }
      },
    },
  })
  for await (const _ of loop.run({
    compactPercent: 80,
    runId: 'rn_now' as never,
    history,
    // 锚点越过软阈值，发送前压缩必定执行。
    anchor: {
      tokens: 900_000,
      throughMessageId: 'ms_shots',
      model: spec.id,
      headTokens: 0,
      prompt: 0,
      measured: 0,
      envelopeFingerprint: null,
    },
    signal: new AbortController().signal,
  })) {
  }
  const header = estimateRequest(
    {
      model: spec.id,
      system: [{ text: system }],
      messages: [],
      tools: [],
      maxOutputTokens: spec.maxOutputTokens,
    },
    spec.density,
  )
  expect(seen!.measured + header).toBe(seen!.estimated)
  const withoutReasoning = history.map(({ reasoningContent: _discarded, ...rest }) => rest)
  expect(seen!.measured).toBe(estimateMessages(withoutReasoning, spec.density))
})

/**
 * 确实会使请求变小的模拟压缩。
 *
 * `fakeCompaction` 的投影原样返回，无法用于测试溢出恢复：恢复的判据正是
 * 「压缩后请求是否变小」，未变小时不重发。
 */
function shrinkingCompaction(outcome: CompactionOutcome = okOutcome) {
  const state = { runs: 0, folded: false }
  const port: CompactionPort = {
    project: (messages) =>
      state.folded ? messages.map((m) => ({ ...m, content: '折' })) : messages,
    run: async () => {
      state.runs++
      state.folded = true
      return outcome
    },
  }
  return { port, state }
}

function fakeCompaction(outcome: CompactionOutcome) {
  const state = { runs: 0, projects: 0, seen: [] as CompactionRunInput[] }
  const port: CompactionPort = {
    project: (h) => {
      state.projects++
      return h
    },
    run: async (runInput: CompactionRunInput) => {
      state.runs++
      state.seen.push(runInput)
      return outcome
    },
  }
  return { port, state }
}

/** 一段足够大的历史：投影将其删除之后请求才实际变小，恢复判据才有意义。 */
function bulkyHistory() {
  return Array.from({ length: 20 }, (_, i) => ({
    role: 'user' as const,
    content: `第 ${i} 段历史`.repeat(200),
  }))
}

async function collectWith(
  loop: AgentLoop,
  runId: string,
  history: WireMessage[],
): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: runId as never,
    history,
    signal: new AbortController().signal,
  })) {
    out.push(ev)
  }
  return out
}

async function collect(loop: AgentLoop, runId: string): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: runId as never,
    history: [],
    signal: new AbortController().signal,
  })) {
    out.push(ev)
  }
  return out
}

function build(
  adapter: LlmAdapter,
  compaction?: CompactionPort,
  registry = new ToolRegistry(),
): AgentLoop {
  return new AgentLoop({
    adapter,
    registry,
    systemPrompt: 'sys',
    persist: noopPersistence(),
    makeToolContext: makeCtx,
    // 若实际等待退避，「非容量错误照常上报」用例需要等待五次完整的指数退避。
    sleep: async () => {},
    ...(compaction ? { compaction } : {}),
  })
}

describe('发送前检查：唯一的压缩触发', () => {
  /**
   * 占用未达到软阈值时**一次也不压缩**。
   *
   * 这是「不在不必要时损失信息」原则的实现方式：依靠阈值本身足够高
   * （窗口的 80%）。
   */
  test('占用远低于阈值时不压缩', async () => {
    const comp = fakeCompaction(okOutcome)
    const events = await collect(build(okAdapter(), comp.port), 'rn_low')
    expect(comp.state.runs).toBe(0)
    expect(events.some((e) => e.type === 'compaction')).toBe(false)
    expect(events.find((e) => e.type === 'run.finished')?.type).toBe('run.finished')
  })

  /**
   * 占用越过软阈值 → 发送**之前**压缩一次，然后重新装配。
   *
   * 「重新装配」不能省略：压缩修改的是投影，发送压缩前装配的请求时，
   * 本次压缩没有任何效果。
   */
  test('越过软阈值：发送前压缩一次并重新装配', async () => {
    const comp = fakeCompaction(okOutcome)
    let ctx: ToolContext | undefined
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: () => {
        ctx = makeCtx()
        return ctx
      },
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_high' as never,
      history: [],
      // 锚点直接把占用设到阈值之上，无需构造数十万字的历史。
      // 1M 窗口 × 0.8 → 软阈值 800,000。
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    expect(comp.state.runs).toBeGreaterThan(0)
    expect(events.some((e) => e.type === 'compaction' && e.phase === 'started')).toBe(true)
    expect(events.some((e) => e.type === 'compaction' && e.phase === 'done')).toBe(true)
    expect(events.find((e) => e.type === 'run.finished')?.type).toBe('run.finished')
    // 工具据此次数判断先前投递的结果是否仍逐字可见（电脑控制的差异基底）。
    expect(ctx ? compactionEpoch(ctx.state) : -1).toBe(1)
  })

  /**
   * 信封变化时不做无效压缩。
   *
   * 用户报告的失败形状：每次升级构建后信封指纹必然变化，锚点整体作废，占用改由本地估算报告，
   * 而未收录模型的估算实测偏高 1.4 倍：真实占用远低于阈值的会话被判定为越线，
   * 压缩一次并丢失一段上下文，全程没有提示。
   *
   * 对照组只更换模型：这种情况下锚点确实无法修正，压缩照常触发。两组使用同一份历史，
   * 因此这段历史的本地估算确实越线，测试的不是空请求。
   */
  test('信封变化时不做无效压缩，更换模型时仍按估算判定', async () => {
    // 1M 窗口 × 0.8 → 软阈值 800,000。本地估算按默认档计（中文 1.1 token/字），这段正文约 96 万。
    const bulk = '这是一段历史正文。'.repeat(97_000)
    const runOnce = async (model: string) => {
      const comp = fakeCompaction(okOutcome)
      const loop = new AgentLoop({
        adapter: okAdapter(),
        registry: new ToolRegistry(),
        systemPrompt: 'sys',
        persist: noopPersistence(),
        makeToolContext: makeCtx,
        compaction: comp.port,
      })
      const events: AgentEvent[] = []
      for await (const ev of loop.run({
        compactPercent: 80,
        runId: 'rn_envelope' as never,
        history: [{ role: 'user', content: bulk, _group: 'historyMessages', _messageId: 'ms_1' }],
        // 真值 700,000 低于阈值；`throughMessageId` 覆盖这条历史，锚点已计入它。
        anchor: {
          tokens: 700_000,
          throughMessageId: 'ms_1',
          model,
          headTokens: 0,
          prompt: 0,
          measured: 0,
          envelopeFingerprint: 'stale-envelope',
        },
        signal: new AbortController().signal,
      })) {
        events.push(ev)
      }
      return { runs: comp.state.runs, events }
    }

    const kept = await runOnce('claude-opus-5')
    expect(kept.runs).toBe(0)
    expect(kept.events.some((e) => e.type === 'compaction')).toBe(false)
    expect((await runOnce('other-model')).runs).toBeGreaterThan(0)
  })

  /**
   * 无法压缩不是致命错误：照常发送，由 provider 判定。
   *
   * 「没有可压缩的内容」报告为 `skipped` 而不是 `failed`：显示为失败会报告一个
   * 并不存在的故障。
   */
  test('无法压缩时照常发送，不终止 run', async () => {
    const comp = fakeCompaction({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_skip' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    expect(events.some((e) => e.type === 'compaction' && e.phase === 'skipped')).toBe(true)
    expect(events.some((e) => e.type === 'compaction' && e.phase === 'failed')).toBe(false)
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.status).toBe('done')
  })

  /**
   * **容量拒绝后先压缩一次再重发。**
   *
   * 原始失败形状：本地估算远低于真值，一份大附件被低估两个数量级 →
   * 发送前检查始终放行 → provider 始终拒绝 → 重试得到同一个估算 → 会话永久停滞，
   * 手动压缩也无法恢复（附件在保留区中）。本用例锁定该失败形状有终态。
   */
  test('容量拒绝：压缩一次使请求变小后重发成功', async () => {
    const comp = shrinkingCompaction()
    const { adapter, state } = rejectingAdapter(1)
    const events = await collectWith(build(adapter, comp.port), 'rn_overflow', bulkyHistory())

    expect(comp.state.runs).toBe(1)
    // 发送了两次：超出窗口的那次 + 压缩后重发的那次。
    expect(state.attempts).toBe(2)
    expect(events.some((e) => e.type === 'run.error')).toBe(false)
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.status).toBe('done')
  })

  /**
   * **压缩后重发是账本中的第二行，不是同一行。**
   *
   * 本用例接入真实 `Store`：其他用例把 `openRequest` 打桩为常量，唯一索引不参与，
   * 两次发送共用一组键也不会报错。实测形状是超出窗口的那次与压缩后重发的那次同为
   * `(run_id, 0, 0)`，第二次插入违反 `uq_provider_run_turn`，异常抛出，整轮因
   * 一条 SQLite 约束报错而失败：压缩无效，模型一次都未作答。
   */
  test('压缩后重发在账本中另记一行，不违反唯一索引', async () => {
    const store = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(store, 'C:/ws', 'ws')
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'req-overflow',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })

    const comp = shrinkingCompaction()
    const { adapter, state } = rejectingAdapter(1)
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: {
        ...noopPersistence(),
        openRequest: (input) => openProviderRequest(store, input).id,
        markRequestSent: (id) => markProviderRequestSent(store, id as never),
        settleRequest: (id, status, usage, errorCode, finishReason) =>
          settleProviderRequest(store, id as never, status, usage, errorCode, finishReason),
      },
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events = await collectWith(loop, run.id, bulkyHistory())

    expect(events.some((e) => e.type === 'run.error')).toBe(false)
    expect(state.attempts).toBe(2)
    // 同一轮、两个发送序号；第一行是超出窗口的那次，第二行是压缩后重发的那次。
    const rows = listProviderRequests(store, run.id)
    expect(rows.map((r) => [r.turnIndex, r.retryIndex])).toEqual([
      [0, 0],
      [0, 1],
    ])
    expect(rows.map((r) => r.status)).toEqual(['rejected', 'received'])
    store.close()
  })

  /**
   * **压缩未使请求变小时不重发。**
   *
   * 同一份字节再次发送只会得到同一个拒绝，且需要支付全额的长 prompt 费用。
   * 判据是「请求是否变小」，不是「压缩返回成功」：收纳段可能已经落库，却未减少任何
   * token。
   */
  test('压缩未使请求变小时不重发，如实上报容量拒绝', async () => {
    // `fakeCompaction` 的投影原样返回：压缩「成功」但请求未减少任何字节。
    const comp = fakeCompaction(okOutcome)
    const { adapter, state } = rejectingAdapter(1)
    const events = await collect(build(adapter, comp.port), 'rn_noshrink')

    expect(comp.state.runs).toBe(1)
    expect(state.attempts).toBe(1)
    const err = events.find((e) => e.type === 'run.error')
    expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
  })

  /**
   * **一个 run 内只恢复一次。**
   *
   * 用状态机而不是重试计数：不存在「几次足够」的问题。压缩后仍超出窗口，说明压缩已
   * 无法继续缩减，再压缩一次的输入与上一次逐字相同。
   */
  test('连续超出窗口只恢复一次，不进入无限循环', async () => {
    const comp = shrinkingCompaction()
    // 两次都拒绝：第一次触发恢复，重发仍被拒绝 → 直接上报，不再压缩并发送第三次。
    const { adapter, state } = rejectingAdapter(2)
    const events = await collectWith(build(adapter, comp.port), 'rn_twice', bulkyHistory())

    expect(comp.state.runs).toBe(1)
    expect(state.attempts).toBe(2)
    const err = events.find((e) => e.type === 'run.error')
    expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
  })

  /**
   * 端口缺省时由构造函数补充一个透传实现，语义与「没有压缩」完全相同：
   * 投影原样返回、压缩报告「没有可折叠的内容」，因此容量拒绝照常上报。
   */
  test('没有压缩端口时容量拒绝照常上报，不静默停滞', async () => {
    const { adapter } = rejectingAdapter(1)
    const events = await collect(build(adapter), 'rn_nocomp')
    const err = events.find((e) => e.type === 'run.error')
    expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
  })

  /**
   * **静默截断：provider 不报错，直接丢弃超出的部分。**
   *
   * 实测 deepseek-v4-flash：发出约 200 万 token，自报收到 1,000,086，
   * 窗口正好 1,000,000，全程无错误。错误分类在这类 provider 上无法取得依据，
   * 判据只能由两个真值反推：自报输入达到了模型自身的窗口。
   */
  test('自报输入达到窗口时解除压缩限制，下一步重新折叠', async () => {
    const comp = shrinkingCompaction()
    const spec = lookupModel('claude-opus-5', 'anthropic_messages')
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec,
      async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
        yield { type: 'request_prepared', measuredInputTokens: 10 }
        if (turn++ === 0) {
          // 第一轮：provider 自报输入达到窗口，它丢弃了超出的部分，但没有报错。
          yield {
            type: 'usage',
            usage: {
              inputTokens: spec.contextWindow,
              outputTokens: 5,
              cachedTokens: 0,
              cacheWriteTokens: null,
              reasoningTokens: 0,
              source: 'provider',
            },
          }
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c1', name: 'noop', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        } else {
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
        }
      },
    }
    const registry = new ToolRegistry()
    registry.register({
      name: 'noop',
      description: '不执行任何操作',
      parameters: { type: 'object', properties: {} },
      verb: '读取',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      fn: async () => ({ status: 'success', message: 'ok' }),
    })
    // 发出的请求按本地估算超过窗口（默认档中文 1.1 token/字，约 112 万），provider 回报截断后的窗口大小。
    const history = [{ role: 'user' as const, content: '这是历史正文。'.repeat(145_000) }]
    await collectWith(build(adapter, comp.port, registry), 'rn_silent', history)
    // 静默截断已被识别：压缩限制解除，第二步确实折叠了一次。
    expect(comp.state.runs).toBeGreaterThan(0)
  })

  /**
   * 回报的输入量远超本地估算时不作为锚点。回报值取自用户导出的会话：第三方接口每次都回报约 60 万缓存命中，
   * 以它为锚点时读数越过软阈值，每次发送前都触发自动压缩并以「无可压缩内容」跳过，工具结果的投递额度为 0。
   *
   * 带截图的一组：请求字节数因 base64 约 93 万，超过回报的 82.5 万，按「不超过请求字节数」判定时同一回报会被采用；
   * 图片按宽高估算后，判据不随截图的字节数放宽。
   */
  async function inflatedRun(history: WireMessage[]) {
    const comp = fakeCompaction({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    const spec = lookupModel('claude-opus-5', 'anthropic_messages')
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        yield { type: 'request_prepared', measuredInputTokens: estimateRequest(req, spec.density) }
        yield {
          type: 'usage',
          usage: {
            inputTokens: 208_137,
            outputTokens: 51,
            cachedTokens: 617_141,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            source: 'provider',
          },
        }
        if (turn++ < 3) {
          yield {
            type: 'tool_calls',
            calls: [{ id: `c${turn}`, name: 'room', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        } else {
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
        }
      },
    }
    const rooms: number[] = []
    const registry = new ToolRegistry()
    registry.register({
      name: 'room',
      description: '记录投递额度',
      parameters: { type: 'object', properties: {} },
      verb: '读取',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      fn: async (_args, ctx) => {
        rooms.push(batchRemaining(ctx))
        return { status: 'success', message: 'ok' }
      },
    })
    const events = await collectWith(build(adapter, comp.port, registry), 'rn_inflated', history)
    return { comp, events, rooms }
  }

  /** 只有文件头合法的 1568×882 PNG，其后是 70 万字节填充。 */
  const screenshot = (() => {
    const b = Buffer.alloc(700_024)
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
    b.writeUInt32BE(1568, 16)
    b.writeUInt32BE(882, 20)
    return b.toString('base64')
  })()

  for (const [name, history] of [
    ['不带图片', []],
    [
      '带一张截图',
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看截图' },
            { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: screenshot } },
          ],
        },
      ],
    ],
  ] as [string, WireMessage[]][]) {
    test(`回报的输入量远超本地估算时不作为锚点（${name}）：不触发压缩，投递额度按本地估算计算`, async () => {
      const { comp, events, rooms } = await inflatedRun(history)

      expect(comp.state.runs).toBe(0)
      expect(events.some((e) => e.type === 'compaction')).toBe(false)
      expect(rooms).toHaveLength(3)
      expect(rooms.every((room) => room > 700_000)).toBe(true)
      const readings = events.filter(
        (e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context',
      )
      expect(readings.length).toBeGreaterThan(0)
      expect(readings.every((e) => e.source === 'estimated' && e.tokens < 100_000)).toBe(true)
    })
  }

  test('非容量错误照常上报', async () => {
    const comp = fakeCompaction(okOutcome)
    // 拒绝次数比重发额度多一次：参数错误与「上游暂时不可用」同归入
    // `provider_unavailable`，会被自动重发（代价说明见 `loop/attempt.ts` 的 `RESENDABLE_CODES`）。
    // 拒绝次数不足时某一次会成功，断言的是重发路径而不是上报路径。
    const { adapter } = rejectingAdapter(RESEND_LIMIT + 1, paramError)
    const events = await collect(build(adapter, comp.port), 'rn_param')
    expect(comp.state.runs).toBe(0)
    expect(events.some((e) => e.type === 'run.error')).toBe(true)
  })
})

describe('投影时机', () => {
  test('每次构造请求都重新投影：使用旧投影会使该次压缩无效', async () => {
    const registry = new ToolRegistry()
    registry.register({
      name: 'noop',
      description: '不执行任何操作',
      parameters: { type: 'object', properties: {} },
      verb: '读取',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      fn: async () => ({ status: 'success', message: 'ok' }),
    })

    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec: lookupModel('claude-opus-5', 'anthropic_messages'),
      async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
        yield { type: 'request_prepared', measuredInputTokens: 10 }
        if (turn++ === 0) {
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c1', name: 'noop', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        } else {
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
        }
      },
    }

    const comp = fakeCompaction(okOutcome)
    await collect(build(adapter, comp.port, registry), 'rn_6')

    // 两轮请求对应两次投影。缓存投影结果重复使用时，压缩生效后的第一轮仍会发送全量历史。
    expect(comp.state.projects).toBe(2)
  })
})

function noopRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register({
    name: 'noop',
    description: '不执行任何操作',
    parameters: { type: 'object', properties: {} },
    verb: '读取',
    category: 'context',
    facet: '测试',
    summary: '测试夹具',
    permissionEffect: 'internal_control',
    fn: async () => ({ status: 'success', message: 'ok' }),
  })
  return registry
}

/** 第一轮调用一次工具，第二轮结束。两轮之间 transcript 会新增一个单元。 */
function twoTurnAdapter(): LlmAdapter {
  let turn = 0
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec: lookupModel('claude-opus-5', 'anthropic_messages'),
    async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      if (turn++ === 0) {
        yield {
          type: 'tool_calls',
          calls: [{ id: 'c1', name: 'noop', arguments: {} }],
          at: Date.now(),
        }
        yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
      } else {
        yield { type: 'text_delta', delta: '完成', at: Date.now() }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
      }
    },
  }
}

async function runHigh(loop: AgentLoop, runId: string): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: runId as never,
    history: [],
    // 1M 窗口 × 0.8 → 软阈值 800,000，锚点直接设在阈值之上。
    anchor: {
      tokens: 900_000,
      throughMessageId: null,
      model: 'claude-opus-5',
      headTokens: 0,
      prompt: 0,
      measured: 0,
      envelopeFingerprint: null,
    },
    signal: new AbortController().signal,
  })) {
    out.push(ev)
  }
  return out
}

/**
 * 进展判据。
 *
 * 判据是「transcript 是否新增单元」，不是「一个 run 只压缩一次」：后者的前提（run 内没有新的可折叠内容）
 * 在 transcript 参与投影后不再成立，run 内增长的正是工具结果，无法压缩这部分
 * 等于压缩无效。两个方向各锁定一条：
 * 压缩过多（每步一次）与永不再压缩都是回归。
 */
describe('有新的可折叠单元时才再次压缩', () => {
  test('无法压缩但新增了单元：下一步再尝试一次', async () => {
    const comp = fakeCompaction({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    await runHigh(build(twoTurnAdapter(), comp.port, noopRegistry()), 'rn_again')
    expect(comp.state.projects).toBe(2)
    expect(comp.state.runs).toBe(2)
  })

  test('折叠成功之后不连续触发：锚点随之作废，读数确实下降', async () => {
    const comp = fakeCompaction(okOutcome)
    const events = await runHigh(build(twoTurnAdapter(), comp.port, noopRegistry()), 'rn_chain')
    expect(comp.state.runs).toBe(1)
    expect(events.filter((e) => e.type === 'compaction' && e.phase === 'started').length).toBe(1)
  })

  test('transcript 未增长时不重试', async () => {
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec: lookupModel('claude-opus-5', 'anthropic_messages'),
      async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
        yield { type: 'request_prepared', measuredInputTokens: 10 }
        // 服务端将这一轮拆分返回：没有正文也没有调用，transcript 没有增长。
        yield {
          type: 'done',
          stopReason: turn++ === 0 ? 'pause_turn' : 'end_turn',
          rawStopReason: '',
        }
      },
    }
    const comp = fakeCompaction({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    await runHigh(build(adapter, comp.port), 'rn_nogrowth')
    expect(comp.state.projects).toBe(2)
    expect(comp.state.runs).toBe(1)
  })

  test('压缩端口取得的占用与窗口即触发判定所用的两个数值', async () => {
    const comp = fakeCompaction(okOutcome)
    await runHigh(build(okAdapter(), comp.port), 'rn_args')
    expect(comp.state.seen[0]!.occupancy).toBe(900_000)
    expect(comp.state.seen[0]!.contextWindow).toBe(1_000_000)
  })
})

/**
 * run 内的执行记录必须能够被折叠。
 *
 * `project()` 必须覆盖 transcript：只作用于 `input.history` 时，transcript 在投影**之后**才拼接，
 * run 内增长的数十批工具结果均无法被压缩，而占用增长的正是这部分。
 */
describe('run 内 transcript 参与投影', () => {
  test('投影丢弃带戳的消息时，请求中确实不包含它们', async () => {
    const registry = noopRegistry()
    const { adapter, seen } = capturingAdapter(lookupModel('claude-opus-5', 'anthropic_messages'))
    let turn = 0
    const twoTurn: LlmAdapter = {
      ...adapter,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        for await (const ev of adapter.stream(req)) {
          if (ev.type !== 'request_prepared') continue
          yield ev
        }
        if (turn++ === 0) {
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c1', name: 'noop', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        } else {
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
        }
      },
    }
    // 完整执行「折叠本 run 的执行记录」：带戳的消息一律不发送。
    const port: CompactionPort = {
      project: (messages) => messages.filter((m) => !m._step),
      run: async () => okOutcome,
    }
    const loop = new AgentLoop({
      adapter: twoTurn,
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: makeCtx,
      compaction: port,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_fold_transcript' as never,
      history: [],
      userMessageId: 'ms_001',
      signal: new AbortController().signal,
    })) {
      // 只检查装配结果
    }

    expect(seen).toHaveLength(2)
    expect(seen[1]!.messages.some((m) => m.role === 'tool')).toBe(false)
  })
})

/**
 * 单元戳。
 *
 * 运行中的 transcript 与「跨 run 从 steps 投影回历史」必须生成同一个戳，否则同一
 * 单元在两个时刻定位不同，压缩会按两个不同的切分点切分同一段内容。本侧锁定规则本身：
 * 一个波次共用一个戳，取值为波次末 step 的 seq；另一侧见
 * `runtime/transcript.test.ts` 的「可折单元的戳」。
 */
describe('transcript 的可折单元', () => {
  test('assistant 与它的 tool 结果共用一个戳，取波次末 step 的 seq', async () => {
    const registry = noopRegistry()
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'anthropic_messages',
      transmits: { effort: true },
      spec: lookupModel('claude-opus-5', 'anthropic_messages'),
      async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
        yield { type: 'request_prepared', measuredInputTokens: 10 }
        if (turn++ === 0) {
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c1', name: 'noop', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: '' }
        } else {
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
        }
      },
    }

    const seen: WireMessage[][] = []
    const port: CompactionPort = {
      project: (messages) => {
        seen.push(messages)
        return messages
      },
      run: async () => okOutcome,
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: makeCtx,
      compaction: port,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_stamp' as never,
      history: [],
      userMessageId: 'ms_001',
      signal: new AbortController().signal,
    })) {
      // 只检查装配结果
    }

    // 第二次装配时，第一轮的执行波次已在 transcript 中。
    const second = seen[1]!
    const assistant = second.find((m) => m.role === 'assistant' && m.toolCalls?.length)!
    const result = second.find((m) => m.role === 'tool')!
    // 工具 step 取得本 run 的第一个 seq（这一轮没有文本 step）。
    expect(assistant._step).toBe(stepStamp('rn_stamp', 1))
    expect(result._step).toBe(assistant._step)
    expect(assistant._messageId).toBe('ms_001')
    expect(result._messageId).toBe('ms_001')
  })
})

/**
 * 触发线。
 *
 * 复现的原始失败形状：1M 窗口的 deepseek 档位，软阈值只有 366,000
 * （36.6%）：阈值减去了模型的全部输出**规格上限**，因此同为 1M 窗口的两个
 * 模型会得到两个完全不同的阈值。
 */
describe('软阈值只由窗口与比例决定', () => {
  const at80 = (spec: { contextWindow: number }) =>
    softLimit({ contextWindow: spec.contextWindow, compactPercent: 80 })

  test('1M / 384K 档：触发线是 800,000，不是 366,000', () => {
    expect(at80(lookupModel('deepseek-flash', 'openai_chat_completions'))).toBe(800_000)
  })

  test('比例为 80 时每一档都是窗口的 80%', () => {
    expect(at80(lookupModel('claude-opus-5', 'anthropic_messages'))).toBe(800_000)
    expect(at80(lookupModel('claude-haiku-4-5', 'anthropic_messages'))).toBe(160_000)
    expect(at80({ contextWindow: 128_000 })).toBe(102_400)
    expect(at80({ contextWindow: 32_000 })).toBe(25_600)
  })

  /** 触发线不得随模型的输出上限变化：这正是 366,000 与 622,000 并存的成因。 */
  test('同一窗口下更换输出上限，触发线不变', () => {
    const a = lookupModel('deepseek-flash', 'openai_chat_completions')
    const b = lookupModel('claude-opus-5', 'anthropic_messages')
    expect(a.maxOutputTokens).not.toBe(b.maxOutputTokens)
    expect(at80(a)).toBe(at80(b))
  })

  /** 内置目录的每种窗口在所在档的下限与 80 处的触发线。目录新增窗口时在此补上期望值。 */
  test('全部内置窗口在所在档的下限与 80 处的触发线', () => {
    const expected: Record<number, [number, number]> = {
      1050000: [315_000, 840_000],
      1048576: [314_572, 838_860],
      1000000: [300_000, 800_000],
      500000: [150_000, 400_000],
      400000: [150_000, 320_000],
      262144: [157_286, 209_715],
      200000: [150_000, 160_000],
      128000: [102_400, 102_400],
    }
    for (const contextWindow of new Set(builtinCatalog().map((m) => m.contextWindow))) {
      const tier = compactTierOf(contextWindow)
      expect(
        [
          softLimit({ contextWindow, compactPercent: tier.min }),
          softLimit({ contextWindow, compactPercent: 80 }),
        ],
        `内置窗口 ${contextWindow}`,
      ).toEqual(expected[contextWindow]!)
    }
  })

  /** 主流窗口在可选范围内不触及最低触发线；其他窗口在下限附近按最低触发线取值。 */
  test('最低触发线 15 万：只约束非主流窗口', () => {
    for (let percent = 30; percent <= 80; percent += 5) {
      expect(softLimit({ contextWindow: 1_000_000, compactPercent: percent })).toBe(
        percent * 10_000,
      )
      expect(softLimit({ contextWindow: 500_000, compactPercent: percent })).toBe(percent * 5_000)
    }
    for (let percent = 60; percent <= 80; percent += 5) {
      expect(softLimit({ contextWindow: 256_000, compactPercent: percent })).toBe(percent * 2_560)
    }
    // 40 万窗口在 30、35 时为 37.5%；20 万窗口在 60–75 时为 75%；18.75 万及以下固定为 80%。
    expect(softLimit({ contextWindow: 400_000, compactPercent: 30 })).toBe(150_000)
    expect(softLimit({ contextWindow: 400_000, compactPercent: 35 })).toBe(150_000)
    expect(softLimit({ contextWindow: 400_000, compactPercent: 40 })).toBe(160_000)
    expect(softLimit({ contextWindow: 200_000, compactPercent: 60 })).toBe(150_000)
    expect(softLimit({ contextWindow: 200_000, compactPercent: 75 })).toBe(150_000)
    expect(softLimit({ contextWindow: 187_500, compactPercent: 60 })).toBe(150_000)
    expect(softLimit({ contextWindow: 128_000, compactPercent: 60 })).toBe(102_400)
  })
})

/** 装配时捕获实际发出的请求，用于验证申报值。 */
function capturingAdapter(spec: LlmAdapter['spec']) {
  const seen: ChatRequest[] = []
  const adapter: LlmAdapter = {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      seen.push(req)
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
  return { adapter, seen }
}

/**
 * 本轮的比例是触发判定、压缩端口、请求行与上下文事件共用的一个值。锚点把占用设为 55 万：
 * 1M 窗口在比例 50 时触发线为 50 万（越线），在比例 80 时为 80 万（不越线）。
 */
describe('触发线取本轮的比例', () => {
  async function runAt(compactPercent: number, refreshed?: number) {
    const comp = fakeCompaction(okOutcome)
    const opened: Parameters<LoopPersistence['openRequest']>[0][] = []
    const persist: LoopPersistence = {
      ...noopPersistence(),
      openRequest: (input) => {
        opened.push(input)
        return `pr_${opened.length}`
      },
    }
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist,
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent,
      ...(refreshed !== undefined ? { currentCompactPercent: () => refreshed } : {}),
      runId: `rn_percent_${compactPercent}` as never,
      history: [],
      anchor: {
        tokens: 550_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    const contextLines = events.flatMap((e) => (e.type === 'context' ? [e.compactAt] : []))
    return { comp, opened, contextLines }
  }

  test('比例为 50 时越线压缩，端口、请求行与上下文事件都是同一条触发线', async () => {
    const { comp, opened, contextLines } = await runAt(50)
    expect(comp.state.runs).toBeGreaterThan(0)
    expect(comp.state.seen.map((input) => input.compactPercent)).toEqual(
      comp.state.seen.map(() => 50),
    )
    expect(opened.map((r) => r.configuration?.compactAt)).toEqual(opened.map(() => 500_000))
    expect(contextLines.length).toBeGreaterThan(0)
    expect(contextLines).toEqual(contextLines.map(() => 500_000))
  })

  test('比例为 80 时同一占用不越线', async () => {
    const { comp, opened, contextLines } = await runAt(80)
    expect(comp.state.runs).toBe(0)
    expect(opened.map((r) => r.configuration?.compactAt)).toEqual([800_000])
    expect(contextLines).toEqual(contextLines.map(() => 800_000))
  })

  /** 设置保存后不等待本轮结束：轮次开始时为 50，请求前取到的当前设置为 80。 */
  test('设置在轮次开始后改为 80：请求前按 80 判定，同一占用不压缩', async () => {
    const { comp, opened, contextLines } = await runAt(50, 80)
    expect(comp.state.runs).toBe(0)
    expect(opened.map((r) => r.configuration?.compactAt)).toEqual([800_000])
    expect(contextLines).toEqual(contextLines.map(() => 800_000))
  })
})

describe('缓存断点', () => {
  test('上下文跟随所属用户；断点落在当前已接受消息末尾', async () => {
    const { adapter, seen } = capturingAdapter(lookupModel('claude-opus-5', 'anthropic_messages'))
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: makeCtx,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_brk' as never,
      history: [
        {
          role: 'context',
          content: '今天是周三',
          _group: 'workspaceState',
          _messageId: 'ms_001',
        },
        { role: 'user', content: '第一句', _messageId: 'ms_001' },
        { role: 'assistant', content: '好的', _messageId: 'ms_001' },
      ],
      signal: new AbortController().signal,
    })) {
      // 只检查装配结果
    }

    const messages = seen[0]!.messages
    expect(messages.map((message) => message.role)).toEqual(['context', 'user', 'assistant'])
    expect(messages[2]!.cacheBreakpoint).toBe(true)
  })

  /**
   * 复现的是原始失败形状：会话 `cv_0mszld8o60000yi2u5m` 的 rn_0mszqkz8d 产出约
   * 1.4 万 token 的 grep 结果，下一轮 rn_0mszqmhqh 只命中 192。
   *
   * 成因是装配顺序：注记位于 history 与 transcript 之间时，跨 run 的公共前缀
   * 止于上一轮 history 末尾，上一轮执行产生的全部工具结果必然按全价重新计费。
   *
   * 因此断言针对**字节**：下一轮首个请求与上一轮最后一个请求的最长公共前缀，
   * 必须长于上一轮的工具结果。注记位于 history 与 transcript 之间时，该断言必然失败。
   */
  test('跨 run 的公共前缀覆盖上一轮的全部工具结果', async () => {
    const registry = new ToolRegistry()
    registry.register({
      name: 'grep',
      description: '模拟 grep，返回大段结果。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '查找',
      category: 'code',
      facet: '搜索',
      summary: '测试夹具',
      permissionEffect: 'read',
      fn: async () => ({ status: 'success', message: 'hit', data: { lines: 'x'.repeat(4000) } }),
    })

    const seen: ChatRequest[] = []
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'openai_chat_completions',
      transmits: { effort: false },
      spec: lookupModel('deepseek-flash', 'openai_chat_completions'),
      async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        seen.push(req)
        yield { type: 'request_prepared', measuredInputTokens: 10 }
        // 第一轮：调用一次 grep，产生一大段工具结果；之后只输出正文。
        if (turn++ === 0) {
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c1', name: 'grep', arguments: {} }],
            at: Date.now(),
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: '完成', at: Date.now() }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'stop' }
      },
    }

    const build = () =>
      new AgentLoop({
        adapter,
        registry,
        systemPrompt: 'sys',
        persist: noopPersistence(),
        makeToolContext: makeCtx,
      })

    const history: WireMessage[] = [
      {
        role: 'context',
        content: '工作区：/tmp/ws',
        _group: 'workspaceState',
        _messageId: 'ms_001',
      },
      { role: 'user', content: '找 bug', _messageId: 'ms_001' },
    ]
    for await (const _ of build().run({
      compactPercent: 80,
      runId: 'rn_a' as never,
      history,
      signal: new AbortController().signal,
    })) {
      // 执行完第一轮
    }

    // 第一轮的产出并入历史，第二轮新开一个 run：这正是账本中那两轮的关系。
    const carried: WireMessage[] = [
      ...history,
      ...seen[seen.length - 1]!.messages.filter((m) => m._group === 'executionRecords'),
      {
        role: 'context',
        content: '工作区：/tmp/ws',
        _group: 'workspaceState',
        _messageId: 'ms_002',
      },
      { role: 'user', content: '全部都做一下', _messageId: 'ms_002' },
    ]
    const before = seen.length
    for await (const _ of build().run({
      compactPercent: 80,
      runId: 'rn_b' as never,
      history: carried,
      signal: new AbortController().signal,
    })) {
      // 执行完第二轮
    }

    /*
     * 比较的是**实际发送的字节**，因此必须剥离内部标记：`cacheBreakpoint` 在兼容协议上
     * 不发送任何字节（`openai-compat.ts` 从不读取它），`_group` / `_messageId` /
     * `_step` 同理。不剥离时断言测试的是内部结构，而不是缓存比较的字节；
     * 而 history 末尾的断点本应随历史增长后移。
     */
    const wire = (req: ChatRequest) =>
      JSON.stringify(
        req.messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
          ...(m.reasoningContent ? { reasoningContent: m.reasoningContent } : {}),
        })),
      )
    const lastOfA = wire(seen[before - 1]!)
    const firstOfB = wire(seen[before]!)
    let common = 0
    while (
      common < lastOfA.length &&
      common < firstOfB.length &&
      lastOfA[common] === firstOfB[common]
    ) {
      common++
    }
    // 这段大体量的工具结果必须位于公共前缀之内。注记位于 history 与 transcript 之间时，公共前缀止于 history 末尾。
    const toolResult = seen[before - 1]!.messages.find((m) => m.role === 'tool')
    expect(toolResult).toBeDefined()
    expect(common).toBeGreaterThan(JSON.stringify(toolResult).length)
  })
})

describe('申报按占用钳位', () => {
  const spec = lookupModel('claude-opus-5', 'anthropic_messages')

  test('低占用时申报规格上限', async () => {
    const { adapter, seen } = capturingAdapter(spec)
    await collect(build(adapter), 'rn_declare_low')
    expect(seen[0]!.maxOutputTokens).toBe(spec.maxOutputTokens)
  })

  /**
   * 高占用时静态申报规格上限会导致 `输入 + max_tokens > 窗口`，provider 直接拒绝。
   * 申报值表示「本轮还能容纳多少输出」。
   *
   * **还需预留一份余量。** 占用是估算值，估算低估多少，申报就超出多少；
   * 该 400 若被容量分类判定为超出窗口，会多执行一次无效的有损压缩来补救一个申报错误。
   * 断言写为区间而不是等式：余量比例调整时本用例不应整体失败，
   * 它锁定的是「申报之后仍能容纳，且未占满剩余空间」。
   */
  test('高占用时申报随剩余空间收缩，并留出估算误差的余量', async () => {
    const { adapter, seen } = capturingAdapter(spec)
    const occupancy = 950_000
    const events: AgentEvent[] = []
    for await (const ev of build(adapter).run({
      compactPercent: 80,
      runId: 'rn_declare_high' as never,
      history: [],
      anchor: {
        tokens: occupancy,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    const declared = seen[0]!.maxOutputTokens!
    const room = spec.contextWindow - occupancy
    expect(declared).toBeGreaterThan(0)
    // 可以容纳：申报值加占用不超过窗口，且距窗口仍有余量。
    expect(occupancy + declared).toBeLessThan(spec.contextWindow)
    // 未占满剩余空间：确实预留了余量。
    expect(declared).toBeLessThan(room)
  })
})

describe('压缩被中断', () => {
  /** 中断不更新 manifest；开始记录由运行收尾统一结束。 */
  test('中断保留开始记录，run 以中断结束并负责收尾', async () => {
    const comp = fakeCompaction({ status: 'aborted' })
    const recorded: RecordedCompaction[] = []
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(recorded),
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_abort' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }

    expect(events.some((e) => e.type === 'compaction' && e.phase === 'started')).toBe(true)
    expect(events.filter((e) => e.type === 'compaction' && e.phase !== 'started')).toHaveLength(0)
    expect(recorded).toEqual([expect.objectContaining({ phase: 'started', stage: 'preparing' })])
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.status).toBe('interrupted')
  })
})

describe('结果形态在界面上显示', () => {
  test('摘要等待期间就发送进度，进度与终态共用同一条记录', async () => {
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const sequences: number[] = []
    const persistence = noopPersistence()
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: {
        ...persistence,
        recordCompaction: (_run, seq) => {
          sequences.push(seq)
        },
      },
      makeToolContext: makeCtx,
      compaction: {
        project: (messages) => messages,
        run: async (input) => {
          input.onProgress?.('summarizing')
          await waiting
          input.onProgress?.('saving')
          return okOutcome
        },
      },
    })
    const phases: string[] = []
    try {
      for await (const event of loop.run({
        compactPercent: 80,
        runId: 'rn_progress' as never,
        history: [],
        anchor: {
          tokens: 900_000,
          throughMessageId: null,
          model: 'claude-opus-5',
          headTokens: 0,
          prompt: 0,
          measured: 0,
          envelopeFingerprint: null,
        },
        signal: new AbortController().signal,
      })) {
        if (event.type !== 'compaction') continue
        phases.push(event.stage ?? event.phase)
        if (event.stage === 'summarizing') release()
      }
      expect(phases).toEqual(['preparing', 'summarizing', 'saving', 'done'])
      expect(new Set(sequences).size).toBe(1)
    } finally {
      release()
    }
  })

  test('done 带 summarized，step payload 与事件同源', async () => {
    const comp = fakeCompaction({ ...okOutcome, summarized: true })
    const recorded: RecordedCompaction[] = []
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(recorded),
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_summarized' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }

    const done = events.find((e) => e.type === 'compaction' && e.phase === 'done')
    expect(done?.type === 'compaction' && done.summarized).toBe(true)
    expect(recorded).toEqual([
      expect.objectContaining({ phase: 'started', stage: 'preparing' }),
      expect.objectContaining({
        phase: 'done',
        manifestRevision: 1,
        compactedMessages: 0,
        summarized: true,
        trigger: 'automatic',
        occupancy: 900_000,
      }),
    ])
  })

  /** 只收纳而未摘要时也必须标明：否则界面显示的与一次完整压缩完全相同。 */
  test('只收纳时 summarized 为 false', async () => {
    const comp = fakeCompaction({ ...okOutcome, summarized: false })
    const recorded: RecordedCompaction[] = []
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(recorded),
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_local' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      // 只检查落库结果
    }
    expect(recorded.at(-1)?.summarized).toBe(false)
  })

  test('skipped 落库时带 skipped，不记为失败', async () => {
    const comp = fakeCompaction({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    const recorded: RecordedCompaction[] = []
    const loop = new AgentLoop({
      adapter: okAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(recorded),
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_skip_step' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      // 只检查落库结果
    }
    expect(recorded.at(-1)?.phase).toBe('skipped')
    expect(recorded.at(-1)?.reasonCode).toBe('nothing_to_fold')
  })
})

/**
 * 压缩写入 manifest 的记录带压缩后占用、两条边界与实际修订号，全部取自端口返回的同一份 manifest。
 * 记录写入整体覆盖 payload，因此断言比较完整的 payload：任一写入点缺少字段即失败。
 */
describe('压缩记录带压缩后占用与边界', () => {
  const summaryCut = { messageId: 'ms_summary' as MessageId, step: stepStamp('rn_old', 3) }
  const condenseCut = { messageId: 'ms_condense' as MessageId }
  const rewritten: CompactionOutcome = {
    status: 'compacted',
    summarized: true,
    manifest: {
      revision: 7,
      summaries: [{ text: '摘要', through: summaryCut }],
      condensedThrough: condenseCut,
      compactedMessageCount: 4,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: {
        basedOnProviderRequestId: null,
        model: 'claude-opus-5',
        total: 123_456,
        measured: 120_000,
      },
      createdAt: 0,
    },
  }
  const after = {
    manifestRevision: 7,
    compactedMessages: 4,
    occupancyAfter: 123_456,
    summaryCut,
    condenseCut,
  }
  const contextWindow = lookupModel('claude-opus-5', 'anthropic_messages').contextWindow

  function loopWith(
    adapter: LlmAdapter,
    port: CompactionPort,
    recorded: RecordedCompaction[],
    registry = new ToolRegistry(),
  ): AgentLoop {
    return new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(recorded),
      makeToolContext: makeCtx,
      sleep: async () => {},
      compaction: port,
    })
  }

  test('发送前压缩', async () => {
    const comp = fakeCompaction(rewritten)
    const recorded: RecordedCompaction[] = []
    for await (const _ of loopWith(okAdapter(), comp.port, recorded).run({
      compactPercent: 80,
      runId: 'rn_record_send' as never,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      // 只检查落库结果
    }
    expect(comp.state.seen.map((s) => s.latestUnitSeen)).toEqual([false])
    expect(recorded.at(-1)).toEqual({
      trigger: 'automatic',
      occupancy: 900_000,
      estimatedOccupancy: expect.any(Number),
      contextWindow,
      phase: 'done',
      ...after,
      summarized: true,
    })
  })

  test('执行工具之前压缩', async () => {
    const comp = fakeCompaction(rewritten)
    const recorded: RecordedCompaction[] = []
    const base = fakeAdapter([[call('noop')], null])
    let first = true
    // 第一次响应回报的输入量使执行工具之前的占用超过软阈值；发送前的估算约 57 万，不触发。
    const adapter: LlmAdapter = {
      ...base,
      async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        const reported = first
        first = false
        for await (const ev of base.stream(req)) {
          if (ev.type === 'usage') {
            yield {
              ...ev,
              usage: {
                ...ev.usage,
                inputTokens: reported ? 850_000 : estimateRequest(req, base.spec.density),
                outputTokens: 0,
              },
            }
          } else yield ev
        }
      },
    }
    const registry = new ToolRegistry()
    registry.register({
      name: 'noop',
      description: '不执行任何操作。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '读取',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      fn: async () => ({ status: 'success', message: 'ok' }),
    })
    for await (const _ of loopWith(adapter, comp.port, recorded, registry).run({
      compactPercent: 80,
      runId: 'rn_record_tools' as never,
      history: [{ role: 'user', content: '甲'.repeat(520_000) }],
      signal: new AbortController().signal,
    })) {
      // 只检查落库结果
    }
    // 端口未缩小请求：压后首个请求超过硬顶，发送前按 recovery 再压缩一次。下面只断言执行工具之前的那次。
    expect(comp.state.seen.map((s) => [s.trigger, s.latestUnitSeen])).toEqual([
      ['automatic', true],
      ['recovery', false],
    ])
    expect(recorded.filter((r) => r.phase === 'done')[0]).toEqual({
      trigger: 'automatic',
      occupancy: expect.any(Number),
      estimatedOccupancy: expect.any(Number),
      contextWindow,
      phase: 'done',
      ...after,
      summarized: true,
    })
  })

  test('容量拒绝后压缩使请求变小', async () => {
    const comp = shrinkingCompaction(rewritten)
    const recorded: RecordedCompaction[] = []
    const { adapter } = rejectingAdapter(1)
    const events = await collectWith(
      loopWith(adapter, comp.port, recorded),
      'rn_record_overflow',
      bulkyHistory(),
    )
    expect(events.some((e) => e.type === 'run.error')).toBe(false)
    expect(recorded.at(-1)).toEqual({
      trigger: 'overflow',
      occupancy: expect.any(Number),
      estimatedOccupancy: expect.any(Number),
      contextWindow,
      phase: 'done',
      ...after,
      summarized: true,
    })
  })

  test('容量拒绝后压缩已写入 manifest 而请求未变小：记录为失败，修订号与边界按实际写入', async () => {
    const comp = fakeCompaction(rewritten)
    const recorded: RecordedCompaction[] = []
    const { adapter } = rejectingAdapter(1)
    const events = await collect(loopWith(adapter, comp.port, recorded), 'rn_record_no_reduction')
    const err = events.find((e) => e.type === 'run.error')
    expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
    expect(recorded.at(-1)).toEqual({
      trigger: 'overflow',
      occupancy: expect.any(Number),
      estimatedOccupancy: expect.any(Number),
      contextWindow,
      phase: 'failed',
      ...after,
      reasonCode: 'no_reduction',
    })
  })
})

/**
 * 调用摘要器的压缩端口：通过 `trace` 把摘要请求记录为本轮的普通请求。
 * 投影在压缩之后变小，重发才有意义。
 */
function summarizingCompaction(outcome: CompactionOutcome) {
  const state = { runs: 0, folded: false }
  const port: CompactionPort = {
    project: (messages) =>
      state.folded ? messages.map((m) => ({ ...m, content: '折' })) : messages,
    run: async (runInput: CompactionRunInput) => {
      state.runs++
      state.folded = true
      const trace = runInput.trace
      if (trace) {
        const id = trace.open({
          model: 'claude-opus-5',
          system: [{ text: '你是会话摘要器。' }],
          messages: [{ role: 'user', content: '摘要提示词' }],
          tools: [],
          maxOutputTokens: null,
        })
        trace.sent(id)
        trace.firstEvent(id)
        trace.settle(
          id,
          'received',
          {
            inputTokens: 7,
            outputTokens: 3,
            cachedTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            source: 'provider',
          },
          null,
          'end_turn',
        )
      }
      return outcome
    },
  }
  return { port, state }
}

/** 与 `okAdapter` 结构相同，只多报告一次 usage：此处需要检查 usage 中是否有两笔。 */
function usageAdapter(): LlmAdapter {
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec: lookupModel('claude-opus-5', 'anthropic_messages'),
    async *stream(_req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      yield { type: 'request_prepared', measuredInputTokens: 10 }
      yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield {
        type: 'usage',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          source: 'provider',
        },
      }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
    },
  }
}

function storedRun() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, 'C:/ws', 'ws')
  const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
  const run = createRun(store, {
    conversationId: conv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    clientRequestId: 'req-summary',
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const persist: LoopPersistence = {
    ...noopPersistence(),
    openRequest: (input) => openProviderRequest(store, input).id,
    markRequestSent: (id) => markProviderRequestSent(store, id as never),
    settleRequest: (id, status, usage, errorCode, finishReason) =>
      settleProviderRequest(store, id as never, status, usage, errorCode, finishReason),
  }
  return { store, run, persist }
}

/**
 * 压缩时的摘要请求是本轮的普通请求：发出前写入 provider_requests（purpose = summary），
 * 占用一个 turn 编号，报告的 usage 计入本轮。锁定的失败形状：摘要请求只记录在账本中时，
 * 逐请求表不显示它，运行面板另起一行按时间排序。
 */
describe('摘要请求按普通请求记账', () => {
  test('发送前压缩：摘要请求占 turn 0，主请求顺延到 turn 1，usage 含两笔', async () => {
    const { store, run, persist } = storedRun()
    const comp = summarizingCompaction(okOutcome)
    const saved: RunUsage[] = []
    const loop = new AgentLoop({
      adapter: usageAdapter(),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: { ...persist, saveUsage: (_id, usage) => saved.push(structuredClone(usage)) },
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: run.id,
      history: [],
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    expect(comp.state.runs).toBe(1)
    const rows = listProviderRequests(store, run.id)
    expect(rows.map((r) => [r.turnIndex, r.retryIndex, r.purpose, r.status])).toEqual([
      [0, 0, 'summary', 'received'],
      [1, 0, 'turn', 'received'],
    ])
    expect(rows[0]?.providerOutputTokens).toBe(3)
    // 压缩结束时立即产生一条 usage 事件，此时只包含摘要请求的用量。
    const first = events.find((e) => e.type === 'usage')
    expect(first?.type === 'usage' && first.usage.inputTokens).toBe(7)
    const last = saved.at(-1)
    expect(last?.turns.map((t) => [t.turnIndex, t.input])).toEqual([
      [0, 7],
      [1, 10],
    ])
    expect(last?.inputTokens).toBe(17)
    store.close()
  })

  test('容量拒绝后压缩：被拒、摘要、重发各占一个 turn，按发生顺序排列', async () => {
    const { store, run, persist } = storedRun()
    const comp = summarizingCompaction(okOutcome)
    const { adapter, state } = rejectingAdapter(1)
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist,
      makeToolContext: makeCtx,
      compaction: comp.port,
    })
    const events = await collectWith(loop, run.id, bulkyHistory())
    expect(events.some((e) => e.type === 'run.error')).toBe(false)
    expect(state.attempts).toBe(2)
    const rows = listProviderRequests(store, run.id)
    expect(rows.map((r) => [r.turnIndex, r.retryIndex, r.purpose, r.status])).toEqual([
      [0, 0, 'turn', 'rejected'],
      [1, 0, 'summary', 'received'],
      [2, 0, 'turn', 'received'],
    ])
    store.close()
  })
})
