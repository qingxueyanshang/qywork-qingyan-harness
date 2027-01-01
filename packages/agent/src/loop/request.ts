/**
 * 请求装配与工具结果形状的纯函数：占用阈值、输出申报、用量合并、请求指纹、分组明细、
 * 工具结果信封与媒体物化。
 */

import type {
  AudioMeta,
  AudioRule,
  ChatRequest,
  ContentBlock,
  EstimationSpec,
  ImageSource,
  LlmAdapter,
  MediaSource,
  ModelSpec,
  ReasoningReplay,
  TextFeatureCounts,
  TokenDensity,
  ToolSchema,
  VideoMeta,
  VideoRange,
  VideoRule,
  WireMessage,
} from '@qywork/ai'
import {
  audioOutOfRange,
  computeCost,
  developerInstructionHint,
  diagnosticEndpoint,
  estimateContent,
  estimateJson,
  estimateMessage,
  estimateRequestForSpec,
  estimateSchemas,
  estimateSchemasForSpec,
  estimateSystemTokens,
  imageSizeOfBase64,
  TEXT_FEATURES,
  THUMBNAIL_EDGE,
  utf8Length,
  videoOutOfRange,
  wyhash,
} from '@qywork/ai/text'
import type {
  ContextBreakdown,
  ProviderRequestConfiguration,
  ResponseReasoning,
  RunUsage,
  VideoReplay,
} from '@qywork/core'
import {
  COMPACT_TRIGGER_FLOOR,
  compactTierOf,
  emptyBreakdown,
  isStoredToolImage,
  mimeOf,
} from '@qywork/core'
import type { EnvelopeItem } from '@qywork/store'
import { media } from '#loop-host'
import { condenseMessage, IMAGES_OMITTED } from '../compaction.ts'
import { type MediaPathPort, mediaFileVersion } from '../ports/media-path.ts'
import {
  deferredDefinition,
  isNativeToolDeferred,
  type SinkPort,
  type ToolRegistry,
} from '../registry.ts'
import { projectDeferred } from './oversized.ts'
import { projectVisibleReads } from './visible-reads.ts'

/** 与装配的请求一同写入请求账；之后修改模型设置不会改写本次申报。 */
export function requestConfiguration(
  req: ChatRequest,
  adapter: LlmAdapter,
): ProviderRequestConfiguration {
  return {
    contextWindow: adapter.spec.contextWindow,
    endpoint: diagnosticEndpoint(adapter.endpoint),
    modelMaxOutputTokens: adapter.spec.maxOutputTokens,
    maxOutputTokens:
      req.maxOutputTokens === null
        ? null
        : Math.min(req.maxOutputTokens, adapter.spec.maxOutputTokens ?? req.maxOutputTokens),
    effort: req.effort ?? null,
    toolCount: req.tools.length,
    messageCount: req.messages.length,
  }
}

/**
 * `softLimit` 与 `tailRetain` 的参数。`compactPercent` 是窗口所在档已解析的设置值
 * （`core` 的 `compactPercentOf`），由调用方每轮解析一次，不在此处读取配置。
 */
export interface CompactThreshold {
  contextWindow: number
  compactPercent: number
}

/** 协议感知估算所需的模型规格子集：允许调用方覆写本轮动态密度（如禁用视频）。 */
export type RequestSchemaSpec = Omit<EstimationSpec, 'density'>

/** 按协议实际发送形态估算整份请求，复用动态密度。 */
export function measureRequest(
  req: ChatRequest,
  spec: RequestSchemaSpec,
  density: TokenDensity,
): number {
  return estimateRequestForSpec(req, { ...spec, density })
}

/**
 * 触发线乘以 100 的值，用整数运算避免浮点误差：窗口乘以比例，
 * 不低于最低触发线；最低触发线不超过窗口乘以所在档的缺省比例，窗口不足 18.75 万时触发线固定为窗口的 80%。
 */
export function thresholdBasis({ contextWindow, compactPercent }: CompactThreshold): number {
  const floor = Math.min(
    COMPACT_TRIGGER_FLOOR * 100,
    contextWindow * compactTierOf(contextWindow).default,
  )
  return Math.max(contextWindow * compactPercent, floor)
}

/**
 * 压缩的软阈值：占用超过该值时，在发出请求之前执行一次压缩。
 *
 * 阈值以上的部分留给本轮尚未发生的占用：模型本轮的输出、下一批工具结果、估算与真值之间的残差。
 * 不要再从中减去输出上限或投递预算：阈值会随模型的 `maxOutputTokens` 变化
 * （同为 1M 窗口的两个模型会得到 36.6% 与 62.2% 两个阈值），而请求合法性
 * 由申报钳位（`declaredMaxOutput`）保证，不由阈值保证。
 *
 * 具名导出供上下文面板绘制同一条阈值线：两处计算结果不同时，界面上的刻度
 * 与实际触发点不一致。
 */
export function softLimit(threshold: CompactThreshold): number {
  return Math.floor(thresholdBasis(threshold) / 100)
}

/**
 * 申报余量。必须在此单独预留：软阈值 `softLimit` 不参与下方的申报算式。
 *
 * 占用是估算值，估算低估多少，申报就超出窗口多少。取占用的 5%：已标定模型的估算无偏，
 * 单段内容的中位偏差约 3%（`ai/tokens.ts` 的 `TokenDensity`），整份请求的偏差在该余量之内；
 * 未标定模型使用默认档，只会偏高。
 */
const OUTPUT_DECLARATION_MARGIN_RATIO = 0.05

/**
 * 本轮申报的输出上限。`null` 表示不申报。
 *
 * 兼容协议按 `输入 + max_tokens ≤ 窗口` 校验，因此申报值表示本轮窗口还能容纳
 * 多少输出，而不是模型最多能输出多少。按规格上限静态申报会使高占用请求被
 * provider 直接拒绝：1M 档位上每次请求都会申报 384K。
 *
 * 规格上限为 `null`（未收录，即未经实测）时整轮不申报，不用窗口余量代替：
 * 该数值在未实测的端点上同样没有依据，发出后得到 400；不申报则采用端点自身的
 * 默认值。
 *
 * 余量不能省略。`occupancy` 是估算值，低估时算式申报的上限超出窗口容量，
 * 请求返回 400；该 400 若被容量分类判定为超出窗口，还会触发一次无效的有损压缩
 * 来处理一个申报错误。
 *
 * `max(1, …)` 是除零保护，不是可调的余量。
 */
export function declaredMaxOutput(
  spec: { contextWindow: number; maxOutputTokens: number | null },
  occupancy: number,
): number | null {
  if (spec.maxOutputTokens === null) return null
  const margin = Math.ceil(occupancy * OUTPUT_DECLARATION_MARGIN_RATIO)
  return Math.min(spec.maxOutputTokens, Math.max(1, spec.contextWindow - occupancy - margin))
}

export function mergeUsage(
  acc: RunUsage,
  turn: {
    inputTokens: number
    outputTokens: number
    cachedTokens: number | null
    cacheReadMissing?: true
    cacheWriteTokens: number | null
    /** 缺失表示上游未回报分档，计价按全部为 5 分钟档处理。 */
    cacheWrite1hTokens?: number
    reasoningTokens: number
    source: 'provider' | 'estimated'
  },
  adapter: LlmAdapter,
  turnIndex: number,
  cloudAttemptId: string | undefined,
  at = Date.now(),
): void {
  acc.inputTokens += turn.inputTokens
  acc.outputTokens += turn.outputTokens
  acc.reasoningTokens += turn.reasoningTokens
  // null + 数字仍应是数字；null + null 保持 null（未回报）。
  if (turn.cachedTokens !== null) acc.cachedTokens = (acc.cachedTokens ?? 0) + turn.cachedTokens
  if (turn.cacheWriteTokens !== null) {
    acc.cacheWriteTokens = (acc.cacheWriteTokens ?? 0) + turn.cacheWriteTokens
  }
  // 平台用量与扣款分开送达。收尾时按请求核对实扣，未结算时不按暂估用量计价。
  const turnCost = cloudAttemptId === undefined ? computeCost(adapter.spec, turn, at) : null
  if (turnCost !== null) acc.cost = Math.round((acc.cost + turnCost) * 1e6) / 1e6
  acc.turns.push({
    ...(cloudAttemptId !== undefined ? { cloudAttemptId } : {}),
    turnIndex,
    input: turn.inputTokens,
    output: turn.outputTokens,
    cached: turn.cachedTokens,
    ...(turn.cacheReadMissing ? { cacheReadMissing: true } : {}),
    cacheWrite: turn.cacheWriteTokens,
    reasoning: turn.reasoningTokens,
    source: turn.source,
    usageStatus: turn.source === 'provider' ? 'ok' : 'missing',
    costUsd: turnCost,
    at,
  })
}

const BASE64_SOURCE_FRAME = JSON.stringify({ kind: 'base64', data: '' }).length

/** 解码后字节数按 base64 编码后的长度。 */
function base64BytesOf(decoded: number): number {
  return Math.ceil(decoded / 3) * 4
}

/**
 * 指纹只需区分媒体内容。不要在装配时把全部 base64 与正文拼成一个字符串，超限检查之前即可能耗尽序列化缓冲区。
 */
function fingerprintContent(
  content: WireMessage['content'],
  size?: { extra: number },
): WireMessage['content'] {
  if (!Array.isArray(content)) return content
  return content.map((b) => {
    if (b.type === 'text' || b.source.kind !== 'base64') return b
    const data = wyhash(b.source.data).toString(36)
    if (size) size.extra += b.source.data.length - data.length
    return { ...b, source: { ...b.source, data } }
  })
}

/**
 * 请求体指纹，用于在账本上识别同一份内容的重复发送。
 *
 * 非加密哈希已足够：它只判定两行是否为同一请求的重复，不承担安全语义。
 * 加密哈希会使每次装配多耗费数毫秒。
 *
 * 超限恢复传入编码后的图片，按实际字节计算，不把估算值或恢复级别写入指纹。
 */
export function payloadSnapshotOf(
  req: ChatRequest,
  video?: VideoRule | null,
): { hash: string; bytes: number } {
  const size = { extra: 0 }
  const messages = req.messages.map((m) =>
    Array.isArray(m.content) ? { ...m, content: fingerprintContent(m.content, size) } : m,
  )
  const serialized = JSON.stringify([req.system, messages, req.tools])
  return {
    hash: wyhash(serialized).toString(36),
    bytes: utf8Length(serialized) + size.extra + referenceExpansion(req, video),
  }
}

/**
 * 引用块（正文库资源、本地路径）物化为 base64 之后，序列化长度增加的字节数。
 *
 * `requestBytes` 记录的是模型可见请求主体的大小，引用块按引用本身计时，带图请求只记录数十字节，
 * 请求体大小与响应头时间、413 拒绝之间的对照因此失效。
 * 客户端视频只计引用，其余路径按文件编码后的大小计；上传为地址或改为抽帧时该值是上界。
 */
function referenceExpansion(req: ChatRequest, video?: VideoRule | null): number {
  let extra = 0
  for (const m of req.messages) {
    if (typeof m.content === 'string' || !m.content) continue
    for (const b of m.content) {
      if (b.type === 'text') continue
      if (b.type === 'video' && video && 'referenceTokens' in video) continue
      if (b.source.kind !== 'resource' && b.source.kind !== 'path') continue
      const original =
        b.type === 'image'
          ? imageOriginalBytes(b)
          : b.source.kind === 'resource'
            ? b.source.bytes
            : (b.meta?.bytes ?? null)
      if (original === null) continue
      extra += BASE64_SOURCE_FRAME + base64BytesOf(original) - JSON.stringify(b.source).length
    }
  }
  return extra
}

/**
 * 请求信封的指纹：模型 + 冻结前缀 + 工具表，不含消息。
 *
 * 锚点表示上一次 provider 真值所描述的上下文。两次请求之间用户可以安装或卸载 MCP、
 * 安装技能、经 `load_tool` 加载工具、更换模型；信封变化后，该真值描述的已不是本次请求的
 * 上下文，而它仍是显示、压缩触发、`max_tokens` 钳位三处共用的计量基准。
 *
 * `req.model` 必须包含在内。系统提示词与工具表都不随模型变化，因此
 * 只哈希这两项时，更换模型得到的是同一个指纹，锚点仍然有效，而该真值是由另一个
 * tokenizer 计量的。各厂商的中文密度相差 1.8 倍（`ai/tokens.ts` 的 `TokenDensity`），
 * 用它判断新模型的窗口即采用了错误的计量口径，且不会有任何报错。
 *
 * 不要复用 `payloadSnapshotOf`：它包含 messages，每轮必然变化，不能作为信封指纹。
 * 也不要复用 `prefix-audit` 的 `hashFrozen`：它只覆盖到最后一个缓存断点，
 * 不含工具表，而工具表是信封中最常变化的部分。
 */
export function envelopeHashOf(
  req: Pick<ChatRequest, 'model' | 'system' | 'tools'>,
  spec?: Pick<ModelSpec, 'leadingDeveloperMessage'>,
): string {
  // 同一型号的系统指令位置改变时，原前缀绑定的推理与估算样本不再适用。
  const head = [req.model, req.system, req.tools]
  const hint = developerInstructionHint(req.system, spec)
  if (hint) head.push(hint)
  return wyhash(JSON.stringify(head)).toString(36)
}

/**
 * 前缀指纹链的一步：将前一条消息的指纹与本条消息实际发送的字段拼接后计算。
 *
 * 字段按固定顺序读取：运行中的 transcript 与跨 run 投影得到的同一条消息键序不同，
 * 直接序列化整个对象会得到两个指纹。缓存断点与下划线开头的内部标记不计入指纹：
 * 它们在每次请求间会变化，provider 不将其视为前缀改写。原生推理只取条目本身。
 */
function nextPrefix(prev: string, m: WireMessage): string {
  const wire = [
    m.role,
    fingerprintContent(m.content),
    m.toolCalls?.map((c) => [c.id, c.name, c.arguments]) ?? null,
    m.toolCallId ?? null,
    m.tools ?? null,
    m.reasoningContent ?? null,
    m.responseReasoning?.items ?? null,
    ...(m.videoReplay ? [m.videoReplay] : []),
  ]
  return wyhash(`${prev}\u0000${JSON.stringify(wire)}`).toString(36)
}

/** 整份请求的前缀指纹：该请求产生的原生推理条目记录此值。 */
export function reasoningPrefix(
  req: ChatRequest,
  spec?: Pick<ModelSpec, 'leadingDeveloperMessage'>,
): string {
  return req.messages.reduce(nextPrefix, envelopeHashOf(req, spec))
}

/**
 * 装配阶段的推理裁剪：请求中只保留当前协议会发送、且满足其回放条件的推理。
 *
 * 前缀绑定的原生条目与本次请求在该消息之前的前缀不同或缺失时即剥离：更换模型或工具表、
 * 压缩与收纳、图片省略、提示增删都会改变前缀，provider 不会按原样使用这类条目。
 * 某一条消息变化后，其后每一条的指纹都随之不同，因此剥离的总是该消息之后的全部条目。
 * Google 内容片段签名按协议保留，与工具表或更早上下文的改动无关；其他格式不得混入。
 *
 * 必须在此处裁剪，不能只在适配器中裁剪：本地估算按请求中携带的推理计数，
 * 两处不一致时估算会多出一整段不会发送的思考。
 */
export function replayReasoning(
  messages: readonly WireMessage[],
  replay: ReasoningReplay,
  envelope: string,
): WireMessage[] {
  let prefix = envelope
  return messages.map((m) => {
    let out = m
    const validOpaque = replay.signatures
      ? out.responseReasoning?.items.every((item) => item.type === replay.signatures)
      : out.responseReasoning?.prefix === prefix
    if (out.responseReasoning && (!replay.opaque || !validOpaque)) {
      const { responseReasoning: _dropped, ...rest } = out
      out = rest
    }
    const carriesText =
      !out.responseReasoning &&
      (replay.text === 'all' || (replay.text === 'tool_turns' && !!out.toolCalls?.length))
    if (out.reasoningContent && !carriesText) {
      const { reasoningContent: _dropped, ...rest } = out
      out = rest
    }
    prefix = nextPrefix(prefix, out)
    return out
  })
}

/**
 * 将工具结果消息拆分为执行记录与工具结果两部分。
 *
 * 一条 tool 消息包含 `{call_id, tool, status, executed, summary, result}`：
 * 前四个字段是本次调用的事实信封，后两个是它返回的正文。两者的处理方式完全
 * 不同：正文可以写入 sink、可以在压缩时替换为定位符，信封不能修改。合并为一个分组时，
 * 面板无法区分上下文是被工具输出占用还是被模型正文占用。
 *
 * 计算方法：将同一份记录去除正文后再估算一次，两次之差即为正文。
 * tokenization 不可加，因此不能分别估算两段再相加。
 *
 * 两次估算必须使用同一个函数（`estimateJson`，与 `ai/tokens.ts` 的 `estimateMessage` 计数方式相同）。
 * 方式不一致时信封估值偏高、差额从正文中扣除：实测一个 327 次调用的会话中
 * 有 167 次被下方的 `Math.min` 截为 `body = 0`，面板显示该调用没有返回正文，
 * 而实际返回了一句 summary。
 */
function splitToolResult(
  content: string,
  total: number,
  density: TokenDensity,
): { envelope: number; body: number } {
  try {
    const record = JSON.parse(content) as Record<string, unknown>
    if (typeof record !== 'object' || record === null) return { envelope: total, body: 0 }
    const { summary: _s, result: _r, ...envelope } = record
    const envelopeTokens = Math.min(total, estimateJson(JSON.stringify(envelope), density))
    return { envelope: envelopeTokens, body: total - envelopeTokens }
  } catch {
    // 不符合约定形状（插件自定义结果等）时整条计为执行记录，不强行拆分。
    return { envelope: total, body: 0 }
  }
}

/**
 * 工具 schema 所属的分组，判据是 `mcp__` 前缀：`mcp/register.ts` 保证 MCP 工具
 * 一律带该前缀，插件工具使用 `<插件id>__`，归入内置一侧。两组的含义不同：
 * MCP 分组增长来自用户安装的服务器，内置分组增长来自内置工具表。
 */
function toolGroupOf(name: string): 'mcpTools' | 'systemTools' {
  return name.startsWith('mcp__') ? 'mcpTools' : 'systemTools'
}

/**
 * 请求信封的逐项估算：系统提示词一项，每个工具定义一项，分组判据与 `breakdownOf` 相同。
 *
 * 只在该信封指纹尚无明细时由持久化层调用，不在每次装配时执行。不要用逐项之和代替
 * `breakdownOf` 的分组值：分组值对每组工具表整体估算一次，并参与锚点修正；两者之差在读取时
 * 由 store 的 `requestEnvelopeItems` 按比例对齐。
 */
export function envelopeItemsOf(
  req: Pick<ChatRequest, 'system' | 'tools'>,
  density: TokenDensity,
  spec?: RequestSchemaSpec,
): EnvelopeItem[] {
  const estSpec = spec ? { ...spec, density } : null
  return [
    {
      group: 'systemPrompt',
      name: null,
      tokens: estimateSystemTokens(req.system, density, spec),
    },
    ...req.tools
      .filter((t) => !t.deferLoading)
      .map((t) => ({
        group: toolGroupOf(t.name),
        name: t.name,
        tokens: estSpec ? estimateSchemasForSpec([t], estSpec) : estimateJson(t, density),
      })),
  ]
}

/**
 * 按分组分解上下文占用。分组定义只有一份：`core` 的 `ContextGroup`。
 *
 * 本函数只负责估算，不负责对账：各组之和等于总数由 `core` 的 `reconcileBreakdown`
 * 保证（固定类目保留实测值，差额归入消息类目）。不要在本函数中使各组之和凑齐总数。
 */
export function breakdownOf(
  req: ChatRequest,
  density: TokenDensity,
  spec?: RequestSchemaSpec,
): ContextBreakdown {
  const out = emptyBreakdown()
  out.systemPrompt = estimateSystemTokens(req.system, density, spec)

  const mcp = req.tools.filter((t) => toolGroupOf(t.name) === 'mcpTools')
  const builtin = req.tools.filter((t) => toolGroupOf(t.name) === 'systemTools')
  const estSpec = spec ? { ...spec, density } : null
  if (mcp.length)
    out.mcpTools = estSpec ? estimateSchemasForSpec(mcp, estSpec) : estimateSchemas(mcp, density)
  if (builtin.length)
    out.systemTools = estSpec
      ? estimateSchemasForSpec(builtin, estSpec)
      : estimateSchemas(builtin, density)

  for (const m of req.messages) {
    // 按整条消息估算：正文 + tool call 参数 + 思考正文 + 协议开销。
    // 只估算 `m.content` 会遗漏 `write_file` 的整份文件正文，该正文位于参数中。
    const n = estimateMessage(m, density)
    // 没有 `_group` 的消息一律计入 historyMessages，不另设「其他」分组：
    // 无法对账的「其他」分组比归入错误分组更难解释。
    const group = m._group ?? 'historyMessages'
    if (m.videoReplay) {
      const media = estimateContent(m.content, density)
      out.executionRecords += n - media
      out.intermediateContent += media
      continue
    }
    if (m.role === 'tool') {
      // 带图片的工具结果是块数组：信封所在的文本块同样拆分为执行记录与工具结果原文，
      // 图片按宽高估算后计入工具结果一侧。不取出文本块时整条会计入 `_group`，
      // 面板上执行记录与工具结果两项的数值随之不一致。
      const envelopeText =
        typeof m.content === 'string'
          ? m.content
          : (m.content.find((b) => b.type === 'text')?.text ?? '')
      const media = typeof m.content === 'string' ? 0 : n - estimateJson(envelopeText, density)
      const { envelope, body } = splitToolResult(envelopeText, n - media, density)
      out.executionRecords += envelope
      out.intermediateContent += body + media
      continue
    }
    out[group] += n
  }
  return out
}

export function toolReceipt(
  tool: string,
  outcome: Parameters<typeof toolMessageContent>[1],
): Pick<WireMessage, 'content' | 'toolFailed'> {
  return {
    content: toolMessageContent(tool, outcome),
    ...(outcome.status === 'failure' ? { toolFailed: true } : {}),
  }
}

/**
 * 工具执行结果的模型可见内容。实时 transcript（`tool-wave.ts`）与投影历史（`runtime/transcript.ts`）都由此生成，
 * 两侧逐字一致由同一个函数保证；不要在任何一侧另行构造信封。
 *
 * 信封不含调用编号：编号由接口生成，接口可以在其中放入任意内容（实测某接口放入了数万字符的思考签名）。
 * 取回地址只在收纳与媒体改写时写入（`step_id`）。
 */
export function toolMessageContent(
  tool: string,
  outcome: {
    status: string
    executed?: boolean
    message: string
    errorKind?: string
    resultState?: 'partial' | 'unknown'
    resources?: readonly { resourceId?: string }[]
    data?: Record<string, unknown>
  },
): string | ContentBlock[] {
  const resources = (outcome.resources ?? []).flatMap((r) => (r.resourceId ? [r.resourceId] : []))
  const data = toolMediaData(tool, outcome.data)
  const result = envelopeResult(data)
  return toolResultContent(
    JSON.stringify({
      tool,
      status: outcome.status,
      executed: outcome.executed,
      summary: outcome.message,
      ...(outcome.status === 'failure' && outcome.errorKind
        ? { error_kind: outcome.errorKind }
        : {}),
      ...(outcome.resultState ? { result_state: outcome.resultState } : {}),
      // 定位符作为独立的键，正文被收纳后仍可调用 `read_resource`。
      ...(resources.length ? { resources } : {}),
      // 图像字节只放入图像块，其他结果保留在信封中。
      ...(result ? { result } : {}),
    }),
    data,
  )
}

/** 回放与实时续接共享同一单元，原始媒体留在正文库。 */
export function videoMessage(replay: VideoReplay, reasoning?: ResponseReasoning): WireMessage {
  const { media, ...videoReplay } = replay
  const content = media.map(({ mime, seconds, ...ref }): ContentBlock => {
    const source = { kind: 'resource' as const, ...ref }
    return seconds === undefined
      ? { type: 'image', mimeType: mime, source }
      : { type: 'audio', mimeType: mime, source, meta: { bytes: ref.bytes, seconds } }
  })
  return {
    role: 'assistant',
    content,
    videoReplay,
    ...(reasoning ? { responseReasoning: reasoning } : {}),
    _group: 'executionRecords',
  }
}

/** 路径媒体仅由内置文件读取及其历史记录提供。工具身份取自宿主，不采信第三方结果中的声明。 */
export function toolMediaData(tool: string | null, data: Record<string, unknown> | undefined) {
  if (!data || (!('videos' in data) && !('audios' in data))) return data
  if (
    tool === 'read_file' ||
    (tool === 'read_history' && (data.tool === 'read_file' || data.tool === 'read_history'))
  )
    return data
  const { videos: _videos, audios: _audios, ...rest } = data
  return rest
}

/**
 * 工具结果的模型可见内容。
 *
 * 信封 JSON 不得改动：估算（`breakdownOf`）与收纳（`condenseMessage`）都依赖解析它。
 * 附带文本块、图片、视频与音频依次作为内容块放在信封之后，不写入信封。
 *
 * 图像块使用正文库引用或 base64，音视频块带已记录的元数据，投影不打开源文件。
 * 本函数须为同步函数，投影侧（`runtime/transcript.ts` 的 `toolContent`）才能用同一形状重建历史：
 * 投影侧有一个同步调用方（压缩的单元装配），读取正文会使整条调用链变为 async。
 *
 * 两侧必须逐字同形。形状不同时，同一次调用在本轮与下一轮的内容不一致，
 * 模型会视为两次调用，且这种不一致不会产生任何报错。两侧都由写入账本的记录生成（`LoopPersistence.settleTool`）。
 */
export function toolResultContent(
  envelope: string,
  data: Record<string, unknown> | undefined,
): string | ContentBlock[] {
  const texts = textsOf(data)
  const images = imagesOf(data)
  const videos = videosOf(data)
  const audios = audiosOf(data)
  if (!texts.length && !images.length && !videos.length && !audios.length) return envelope
  return [
    { type: 'text', text: envelope },
    ...texts,
    ...images.map((i): ContentBlock => ({ type: 'image', mimeType: i.mime, source: i.source })),
    ...videos.map(
      ({ path, mime, meta, version }): ContentBlock =>
        version && meta
          ? { type: 'video', mimeType: mime, source: { kind: 'path', path, version }, meta }
          : missingMediaVersion(path),
    ),
    ...audios.map(
      ({ path, mime, meta, version }): ContentBlock =>
        version && meta
          ? { type: 'audio', mimeType: mime, source: { kind: 'path', path, version }, meta }
          : missingMediaVersion(path),
    ),
  ]
}

/** 声明了特征计数的文本块（`ContentBlock` 的 `features`）。 */
export type DeclaredText = {
  type: 'text'
  text: string
  features: TextFeatureCounts
  /** 本机回放技能标记的依据，适配器只发送 text。 */
  skill?: { scope: string; version?: number }
}

/**
 * `outcome.data.texts` 中的附带文本块：`text` 是请求经过网关时被替换的标记，`features` 是替换后正文的
 * 文本特征计数（`@qywork/ai` 的 `textFeatures`）。每项成为信封之后的一个独立文本块，估算按 `features`
 * 乘以本轮密度计（`estimateContent`），投递额度（`outcomeTokens`）、占用读数与压缩回收量因此取同一个值。
 *
 * 缺少的计数项按 0 计；`text` 不是字符串或 `features` 不是对象的项不予采用，与 `imagesOf` 对不合法项的处理相同。
 * 返回值即内容块，请求装配与额度估算直接使用，不另行构造。
 */
export function textsOf(data: Record<string, unknown> | undefined): DeclaredText[] {
  const raw = data?.texts
  if (!Array.isArray(raw)) return []
  const out: DeclaredText[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const { text, features, skill } = item as Partial<DeclaredText>
    if (typeof text !== 'string' || !features || typeof features !== 'object') continue
    const counts = features as Record<string, unknown>
    out.push({
      type: 'text',
      text,
      ...(typeof skill?.scope === 'string' ? { skill } : {}),
      features: Object.fromEntries(
        TEXT_FEATURES.map((k) => {
          const n = counts[k]
          return [k, typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0]
        }),
      ) as TextFeatureCounts,
    })
  }
  return out
}

function missingMediaVersion(path: string): ContentBlock {
  return {
    type: 'text',
    text: `［媒体 ${path}：无法确认读取时的文件版本，请用 read_file 重新读取］`,
  }
}

/** 元数据和文件版本必须来自同一次读取，不在回放时用当前位置的文件补齐。 */
type MediaRecord<T> = { path: string; mime: string; version?: string; meta?: T | null }

export function videosOf(data: Record<string, unknown> | undefined) {
  return mediaPathsOf<VideoMeta>(data?.videos)
}

export function audiosOf(data: Record<string, unknown> | undefined) {
  return mediaPathsOf<AudioMeta>(data?.audios)
}

function mediaPathsOf<T>(raw: unknown): MediaRecord<T>[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item) => typeof item?.path === 'string' && !!item.path && typeof item.mime === 'string',
  )
}

/**
 * 原生视频不能上传时的内联字节上限（`runDensity` 的视频 `accepts.maxBytes`）；超过时视频改为抽帧说明。
 *
 * 取 8 MB：上限在 2–8 MB 之间实测识别质量无差别；越大则长任务后段请求体越大、响应越慢。
 */
export const MEDIA_RETAIN_HIGH_BYTES = 8 * 1024 * 1024

/**
 * 缩略图级缩小图片的目标总量下限：`shrinkImages` 取它与本次 `highBytes / 2` 的较小值。
 * 只用于选择缩小哪些图片，不使任何媒体被移出。
 */
export const MEDIA_RETAIN_LOW_BYTES = 2 * 1024 * 1024

/** 路径视频在本轮的发送方式：内联字节、上传后发送地址，或不直接发送、替换为指向 `read_file` 抽帧的说明。 */
export type VideoDelivery = 'inline' | 'upload' | 'frames'

/**
 * 本轮的估算密度：模型的计数规则按本轮的视频发送能力收窄（`video.accepts`）。模型不接受视频、适配器没有实现视频
 * 传输时 `video` 为 null；时长范围取模型规格（`ModelSpec.videoSeconds`）；
 * 不能上传时字节上限为 `MEDIA_RETAIN_HIGH_BYTES`：超过上限的视频改为抽帧说明，不进入内联发送，模型只能读取一次。
 *
 * 本函数是原生视频范围的唯一来源：发送（`videoDelivery`）、`read_file`（`ToolContext.density`）与估算都读取它的结果。
 * 不要直接使用 `spec.density` 估算请求：不接受视频的模型使用默认档时，会把发送时已替换为说明的视频按默认档计入。
 */
export function runDensity(adapter: Pick<LlmAdapter, 'spec' | 'transmits'>): TokenDensity {
  const { density: declared, video, videoSeconds, audio } = adapter.spec
  const density =
    declared.audio && (!audio || !adapter.transmits.audio) ? { ...declared, audio: null } : declared
  if (!density.video) return density
  if (
    !video ||
    adapter.transmits.video !== true ||
    ('referenceTokens' in density.video && !adapter.transmits.mediaPaths)
  ) {
    return { ...density, video: null }
  }
  return {
    ...density,
    video: {
      ...density.video,
      accepts: {
        maxBytes:
          'referenceTokens' in density.video || adapter.transmits.mediaUploadAbove !== undefined
            ? Number.POSITIVE_INFINITY
            : MEDIA_RETAIN_HIGH_BYTES,
        minSeconds: videoSeconds?.min ?? 0,
        maxSeconds: videoSeconds?.max ?? Number.POSITIVE_INFINITY,
      },
    },
  }
}

/**
 * 路径视频的发送方式。`rule` 是本轮密度的视频规则（`runDensity`），null 表示不原生发送。
 * 字节估算（`mediaBytes`）、发送前物化（`materialize`）与 `read_file` 读取视频共用本函数，三处判定因此一致。
 *
 * 超出原生发送范围时使用抽帧：超出时长的视频必然被接口拒绝；超过内联上限又不能上传的视频只能被模型读取一次。
 */
export function videoDelivery(
  meta: VideoMeta,
  rule: VideoRule | null,
  uploadAbove: number | undefined,
): VideoDelivery {
  if (!rule || videoOutOfRange(meta, rule.accepts)) return 'frames'
  return 'referenceTokens' in rule || (uploadAbove !== undefined && meta.bytes > uploadAbove)
    ? 'upload'
    : 'inline'
}

/** 视频超出原生发送范围的原因，写给模型；在范围内时为 null。 */
export function videoRangeCause(meta: VideoMeta, range: VideoRange): string | null {
  const why = videoOutOfRange(meta, range)
  const seconds = meta.seconds === null ? '' : `${Number(meta.seconds.toFixed(1))} 秒`
  if (why === 'bytes') {
    return `该视频 ${(meta.bytes / 1024 / 1024).toFixed(1)} MB，超出请求中可保留的媒体上限，且当前接口不支持上传`
  }
  if (why === 'unknown') return '本机无法读取时长或画面尺寸'
  if (why === 'short') return `该视频时长 ${seconds}，短于当前模型接受的 ${range.minSeconds} 秒`
  if (why === 'long') return `该视频时长 ${seconds}，长于当前模型接受的 ${range.maxSeconds} 秒`
  return null
}

/** 视频不直接发送时写给模型的下一步。 */
const VIDEO_FRAMES_HINT = '需要画面时用 read_file 读取此路径，将按时间抽取若干帧'

type ImageBlock = Extract<ContentBlock, { type: 'image' }>

/**
 * 图片块的原图解码字节数；无法读取的文件与非内联来源记 0。
 */
function imageOriginalBytes(b: ImageBlock): number {
  if (b.source.kind === 'base64') {
    const { data } = b.source
    return (
      Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    )
  }
  if (b.source.kind === 'resource') return b.source.bytes
  if (b.source.kind !== 'path') return 0
  try {
    return media?.statSync(b.source.path).size ?? 0
  } catch {
    return 0
  }
}

/** 图片块的像素尺寸：资源引用取记录的尺寸，base64 从文件头读取，其余返回 null。 */
function imageBlockSizeOf(b: ImageBlock): { width: number; height: number } | null {
  if (b.source.kind === 'resource') return b.source.size
  if (b.source.kind === 'base64') return imageSizeOfBase64(b.source.data)
  return null
}

/**
 * 原图字节比例与缩略图像素密度仅用于选择缩略图，不用于发送限制或请求账。
 */
const THUMBNAIL_ORIGINAL_RATIO = 0.165
const THUMBNAIL_BYTES_PER_PIXEL = 0.37
/** 图片尺寸未知时的缩略图字节估算值。 */
export const THUMBNAIL_BYTES = 64 * 1024

/**
 * 单个图片块缩小为缩略图后的估算解码字节数。
 *
 * 按 `thumbnailOf` 的缩放算式取缩略图像素尺寸，取原图字节比例与缩略图像素两项估算的较大值；
 * 只读块内容与元数据，不读缩略图缓存，同一块每次得到同一字节数。尺寸未知时退回
 * `THUMBNAIL_BYTES`；`thumbnailOf` 在编码结果不小于原图时发送原图，估算不超过原图。
 * 未缩小（长边不超过 `THUMBNAIL_EDGE`）时只重新编码，结果不超过原图，按原图计。
 */
function thumbnailBlockBytes(b: ImageBlock, image: boolean | null = true): number {
  if (image === false) return 0
  const original = imageOriginalBytes(b)
  if (original === 0) return 0
  const size = imageBlockSizeOf(b)
  if (!size) return Math.min(original, THUMBNAIL_BYTES)
  const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(size.width, size.height))
  if (scale === 1) return original
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))
  const estimate = Math.max(
    Math.ceil(original * THUMBNAIL_ORIGINAL_RATIO),
    Math.ceil(width * height * THUMBNAIL_BYTES_PER_PIXEL),
  )
  return Math.min(original, estimate)
}

/**
 * 原尺寸重新压缩的预算估算取原图字节比例与原尺寸像素密度的较大值。
 */
const RECOMPRESS_ORIGINAL_RATIO = 0.6
const RECOMPRESS_BYTES_PER_PIXEL = 0.336

/**
 * 单个图片块按原尺寸重新压缩后的估算解码字节数。
 *
 * 取原图字节比例与原尺寸像素两项估算的较大值；只读块内容与元数据，不读重新压缩缓存，
 * 同一块每次得到同一字节数。尺寸未知时取原图字节：编码结果不小于原图时发送原图，这是不低估的上限。
 */
function recompressBlockBytes(b: ImageBlock): number {
  const original = imageOriginalBytes(b)
  if (original === 0) return 0
  const size = imageBlockSizeOf(b)
  if (!size) return original
  const estimate = Math.max(
    Math.ceil(original * RECOMPRESS_ORIGINAL_RATIO),
    Math.ceil(size.width * size.height * RECOMPRESS_BYTES_PER_PIXEL),
  )
  return Math.min(original, estimate)
}

/**
 * 图片预算按发送形态估算的解码字节数。
 * 媒体恢复已设置时：标记 `thumbnail` 的按 `thumbnailBlockBytes` 估算，
 * 未标记的按 `recompressBlockBytes` 估算重新压缩后的字节。
 */
function imageBlockBytes(b: ImageBlock, mediaRecovery: MediaRecovery | undefined): number {
  const original = imageOriginalBytes(b)
  if (mediaRecovery === undefined) return original
  if (b.thumbnail) return thumbnailBlockBytes(b)
  return recompressBlockBytes(b)
}

/**
 * 一个媒体块实际写入请求体的字节数。base64 按解码后的长度计，正文库引用按记录的字节数计；路径视频按 `videoDelivery`：
 * 内联的按文件大小计，上传后发送地址的与不直接发送的记 0。不发送的图片（模型不接受图片）记 0，无法读取的文件记 0。
 * 图片块按 `imageBlockBytes` 估算发送形态的字节。
 *
 * 不要改为一律按文件大小计：上传后发送地址的大视频会被计为数十 MB，使估算与请求体虚高。
 */
function blockBytes(b: ContentBlock, caps: InputMediaCapabilities): number {
  if (b.type === 'text') return 0
  if (b.type === 'audio') {
    if (!caps.audio) return 0
    const meta = audioMetadata(b)
    return meta && !audioCause(meta, b.mimeType, caps.audio) ? meta.bytes : 0
  }
  if (b.type === 'image') return caps.image === false ? 0 : imageBlockBytes(b, caps.mediaRecovery)
  if (b.type === 'video' && !caps.video) return 0
  if (b.source.kind === 'base64') return Math.floor((b.source.data.length * 3) / 4)
  if (b.source.kind === 'resource') return b.source.bytes
  if (b.source.kind !== 'path') return 0
  // 文件已不存在：`materialize` 会将其替换为一行说明，不计媒体字节。
  const meta = b.meta ?? media?.videoMetaOf(b.source.path)
  return meta && videoDelivery(meta, caps.video, caps.mediaUploadAbove) === 'inline'
    ? meta.bytes
    : 0
}

/** 仅统计确定内联的字节。恢复时传入准备好的图片，协议序列化后另行验证完整请求体。 */
export function inlineBytesExceed(
  messages: WireMessage[],
  caps: InputMediaCapabilities,
  limit: number,
): boolean {
  let bytes = 0
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b.type === 'text') {
        if (m.role === 'user') bytes += utf8Length(b.text)
        if (bytes > limit) return true
        continue
      }
      if (b.type === 'image' && caps.image === false) continue
      const size = b.type === 'image' ? imageOriginalBytes(b) : blockBytes(b, caps)
      if (!size) continue
      bytes += b.source.kind === 'base64' ? b.source.data.length : base64BytesOf(size)
      if (bytes > limit) return true
    }
  }
  return false
}

/** 一条消息中媒体块实际写入请求体的字节数，逐块按 `blockBytes` 计。 */
export function mediaBytes(m: WireMessage, caps: InputMediaCapabilities): number {
  if (typeof m.content === 'string' || !m.content) return 0
  let total = 0
  for (const b of m.content) total += blockBytes(b, caps)
  return total
}

/**
 * 一条消息的图片缩小为缩略图后在预算中计入的字节数：每张按 `thumbnailBlockBytes` 估算。
 * 消息含视频时为 0：视频没有缩略图。
 */
export function thumbnailBytes(m: WireMessage, caps: InputMediaCapabilities): number {
  if (typeof m.content === 'string' || !m.content) return 0
  if (m.content.some((b) => b.type === 'video' && blockBytes(b, caps) > 0)) return 0
  let total = 0
  for (const b of m.content) if (b.type === 'image') total += thumbnailBlockBytes(b, caps.image)
  return total
}

/** 一条消息中图片块按当前能力计入的字节数，不含音频与视频。 */
export function imageOnlyBytes(m: WireMessage, caps: InputMediaCapabilities): number {
  if (typeof m.content === 'string' || !m.content) return 0
  let total = 0
  for (const b of m.content) if (b.type === 'image') total += blockBytes(b, caps)
  return total
}

/** 一条消息中图片块缩小为缩略图后的估算字节数，不含音频与视频。 */
function imageThumbnailBytes(m: WireMessage, caps: InputMediaCapabilities): number {
  if (typeof m.content === 'string' || !m.content) return 0
  let total = 0
  for (const b of m.content) if (b.type === 'image') total += thumbnailBlockBytes(b, caps.image)
  return total
}

/** 媒体缩减后一条消息的媒体形态：图片缩小为缩略图，或媒体整体替换为说明。 */
export type MediaLevel = 'thumbnail' | 'omitted'

/** 缩略图级的图片缩小结果。 */
export interface ThumbnailPlan {
  /** 被缩小为缩略图的消息下标；值恒为 `thumbnail`。 */
  levels: Map<number, MediaLevel>
  /** 图片缩小为缩略图后节省的字节合计，不含音频与视频。 */
  saved: number
}

/**
 * 缩略图级的图片缩小选择，供 `assembleMessages` 与 413 分支的节省估算共用。
 *
 * 只把最后一条 assistant 之前的已答复消息中的图片缩小为缩略图：按消息顺序累计图片字节，
 * 缩略图按 `thumbnailBlockBytes` 估算计入；累计超过 `highBytes` 时从最早的已答复图片起缩小，
 * 直到不超过 `MEDIA_RETAIN_LOW_BYTES` 与 `highBytes / 2` 的较小值。
 * 不产生 `omitted`，不统计也不改动音频与视频；缩略图合计不设上限，也不移出。
 */
export function shrinkImages(
  messages: readonly WireMessage[],
  caps: InputMediaCapabilities,
  highBytes: number,
): ThumbnailPlan {
  const levels = new Map<number, MediaLevel>()
  const originals: { index: number; bytes: number }[] = []
  let total = 0
  let saved = 0
  /** 当前判定点之前最后一条 assistant 消息的下标；下标更小的图片已随得到响应的请求发出。 */
  let answered = 0
  const settle = (): void => {
    if (total <= highBytes) return
    const target = Math.min(MEDIA_RETAIN_LOW_BYTES, Math.floor(highBytes / 2))
    while (total > target && originals.length && originals[0]!.index < answered) {
      const out = originals.shift()!
      const thumb = imageThumbnailBytes(messages[out.index]!, caps)
      if (thumb >= out.bytes) continue
      total -= out.bytes - thumb
      levels.set(out.index, 'thumbnail')
      saved += out.bytes - thumb
    }
  }
  messages.forEach((m, index) => {
    const bytes = imageOnlyBytes(m, caps)
    if (bytes) {
      originals.push({ index, bytes })
      total += bytes
    }
    if (m.role === 'assistant') answered = index
    else if (!bytes) return
    settle()
  })
  return { levels, saved }
}

/** 用户消息的附件媒体被移出后的替换说明。路径位于同一条消息的附件说明中。 */
export const ATTACHMENT_MEDIA_OMITTED =
  '（本条消息附带的图片或视频此前已随请求发送给你，现已从请求中移出；需要时按本条消息附件说明中的路径读取。）'

/** 用户消息的附件图片缩小为缩略图后加在正文前的说明。 */
export const ATTACHMENT_IMAGES_REDUCED = `（本条消息附带的图片此前已按原尺寸随请求发送给你，现为长边 ${THUMBNAIL_EDGE} 像素的缩略图；需要原尺寸的细节时按本条消息附件说明中的路径读取。）`

/**
 * 工具结果的图片缩小为缩略图后信封中 `images_reduced` 的值。
 *
 * 写明这是缩略图与原图的取回方式：缺少说明时模型会把缩略图当作原图，把无法看清的细线、描边、小字判为不存在。
 */
export const IMAGES_REDUCED = `此图像此前已按原尺寸随请求发送给你。请求体被接口拒绝后，本次提供长边 ${THUMBNAIL_EDGE} 像素的缩略图。需要原尺寸细节时，用 read_file 的 range.region 截取局部，或用 read_history 按 step_id 取回原图。`

/**
 * 按 `shrinkImages` 或移出结果改写一条消息的媒体。
 *
 * - `thumbnail`：图片块标记 `thumbnail`，由 `materialize` 生成缩略图字节。工具结果的信封中加入
 *   `images_reduced`（`IMAGES_REDUCED`），用户消息在正文前加一行 `ATTACHMENT_IMAGES_REDUCED`。
 * - `omitted`：工具结果移除媒体块，信封中的 `images_omitted` 注明图片已发送过（`IMAGES_OMITTED`），
 *   没有附带文本块时与收纳产物同形（`compaction.ts` 的 `condenseToolResult`）。模型据此字段得知图片已不在请求中，
 *   缺少该字段时会认为图片仍然可见。`result` 与附带文本块（`textsOf`）保留，只移除媒体块。用户消息的媒体块替换为一行
 *   `ATTACHMENT_MEDIA_OMITTED`，正文不变。
 *
 * 输出必须逐字稳定，且无媒体时返回原引用：投影在每次构造请求时都会执行，输出不稳定会使缓存
 * 断点之前的字节每次都变化。
 */
export function omitImages(
  m: WireMessage,
  level: MediaLevel,
  caps?: InputMediaCapabilities,
): WireMessage {
  if (typeof m.content === 'string' || !m.content) return m
  const included = (b: ContentBlock) =>
    b.type === 'image' || (b.type === 'video' && (!caps || blockBytes(b, caps) > 0))
  if (!m.content.some(included)) return m
  const reduce = (b: ContentBlock): ContentBlock =>
    b.type === 'image' ? { ...b, thumbnail: true } : b
  if (m.videoReplay)
    return level === 'thumbnail'
      ? { ...m, videoReplayReduced: true, content: m.content.map(reduce) }
      : condenseMessage(m)
  if (m.role === 'user') {
    if (level === 'thumbnail') {
      return {
        ...m,
        content: [{ type: 'text', text: ATTACHMENT_IMAGES_REDUCED }, ...m.content.map(reduce)],
      }
    }
    const rest = m.content.filter((b) => !included(b))
    return { ...m, content: [{ type: 'text', text: ATTACHMENT_MEDIA_OMITTED }, ...rest] }
  }
  if (m.role !== 'tool') return m
  const text = m.content.find((b) => b.type === 'text')
  if (!text || text.type !== 'text') return m
  let env: Record<string, unknown>
  try {
    env = JSON.parse(text.text) as Record<string, unknown>
  } catch {
    return m
  }
  const address = m._record ? { step_id: m._record } : {}
  if (level === 'thumbnail') {
    const marked = JSON.stringify({ ...address, ...env, images_reduced: IMAGES_REDUCED })
    return {
      ...m,
      content: m.content.map((b) => (b === text ? { type: 'text', text: marked } : reduce(b))),
    }
  }
  const omitted = JSON.stringify({ ...address, ...env, images_omitted: IMAGES_OMITTED })
  const rest = m.content.filter((b) => b !== text && !included(b))
  return { ...m, content: rest.length ? [{ type: 'text', text: omitted }, ...rest] : omitted }
}

/** 只替换本次投影中重复的完整加载回执，不改变步骤原文。摘要和收纳后的信封不能作为版本依据。 */
function projectLoadResults(messages: WireMessage[]): WireMessage[] {
  const loads = new Set<string>()
  let previous: string | undefined
  return messages.map((m) => {
    if (m.role !== 'tool') {
      loads.clear()
      for (const c of m.toolCalls ?? []) if (c.name === 'load_tool') loads.add(c.id)
      return m
    }
    if (!m.toolCallId || !loads.has(m.toolCallId)) return m
    const same = m.content === previous
    previous = undefined
    if (typeof m.content !== 'string' || !m.content.includes('"definitionVersion":')) return m

    // 版本只用于核对完整性，不作为相等判据。没有版本的历史回执逐字保留。
    let receipt: Record<string, unknown>
    try {
      receipt = JSON.parse(m.content)
    } catch {
      return m
    }
    if (receipt?.tool !== 'load_tool' || !receipt.result || typeof receipt.result !== 'object')
      return m
    const { definitionVersion, ...result } = receipt.result as Record<string, unknown>
    if (typeof definitionVersion !== 'string') return m
    const full =
      receipt.status === 'success' &&
      receipt.executed === true &&
      !receipt.result_omitted &&
      typeof receipt.summary === 'string' &&
      wyhash(receipt.summary).toString(36) === definitionVersion
    if (full) previous = m.content
    const summary = full && same ? '完整定义与前文最近一次完整加载的结果相同。' : receipt.summary
    return { ...m, content: JSON.stringify({ ...receipt, summary, result }) }
  })
}

/**
 * 按需工具的完整定义（发送形态）。型号不接受对话中途声明工具（`ModelSpec.additionalTools`）时为 null，
 * 加载回执之后不附带定义。
 */
export type ToolDefinitions = ((name: string) => ToolSchema | undefined) | null

/** 取自本次请求使用的工具表：只返回按需工具，参数由注册表按完整定义核对，因此以非 strict 发送。 */
export function toolDefinitionsFor(
  spec: Pick<ModelSpec, 'additionalTools'>,
  registry: Pick<ToolRegistry, 'get'>,
): ToolDefinitions {
  if (!spec.additionalTools) return null
  return (name) => {
    const tool = registry.get(name)
    if (!tool?.deferred) return undefined
    return { name, description: tool.description, parameters: tool.parameters, strict: false }
  }
}

/**
 * 为 `load_tool` 的成功回执附带所加载工具的完整定义（`WireMessage.tools`）。
 *
 * 工具名取自调用参数 `names`，不取自回执的 `result`：收纳移除 `result` 而保留写有完整定义的 `summary`，
 * 此时仍须附带。常驻工具与未注册的名称没有定义，不附带。
 * 每个工具只在序列中第一次加载处附带：自该处起已可调用，重复声明同名工具只增加占用。附带与否只由可见序列决定，
 * 不跨轮保存状态：回执被摘要折叠后不再附带，与正文中的定义一同消失，模型按说明重新加载。
 */
function attachLoadedTools(messages: WireMessage[], definitions: ToolDefinitions): WireMessage[] {
  if (!definitions) return messages
  const loads = new Map<string, unknown>()
  const attached = new Set<string>()
  return messages.map((m) => {
    if (m.role !== 'tool') {
      loads.clear()
      for (const c of m.toolCalls ?? [])
        if (c.name === 'load_tool') loads.set(c.id, c.arguments.names)
      return m
    }
    const names = m.toolCallId ? loads.get(m.toolCallId) : undefined
    if (!Array.isArray(names) || typeof m.content !== 'string') return m
    let receipt: { status?: unknown }
    try {
      receipt = JSON.parse(m.content)
    } catch {
      return m
    }
    if (receipt?.status !== 'success') return m
    const tools: ToolSchema[] = []
    for (const raw of names) {
      const name = String(raw).trim()
      if (attached.has(name)) continue
      const definition = definitions(name)
      if (!definition) continue
      attached.add(name)
      tools.push(definition)
    }
    return tools.length ? { ...m, tools } : m
  })
}

/**
 * Claude 原生延迟工具加载的装配规则。
 *
 * `load_tool` 的成功回执里静态定义由 `tool_reference` 展开，不再重复写入文本；
 * 外部工具（`external`）不参与，仍保留原文本定义。
 */
export interface NativeDeferredRules {
  registry: Pick<ToolRegistry, 'get'>
  /** 按当前定义估算单个工具展开后的 token 数，写入 `_toolReferenceTokens` 供请求读数使用。 */
  definitionTokens?: (name: string) => number
}

const LOAD_TOOL_LABEL = '以下工具现在可以按定义直接调用：'

/**
 * 将 `load_tool` 成功回执中的内置按需工具定义换成 `toolReference` 字段。
 *
 * 只处理当前可见历史中仍存在的回执：同一工具已由前文引用时不重复展开；
 * 当前定义与回执中的定义文本不一致时保持原文本，避免把新定义套用到旧回执。
 * 原始执行记录与持久化内容不变；本函数只作用于本次发送前的投影。
 */
export function projectNativeLoads(
  messages: WireMessage[],
  rules: NativeDeferredRules | null | undefined,
): WireMessage[] {
  if (!rules) return messages
  const referenced = new Set<string>()
  return messages.map((m) => {
    if (m.role !== 'tool' || typeof m.content !== 'string' || !m.content.includes('load_tool'))
      return m
    let receipt: Record<string, unknown>
    try {
      receipt = JSON.parse(m.content) as Record<string, unknown>
    } catch {
      return m
    }
    if (
      receipt?.tool !== 'load_tool' ||
      receipt.status !== 'success' ||
      receipt.executed === false ||
      typeof receipt.summary !== 'string'
    )
      return m
    const result = receipt.result
    const loadedRaw =
      result && typeof result === 'object' ? (result as Record<string, unknown>).loaded : undefined
    if (!Array.isArray(loadedRaw) || loadedRaw.length === 0) return m
    let remaining = receipt.summary.startsWith(LOAD_TOOL_LABEL)
      ? receipt.summary.slice(LOAD_TOOL_LABEL.length)
      : receipt.summary
    let changed = remaining !== receipt.summary
    const nativeNames: string[] = []
    const toReference: string[] = []
    for (const raw of loadedRaw) {
      const name = String(raw)
      const spec = rules.registry.get(name)
      if (!spec || !isNativeToolDeferred(spec)) continue
      const definition = deferredDefinition(spec)
      if (remaining.includes(definition)) {
        remaining = remaining.replace(definition, '')
        changed = true
        nativeNames.push(name)
        if (!referenced.has(name) && !toReference.includes(name)) toReference.push(name)
      } else if (referenced.has(name)) {
        nativeNames.push(name)
      } else {
        // 回执中的定义文本与当前工具定义不一致（或缺失），不强加引用。
        return m
      }
    }
    if (!nativeNames.length || (!changed && toReference.length === 0)) return m
    for (const name of toReference) referenced.add(name)
    const rest = remaining.trim()
    const summary = `以下工具已加载：${nativeNames.join('、')}。${rest ? `\n${rest}` : ''}`
    const next = { ...receipt, summary }
    const referenceTokens = toReference.reduce(
      (n, name) => n + (rules.definitionTokens?.(name) ?? 0),
      0,
    )
    return {
      ...m,
      content: JSON.stringify(next),
      ...(toReference.length
        ? { toolReferences: toReference, _toolReferenceTokens: referenceTokens }
        : {}),
    }
  })
}

/**
 * 装配请求消息的条件：本轮的媒体发送能力、推理回放规则（`reasoningReplay`）、信封指纹（`envelopeHashOf`）
 * 与按需工具的完整定义（`toolDefinitionsFor`）。
 */
export interface AssemblyRules {
  caps: InputMediaCapabilities
  replay: ReasoningReplay
  envelope: string
  definitions: ToolDefinitions
  /** Claude 原生延迟模式；null 或缺省时保持各协议现状。 */
  nativeDeferred?: NativeDeferredRules | null
}

/**
 * 待发序列依次经过压缩投影、媒体缩小、重复工具定义处理、加载回执附带完整定义与推理回放裁剪。返回投影结果（省略量按它计算）与最终消息。
 *
 * 发送的请求（`AgentLoop.buildRequest`）与压缩后的读数（`CompactionRunInput.measure`）都经由本函数。
 * 不要在压缩一侧另行估算投影：已缩小为缩略图的图片与不发送的推理会按原样计入，回收量偏高，
 * 压缩后的读数低于下一次请求的估算。
 */
export function assembleMessages(
  raw: WireMessage[],
  project: (messages: WireMessage[]) => WireMessage[],
  rules: AssemblyRules,
): { projected: WireMessage[]; messages: WireMessage[] } {
  /*
   * 媒体去留：请求装配不按体积移出任何媒体。缩略图级只把已答复消息中的图片缩小为缩略图（`shrinkImages`），
   * 不把图片替换为说明，不移出音频与视频；未设置恢复级别与 `recompress` 级保持原样。
   * 图片、音频与视频只在历史压缩的收纳（`compaction.ts`）中移出，不压缩就不移出。
   */
  const deferred = rules.caps.deferredInputs
  const projectedHistory = project(
    deferred?.size ? raw.map((m) => projectDeferred(m, deferred)) : raw,
  )
  const visible =
    (rules.caps.video && 'referenceTokens' in rules.caps.video) ||
    !projectedHistory.some((m) => m.videoReplay)
      ? projectedHistory
      : projectedHistory.map((m) => (m.videoReplay ? condenseMessage(m) : m))
  const thumbnails =
    media && rules.caps.mediaRecovery?.level === 'thumbnail'
      ? shrinkImages(visible, rules.caps, rules.caps.mediaRecovery.budget)
      : null
  const retained = thumbnails?.levels.size
    ? visible.map((m, i) => {
        if (!thumbnails.levels.has(i) || !Array.isArray(m.content)) return m
        return omitImages(m, 'thumbnail', rules.caps)
      })
    : visible
  const scoped = projectAudio(retained, rules.caps)
  const projected = projectVisibleReads(
    projectNativeLoads(
      attachLoadedTools(projectLoadResults(scoped), rules.definitions),
      rules.nativeDeferred,
    ),
    rules.caps.image !== false,
  )
  return { projected, messages: replayReasoning(projected, rules.replay, rules.envelope) }
}

/**
 * `outcome.data.images` 中的图片：工具返回的 base64，或写入账本之后的正文库引用（`@qywork/store` 的 `tool-images.ts`）。
 *
 * 类型是数组而不是单张：MCP 工具一次调用可返回多张图片，只取第一张会丢弃其余图片且没有提示。
 * `read_file` 读取一个文件时返回单元素数组。
 */
export function imagesOf(
  data: Record<string, unknown> | undefined,
): { mime: string; source: ImageSource }[] {
  const raw = data?.images
  if (!Array.isArray(raw)) return []
  const out: { mime: string; source: ImageSource }[] = []
  for (const item of raw) {
    if (isStoredToolImage(item)) {
      out.push({
        mime: item.mime,
        source: {
          kind: 'resource',
          resourceId: item.resourceId,
          ...(item.contentHash ? { contentHash: item.contentHash } : {}),
          bytes: item.bytes,
          size: item.size ?? null,
        },
      })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const { data: bytes, mime } = item as { data?: unknown; mime?: unknown }
    if (typeof bytes === 'string' && bytes) {
      out.push({
        mime: typeof mime === 'string' ? mime : 'image/png',
        source: { kind: 'base64', data: bytes },
      })
    }
  }
  return out
}

/**
 * 写入信封的 `result`。
 *
 * 必须移除图像字节：信封是一段 JSON 文本，保留 `images` 会使同一份
 * base64 在请求体中出现两次，一次在图像块中，一次在信封文本中；后者对模型
 * 没有用处（模型无法解读 base64 文本），只会按 token 计费。
 * 附带文本块（`texts`）同样移除：标记必须独立成块，写入信封的 JSON 字符串时网关无法整块替换。
 */
export function envelopeResult(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!data || !('images' in data || 'videos' in data || 'audios' in data || 'texts' in data))
    return data
  const { images: _bytes, videos: _paths, audios: _audio, texts: _texts, ...rest } = data
  return Object.keys(rest).length ? rest : undefined
}

/**
 * 本轮请求体超限后的媒体缩减级别。
 * `recompress`：全部未标记缩略图的图片按原尺寸重新压缩；`thumbnail`：已答复的图片缩小为缩略图，上限为 `budget` 字节。
 */
export type MediaRecovery = NonNullable<ProviderRequestConfiguration['mediaRecovery']>

/**
 * 本轮请求的媒体发送能力：模型是否接受图片与原生视频，适配器是否接受本地路径、能否将大文件上传后
 * 以地址发送。由 `AgentLoop` 按当前适配器计算一次，媒体字节估算与发送前物化使用同一份结果。
 */
export interface InputMediaCapabilities {
  deferredInputs?: ReadonlySet<MediaSource | string>
  /** 本轮超限后设置或沿用同一会话、同一路线已接受的级别。 */
  mediaRecovery?: MediaRecovery
  image: boolean | null
  /** 接口拒绝了包含图片的请求（`RunState.imagesRejected`）。为 true 时 `image` 同为 false，替换说明不同。 */
  imageRejected?: true
  /** 本轮原生视频的规则与发送范围（`RunState.density` 的 `video`）；null 表示不原生发送。 */
  video: VideoRule | null
  /** 接口拒绝了包含视频的请求（`RunState.videosRejected`）。为 true 时 `video` 为 null，替换说明不同。 */
  videoRejected?: true
  audio?: AudioRule | null
  audioRejected?: true
  mediaPaths?: boolean
  /** 本地路径媒体超过该字节数时由适配器上传，请求中只带地址；缺失表示一律内联。 */
  mediaUploadAbove?: number
}

/**
 * 本轮的媒体发送方式。媒体字节估算与发送前物化必须使用同一份，否则两处对同一段视频算出不同的字节数。
 *
 * 确认拒绝后，仅在本轮剩余请求中停止发送对应媒体，包括历史中的同类内容。
 */
export function mediaCapabilitiesOf(
  adapter: Pick<LlmAdapter, 'spec' | 'transmits'>,
  run: {
    density: TokenDensity
    imagesRejected?: boolean
    videosRejected?: boolean
    audioRejected?: boolean
    mediaRecovery?: MediaRecovery | undefined
    deferredInputs?: ReadonlySet<MediaSource | string>
  },
): InputMediaCapabilities {
  const upload = adapter.transmits.mediaUploadAbove
  return {
    image: run.imagesRejected ? false : adapter.spec.vision,
    ...(run.deferredInputs?.size ? { deferredInputs: run.deferredInputs } : {}),
    ...(run.mediaRecovery !== undefined ? { mediaRecovery: run.mediaRecovery } : {}),
    ...(run.imagesRejected ? { imageRejected: true as const } : {}),
    video: run.density.video,
    audio:
      adapter.spec.audio && adapter.transmits.audio && !run.audioRejected
        ? (run.density.audio ?? null)
        : null,
    ...(run.audioRejected ? { audioRejected: true as const } : {}),
    ...(run.videosRejected ? { videoRejected: true as const } : {}),
    mediaPaths: adapter.transmits.mediaPaths === true,
    ...(upload !== undefined ? { mediaUploadAbove: upload } : {}),
  }
}

/** 独立音频的投递判定。读取工具和附件物化共用限制与后续指引。 */
export function audioCause(
  meta: AudioMeta | null,
  mime: string,
  rule: AudioRule | null | undefined,
  rejected = false,
): string | null {
  if (mime === 'audio/pcm') return '裸 PCM 未提供采样率，请先确认采样率与声道等参数并转换为 WAV'
  if (!rule)
    return `${rejected ? '接口拒绝音频输入' : '当前模型或接口不接受音频输入'}，请在本地转写或请用户提供文字稿`
  if (!meta || !meta.bytes) return '文件为空或已不存在，请核对路径'
  const cause = audioOutOfRange(meta, mime, rule)
  if (cause === 'format') return '音频格式不受支持，请先转换为 WAV 或 MP3'
  if (cause === 'long') return `时长超过 ${rule.maxSeconds / 60} 分钟，请先分段再用 read_file 读取`
  if (cause === 'bytes')
    return `音频 data URL 超过 ${rule.maxDataUrlBytes / 1024 / 1024} MiB，请压缩或分段后再用 read_file 读取`
  return null
}

type AudioBlock = Extract<ContentBlock, { type: 'audio' }>
function audioMetadata(b: AudioBlock): AudioMeta | null {
  const s = b.source
  if (s.kind === 'path') return b.meta ?? null
  if (s.kind === 'url') return null
  if (!media) return null
  const bytes = s.kind === 'resource' ? s.bytes : media.decodedLength(s.data)
  return { bytes, seconds: b.meta?.seconds ?? null }
}

/** 先保留最近消息中的音频，同一条内按原顺序分配。先投影再估算，实际读取文件前再次核对。 */
function projectAudio(messages: WireMessage[], caps: InputMediaCapabilities): WireMessage[] {
  let room = caps.audio?.maxDecodedBytes ?? 0
  let out = messages
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    // 视频音轨属于视频读取结果，不占独立录音的配额。
    if (m.videoReplay || !Array.isArray(m.content) || !m.content.some((b) => b.type === 'audio'))
      continue
    const content = m.content.map((b): ContentBlock => {
      if (b.type !== 'audio') return b
      const path = b.source.kind === 'path' ? b.source.path : ''
      const meta = caps.audio ? audioMetadata(b) : null
      const cause = audioCause(
        meta,
        path && mimeOf(path) === 'audio/pcm' ? 'audio/pcm' : b.mimeType,
        caps.audio,
        caps.audioRejected,
      )
      if (!cause && meta && meta.bytes <= room) {
        room -= meta.bytes
        return { ...b, meta }
      }
      const why =
        cause ??
        `音频经 base64 解码后合计超过 ${caps.audio!.maxDecodedBytes / 1024 / 1024} MiB，请分批读取`
      return { type: 'text', text: `［音频${path ? ` ${path}` : ''}：未发送音频内容，${why}］` }
    })
    if (out === messages) out = messages.slice()
    out[i] = { ...m, content }
  }
  return out
}

/**
 * 将 path 与 resource 形态的媒体块转换为临时 base64，提供给适配器。标记为缩略图的图片转换为缩略图字节；
 * 已替换为说明的媒体不读取。
 *
 * 只生成副本，不得修改原对象。原地修改会同时造成两个错误：
 *
 * - 重试循环中 `req = { ...req, signal }` 是浅拷贝，复用同一个 `messages` 数组，
 *   而 `payloadHash` 在每次尝试发出之前已写入账本。原地修改后，第二次尝试会对同一份
 *   内容算出不同的哈希，而该字段的用途是识别同一份内容的重复发送。
 * - `req.messages` 的元素与 `transcript` 是同一批对象，原地修改会使 base64 在
 *   整个 run 期间常驻内存。
 *
 * 仅视频可将路径传给适配器。工具图片在消息中是正文库引用，经 `sink` 读取；
 * 附件图片由 `runtime` 的 `withAttachments` 编码为字节。
 *
 * 图片按模型能力裁决；视频按本轮的原生发送范围（`runDensity`），发送方式按 `videoDelivery`。
 *
 * 文件不存在或能力不支持时替换为文本说明，不使整轮静默丢失媒体。超出原生发送范围的视频（时长超出模型规格，
 * 或不能上传又超过内联上限）替换为写明原因、指向 `read_file` 抽帧的说明。其余上限由实际 Provider 协议裁决。
 */
export async function materialize(
  req: ChatRequest,
  capabilities: InputMediaCapabilities,
  sink: SinkPort | null,
  resolveMedia?: MediaPathPort | null,
  files?: AsyncDisposableStack,
): Promise<ChatRequest> {
  if (!req.messages.some((m) => typeof m.content !== 'string')) return req
  const messages = await Promise.all(
    projectAudio(req.messages, capabilities).map(async (m) => {
      if (typeof m.content === 'string') return m
      const blocks = await Promise.all(
        m.content.map(async (b) => {
          const loaded = await loadBlock(
            b,
            capabilities,
            sink,
            resolveMedia,
            files,
            !!m.videoReplay,
          )
          return capabilities.mediaRecovery !== undefined ? recompressLoaded(b, loaded) : loaded
        }),
      )
      return { ...m, content: blocks }
    }),
  )
  return { ...req, messages }
}

/** 仅准备恢复请求中的图片，音视频仍在发送时读取。逐张处理，避免同时展开全部原图。 */
export async function prepareImages(
  req: ChatRequest,
  caps: InputMediaCapabilities,
  sink: SinkPort | null,
  resolveMedia: MediaPathPort | null,
): Promise<ChatRequest> {
  if (caps.image === false) return req
  const messages: WireMessage[] = []
  const missing: { content: ContentBlock[]; index: number; block: ImageBlock; video: boolean }[] =
    []
  // 先取出本次请求能复用的图片，再编码其余图片。即使整批超出缓存容量，也不会沿读取顺序逐张淘汰尚未使用的结果。
  for (const m of req.messages) {
    if (!Array.isArray(m.content) || !m.content.some((b) => b.type === 'image')) {
      messages.push(m)
      continue
    }
    const content = m.content.slice()
    for (const [index, block] of content.entries()) {
      if (block.type !== 'image') continue
      req.signal?.throwIfAborted()
      const hit = cachedResourceImage(block, sink)
      if (hit) content[index] = hit
      else missing.push({ content, index, block, video: !!m.videoReplay })
    }
    messages.push({ ...m, content, ...(m.videoReplay ? { videoReplayReduced: true } : {}) })
  }
  for (const { content, index, block, video } of missing) {
    const loaded = await loadBlock(block, caps, sink, resolveMedia, undefined, video)
    // 缺失的资源不计为压缩节省，交由原有发送路径报告。
    if (loaded.type === 'image') content[index] = await recompressLoaded(block, loaded)
    req.signal?.throwIfAborted()
  }
  return { ...req, messages }
}

/** 校验正文仍存在且长度一致，不以历史记录中的哈希代替正文库查询。 */
function cachedResourceImage(block: ImageBlock, sink: SinkPort | null): ImageBlock | undefined {
  if (block.source.kind !== 'resource') return
  const meta = sink?.stat(block.source.resourceId)
  if (!meta?.contentHash || meta.sizeBytes !== block.source.bytes) return
  const hit = media?.cachedImage(meta.contentHash, block.mimeType, !!block.thumbnail)
  if (!hit) return
  if (!block.thumbnail && hit.data.length === base64BytesOf(meta.sizeBytes)) {
    return { ...block, source: { kind: 'base64', data: hit.data } }
  }
  return encodedBlock(hit)
}

function encodedBlock(image: { data: string; mime: string }): ImageBlock {
  return { type: 'image', mimeType: image.mime, source: { kind: 'base64', data: image.data } }
}

/** 恢复时未标记缩略图的图片按原尺寸重新压缩，无法解码时保留原图。 */
async function recompressLoaded(
  original: ContentBlock,
  loaded: ContentBlock,
): Promise<ContentBlock> {
  if (original.type !== 'image' || original.thumbnail) return loaded
  if (loaded.type !== 'image' || loaded.source.kind !== 'base64') return loaded
  const reduced = await media?.recompressedOf(media.decode(loaded.source.data), loaded.mimeType)
  if (!reduced || reduced.data.length >= loaded.source.data.length) return loaded
  return encodedBlock(reduced)
}

async function loadBlock(
  b: ContentBlock,
  capabilities: InputMediaCapabilities,
  sink: SinkPort | null,
  resolveMedia?: MediaPathPort | null,
  files?: AsyncDisposableStack,
  videoFrame = false,
): Promise<ContentBlock> {
  if (b.type === 'text') return b
  const label = b.type === 'image' ? '图片' : b.type === 'audio' ? '音频' : '视频'
  const where = b.source.kind === 'path' ? `${label} ${b.source.path}` : label
  const note = (why: string): ContentBlock => ({ type: 'text', text: `［${where}：${why}］` })

  // 接口拒绝本轮请求不表示模型不支持图片。
  if (b.type === 'image' && capabilities.imageRejected) {
    return note('本轮含图请求被拒绝，此图片未发送')
  }
  /*
   * 模型不接受图片：替换为文本说明，不发送图像块。
   *
   * 判据只识别 `false`：`null` 表示厂商规格页未注明，照常发送（约定见
   * `ModelSpec.vision`）。缺少该分支时，带图片的会话切换到纯文本模型后每一轮都被
   * 端点以 400 拒绝，且手动删除图片无法修复历史中已有的图片。
   */
  if (b.type === 'image' && capabilities.image === false) {
    return note('当前模型不接受图片输入，此图片未发送')
  }
  /*
   * 模型不接受原生视频：接受图片且有路径时，说明中指向 `read_file`，它按时间抽帧并返回图片。
   * 用户附件的视频同样经由此分支，不另建抽帧实现：附件与工具读取的视频由同一个入口转换为帧。
   */
  if (
    b.type === 'video' &&
    capabilities.video &&
    'referenceTokens' in capabilities.video &&
    (!capabilities.mediaPaths || b.source.kind !== 'path')
  ) {
    return note('客户端视频引用需要本地文件路径，未发送视频，请用 read_file 读取本地文件')
  }
  if (b.type === 'video' && !capabilities.video) {
    const next =
      b.source.kind === 'path' && capabilities.image !== false ? `；${VIDEO_FRAMES_HINT}` : ''
    return note(
      capabilities.videoRejected
        ? `接口拒绝视频输入，此视频未发送${next}`
        : `当前模型或接口不接受原生视频输入，此视频未发送${next}`,
    )
  }

  // 独立宿主只从本会话的正文库取工具图片，不读取本机路径或访问外部地址。
  if (!media && b.type === 'image' && capabilities.image === true) {
    const source = b.source
    if (source.kind === 'base64') return b
    if (source.kind === 'resource') {
      const info = sink?.stat(source.resourceId)
      if (
        !info ||
        info.sizeBytes !== source.bytes ||
        info.mimeType !== b.mimeType ||
        (source.contentHash && source.contentHash !== info.contentHash)
      ) {
        return note('正文缺失或版本不符，此图片未发送')
      }
      const body = await sourceBytes(source, sink)
      if (!body) return note('正文不完整，此图片未发送')
      return encodedBlock({ data: body.toBase64(), mime: b.mimeType })
    }
  }
  if (!media) return note('当前执行端不支持媒体输入，未发送')
  const { stat, relative, videoMetaOf, open, imageDecodable, thumbnailOf } = media
  // 历史工具图片按读取时保存的字节检查，不用当前路径替换。原生视频帧与音轨按采样协议成组回放。
  if (b.type === 'image' && (b.thumbnail || b.source.kind === 'resource')) {
    const original = await sourceBytes(b.source, sink)
    if (!original) return note('已不存在')
    if (!videoFrame && !(await imageDecodable(original)))
      return note('图片不完整或无法解码，未发送')
    const thumb = b.thumbnail ? await thumbnailOf(original, b.mimeType) : null
    return encodedBlock(thumb ?? { data: media.encode(original), mime: b.mimeType })
  }
  if (b.source.kind === 'resource') {
    const body = await sourceBytes(b.source, sink)
    if (!body) return note('已不存在')
    return { ...b, source: { kind: 'base64', data: media.encode(body) } }
  }
  if (b.source.kind !== 'path') return b
  const original = b.source.path
  let path = original
  let version = b.source.version
  const changed = () => note('文件已变化或无权读取，请用 read_file 重新读取')
  const check = async (scope?: AsyncDisposableStack) => {
    const allowed = await resolveMedia?.(original, scope, version).catch(() => null)
    if (!allowed) return false
    if (typeof allowed !== 'string') {
      // 宿主已核对原件版本。适配器只读本次请求的副本，复查时仍须重新取得原件访问权。
      path = allowed.local
      const info = await stat(path).catch(() => null)
      if (!info?.isFile()) return false
      version = mediaFileVersion(info)
      return true
    }
    if (relative(original, allowed)) return false
    if (!version) return true
    const info = await stat(path).catch(() => null)
    return !!info?.isFile() && mediaFileVersion(info) === version
  }
  const guarded = !!version || (!!resolveMedia && b.type !== 'image')
  if (guarded && !(await check(files))) return changed()

  if (b.type === 'video') {
    const meta = version ? b.meta : videoMetaOf(path)
    if (!meta) return note('已不存在')
    const range = capabilities.video?.accepts
    const cause = range ? videoRangeCause(meta, range) : null
    if (cause) {
      const next = capabilities.image !== false ? `；${VIDEO_FRAMES_HINT}` : ''
      return note(`${cause}，未直接发送${next}`)
    }
  } else {
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) return note('已不存在')
  }
  if (b.type === 'video' && capabilities.mediaPaths) {
    if (guarded && !version && capabilities.video && 'referenceTokens' in capabilities.video) {
      const info = await stat(path).catch(() => null)
      if (!info?.isFile()) return changed()
      version = mediaFileVersion(info)
      return { ...b, source: { ...b.source, version, check } }
    }
    return guarded
      ? {
          ...b,
          source: { ...b.source, path, ...(version ? { version } : {}), check: () => check() },
        }
      : b
  }
  const file = await open(path, 'r').catch(() => null)
  if (!file) return note('读取失败')
  try {
    const info = await file.stat()
    if (!info.isFile() || (version && mediaFileVersion(info) !== version)) return changed()
    if (b.type === 'audio' && b.meta?.bytes !== info.size) return changed()
    const bytes = await file.readFile()
    if (
      bytes.length !== info.size ||
      mediaFileVersion(await file.stat()) !== mediaFileVersion(info)
    )
      return changed()
    return { ...b, source: { kind: 'base64', data: bytes.toString('base64') } }
  } catch {
    return note('读取失败')
  } finally {
    await file.close()
  }
}

/** 媒体块的原始字节。正文库中已不存在、长度与记录不符或文件无法读取时返回 null。 */
async function sourceBytes(source: ImageSource, sink: SinkPort | null): Promise<Uint8Array | null> {
  if (source.kind === 'resource') {
    const body = sink?.read(source.resourceId, 0, source.bytes) ?? null
    return body?.byteLength === source.bytes ? body : null
  }
  if (!media) return null
  if (source.kind === 'base64') return media.decode(source.data)
  if (source.kind === 'path') return media.readFile(source.path).catch(() => null)
  return null
}
