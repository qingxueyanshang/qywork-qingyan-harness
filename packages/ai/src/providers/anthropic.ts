/**
 * Anthropic 原生适配器。
 *
 * 使用官方 SDK（@anthropic-ai/sdk）构造请求：鉴权头、beta 头与地址归一由 SDK 负责，
 * 自行实现会重复 SDK 的工作，且须随协议演进持续维护。超时与重试由本适配器指定
 * （`PROVIDER_HTTP`），不使用 SDK 的默认值。响应体由本地读取器解析（`../sse.ts`）：
 * 协议终态到达即交付并取消 body，不等待 HTTP EOF。
 *
 * 本层负责将 ChatRequest 的通用形状转换为 provider 原生形状，并在装配期排除
 * 会返回 400 的参数组合，而不是发送后收到错误再做回退处理：
 *
 * 1. 采样参数（temperature/top_p/top_k）在 Claude 5 系一律返回 400 → 不提供入口。
 * 2. `budget_tokens` 在 Opus 5 / Sonnet 5 / Fable 5 系 / Opus 4.7+ 一律返回 400 → 按 spec.thinking 分派。
 * 3. Opus 5.5 / Fable 5 系接受 adaptive；须显式请求 summarized，否则思考块正文默认省略。
 * 4. Opus 5 关闭思考时 effort 最高只允许 high，搭配 xhigh/max 会返回 400 → 只发送目录声明的档位
 *    （`resolveEffort`），越界时省略字段。
 * 5. Opus 5 / Sonnet 5 省略 thinking 时仍会思考，而 max_tokens 同时限制思考与正文
 *    → 按 thinksByDefault 提高输出预算下限，否则回答会在中途被截断。
 */

import Anthropic from '@anthropic-ai/sdk'
import { type ChannelVendor, channelVendorOf, type EffortLevel } from '@qywork/core'
import {
  effortIsTransmittable,
  type ModelSpec,
  type ReasoningReplay,
  reasoningReplay,
} from '../catalog.ts'
import {
  classifyProviderError,
  classifyStreamError,
  ProviderError,
  streamErrorOf,
} from '../errors.ts'
import { estimateRequestForSpec, estimateSchemasForSpec } from '../policy.ts'
import { readSse, sseJson } from '../sse.ts'
import { estimateMessage, estimateText, type TokenDensity } from '../tokens.ts'
import { newTrace, readTransport, traceFetch } from '../transport.ts'
import type {
  ChatRequest,
  LlmAdapter,
  ProviderEvent,
  ProviderProfile,
  ProviderStopReason,
  ProviderUsage,
  ToolSchema,
  WireMessage,
} from '../types.ts'
import { imageData, outputCap, PROVIDER_HEADERS, PROVIDER_HTTP, settleUsage } from '../types.ts'
import { anthropicProgress, thinkingSource } from './anthropic-progress.ts'
import { mergeContextIntoUsers } from './context.ts'
import { fingerprintWireBody } from './prefix-fingerprint.ts'
import { collectToolCalls } from './tool-calls.ts'

/**
 * 思考开启时为输出预留的最小预算。低于该值时，思考稍长即会耗尽正文的预算，
 * 回答在中途截断且没有明确的错误。
 */
const MIN_TOKENS_WHEN_THINKING = 16_000

/**
 * 各方均未申报上限时，本协议自行填入的默认值。
 *
 * 本协议的 `max_tokens` 为必填字段，无法像另两条协议那样省略该字段。
 * 取 64K 是 Anthropic 系当前的普遍上限；端点实际上限更低时，返回的是带原文的 400，而不是静默截断。
 *
 * 仅用于未收录模型。已知确切上限时，在模型库的对应字段填写 `maxOutputTokens`。
 */
const UNDECLARED_MAX_TOKENS = 64_000

/** Anthropic Messages 协议单次请求允许的 `cache_control` 断点总数上限（tools + system + messages）。 */
export const MAX_CACHE_BREAKPOINTS = 4

export class AnthropicAdapter implements LlmAdapter {
  readonly kind = 'anthropic_messages' as const
  get transmits(): { effort: boolean } {
    return { effort: effortIsTransmittable(this.spec) }
  }
  readonly supportsDeferredTools: boolean
  readonly spec: ModelSpec
  private readonly client: Anthropic
  /** 接口地址所属的渠道商，错误码按该上游归类（`classifyProviderError`）。 */
  private readonly vendor: ChannelVendor | null
  /** 模型与当前接口同时声明支持原生延迟工具加载时开启。 */
  private readonly nativeDeferral: boolean

  constructor(profile: ProviderProfile, spec: ModelSpec) {
    this.spec = spec
    this.nativeDeferral = spec.nativeToolDeferral === true && profile.nativeToolDeferral === true
    this.supportsDeferredTools = this.nativeDeferral
    this.vendor = channelVendorOf(profile.baseUrl)
    this.client = new Anthropic({
      // 允许以空 key 构造：BYOK 模式下用户可能尚未配置 key，此时界面仍须能够启动。
      // 缺少 key 的错误在首次发送请求时抛出，由 classifyProviderError 归类为
      // no_api_key，前端据此引导用户前往设置页。
      apiKey: profile.apiKey || 'unset',
      // 必须显式为 null：缺省时 SDK 读取环境变量 ANTHROPIC_AUTH_TOKEN，在 x-api-key 之外另发 `Authorization: Bearer`，
      // 以 Bearer 优先鉴权的接口（云端网关）会以该变量的值鉴权并拒绝请求。
      authToken: null,
      ...PROVIDER_HTTP,
      ...(profile.baseUrl ? { baseURL: profile.baseUrl } : {}),
      defaultHeaders: { ...PROVIDER_HEADERS, ...profile.headers },
    })
  }

  async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const body = this.buildBody(req)

    // 此数值是字符估算，不是实测：Anthropic 提供 count_tokens，但热路径不调用它，
    // 因为每轮会多一次往返，而上下文读数在首次回报之后即以 provider 的真实值为准。
    yield {
      type: 'request_prepared',
      measuredInputTokens: estimateRequestForSpec(req, this.spec),
      wirePrefix: fingerprintWireBody(this.kind, body),
    }

    const usage: ProviderUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: 0,
      source: 'estimated',
    }
    let stopReason: ProviderStopReason = 'end_turn'
    // provider 返回的原值，只记入账本，不参与判断。空串表示流在终态之前中断。
    let rawStop = ''
    let thinkingObserved = false
    let refusal: { category: string | null; explanation?: string } | undefined

    // 累积工具调用：参数按 input_json_delta 分片到达，须自行拼接为 JSON。
    const partial = new Map<number, { id: string; name: string; json: string }>()
    // 原生思考块（含签名）与全部块的先后顺序：回放要求原样、原位。
    const thinking = new Map<number, AnthropicBlock>()
    const order: { index: number; type: string; id?: string }[] = []
    /** 是否已收到 `message_stop`。未收到表示传输被截断，而非模型输出完毕。 */
    let settled = false

    const trace = newTrace()

    try {
      /*
       * 使用 SDK 构造请求、鉴权与 beta 头，响应体由本地读取。
       *
       * `asResponse()` 返回原始 `Response`，SSE 由共用读取器解析。不要改为
       * `messages.stream()` + `finalMessage()`：该方式须读取到 HTTP EOF 才 resolve，
       * 对端发送 `message_stop` 后不关闭连接时，工具调用与用量将无法交付。
       */
      // 云端网关按会话编号把同一会话固定到同一上游账号；直连第三方时不发送。
      const requestOptions = {
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.cloudAttempt && req.cacheKey
          ? { headers: { 'x-qywork-session-id': req.cacheKey } }
          : {}),
      }
      const res = await this.client
        .withOptions({ fetch: traceFetch(trace, fetch, req.cloudAttempt) })
        .messages.create({ ...body, stream: true } as never, requestOptions)
        .asResponse()

      if (!res.body) {
        throw new ProviderError({
          code: 'provider_unavailable',
          message: '响应没有 body',
          provider: 'anthropic_messages',
          status: res.status,
        })
      }

      // `asResponse()` 返回时响应头已到达，早于 `message_start`。
      yield {
        type: 'response_started',
        headersAt: trace.headersAt!,
        ...(trace.cloudRequestId ? { cloudRequestId: trace.cloudRequestId } : {}),
      }

      for await (const frame of readSse(res.body)) {
        const parsed = sseJson(frame.data)
        if (!parsed) continue
        // 本帧解析完成的时刻。带内容的事件统一使用该时刻，不由下游各自读取当前时刻。
        const at = Date.now()
        const failure = streamErrorOf('anthropic_messages', frame.event, parsed)
        if (failure) throw classifyStreamError('anthropic_messages', failure, this.vendor)
        // 事件名在 `event:` 行与 JSON 体的 `type` 中重复出现，第三方接口不一定两者都发送。
        const ev = parsed as unknown as AnthropicStreamEvent
        const type = typeof ev.type === 'string' && ev.type ? ev.type : (frame.event ?? '')
        switch (type) {
          case 'message_start': {
            const u = ev.message?.usage
            if (u) applyUsage(usage, u)
            break
          }
          case 'content_block_start': {
            const block = ev.content_block
            order.push({
              index: ev.index,
              type: block?.type ?? '',
              ...(block?.id ? { id: block.id } : {}),
            })
            if (block?.type === 'thinking') {
              thinkingObserved = true
              thinking.set(ev.index, {
                type: 'thinking',
                thinking: block.thinking ?? '',
                signature: block.signature ?? '',
              })
            } else if (block?.type === 'redacted_thinking') {
              thinkingObserved = true
              thinking.set(ev.index, { type: 'redacted_thinking', data: block.data ?? '' })
            }
            if (block?.type === 'tool_use') {
              // 缺失时按空串处理：名字为空由 `collectToolCalls` 的 `!slot.name` 分支统一报错，
              // 该分支是「工具调用没有名字」的唯一判定点，此处不再重复判定。
              partial.set(ev.index, { id: block.id ?? '', name: block.name ?? '', json: '' })
              // 相邻思考的签名在工具块开始前已到达。只交付展示区间，不提前解析参数或执行工具。
              if (
                block.id &&
                block.name &&
                order.at(-2)?.type === 'thinking' &&
                order.at(-3)?.type === 'thinking'
              ) {
                const items = nativeThinking(order, thinking)
                const ranges =
                  items.length === thinking.size ? anthropicProgress(this.kind, items) : []
                if (ranges.length) {
                  yield { type: 'thinking_progress', text: thinkingSource(items), ranges }
                }
              }
            }
            break
          }
          case 'content_block_delta': {
            const d = ev.delta
            if (d?.type === 'text_delta') {
              // 与 `input_json_delta` 相同：缺失时按空串处理，直接透传 undefined 会使
              // 字符串 `undefined` 进入正文。
              yield { type: 'text_delta', delta: d.text ?? '', at }
            } else if (d?.type === 'thinking_delta') {
              // display:'omitted'（默认）时此处为空串：思考仍会发生并计费，
              // 只是不回传内容。不要据此判定「模型未思考」。
              const block = thinking.get(ev.index)
              if (block && d.thinking) block.thinking = `${block.thinking ?? ''}${d.thinking}`
              if (d.thinking) yield { type: 'thinking_delta', delta: d.thinking, at }
            } else if (d?.type === 'signature_delta') {
              const block = thinking.get(ev.index)
              if (block && d.signature) block.signature = `${block.signature ?? ''}${d.signature}`
            } else if (d?.type === 'input_json_delta') {
              const slot = partial.get(ev.index)
              // 必须处理字段缺失：直接拼接会将字符串 `undefined` 写入 JSON，
              // 随后 `JSON.parse` 抛错，整次工具调用的参数将丢失。
              if (slot && d.partial_json) {
                slot.json += d.partial_json
                yield { type: 'tool_call_progress', at }
              }
            }
            break
          }
          case 'message_delta': {
            if (ev.usage) applyUsage(usage, ev.usage)
            const raw = ev.delta?.stop_reason
            if (raw) {
              rawStop = String(raw)
              stopReason = normalizeStopReason(raw)
            }
            // stop_details 仅在 refusal 时非空，其余 stop_reason 下恒为 null；
            // 必须先检查 stop_reason 再读取 stop_details，顺序颠倒会漏判。
            if (raw === 'refusal' && ev.delta?.stop_details) {
              // 在 `exactOptionalPropertyTypes` 下，键不存在与键值为 undefined 含义不同，
              // 因此按值是否存在决定是否添加该键（与 `store` 的 `rowToWorkspace` 相同）。
              refusal = {
                category: ev.delta.stop_details.category ?? null,
                ...(ev.delta.stop_details.explanation === undefined
                  ? {}
                  : { explanation: ev.delta.stop_details.explanation }),
              }
            }
            break
          }
          case 'message_stop':
            // 收到终态即结束读取：读取器随即取消 body，不等待对端 FIN。
            settled = true
            break
          default:
            break
        }
        if (settled) break
      }

      /*
       * 流已结束但未收到 `message_stop`，表示传输被截断，而非模型输出完毕。
       *
       * 默认值 `end_turn` 会将连接中断记为正常完成，使输出中断的一轮被记为成功，
       * 该轮读数无法对账。此处记为传输失败而非 provider 拒绝：没有 HTTP 状态码，
       * 无法判断是否计费，账本行因此记为 `uncertain`。
       */
      if (!settled) {
        throw new ProviderError({
          code: 'network_error',
          message: '流在 message_stop 之前结束',
          provider: 'anthropic_messages',
          detail: { model: req.model },
          // `message_start` 已回报输入用量时附带真实值。`source` 仍为 `estimated`
          // 表示 provider 未回报任何用量，此时不附带，否则会将零作为真实值记入账本。
          ...(usage.source === 'provider' ? { usage: settleUsage(usage) } : {}),
        })
      }

      const calls = collectToolCalls(partial, 'anthropic_messages', req.model)
      const items = nativeThinking(order, thinking)
      if (items.length) {
        // 用终态和完整调用复核展示区间，截断或工具编号重复时撤销预览。
        const progress =
          rawStop === 'tool_use' &&
          items.length === thinking.size &&
          new Set(calls.map((c) => c.id)).size === calls.length
            ? anthropicProgress(this.kind, items)
            : []
        yield {
          type: 'response_reasoning',
          ...(progress.length ? { progress } : {}),
          reasoning: {
            items,
            // 未回报时按思考正文估算；签名中还包含加密的完整推理，因此该估算值只会偏低。
            tokens:
              usage.source === 'provider' && usage.reasoningTokens > 0
                ? usage.reasoningTokens
                : items.reduce(
                    (n, b) => n + estimateText(String(b.thinking ?? ''), this.spec.density),
                    0,
                  ),
          },
          at: Date.now(),
        }
      }
      if (calls.length) yield { type: 'tool_calls', calls, at: Date.now() }
    } catch (err) {
      throw classifyProviderError(
        'anthropic_messages',
        err,
        readTransport(trace),
        trace.errorBody,
        this.vendor,
      )
    }

    yield { type: 'usage', usage: settleUsage(usage) }
    yield {
      type: 'done',
      stopReason,
      rawStopReason: rawStop,
      ...(refusal ? { refusal } : {}),
      ...(thinkingObserved ? { thinkingObserved: true } : {}),
    }
  }

  // ───────────────────────── 装配 ─────────────────────────

  private buildBody(req: ChatRequest) {
    const thinking = this.resolveThinking()
    const effort = this.resolveEffort(req)
    const density = this.spec.density
    const minPrefix = this.spec.minCacheablePrefix
    const toolsTokens = estimateSchemasForSpec(req.tools, this.spec)
    const system = buildSystem(req, toolsTokens, density, minPrefix, MAX_CACHE_BREAKPOINTS)
    const markTools = system.breakpoints === 0 && req.tools.length > 0 && toolsTokens >= minPrefix
    const prefixBreakpoints = system.breakpoints + (markTools ? 1 : 0)

    return {
      model: req.model,
      max_tokens: this.resolveMaxTokens(req, thinking),
      system: system.blocks,
      // 断点的前缀长度从工具 schema 与系统提示词算起，二者排在消息之前。
      messages: buildMessages(
        req.messages,
        density,
        minPrefix,
        toolsTokens + system.tokens,
        reasoningReplay(this.spec),
        Math.max(0, MAX_CACHE_BREAKPOINTS - prefixBreakpoints),
      ),
      tools: buildTools(req.tools, markTools),
      ...(thinking ? { thinking } : {}),
      ...(effort ? { output_config: { effort } } : {}),
      // 此处不发送 temperature / top_p / top_k：Claude 5 系收到即返回 400，
      // 风格引导应写入 system prompt。
    }
  }

  /**
   * 按模型库声明发送自适应思考与可见摘要；其余形态省略 thinking 字段。
   * 强度由 output_config.effort 独立控制，不向现代 Claude 发送 budget_tokens。
   */
  private resolveThinking() {
    if (this.spec.thinking !== 'adaptive_only') return undefined
    return { type: 'adaptive' as const, display: 'summarized' as const }
  }

  /**
   * effort 档位只接受该模型明确支持的值。越界时省略字段，由模型使用默认值，
   * 不得为使请求通过而静默替用户换为另一档。
   */
  private resolveEffort(req: ChatRequest): EffortLevel | undefined {
    if (!this.spec.effortLevels.length) return undefined
    const effort = req.effort
    if (!effort) return undefined
    if (this.spec.effortLevels.includes(effort)) return effort
    return undefined
  }

  /**
   * 输出预算。
   *
   * max_tokens 是思考与正文的合计上限，不只是正文的上限。Opus 5 / Sonnet 5 省略
   * thinking 时仍会思考，按「不思考」口径调小的 max_tokens 会使回答在中途截断，
   * 且不报错，只返回 stop_reason='max_tokens'。此处按 thinksByDefault 提高下限，
   * 避免此类静默截断。
   */
  private resolveMaxTokens(req: ChatRequest, thinking: { type: string } | undefined): number {
    const ceiling = this.spec.maxOutputTokens ?? UNDECLARED_MAX_TOKENS
    let want = outputCap(req.maxOutputTokens, this.spec.maxOutputTokens) ?? ceiling
    const willThink = thinking !== undefined || this.spec.thinksByDefault
    if (willThink) {
      want = Math.max(want, Math.min(MIN_TOKENS_WHEN_THINKING, ceiling))
    }
    return want
  }
}

// ───────────────────────── 形状转换 ─────────────────────────

interface AnthropicSystemBlock {
  type: 'text'
  text: string
  cache_control?: { type: 'ephemeral' }
}

interface AnthropicToolParam {
  name: string
  description: string
  input_schema: Anthropic.Tool.InputSchema
  /** 延迟工具不进入初始上下文，不能携带 cache_control。 */
  defer_loading?: true
  cache_control?: { type: 'ephemeral' }
}

/**
 * 将升序去重后的候选断点下标压缩至协议剩余预算内。
 *
 * 超出预算时优先保留首条（历史锚点，用于跨轮命中）与末尾若干条（当前轮的滚动断点），
 * 保持升序且数量不超过 `budget`。
 */
function selectBreakpoints(indices: readonly number[], budget: number): number[] {
  if (budget <= 0 || indices.length === 0) return []
  if (indices.length <= budget) return [...indices]
  if (budget === 1) return [indices[indices.length - 1]!]
  return [indices[0]!, ...indices.slice(-(budget - 1))]
}

function buildSystem(
  req: ChatRequest,
  toolsTokens: number,
  density: TokenDensity,
  minPrefix: number,
  budget: number,
): { blocks: AnthropicSystemBlock[]; tokens: number; breakpoints: number } {
  let systemTokens = 0
  const eligible: number[] = []
  const blocks: AnthropicSystemBlock[] = []
  for (const b of req.system) {
    if (!b.text.trim()) continue
    systemTokens += estimateText(b.text, density)
    const index = blocks.length
    blocks.push({ type: 'text', text: b.text })
    // Anthropic 按 tools → system → messages 顺序建立缓存前缀，断点阈值须同时计入工具定义与累计系统提示词。
    if (b.cacheBreakpoint && toolsTokens + systemTokens >= minPrefix) {
      eligible.push(index)
    }
  }
  const selected = selectBreakpoints(eligible, budget)
  for (const index of selected) {
    blocks[index]!.cache_control = { type: 'ephemeral' }
  }
  return { blocks, tokens: systemTokens, breakpoints: selected.length }
}

/**
 * 工具 schema 序列化。
 *
 * 按名称排序：渲染顺序是 tools → system → messages，工具排在最前，
 * 工具数组的任何顺序变化都会使整个前缀缓存失效。在 Set 或对象迭代顺序不稳定的
 * 语言中，这是常见的静默失效原因。
 *
 * 不要在此处发送 `strict`。本协议的 strict 不要求全部属性列入 `required`，
 * 本仓库的 schema 已经符合要求，因此同时开启看似没有成本。实测（2026-08-20，
 * 经第三方接口调用 claude-opus-5）没有收益：发送与不发送各采样五次，参数均正确；
 * 但有代价：同一路径上一次返回了 schema 中不存在的键，另一次对不合格的
 * strict schema 返回 HTTP 500 而非 400。OpenAI 的两条协议发送该字段，因为在那里
 * 实测有收益（见 `openai-compat.ts` 的 `strictify`）。
 */
function buildTools(tools: ToolSchema[], cacheLast = false): AnthropicToolParam[] {
  const out: AnthropicToolParam[] = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Tool.InputSchema,
      ...(t.deferLoading ? { defer_loading: true as const } : {}),
    }))
  // 当 system 未产生断点且工具定义本身达到最短可缓存前缀时，回退至最后一个非延迟工具设置断点。
  // 延迟工具不接受 cache_control，设置在它上面会返回 400。
  if (cacheLast) {
    const last = out.findLastIndex((tool) => !tool.defer_loading)
    if (last >= 0) out[last]!.cache_control = { type: 'ephemeral' }
  }
  return out
}

/*
 * ───────────────────────── 本协议的 wire 形状 ─────────────────────────
 *
 * 只声明本文件实际读取或写入的字段。协议提供的字段远多于此，未列出的字段本文件不依赖；
 * 因此这些接口同时是「更换第三方接口时，对端至少须提供的字段」清单。
 *
 * 定义放在本文件中，而不是提取为跨协议的 wire 模块：协议维度已有归属
 * （`ProviderKind` 的三个取值、一个适配器对应一个协议、模型库每条 spec 都带协议），
 * 另建登记表会形成第二处声明协议维度的位置。各协议由各自的适配器描述。
 */

/** usage 的各项数值。每个都可能缺失，累加期间缺失与 0 含义不同（见 `applyUsage`）。 */
interface AnthropicUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  /** 缓存写入合计，含两档。 */
  cache_creation_input_tokens?: number
  /** 缓存写入按有效期分档。第三方接口可把请求中的有效期改写为 1 小时档，此处回报的是实际档位。 */
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
  /** 思考 token 是 `output_tokens` 的一部分，此处单独列出。 */
  output_tokens_details?: { thinking_tokens?: number }
}

/**
 * 流事件。定义为带可选字段的接口而不是判别联合：读取时先 `switch (ev.type)`，
 * 再逐个以 `?.` 取值，联合类型在此处只会使每个分支都多一次断言。
 *
 * `index` 定义为必填：只有 `content_block_*` 两个分支读取它，而这两种事件必定携带该字段。
 */
interface AnthropicStreamEvent {
  type: string
  index: number
  message?: { usage?: AnthropicUsage }
  content_block?: {
    type?: string
    id?: string
    name?: string
    thinking?: string
    signature?: string
    data?: string
  }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: string
    stop_details?: { category?: string | null; explanation?: string } | null
  }
  usage?: AnthropicUsage
}

/** 内容块。每个块只属于其中一种类型，因此字段均为可选。 */
export interface AnthropicBlock {
  type: string
  text?: string
  thinking?: string
  signature?: string
  /** `redacted_thinking` 的密文。 */
  data?: string
  /** `tool_reference` 的工具名。 */
  tool_name?: string
  /** 装配时可能缺失（`WireMessage.toolCallId` 可选），JSON 中的 undefined 等同于不带该键。 */
  tool_use_id?: string | undefined
  content?: string | AnthropicBlock[]
  id?: string
  name?: string
  input?: Record<string, unknown>
  source?: { type: string; media_type: string; data: string }
  title?: string
  cache_control?: { type: 'ephemeral' }
}

/**
 * 发送的一条消息。
 *
 * `_toolBatch` 不是协议字段，而是「同一轮的多个工具结果须合并为同一条 user 消息」时使用的
 * 内部标记，发送前必须删除；保留会使其进入请求体，破坏缓存前缀。
 *
 * `_media` 同为内部字段：该条消息中各工具结果的图片，发送前追加到全部 tool_result 之后。
 */
export interface AnthropicOutMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicBlock[]
  _toolBatch?: boolean
  _media?: AnthropicBlock[]
}

/**
 * 消息形状转换，同时设置缓存断点。
 *
 * `minPrefix` 是该模型可缓存的最短前缀（因模型而异：512 / 1024 / 2048 / 4096）。
 * 前缀短于该值时设置断点不会报错，但断点不生效，仍会记一次缓存写入，
 * 账面上多出一笔费用而没有节省。因此在此处过滤，不发送无效断点。
 *
 * `prefixTokens` 是消息之前部分（工具 schema 与系统提示词）的 token 量，
 * 断点的前缀长度从该值算起。
 *
 * 返回值在末尾整体断言为 SDK 类型：形状按 role 动态分支拼接（尤其是
 * tool_result 须跨消息合并），逐条满足 SDK 的判别联合会使代码难以阅读。
 * 断言只在这一个出口，形状正确性由下方的分支逻辑保证。
 */
function buildMessages(
  messages: WireMessage[],
  density: TokenDensity,
  minPrefix: number,
  prefixTokens: number,
  replay: ReasoningReplay,
  breakpointBudget: number,
): Anthropic.MessageParam[] {
  const out: AnthropicOutMessage[] = []
  // 设置断点的输出消息下标（升序去重）。工具结果会被合并为同一条 user 消息，
  // 输入下标与输出下标不是一一对应，因此只能在遍历时记录并去重。
  const marks: number[] = []
  const recordMark = (index: number) => {
    if (marks.at(-1) !== index) marks.push(index)
  }
  let running = prefixTokens
  for (const m of mergeContextIntoUsers(messages)) {
    running += estimateMessage(m, density)
    if (m.role === 'tool') {
      // Anthropic 的工具结果是 user 轮中的 tool_result block。
      // 同一轮的多个结果必须合并为一条 user 消息；拆成多条会使模型
      // 倾向于不再并行调用工具。
      // 图片不放入 tool_result：部分第三方接口在 tool_result 同时含文本与图片时丢弃文本，
      // 模型只收到图片。图片改为同一条 user 消息中排在全部 tool_result 之后的并列块，
      // 每组之前用一个文本块注明所属的调用。协议要求 tool_result 排在该消息的最前。
      const blocks = typeof m.content === 'string' ? [] : toBlocks(m.content)
      const images = blocks.filter((b) => b.type === 'image')
      const refs = m.toolReferences ?? []
      const block = refs.length
        ? {
            type: 'tool_result',
            tool_use_id: m.toolCallId,
            content: refs.map((name) => ({ type: 'tool_reference', tool_name: name })),
          }
        : {
            type: 'tool_result',
            tool_use_id: m.toolCallId,
            ...(m.toolFailed ? { is_error: true } : {}),
            content:
              typeof m.content === 'string' ? m.content : blocks.filter((b) => b.type !== 'image'),
          }
      // 同时包含文本与 tool_reference 的 tool_result 会被拒绝；说明文本放在同一 user 消息中后续的并列块。
      const afterRefs: AnthropicBlock[] = refs.length
        ? typeof m.content === 'string'
          ? m.content
            ? [{ type: 'text', text: m.content }]
            : []
          : blocks.filter((b) => b.type !== 'image')
        : []
      const media: AnthropicBlock[] = [
        ...afterRefs,
        ...(images.length
          ? [{ type: 'text', text: `工具调用 ${m.toolCallId} 返回的图片：` }, ...images]
          : []),
      ]
      const last = out[out.length - 1]
      if (last?.role === 'user' && Array.isArray(last.content) && last._toolBatch) {
        last.content.push(block)
        last._media = [...(last._media ?? []), ...media]
      } else {
        out.push({ role: 'user', content: [block], _toolBatch: true, _media: media })
      }
      if (m.cacheBreakpoint && running >= minPrefix) recordMark(out.length - 1)
      continue
    }

    if (m.role === 'assistant') {
      const content = assistantBlocks(m, replay)
      // 没有思考块也没有工具调用的纯文本轮保持字符串形态，已有会话的请求字节不变。
      const plain = content.every((b) => b.type === 'text') && !m.toolCalls?.length
      out.push({
        role: 'assistant',
        content: plain && typeof m.content === 'string' ? m.content : content,
      })
      if (m.cacheBreakpoint && running >= minPrefix) recordMark(out.length - 1)
      continue
    }

    out.push({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : toBlocks(m.content),
    })
    if (m.cacheBreakpoint && running >= minPrefix) recordMark(out.length - 1)
  }
  // 先追加图片再设置断点：断点须位于该消息的最后一个内容块上。
  for (const m of out) {
    if (m._media?.length && Array.isArray(m.content)) m.content.push(...m._media)
  }
  // 思考块不接受 `cache_control`，只将实际包含可标注块的消息纳入断点预算。
  const cacheableMarks = marks.filter((at) => {
    const entry = out[at]
    if (!entry) return false
    if (typeof entry.content === 'string') return true
    return entry.content.some((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
  })
  for (const at of selectBreakpoints(cacheableMarks, breakpointBudget)) {
    const entry = out[at]!
    // `cache_control` 只能设置在内容块上，字符串正文须先转换为块。
    if (typeof entry.content === 'string') {
      entry.content = [{ type: 'text', text: entry.content }]
    }
    // 思考块不接受 `cache_control`，断点设置在最后一个非思考块上。
    const last = entry.content.findLast(
      (b) => b.type !== 'thinking' && b.type !== 'redacted_thinking',
    )
    if (last) last.cache_control = { type: 'ephemeral' as const }
  }
  // 清除内部字段，避免其进入请求体并破坏缓存前缀。
  for (const m of out) {
    delete m._toolBatch
    delete m._media
  }
  return out as unknown as Anthropic.MessageParam[]
}

/**
 * assistant 消息的内容块。
 *
 * 有原生思考块时按采集时记录的位置重新插入：本仓库将正文合并为一段、排在全部工具调用之前，
 * 因此锚定正文的块排在正文前，锚定某个工具调用的块排在该 `tool_use` 前，
 * 原本位于末尾的块排在最后。签名对轮内位置敏感，不要改为统一排在最前。
 *
 * 锚定的工具调用已不在消息中（`max_tokens` 截断后整批丢弃）时，该块排在末尾照常回放，
 * 其后的思考块全部不回放：签名绑定块之前的内容，移除该调用只改变其后各块的前缀，
 * 从末尾移除的块不影响前面的块。不要改为将该块一并丢弃：续写时模型会失去截断前的全部思考。
 *
 * 边界：同一次响应中正文被思考块分隔为两段时，两段合并后无法恢复原顺序。
 */
function assistantBlocks(m: WireMessage, replay: ReasoningReplay): AnthropicBlock[] {
  const text: AnthropicBlock[] =
    typeof m.content === 'string'
      ? m.content
        ? [{ type: 'text', text: m.content }]
        : []
      : toBlocks(m.content)
  const calls: AnthropicBlock[] = (m.toolCalls ?? []).map((c) => ({
    type: 'tool_use',
    id: c.id,
    name: c.name,
    input: c.arguments,
  }))
  const native = replay.opaque ? (m.responseReasoning?.items ?? []) : []
  if (!native.length) {
    const thought: AnthropicBlock[] =
      replay.text !== 'none' && m.reasoningContent
        ? [{ type: 'thinking', thinking: m.reasoningContent }]
        : []
    return [...thought, ...text, ...calls]
  }
  const block = ({ beforeText: _t, beforeToolUse: _u, ...rest }: Record<string, unknown>) =>
    rest as unknown as AnthropicBlock
  const present = new Set((m.toolCalls ?? []).map((c) => c.id))
  const orphan = native.findIndex(
    (b) => typeof b.beforeToolUse === 'string' && !present.has(b.beforeToolUse),
  )
  const kept = orphan < 0 ? native : native.slice(0, orphan + 1)
  const out = kept.filter((b) => b.beforeText === true).map(block)
  out.push(...text)
  for (const call of calls) {
    out.push(...kept.filter((b) => b.beforeToolUse === call.id).map(block), call)
  }
  out.push(
    ...kept
      .filter(
        (b) =>
          b.beforeText !== true &&
          (b.beforeToolUse === undefined || !present.has(b.beforeToolUse as string)),
      )
      .map(block),
  )
  return out
}

/**
 * 一次响应中可回放的原生思考块，按出现顺序排列，各自以紧随其后的非思考块作为位置锚
 * （正文记为 `beforeText`，工具调用记为 `beforeToolUse`，位于末尾的块不记录）。
 * 签名不完整的思考块不收录：provider 不接受无签名的块。
 */
function nativeThinking(
  order: readonly { index: number; type: string; id?: string }[],
  blocks: ReadonlyMap<number, AnthropicBlock>,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  order.forEach((entry, i) => {
    const block = blocks.get(entry.index)
    if (!block || (block.type === 'thinking' && !block.signature)) return
    const next = order
      .slice(i + 1)
      .find((o) => o.type !== 'thinking' && o.type !== 'redacted_thinking')
    out.push({
      ...block,
      ...(next?.type === 'text' ? { beforeText: true } : {}),
      ...(next?.type === 'tool_use' && next.id ? { beforeToolUse: next.id } : {}),
    })
  })
  return out
}

function toBlocks(content: Exclude<WireMessage['content'], string>) {
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text }
    if (b.type === 'image') {
      return {
        type: 'image',
        source: { type: 'base64', media_type: b.mimeType, data: imageData(b.source) },
      }
    }
    if (b.type === 'audio') throw new Error('Anthropic 适配器不支持音频内容块')
    throw new Error('Anthropic 适配器不支持视频内容块')
  })
}

// ───────────────────────── 结果归一 ─────────────────────────

function normalizeStopReason(raw: string): ProviderStopReason {
  switch (raw) {
    case 'end_turn':
    case 'tool_use':
    case 'max_tokens':
    case 'stop_sequence':
    case 'pause_turn':
    case 'refusal':
      return raw
    default:
      return 'end_turn'
  }
}

/**
 * usage 累加。各字段出现即覆盖，缺失时保留此前的值：`message_start` 与 `message_delta` 各自只带一部分字段。
 *
 * 累加期间 `cachedTokens` 与 `cacheWriteTokens` 以 null 表示该字段尚未出现，下方的写入合计依据它判断；
 * 返回时由 `settleUsage` 记为 0。
 *
 * 缓存写入的合计以回报的合计为准，合计未回报而分档已回报时取两档之和；1 小时档大于合计时取合计。
 * 分档未回报时 `cacheWrite1hTokens` 不写入，计价按全部为 5 分钟档处理。
 *
 * 至少一个字段是数值时才记为 provider 回报：usage 为空对象时标记来源，账本会把全部为 0 的用量当作真实值。
 * 分档只接受数值：一档为字符串时两档相加得到字符串拼接结果。
 */
function applyUsage(acc: ProviderUsage, u: AnthropicUsage) {
  const numeric = (value: unknown) => (typeof value === 'number' ? value : undefined)
  const hour = numeric(u.cache_creation?.ephemeral_1h_input_tokens)
  const fiveMinutes = numeric(u.cache_creation?.ephemeral_5m_input_tokens)
  const thinking = u.output_tokens_details?.thinking_tokens
  const reported = [
    u.input_tokens,
    u.output_tokens,
    u.cache_read_input_tokens,
    u.cache_creation_input_tokens,
    hour,
    fiveMinutes,
    thinking,
  ].some((value) => typeof value === 'number')
  if (!reported) return
  if (typeof u.input_tokens === 'number') acc.inputTokens = u.input_tokens
  if (typeof u.output_tokens === 'number') acc.outputTokens = u.output_tokens
  if (typeof u.cache_read_input_tokens === 'number') {
    acc.cachedTokens = u.cache_read_input_tokens
  }
  if (typeof u.cache_creation_input_tokens === 'number') {
    acc.cacheWriteTokens = u.cache_creation_input_tokens
  } else if (
    acc.cacheWriteTokens === null &&
    (typeof hour === 'number' || typeof fiveMinutes === 'number')
  ) {
    acc.cacheWriteTokens = (hour ?? 0) + (fiveMinutes ?? 0)
  }
  if (typeof hour === 'number') acc.cacheWrite1hTokens = hour
  if (acc.cacheWrite1hTokens !== undefined && acc.cacheWriteTokens !== null) {
    acc.cacheWrite1hTokens = Math.min(acc.cacheWrite1hTokens, acc.cacheWriteTokens)
  }
  if (typeof thinking === 'number') acc.reasoningTokens = thinking
  acc.source = 'provider'
}
