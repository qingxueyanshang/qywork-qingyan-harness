/**
 * 摘要生成器：使用会话当前的 provider 档案，独立于主循环发送一次请求。
 *
 * 自动触发与手动 `/compact` 共用此实现。两份装配会逐渐偏离，且偏离难以
 * 发现：两条路径都能产出摘要，无法判断口径已经不同。
 */

import {
  concurrencyRejected,
  type SendOutcome,
  type Summarizer,
  sendLane,
  sendLimiter,
  transientErrorCode,
} from '@qywork/agent'
import {
  buildAdapter,
  type ChatRequest,
  estimateText,
  failureDiagnostics,
  ProviderError,
  type ProviderEvent,
  type ProviderProfile,
  type ProviderUsage,
  providerContentKind,
} from '@qywork/ai'
import { type EffortLevel, log, RESEND_LIMIT, resendDelay, waitOrAbort } from '@qywork/core'
import { summaryReferences } from './summary-references.ts'

export interface SummarizerOptions {
  /** 每次发起摘要时调用。轮次内的自动压缩返回本轮开始时的规格；手动压缩在发起时解析。 */
  profile: () => ProviderProfile
  /** 用户为当前「接口 × 模型」选择的思考档位；undefined 表示省略该字段，沿用模型默认值。 */
  effort?: () => EffortLevel | undefined
  /** 调用方的中断信号。未传入时只受流空闲判定约束。 */
  signal?: AbortSignal
  /** 重发前的等待。缺省为 `waitOrAbort`；测试注入以免按真实时间等待，与主循环的 `sleep` 相同。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * 有意不带工具与冻结前缀：摘要任务只需输入文本、输出文本，附带工具 schema
 * 会使本次调用同样逼近容量上限，而该调用正是在容量已超出时发出的。
 *
 * 思考档位遵循用户选择：用户已选择时原样继承，未选择时省略该字段、沿用模型默认值。
 * 摘要任务不得为提速而在后台降低用户选择的档位，也不得发送关闭思考的参数。
 *
 * 不设时限，与主请求相同：响应结束由传输层判定（`ai` 的 `traceFetch`）。不要另设总时长或静默上限：
 * 慢速或长时间思考的摘要并非无响应，中止它等于作废一次已经计费的正常调用。
 *
 * 发出前取得与主请求同一个在途名额（`sendLimiter`）：第三方接口的并发按请求方计算，
 * 绕过名额的请求在第三方接口饱和时不排队，收到的并发拒绝也不会收紧上限。
 *
 * 预算单位是 token，直接作为 `max_tokens` 申报。以 `max_tokens` 结束的调用返回
 * null：不完整的摘要比没有摘要更有害，因为它在形式上是完整的。
 */
export function makeSummarizer(opts: SummarizerOptions): Summarizer {
  return async (prompt, budgetTokens, trace) => {
    let preparationStartedAt = Date.now()
    const profile = opts.profile()
    const adapter = buildAdapter(profile)
    const selectedEffort = opts.effort?.()
    const effort =
      selectedEffort && adapter.spec.effortLevels.includes(selectedEffort)
        ? selectedEffort
        : undefined
    const willThink = effort !== undefined || adapter.spec.thinksByDefault

    const references = summaryReferences(prompt)
    const req: ChatRequest = {
      model: adapter.spec.id,
      system: [{ text: '你是会话摘要器。只输出摘要正文。' }],
      messages: [{ role: 'user', content: references.prompt }],
      tools: [],
      /*
       * 会思考的模型不能以正文预算作为 `max_tokens`。
       *
       * 思考与正文共用同一上限，而思考不进入投影；限制为正文预算时，
       * 模型在思考阶段即耗尽额度，正文未写完即被截断，整份作废
       * （实测 deepseek-v4-flash：一句话摘要消耗 259 个思考 token，
       * 正文只有 10 个字）。结果是摘要段始终失败，压缩退化为只有收纳段。
       *
       * 正文长度由提示词中的字数要求约束，此处只保证模型有足够的输出空间。
       * 不思考的模型的正文即全部输出，直接申报预算即可。
       */
      maxOutputTokens: willThink
        ? adapter.spec.maxOutputTokens
        : Math.min(adapter.spec.maxOutputTokens ?? budgetTokens, budgetTokens),
      ...(effort ? { effort } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }
    if (!trace) throw new Error('摘要请求缺少会话记账上下文')
    /*
     * 暂时故障（连接失败、空闲超时、上游暂时不可用、限流）按主请求的同一规则重发：同一失败码集合
     * （`transientErrorCode`）、同一次数上限与退避（`RESEND_LIMIT`、`resendDelay`）。不重发时，一次 503
     * 即导致手动压缩只完成收纳、摘要未完成，而同一时刻的主请求会自行恢复。
     */
    let groupId = ''
    for (let resends = 0; ; resends++) {
      let text = ''
      let done: Extract<ProviderEvent, { type: 'done' }> | undefined
      let usage: ProviderUsage | null = null
      const requestId = trace.open(req, adapter, resends)
      if (resends === 0) groupId = requestId
      // 请求登记晚于提示词处理；按请求号补充准备起点，其余时刻取自逐请求账本。
      log.info('compaction', '摘要请求准备计时', { requestId, preparationStartedAt })
      let providerEvents = 0
      let lastEventAt = Date.now()
      // 在账本行写入之后、发出之前取得名额，排队时间不计入发出时刻。规则与主请求相同（`attempt.ts`）。
      let release: ((outcome: SendOutcome) => void) | null = null
      try {
        const granted = await sendLimiter.acquire(
          sendLane(adapter),
          opts.signal ?? new AbortController().signal,
        )
        release = granted
        const request = trace.cloud ? { ...req, cloudAttempt: () => ({ requestId, groupId }) } : req
        for await (const ev of adapter.stream(request)) {
          // 适配器在请求体装配完成后、调用传输层前报告 request_prepared。
          if (ev.type === 'request_prepared') {
            trace.sent(requestId)
            continue
          }
          if (ev.type === 'response_started') {
            trace.headers(requestId, ev.headersAt, ev.cloudRequestId ?? null)
            continue
          }
          providerEvents++
          lastEventAt = Date.now()
          if (providerEvents === 1) trace.firstEvent(requestId)
          const kind = providerContentKind(ev)
          if (kind !== null && 'at' in ev) trace.content(requestId, ev.at, kind)
          if (ev.type === 'text_delta') text += ev.delta
          else if (ev.type === 'done') done = ev
          else if (ev.type === 'usage') {
            usage = ev.usage
          }
        }
        granted('completed')
      } catch (err) {
        release?.(concurrencyRejected(err) ? 'concurrency_rejected' : 'failed')
        const pe = err instanceof ProviderError ? err : null
        const aborted = opts.signal?.aborted === true
        // 非 2xx 响应的响应头不经过 `response_started`，其时刻只记录在传输读数中。规则与主请求相同。
        if (pe?.transport?.headersAt != null) {
          trace.headers(requestId, pe.transport.headersAt, pe.transport.cloudRequestId ?? null)
        }
        // 与主请求使用同一套终态：被拒绝为 rejected，其余情况（流被截断、中断、连接断开）均为 uncertain。
        trace.settle(
          requestId,
          pe?.rejected ? 'rejected' : 'uncertain',
          pe?.usage ?? usage,
          aborted ? null : (pe?.code ?? 'internal_error'),
          done?.rawStopReason,
          aborted ? null : err instanceof Error ? err.message : String(err),
        )
        const transient = !aborted && pe !== null && transientErrorCode(pe.code)
        const resend = transient && resends < RESEND_LIMIT
        const backoffMs = resend ? resendDelay(resends, pe.retryAfterMs) : null
        const at = resend ? Date.now() : null
        trace.diagnostic(requestId, {
          ...failureDiagnostics(err),
          providerEvents,
          silentMs: Math.max(0, Date.now() - lastEventAt),
          assistantChars: text.length,
          toolCallCount: 0,
          retry: {
            decision: aborted
              ? 'interrupted'
              : resend
                ? 'resend'
                : transient
                  ? 'limit_exhausted'
                  : 'not_retryable',
            attempt: resend ? resends + 1 : null,
            max: RESEND_LIMIT,
            backoffMs,
            at,
          },
        })
        if (!resend || backoffMs === null) throw err
        await (opts.sleep ?? waitOrAbort)(backoffMs, opts.signal ?? new AbortController().signal)
        if (opts.signal?.aborted) throw err
        preparationStartedAt = Date.now()
        continue
      }

      const completedNormally =
        !!done && (done.stopReason === 'end_turn' || done.stopReason === 'stop_sequence')
      const restored = completedNormally ? references.restore(text.trim()) : ''
      const summaryTextTokens = restored ? estimateText(restored, adapter.spec.density) : null
      trace.settle(requestId, 'received', usage, null, done?.rawStopReason, null, summaryTextTokens)
      if (!done || done.stopReason === 'max_tokens') return null
      if (done.stopReason !== 'end_turn' && done.stopReason !== 'stop_sequence') {
        throw new Error(
          done.refusal?.explanation || `摘要未完成：${done.rawStopReason || done.stopReason}`,
        )
      }
      return restored || null
    }
  }
}
