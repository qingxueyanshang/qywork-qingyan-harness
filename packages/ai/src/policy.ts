/**
 * 由 `ModelSpec` 派生的上下文与协议策略。
 *
 * 全部结论仅从 `ModelSpec` 的协议与规格字段计算，不按厂商标识或模型名称前缀分支：
 * 第三方自定义名称与云端编号均经由同一条规则生效。
 *
 * 不修改 `spec.contextWindow`：硬窗口与容量溢出恢复继续以模型规格为准。
 */

import { type ModelSpec, type ReasoningReplay, reasoningReplay } from './catalog.ts'
import { sendsStrict, strictify } from './providers/openai-compat.ts'
import {
  estimateMessages,
  estimateText,
  TEXT_FEATURES,
  type TokenDensity,
  textFeatures,
} from './tokens.ts'
import type { ChatRequest, TextFeatureCounts, ToolSchema } from './types.ts'

/** Anthropic Messages 协议显式 `ephemeral` 缓存断点的默认短有效期（5 分钟）。 */
const ANTHROPIC_DEFAULT_CACHE_TTL_MS = 300_000

export interface ModelContextPolicy {
  /**
   * 首个输入或输出单价高于基础档的阶梯阈值（token），取自 `spec.longContext` 中
   * `thresholdTokens > 0` 且 `input > pricing.input || output > pricing.output` 的最小档；
   * 无此类阶梯价时为 null（忽略 `thresholdTokens === 0` 的纯输出双轴档）。
   */
  readonly priceCliffTokens: number | null
  readonly cache: {
    /** 协议是否使用显式 `cache_control` 断点（`anthropic_messages` 为 true，其余为 false）。 */
    readonly explicitBreakpoints: boolean
    /** 缓存写入是否收取高于标准输入价的附加费（`cacheWrite5m > input`）。 */
    readonly hasWriteSurcharge: boolean
    readonly minCacheablePrefix: number
    readonly routing: ModelSpec['cacheRouting']
    /** 默认短缓存有效期（毫秒），用于冷边界裁剪判定；有 1 小时写入记录时由调用方升档至 3_600_000。 */
    readonly defaultTtlMs: number | null
  }
  readonly reasoning: {
    /** 复用 `reasoningReplay(spec)` 的唯一真源。 */
    readonly replay: ReasoningReplay
    /**
     * 在压缩重建或已确认缓存失效的边界上，是否可安全移除已完结历史用户轮次的推理内容：
     * - `anthropic_messages`（原生思考块）且非全局保留协议：true（当前活动用户轮工具链必须保留）
     * - `deepseek_preserved`（含 DeepSeek Responses 的 `reasoning_text`）：true（同上）
     * - `qwen_preserved` / `glm_preserved` / `preserved` / `google_signatures` / `encrypted_content`：false
     */
    readonly prunableOnRebuild: boolean
  }
  readonly schema: {
    /** 实际发送的工具 schema 形态（与 `applyTransportCapabilities` 口径一致）。 */
    readonly mode: ModelSpec['chatToolSchema']
  }
}

export type EstimationSpec = Pick<
  ModelSpec,
  'provider' | 'chatToolSchema' | 'density' | 'leadingDeveloperMessage'
>

/** 部分 Responses 端点会在 instructions 缺失或为空时补入数千个未缓存的指令 token。 */
export function developerInstructionHint(
  system: ChatRequest['system'],
  spec?: Pick<ModelSpec, 'leadingDeveloperMessage'>,
): string {
  return spec?.leadingDeveloperMessage && system.some((b) => b.text)
    ? '遵循开发者消息中的指令。'
    : ''
}

/** 系统正文只计一次；前置时另计顶层短指令，不计入历史消息。 */
export function estimateSystemTokens(
  system: ChatRequest['system'],
  density: TokenDensity,
  spec?: Pick<ModelSpec, 'leadingDeveloperMessage'>,
): number {
  const hint = developerInstructionHint(system, spec)
  const tokens = system.reduce((n, b) => n + estimateText(b.text, density), 0)
  return hint ? tokens + estimateText(hint, density) : tokens
}

/** 首个触发更高输入或输出单价的提示词阈值；直接读取覆盖后的 `spec.longContext`。 */
function findPriceCliff(spec: ModelSpec): number | null {
  const tiers = spec.longContext
  if (!tiers?.length) return null
  const baseInput = spec.pricing.input
  const baseOutput = spec.pricing.output
  let min: number | null = null
  for (const tier of tiers) {
    if (tier.thresholdTokens <= 0) continue
    const inputRises = baseInput !== null && tier.input > baseInput
    const outputRises = baseOutput !== null && tier.output > baseOutput
    if (!inputRises && !outputRises) continue
    if (min === null || tier.thresholdTokens < min) min = tier.thresholdTokens
  }
  return min
}

/** 实际发送的工具 schema 形态：Anthropic 与 Gemini 原生适配器恒为 `native`。 */
function effectiveToolSchemaMode(
  spec: Pick<ModelSpec, 'provider' | 'chatToolSchema'>,
): ModelSpec['chatToolSchema'] {
  return spec.provider === 'anthropic_messages' || spec.provider === 'gemini_generate_content'
    ? 'native'
    : spec.chatToolSchema
}

/** 判定重建或冷边界上是否可移除已完结历史用户轮次的推理内容。 */
function isReasoningPrunableOnRebuild(spec: ModelSpec, replay: ReasoningReplay): boolean {
  if (replay.signatures) return false
  if (spec.provider === 'openai_responses' && spec.reasoningEcho === 'encrypted_content') {
    return false
  }
  if (spec.chatReasoningProtocol === 'deepseek_preserved') {
    return replay.text !== 'none' || replay.opaque
  }
  if (spec.provider === 'anthropic_messages') {
    return spec.chatReasoningProtocol === 'standard'
  }
  return false
}

export function modelContextPolicy(spec: ModelSpec): ModelContextPolicy {
  const priceCliffTokens = findPriceCliff(spec)
  const explicitBreakpoints = spec.provider === 'anthropic_messages'
  const hasWriteSurcharge =
    spec.pricing.input !== null &&
    spec.pricing.cacheWrite5m !== null &&
    spec.pricing.cacheWrite5m > spec.pricing.input
  const replay = reasoningReplay(spec)

  return {
    priceCliffTokens,
    cache: {
      explicitBreakpoints,
      hasWriteSurcharge,
      minCacheablePrefix: spec.minCacheablePrefix,
      routing: spec.cacheRouting,
      defaultTtlMs: explicitBreakpoints ? ANTHROPIC_DEFAULT_CACHE_TTL_MS : null,
    },
    reasoning: {
      replay,
      prunableOnRebuild: isReasoningPrunableOnRebuild(spec, replay),
    },
    schema: {
      mode: effectiveToolSchemaMode(spec),
    },
  }
}

type WireToolVariant =
  | 'anthropic_messages'
  | 'gemini_generate_content'
  | 'openai_responses:native'
  | 'openai_responses:openai_strict'
  | 'openai_chat_completions:native'
  | 'openai_chat_completions:openai_strict'

interface CachedWireFeatures {
  length: number
  features: TextFeatureCounts | null
}

/**
 * 按工具数组引用与协议形态缓存序列化后的词法特征计数。
 *
 * 同一会话内工具表跨轮稳定，缓存避免每轮重复执行 `strictify`、JSON 序列化与词法扫描；
 * 附带数组长度校验以在调用方原地增删元素时失效。
 */
const schemaFeaturesCache = new WeakMap<
  readonly ToolSchema[],
  Partial<Record<WireToolVariant, CachedWireFeatures>>
>()

function wireVariantOf(spec: Pick<ModelSpec, 'provider' | 'chatToolSchema'>): WireToolVariant {
  if (spec.provider === 'anthropic_messages') return 'anthropic_messages'
  if (spec.provider === 'gemini_generate_content') return 'gemini_generate_content'
  const mode = effectiveToolSchemaMode(spec)
  return `${spec.provider}:${mode}`
}

export function wireToolsForVariant(
  tools: readonly ToolSchema[],
  variant: WireToolVariant,
): Record<string, unknown>[] {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (variant === 'anthropic_messages') {
    return sorted.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }))
  }
  if (variant === 'gemini_generate_content') {
    return sorted.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parameters,
    }))
  }
  const mode: ModelSpec['chatToolSchema'] = variant.endsWith(':openai_strict')
    ? 'openai_strict'
    : 'native'
  if (variant.startsWith('openai_responses:')) {
    // Responses 省略 strict 时服务端可能按严格模式校验并拒绝含可选属性的定义；非严格工具统一显式声明 strict: false。
    return sorted.map((t) => {
      const strict = sendsStrict(t, mode)
      return {
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: strict ? strictify(t.parameters) : t.parameters,
        strict,
      }
    })
  }
  return sorted.map((t) => {
    const strict = sendsStrict(t, mode)
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: strict ? strictify(t.parameters) : t.parameters,
        ...(strict ? { strict: true } : {}),
      },
    }
  })
}

function schemaFeatures(
  tools: readonly ToolSchema[],
  variant: WireToolVariant,
): TextFeatureCounts | null {
  let byVariant = schemaFeaturesCache.get(tools)
  const cached = byVariant?.[variant]
  if (cached && cached.length === tools.length) return cached.features
  let features: TextFeatureCounts | null = null
  try {
    // Anthropic 的 defer_loading 工具不进入初始上下文，按实际初始可见的工具计数；
    // 加载后的 tool_reference 展开另由消息上的 `_toolReferenceTokens` 计入。
    const visible = variant === 'anthropic_messages' ? tools.filter((t) => !t.deferLoading) : tools
    const json = JSON.stringify(wireToolsForVariant(visible, variant))
    features = json ? textFeatures(json) : null
  } catch {
    // 循环引用等情形返回 null，由上层按 0 处理，估算失败不应中断请求。
    features = null
  }
  if (!byVariant) {
    byVariant = {}
    schemaFeaturesCache.set(tools, byVariant)
  }
  byVariant[variant] = { length: tools.length, features }
  return features
}

function weighFeatures(features: TextFeatureCounts, d: TokenDensity): number {
  let total = 0
  for (const k of TEXT_FEATURES) total += features[k] * d[k]
  return Math.ceil(total)
}

/**
 * 按协议实际发送形态估算工具定义占用：计入 `openai_strict` 转换、Chat `function` 包装层及各协议键名。
 * 与 `estimateSchemas` 保持向后兼容，供需要协议感知精度的调用方选用。
 */
export function estimateSchemasForSpec(tools: readonly ToolSchema[], spec: EstimationSpec): number {
  if (tools.length === 0) return 0
  const features = schemaFeatures(tools, wireVariantOf(spec))
  return features ? weighFeatures(features, spec.density) : 0
}

/** 整个请求的协议感知估算：系统提示词 + 协议形态工具定义 + 全部消息。 */
export function estimateRequestForSpec(req: ChatRequest, spec: EstimationSpec): number {
  const system = estimateSystemTokens(req.system, spec.density, spec)
  return (
    system + estimateSchemasForSpec(req.tools, spec) + estimateMessages(req.messages, spec.density)
  )
}
