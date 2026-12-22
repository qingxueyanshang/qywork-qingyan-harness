/**
 * 一轮响应接收完毕之后的处理：请求账写入终态、本轮输出追加到 transcript、锚点前移，以及没有工具
 * 可执行时的停机判定。
 */

import { estimateContent } from '@qywork/ai'
import type { AgentEvent } from '@qywork/core'
import { envelopeHeadTokens, log, TODO_BLOCKERS, TODO_FAILURES, todoReason } from '@qywork/core'
import { DelegatePort } from '../ports/delegate.ts'
import { TodoPort } from '../ports/todos.ts'
import { cycleFingerprint } from '../progress.ts'
import { envelopeHashOf } from './request.ts'
import type { RunState, TurnState } from './run-state.ts'

/**
 * 回报的输入量的上限：超过时该回执不描述本次请求，锚点与静默溢出判定都不使用它，账本行也不标为锚点。
 *
 * 超出的部分不是本次发送的内容，压缩也无法回收：以这类回执为锚点时读数虚高，每次发送前都触发自动压缩并以
 * 「无可压缩内容」跳过，工具结果的投递额度降为 0（实测一个第三方接口每次多报约 61 万缓存命中）。
 *
 * 取本地估算的 1.5 倍加 2 万：已标定型号单段内容 90% 的偏差在 14% 以内、图片在 5% 以内；第三方接口在请求前注入的
 * 隐藏系统提示实测约 8,600 token。原生发送的视频都能读取时长与尺寸，同样计入本地估算。
 */
function inputLimit(turn: TurnState): number {
  return turn.measured * 1.5 + 20_000
}

/** 本次请求中图片与视频的估算。两种下限都不计这部分：它们按像素上限估算，只能偏高，且各接口的计数方式不同。 */
function mediaTokens(run: RunState, turn: TurnState): number {
  let media = 0
  for (const m of turn.req.messages) {
    if (typeof m.content !== 'string' && m.content) {
      media += estimateContent(
        m.content.filter((b) => b.type !== 'text'),
        run.density,
      )
    }
  }
  return media
}

/**
 * 按本地估算的下限：回报的输入量低于它时，接口没有处理本次发送的全部内容，会话历史未送达模型。
 *
 * 该回执不作为锚点，本轮响应不可用（`unusableNote`）：模型在缺少历史的情况下给出的工具调用不执行，本轮以
 * provider_error 停止。作为锚点时读数远低于发送量，自动压缩不再触发，而模型在每一轮都缺少历史。
 *
 * 取系统提示词、工具定义与图片视频之外的部分减 2 万后的四分之一：账本中各型号正常回执与估算之比的最小值为 0.35
 * （2026-11-16 统计约 5 万次请求），第三方接口丢弃历史时为 0.03 至 0.28（只计入系统提示词、工具定义与最后一条用户消息之后的内容）。
 * 不计系统提示词与工具定义：部分兼容接口回报的输入不含工具定义，而历史很短时差额只是这一部分。
 */
function estimateFloor(turn: TurnState, media: number): number {
  return (turn.measured - envelopeHeadTokens(turn.breakdown) - media - 20_000) / 4
}

/**
 * 按锚点的下限：内容只追加时，如实计数的接口计入的输入量不会少于锚点请求。
 *
 * 只扣除两类已知的计数差异：部分线路不计系统提示词与工具定义（实测隔次少计约 3.5 万，等于工具定义的估算），
 * 图片与视频的计数方式不同；另留 1 万计数误差。扣除之后仍然减少，即本次处理的会话历史少于锚点请求。
 * 按估算的下限覆盖不到这一形状：接口只处理了一部分历史时，回报约为估算的 0.3 至 0.6。
 * 2026-11-28 统计：直连与云端接口 26,163 对相邻请求无一低于该下限。
 *
 * 本次的估算小于锚点请求时，内容不是只追加（图片已缩小或移出），返回 null，不比较。
 */
function anchorFloor(run: RunState, turn: TurnState, media: number): number | null {
  const anchor = run.anchor
  if (!anchor || anchor.model !== turn.req.model || turn.measured < anchor.measured) return null
  return anchor.prompt - envelopeHeadTokens(turn.breakdown) - media - 10_000
}

/**
 * 按本地估算的送达线：回报的输入量不低于它时，不按锚点判定未送达。
 *
 * 扣除项与按锚点的下限相同。锚点请求本身可能多计（不超过 `inputLimit` 即被采信），以它为基准时，下一次如实计数的
 * 回执也会低于锚点下限。2026-12-08 统计本机日志中 37 次未送达判定：12 次回报为估算的 0.91 至 1.16 倍，均因锚点
 * 请求多计而被误判（如估算 28.7 万的请求，锚点下限为 37.2 万），每次都触发一次压缩；其余 25 次为估算的 0.07 至
 * 0.76 倍，仍低于本线。
 *
 * 取扣除项后估算减 1 万与其 0.8 倍中较低者：接口只处理一部分历史时回报为估算的 0.3 至 0.6。只减 1 万时，
 * 2026-12-10 一次回报为估算 0.87 倍的请求（锚点请求计入为估算的 1.22 倍）仍被判为未送达，丢弃了本轮响应并触发压缩。
 * 不要放宽到 0.7：本机日志 42 次判定中，误判的回报不低于其余部分的 0.889，内容只追加而回报骤降的最高为 0.722
 * （MiniMax M4 按实测计数档重算），0.7 会放过后者。
 */
function deliveredFloor(turn: TurnState, media: number): number {
  const sent = turn.measured - envelopeHeadTokens(turn.breakdown) - media
  return Math.min(sent - 10_000, sent * 0.8)
}

function droppedFromAnchor(previous: number, prompt: number): string {
  return `模型服务计入的输入由 ${previous.toLocaleString('en-US')} token 降至 ${prompt.toLocaleString('en-US')} token，会话历史未完整送达模型`
}

function droppedFromEstimate(measured: number, prompt: number): string {
  return `发送约 ${measured.toLocaleString('en-US')} token，模型服务计入 ${prompt.toLocaleString('en-US')} token，会话历史未完整送达模型`
}

const TRUNCATED_NOTICE =
  '上一次响应的输出达到单次上限，在中途被截断，本轮未结束。从中断处继续，不重述已完成的部分，将剩余工作拆分为较小的步骤。'

/**
 * 清单中仍有 pending 或 in_progress 而本轮只有回复时的继续提示，`items` 是这些项。
 *
 * 提示以用户消息送达，须写明它不是用户的回复、不代表任何确认：只写「继续执行」时，模型把它当作
 * 用户对样张的确认，未等用户查看就生成了其余 27 页（宁德视觉升级 2026-10-21）。
 * 完成、受阻与失败的判定标准只写在系统提示中，此处只引用并列出类别取值：此处另写一种表述时，
 * 模型会按两处中较宽松的一种收尾。不要加入「把等待中的项改回 pending
 * 后结束本轮」一类的结束条件：pending 不带原因，模型遇到任何困难都能借此停止并询问用户。
 */
function continueNotice(items: string[]): string {
  return `本轮待办尚有未完成的项：${items.join('；')}。这是系统的自动提示，不是用户的回复，不表示用户确认或授权了任何事项。继续执行这些项，直至每一项按系统提示「工作方式」一节的定义完成、受阻（${TODO_BLOCKERS.join('、')}）或失败（${TODO_FAILURES.join('、')}）。清单中没有 pending 与 in_progress 后本轮结束。`
}

/**
 * 请求账写入终态，本轮输出写回 transcript，锚点按本轮真值前移。
 *
 * 返回 false 表示用户已中止，`run.stopReason` 已置为 `user_interrupt`。
 */
export function settleResponse(run: RunState, turn: TurnState): boolean {
  const { adapter, input, persist, transcript } = run
  run.turnIndex++

  const turnUsage = turn.turnUsage?.source === 'provider' ? turn.turnUsage : null
  // 送达判定只比较首段输入，下一轮的占用以末段结束时的窗口为准。
  const prompt = turnUsage
    ? (turnUsage.inference?.firstInput ??
      turnUsage.inputTokens + (turnUsage.cachedTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0))
    : 0
  const total = turnUsage?.inference?.endTokens ?? prompt + (turnUsage?.outputTokens ?? 0)
  // 0 不是可用的用量回执（部分第三方接口对所有请求回报 0），不据此判定。
  const media = mediaTokens(run, turn)
  const fromAnchor = anchorFloor(run, turn, media)
  const previousPrompt = run.anchor?.prompt ?? 0
  const belowAnchor =
    prompt > 0 && fromAnchor !== null && prompt < fromAnchor && prompt < deliveredFloor(turn, media)
  const dropped = belowAnchor || (prompt > 0 && prompt < estimateFloor(turn, media))
  const plausible = prompt <= inputLimit(turn) && !dropped

  // 流结束后为该行写入终态。中途被用户中断时记为 `uncertain`：
  // 无法判断 provider 是否完整接收，这正是 `uncertain` 的语义。
  // 是否作为锚点一并写入：下一轮与面板按该列选取锚点（`store` 的 `latestAnchoredProviderRequest`），不另行判定。
  persist.settleRequest(
    turn.requestId,
    input.signal.aborted ? 'uncertain' : 'received',
    turn.turnUsage,
    null,
    turn.rawStop,
    null,
    !input.signal.aborted && total > 0 && plausible,
    !input.signal.aborted && dropped,
  )

  if (input.signal.aborted) {
    run.stopReason = 'user_interrupt'
    return false
  }
  // provider 已接受并完成本次响应：压后首个请求结束。用量迟报或缺失时同样解除硬顶约束。
  run.pendingFirstAfterCompaction = false

  /*
   * `max_tokens` 终止时，本批工具调用一律无效。
   *
   * 输出被截断意味着最后一条调用的参数可能是不完整的 JSON，而截断处恰好是
   * 合法 JSON 时不会产生 `argumentsError`。按其执行即使用不完整的参数操作，
   * 且模型没有机会补全。整批在此丢弃，正文与思考照常记录，
   * 随后由 `concludeWithoutTools` 续写。
   */
  if (turn.providerStop === 'max_tokens') turn.calls.length = 0

  // 将本轮 assistant 输出写回 transcript：模型下一轮必须取得自己刚输出的内容与
  // 调用过的工具，否则会重复调用。上游未完整处理历史（`dropped`）时响应基于残缺上下文产生，
  // 不写回 transcript，避免污染随后触发的自动压缩与重发。
  turn.unitStart = transcript.length
  const preserveAssistantReasoning = adapter.spec.chatReasoningProtocol !== 'standard'
  const { calls } = turn
  if (
    !dropped &&
    (turn.assistantText ||
      calls.length ||
      turn.responseReasoning ||
      (turn.thinkingText && preserveAssistantReasoning))
  ) {
    transcript.push({
      role: 'assistant',
      content: turn.assistantText,
      ...(calls.length ? { toolCalls: calls } : {}),
      ...(turn.responseReasoning ? { responseReasoning: turn.responseReasoning } : {}),
      // 标准路径只回放工具轮；Qwen3.8 / GLM-5.3 的官方协议要求所有轮次完整回放。
      ...(turn.thinkingText && (calls.length || preserveAssistantReasoning)
        ? { reasoningContent: turn.thinkingText }
        : {}),
      _group: 'executionRecords',
      // 只有带工具调用的消息作为图片批次的锚；投影侧（`runtime/transcript.ts`）取相同的值。
      ...(calls.length ? { _batch: turn.requestId } : {}),
    })
    run.stampUnit(turn.unitStart)
  }

  /*
   * 锚点前移。只有实际取得 usage 时才移动：0 或缺失不是可用的用量回执，
   * 此时锚点保持不变、增量继续累加，显示值不会因一次漏报而骤降。
   *
   * `transcriptIndex` 取追加 assistant 消息之后的长度：本轮的输出
   * 已计入 `outputTokens`，再估算一次即重复计数。此后追加的
   * 工具结果才是锚点未覆盖的增量。
   */
  if (!turnUsage) return true
  if (dropped) {
    // 接口已明确拒答时保留该终态，不以回报的输入量改判为可恢复错误。
    if (turn.providerStop === 'refusal') return true
    log.warn('agent', '模型服务计入的输入量低于下限，会话历史未完整送达模型', {
      input: prompt,
      estimateFloor: Math.round(estimateFloor(turn, media)),
      anchorFloor: fromAnchor === null ? null : Math.round(fromAnchor),
      measured: turn.measured,
    })
    turn.droppedInput = true
    turn.unusableNote = belowAnchor
      ? droppedFromAnchor(previousPrompt, prompt)
      : droppedFromEstimate(turn.measured, prompt)
    return true
  }
  if (!plausible) {
    log.warn('agent', 'provider 回报的输入量超过上限，不作为占用读数', {
      input: prompt,
      limit: Math.round(inputLimit(turn)),
      measured: turn.measured,
    })
    return true
  }
  /*
   * 不要排除带视频的请求：保留在请求中的视频此后每次都随请求发出，真值是它们最准确的读数。
   */
  if (total > 0) {
    run.anchor = {
      tokens: total,
      uncovered: 0,
      transcriptIndex: transcript.length,
      model: turn.req.model,
      headTokens: envelopeHeadTokens(turn.breakdown),
      envelope: envelopeHashOf(turn.req, run.adapter.spec),
      prompt,
      measured: turn.measured,
    }
    run.contextEstimate = undefined
  }
  /*
   * 静默溢出。
   *
   * 部分 provider 超出窗口时不报错，而是静默丢弃超出部分并照常返回
   * （实测 deepseek-v4-flash：发出约 200 万 token，回报收到 1,000,086，
   * 而窗口正好为 1,000,000，全程没有任何错误）。这类 provider 无法通过错误分类
   * 触发恢复，而会话已在无提示地丢失历史，比超出窗口时报错更严重：
   * 后者至少有终态。
   *
   * 判据由两个真值推出：provider 回报的输入量达到模型的窗口上限。
   * 无需可调阈值，达到窗口即可确定。
   *
   * 处理方式是重新允许压缩，而不是作废本轮：回答已经取得，作废没有意义；
   * 将进展判据清零后，下一次发送前的检查会重新折叠一次。
   */
  if (total >= adapter.spec.contextWindow) {
    log.warn('agent', 'provider 静默截断：回报的输入量达到窗口上限', {
      input: total,
      contextWindow: adapter.spec.contextWindow,
    })
    run.compactedAt = -1
  } else {
    // 请求已能容纳且历史完整送达。此后再次溢出或骤降属于新情况，自动恢复重新可用。
    run.overflowRecovered = false
    run.droppedInputRecovered = false
  }
  return true
}

/**
 * 本轮响应不可用（模型拒答、上游没有处理全部输入），或本轮没有可执行的工具调用时：决定停机还是开始新的一轮。
 *
 * 返回 `stop` 时 `run.stopReason`（及 `stopDetail`）已经设置。
 */
export async function* concludeWithoutTools(
  run: RunState,
  turn: TurnState,
): AsyncGenerator<AgentEvent, 'stop' | 'continue', unknown> {
  const { input, ctx } = run

  if (turn.unusableNote) {
    run.stopReason = 'provider_error'
    yield {
      type: 'run.error',
      runId: input.runId,
      code: 'provider_unavailable',
      message: turn.unusableNote,
    }
    return 'stop'
  }

  // `pause_turn` 不表示回答完毕，而表示服务端中断了本轮，需要原样重发以继续。
  // 视为结束时，回答不完整而 run 显示成功完成，
  // 既不报错也不续写。本轮 assistant 输出已在收尾时写入 transcript，
  // 直接进入下一轮即满足官方要求的原样重发。执行循环没有总轮数上限，
  // 因此反复返回同一段暂停内容必须经由现有的无进展判据停止，不能依赖固定步数。
  if (turn.providerStop === 'pause_turn') {
    run.progress.push({
      cycle: cycleFingerprint(
        'provider_pause_turn',
        {},
        {
          status: 'paused',
          data: { text: turn.assistantText, reasoning: turn.thinkingText },
        },
      ),
      noProgress: true,
    })
    if (run.stalled()) {
      run.stopReason = 'no_progress'
      run.stopDetail = '模型服务连续三次在同一段内容处暂停'
      return 'stop'
    }
    return 'continue'
  }

  /*
   * provider 声明要调用工具，但未解析出任何调用：这是故障，不是完成。
   *
   * 两种情况外观相同但性质相反：`end_turn` 表示模型回答完毕，
   * `tool_use` 表示模型要调用工具而调用在解析过程中丢失（流中缺少名称分片、
   * 第三方接口将非流式响应强制转为 SSE）。记为 `completed` 会给出错误的确定结论：
   * 界面显示已完成、零步骤，账本中无法查明原因，这是「声称已执行却未执行」
   * 中最难排查的情形。
   *
   * 判据使用 provider 的归一化终止原因，不使用原文：各厂商原文用词不同，
   * 按原文判断会使每增加一个端点就增加一条分支。
   */
  if (turn.providerStop === 'tool_use') {
    run.stopReason = 'provider_error'
    yield {
      type: 'run.error',
      runId: input.runId,
      code: 'provider_unavailable',
      message: '模型声明要调用工具，但返回中没有可解析的调用',
    }
    return 'stop'
  }

  /*
   * `max_tokens` 表示本次响应达到单次输出上限，不表示任务结束，因此续写，且优先于待办判据。
   * 截断的正文与签名思考已在收尾时写入 transcript，下一次请求原样带上，模型从中断处继续。
   * 连续三次截断由无进展判据停止。指纹不要包含响应内容：每次截断的内容都不同，包含后无法判定重复。
   */
  if (turn.providerStop === 'max_tokens') {
    run.progress.push({
      cycle: cycleFingerprint('output_truncated', {}, { status: 'truncated' }),
      noProgress: true,
    })
    if (run.stalled()) {
      run.stopReason = 'output_truncated'
      run.stopDetail = '输出连续三次达到单次上限'
      return 'stop'
    }
    run.notify(TRUNCATED_NOTICE)
    return 'continue'
  }

  // 末段正文输出期间收到的用户指令仍属于本轮，由下一次请求前的统一注入步骤取出。
  if (input.hasUserSteer?.()) return 'continue'

  // 按本轮接续关系读清单：用户新指令需重新提交，父任务回执沿用已有清单。
  const todos = ctx.port(TodoPort)?.read(input.runId) ?? []
  // 已派发的子 agent 仍在运行时，清单未完成是因为它们在执行：本轮结束是正确的，
  // 回执到达后会开始新的一轮。强制模型继续只会得到一段无实际内容的回答。
  const delegated = (ctx.port(DelegatePort)?.inflight().length ?? 0) > 0
  if (delegated) {
    run.stopReason = 'completed'
    return 'stop'
  }

  /*
   * 还有 pending 或 in_progress 时继续执行，不停止。不要把「没有 in_progress」当作受阻：
   * 模型标记完成后未认领下一条时清单同样没有 in_progress，按受阻停止会使任务在中途结束，
   * 且停止没有经过 `write_todos` 对受阻类别的校验。
   */
  const open = todos.filter((todo) => todo.status === 'pending' || todo.status === 'in_progress')
  if (open.length) {
    const snapshot = todos
      .filter((todo) => todo.status !== 'completed')
      .map((todo) => [todo.id, todo.content, todo.status])
    run.progress.push({
      cycle: cycleFingerprint('assistant_end_turn', {}, { status: 'unfinished', data: snapshot }),
      noProgress: true,
    })
    if (run.stalled()) {
      run.stopReason = 'no_progress'
      run.stopDetail = '待办未完成时连续三次仅回复而未执行操作'
      return 'stop'
    }
    run.notify(continueNotice(open.map((todo) => todo.content)))
    return 'continue'
  }

  /*
   * 其余每一项都已完成、受阻或失败。有受阻项时停止并等待用户；只有失败项时本轮已执行完毕，
   * 记为 completed，失败不等待任何一方。停止依据逐项列出受阻条件与失败原因。
   */
  const reasons = [
    ...todos.filter((todo) => todo.status === 'blocked'),
    ...todos.filter((todo) => todo.status === 'failed'),
  ].flatMap((todo) => todoReason(todo) ?? [])
  if (reasons.length) run.stopDetail = reasons.join('；')
  run.stopReason = todos.some((todo) => todo.status === 'blocked') ? 'awaiting_user' : 'completed'
  return 'stop'
}
