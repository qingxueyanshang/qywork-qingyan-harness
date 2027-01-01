/**
 * AgentLoop —— ReAct 主循环。
 *
 * 职责：按轮推进「跟进注入 → 装配请求 → 发送前压缩 → 发送与重发 → 收尾 → 工具波次」，
 * 并在循环结束时给出 run 的终态。各阶段的实现位于同目录的文件中：
 * `compact.ts`（两个压缩调用点）、`attempt.ts`（发送、事件消费、重发策略）、
 * `turn-end.ts`（收尾与无工具时的停机判定）、`tool-wave.ts`（工具执行）。
 * 不负责：选择 provider（由 adapter 负责）、持久化（由 store 负责）、
 * 向客户端传输（由 server 负责）。
 *
 * 上下文装配的硬约束（由代码保证，不依赖提示词）：
 * - 冻结前缀 = runtime `buildSystemPrompt` 的产物（`SYSTEM_LAYER`、`ENVIRONMENT_LAYER` 与按已注册工具生成的能力段、
 *   `RULES_LAYER`），工具表与模型不变时跨 run 逐字节稳定。
 * - 日期、技能清单、记忆不进入冻结前缀；runtime 按 run 冻结它们并与用户消息绑定。
 * - 工具 schema 按名称排序（由 registry 保证）并排在最前，顺序变化即导致缓存全部失效。
 */

import type { ChatRequest, WireMessage } from '@qywork/ai'
import {
  estimateMessage,
  estimateMessages,
  estimateSchemasForSpec,
  ProviderError,
  reasoningReplay,
} from '@qywork/ai/text'
import type { AgentEvent, ContextOmitted, StepId } from '@qywork/core'
import { emptyOmitted, log, waitOrAbort } from '@qywork/core'
import { stepStamp } from '../compaction.ts'
import { foldsBeforeNextDecision } from '../delivery.ts'
import { MediaPathPort } from '../ports/media-path.ts'
import { beginTodoDecision } from '../ports/todos.ts'
import { describeDrift, PrefixAudit } from '../prefix-audit.ts'
import { sendTurn } from './attempt.ts'
import { compactBeforeSend, recoverFromDroppedInput } from './compact.ts'
import { contextEvent } from './context.ts'
import {
  assembleMessages,
  breakdownOf,
  declaredMaxOutput,
  envelopeHashOf,
  materialize,
  measureRequest,
  mediaCapabilitiesOf,
  toolDefinitionsFor,
} from './request.ts'
import { type LoopHost, RunState, TurnState } from './run-state.ts'
import { createSummaryTrace } from './summary-trace.ts'
import { executeCalls } from './tool-wave.ts'
import { concludeWithoutTools, settleResponse } from './turn-end.ts'
import type { CompactionPort, LoopDeps, RunInput } from './types.ts'

export {
  advanceCondense,
  type CompactionAction,
  type CompactionInput,
  type CompactionOutcome,
  compact,
  condenseCutOf,
  condensedLedger,
  condenseMessage,
  cutKey,
  projectManifest,
  recordAddress,
  type Summarizer,
  sliceExcerpt,
  stepStamp,
  summaryCutOf,
  summaryHeadroom,
  toolEvidence,
  unitKey,
} from '../compaction.ts'
// 便携工具只需输入校验与结果投递，不引入本机文件和命令执行器。
export {
  COMPACTION_HARD_CAP_TOKENS,
  COMPACTION_PROJECTION_FLOOR_TOKENS,
  COMPACTION_TARGET_TOKENS,
  chargeBatchBudget,
  continuationNote,
  decodeUtf8Boundary,
  deliveredTokens,
  deliveryCap,
  firstPageCap,
  headBytesWithin,
  landHead,
  outcomeTokens,
  recordBatchSpent,
  recordCappedSpent,
  tailRetain,
  tokensToBytes,
  tokensToMaxBytes,
} from '../delivery.ts'
export { checkDuration, checkHeldKeys, checkKeyPhases, checkPath, INPUT_LIMITS } from '../keys.ts'
export {
  DelegatePort,
  type SubagentHandoff,
  type SubagentHandoffFile,
  type SubagentSummary,
} from '../ports/delegate.ts'
export { definePort, type PortEntry, type PortKey, Ports, provide } from '../ports/key.ts'
export { TodoPort, todoSequence } from '../ports/todos.ts'
export { CloudUsagePort } from '../ports/usage.ts'
export {
  compactionEpoch,
  deferredDefinition,
  markCompacted,
  type PermissionVerdict,
  type SinkPort,
  type ToolContext,
  type ToolContextBase,
  type ToolOutcome,
  ToolRegistry,
  type ToolSpec,
} from '../registry.ts'
export { concurrencyRejected, type SendOutcome, sendLane, sendLimiter } from '../send-limit.ts'
export { transientErrorCode } from './attempt.ts'
export {
  audiosOf,
  type DeclaredText,
  envelopeResult,
  imagesOf,
  runDensity,
  softLimit,
  textsOf,
  toolMediaData,
  toolReceipt,
  videoMessage,
  videosOf,
} from './request.ts'
export type {
  CompactionPort,
  CompactionRunInput,
  LoopDeps,
  LoopPersistence,
  RunInput,
} from './types.ts'

export class AgentLoop {
  /**
   * 前缀审计。
   *
   * 存放在 loop 实例上而不是全局：每轮新建一个 loop（adapter 绑定具体模型），
   * 因此它覆盖同一 run 内的多次请求，即前缀必须稳定的范围。
   * 跨 run 的稳定性由 `PrefixAudit` 按 cacheKey 区分，
   * 装配方（runtime）传入的是 conversationId。
   */
  private readonly audit: PrefixAudit

  /** 上一次装配省略的原文量。由 `buildRequest` 写入，`context` 事件与账本读取。 */
  private lastOmitted: ContextOmitted = emptyOmitted()

  /**
   * 压缩端口，恒非空：未提供时使用构造函数中的透传实现。
   *
   * 透传的语义与不压缩完全相同：投影原样返回，压缩返回 `nothing_to_fold`，
   * 因此容量拒绝仍上报为 run 错误。区别只在于调用点无需三处判空。
   */
  private readonly compaction: CompactionPort

  /** 提供给各阶段的能力，见 `LoopHost`。 */
  private readonly host: LoopHost

  constructor(private readonly deps: LoopDeps) {
    this.audit = new PrefixAudit(deps.sha256)
    this.compaction = deps.compaction ?? {
      project: (messages) => messages,
      run: async () => ({ status: 'skipped', reasonCode: 'nothing_to_fold' }),
    }
    /*
     * 退避等待。缺省为可中断的真实计时。
     *
     * 等待必须随信号结束：用户在退避的数十秒内点击停止时，不中断等待会使停止按钮无响应。
     * 中止时须同时清除计时器（`waitOrAbort`）：计时器残留时，一次性执行的进程在计时器到期后才退出。
     * 中止后的拒绝值是信号的中止原因，调用方只依据 `signal.aborted` 判定停止，不依据拒绝值。
     */
    const backoff = deps.sleep ?? waitOrAbort
    this.host = {
      deps,
      compaction: this.compaction,
      backoff,
      summaryTrace: (run, turnIndex) => this.summaryTrace(run, turnIndex),
      openStream: (run, req, files) => this.openStream(run, req, files),
      buildRequest: (run) => this.buildRequest(run),
      measure: (run, project) =>
        estimateMessages(this.assemble(run, project).messages, run.density),
      lastOmitted: () => this.lastOmitted,
    }
  }

  /**
   * 轮内压缩时摘要请求的记账。摘要请求按本轮的普通请求处理：发出前写入
   * `provider_requests`（purpose = summary，占用 turnIndex 编号），回报的 usage 并入本轮。
   * `opened` 告知调用方占用了几个编号，`merged` 告知 usage 是否变化。
   */
  private summaryTrace(run: RunState, turnIndex: number): ReturnType<typeof createSummaryTrace> {
    return createSummaryTrace(
      run.persist,
      run.input.runId,
      turnIndex,
      run.adapter,
      run.usage,
      this.deps.providerName,
    )
  }

  /** 装配完成的请求按模型能力物化媒体后提供给适配器。工具图片经本轮工具上下文的 `sink` 从正文库读取。 */
  private async openStream(
    run: RunState,
    req: ChatRequest,
    files?: AsyncDisposableStack,
  ): ReturnType<LoopHost['openStream']> {
    // 超限恢复的图片已在预检前编码，此处只物化其余媒体。
    const { mediaRecovery: _recovery, ...caps } = mediaCapabilitiesOf(this.deps.adapter, run)
    const materialized = await materialize(
      req,
      caps,
      run.ctx.sink,
      run.ctx.port(MediaPathPort),
      files,
    )
    const media = new Set<string>()
    for (const m of materialized.messages) {
      if (Array.isArray(m.content))
        for (const b of m.content) if (b.type !== 'text') media.add(b.type)
    }
    return { stream: this.deps.adapter.stream(materialized), media }
  }

  private async *turns(run: RunState): AsyncGenerator<AgentEvent, void, unknown> {
    const { input } = run
    const host = this.host
    const current = input.history.findLast(
      (m) => m.role === 'user' && m._messageId === input.userMessageId && !m._step,
    )
    if (current && !input.signal.aborted) yield* attachmentWarning(run, current.content)
    for (; ; run.requestTurn++) {
      if (input.signal.aborted) {
        run.stopReason = 'user_interrupt'
        break
      }

      yield* injectFollowUps(this.deps, run)
      await this.deps.beforeRequest?.()
      run.refreshThreshold()

      // 每轮装配一次请求体，携带本轮的中断信号 `input.signal`；同一轮的重发复用这份请求体。
      const req = this.buildRequest(run)
      const turn = new TurnState(run, req, breakdownOf(req, run.density, this.deps.adapter.spec))
      run.rebaseAnchor(turn.req, turn.breakdown)

      if ((yield* compactBeforeSend(host, run, turn)) === 'interrupted') break

      // 前缀漂移只记录日志，不拦截请求：拦截会把计费问题变为功能故障。
      // 但必须记录：缓存失效本身不产生任何报错，不记录则无法发现。
      const drift = this.audit.observe(input.cacheKey ?? input.runId, turn.req.system)
      if (drift) log.warn('agent', describeDrift(drift))

      if ((yield* sendTurn(host, run, turn)) === 'continued') continue
      const settled = settleResponse(run, turn)
      if (!settled || turn.unusableNote || !turn.calls.length) yield* turn.showProgress([])
      if (!settled) break
      yield contextEvent(
        host,
        run,
        turn,
        measureRequest(turn.req, this.deps.adapter.spec, run.density),
      )

      if (turn.droppedInput && !run.droppedInputRecovered) {
        const recovered = yield* recoverFromDroppedInput(host, run, turn)
        if (recovered === 'interrupted') break
        if (recovered === 'recovered') continue
      }

      const single = turn.calls.length === 1 ? turn.calls[0] : undefined
      const related =
        single && (single.name === 'write_todos' || run.registry.get(single.name)?.commandLine)
      beginTodoDecision(run.ctx.state, related && !input.hasUserSteer?.() ? single.name : undefined)
      const next =
        turn.unusableNote || !turn.calls.length
          ? yield* concludeWithoutTools(run, turn)
          : yield* executeCalls(host, run, turn)
      if (next === 'stop') break
    }
  }

  async *run(input: RunInput): AsyncGenerator<AgentEvent, void, unknown> {
    const run = new RunState(this.deps, input)

    try {
      yield* run.deferred.deliver(run, this.turns(run))
      yield* run.deferred.finish(run)
    } catch (err) {
      yield* run.deferred.finish(run)
      // 先判断是否为用户停止。
      //
      // run 的绝大部分时间阻塞于等待 provider 事件的 await，在此处中止表现为底层请求
      // 被拒绝并抛出异常，而不是发生在两个事件之间，循环中的 `signal.aborted` 检查均无法捕获。
      // 不在此处识别时，一次主动停止会记为 status:'failed' 并显示一条
      // internal_error（`ai/src/errors.ts` 把 AbortError 归入该错误码），
      // 而该文件规定中断不按错误报告，也不重试。
      if (input.signal.aborted) {
        yield {
          type: 'run.finished',
          runId: input.runId,
          status: 'interrupted',
          stopReason: 'user_interrupt',
          usage: run.usage,
          fileChanges: run.fileChanges,
        }
        return
      }

      const pe = err instanceof ProviderError ? err : null
      run.stopReason = 'provider_error'
      yield {
        type: 'run.error',
        runId: input.runId,
        code: pe?.code ?? 'internal_error',
        message: pe?.message ?? (err instanceof Error ? err.message : String(err)),
      }
      yield {
        type: 'run.finished',
        runId: input.runId,
        status: 'failed',
        stopReason: run.stopReason,
        usage: run.usage,
        fileChanges: run.fileChanges,
      }
      return
    }

    yield {
      type: 'run.finished',
      runId: input.runId,
      status:
        run.stopReason === 'user_interrupt'
          ? 'interrupted'
          : run.stopReason === 'completed' || run.stopReason === 'awaiting_user'
            ? 'done'
            : 'failed',
      stopReason: run.stopReason,
      ...(run.stopDetail ? { stopDetail: run.stopDetail } : {}),
      usage: run.usage,
      fileChanges: run.fileChanges,
    }
  }

  /**
   * 装配一次请求，并同时计算本次未发送的原文量。
   *
   * 省略量不是事后统计，而是装配时用同一估算方法分别计量投影前后再相减：原文始终
   * 保留在 Message/Step 中（压缩是投影，不销毁数据），因此可以计量。
   * 这是该数值的前提：若旧结果正文被改写为占位串，原文将不存在于任何可计量之处，
   * 该数值随即失去依据，届时应删除它，而不是改为估算。
   */
  private buildRequest(run: RunState): ChatRequest {
    const { adapter } = this.deps
    const { input } = run
    const { system, tools, raw, projected, messages } = this.assemble(run, (m) =>
      this.compaction.project(m),
    )

    /*
     * 被投影省略的原文，按分组分别记录：历史消息一项、工具结果一项。
     *
     * 用同一估算方法分别计量投影前后再相减：原文始终保留在 Message/Step 中（压缩是投影，不销毁数据），
     * 因此可以计量。整条被折叠与只被替换为信封在此处同样处理：差额都计为省略。
     * 面板中「省略上下文」的两行即来自此处；只说明占用的构成而不说明省略量时，
     * 界面显示占用下降，但无法说明下降的来源。
     */
    const omitted = emptyOmitted()
    const account = (list: readonly WireMessage[], sign: 1 | -1): void => {
      for (const m of list) {
        // 没有戳记的投影摘要不参与计算：它不是被折叠的原文。
        if (!m._messageId) continue
        const n = sign * estimateMessage(m, run.density)
        if (m.role === 'tool' || m._group === 'intermediateContent')
          omitted.intermediateOriginal += n
        else omitted.historyOriginal += n
      }
    }
    account(raw, 1)
    account(projected, -1)
    omitted.historyOriginal = Math.max(0, omitted.historyOriginal)
    omitted.intermediateOriginal = Math.max(0, omitted.intermediateOriginal)
    this.lastOmitted = omitted

    /*
     * 缓存断点之四：本次已接受消息的末尾。下一步未改动这一批结果时，从此处整段复用；
     * 兼容协议忽略此标记，Anthropic 将其写为显式断点。
     * 最后一批结果将在下一次决策执行工具之前被收纳时不设置（`foldsBeforeNextDecision`）：收纳改写该批结果，
     * 此处写入的条目不会再被读取，而缓存写入按高于普通输入的单价计费。断点之三仍缓存到该批之前。
     */
    const latest = messages.length - 1
    if (
      latest >= 0 &&
      !messages[latest]!.cacheBreakpoint &&
      !foldsBeforeNextDecision(run.ctx.state)
    ) {
      messages[latest] = { ...messages[latest]!, cacheBreakpoint: true }
    }

    const assembled: ChatRequest = {
      model: adapter.spec.id,
      system,
      messages,
      tools,
      maxOutputTokens: adapter.spec.maxOutputTokens,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}),
      signal: input.signal,
    }
    // 申报值需要计量装配结果后才能算出，因此先装配，再钳位并覆盖同一字段。
    return {
      ...assembled,
      maxOutputTokens: declaredMaxOutput(adapter.spec, run.occupancyOf(assembled)),
    }
  }

  /**
   * 装配系统提示词、工具表与消息。`project` 是压缩投影：发送时取端口的当前投影，压缩估算回收量时取
   * 压缩前后两份 manifest 的投影（`LoopHost.measure`）。两处共用本方法，压缩后的读数因此与下一次请求一致。
   */
  private assemble(
    run: RunState,
    project: (messages: WireMessage[]) => WireMessage[],
  ): {
    system: ChatRequest['system']
    tools: ChatRequest['tools']
    raw: WireMessage[]
    projected: WireMessage[]
    messages: WireMessage[]
  } {
    const { adapter, registry, systemPrompt } = this.deps
    const { input, transcript } = run

    // 冻结前缀。缓存断点设在其末尾，之后的所有内容都可能变化。
    const system: ChatRequest['system'] = [{ text: systemPrompt, cacheBreakpoint: true }]

    // 历史已包含每个 run 的不可变上下文快照；run 内 transcript 只追加。
    // 整个序列一起经过压缩投影，工具结果因此不会遗留在投影之外。
    /*
     * 缓存断点之二：history 的最后一条（跨 run 稳定点）。
     *
     * 在装配之前标记，随投影一起传递：投影之后 history 与 transcript 之间
     * 没有分界标记，事后无法再定位。投影若折叠该条消息，断点随之消失，
     * 仅减少一个断点，不影响正确性。
     */
    const history = input.history.length
      ? [
          ...input.history.slice(0, -1),
          { ...input.history[input.history.length - 1]!, cacheBreakpoint: true },
        ]
      : input.history
    const assembledRaw: WireMessage[] = [...history, ...transcript]
    let lastCall = -1
    for (let i = assembledRaw.length - 1; i >= 0; i--) {
      const m = assembledRaw[i]!
      if (m.role === 'assistant' && m.toolCalls?.length) {
        lastCall = i
        break
      }
    }
    /*
     * 缓存断点之三：最后一批工具结果所属的 assistant 消息。
     *
     * Anthropic 只在断点处写入缓存条目，读取时从断点向前回查约 20 个块。一批并行调用的
     * assistant 与工具结果块数可以超过 20，只依赖末尾断点时，下一步无法回查到上一次在末尾写入的条目，
     * 其后的内容整段重写；此处的断点紧邻上一次的末尾，下一步仍能命中。
     * 一次请求最多 4 个断点：系统提示词、history 末条、此处、末尾，不要添加第五个，
     * 超出会被 400 拒绝。
     */
    if (lastCall >= 0)
      assembledRaw[lastCall] = { ...assembledRaw[lastCall]!, cacheBreakpoint: true }
    const nativeDeferred = adapter.supportsDeferredTools === true
    const tools = nativeDeferred ? registry.nativeSchemas() : registry.schemas()
    const { projected, messages } = assembleMessages(assembledRaw, project, {
      caps: mediaCapabilitiesOf(adapter, run),
      replay: reasoningReplay(adapter.spec),
      envelope: envelopeHashOf({ model: adapter.spec.id, system, tools }, adapter.spec),
      definitions: nativeDeferred ? null : toolDefinitionsFor(adapter.spec, registry),
      nativeDeferred: nativeDeferred
        ? {
            registry,
            definitionTokens: (name) => {
              const tool = registry.get(name)
              if (!tool?.deferred) return 0
              return estimateSchemasForSpec(
                [{ name: tool.name, description: tool.description, parameters: tool.parameters }],
                adapter.spec,
              )
            },
          }
        : null,
    })
    return { system, tools, raw: assembledRaw, projected, messages }
  }
}

/*
 * ── 跟进消息注入 ──
 *
 * 执行位置在装配请求之前、本步的其余动作之前，因此本步发出的请求
 * 即包含跟进消息，模型在下一次响应时即可取得。
 *
 * 追加在 transcript 末尾（上一工具波次的结果之后）。运行上下文已固定在 history
 * 中所属的用户消息上，因此此前的 `[history][transcript…]` 逐字节不变。
 *
 * 戳记须在此处自行写入：`stampUnit` 只为其负责的区段写入戳记（起点在推入 assistant 消息时取得），
 * 不覆盖此处。`_group` 取 `historyMessages` 而不是执行记录：这是用户
 * 输入的内容；投影侧（`runtime/transcript.ts`）必须取相同的值，两侧口径不一致的后果比两侧同时出错更严重。
 */
async function* injectFollowUps(
  deps: LoopDeps,
  run: RunState,
): AsyncGenerator<AgentEvent, void, unknown> {
  if (!deps.followUps) return
  const { input, persist, transcript } = run
  for (const f of await deps.followUps()) {
    beginTodoDecision(run.ctx.state)
    const seq = run.nextSeq()
    const stepId = persist.landUserStep(input.runId, seq, {
      text: f.text,
      followUpId: f.id,
      ...(f.attachments?.length ? { attachments: f.attachments } : {}),
      ...(f.origin ? { origin: f.origin } : {}),
    })
    transcript.push({
      role: 'user',
      content: f.content,
      ...(!f.origin ? { _userText: f.text } : {}),
      _group: 'historyMessages',
      _step: stepStamp(input.runId, seq),
      ...(input.userMessageId ? { _messageId: input.userMessageId } : {}),
    })
    yield {
      type: 'message.injected',
      runId: input.runId,
      stepId: stepId as never,
      followUpId: f.id,
      content: f.text,
      ...(f.attachments?.length ? { attachments: f.attachments } : {}),
      // 与上方写入数据库的字段取值相同：两侧口径不一致时，实时事件渲染为消息气泡，刷新后渲染为执行记录。
      ...(f.origin ? { origin: f.origin } : {}),
    }
    yield* attachmentWarning(run, f.content)
    if (f.facts) run.notify(f.facts)
  }
}

/** 只提示新消息的投递问题，历史附件随请求再次装配时不重复提示。 */
function* attachmentWarning(run: RunState, content: WireMessage['content']): Generator<AgentEvent> {
  if (!Array.isArray(content)) return
  const invalid = content.flatMap((b) => (b.type === 'text' ? (b.invalidImages ?? []) : []))
  const reasons: string[] = []
  if (invalid.length) reasons.push(`图片无法读取，未发送：${invalid.join('、')}`)
  if (content.some((b) => b.type === 'image')) {
    if (run.adapter.spec.vision === false) reasons.push('当前模型不支持图片，附件图片未发送')
    else if (run.imagesRejected)
      reasons.push('本轮含图请求已被拒绝，新增图片未发送，下一轮可重新读取')
  }
  if (!reasons.length) return
  const text = reasons.join('；')
  const seq = run.nextSeq()
  const noticeId = run.persist.landUserStep(run.input.runId, seq, {
    text,
    notice: true,
    imageWarning: true,
  })
  run.pushNotice(text, seq)
  yield {
    type: 'tool.images_undelivered',
    runId: run.input.runId,
    noticeId: noticeId as StepId,
    message: text,
    stepIds: [],
  }
}
