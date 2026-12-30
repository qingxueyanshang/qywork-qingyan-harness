/**
 * Gemini 原生协议适配器（`{base}/models/{model}:streamGenerateContent?alt=sse`）。
 *
 * 与兼容协议在形状上的差别：
 *
 * 1. 型号在路径中，请求体没有 `model`；鉴权使用 `x-goog-api-key` 请求头。
 * 2. 历史是 `contents`，角色只有 `user` 与 `model`。工具调用是 model 轮的 `functionCall` 片段，
 *    工具结果是其后 user 轮的 `functionResponse` 片段，两者都带调用 id；接口有 id 时按 id 对应，
 *    没有时按名称与顺序对应。同一批调用的全部结果必须放在同一个 user 轮中、与调用顺序一致，
 *    与调用交错排列时返回 400。
 * 3. 每个 SSE 帧是一份完整的 `GenerateContentResponse`：工具调用以完整的 `functionCall` 片段到达，
 *    不分片；用量在每帧中给出累计值。
 *
 * 思考签名（`thoughtSignature`）属于返回它的片段，回传时必须放回同一位置：当前轮任一步缺少
 * 第一个 `functionCall` 的签名即返回 400。签名记为 `google_chat_signature` 条目，与兼容协议的
 * 条目格式相同，两种协议之间切换后，历史中的签名仍按原位置回传。
 */

import { randomUUID } from 'node:crypto'
import { type ChannelVendor, channelVendorOf } from '@qywork/core'
import { effortIsTransmittable, type ModelSpec } from '../catalog.ts'
import {
  bodyMessage,
  classifyProviderError,
  classifyStreamError,
  ProviderError,
  streamErrorOf,
} from '../errors.ts'
import { estimateRequestForSpec } from '../policy.ts'
import { readSse, SSE_DONE, sseJson } from '../sse.ts'
import { newTrace, readTransport, traceFetch } from '../transport.ts'
import type {
  ChatRequest,
  ContentBlock,
  LlmAdapter,
  ProviderEvent,
  ProviderProfile,
  ProviderStopReason,
  ProviderUsage,
  ToolSchema,
  WireMessage,
} from '../types.ts'
import { imageData, outputCap, PROVIDER_HEADERS, PROVIDER_HTTP, settleUsage } from '../types.ts'
import { mergeContextIntoUsers } from './context.ts'
import { TOOL_MEDIA_NOTE } from './openai-compat.ts'
import { asError } from './openai-responses.ts'
import { fingerprintWireBody } from './prefix-fingerprint.ts'
import { collectToolCalls, type ToolCallSlot } from './tool-calls.ts'

const KIND = 'gemini_generate_content' as const

/** 官方地址；Base URL 留空时由工厂按目录取得同一值。 */
const OFFICIAL_BASE = 'https://generativelanguage.googleapis.com/v1beta'

/**
 * Gemini API 的版本根地址，`/models`、`/interactions` 等路径拼接在其后。对话与生成接口共用。
 *
 * 只填写主机名时补充 `/v1beta`：原生路径必须带版本段，缺少时第三方接口返回网页或 404。
 * 官方的兼容接口地址（`/v1beta/openai`）改为原生根地址，接口切换协议后无需改写 Base URL。
 */
export function geminiBaseUrl(raw: string | undefined): string {
  const url = new URL((raw?.trim() || OFFICIAL_BASE).replace(/\/+$/, ''))
  if (channelVendorOf(url.href) === 'google' && url.pathname === '/v1beta/openai') {
    url.pathname = '/v1beta'
  }
  if (url.pathname === '/') url.pathname = '/v1beta'
  return url.href.replace(/\/+$/, '')
}

type GeminiPart = Record<string, unknown>
interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export class GeminiAdapter implements LlmAdapter {
  readonly kind = KIND
  // 判据只有 `effortIsTransmittable` 一处，与 `buildThinking` 实际发送的字段同源。
  get transmits(): { effort: boolean } {
    return { effort: effortIsTransmittable(this.spec) }
  }
  readonly spec: ModelSpec
  private readonly base: string
  private readonly headers: Record<string, string>
  /** 接口地址所属的渠道商，错误码按该上游归类（`classifyProviderError`）。 */
  private readonly vendor: ChannelVendor | null

  constructor(profile: ProviderProfile, spec: ModelSpec) {
    this.spec = spec
    this.base = geminiBaseUrl(profile.baseUrl)
    this.vendor = channelVendorOf(this.base)
    this.headers = {
      ...PROVIDER_HEADERS,
      'content-type': 'application/json',
      ...(profile.apiKey ? { 'x-goog-api-key': profile.apiKey } : {}),
      ...(profile.headers ?? {}),
    }
  }

  async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const body = this.buildBody(req)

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
    // provider 返回的原值，只记入账本，不参与判断。
    let rawFinish = ''
    let settled = false
    let thought = false
    /** 按到达顺序编号的工具调用。每个 `functionCall` 片段是一次完整的调用。 */
    const partial = new Map<number, ToolCallSlot>()
    const callSignatures = new Map<string, string>()
    let messageSignature = ''

    // 连接超时只作用到响应头到达为止，理由与 `openai-responses.ts` 相同。
    const connect = new AbortController()
    const timer = setTimeout(() => connect.abort(), PROVIDER_HTTP.timeout)
    const signal = req.signal ? AbortSignal.any([req.signal, connect.signal]) : connect.signal

    const trace = newTrace()
    let res: Response
    try {
      res = await traceFetch(
        trace,
        fetch,
        req.cloudAttempt,
      )(`${this.base}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal,
        // 关闭运行时的 socket 空闲超时，理由见 PROVIDER_HTTP。
        ...PROVIDER_HTTP.fetchOptions,
      })
    } catch (err) {
      if (connect.signal.aborted) {
        throw classifyProviderError(
          KIND,
          new ProviderError({
            code: 'network_error',
            message: '连接超时',
            provider: KIND,
            timedOut: true,
          }),
          readTransport(trace),
        )
      }
      throw classifyProviderError(KIND, err, readTransport(trace), trace.errorBody, this.vendor)
    } finally {
      clearTimeout(timer)
    }

    const started: ProviderEvent = {
      type: 'response_started',
      headersAt: trace.headersAt!,
      ...(trace.cloudRequestId ? { cloudRequestId: trace.cloudRequestId } : {}),
    }
    if (!res.ok) {
      // 须先读取错误体：上下文超限与提示词拦截的判据都在响应正文中。
      const text = await res.text().catch(() => '')
      const blocked = res.status === 400 ? promptBlockedMessage(text) : null
      if (blocked === null) {
        throw classifyProviderError(
          KIND,
          asError(res.status, text, res.headers),
          readTransport(trace),
          null,
          this.vendor,
        )
      }
      yield started
      yield {
        type: 'done',
        stopReason: 'refusal',
        rawStopReason: 'prompt_blocked:HTTP_400',
        refusal: { category: null, explanation: blocked },
      }
      return
    }
    if (!res.body) {
      throw new ProviderError({
        code: 'provider_unavailable',
        message: '响应没有 body',
        provider: KIND,
        status: res.status,
      })
    }

    yield started

    try {
      for await (const frame of readSse(res.body)) {
        if (frame.data === SSE_DONE) continue
        const chunk = sseJson(frame.data)
        if (!chunk) continue
        // 流内错误。SSE 已返回 200，错误只能以 `{error: {...}}` 帧出现。
        const failure = streamErrorOf(KIND, frame.event, chunk)
        if (failure) throw classifyStreamError(KIND, failure, this.vendor)
        const at = Date.now()
        applyUsage(usage, chunk.usageMetadata)

        // 提示词被拦截时没有候选，原因只在 `promptFeedback` 中。
        const blocked = record(chunk.promptFeedback)?.blockReason
        if (typeof blocked === 'string' && blocked) {
          rawFinish = `prompt_blocked:${blocked}`
          stopReason = 'refusal'
          settled = true
        }

        const candidate = Array.isArray(chunk.candidates) ? record(chunk.candidates[0]) : undefined
        if (!candidate) continue
        const parts = record(candidate.content)?.parts
        for (const value of Array.isArray(parts) ? parts : []) {
          const part = record(value)
          if (!part) continue
          const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : ''
          const call = record(part.functionCall)
          if (call) {
            // 接口返回调用 id 时沿用，回传时与结果一并发送；未返回时在本地生成。
            const id = typeof call.id === 'string' && call.id ? call.id : `call_${randomUUID()}`
            partial.set(partial.size, {
              id,
              name: typeof call.name === 'string' ? call.name : '',
              json: call.args === undefined ? '' : JSON.stringify(call.args),
            })
            if (signature) callSignatures.set(id, signature)
            yield { type: 'tool_call_progress', at }
            continue
          }
          if (part.thought === true) {
            thought = true
            // 思考片段携带签名时保留为消息级签名，避免因提前继续而丢失；
            // 后续正文片段携带签名时，以后到的消息级签名为准。
            if (signature) messageSignature = signature
            if (typeof part.text === 'string' && part.text) {
              yield { type: 'thinking_delta', delta: part.text, at }
            }
            continue
          }
          // 签名可能位于空文本片段或非文本片段中，先记录签名再处理正文。
          if (signature) messageSignature = signature
          if (typeof part.text === 'string' && part.text) {
            yield { type: 'text_delta', delta: part.text, at }
          }
        }

        // 不在终态帧处停止读取：用量可能在其后的帧中到达，接口发送终态帧后即关闭连接。
        if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
          rawFinish = candidate.finishReason
          stopReason = normalizeFinish(candidate.finishReason)
          settled = true
        }
      }

      // 流已结束但未收到 `finishReason`，表示传输被截断，处理方式与其他适配器相同。
      if (!settled) {
        throw new ProviderError({
          code: 'network_error',
          message: '流在 finishReason 之前结束',
          provider: KIND,
          detail: { model: req.model },
          ...(usage.source === 'provider' ? { usage: settleUsage(usage) } : {}),
        })
      }
    } catch (err) {
      throw classifyProviderError(KIND, err, readTransport(trace), trace.errorBody, this.vendor)
    }

    const calls = collectToolCalls(partial, KIND, req.model)
    const items: Record<string, unknown>[] = calls.flatMap((call) => {
      const signature = callSignatures.get(call.id)
      return signature ? [{ type: 'google_chat_signature', callId: call.id, signature }] : []
    })
    if (messageSignature) items.push({ type: 'google_chat_signature', signature: messageSignature })
    if (items.length) {
      yield {
        type: 'response_reasoning',
        reasoning: { items, tokens: usage.reasoningTokens },
        at: Date.now(),
      }
    }
    if (calls.length) {
      // 截断优先，不要将 max_tokens 覆盖为 tool_use，理由与 openai-compat 相同。
      if (stopReason !== 'max_tokens') stopReason = 'tool_use'
      yield { type: 'tool_calls', calls, at: Date.now() }
    }

    yield { type: 'usage', usage: settleUsage(usage) }
    yield {
      type: 'done',
      stopReason,
      rawStopReason: rawFinish,
      ...(thought ? { thinkingObserved: true as const } : {}),
    }
  }

  private buildBody(req: ChatRequest): Record<string, unknown> {
    const system = req.system
      .map((b) => b.text)
      .filter(Boolean)
      .join('\n\n')
    const cap = outputCap(req.maxOutputTokens, this.spec.maxOutputTokens)
    const thinking = this.buildThinking(req)
    // 输出上限同时限制思考与正文；未收录的模型不申报，由接口使用自身的默认值。
    const generationConfig = {
      ...(cap === null ? {} : { maxOutputTokens: cap }),
      ...(thinking ? { thinkingConfig: thinking } : {}),
    }
    return {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: buildContents(req.messages),
      ...(req.tools.length
        ? { tools: [{ functionDeclarations: buildDeclarations(req.tools) }] }
        : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    }
  }

  /**
   * 思考配置。`includeThoughts` 使接口返回思考摘要（`thought: true` 的文本片段）。
   *
   * 不思考的模型（目录中 `thinking` 为 `none`，含未收录的模型）省略整个字段：
   * 向不支持思考的模型发送 `thinkingConfig` 返回 400。档位只按 `thinkingLevel` 发送，
   * 用户未选择时省略，使用模型的默认档位。
   */
  private buildThinking(req: ChatRequest): Record<string, unknown> | null {
    if (this.spec.thinking === 'none') return null
    const effort =
      req.effort && effortIsTransmittable(this.spec) && this.spec.effortLevels.includes(req.effort)
        ? req.effort
        : undefined
    return { includeThoughts: true, ...(effort ? { thinkingLevel: effort } : {}) }
  }
}

// ───────────────────────── 请求装配 ─────────────────────────

/**
 * 历史转换为 `contents`。
 *
 * 连续的 tool 消息合并为一个 user 轮，`functionResponse` 的 id 与名称取自对应的调用；工具结果中的图片
 * 放在同一轮的全部 `functionResponse` 之后，前加来源说明（`TOOL_MEDIA_NOTE`），模型据此区分
 * 工具输出与用户指令。无签名的空文本片段不发送：接口拒绝普通空的 `text`。
 */
export function buildContents(messages: readonly WireMessage[]): GeminiContent[] {
  const out: GeminiContent[] = []
  const names = new Map<string, string>()
  let results: GeminiPart[] = []
  let media: GeminiPart[] = []
  const flush = () => {
    if (!results.length) return
    out.push({
      role: 'user',
      parts: [...results, ...(media.length ? [{ text: TOOL_MEDIA_NOTE }, ...media] : [])],
    })
    results = []
    media = []
  }

  for (const m of mergeContextIntoUsers(messages)) {
    if (m.role === 'tool') {
      const split = splitToolMedia(results.length + 1, m.content)
      results.push({
        functionResponse: {
          id: m.toolCallId,
          name: names.get(m.toolCallId ?? '') ?? '',
          response: m.toolFailed ? { error: split.text } : { output: split.text },
        },
      })
      media.push(...split.media)
      continue
    }
    flush()
    if (m.role === 'assistant') {
      for (const call of m.toolCalls ?? []) names.set(call.id, call.name)
      const parts = modelParts(m)
      if (parts.length) out.push({ role: 'model', parts })
      continue
    }
    const parts = userParts(m.content)
    if (parts.length) out.push({ role: 'user', parts })
  }
  flush()
  return out
}

/** model 轮的片段。签名只回到原片段的位置，不为没有签名的并行调用复制或生成签名。 */
function modelParts(m: WireMessage): GeminiPart[] {
  const signature = (callId?: string) => {
    const item = m.responseReasoning?.items.find(
      (item) => item.type === 'google_chat_signature' && item.callId === callId,
    )
    return typeof item?.signature === 'string' ? { thoughtSignature: item.signature } : {}
  }
  const text =
    typeof m.content === 'string'
      ? m.content
      : m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  const messageSignature = signature()
  // 无非空正文但存在消息级签名时保留空文本片段承载签名，避免丢弃原签名。
  const parts: GeminiPart[] =
    text || messageSignature.thoughtSignature ? [{ text, ...messageSignature }] : []
  for (const call of m.toolCalls ?? []) {
    parts.push({
      functionCall: { id: call.id, name: call.name, args: call.arguments },
      ...signature(call.id),
    })
  }
  return parts
}

function userParts(content: WireMessage['content']): GeminiPart[] {
  if (typeof content === 'string') return content ? [{ text: content }] : []
  return content.flatMap((b) =>
    b.type === 'text' ? (b.text ? [{ text: b.text }] : []) : [inlinePart(b)],
  )
}

function inlinePart(block: Exclude<ContentBlock, { type: 'text' }>): GeminiPart {
  if (block.type === 'audio') throw new Error('Gemini 原生适配器不支持音频内容块')
  if (block.type === 'video') throw new Error('Gemini 原生适配器不支持视频内容块')
  return { inlineData: { mimeType: block.mimeType, data: imageData(block.source) } }
}

/**
 * 拆分出一条工具结果中的图片。`functionResponse` 的结果只接受文本，图片所在位置替换为标注
 * 「工具结果 N · 图像 k」，同一标注写在该轮末尾对应的图片之前。
 */
function splitToolMedia(
  ordinal: number,
  content: WireMessage['content'],
): { text: string; media: GeminiPart[] } {
  if (typeof content === 'string') return { text: content, media: [] }
  const text: string[] = []
  const media: GeminiPart[] = []
  let images = 0
  for (const block of content) {
    if (block.type === 'text') {
      text.push(block.text)
      continue
    }
    images++
    const label = `工具结果 ${ordinal} · 图像 ${images}`
    text.push(`[${label}：见本批工具结果之后的图像]`)
    media.push({ text: label }, inlinePart(block))
  }
  return { text: text.join('\n'), media }
}

/**
 * 工具定义按名称排序，参数放在 `parametersJsonSchema`：该字段接受完整的 JSON Schema。
 * 不要改用 `parameters`：它只接受 OpenAPI 子集，MCP 工具的 `additionalProperties`、`$ref` 等字段会被拒绝。
 */
function buildDeclarations(tools: ToolSchema[]): Record<string, unknown>[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters }))
}

// ───────────────────────── 响应解析 ─────────────────────────

/**
 * 用量取每帧的累计值，后到的帧覆盖先到的帧。
 *
 * `promptTokenCount` 含缓存命中，减去 `cachedContentTokenCount` 得到排他口径。
 * 输出量（含思考，思考按输出单价计费）取 `totalTokenCount` 减去输入部分：官方接口的
 * `candidatesTokenCount` 不含思考，部分第三方接口的含思考，两种口径下合计值都等于输入加全部输出。
 * 不要改为 `candidatesTokenCount + thoughtsTokenCount`：后一种接口上思考会被计入两次。
 * 没有合计值时按官方口径相加。
 */
export function applyUsage(acc: ProviderUsage, raw: unknown): void {
  const u = record(raw)
  if (!u) return
  const reported = [
    u.promptTokenCount,
    u.candidatesTokenCount,
    u.cachedContentTokenCount,
    u.thoughtsTokenCount,
  ].some((value) => typeof value === 'number')
  if (!reported) return
  const prompt = Number(u.promptTokenCount ?? 0)
  const cached = typeof u.cachedContentTokenCount === 'number' ? u.cachedContentTokenCount : null
  acc.cachedTokens = cached
  acc.inputTokens = Math.max(0, prompt - (cached ?? 0))
  acc.reasoningTokens = Number(u.thoughtsTokenCount ?? 0)
  acc.outputTokens =
    typeof u.totalTokenCount === 'number'
      ? Math.max(0, u.totalTokenCount - prompt - Number(u.toolUsePromptTokenCount ?? 0))
      : Number(u.candidatesTokenCount ?? 0) + acc.reasoningTokens
  acc.source = 'provider'
}

/** 内容被安全策略拦截的终止原因。`LANGUAGE`（不支持的语言）与 `OTHER` 不属于拒绝。 */
const REFUSALS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
])

function normalizeFinish(reason: string): ProviderStopReason {
  if (reason === 'MAX_TOKENS') return 'max_tokens'
  if (REFUSALS.has(reason)) return 'refusal'
  return 'end_turn'
}

const PROMPT_BLOCKED = /^(?:[^:]+:\s*)?The prompt could not be submitted\./

/**
 * 提示词被内容安全策略拦截、接口以 HTTP 400 报告时的说明；其余正文返回 null。
 *
 * 说明以「The prompt could not be submitted.」开头，前面可带一段以冒号结尾的标签（如「Input blocked:」）。
 * 拦截按拒绝结束，与 `promptFeedback.blockReason` 相同。不要交给 `classifyProviderError`：归为 `invalid_request` 后，
 * 带图片或视频的请求被按「接口拒绝该媒体」原样重发并移除媒体，同一内容再次触发拦截。只匹配这一句，其余 400 照常归类。
 */
function promptBlockedMessage(body: string): string | null {
  const message = bodyMessage(body)
  return message !== null && PROMPT_BLOCKED.test(message) ? message : null
}
