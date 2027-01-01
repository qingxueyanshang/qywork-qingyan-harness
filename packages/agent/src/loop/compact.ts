/** 按配置阈值和请求体上限触发轮内压缩；工具投递额度不触发历史压缩。 */

import type { ProviderError } from '@qywork/ai'
import { estimateMessages } from '@qywork/ai/text'
import type { AgentEvent, CompactionStage } from '@qywork/core'
import { envelopeHeadTokens, log } from '@qywork/core'
import { type CompactionOutcome, compactionRecordOf } from '../compaction.ts'
import { batchReserve, COMPACTION_HARD_CAP_TOKENS } from '../delivery.ts'
import { drainUntil } from '../event-queue.ts'
import { markCompacted } from '../registry.ts'
import { breakdownOf, envelopeHashOf, measureRequest, softLimit } from './request.ts'
import { type LoopHost, type RunState, type TurnState, untilAborted } from './run-state.ts'

/** 先写会话记录再发送进度，刷新与实时事件读取同一份状态。 */
function compactionProgress(run: RunState, stepSeq: number, stage: CompactionStage): AgentEvent {
  run.persist.recordCompaction(run.input.runId, stepSeq, {
    phase: 'started',
    stage,
    manifestRevision: 0,
    compactedMessages: 0,
  })
  return { type: 'compaction', runId: run.input.runId, stepSeq, phase: 'started', stage }
}

function compactionMessage(outcome: CompactionOutcome) {
  return 'message' in outcome && outcome.message ? { message: outcome.message } : {}
}

/** 避免在同一批工具前后反复请求摘要。窗口余量不足两批时，至多消耗一半余量再尝试。 */
function retryAt(run: RunState, occupancy: number): number {
  const remaining = run.threshold.contextWindow - occupancy
  if (remaining <= 0) return run.threshold.contextWindow
  return occupancy + Math.min(batchReserve(run.threshold), Math.ceil(remaining / 2))
}

/** 收纳结果始终用于计量；只有压缩成功（含无需摘要的收纳）才启用首笔限制。 */
function applyProjection(
  run: RunState,
  outcome: Extract<CompactionOutcome, { status: 'compacted' }>,
  occupancy: number,
) {
  run.anchor = null
  run.contextEstimate = outcome.manifest.contextAfter
  run.summaryRetryAt = outcome.reasonCode
    ? retryAt(run, run.contextEstimate?.total ?? occupancy)
    : null
  run.pendingFirstAfterCompaction = !outcome.reasonCode
}

/**
 * ── 压缩触发：主入口 ──
 *
 * 发送前按占用检查。容量拒绝路径（`recoverFromOverflow`）是第二个**调用点**，不是第二个
 * 权威：调用同一个 `CompactionPort.run()`、写入同一份 manifest。
 *
 * 主路径不采用「先发送、被 provider 拒绝后压缩、然后重发」：该方式每次触发都要
 * 先消耗一次必然失败的长请求，长 prompt 下耗时数秒至数十秒且产生费用。占用读数采用
 * 锚定估算（provider 真值 + 锚点之后一轮的本地增量），误差限制在单轮增量之内，
 * 足以用于发送前判断。
 *
 * 估算失误时此处放行，由容量拒绝路径作为后备处理；该路径的触发条件很严格，
 * 泛化的 400 不触发（理由见该函数的注释）。
 *
 * 返回 `interrupted` 时 `run.stopReason` 已置为 `user_interrupt`，调用方结束循环。
 */
export async function* compactBeforeSend(
  host: LoopHost,
  run: RunState,
  turn: TurnState,
  bodyOverflow?: 'local' | 'rejected',
): AsyncGenerator<AgentEvent, 'compacted' | 'unchanged' | 'interrupted', unknown> {
  if (run.transcript.length <= run.compactedAt) return 'unchanged'
  // 已结算的拒绝请求占用当前编号；摘要与后续主请求从下一编号开始。
  return yield* compactOverSoftLimit(host, run, turn, {
    occupancy: run.occupancyOf(turn.req),
    estimated: measureRequest(turn.req, run.adapter.spec, run.density),
    summaryTurn: run.requestTurn + (bodyOverflow === 'rejected' ? 1 : 0),
    latestUnitSeen: false,
    bodyOverflow,
  })
}

/**
 * 执行工具之前按同一条阈值线检查；达到单次投递上限只限制本批工具返回量。
 *
 * **必须在打开第一条工具记录之前调用。** 压缩记录占用一个 step 序号，位于同一批次的工具记录之间时，
 * `runtime/transcript.ts` 的 `stepsToUnits` 只收集连续的同批次记录，本次决策会被拆分为两个单元：
 * 重建的历史与实际对话结构不同，前一段的结果还可能在模型取得之前被折叠。位于本次响应的
 * text / thinking 与工具记录之间时仍是一个单元。
 *
 * 读数与发送前采用同一口径：有锚点时取锚点（响应后已包含本轮输出）；没有锚点时取上一次请求的估算
 * 加上本次响应推进 transcript 的 assistant 消息。不为计算占用而重新装配请求：装配会多执行一次投影。
 */
export async function* compactBeforeTools(
  host: LoopHost,
  run: RunState,
  turn: TurnState,
): AsyncGenerator<AgentEvent, { occupancy: number; scale: number } | 'interrupted', unknown> {
  const estimated =
    measureRequest(turn.req, run.adapter.spec, run.density) +
    estimateMessages(run.transcript.slice(turn.unitStart), run.density)
  const occupancy = run.meter(estimated).tokens
  const scale = occupancy > 0 ? Math.min(1, estimated / occupancy) : 1
  // 上一次压缩已处理本次响应之前的全部历史：本次响应属于最后一个单元，不可折叠，不再重试。
  if (run.compactedAt >= turn.unitStart) return { occupancy, scale }
  // 本轮的编号已被刚完成的主请求占用：摘要请求占用下一个编号，下一轮主请求再顺延。
  // 上一次决策的账目在此之后才由 `openBatchBudget` 重开。
  const done = yield* compactOverSoftLimit(host, run, turn, {
    occupancy,
    estimated,
    summaryTurn: run.requestTurn + 1,
    latestUnitSeen: true,
  })
  if (done === 'interrupted') return 'interrupted'
  if (done === 'unchanged') return { occupancy, scale }
  // 新投影仍沿用 manifest 的估算基准，投递额度与发送前的读数保持一致。
  const compactedEstimate = measureRequest(turn.req, run.adapter.spec, run.density)
  const compactedOccupancy = run.meter(compactedEstimate).tokens
  return {
    occupancy: compactedOccupancy,
    scale: compactedOccupancy > 0 ? Math.min(1, compactedEstimate / compactedOccupancy) : 1,
  }
}

/**
 * 发送前与执行工具前按同一阈值检查。请求体超限时使用同一压缩端口，不受 token 触发比例限制。
 *
 * 成功压缩后首次发送的完整请求可能因新增输入超出硬顶。此时按 `recovery` 执行，
 * 摘要失败时保留已有投影，后续按模型窗口判断是否仍能发送。
 */
async function* compactOverSoftLimit(
  host: LoopHost,
  run: RunState,
  turn: TurnState,
  at: {
    occupancy: number
    estimated: number
    summaryTurn: number
    latestUnitSeen: boolean
    bodyOverflow?: 'local' | 'rejected' | undefined
  },
): AsyncGenerator<AgentEvent, 'compacted' | 'unchanged' | 'interrupted', unknown> {
  const { adapter, input, persist, density } = run
  const { occupancy } = at
  const limit = softLimit(run.threshold)
  const overCap = run.firstAfterCompaction() && occupancy > COMPACTION_HARD_CAP_TOKENS
  if (occupancy < limit) run.summaryRetryAt = null
  if (!at.bodyOverflow && !overCap && occupancy < Math.max(limit, run.summaryRetryAt ?? 0)) {
    return 'unchanged'
  }

  run.compactedAt = run.transcript.length
  log.info('agent', '触发压缩', {
    occupancy,
    softLimit: limit,
  })
  const stepSeq = run.nextSeq()
  yield compactionProgress(run, stepSeq, 'preparing')
  // 摘要请求按当前轮次记账，等待期间持续发送进度。
  const trace = host.summaryTrace(run, at.summaryTurn)
  const outcome = yield* drainUntil(
    run.emitQueue,
    untilAborted(
      input.signal,
      host.compaction.run({
        signal: input.signal,
        trace,
        trigger: at.bodyOverflow || occupancy < limit ? 'recovery' : 'automatic',
        model: adapter.spec.id,
        latestUnitSeen: at.latestUnitSeen,
        occupancy,
        estimatedOccupancy: at.estimated,
        measure: (project) => host.measure(run, project),
        contextWindow: adapter.spec.contextWindow,
        compactPercent: run.threshold.compactPercent,
        density,
        onProgress: (stage) => {
          if (!input.signal.aborted) {
            run.emitQueue.push(compactionProgress(run, stepSeq, stage))
          }
        },
      }),
    ),
  )
  if (trace.opened) {
    const consumed = trace.opened + (at.bodyOverflow === 'rejected' ? 1 : 0)
    run.requestTurn += consumed
    run.turnIndex += consumed
    if (trace.merged) {
      yield { type: 'usage', runId: input.runId, usage: run.usage }
    }
  }
  if (outcome.status === 'aborted') {
    /*
     * 中断时不更新压缩投影；运行中的 step 由 run 收尾统一标记为停止。
     */
    run.stopReason = 'user_interrupt'
    return 'interrupted'
  }
  if (outcome.status === 'compacted') {
    markCompacted(run.ctx.state)
    persist.recordCompaction(input.runId, stepSeq, {
      trigger: at.bodyOverflow ? 'overflow' : 'automatic',
      occupancy,
      estimatedOccupancy: at.estimated,
      contextWindow: adapter.spec.contextWindow,
      ...compactionMessage(outcome),
      phase: 'done',
      ...compactionRecordOf(outcome.manifest),
      summarized: outcome.summarized,
      ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
    })
    yield {
      type: 'compaction',
      runId: input.runId,
      stepSeq,
      phase: 'done',
      manifest: outcome.manifest,
      ...compactionMessage(outcome),
      summarized: outcome.summarized,
      ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
    }
    /*
     * 锚点作废。
     *
     * 锚点描述的是**折叠前**的前缀，折叠后仍用它计算会使读数不下降，
     * 下一步再次越线、再次压缩：压缩变为每步一次的无限循环。
     * 使用 manifest 的压缩后估算，按重建请求的本地差额推进；下一次真值到来即重新锚定。
     *
     * 此处不应用信封修正（`RunState.rebaseAnchor`）：压缩替换的是消息侧的主要部分，
     * 头部修正只覆盖信封的三项，修正后的数值仍是折叠前的数值。
     */
    applyProjection(run, outcome, occupancy)
    // 压缩修改的是投影，必须重新装配：发送旧请求会使本次压缩无效。
    turn.req = host.buildRequest(run)
    turn.breakdown = breakdownOf(turn.req, density, adapter.spec)
    return 'compacted'
  } else {
    if (outcome.status === 'failed') {
      run.summaryRetryAt = retryAt(run, occupancy)
      run.pendingFirstAfterCompaction = false
    }
    // **skipped 与 failed 分开报告**：「没有可压缩的内容」不是失败，
    // 将其记为压缩失败会报告一个并不存在的故障。
    const phase = outcome.status === 'skipped' ? 'skipped' : 'failed'
    persist.recordCompaction(input.runId, stepSeq, {
      trigger: at.bodyOverflow ? 'overflow' : 'automatic',
      occupancy,
      estimatedOccupancy: at.estimated,
      contextWindow: adapter.spec.contextWindow,
      ...compactionMessage(outcome),
      phase,
      manifestRevision: 0,
      compactedMessages: 0,
      reasonCode: outcome.reasonCode,
    })
    yield {
      type: 'compaction',
      runId: input.runId,
      stepSeq,
      phase,
      ...compactionMessage(outcome),
      reasonCode: outcome.reasonCode,
    }
  }
  return 'unchanged'
}

/** 被容量拒绝的那次尝试的现场信息，由发送阶段传入。 */
export interface OverflowAttempt {
  /** 被拒的错误本身；恢复失败时原样抛出。 */
  err: unknown
  pe: ProviderError
  /** 把本次尝试的重试裁决写入请求账。 */
  recordDecision(decision: 'interrupted' | 'context_compaction' | 'context_compaction_failed'): void
  /** 本轮已开的请求记录行数，与发送阶段共用；压缩后重发另起一个 turn，从 0 重新计数。 */
  ledger: { sendIndex: number }
}

/**
 * ── 容量拒绝：压缩一次再重发 ──
 *
 * 这是压缩的**第二个调用点**，不是第二个权威：调用同一个
 * `CompactionPort.run()`、写入同一份 manifest、使用同一条落库路径、
 * 失败时仍报告 `context_overflow`。
 *
 * 必须保留本路径：本地估算可能低于真值（无法读取时长或画面尺寸的视频不计入估算，未实测的 tokenizer 没有标定）。低估足够大时
 * 发送前检查始终放行、provider 始终拒绝、重试得到的仍是同一个估算：**会话就此停滞，
 * 手动压缩也无法恢复**（附件在保留区中）。失败路径必须有终态。
 *
 * 触发条件很严格：只有 `code` 不够，必须同时带有 `capacity`
 * （`ai/capacity.ts` 的严格分类：provider 原生容量码或强消息匹配），
 * 泛化的 400 不触发。宁可不恢复，也不能把一次参数错误当作容量问题
 * 反复压缩。
 *
 * 调用方只在 `code === 'context_overflow'`、带有 `capacity` 且本 run 尚未恢复过时调用。
 * 返回即表示请求已重建、应当重发；其余情形原样抛出被拒的错误。
 */
export async function* recoverFromOverflow(
  host: LoopHost,
  run: RunState,
  turn: TurnState,
  attempt: OverflowAttempt,
): AsyncGenerator<AgentEvent, void, unknown> {
  const { adapter, input, persist, density, transcript } = run
  const { err, pe } = attempt
  run.overflowRecovered = true
  const cap = pe.capacity!
  /*
   * 用 provider 自报的输入量校正锚点：它是真值，而本地估算
   * 刚被证明有误。无法取得时把锚点作废、退回估算，**不要用本地估算
   * 填入此处**：本地估算正是超出窗口的原因，填入等于再次确认错误。
   */
  if (cap.reportedInputTokens !== null) {
    run.anchor = {
      tokens: cap.reportedInputTokens,
      uncovered: 0,
      transcriptIndex: transcript.length,
      model: turn.req.model,
      headTokens: envelopeHeadTokens(turn.breakdown),
      envelope: envelopeHashOf(turn.req, adapter.spec),
      prompt: cap.reportedInputTokens,
      measured: turn.measured,
    }
  } else {
    run.anchor = null
  }
  run.contextEstimate = undefined
  // 压缩前后用**同一口径**估算请求本身。判据不是「压缩返回成功」：
  // 收纳段可能已经落库，却未减少任何 token。
  const sizeBefore = measureRequest(turn.req, adapter.spec, density)
  const stepSeq = run.nextSeq()
  yield compactionProgress(run, stepSeq, 'preparing')
  /*
   * 被拒的那次已占用 (requestTurn, retry)。摘要请求记入下一个 turn；压缩后重发的
   * 是另一份内容（历史已替换为摘要），不再计为同一 turn 的重试，同样另起一个 turn。
   */
  const trace = host.summaryTrace(run, run.requestTurn + 1)
  const outcome = yield* drainUntil(
    run.emitQueue,
    untilAborted(
      input.signal,
      host.compaction.run({
        signal: input.signal,
        trace,
        trigger: 'recovery',
        model: adapter.spec.id,
        // 被拒的那次请求中的最后一批结果尚未送达模型。
        latestUnitSeen: false,
        occupancy: cap.reportedInputTokens ?? run.occupancyOf(turn.req),
        // `sizeBefore` 即本次请求的本地估算，来自同一次装配、同一口径。
        estimatedOccupancy: sizeBefore,
        measure: (project) => host.measure(run, project),
        contextWindow: adapter.spec.contextWindow,
        compactPercent: run.threshold.compactPercent,
        density,
        onProgress: (stage) => {
          if (!input.signal.aborted) run.emitQueue.push(compactionProgress(run, stepSeq, stage))
        },
      }),
    ),
  )
  if (trace.opened) {
    run.requestTurn += 1 + trace.opened
    run.turnIndex += 1 + trace.opened
    attempt.ledger.sendIndex = 0
    if (trace.merged) {
      yield { type: 'usage', runId: input.runId, usage: run.usage }
    }
  }
  if (outcome.status === 'aborted') {
    run.stopReason = 'user_interrupt'
    attempt.recordDecision('interrupted')
    throw err
  }
  if (outcome.status === 'compacted') {
    const rebuilt = host.buildRequest(run)
    if (measureRequest(rebuilt, adapter.spec, density) < sizeBefore) {
      markCompacted(run.ctx.state)
      persist.recordCompaction(input.runId, stepSeq, {
        trigger: 'overflow',
        occupancy: cap.reportedInputTokens ?? run.occupancyOf(turn.req),
        estimatedOccupancy: sizeBefore,
        contextWindow: adapter.spec.contextWindow,
        ...compactionMessage(outcome),
        phase: 'done',
        ...compactionRecordOf(outcome.manifest),
        summarized: outcome.summarized,
        ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      })
      yield {
        type: 'compaction',
        runId: input.runId,
        stepSeq,
        phase: 'done',
        manifest: outcome.manifest,
        ...compactionMessage(outcome),
        summarized: outcome.summarized,
        ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      }
      run.compactedAt = transcript.length
      applyProjection(run, outcome, cap.reportedInputTokens ?? run.occupancyOf(turn.req))
      // 用压缩后的计量基准重新计算输出上限，避免沿用被拒请求的占用。
      turn.req = host.buildRequest(run)
      turn.breakdown = breakdownOf(turn.req, density, adapter.spec)
      attempt.recordDecision('context_compaction')
      return
    }
  }
  /*
   * **请求未变小时不重发。** 同一份字节再次发送只会得到同一个拒绝，
   * 且需要支付全额的长 prompt 费用。
   */
  const phase = outcome.status === 'skipped' ? 'skipped' : 'failed'
  const reasonCode = outcome.status === 'compacted' ? 'no_reduction' : outcome.reasonCode
  persist.recordCompaction(input.runId, stepSeq, {
    trigger: 'overflow',
    occupancy: cap.reportedInputTokens ?? run.occupancyOf(turn.req),
    estimatedOccupancy: sizeBefore,
    contextWindow: adapter.spec.contextWindow,
    ...compactionMessage(outcome),
    phase,
    // 请求未变小时 manifest 已改写，记录其实际修订号与边界。
    ...(outcome.status === 'compacted'
      ? compactionRecordOf(outcome.manifest)
      : { manifestRevision: 0, compactedMessages: 0 }),
    reasonCode,
  })
  yield {
    type: 'compaction',
    runId: input.runId,
    stepSeq,
    phase,
    reasonCode,
    ...compactionMessage(outcome),
  }
  attempt.recordDecision('context_compaction_failed')
  throw err
}

/**
 * ── 上游输入骤降（会话历史未完整送达）：自动压缩一次再重发 ──
 *
 * 与 `recoverFromOverflow` 共用同一条 `CompactionPort.run()` 与落库路径，每轮限恢复一次。
 * 只有压缩后请求体估算确实变小时才重发；无法压缩或未缩小时返回 `'failed'`，
 * 由主循环照常以 `provider_error` 停止，避免无限循环与无意义重发。
 */
export async function* recoverFromDroppedInput(
  host: LoopHost,
  run: RunState,
  turn: TurnState,
): AsyncGenerator<AgentEvent, 'recovered' | 'failed' | 'interrupted', unknown> {
  const { adapter, input, persist, density, transcript } = run
  run.droppedInputRecovered = true
  const sizeBefore = measureRequest(turn.req, adapter.spec, density)
  const occupancy = run.occupancyOf(turn.req)
  const stepSeq = run.nextSeq()
  yield compactionProgress(run, stepSeq, 'preparing')
  const trace = host.summaryTrace(run, run.requestTurn + 1)
  const outcome = yield* drainUntil(
    run.emitQueue,
    untilAborted(
      input.signal,
      host.compaction.run({
        signal: input.signal,
        trace,
        trigger: 'recovery',
        model: adapter.spec.id,
        // 上游未完整处理历史，最近一批结果视作尚未完整送达模型。
        latestUnitSeen: false,
        occupancy,
        estimatedOccupancy: sizeBefore,
        measure: (project) => host.measure(run, project),
        contextWindow: adapter.spec.contextWindow,
        compactPercent: run.threshold.compactPercent,
        density,
        onProgress: (stage) => {
          if (!input.signal.aborted) run.emitQueue.push(compactionProgress(run, stepSeq, stage))
        },
      }),
    ),
  )
  if (trace.opened) {
    // 本次主请求已结算，重发由外层循环进入下一轮；此处只计入摘要请求。
    run.requestTurn += trace.opened
    run.turnIndex += trace.opened
    if (trace.merged) {
      yield { type: 'usage', runId: input.runId, usage: run.usage }
    }
  }
  if (outcome.status === 'aborted') {
    run.stopReason = 'user_interrupt'
    return 'interrupted'
  }
  if (outcome.status === 'compacted') {
    const rebuilt = host.buildRequest(run)
    if (measureRequest(rebuilt, adapter.spec, density) < sizeBefore) {
      markCompacted(run.ctx.state)
      persist.recordCompaction(input.runId, stepSeq, {
        trigger: 'automatic',
        occupancy,
        estimatedOccupancy: sizeBefore,
        contextWindow: adapter.spec.contextWindow,
        ...compactionMessage(outcome),
        phase: 'done',
        ...compactionRecordOf(outcome.manifest),
        summarized: outcome.summarized,
        ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      })
      yield {
        type: 'compaction',
        runId: input.runId,
        stepSeq,
        phase: 'done',
        manifest: outcome.manifest,
        ...compactionMessage(outcome),
        summarized: outcome.summarized,
        ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      }
      run.compactedAt = transcript.length
      applyProjection(run, outcome, occupancy)
      return 'recovered'
    }
  }
  const phase = outcome.status === 'skipped' ? 'skipped' : 'failed'
  const reasonCode = outcome.status === 'compacted' ? 'no_reduction' : outcome.reasonCode
  persist.recordCompaction(input.runId, stepSeq, {
    trigger: 'automatic',
    occupancy,
    estimatedOccupancy: sizeBefore,
    contextWindow: adapter.spec.contextWindow,
    ...compactionMessage(outcome),
    phase,
    ...(outcome.status === 'compacted'
      ? compactionRecordOf(outcome.manifest)
      : { manifestRevision: 0, compactedMessages: 0 }),
    reasonCode,
  })
  yield {
    type: 'compaction',
    runId: input.runId,
    stepSeq,
    phase,
    reasonCode,
    ...compactionMessage(outcome),
  }
  return 'failed'
}
