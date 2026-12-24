/**
 * 模型目录与计价。
 *
 * 本目录是**内置基线**，不是白名单：用户在设置中填写的任意 model id 均可运行（BYOK 自定义
 * 接口为必备能力）。目录提供模型能力、计价、请求参数约束与官方端点。
 * 未知模型使用保守参数，需要用户指定端点。
 *
 * 口径来源：Anthropic 官方文档（2026-09-02 快照）。改动前先核对，不要凭记忆填写。
 */

import type {
  CacheRouting,
  Currency,
  EffortLevel,
  ProviderKind,
  ReasoningEcho,
  ThinkingMode,
  ToolSchemaMode,
} from '@qywork/core'
import { ANY_VIDEO, DEFAULT_DENSITY, type TokenDensity } from './tokens.ts'
import type { TransportCapabilities } from './types.ts'

/**
 * 每百万 token 的单价。
 *
 * **币种是价目的一部分。** 阿里、月之暗面、智谱等厂商的官网按人民币标价，
 * 把 ¥6 当作 $6 会使账面相差约七倍。因此价目携带 `currency`，由消费方决定如何显示、
 * 是否合计，不在此处换算为没有出处的美元金额。
 */
export interface Pricing {
  /** null = 未公布按 token 单价，不代表免费。 */
  input: number | null
  output: number | null
  /** 省略即 `'USD'`，美元价目无需逐条填写。 */
  currency?: Currency
  /** 缓存读取，通常是 input 的 0.1 倍。 */
  cacheRead: number | null
  /** 缓存写入（5 分钟 TTL），通常是 input 的 1.25 倍。 */
  cacheWrite5m: number | null
  /** 缓存写入（1 小时 TTL），通常是 input 的 2 倍。 */
  cacheWrite1h: number | null
  /** 订阅或单价可用范围，随模型库价目显示。 */
  note?: string
}

/** 历史思考内容的回放规则；自定义模型覆盖与内置目录共用。 */
export const CHAT_REASONING_PROTOCOLS = [
  'standard',
  'preserved',
  'qwen_preserved',
  'glm_preserved',
  'deepseek_preserved',
  'google_signatures',
] as const
export type ChatReasoningProtocol = (typeof CHAT_REASONING_PROTOCOLS)[number]

export interface ModelSpec {
  id: string
  displayName: string
  /** 拉取与手动添加时用于预选对应型号的版本名称，不作为请求编号。 */
  versionNames?: readonly string[]
  /** **协议**，不是厂商。见 `Vendor` 上的注释。 */
  provider: ProviderKind
  /**
   * 厂商 id（`VENDORS` 中的条目）。`null` 表示未收录，来自用户自建端点。
   *
   * 逐条显式填写，不按 id 前缀推断（CLAUDE.md B1）：任何从名称推断行为
   * 的做法都须先考虑反例，而第三方接口的模型名可以是任意字符串。
   */
  vendor: string | null
  contextWindow: number
  /**
   * 该模型 tokenizer 的 token 密度。三档的标定方法与边界见 `tokens.ts` 的 `TokenDensity`。
   *
   * **必填，不设默认值。** 新增模型时若未实测，显式填写 `DEFAULT_DENSITY`：
   * 该档为上界，读数偏高但不会低估。改为可选字段会导致遗漏，
   * 遗漏时该模型的读数改按其他密度估算，且不报错。
   */
  density: TokenDensity
  /** 换入此型号时，已在云端指定协议下实测的首笔输入差额。只供面板估算，不参与发送、压缩或计费。 */
  cloudSwitchInput?: {
    protocol: ProviderKind
    fixedTokens?: number
    toolScale?: number
    /** single、parallel 按调用计，parallelBatch 只按包含多个调用的历史消息计。 */
    historyCall?: { single: number; parallel: number; parallelBatch?: number }
    /** 历史调用参数按估算值的倍数计；工具结果正文的每个数字、每段连续标点另计的 token。 */
    historyText?: { argumentScale: number; resultDigit: number; resultPunctRun: number }
  }
  /**
   * 模型单次输出的 token 上限。**`null` 表示未实测，不申报。**
   *
   * `null` 与「上限为某个较小数值」含义不同，不得合并（与 `catalogued` 同理）：
   * 在此填写臆测的数值，模型的长输出会被静默截断在该数值处，界面只显示
   * `stop_reason: max_tokens`。OpenAI 系协议下 `null` 表示不发送该字段，
   * 由端点使用自身默认值；Anthropic 协议要求该字段，见 `anthropic.ts` 的后备取值。
   */
  maxOutputTokens: number | null
  /**
   * 是否接受图片输入。**三态**，与 `maxOutputTokens` 惯例相同：
   * `null` 表示厂商规格页未注明且未实测，**不表示「不支持」**。
   *
   * **门控只拦截 `false`。** `null` 一律放行：第三方接口的模型名是任意字符串，
   * 目录无法识别，依据不确定的数据拦截请求的代价高于放行：拦截后界面只显示
   * 「图片无法发送」，无法追溯到此处。判定有误时在模型库的对应字段覆盖（`SpecOverride`）。
   *
   * 逐条按厂商规格页填写，**不按 id 前缀推断**（与 `vendor` 同理）：
   * `qwen3.7-max` 基础版只接受文本，而其快照版接受图片，无法从名称区分。
   *
   * 消费方有三处：模型库的对应列、输入框的图片附件入口、`agent` 装配请求时的后备处理
   * （为 `false` 时图像块替换为文本注记，历史中的图片与工具返回的图片同样替换）。
   */
  vision: boolean | null
  /** 只有官方协议与当前适配器都核实支持时才为 true。未知模型按 false 处理。 */
  video: boolean
  /** 独立音频输入能力，不包含视频音轨。 */
  audio?: boolean
  /**
   * 原生视频可接受的时长（秒），按厂商规格页填写，规格页未写明的按实测填写；省略表示没有依据，不限。
   * 超出范围的视频发送前改为由模型抽取关键帧（`agent` 的 `runDensity` 与 `videoDelivery`），不发出必然被拒的请求。
   */
  videoSeconds?: { min: number; max: number }
  pricing: Pricing
  thinking: ThinkingMode
  /**
   * 带 tool_calls 的历史是否回传推理原文。与 `thinking` 相互独立：DeepSeek 的
   * Responses 条目与 OpenAI 同为 `reasoning_effort`，`thinking` 描述的是 effort 的控制方式。
   */
  reasoningEcho: ReasoningEcho
  /**
   * Chat Completions 的历史思考协议。
   *
   * `standard`：只为带 tool_calls 的 assistant 消息回放 `reasoning_content`。
   * `preserved`：回放全部历史思考，不增加请求开关；Qwen / GLM 另需请求开关，
   * 否则请求体启用了保留思考，而历史投影仍会丢弃思考内容。
   * `google_signatures` 按原位置回传 Google 的工具调用与文本思考签名。
   */
  chatReasoningProtocol: ChatReasoningProtocol
  /**
   * OpenAI 兼容协议的工具参数 schema 规则（字段名沿用已有配置）。
   *
   * `openai_strict` 将可选属性改为「必填但可为 null」并发送 `strict:true`；
   * `native` 保留模型库注册时的原生 required/optional 结构。不能按
   * OpenAI-compatible 接口名统一选择：兼容基础字段不等于兼容 strict 采样规则。
   */
  chatToolSchema: ToolSchemaMode
  /**
   * Responses 输入接受 `additional_tools` 条目：工具定义可以放在对话中途，自该位置起可以调用。
   * 按需工具在工具表中只有桩定义，完整参数结构只以正文出现在加载回执中；声明后，加载回执之后另附带
   * 完整定义（`WireMessage.tools`），请求前缀不变。只为已实测接受该条目的型号声明。
   */
  additionalTools?: true
  /**
   * Anthropic 原生延迟工具加载：按需工具以 `defer_loading` 随请求发送，加载后由 `tool_reference`
   * 展开；模型侧的初始上下文不包含它们。只在 Anthropic Messages 协议上生效。
   */
  nativeToolDeferral?: true
  /**
   * Responses 将顶层 instructions 放在可缓存前缀之后的型号，改用 input 首条 developer 消息承载系统指令。
   * https://developers.openai.com/api/docs/guides/prompt-caching#how-prefix-matching-works
   */
  leadingDeveloperMessage?: true
  /**
   * 支持的 effort 档位。空数组=不支持 effort 参数。
   */
  effortLevels: EffortLevel[]
  /**
   * 省略 thinking 字段时是否仍然会思考。
   * Opus 5 / Sonnet 5 为 true。该值决定 maxOutputTokens 的预留：思考与正文
   * 共用同一个上限，按「不思考」调小 max_tokens 会使回答在中途被截断。
   */
  thinksByDefault: boolean
  /**
   * 系统提示词末尾是否附 Anthropic 官方的输出上限说明（`runtime/prompt.ts` 的 `outputLimitNote`）。
   * Claude 会先在思考中写出完整交付物，再在回复中重写一遍，单次输出因此接近 `maxOutputTokens`
   * 而被截断；该官方文本引导模型将思考用于决策。文本以 Claude 自称，只对 Claude 条目启用。
   */
  outputLimitNote?: true
  /**
   * 该模型在当前协议上将请求路由到同一缓存分片的方式。
   *
   * **它是「接口 × 模型」组合的属性，不是模型的属性。** 同一个模型在两个
   * 第三方接口上表现可能完全不同，因此内置值只是 seed，端点侧由配置中的对应字段覆盖
   * （`SpecOverride`），用户在模型库界面的对应字段中修改。
   *
   * **`qy probe` 不探测该项。** 探针只能发送几次请求观察是否命中，而在缓存路由不确定的链路上
   * 结果是随机的；将一次「可用」的探测结果写回目录，会把偶然结果固化为结论。
   *
   * **发送不等于命中。** 2026-08-19 在一个第三方接口上配对实测：
   * 同一时间窗内逐轮交替发送有键与无键请求各 12 轮，无键命中 5/12、有键 0/12，
   * 换一个时间窗结果相反。缓存路由本身不确定时，该字段无法保证命中：
   * 它只是协议规定的做法，不能解决未命中问题。
   *
   * `'none'` 表示**未测**，不表示不支持：未收录的模型一律取该值，
   * 不发送任何额外字段，自建端点因此不会收到无法识别的字段。
   */
  cacheRouting: CacheRouting
  /** 最小可缓存前缀（token）。低于此值时即使设置 cache_control 也不会缓存，且不报错。 */
  minCacheablePrefix: number
  /**
   * 分时段折扣。省略表示全天单一价格，绝大多数模型如此。
   *
   * **`pricing` 是基准价（高峰价），本字段只描述折扣时段。**
   * 存储两套完整价目会产生「修改了高峰价而未修改空闲价」的不一致，
   * 且两套数字看起来都正确。
   */
  offPeak?: OffPeakDiscount
  /**
   * 用量阶梯价，**按 `thresholdTokens` 升序排列**。省略表示不论请求大小均为同一价格。
   * 与 `offPeak` 相同，`pricing` 是标准价，本字段只描述换档条件。
   *
   * 使用数组而不是单档：阿里的两款 flash 模型分三档（≤32K / 32K–256K / 256K–1M），
   * 只保留一档就必须在「中间档记高」与「最长档记低」之间选择，
   * 两种选择都会静默记错金额。
   */
  longContext?: readonly LongContextTier[]
  /**
   * 该 spec 是否来自内置目录。
   *
   * 只有 `unknownModel()` 将其设为 `false`。**省略即视为已收录**，
   * 向目录添加模型时无需逐条填写 `catalogued: true`
   * （否则遗漏该字段的条目会被误报为未收录，误报会使用户忽略该提示）。
   *
   * 它区分「未测」与「不支持」，见 `unknownModel()` 上的注释与 ARCHITECTURE §27。
   */
  catalogued?: boolean
}

/** 厂商及各协议的官方端点。端点只作为 Base URL 留空时的默认值，不写入配置。 */
export interface Vendor {
  id: string
  displayName: string
  /** 未登记的协议需要显式配置端点。 */
  baseUrls: Partial<Record<ProviderKind, string>>
}

/*
 * 各 tokenizer 的实测系数（2026-10-27，方法见 `tokens.ts` 的 `TokenDensity`）。每档 30–33 段样本，
 * 留一交叉验证的中位偏差 1.9%–3.0%，90% 的样本在 14% 以内。测得相同系数的型号共用一档；
 * 未实测的型号使用 `DEFAULT_DENSITY`，GPT-6 系列例外（见 `GPT_6_DENSITY`）。不接受视频的档 `video` 为 null；
 * 视频规则按合成视频与生成的成片实测（GLM、Qwen Flash、Omni 各约 40 段），中位偏差 0.3% 以内，最大 1.1%（GLM），
 * 两档 Qwen 约 10%（恰好半秒的时长）。
 */

/** deepseek-flash 与 deepseek-v4-pro。 */
const DEEPSEEK_DENSITY: TokenDensity = {
  cjk: 0.686,
  rareCjk: 1.875,
  word: 0.286,
  letter: 0.053,
  caseBreak: 1.267,
  digit: 0.699,
  punctRun: 0.708,
  punct: 0.349,
  space: 0.383,
  other: 1.004,
  message: 1.41,
  image: { pixelsPerToken: 1620, minPixels: 267_000, maxPixels: 1_565_000, base: 19 },
  video: null,
}

/**
 * claude-opus-5-5。中文约为其他各家的 1.5 倍。
 * Sonnet 5.5 与 Haiku 5.5 共用此档：2026-12-10 同一批 7 组请求（文本、工具、图片）三款实报逐笔相同。
 */
const CLAUDE_5_5_DENSITY: TokenDensity = {
  cjk: 1.092,
  rareCjk: 2.102,
  word: 0.104,
  letter: 0.194,
  caseBreak: 3.292,
  digit: 1.264,
  punctRun: 0.384,
  punct: 0.595,
  space: 0.812,
  other: 1.29,
  message: 1.87,
  image: { pixelsPerToken: 770, minPixels: 0, maxPixels: 3_660_000, base: 18 },
  video: null,
}

/**
 * gpt-6-astra 与 gpt-6.1-sol 实测。GPT-6.2 与 GPT-6.3 Astra 沿用此档；实测发现某型号偏离此档时另建一档。
 */
const GPT_6_DENSITY: TokenDensity = {
  cjk: 0.778,
  rareCjk: 2.002,
  word: 0.321,
  letter: 0.059,
  caseBreak: 1.092,
  digit: 0.872,
  punctRun: 0.817,
  punct: 0.132,
  space: 0.388,
  other: 1.047,
  message: 4.42,
  image: { pixelsPerToken: 845, minPixels: 0, maxPixels: 8_555_000, base: 0 },
  video: null,
}

/**
 * Gemini 4 系列（含 Helium）共用此档。2026-11-28 经同一接口实测 35 项，Argon / Carbon / Neon 逐项读数相差不超过 0.4%。
 */
const GEMINI_4_ARGON_DENSITY: TokenDensity = {
  cjk: 0.715,
  rareCjk: 2.544,
  word: 0,
  letter: 0.131,
  caseBreak: 0.382,
  digit: 1.387,
  punctRun: 1.675,
  punct: 0.013,
  space: 0.347,
  other: 0.794,
  message: 4.38,
  image: { pixelsPerToken: 2530, minPixels: 796_000, maxPixels: 847_000, base: 1012 },
  video: null,
}

/** grok-4.5、grok-4.6 与 grok-4.7。 */
const GROK_4_DENSITY: TokenDensity = {
  cjk: 0.728,
  rareCjk: 1.651,
  word: 0.216,
  letter: 0.048,
  caseBreak: 1.121,
  digit: 0.996,
  punctRun: 0.667,
  punct: 0.436,
  space: 0.431,
  other: 0.86,
  message: 3.46,
  image: { pixelsPerToken: 1005, minPixels: 71_000, maxPixels: 2_392_000, base: 33 },
  video: null,
}

/** qwen3.8-flash。 */
const QWEN_3_8_FLASH_DENSITY: TokenDensity = {
  cjk: 0.669,
  rareCjk: 1.867,
  word: 0,
  letter: 0.132,
  caseBreak: 0.108,
  digit: 0.999,
  punctRun: 1.308,
  punct: 0.076,
  space: 0.279,
  other: 1.164,
  message: 6.32,
  image: { pixelsPerToken: 1030, minPixels: 0, maxPixels: 2_508_000, base: 2 },
  // 每秒一组（两帧合为一组），组数四舍五入；每组按 32 像素格取最近整数计，超过 640 × 32 × 32 像素时先等比缩小，
  // 720p 及以上均为 33 × 18 格；每组另有 8–11 的时间标记，取 10。
  // 7300 秒仍按时长线性增长，未见上限。
  video: {
    framesPerSecond: 1,
    maxFrames: Number.POSITIVE_INFINITY,
    frame: { patch: 32, rounding: 'round', maxPixels: 655_360, base: 10 },
    maxTotalPixels: Number.POSITIVE_INFINITY,
    base: 0,
    audioPerSecond: 0,
    maxTokens: Number.POSITIVE_INFINITY,
    accepts: ANY_VIDEO,
  },
}

/** qwen3.8-omni-flash。文字与图片与 qwen3.8-flash 同一分词器，每条消息的开销不同。 */
const QWEN_3_8_OMNI_FLASH_DENSITY: TokenDensity = {
  cjk: 0.671,
  rareCjk: 1.867,
  word: 0,
  letter: 0.131,
  caseBreak: 0.101,
  digit: 0.996,
  punctRun: 1.305,
  punct: 0.078,
  space: 0.282,
  other: 1.163,
  message: 4.32,
  image: { pixelsPerToken: 1030, minPixels: 0, maxPixels: 2_508_000, base: 2 },
  // 每秒一组，组数四舍五入，最多 1024 组；每组按 32 像素格取最近整数计，没有时间标记。全部组合计约 1.84 亿像素
  // （180,000 × 32 × 32）：720p 的 300 秒每组缩为 32 × 18 格、600 秒缩为 23 × 12 格。每段另加 7；
  // 有音轨时每秒另计 7，与画面尺寸无关（成片 4–153 秒实测）。
  video: {
    framesPerSecond: 1,
    maxFrames: 1024,
    frame: { patch: 32, rounding: 'round', maxPixels: 655_360, base: 0 },
    maxTotalPixels: 184_320_000,
    base: 7,
    audioPerSecond: 7,
    maxTokens: Number.POSITIVE_INFINITY,
    accepts: ANY_VIDEO,
  },
}

/**
 * MiniMax-M4。2026-12-10 经 QyWork 云端（Chat Completions，xhigh）实测，样本与各档相同，33 段留一中位 1.9%、p90 11.0%。
 * 单词与字母两项共线，单词取默认档的值，留一误差不变。视频未实测，沿用默认档的上界。
 */
const MINIMAX_M4_DENSITY: TokenDensity = {
  cjk: 0.641,
  rareCjk: 1.89,
  word: 0.33,
  letter: 0.067,
  caseBreak: 1.14,
  digit: 0.667,
  punctRun: 0.8,
  punct: 0.242,
  space: 0.253,
  other: 0.931,
  message: 4.79,
  image: { pixelsPerToken: 770, minPixels: 0, maxPixels: 2_282_000, base: 17 },
  video: DEFAULT_DENSITY.video,
}

/** glm-5.3-flashx。 */
const GLM_5_3_FLASHX_DENSITY: TokenDensity = {
  cjk: 0.687,
  rareCjk: 1.943,
  word: 0.205,
  letter: 0.053,
  caseBreak: 0.824,
  digit: 0.762,
  punctRun: 0.738,
  punct: 0.3,
  space: 0.47,
  other: 1.12,
  message: 1.5,
  image: { pixelsPerToken: 770, minPixels: 0, maxPixels: 6_147_000, base: 17 },
  // 每秒 1 帧，帧数四舍五入；每帧按 28 像素格向上取整计，另加 6；4K 未见像素上限。单段最多约 1040 帧（320×240 的 3500–7300 秒
  // 均为 11.8 万），合计上限实测 203,642–205,870，取最大值。
  video: {
    framesPerSecond: 1,
    maxFrames: 1040,
    frame: { patch: 28, rounding: 'ceil', maxPixels: Number.POSITIVE_INFINITY, base: 6 },
    maxTotalPixels: Number.POSITIVE_INFINITY,
    base: 2,
    audioPerSecond: 0,
    maxTokens: 205_870,
    accepts: ANY_VIDEO,
  },
}

export const VENDORS: readonly Vendor[] = [
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    baseUrls: {
      anthropic_messages: 'https://api.anthropic.com',
      openai_chat_completions: 'https://api.anthropic.com/v1',
    },
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    baseUrls: {
      openai_chat_completions: 'https://api.openai.com/v1',
      openai_responses: 'https://api.openai.com/v1',
    },
  },
  {
    id: 'meta',
    displayName: 'Meta',
    baseUrls: {
      openai_chat_completions: 'https://api.meta.ai/v1',
      openai_responses: 'https://api.meta.ai/v1',
      anthropic_messages: 'https://api.meta.ai',
    },
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    baseUrls: {
      openai_chat_completions: 'https://api.deepseek.com/v1',
      openai_responses: 'https://api.deepseek.com/v1',
      anthropic_messages: 'https://api.deepseek.com/anthropic',
    },
  },
  {
    id: 'xiaomi',
    displayName: '小米 MiMo',
    baseUrls: {
      openai_chat_completions: 'https://api.xiaomimimo.com/v1',
      openai_responses: 'https://api.xiaomimimo.com/v1',
      anthropic_messages: 'https://api.xiaomimimo.com/anthropic',
    },
  },
  {
    id: 'google',
    displayName: 'Google',
    baseUrls: {
      openai_chat_completions: 'https://generativelanguage.googleapis.com/v1beta/openai',
      gemini_generate_content: 'https://generativelanguage.googleapis.com/v1beta',
    },
  },
  {
    id: 'xai',
    displayName: 'xAI',
    baseUrls: {
      openai_chat_completions: 'https://api.x.ai/v1',
      openai_responses: 'https://api.x.ai/v1',
    },
  },
  {
    id: 'alibaba',
    displayName: '阿里云百炼',
    baseUrls: {
      openai_chat_completions: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      anthropic_messages: 'https://dashscope.aliyuncs.com/apps/anthropic',
    },
  },
  {
    id: 'moonshot',
    displayName: '月之暗面',
    baseUrls: { openai_chat_completions: 'https://api.moonshot.cn/v1' },
  },
  {
    id: 'zhipu',
    displayName: '智谱',
    baseUrls: {
      openai_chat_completions: 'https://open.bigmodel.cn/api/paas/v4',
      openai_responses: 'https://open.bigmodel.cn/api/v1',
      anthropic_messages: 'https://open.bigmodel.cn/api/anthropic',
    },
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    baseUrls: {
      openai_chat_completions: 'https://api.minimax.cn/v1',
      openai_responses: 'https://api.minimax.cn/v1',
      anthropic_messages: 'https://api.minimax.cn/anthropic',
    },
  },
  {
    id: 'stepfun',
    displayName: '阶跃星辰',
    baseUrls: {
      openai_chat_completions: 'https://api.stepfun.com/v1',
      anthropic_messages: 'https://api.stepfun.com',
    },
  },
]

/** 以模型库声明的厂商和所选协议解析官方端点，不根据模型名称推测厂商。 */
export function officialBaseUrl(spec: Pick<ModelSpec, 'vendor' | 'provider'>): string | undefined {
  return VENDORS.find((vendor) => vendor.id === spec.vendor)?.baseUrls[spec.provider]
}

/**
 * 长上下文阶梯价。
 *
 * **达到阈值后整条请求按高档计价，而不是只有超出部分按高档计价。**
 * 按 xAI 价目说明，一条 21 万 token 的请求不是「20 万按标准价 + 1 万按高价」，
 * 而是整条按高价。按超出部分计价会少记近一半费用，且少记不会产生任何报错。
 *
 * **高档单价按厂商价目表的第二行逐项录入，不按倍率推算。** 各厂商的倍率不统一：
 * OpenAI 与 Google 的输入为 2 倍、输出为 1.5 倍，xAI 的输入与输出均为 2 倍。
 * 存储倍率需要自行计算比值，计算错误不会有任何提示。
 *
 * 阈值比较的是**提示词**大小（未命中输入 + 命中输入），不含输出：
 * 档位按请求发出时的提示词确定，此时输出尚未产生；厂商同样按提示词大小分档。
 */
export interface LongContextTier {
  /**
   * **第一个进入高档的提示词 token 数**（含）。
   *
   * 各厂商的边界写法不同：xAI 写「≥200k」，Google 写「>200k」。
   * 统一为「第一个进入高档的数」，不另设比较符字段：比较符字段可能写反，
   * 写反会使一整档的费用记错。
   */
  thresholdTokens: number
  /** 输出达到该值才进入此档；省略表示不考虑输出。用于厂商明确按输入与输出双轴计价的模型。 */
  minOutputTokens?: number
  input: number
  output: number
  cacheRead: number
  /** 长上下文档的缓存写入价；省略时沿用基础档。 */
  cacheWrite5m?: number
  /** 长上下文档的 1 小时缓存写入价；省略时沿用基础档。 */
  cacheWrite1h?: number
  /** 单句说明，界面直接显示。 */
  note: string
}

/**
 * 分时段折扣。**时段按 UTC 的星期与小时表示，不按本机时区。**
 *
 * 厂商公布的是当地时间（DeepSeek 使用北京时间），而本机可能处于任何时区，
 * 使用 `getHours()` 等于把用户时区当作厂商时区：在美国运行时全天档位判定错误，
 * 错误只表现为账本上偏低或偏高的金额，不会产生任何报错。
 * 因此录入时即换算为 UTC，`priceAt` 只使用 `getUTCHours()`。
 *
 * **记录「高峰时段」而不是「折扣时段」**，与厂商的表述一致。DeepSeek 的表述是「高峰时段为北京时间
 * 9:00-12:00、14:00-18:00 （其余为空闲时段）」：记录高峰时段可直接转录，记录折扣时段则需自行计算补集，
 * 计算错误不会有任何提示。
 */
export interface OffPeakDiscount {
  /** 折扣系数，与每一档单价相乘。DeepSeek 空闲时段价格为高峰价的一半，即 0.5。 */
  rate: number
  /**
   * 高峰时段（不打折），`[起, 止)` 半开区间，UTC 小时，可带小数（`9.5` = 09:30）。
   * 跨零点的时段拆为两段填写，不做环形判断：环形判断只有此处使用，
   * 写错会使整个时段计价错误。
   */
  peakWindowsUtc: readonly (readonly [number, number])[]
  /**
   * 高峰时段仅在所列星期生效，按 `getUTCDay()` 取值（0 = 周日）。未列出的日期
   * 全天按空闲价。星期与小时必须同为 UTC：混用两个时区会在时段跨零点时错开一天。
   */
  peakWeekdaysUtc: readonly number[]
  /**
   * 全天按空闲价的日期，如中国法定节假日。`dates` 是厂商所在时区的日历日（`YYYY-MM-DD`），
   * `utcOffsetHours` 是该时区相对 UTC 的小时数：同一时刻在 UTC 与北京时间可能属于不同的日期。
   */
  holidays?: { dates: readonly string[]; utcOffsetHours: number }
  /** 单句说明，模型库直接显示，不另行拼接。第三方接口价格的折扣由计费公式折算，没有说明。 */
  note?: string
}

/**
 * 中国法定节假日的放假日期（含调休放假日），取自国务院办公厅每年发布的次年节假日安排通知。
 * 调休上班的周末不列入：DeepSeek 的规则是周末全天按空闲价。
 *
 * 2026 年：国办发明电〔2025〕7 号（2025-11-04）。2027 年的通知发布前只列元旦（法定日期 1 月 1 日），
 * 通知发布后按原文补入全年。
 */
const CN_HOLIDAYS: readonly string[] = [
  '2026-01-01',
  '2026-01-02',
  '2026-01-03',
  ...['15', '16', '17', '18', '19', '20', '21', '22', '23'].map((d) => `2026-02-${d}`),
  '2026-04-04',
  '2026-04-05',
  '2026-04-06',
  ...['01', '02', '03', '04', '05'].map((d) => `2026-05-${d}`),
  '2026-06-19',
  '2026-06-20',
  '2026-06-21',
  '2026-09-25',
  '2026-09-26',
  '2026-09-27',
  ...['01', '02', '03', '04', '05', '06', '07'].map((d) => `2026-10-${d}`),
  '2027-01-01',
]

/**
 * DeepSeek 的高峰时段：北京时间**周一至周五（不含中国法定节假日）** 9:00-12:00、14:00-18:00（UTC+8），
 * 周六、周日与法定节假日全天按空闲价。
 *
 * 换算为 UTC 为 01:00-04:00 与 06:00-10:00，星期无需调整：两段时段均位于同一个
 * UTC 日内。时段若改为跨零点，星期表需相应顺移一天。
 * 数据来源：官方文档「模型 & 价格」页（2026-11-04 核对）。
 */
const DEEPSEEK_OFF_PEAK: OffPeakDiscount = {
  rate: 0.5,
  peakWindowsUtc: [
    [1, 4],
    [6, 10],
  ],
  peakWeekdaysUtc: [1, 2, 3, 4, 5],
  holidays: { dates: CN_HOLIDAYS, utcOffsetHours: 8 },
  note: '空闲时段 5 折（高峰＝北京时间周一至周五 9:00-12:00、14:00-18:00，法定节假日除外）',
}

/**
 * Gemini 3.1 Pro 的长上下文档：官方标注「>200k」，因此第一个进入高档的值是 200001。
 * 输入为 2 倍、输出为 1.5 倍，倍率不统一，按价目表逐项录入。
 */
const GEMINI_31_PRO_LONG: LongContextTier = {
  thresholdTokens: 200_001,
  input: 4,
  output: 18,
  cacheRead: 0.4,
  note: '提示词超过 20 万 token 后整条请求按 $4 / $18（缓存 $0.4）计价',
}

const GPT_6_ASTRA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 20,
  output: 75,
  cacheRead: 2,
  cacheWrite5m: 25,
  cacheWrite1h: 25,
  note: '提示词超过 272K token 后整条请求按 $20 / $75（缓存 $2）计价',
}

const GPT_6_SOL_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 4,
  output: 15,
  cacheRead: 0.4,
  cacheWrite5m: 5,
  cacheWrite1h: 5,
  note: '提示词超过 272K token 后整条请求按 $4 / $15（缓存 $0.4）计价',
}

const GPT_62_63_ASTRA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 16,
  output: 60,
  cacheRead: 0.8,
  cacheWrite5m: 20,
  cacheWrite1h: 20,
  note: '提示词超过 272K token 后整条请求按 $16 / $60（缓存 $0.8）计价',
}

/** gpt-6.1-sol 与 gpt-6.2-sol。 */
const GPT_61_62_SOL_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 4,
  output: 15,
  cacheRead: 0.2,
  cacheWrite5m: 5,
  cacheWrite1h: 5,
  note: '提示词超过 272K token 后整条请求按 $4 / $15（缓存 $0.2）计价',
}

const GPT_61_TERRA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 2,
  output: 7.5,
  cacheRead: 0.1,
  cacheWrite5m: 2.5,
  cacheWrite1h: 2.5,
  note: '提示词超过 272K token 后整条请求按 $2 / $7.5（缓存 $0.1）计价',
}

const GPT_6_LUNA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 0.2,
  output: 0.75,
  cacheRead: 0.02,
  cacheWrite5m: 0.25,
  cacheWrite1h: 0.25,
  note: '提示词超过 272K token 后整条请求按 $0.2 / $0.75（缓存 $0.02）计价',
}

/**
 * GPT-5.6 Sol 的促销价截至 2026-11-30：$4 / $20，型号页写明比标准价低 20% 与 33%，即标准价 $5 / $30。
 * 与 `geminiFlashPromo` 相同，按当前时间取值，不硬编码，否则自 12 月 1 日起账单金额静默出错。
 * 缓存命中为输入的 0.1 倍，缓存写入为 1.25 倍；提示词超过 272K 后整条请求输入 2 倍、输出 1.5 倍。
 */
const GPT_56_SOL_PROMO_ENDS = Date.UTC(2026, 10, 30, 23, 59, 59)

function gpt56Sol(now: number): Pick<ModelSpec, 'pricing' | 'longContext'> {
  const promo = now <= GPT_56_SOL_PROMO_ENDS
  const [input, output] = promo ? [4, 20] : [5, 30]
  const long = { input: input * 2, output: output * 1.5, cacheRead: round(input * 0.2) }
  return {
    pricing: {
      input,
      output,
      cacheRead: round(input * 0.1),
      cacheWrite5m: round(input * 1.25),
      cacheWrite1h: round(input * 1.25),
      ...(promo ? { note: '促销价截至 2026-11-30，之后为 $5 / $30' } : {}),
    },
    longContext: [
      {
        thresholdTokens: 272_001,
        ...long,
        cacheWrite5m: round(long.input * 1.25),
        cacheWrite1h: round(long.input * 1.25),
        note: `提示词超过 272K token 后整条请求按 $${long.input} / $${long.output}（缓存 $${long.cacheRead}）计价`,
      },
    ],
  }
}

/** GPT-5.6 Cyber 的型号页写明同一规则：提示词超过 272K 后整条请求输入 2 倍、输出 1.5 倍。 */
const GPT_56_CYBER_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 25,
  output: 112.5,
  cacheRead: 2.5,
  cacheWrite5m: 31.25,
  cacheWrite1h: 31.25,
  note: '提示词超过 272K token 后整条请求按 $25 / $112.5（缓存 $2.5）计价',
}

/**
 * GPT-6 Cyber 的型号页（2026-11-11 核对）：「For requests with more than 272K input tokens, Standard prices
 * per 1M tokens are $40 for input, $4 for cached input, and $150 for output」。价目页未列该档的缓存写入价，沿用基础档。
 */
const GPT_6_CYBER_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 40,
  output: 150,
  cacheRead: 4,
  note: '提示词超过 272K token 后整条请求按 $40 / $150（缓存 $4）计价',
}

const GPT_56_TERRA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 4,
  output: 18,
  cacheRead: 0.4,
  cacheWrite5m: 5,
  cacheWrite1h: 5,
  note: '提示词超过 272K token 后整条请求按 $4 / $18（缓存 $0.4）计价',
}

const GPT_56_LUNA_LONG: LongContextTier = {
  thresholdTokens: 272_001,
  input: 0.4,
  output: 1.8,
  cacheRead: 0.04,
  cacheWrite5m: 0.5,
  cacheWrite1h: 0.5,
  note: '提示词超过 272K token 后整条请求按 $0.4 / $1.8（缓存 $0.04）计价',
}

/**
 * Muse Ember 的长上下文档：价目页写「A request with up to 200K input tokens is billed at the rates in the first column.
 * A request with more is billed at the long-context rates in full」，第一个进入高档的值是 200001；输入量含缓存命中。
 */
const MUSE_EMBER_LONG: LongContextTier = {
  thresholdTokens: 200_001,
  input: 0.3,
  output: 1.5,
  cacheRead: 0.012,
  note: '提示词超过 20 万 token 后整条请求按 $0.3 / $1.5（缓存 $0.012）计价',
}

/** xAI 官方价目表：提示词达到 20 万后，整条请求按 $4 / $12 / 缓存 $1 计价。 */
const GROK_46_47_LONG: LongContextTier = {
  thresholdTokens: 200_000,
  input: 4,
  output: 12,
  cacheRead: 1,
  note: '提示词满 20 万 token 后整条请求按 $4 / $12（缓存 $1）计价',
}

/** 同上，4.5 的缓存价为 $0.60 而不是 $1。 */
const GROK_45_LONG: LongContextTier = {
  thresholdTokens: 200_000,
  input: 4,
  output: 12,
  cacheRead: 0.6,
  note: '提示词满 20 万 token 后整条请求按 $4 / $12（缓存 $0.6）计价',
}

/** 国内站价目（默认端点 `api.minimax.cn`），与基础档同为人民币。 */
const MINIMAX_M3_LONG: LongContextTier = {
  thresholdTokens: 524_289,
  input: 4.2,
  output: 16.8,
  cacheRead: 0.84,
  note: '输入超过 512K token 后整条请求按 ¥4.2 / ¥16.8（缓存 ¥0.84）计价',
}

/* 智谱国内站按千 token 分界，因此此处的 32K 为 32,000，不是 32,768。 */
const GLM_47_TIERS: readonly LongContextTier[] = [
  {
    thresholdTokens: 0,
    minOutputTokens: 200,
    input: 3,
    output: 14,
    cacheRead: 0.6,
    note: '输入不足 32K、输出满 200 token 后整条请求按 ¥3 / ¥14（缓存 ¥0.6）计价',
  },
  {
    thresholdTokens: 32_000,
    input: 4,
    output: 16,
    cacheRead: 0.8,
    note: '输入满 32K token 后整条请求按 ¥4 / ¥16（缓存 ¥0.8）计价',
  },
]

const GLM_5V_TURBO_LONG: LongContextTier = {
  thresholdTokens: 32_000,
  input: 7,
  output: 26,
  cacheRead: 1.8,
  note: '输入满 32K token 后整条请求按 ¥7 / ¥26（缓存 ¥1.8）计价',
}

const GLM_46V_LONG: LongContextTier = {
  thresholdTokens: 32_000,
  input: 2,
  output: 6,
  cacheRead: 0.4,
  note: '输入满 32K token 后整条请求按 ¥2 / ¥6（缓存 ¥0.4）计价',
}

/*
 * 阿里的阶梯价按输入长度分档，价目页注明 **K = 1,000、M = 1,000,000**。
 * 区间为左开右闭（「32K-256K」不含 32,000），因此第一个进入高档的值为边界 + 1。
 */

/**
 * qwen3.7-plus：价目页标「原价 2 / 8 元、6 / 24 元（限时 8 折）」，未写截止日期，按折后价填写。
 * 命中价为输入价的 20%，按折后的输入价计算。超过 256K 后整条请求按高档计价。
 */
const QWEN_37_PLUS_LONG: LongContextTier = {
  thresholdTokens: 256_001,
  input: 4.8,
  output: 19.2,
  cacheRead: 0.96,
  note: '输入超过 256K token 后整条请求按 ¥4.8 / ¥19.2（缓存 ¥0.96）计价',
}

/** qwen3.7-flash：三档，官方页面逐档给出了命中价。 */
const QWEN_37_FLASH_LONG: readonly LongContextTier[] = [
  {
    thresholdTokens: 32_001,
    input: 0.6,
    output: 2.4,
    cacheRead: 0.12,
    note: '输入超过 32K token 后整条请求按 ¥0.6 / ¥2.4（缓存 ¥0.12）计价',
  },
  {
    thresholdTokens: 256_001,
    input: 1.2,
    output: 4.8,
    cacheRead: 0.24,
    note: '输入超过 256K token 后整条请求按 ¥1.2 / ¥4.8（缓存 ¥0.24）计价',
  },
]

/**
 * qwen3-vl-plus 与 qwen3-vl-flash：各三档。
 *
 * **命中价只有第一档有官方数据**（均为输入价的 20%，如 flash 的 ¥0.03），后两档按同一比例推算。
 * 不推算时后两档只能沿用第一档的命中价，相当于把长请求按最短档记账。
 */
const QWEN_VL_PLUS_LONG: readonly LongContextTier[] = [
  {
    thresholdTokens: 32_001,
    input: 1.5,
    output: 15,
    cacheRead: 0.3,
    note: '输入超过 32K token 后整条请求按 ¥1.5 / ¥15（缓存 ¥0.3）计价',
  },
  {
    thresholdTokens: 128_001,
    input: 3,
    output: 30,
    cacheRead: 0.6,
    note: '输入超过 128K token 后整条请求按 ¥3 / ¥30（缓存 ¥0.6）计价',
  },
]

const QWEN_VL_FLASH_LONG: readonly LongContextTier[] = [
  {
    thresholdTokens: 32_001,
    input: 0.3,
    output: 3,
    cacheRead: 0.06,
    note: '输入超过 32K token 后整条请求按 ¥0.3 / ¥3 计价',
  },
  {
    thresholdTokens: 128_001,
    input: 0.6,
    output: 6,
    cacheRead: 0.12,
    note: '输入超过 128K token 后整条请求按 ¥0.6 / ¥6 计价',
  },
]

/** 请求的时刻与大小，取价的依据。 */
export interface PriceContext {
  now?: number
  promptTokens?: number
  outputTokens?: number
}

/**
 * 一次请求取价时生效的、偏离标准价的条件。`priceAt` 按它取价，账单按它标注：两处读取同一次判定，
 * 不要在调用方按阈值另行判断，阈值含与不含边界的写法不同时，标注与扣费会不一致。
 */
export interface PriceTerms {
  /** 生效的用量阶梯档（`longContext` 中的一档）；未进入任何一档时为 null。 */
  tier: LongContextTier | null
  /** 处于分时段折扣的空闲时段，单价已乘以折扣系数。 */
  offPeak: boolean
}

export function priceTerms(spec: ModelSpec, ctx: PriceContext = {}): PriceTerms {
  let offPeak = false
  if (spec.offPeak) {
    const now = ctx.now ?? Date.now()
    const d = new Date(now)
    const hour = d.getUTCHours() + d.getUTCMinutes() / 60
    const holidays = spec.offPeak.holidays
    const holiday = holidays
      ? holidays.dates.includes(
          new Date(now + holidays.utcOffsetHours * 3_600_000).toISOString().slice(0, 10),
        )
      : false
    offPeak =
      holiday ||
      !(
        spec.offPeak.peakWeekdaysUtc.includes(d.getUTCDay()) &&
        spec.offPeak.peakWindowsUtc.some(([from, to]) => hour >= from && hour < to)
      )
  }
  // 取提示词达到的**最高**一档。依赖 `longContext` 升序排列，该约定写在字段注释上。
  let tier: LongContextTier | null = null
  for (const t of spec.longContext ?? []) {
    if (
      (ctx.promptTokens ?? 0) >= t.thresholdTokens &&
      (ctx.outputTokens ?? 0) >= (t.minOutputTokens ?? 0)
    ) {
      tier = t
    }
  }
  return { tier, offPeak }
}

/**
 * 计算给定时刻、给定大小的请求的实际单价。
 *
 * **目录中的价格是厂商公布的标准价**，本函数在其上叠加两种偏离标准价的情况：
 * 分时段折扣（按星期与小时）与长上下文档（按提示词大小），判定见 `priceTerms`。两者相互独立，
 * 直接连乘：目前没有厂商同时采用两者，但代码无需为此增加分支。
 *
 * 两者均不适用时返回 `spec.pricing` 本身，**即同一个对象引用**：
 * 绝大多数模型属于此情形，无需每次新建对象。
 */
export function priceAt(spec: ModelSpec, ctx: PriceContext = {}): Pricing {
  const terms = priceTerms(spec, ctx)
  const rate = terms.offPeak && spec.offPeak ? spec.offPeak.rate : 1
  const long = terms.tier
  if (rate === 1 && !long) return spec.pricing
  const p = spec.pricing
  const base = long
    ? {
        ...p,
        input: long.input,
        output: long.output,
        cacheRead: long.cacheRead,
        ...(long.cacheWrite5m !== undefined ? { cacheWrite5m: long.cacheWrite5m } : {}),
        ...(long.cacheWrite1h !== undefined ? { cacheWrite1h: long.cacheWrite1h } : {}),
      }
    : p
  if (rate === 1) return base
  return {
    ...base,
    input: base.input === null ? null : round(base.input * rate),
    output: base.output === null ? null : round(base.output * rate),
    cacheRead: base.cacheRead === null ? null : round(base.cacheRead * rate),
    cacheWrite5m: base.cacheWrite5m === null ? null : round(base.cacheWrite5m * rate),
    cacheWrite1h: base.cacheWrite1h === null ? null : round(base.cacheWrite1h * rate),
  }
}

function anthropicPricing(input: number, output: number): Pricing {
  return {
    input,
    output,
    cacheRead: round(input * 0.1),
    cacheWrite5m: round(input * 1.25),
    cacheWrite1h: round(input * 2),
  }
}

const round = (n: number) => Math.round(n * 1e6) / 1e6

/**
 * Gemini 3.6 / 3.7 / 3.8 Flash 的促销价，2026-12-31 之后恢复为 $1.50 / $7.50 / $0.15。
 *
 * **按当前时间取值，不硬编码**，否则自 1 月 1 日起账单金额静默出错。
 */
const GEMINI_FLASH_PROMO_ENDS = Date.UTC(2026, 11, 31, 23, 59, 59)

function geminiFlashPromo(now: number): Pricing {
  return now <= GEMINI_FLASH_PROMO_ENDS
    ? { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite5m: 0, cacheWrite1h: 0 }
    : { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite5m: 0, cacheWrite1h: 0 }
}

/** Carbon 与 Argon 的标准处理促销截至 2026-11-30，两款同价；只提供隐式缓存，不另收缓存写入费。 */
function gemini4Promo(now: number): Pricing {
  return now < Date.UTC(2026, 11, 1)
    ? { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 0, cacheWrite1h: 0 }
    : { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 0, cacheWrite1h: 0 }
}

/**
 * Claude Haiku 5.5 的长上下文档：官方写「over 100,000 tokens」，第一个进入高档的值是 100001。
 * 提示词长度含缓存读取与写入，超过后整条请求按高档计价。
 */
const CLAUDE_HAIKU_55_LONG: LongContextTier = {
  thresholdTokens: 100_001,
  input: 0.5,
  output: 2.5,
  cacheRead: 0.05,
  cacheWrite5m: 0.625,
  cacheWrite1h: 1,
  note: '提示词超过 10 万 token 后整条请求按 $0.5 / $2.5（缓存 $0.05）计价',
}

const CLAUDE_BASE = {
  provider: 'anthropic_messages' as const,
  vendor: 'anthropic',
  contextWindow: 1_000_000,
  // 实测过的型号在各自条目中覆盖，其余使用默认档。
  density: DEFAULT_DENSITY,
  maxOutputTokens: 128_000,
  // Claude 5 与 4 系均接受图片输入（见官方模型页的输入模态一栏）。
  vision: true,
  video: false,
  // Anthropic 使用显式 `cache_control` 断点，没有缓存路由字段。
  cacheRouting: 'none' as const,
  thinking: 'adaptive_only' as const,
  reasoningEcho: 'none' as const,
  chatReasoningProtocol: 'standard' as const,
  chatToolSchema: 'native' as const,
  // Anthropic Messages 的原生延迟工具加载能力；渠道是否支持另由 ProviderProfile 决定。
  nativeToolDeferral: true as const,
  // 按实测填写，不引用 EFFORT_ORDER：引用它等于假定 Anthropic 支持今后新增的所有档位。
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as EffortLevel[],
  outputLimitNote: true as const,
}

/**
 * Claude 5.5 的换模首笔校正，与 `CLAUDE_5_5_DENSITY` 配套，5.6 沿用该估算。工具表与历史调用按 Opus 隔离换模实测；
 * 参数与结果正文系数按另一 Opus 会话的相邻请求增量拟合，未用验收样本。
 */
const CLAUDE_5_5_SWITCH_INPUT: NonNullable<ModelSpec['cloudSwitchInput']> = {
  protocol: 'anthropic_messages',
  toolScale: 1.235,
  historyCall: { single: 35, parallel: 55, parallelBatch: 7 },
  historyText: { argumentScale: 1.3, resultDigit: -0.66, resultPunctRun: 0.49 },
}

export function claudeCatalog(): ModelSpec[] {
  const opusAndSonnet = [
    ['claude-opus-5-6', 'Claude Opus 5.6', 4, 20, 0.2],
    ['claude-sonnet-5-6', 'Claude Sonnet 5.6', 2, 10, 0.1],
    ['claude-opus-5-5', 'Claude Opus 5.5', 4, 20, 0.2],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 10, 0.1],
  ] as const
  return [
    ...opusAndSonnet.map(([id, displayName, input, output, cacheRead]) => ({
      ...CLAUDE_BASE,
      id,
      displayName,
      cloudSwitchInput: CLAUDE_5_5_SWITCH_INPUT,
      density: CLAUDE_5_5_DENSITY,
      pricing: { ...anthropicPricing(input, output), cacheRead },
      thinksByDefault: true,
      minCacheablePrefix: 512,
    })),
    {
      ...CLAUDE_BASE,
      id: 'claude-haiku-5-5',
      displayName: 'Claude Haiku 5.5',
      cloudSwitchInput: CLAUDE_5_5_SWITCH_INPUT,
      density: CLAUDE_5_5_DENSITY,
      // 2026-10-24 核对：https://platform.claude.com/docs/en/about-claude/pricing
      pricing: anthropicPricing(0.1, 0.5),
      longContext: [CLAUDE_HAIKU_55_LONG],
      thinksByDefault: true,
      minCacheablePrefix: 512,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      // 2026-11-11 核对官方价目页：缓存读取是输入价的 0.025 倍；写入仍是 1.25 / 2 倍。
      pricing: { ...anthropicPricing(8, 40), cacheRead: 0.2 },
      thinksByDefault: true,
      minCacheablePrefix: 512,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-fable-5-1',
      displayName: 'Claude Fable 5.1',
      // 5.1 的缓存读取是输入价的 0.025 倍；写入仍是 1.25 / 2 倍。
      pricing: { ...anthropicPricing(10, 50), cacheRead: 0.25 },
      thinksByDefault: true,
      minCacheablePrefix: 512,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-opus-5',
      displayName: 'Claude Opus 5',
      pricing: anthropicPricing(5, 25),
      thinksByDefault: true,
      minCacheablePrefix: 512,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-sonnet-5',
      displayName: 'Claude Sonnet 5',
      pricing: anthropicPricing(2, 10),
      thinksByDefault: true,
      minCacheablePrefix: 1024,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-fable-5',
      displayName: 'Claude Fable 5',
      pricing: anthropicPricing(10, 50),
      thinksByDefault: true,
      minCacheablePrefix: 512,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8',
      pricing: anthropicPricing(5, 25),
      // 4.8 省略 thinking 时不思考，与 Opus 5 相反。
      thinksByDefault: false,
      minCacheablePrefix: 1024,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-opus-4-7',
      displayName: 'Claude Opus 4.7',
      pricing: anthropicPricing(5, 25),
      thinksByDefault: false,
      minCacheablePrefix: 2048,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      pricing: anthropicPricing(3, 15),
      thinking: 'adaptive_only',
      effortLevels: ['low', 'medium', 'high', 'max'],
      thinksByDefault: false,
      minCacheablePrefix: 1024,
    },
    {
      ...CLAUDE_BASE,
      id: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      pricing: anthropicPricing(1, 5),
      thinking: 'budget_tokens',
      effortLevels: [],
      thinksByDefault: false,
      minCacheablePrefix: 4096,
    },
  ]
}

/**
 * DeepSeek 搜索与网页抓取接口（`/v1/tools/search`、`/v1/tools/fetch`）的官方价：每 1,000 次成功请求 5 元，即每次 0.005 元；
 * 没有结果、失败与超时不计费。电脑端以自有 Key 调用时按官方价记账，云端按各工具的售价倍率计价。
 */
export const DEEPSEEK_SEARCH_PRICE = { perRequest: 0.005, currency: 'CNY' } as const

/**
 * 接口地址是否为 DeepSeek 官方端点。单独搜索接口只有官方端点提供；按地址的主机判定，
 * 不按接口名称推测：用户可以把任意名称的接口指向官方端点，也可以把名为 deepseek 的接口指向第三方接口。
 */
export function isDeepSeekOfficial(baseUrl: string | undefined): boolean {
  const official = VENDORS.find((v) => v.id === 'deepseek')?.baseUrls.openai_chat_completions
  if (!baseUrl || !official) return false
  return URL.parse(baseUrl)?.host === URL.parse(official)?.host
}

/** DeepSeek 当前模型规格。价格为人民币高峰价，空闲时段五折。 */
function deepseekCatalog(): ModelSpec[] {
  const flash: ModelSpec = {
    id: 'deepseek-flash',
    displayName: 'DeepSeek V4.1 Flash 1214',
    versionNames: ['deepseek-v4.1-flash'],
    provider: 'openai_chat_completions',
    vendor: 'deepseek',
    contextWindow: 1_000_000,
    density: DEEPSEEK_DENSITY,
    maxOutputTokens: 384_000,
    thinking: 'deepseek_thinking',
    vision: true,
    video: false,
    reasoningEcho: 'none',
    chatReasoningProtocol: 'deepseek_preserved',
    // 不要改为 openai_strict：strict 形状要求写出每个可选参数，该型号偶尔把「不提供」写成字符串 "null"（基准 1,279 次调用中 3 次，
    // 原生形状 1,370 次中 0 次），参数错误也多于原生形状。
    chatToolSchema: 'native',
    effortLevels: ['low', 'high', 'max'],
    thinksByDefault: true,
    minCacheablePrefix: 0,
    cacheRouting: 'none',
    offPeak: DEEPSEEK_OFF_PEAK,
    pricing: {
      input: 2,
      output: 8,
      currency: 'CNY',
      cacheRead: 0.04,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    },
  }
  // 官方已撤回 Pro 的下线安排，Pro 按自身单价继续提供服务；不要按日期将其切换为 Flash。
  const pro: ModelSpec = {
    ...flash,
    id: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    versionNames: ['deepseek-v4-pro'],
    density: DEEPSEEK_DENSITY,
    vision: false,
    pricing: { ...flash.pricing, input: 9, output: 27, cacheRead: 0.3 },
  }
  return [flash, pro].flatMap((model): ModelSpec[] => [
    model,
    {
      ...model,
      provider: 'openai_responses',
      ...(model === flash && {
        cloudSwitchInput: {
          protocol: 'openai_responses' as const,
          historyCall: { single: 45, parallel: 25 },
        },
      }),
      thinking: 'reasoning_effort',
      reasoningEcho: 'reasoning_text',
    },
    // 默认开启思考；Anthropic 兼容接口通过 output_config.effort 选择档位。
    { ...model, provider: 'anthropic_messages', thinking: 'deepseek_thinking' },
  ])
}

/**
 * MiMo 官方规格与国内按量价格，2026-09-22 核对。
 * https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go
 * https://mimo.mi.com/docs/zh-CN/api/chat/responses
 * 正向 effort 值均开启同一种思考，不声明独立强度；三协议均保留历史思考。
 */
function mimoCatalog(): ModelSpec[] {
  const models = [
    { id: 'mimo-v2.6-pro', displayName: 'MiMo V2.6 Pro', input: 3, output: 6, cacheRead: 0.025 },
    { id: 'mimo-v2.6-flash', displayName: 'MiMo V2.6 Flash', input: 1, output: 2, cacheRead: 0.02 },
    {
      id: 'mimo-v2.6-pro-ultraspeed',
      displayName: 'MiMo V2.6 Pro UltraSpeed',
      input: 30,
      output: 60,
      cacheRead: 0.25,
    },
  ]
  return models.flatMap(({ id, displayName, input, output, cacheRead }): ModelSpec[] => {
    const base: ModelSpec = {
      id,
      displayName,
      provider: 'openai_chat_completions',
      vendor: 'xiaomi',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      density: DEFAULT_DENSITY,
      vision: true,
      // 当前媒体管线未接入 MiMo 的视频输入。
      video: false,
      pricing: { input, output, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0, currency: 'CNY' },
      thinking: 'none',
      thinksByDefault: true,
      effortLevels: [],
      reasoningEcho: 'none',
      chatReasoningProtocol: 'preserved',
      // MiMo Chat / Responses 使用 strict nullable 定义时，实测会产生不完整的 arguments。
      // 三个型号共用官方原生工具定义，保留 required/optional，不转换成 nullable。
      chatToolSchema: 'native',
      cacheRouting: 'none',
      minCacheablePrefix: 0,
    }
    return [
      base,
      { ...base, provider: 'openai_responses', reasoningEcho: 'reasoning_text' },
      { ...base, provider: 'anthropic_messages' },
    ]
  })
}

/**
 * 未知模型的保守默认值。
 *
 * BYOK 场景下用户可能填写任意模型名（第三方接口的自定义名、本地 ollama 模型、尚未发布的
 * 模型）。此处提供一组不会导致请求失败的默认值：不声明 thinking、不声明 effort、
 * 不声明采样参数限制、计价为 0（前端显示「未知计价」，而不是错误的金额）。
 */
export function unknownModel(id: string, provider: ProviderKind): ModelSpec {
  return {
    id,
    displayName: id,
    provider,
    // 未收录即没有厂商。不要按 id 推测：第三方接口的模型名可以是任意字符串。
    vendor: null,
    /*
     * **该字段必须有消费方。** 以下取值表示「未测」，不表示「不支持」，
     * ARCHITECTURE §27 记录了两者不能合并的原因。
     *
     * 缺少消费方时有两项后果，均不产生任何报错：
     *
     * 1. `thinking: 'none'` → `buildReasoning` 完全省略 reasoning 字段，
     *    因此**该模型始终不会思考**：配置 `gpt-5.6` 时返回的
     *    `reasoning_tokens` 恒为 0，没有任何报错。
     * 2. `pricing` 全零 → `qy usage` 显示 $0。**账本与实际不符**，
     *    而账本正是用于发现费用异常增长的记录。
     *
     * 保守默认值本身正确（随意发送 reasoning 字段会使不支持的端点每次返回 400），
     * 错误在于不提示。`configNotices` 据此字段提醒用户，解决方式是明确补录模型规格；
     * 端点探测只能校验传输，不能推断官方能力。
     */
    catalogued: false,
    /*
     * 未收录表示**未测**，不表示不支持。因此不发送缓存路由字段：自建端点（ollama / vLLM）
     * 对未知字段的容忍度未经验证，而它们均属于此类。
     * 需要启用时在配置中明确填写 `cacheRouting`；当前探针不推断缓存能力。
     */
    cacheRouting: 'none',
    /*
     * **两个方向的误判代价不对等，因此取偏大的值。** 取值偏小时每轮都会提前压缩，
     * 既增加费用又丢失上下文，且不产生任何提示；取值偏大时，触发窗口上限会得到带 `capacity` 的
     * `context_overflow`，`agent/loop/compact.ts` 据此压缩一次后重发，有终态。
     *
     * 取 500K 而不取 1M：1M 是当前发布模型中最常见的标称窗口，但第三方接口按自身策略截断、
     * 本地 ollama 按 `num_ctx` 分配，实际可用窗口通常小于标称值。
     * 已知确切窗口时在模型库中填写 `contextWindow`。
     */
    // 未收录即未标定，使用上界档。读数偏高，但不会把超限的请求误判为未超限。
    density: DEFAULT_DENSITY,
    contextWindow: 500_000,
    /*
     * **不申报输出上限。** 未收录即未实测，在此臆测一个数值会导致静默截断：
     * 超过 8192 的正常回答会在该处中断，界面上只显示 `max_tokens` 停止原因。
     * 需要固定上限时在模型库中填写 `maxOutputTokens`。
     */
    maxOutputTokens: null,
    // 没有出处则不裁决：拦截第三方接口上一个实际接受图片的模型，代价高于放行。
    vision: null,
    video: false,
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
    thinking: 'none',
    /*
     * 未收录即未实测。不回传是保守的选择：多发送一个条目会使不要求回传的端点
     * 在每轮工具调用之后都返回 400，而少发送只会使要求回传的端点返回 400，且该 400
     * 带有端点的原始错误信息。需要启用时在模型库中填写 `reasoningEcho`。
     */
    reasoningEcho: 'none',
    chatReasoningProtocol: 'standard',
    chatToolSchema: 'native',
    effortLevels: [],
    thinksByDefault: false,
    minCacheablePrefix: 1024,
  }
}

/**
 * 其余厂商。
 *
 * 窗口、默认最大输出、四档价格与思考档位来自 2026-07-30 的 seed，**未在本仓库
 * 逐条实测**。修改价格时须对照厂商现行价目表，不要凭印象修改。
 *
 * `thinksByDefault`：有思考档位的模型填 `true`。它决定为思考预留的输出上限，
 * 预留偏多只是保守，预留不足会使回答在中途被截断，两个方向的代价不对等。
 *
 * `minCacheablePrefix`：兼容协议的前缀缓存由服务端自动完成，无需显式断点，
 * 该值在兼容协议上没有消费方，1024 只是占位值。
 * **实际使用它的是 Anthropic 路径**（`providers/anthropic.ts`）：低于该长度时
 * 设置断点不会报错，只是不生效。
 *
 * **以下两个能力字段不要重新添加。**
 *
 * `rejectsSamplingParams` / `maxCacheBreakpoints`：两者均没有消费方。
 *
 * `maxCacheBreakpoints` 只有两个取值：Anthropic 恒为 4，其余协议恒为 0。
 * 它是**协议常量**而不是模型能力，不随模型变化的字段放在逐模型的目录中会造成误导。
 * 上限由适配器执行（`providers/anthropic.ts` 的 `MAX_CACHE_BREAKPOINTS`）。
 *
 * `vision` 不在此列：它有三个消费方，取值为三态而不是布尔值，
 * 约定写在 `ModelSpec.vision` 上。
 */
function openAiCompatCatalog(now: number): ModelSpec[] {
  /*
   * OpenAI 推理模型在 Responses 上以加密推理条目保留多轮工具调用之间的推理，回放后模型不必在每一轮重新推理。
   * 端点没有返回加密内容时没有条目可回放，请求不变。
   * GPT-5.4 起 Chat Completions 不支持思考档位不为 `none` 时调用工具，GPT-5.6 与 GPT-6 系列都只收录 Responses 条目。
   */
  const OPENAI_RESPONSES = {
    provider: 'openai_responses' as const,
    reasoningEcho: 'encrypted_content' as const,
    // strict 形状将全部可选属性改为必填可空，含互斥可选参数的工具会被填入非空占位值而校验失败；保留原生的必填与可选结构。
    chatToolSchema: 'native' as const,
    cacheRouting: 'prompt_cache_key' as const,
    additionalTools: true as const,
  }
  const base = {
    provider: 'openai_chat_completions' as const,
    minCacheablePrefix: 1024,
    // 保守默认值与 `unknownModel` 一致：非 OpenAI 型号不隐式继承 strict 转换或 `prompt_cache_key`。
    cacheRouting: 'none' as const,
    reasoningEcho: 'none' as const,
    chatReasoningProtocol: 'standard' as const,
    chatToolSchema: 'native' as const,
    // 未标定的模型一律使用上界档，已标定的模型在各自条目中覆盖。
    density: DEFAULT_DENSITY,
    // 逐条按厂商规格页覆盖。`null` 表示没有出处，不裁决。
    vision: null as boolean | null,
    video: false,
  }
  /** OpenAI 兼容的命名档位，使用 chat/completions 的 `reasoning_effort`。 */
  const effort = (levels: EffortLevel[]) => ({
    thinking: 'reasoning_effort' as const,
    effortLevels: levels,
    thinksByDefault: true,
  })
  const noThinking = {
    thinking: 'none' as const,
    effortLevels: [] as EffortLevel[],
    thinksByDefault: false,
  }
  /**
   * 会思考，但控制字段与档位没有出处。档位按保守原则留空：多声明一档的
   * 代价是一个选择后无效果的控件；默认思考按保守原则填 `true`：思考与正文共用输出上限，
   * 预留不足会使回答在中途被截断。
   */
  const thinksNoDial = {
    thinking: 'none' as const,
    effortLevels: [] as EffortLevel[],
    thinksByDefault: true,
  }
  const usd = (input: number, output: number, cacheRead: number, write = 0): Pricing => ({
    input,
    output,
    cacheRead,
    cacheWrite5m: write,
    cacheWrite1h: write,
  })
  const cny = (input: number, output: number, cacheRead: number): Pricing => ({
    input,
    output,
    cacheRead,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    currency: 'CNY',
  })
  const GPT_56_EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

  return [
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      leadingDeveloperMessage: true,
      audio: true,
      video: true,
      density: {
        ...GPT_6_DENSITY,
        audio: {
          tokensPerSecond: 600 / 60,
          maxSeconds: 20 * 60,
          maxDataUrlBytes: 50 * 1024 * 1024,
          maxDecodedBytes: 64 * 1024 * 1024,
        },
        // 首次请求仅携带引用，按一条短标识及其元数据估算。
        video: { referenceTokens: 32, accepts: ANY_VIDEO },
      },
      vendor: 'openai',
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(8, 40, 0.4, 10),
      longContext: [GPT_62_63_ASTRA_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6.2-astra',
      displayName: 'GPT-6.2 Astra',
      leadingDeveloperMessage: true,
      // 已提供系统指令时，工具增量实报为 4,156，本地协议工具估算为 4,984。
      cloudSwitchInput: { protocol: 'openai_responses', toolScale: 0.834 },
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-11-17 核对：https://developers.openai.com/api/docs/models/gpt-6.2-astra
      // 工具调用要求 Responses；拒绝 none，缓存读取价为输入价的 5%。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(8, 40, 0.4, 10),
      longContext: [GPT_62_63_ASTRA_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol',
      leadingDeveloperMessage: true,
      cloudSwitchInput: {
        protocol: 'openai_responses',
        toolScale: 0.834,
        historyCall: { single: 9, parallel: 10 },
      },
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-11-17 核对：https://developers.openai.com/api/docs/models/gpt-6.2-sol
      // 工具调用要求 Responses；拒绝 none，缓存读取价为输入价的 5%。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(2, 10, 0.1, 2.5),
      longContext: [GPT_61_62_SOL_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6-astra',
      displayName: 'GPT-6 Astra',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // Astra 的工具调用要求 Responses API。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(10, 50, 1, 12.5),
      longContext: [GPT_6_ASTRA_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6.1-sol',
      displayName: 'GPT-6.1 Sol',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-09-30 核对：https://developers.openai.com/api/docs/models/gpt-6.1-sol
      // 工具调用要求 Responses；不支持 none / minimal，缓存读取价为输入价的 5%。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(2, 10, 0.1, 2.5),
      longContext: [GPT_61_62_SOL_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6.1-terra',
      displayName: 'GPT-6.1 Terra',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-10-27 核对：https://developers.openai.com/api/docs/models/gpt-6.1-terra
      // 工具调用要求 Responses；官方另支持 none，产品只提供正向思考档位。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(1, 5, 0.05, 1.25),
      longContext: [GPT_61_TERRA_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6-sol',
      displayName: 'GPT-6 Sol',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 思考档位下的工具调用要求 Responses API。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(2, 10, 0.2, 2.5),
      longContext: [GPT_6_SOL_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-6-luna',
      displayName: 'GPT-6 Luna',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-10-02 核对：https://developers.openai.com/api/docs/models/gpt-6-luna
      // 官方另支持 none；产品只提供正向思考档位，未选择时沿用默认 medium。
      // 思考开启时的工具调用使用 Responses；Chat 仅在 none 下支持工具调用。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(0.1, 0.5, 0.01, 0.125),
      longContext: [GPT_6_LUNA_LONG],
    },
    {
      ...base,
      // 型号页只写明支持推理，未列出档位，不声明强度。
      ...thinksNoDial,
      id: 'gpt-6-cyber',
      displayName: 'GPT-6 Cyber',
      density: GPT_6_DENSITY,
      vendor: 'openai',
      // 2026-11-11 核对：https://developers.openai.com/api/docs/models/gpt-6-cyber
      // 须经 Trusted Access 批准后才能调用。
      ...OPENAI_RESPONSES,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(20, 100, 2, 25),
      longContext: [GPT_6_CYBER_LONG],
    },
    /*
     * ── OpenAI GPT-5.6 ──
     *
     * 官方价目页（2026-11-04 核对）的短上下文档，逐字：
     *
     * | 模型 | 输入 | 缓存输入 | 输出 |
     * |---|---|---|---|
     * | sol | $4.00 | $0.40 | $20.00 |
     * | terra | $2.00 | $0.20 | $12.00 |
     * | luna | $0.20 | $0.02 | $1.20 |
     * | cyber | $12.50 | $1.25 | $75.00 |
     *
     * Sol 为促销价，见 `gpt56Sol`。Sol / Terra / Luna 窗口 1.05M、最大输出 128K；Cyber 窗口 400K。
     * 四个型号在提示词超过 272K 后，整条请求输入 2 倍、输出 1.5 倍，缓存写入按高档未命中输入价的 1.25 倍。
     * 缓存写入只有 30 分钟（默认）与 12 小时两档，电脑端不请求 12 小时档；`cacheWrite1h` 取 30 分钟档的值。
     */
    {
      ...base,
      ...effort(GPT_56_EFFORTS),
      id: 'gpt-5.6-sol',
      ...OPENAI_RESPONSES,
      displayName: 'GPT-5.6 Sol',
      vendor: 'openai',
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      ...gpt56Sol(now),
    },
    {
      ...base,
      ...effort(GPT_56_EFFORTS),
      id: 'gpt-5.6-terra',
      ...OPENAI_RESPONSES,
      displayName: 'GPT-5.6 Terra',
      vendor: 'openai',
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(2, 12, 0.2, 2.5),
      longContext: [GPT_56_TERRA_LONG],
    },
    {
      ...base,
      ...effort(GPT_56_EFFORTS),
      id: 'gpt-5.6-luna',
      ...OPENAI_RESPONSES,
      displayName: 'GPT-5.6 Luna',
      vendor: 'openai',
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      pricing: usd(0.2, 1.2, 0.02, 0.25),
      longContext: [GPT_56_LUNA_LONG],
    },
    {
      ...base,
      ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
      id: 'gpt-5.6-cyber',
      ...OPENAI_RESPONSES,
      displayName: 'GPT-5.6 Cyber',
      vendor: 'openai',
      vision: true,
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
      pricing: usd(12.5, 75, 1.25, 15.625),
      longContext: [GPT_56_CYBER_LONG],
    },

    /*
     * ── Meta Muse ──
     *
     * 官方价目页与各型号页（2026-11-11 核对），Standard 模式，单位 $/百万：
     *
     * | 模型 | 输入 | 缓存输入 | 输出 | 思考档位 |
     * |---|---|---|---|---|
     * | muse-wonder-1.0 | 4.00 | 0.20 | 20.00 | minimal 至 max，默认 max |
     * | muse-spark-1.3 | 1.25 | 0.15 | 4.25 | minimal 至 max，默认 high |
     * | muse-ember-1.0 | 0.10 | 0.004 | 0.50 | minimal 至 max，默认 max；超过 200K 后 0.30 / 0.012 / 1.50 |
     *
     * 各款窗口 1,048,576；只有 Ember 的型号页写明最大输出 524,288，其余不申报。思考无法关闭。
     * 只收录各系列的最新版本；Spark 的旧版本与 Contributor 型号不收录。
     *
     * 三种协议的差别：Responses 以加密推理条目跨轮回放；Chat Completions 返回的 `reasoning_content` 为空，没有可回放的内容；
     * Messages 的 `output_config.effort` 只透传 low / medium / high / xhigh。缓存为自动前缀缓存，不收写入费，
     * Responses 与 Chat Completions 接受 `prompt_cache_key`。工具定义的 `strict` 默认为 false，保留原生的必填与可选结构。
     * 模型接受视频输入，本协议适配器尚未核实，不声明。
     */
    ...(
      [
        ['muse-wonder-1.0', 'Muse Wonder 1.0', usd(4, 20, 0.2), {}],
        ['muse-spark-1.3', 'Muse Spark 1.3', usd(1.25, 4.25, 0.15), {}],
        [
          'muse-ember-1.0',
          'Muse Ember 1.0',
          usd(0.1, 0.5, 0.004),
          { maxOutputTokens: 524_288, longContext: [MUSE_EMBER_LONG] },
        ],
      ] as const
    ).flatMap(([id, displayName, pricing, extra]): ModelSpec[] => {
      const chat: ModelSpec = {
        ...base,
        ...effort(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
        id,
        displayName,
        vendor: 'meta',
        vision: true,
        contextWindow: 1_048_576,
        maxOutputTokens: null,
        chatToolSchema: 'native',
        cacheRouting: 'prompt_cache_key',
        pricing,
        ...extra,
      }
      return [
        { ...chat, provider: 'openai_responses', reasoningEcho: 'encrypted_content' },
        chat,
        {
          ...chat,
          provider: 'anthropic_messages',
          thinking: 'adaptive_only',
          effortLevels: ['low', 'medium', 'high', 'xhigh'],
          cacheRouting: 'none',
        },
      ]
    }),

    /*
     * ── Google Gemini ──
     *
     * 官方定价页（2026-11-11 核对），单位 $/百万：
     *
     * | 模型 | 输入 | 输出 | 缓存 | 备注 |
     * |---|---|---|---|---|
     * | gemini-helium | 1.50 | 7.50 | 0.075 | 2026-12-18 核对；1M 窗口内不分档 |
     * | gemini-4-neon | 3.00 | 15.00 | 0.15 | 2026-11-26 核对；1M 窗口内不分档 |
     * | gemini-4-carbon | 2.00 | 10.00 | 0.10 | 促销至 2026-11-30，之后 4.00 / 20.00 / 0.20 |
     * | gemini-4-argon | 2.00 | 10.00 | 0.10 | 同上 |
     * | gemini-4-hydrogen | 1.50 | 7.50 | 0.075 | 1M 窗口内不分档 |
     * | gemini-3.1-pro-preview | 2.00 | 12.00 | 0.20 | >200k：4.00 / 18.00 / 0.40 |
     * | gemini-3.8-flash | 0.75 | 3.75 | 0.075 | 促销至 2026-12-31，之后 1.50 / 7.50 / 0.15 |
     * | gemini-3.6-flash | 0.75 | 3.75 | 0.075 | 同上 |
     *
     * gemini-3.7-flash 与 gemini-3.5-flash 已于 2026-10-08 弃用（请求分别路由到 3.8 与 3.6），不收录。
     *
     * **以下三点容易记错**：Flash 不是 0.3/2.5；Pro 有长上下文档；
     * Pro 的 id 是 `gemini-3.1-pro-preview`。
     *
     * 3.6 Flash 另有 `minimal`；3.8 Flash 与 3.1 Pro 从 `low` 起。
     * 3.x 给出 1,048,576 输入与 65,536 输出上限。Gemini 4 系列的输入、思考和输出共用 1M 窗口；
     * 当前 Chat 接入单次输出上限为 65,536，1M 长输出需另行接入后台续接。
     * Carbon 的型号页：思考档位 low / medium / high，只提供隐式缓存。
     * Hydrogen、Neon 与 Helium 均支持 low 至 xhigh，默认 high；只有 Helium 另支持 minimal。
     * 三款只提供隐式缓存，最小前缀 4,096。各型号同时登记兼容与原生两条协议条目。
     */
    ...(
      [
        {
          ...base,
          ...effort(['minimal', 'low', 'medium', 'high', 'xhigh']),
          id: 'gemini-helium',
          displayName: 'Gemini Helium',
          density: GEMINI_4_ARGON_DENSITY,
          vendor: 'google',
          vision: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          minCacheablePrefix: 4096,
          pricing: usd(1.5, 7.5, 0.075),
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high', 'xhigh']),
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          // 短指令实报 9,228，本地估算 27。额外输入按请求计一次，不按历史长度放大。
          cloudSwitchInput: {
            protocol: 'gemini_generate_content' as const,
            fixedTokens: 9201,
            historyCall: { single: 105, parallel: 90 },
          },
          density: GEMINI_4_ARGON_DENSITY,
          vendor: 'google',
          vision: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          minCacheablePrefix: 4096,
          pricing: usd(3, 15, 0.15),
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high']),
          id: 'gemini-4-carbon',
          displayName: 'Gemini 4 Carbon',
          cloudSwitchInput: {
            protocol: 'gemini_generate_content' as const,
            fixedTokens: 9188,
            historyCall: { single: 105, parallel: 91 },
          },
          density: GEMINI_4_ARGON_DENSITY,
          vendor: 'google',
          vision: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          minCacheablePrefix: 4096,
          pricing: gemini4Promo(now),
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high']),
          id: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          density: GEMINI_4_ARGON_DENSITY,
          vendor: 'google',
          vision: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          minCacheablePrefix: 4096,
          pricing: gemini4Promo(now),
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high', 'xhigh']),
          id: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          cloudSwitchInput: { protocol: 'gemini_generate_content' as const, fixedTokens: 9905 },
          density: GEMINI_4_ARGON_DENSITY,
          vendor: 'google',
          vision: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          minCacheablePrefix: 4096,
          pricing: usd(1.5, 7.5, 0.075),
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high']),
          id: 'gemini-3.1-pro-preview',
          displayName: 'Gemini 3.1 Pro Preview',
          vendor: 'google',
          vision: true,
          density: DEFAULT_DENSITY,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          pricing: usd(2, 12, 0.2),
          longContext: [GEMINI_31_PRO_LONG],
        },
        {
          ...base,
          ...effort(['low', 'medium', 'high']),
          id: 'gemini-3.8-flash',
          displayName: 'Gemini 3.8 Flash',
          vendor: 'google',
          vision: true,
          density: DEFAULT_DENSITY,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          pricing: geminiFlashPromo(now),
        },
        {
          ...base,
          ...effort(['minimal', 'low', 'medium', 'high']),
          id: 'gemini-3.6-flash',
          displayName: 'Gemini 3.6 Flash',
          vendor: 'google',
          vision: true,
          density: DEFAULT_DENSITY,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          chatReasoningProtocol: 'google_signatures' as const,
          chatToolSchema: 'native' as const,
          cacheRouting: 'none' as const,
          pricing: geminiFlashPromo(now),
        },
      ] satisfies ModelSpec[]
    ).flatMap((chat): ModelSpec[] => [chat, { ...chat, provider: 'gemini_generate_content' }]),

    // ── xAI ──
    // 2026-09-21 核对官方 4.7 文档：两种协议的缓存与历史回传方式不同；Fast 未开放公共 API。
    ...(['openai_chat_completions', 'openai_responses'] as const).map(
      (provider): ModelSpec => ({
        ...base,
        ...effort(['low', 'medium', 'high', 'xhigh']),
        id: 'grok-4.7',
        displayName: 'Grok 4.7',
        density: GROK_4_DENSITY,
        provider,
        vendor: 'xai',
        chatToolSchema: 'native',
        cacheRouting: provider === 'openai_responses' ? 'prompt_cache_key' : 'x_grok_conv_id',
        reasoningEcho: provider === 'openai_responses' ? 'encrypted_content' : 'none',
        vision: true,
        contextWindow: 500_000,
        maxOutputTokens: null,
        pricing: usd(2, 6, 0.5),
        longContext: [GROK_46_47_LONG],
      }),
    ),
    /*
     * xAI 官方价目表（2026-08）。两款均为 500K 窗口，**提示词达到 20 万后整条请求价格翻倍**：
     *
     * | 模型 | <200K | ≥200K |
     * |---|---|---|
     * | grok-4.6 | $2 / 缓存 $0.50 / 出 $6 | $4 / $1.00 / $12 |
     * | grok-4.5 | $2 / 缓存 $0.30 / 出 $6 | $4 / $0.60 / $12 |
     *
     * 目录填写 <200K 档（厂商公布的标准价），高档由 `GROK_46_47_LONG` 与 `GROK_45_LONG` 描述。
     *
     * 4.6 明确不设文本输出上限；4.5 页面也未声明独立输出上限，均不推测数值。
     */
    // xAI 的工具 schema 原生按 required/optional 严格采样；不要套用 OpenAI 的
    // 「全部 required + nullable」，否则模型会被迫为 probe_url 等可选参数臆造取值。
    // Chat Completions 使用 `x-grok-conv-id` 请求头，Responses 使用 `prompt_cache_key` 与加密推理回放。
    ...(['openai_chat_completions', 'openai_responses'] as const).map(
      (provider): ModelSpec => ({
        ...base,
        ...effort(['low', 'medium', 'high', 'xhigh']),
        id: 'grok-4.6',
        displayName: 'Grok 4.6',
        density: GROK_4_DENSITY,
        provider,
        vendor: 'xai',
        chatToolSchema: 'native',
        cacheRouting: provider === 'openai_responses' ? 'prompt_cache_key' : 'x_grok_conv_id',
        reasoningEcho: provider === 'openai_responses' ? 'encrypted_content' : 'none',
        vision: true,
        contextWindow: 500_000,
        maxOutputTokens: null,
        pricing: usd(2, 6, 0.5),
        longContext: [GROK_46_47_LONG],
      }),
    ),
    ...(['openai_chat_completions', 'openai_responses'] as const).map(
      (provider): ModelSpec => ({
        ...base,
        ...effort(['low', 'medium', 'high']),
        id: 'grok-4.5',
        displayName: 'Grok 4.5',
        density: GROK_4_DENSITY,
        provider,
        vendor: 'xai',
        chatToolSchema: 'native',
        cacheRouting: provider === 'openai_responses' ? 'prompt_cache_key' : 'x_grok_conv_id',
        reasoningEcho: provider === 'openai_responses' ? 'encrypted_content' : 'none',
        vision: true,
        contextWindow: 500_000,
        maxOutputTokens: null,
        pricing: usd(2, 6, 0.3),
        longContext: [GROK_45_LONG],
      }),
    ),

    // ── 阿里云百炼 Qwen（人民币标价）──
    /*
     * 官方模型页（2026-09）逐字，华北 2（北京），单位 ¥/百万：
     *
     * | 模型 | 窗口 | 最大输出 | 输入 | 输出 | 命中 | 输入模态 |
     * |---|---|---|---|---|---|---|
     * | qwen3.8-max | 1,000,000 | 131,072 | 12 | 36 | 1.5 | Image、Text、Video |
     * | qwen3.8-flash | 1,000,000 | 131,072 | 0.8 | 2.7 | 0.1 | Image、Text、Video |
     * | qwen3.8-omni-flash | 1,000,000 | 131,072 | 0.8 | 2.7 | 0.1 | Image、Text、Audio、Video |
     * | qwen3.7-max | 1,000,000 | 131,072 | 12 | 36 | 2.4 | Text |
     * | qwen3.7-plus | 1,000,000 | 131,072 | 2 | 8 | 0.4 | Image、Text、Video |
     * | qwen3.7-flash | 1,000,000 | 131,072 | 0.2 | 0.8 | 0.04 | Image、Text、Video |
     * | qwen3-vl-plus | 262,144 | 32,768 | 1 | 10 | 0.2 | Image、Text、Video |
     * | qwen3-vl-flash | 262,144 | 32,768 | 0.15 | 1.5 | 0.03 | Image、Text、Video |
     *
     * Omni Flash 的新加坡地域另有 ¥1.094 / ¥3.427 / 缓存 ¥0.117；此目录记北京价。
     *
     * qwen4-max（模型页与价目页 2026-11-16 核对，华北 2（北京））：上下文长度 1,000,000；最大输出长度（非思考模式）131,072；
     * 思考与最终回答的最大 Token 总数 262,144；输入 10 元、输出 30 元、显式/隐式缓存命中 0.5 元，只有 0<Token≤1M 一档；
     * 输入模态为文本、图像、视频。`reasoning_effort` 取 `low / high / xhigh`，默认 high；`preserve_thinking` 默认 true。
     * 显式缓存的创建价（5 分钟 12.5 元、1 小时 20 元）不填：本协议不发送缓存标记，只命中隐式缓存。
     *
     * **最大输出一列容易记错**：plus 与 flash 均为 131,072。
     *
     * `qwen3.7-max` 是本组中唯一只接受文本的模型：其日期快照版接受图片，基础版不接受，
     * 无法从名称区分，因此逐条按规格页填写，不按 id 前缀推断。
     *
     * Qwen3.8 的 Chat API 正向强度是 `low / medium / xhigh`，默认 xhigh；
     * 协议另有用于关闭思考的 `none`，产品不将其作为强度档位。
     * 同时默认保留思考，并要求按原顺序完整回放历史 `reasoning_content`。
     * 3.7 系是混合思考且默认开启，但没有同一组命名 effort 档；VL 两款默认关闭。
     *
     * `qwen3.8-max-prime` 不收录：价目页列有该模型（¥24 / ¥72），但无法获取其模型页，
     * 窗口与最大输出没有出处，而这两项不能留空。
     *
     * **`Qwen3.8-Flash-Next` 不是此处的 `qwen3.8-flash`，不要混淆。** 前者是开放权重
     * 版本（自部署，原生 256K，没有官方 API 定价），后者是托管服务的模型 id，
     * 1M 窗口与上表中对应行的价格均出自其模型页。目录收录的是可通过 API 调用的 id。
     */
    {
      ...base,
      ...effort(['low', 'high', 'xhigh']),
      id: 'qwen4-max',
      displayName: 'Qwen4-Max',
      vendor: 'alibaba',
      vision: true,
      video: true,
      contextWindow: 1_000_000,
      // max_tokens 同时限制思考与最终回答，思考模式的上限为 262,144。档位中没有关闭思考的取值，请求始终处于思考模式。
      maxOutputTokens: 262_144,
      pricing: cny(10, 30, 0.5),
      chatReasoningProtocol: 'qwen_preserved',
      chatToolSchema: 'openai_strict',
      cacheRouting: 'none',
    },
    {
      ...base,
      ...effort(['low', 'medium', 'xhigh']),
      id: 'qwen3.8-max',
      displayName: 'Qwen3.8 Max',
      vendor: 'alibaba',
      vision: true,
      video: true,
      // 视频时长按百炼视觉理解文档（2026-10-27 核对）：Qwen3.8 / 3.7 系列 2 秒至 2 小时，qwen3-vl-plus 2 秒至 1 小时。
      // 实测 qwen3.8-flash：0.5 秒与 7300 秒被拒，1.9 秒与 7100 秒正常。
      videoSeconds: { min: 2, max: 7200 },
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(12, 36, 1.5),
      chatReasoningProtocol: 'qwen_preserved',
      chatToolSchema: 'openai_strict',
      // 百炼是隐式前缀缓存，不接收 OpenAI 的 prompt_cache_key 路由提示。
      cacheRouting: 'none',
    },
    {
      ...base,
      ...effort(['low', 'medium', 'xhigh']),
      id: 'qwen3.8-flash',
      displayName: 'Qwen3.8 Flash',
      density: QWEN_3_8_FLASH_DENSITY,
      vendor: 'alibaba',
      vision: true,
      video: true,
      videoSeconds: { min: 2, max: 7200 },
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(0.8, 2.7, 0.1),
      chatReasoningProtocol: 'qwen_preserved',
      chatToolSchema: 'openai_strict',
      cacheRouting: 'none',
    },
    {
      ...base,
      ...effort(['low', 'medium', 'xhigh']),
      id: 'qwen3.8-omni-flash',
      displayName: 'Qwen3.8 Omni Flash',
      density: QWEN_3_8_OMNI_FLASH_DENSITY,
      vendor: 'alibaba',
      // 当前目录只声明已接通的图片与视频输入；音频输入由模型支持，但本协议适配器尚未接通。
      vision: true,
      video: true,
      // 全模态文档写明视频最长 2 小时，未写最短时长；实测 0.5 秒与 7300 秒被拒，1 秒与 7100 秒正常。
      videoSeconds: { min: 1, max: 7200 },
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(0.8, 2.7, 0.1),
      chatReasoningProtocol: 'qwen_preserved',
      chatToolSchema: 'openai_strict',
      cacheRouting: 'none',
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'qwen3.7-max',
      displayName: 'Qwen3.7 Max',
      vendor: 'alibaba',
      vision: false,
      video: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(12, 36, 2.4),
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'qwen3.7-plus',
      displayName: 'Qwen3.7 Plus',
      vendor: 'alibaba',
      vision: true,
      video: true,
      videoSeconds: { min: 2, max: 7200 },
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: { ...cny(1.6, 6.4, 0.32), note: '限时 8 折，原价 ¥2 / ¥8' },
      longContext: [QWEN_37_PLUS_LONG],
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'qwen3.7-flash',
      displayName: 'Qwen3.7 Flash',
      vendor: 'alibaba',
      vision: true,
      video: true,
      videoSeconds: { min: 2, max: 7200 },
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(0.2, 0.8, 0.04),
      longContext: QWEN_37_FLASH_LONG,
    },
    {
      ...base,
      ...noThinking,
      id: 'qwen3-vl-plus',
      displayName: 'Qwen3-VL Plus',
      vendor: 'alibaba',
      vision: true,
      video: true,
      videoSeconds: { min: 2, max: 3600 },
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      pricing: cny(1, 10, 0.2),
      longContext: QWEN_VL_PLUS_LONG,
    },
    {
      ...base,
      ...noThinking,
      id: 'qwen3-vl-flash',
      displayName: 'Qwen3-VL Flash',
      vendor: 'alibaba',
      vision: true,
      video: true,
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      pricing: cny(0.15, 1.5, 0.03),
      longContext: QWEN_VL_FLASH_LONG,
    },

    /*
     * ── 月之暗面（人民币标价）──
     *
     * Kimi API 人民币定价（K3.2 Flash 按 2026-12-22 公布的价格），单位 ¥/百万 token：
     *
     * | 模型 | 输入 | 输出 | 缓存命中 | 缓存写入（5min） | 缓存写入（1h） |
     * |---|---|---|---|---|---|
     * | kimi-k3.2-flash | 2 | 8 | 0.04 | 2 | 4 |
     * | kimi-k3.1-pro | 13 | 68 | 1.3 | 13 | 26 |
     * | kimi-k3.1-pro-highspeed | 26 | 136 | 1.3 | 26 | 52 |
     * | kimi-k3 | 20 | 100 | 2 | 20 | 40 |
     *
     * K3 系列始终思考，`reasoning_effort` 支持 low / high / max。
     * K3.2 Flash 未公布 API 单次输出上限，不以窗口大小代替。
     * K3 与 K3.1 Pro（含高速版）的 API 默认思考档位为 max，`max_completion_tokens`
     * 默认 131,072，最高 1,048,576，运行时按剩余上下文收紧。
     * Highspeed 与 K3.1 Pro 能力相同，输出速度约 2～3 倍。
     */
    ...[
      {
        id: 'kimi-k3.2-flash',
        displayName: 'Kimi K3.2 Flash',
        maxOutputTokens: null,
        pricing: { ...cny(2, 8, 0.04), cacheWrite5m: 2, cacheWrite1h: 4 },
      },
      {
        id: 'kimi-k3.1-pro',
        displayName: 'Kimi K3.1 Pro',
        maxOutputTokens: 1_048_576,
        pricing: { ...cny(13, 68, 1.3), cacheWrite5m: 13, cacheWrite1h: 26 },
      },
      {
        id: 'kimi-k3.1-pro-highspeed',
        displayName: 'Kimi K3.1 Pro Highspeed',
        maxOutputTokens: 1_048_576,
        pricing: { ...cny(26, 136, 1.3), cacheWrite5m: 26, cacheWrite1h: 52 },
      },
      {
        id: 'kimi-k3',
        displayName: 'Kimi K3',
        maxOutputTokens: 1_048_576,
        pricing: { ...cny(20, 100, 2), cacheWrite5m: 20, cacheWrite1h: 40 },
      },
    ].map(
      (model): ModelSpec => ({
        ...base,
        ...effort(['low', 'high', 'max']),
        ...model,
        vendor: 'moonshot',
        // 沿用 K3 保留式思考协议，多轮对话与工具调用均回传 `reasoning_content`。
        chatReasoningProtocol: 'preserved',
        vision: true,
        video: true,
        contextWindow: 1_048_576,
      }),
    ),

    /*
     * ── 智谱 ──
     *
     * 价目来源：智谱国内站价目表（2026-11-11 核对），单位 ¥/百万：
     *
     * | 模型 | 输入 | 缓存命中 | 输出 |
     * |---|---|---|---|
     * | glm-5.4 | 8 | 2 | 28 |
     * | glm-5.3 | 8 | 2 | 28 |
     * | glm-5.3-flash | 0.8 | 0.23 | 2.8 |
     * | glm-5.3-flashx | 2 | 0.57 | 7 |
     * | glm-5.2 | 8 | 2 | 28 |
     * | glm-4.7 | 2 | 0.4 | 8 |
     * | glm-5v-turbo | 5 | 1.2 | 22 |
     * | glm-4.6v | 1 | 0.2 | 3 |
     *
     * 5.4 的规格与价格按智谱模型页、国内站价目表核对（2026-12-06）。官方 Codex 模型目录
     * 写明窗口为 1,048,576；建议的客户端窗口 512,000 不是模型上限。
     *
     * 4.7 还按输入 32K、输出 200 双轴分档；两款视觉模型按输入 32K 分档。
     * 这些档位必须纳入计价，不能只将价目首行录入目录。
     *
     * **图片输入按价目页的分节填写**：文本模型一节中的三款（5.3 / 5.2 / 4.7）
     * 只接受文本，视觉模型一节中的（5v-turbo / 4.6v）接受图片。glm-5.3 的模型页
     * 另明确注明「当前不支持图片输入」。
     *
     * glm-5.3 的窗口 1M / 最大输出 131,072 与三档 `reasoning_effort`（默认 max、
     * 思考无法关闭）来自其模型规格页。5.2 同样支持 low / high / max。
     *
     * glm-5.3-flash 的模型页：1M 窗口、131,072 最大输出、原生多模态；
     * 与 5.3 同样支持 low / high / max。两款均要求思考始终开启、完整回放历史
     * `reasoning_content`，并用 `clear_thinking:false` 保留连续思考。
     *
     * glm-5v-turbo 的模型页：200K 窗口、128K 最大输出，接受图片、视频、文本与文件输入，
     * 思考为开关而非档位。glm-4.6v：128K 窗口、32K 最大输出。
     */
    ...[
      {
        id: 'glm-5.4',
        displayName: 'GLM-5.4',
        contextWindow: 1_048_576,
        vision: true,
        pricing: cny(8, 28, 2),
      },
      { id: 'glm-5.3', displayName: 'GLM-5.3', vision: false, pricing: cny(8, 28, 2) },
      {
        id: 'glm-5.3-flash',
        displayName: 'GLM-5.3 Flash',
        vision: true,
        pricing: cny(0.8, 2.8, 0.23),
      },
      {
        id: 'glm-5.3-flashx',
        displayName: 'GLM-5.3 FlashX',
        density: GLM_5_3_FLASHX_DENSITY,
        vision: true,
        pricing: cny(2, 7, 0.57),
      },
    ].flatMap((model): ModelSpec[] => {
      const chat: ModelSpec = {
        ...base,
        ...effort(['low', 'high', 'max']),
        contextWindow: 1_000_000,
        ...model,
        vendor: 'zhipu',
        video: model.vision,
        maxOutputTokens: 131_072,
        chatReasoningProtocol: 'glm_preserved',
        // 保留原生 required/optional；Flash 实测会把 strict 的 null 采样为字符串。
        chatToolSchema: 'native',
        cacheRouting: 'none',
      }
      const specs: ModelSpec[] = [
        chat,
        {
          ...chat,
          provider: 'openai_responses',
          // 官方 Responses 将 low/medium 映射为 high，xhigh 映射为 max。
          effortLevels: ['high', 'max'],
          reasoningEcho: 'reasoning_text_object',
          chatReasoningProtocol: 'preserved',
          cacheRouting: 'prompt_cache_key',
          video: false,
        },
      ]
      if (model.id === 'glm-5.4') {
        specs.push({
          ...chat,
          provider: 'anthropic_messages',
          thinking: 'always_on',
          chatReasoningProtocol: 'preserved',
          video: false,
        })
      }
      return specs
    }),
    {
      ...base,
      ...effort(['low', 'high', 'max']),
      id: 'glm-5.2',
      displayName: 'GLM-5.2',
      vendor: 'zhipu',
      chatReasoningProtocol: 'glm_preserved',
      vision: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      pricing: cny(8, 28, 2),
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'glm-4.7',
      displayName: 'GLM-4.7',
      vendor: 'zhipu',
      chatReasoningProtocol: 'glm_preserved',
      vision: false,
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
      pricing: cny(2, 8, 0.4),
      longContext: GLM_47_TIERS,
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'glm-5v-turbo',
      displayName: 'GLM-5V Turbo',
      vendor: 'zhipu',
      vision: true,
      video: true,
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
      pricing: cny(5, 22, 1.2),
      longContext: [GLM_5V_TURBO_LONG],
    },
    {
      ...base,
      ...thinksNoDial,
      id: 'glm-4.6v',
      displayName: 'GLM-4.6V',
      vendor: 'zhipu',
      vision: true,
      video: true,
      contextWindow: 128_000,
      maxOutputTokens: 32_768,
      pricing: cny(1, 3, 0.2),
      longContext: [GLM_46V_LONG],
    },

    // ── MiniMax ──
    // 默认端点是国内站（api.minimax.cn），两款模型均按人民币计价，不分长上下文档。
    ...[
      {
        id: 'MiniMax-M4',
        displayName: 'MiniMax M4',
        maxOutputTokens: 262_144,
        density: MINIMAX_M4_DENSITY,
        pricing: cny(5, 20, 0.3),
      },
      {
        id: 'MiniMax-M3.1-Flash',
        displayName: 'MiniMax M3.1 Flash',
        maxOutputTokens: 524_288,
        pricing: cny(1, 4, 0.1),
      },
    ].flatMap((model) =>
      (['openai_chat_completions', 'openai_responses', 'anthropic_messages'] as const).map(
        (provider): ModelSpec => ({
          ...base,
          ...effort(['low', 'medium', 'high', 'xhigh', 'max']),
          ...model,
          vendor: 'minimax',
          provider,
          thinking: provider === 'anthropic_messages' ? 'always_on' : 'reasoning_effort',
          chatReasoningProtocol: 'preserved',
          reasoningEcho: provider === 'openai_responses' ? 'reasoning_text' : 'none',
          vision: true,
          video: provider === 'openai_chat_completions',
          contextWindow: 1_000_000,
        }),
      ),
    ),
    {
      ...base,
      ...thinksNoDial,
      id: 'MiniMax-M3',
      displayName: 'MiniMax M3',
      vendor: 'minimax',
      chatReasoningProtocol: 'preserved',
      vision: true,
      video: true,
      contextWindow: 1_000_000,
      // OpenAI 兼容接口：推荐 131,072，参数最大可设 524,288。
      maxOutputTokens: 524_288,
      pricing: cny(2.1, 8.4, 0.42),
      longContext: [MINIMAX_M3_LONG],
    },
    // ── 阶跃星辰 ──
    ...(['openai_chat_completions', 'anthropic_messages'] as const).map(
      (provider): ModelSpec => ({
        ...base,
        ...effort(['low', 'medium', 'high']),
        id: 'step-5-preview',
        displayName: 'Step 5 Preview',
        vendor: 'stepfun',
        provider,
        thinking: provider === 'anthropic_messages' ? 'always_on' : 'reasoning_effort',
        chatToolSchema: 'native',
        cacheRouting: 'none',
        minCacheablePrefix: 256,
        vision: true,
        video: provider === 'openai_chat_completions',
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
        // 2026-10-14 起缓存命中为 ¥0.70；此前已调用过的账号仍按 ¥0.35 计。
        pricing: {
          ...cny(7, 20, 0.7),
          cacheWrite5m: 7,
          cacheWrite1h: 7,
          note: '2026-10-14 前已调用过的账号缓存命中按 ¥0.35 计',
        },
      }),
    ),
  ]
}

/**
 * 用户对模型参数的覆盖。字段均为可选，只写入修改过的字段。
 *
 * 落盘结构见 `runtime` 的 `StoredCatalogEntry`；此处再次声明，是因为
 * 合并必须发生在 `@qywork/ai`（适配器与计价都在该层），而该包无法引用 runtime。
 * 两处字段必须一致，修改一处时须同步检查另一处。
 */
export interface SpecOverride {
  displayName?: string
  vendor?: string
  contextWindow?: number
  maxOutputTokens?: number
  /**
   * 是否接受图片输入。**只能手动填写**，探针不探测该项：一次发送未报错
   * 不等于该链路稳定接受图片，而报错也无法区分是模型不接受图片还是本次参数有误。
   *
   * 该字段是第三方接口上模型的唯一配置入口：内置目录无法识别其自定义名称，
   * 目录中的取值为 `null`（不裁决）。填写 `false` 后才会拦截图片。
   */
  vision?: boolean
  input?: number
  output?: number
  /** 缓存命中价。 */
  cacheRead?: number
  /** 缓存写入价（5 分钟档）。 */
  cacheWrite?: number
  /**
   * 1 小时档的缓存写入价，只在配置文件中填写。覆盖中含单价而没有该项时取 5 分钟档的写入价，
   * 不取目录价：目录的 1 小时档价是官方价，与覆盖的单价不是同一来源。
   */
  cacheWrite1h?: number
  currency?: Currency
  /**
   * 价格倍率：目录的单价与长上下文各档乘以该值，币种取 `currency`，分档与时段折扣保留。
   * 云端内置模型按「官方价 × 倍率」计价，写入该项而不写单价，使运行面板与云端扣费按同一分档计算。
   * 目录中该型号没有单价时不生效。
   */
  scale?: number
  /** 分时段折扣，替换目录中的折扣。第三方接口的价格按计费公式折算得到，模型库界面不编辑该项。 */
  offPeak?: OffPeakDiscount
  /** 用量阶梯价，替换目录中的分档，与单价同一币种。第三方接口的价格按站点的分档折算得到，模型库界面不编辑该项。 */
  longContext?: readonly LongContextTier[]
  /**
   * 思考相关的三项是用户明确维护的模型规格。端点探测只判定某条链路是否透传思考控制参数，
   * 不覆盖官方档位或默认思考行为。
   */
  thinking?: ThinkingMode
  effortLevels?: EffortLevel[]
  thinksByDefault?: boolean
  /** 需要完整回传历史思考的自定义模型，必须显式声明回放协议。 */
  chatReasoningProtocol?: ChatReasoningProtocol
  /**
   * 回传推理原文。探针不覆盖该项（无法探测的内容不推测），只能手动填写：
   * 第三方接口以自定义模型名提供 DeepSeek 时，内置目录无法识别，该字段是唯一入口。
   */
  reasoningEcho?: ReasoningEcho
  /**
   * 缓存路由。当前探针不探测该项，只能由目录 seed 或用户明确填写。
   *
   * 它比思考参数更需要按端点覆盖：缓存能力是「端点 × 模型」组合的属性，
   * 同一个模型在不同第三方接口上结论不同，内置表只能提供 seed。
   */
  cacheRouting?: CacheRouting
  /**
   * 对应型号：模型库中的 id。第三方接口上的自定义名称按该型号的目录条目作为 seed（`lookupModel` 的 `base`），
   * 拉取时按目录编号或版本名称预选（`catalogBaseOf`），由用户确认或改选。
   */
  base?: string
  /** 来源标记：显示名称、对应型号、窗口与输出上限由云端同步写入。`applySpecOverride` 不读取该项。 */
  cloud?: true
}

/**
 * 将用户修改的参数叠加到目录条目上。**seed → 用户覆盖**，顺序唯一。
 *
 * 两条边界：
 *
 * - **只覆盖已填写的字段。** 缓存两档需要修改时单独填写，**不按 input 等比例推算**：
 *   推算结果是看似精确的错误数值，而各厂商的缓存定价比例并不相同
 *   （Anthropic 写入为 1.25x，DeepSeek 写入免费）。
 * - **`catalogued` 只在覆盖中包含单价时才设为 true。** 若只修改显示名就标记为
 *   「已收录」，计价仍为 0 而提醒消失：账本继续显示 $0，且不再有任何提示。
 * - **覆盖中含单价时移除目录中的长上下文档与时段折扣，单价即全部请求的价格。** 目录各档是按官方价填写的绝对单价，
 *   应用于第三方接口的价格或手动填写的单价时，长提示词按官方全价记账（同币种）或按另一币种的数字记账；时段折扣同理，
 *   第三方接口按固定倍率计费时不随时段打折。覆盖中的时段折扣与分档来自站点的计费规则，始终生效。
 *   需要保留官方的分档与折扣时写 `scale`：单价与各档按同一倍率换算为覆盖的币种；单价字段再覆盖其上。
 * - **覆盖中含单价时，1 小时档的写入价取 `cacheWrite1h`，未填写时取 5 分钟档的写入价。** 不要改为保留目录的
 *   1 小时档价：未收录型号的目录价是占位的 0，上游回报 1 小时档写入时金额归零。
 */
export function applySpecOverride(spec: ModelSpec, o: SpecOverride | undefined): ModelSpec {
  if (!o) return spec
  const base = scaledSpec(spec, o.scale)
  const unitPriced =
    o.input !== undefined ||
    o.output !== undefined ||
    o.cacheRead !== undefined ||
    o.cacheWrite !== undefined ||
    o.cacheWrite1h !== undefined
  const unit = base === spec && unitPriced
  const priced = o.input !== undefined || o.output !== undefined || base !== spec
  const { longContext: _long, offPeak: _offPeak, ...flat } = base
  return {
    ...(unit ? flat : base),
    ...(o.displayName ? { displayName: o.displayName } : {}),
    ...(o.vendor ? { vendor: o.vendor } : {}),
    ...(o.contextWindow ? { contextWindow: o.contextWindow } : {}),
    ...(o.maxOutputTokens ? { maxOutputTokens: o.maxOutputTokens } : {}),
    // 布尔值，`false` 是有效覆盖（即拦截图片），只能按 `undefined` 判定缺省。
    ...(o.vision !== undefined ? { vision: o.vision } : {}),
    ...(o.thinking ? { thinking: o.thinking } : {}),
    ...(o.chatReasoningProtocol ? { chatReasoningProtocol: o.chatReasoningProtocol } : {}),
    ...(o.reasoningEcho ? { reasoningEcho: o.reasoningEcho } : {}),
    ...(o.effortLevels ? { effortLevels: o.effortLevels } : {}),
    ...(o.cacheRouting ? { cacheRouting: o.cacheRouting } : {}),
    // `thinksByDefault` 是布尔值，`false` 是有效覆盖，只能按 `undefined` 判定缺省。
    ...(o.thinksByDefault !== undefined ? { thinksByDefault: o.thinksByDefault } : {}),
    ...(o.offPeak ? { offPeak: o.offPeak } : {}),
    ...(o.longContext ? { longContext: o.longContext } : {}),
    pricing: {
      ...base.pricing,
      ...(o.input !== undefined ? { input: o.input } : {}),
      ...(o.output !== undefined ? { output: o.output } : {}),
      ...(o.cacheRead !== undefined ? { cacheRead: o.cacheRead } : {}),
      ...(o.cacheWrite !== undefined ? { cacheWrite5m: o.cacheWrite } : {}),
      ...(unitPriced
        ? { cacheWrite1h: o.cacheWrite1h ?? o.cacheWrite ?? base.pricing.cacheWrite5m }
        : {}),
      ...(o.currency ? { currency: o.currency } : {}),
    },
    ...(priced ? { catalogued: true } : {}),
  }
}

/** 目录单价与长上下文各档乘以 `scale`。没有倍率、型号未收录（单价为占位的 0）或目录没有单价时原样返回（同一对象）。 */
function scaledSpec(spec: ModelSpec, scale: number | undefined): ModelSpec {
  const p = spec.pricing
  if (scale === undefined || spec.catalogued === false || p.input === null || p.output === null) {
    return spec
  }
  const by = (n: number) => round(n * scale)
  const maybe = (n: number | null) => (n === null ? null : by(n))
  return {
    ...spec,
    pricing: {
      ...p,
      input: by(p.input),
      output: by(p.output),
      cacheRead: maybe(p.cacheRead),
      cacheWrite5m: maybe(p.cacheWrite5m),
      cacheWrite1h: maybe(p.cacheWrite1h),
    },
    ...(spec.longContext
      ? {
          longContext: spec.longContext.map((t) => ({
            ...t,
            input: by(t.input),
            output: by(t.output),
            cacheRead: by(t.cacheRead),
            ...(t.cacheWrite5m !== undefined ? { cacheWrite5m: by(t.cacheWrite5m) } : {}),
            ...(t.cacheWrite1h !== undefined ? { cacheWrite1h: by(t.cacheWrite1h) } : {}),
          })),
        }
      : {}),
  }
}

/** 必须传入未覆盖的目录 seed；计价覆盖不会把未知档位变成已知。 */
export function declaredEffortLevels(
  seed: ModelSpec,
  override?: SpecOverride,
): EffortLevel[] | undefined {
  return override?.effortLevels ?? (seed.catalogued !== false ? seed.effortLevels : undefined)
}

/**
 * 运行时与模型选择器共用的规格合并。模型库声明档位，端点校验只能缩小该集合；
 * 只有未声明档位的模型才采用探测候选值。参数被接受不意味着它是独立的强度。
 */
export function applyTransportCapabilities(
  seed: ModelSpec,
  transport?: TransportCapabilities,
  override?: SpecOverride,
): ModelSpec {
  const declared = applySpecOverride(seed, override)
  // Messages 与 Gemini 原生适配器始终发送原生 schema；运行时与检测应报告实际发送策略。
  const spec =
    declared.provider === 'anthropic_messages' || declared.provider === 'gemini_generate_content'
      ? { ...declared, chatToolSchema: 'native' as const }
      : declared
  if (!transport) return spec
  const levels = declaredEffortLevels(seed, override)
  return {
    ...spec,
    ...(seed.catalogued === false && override?.thinking === undefined && transport.thinking
      ? { thinking: transport.thinking }
      : {}),
    ...(transport.effortLevels
      ? {
          effortLevels:
            levels?.filter((level) => transport.effortLevels!.includes(level)) ??
            transport.effortLevels,
        }
      : {}),
    ...(transport.effort === false ? { effortLevels: [] } : {}),
  }
}

/** 全部内置模型。提供默认规格与计价，不限制未收录模型的接入或探测。 */
export function builtinCatalog(now = Date.now()): ModelSpec[] {
  return [...claudeCatalog(), ...deepseekCatalog(), ...mimoCatalog(), ...openAiCompatCatalog(now)]
}

/**
 * 查询目录。
 *
 * **先按 `(id, provider)` 精确匹配：同一个模型在不同协议下的请求字段不同。**
 * DeepSeek 的三条协议分别使用 thinking + reasoning_effort、reasoning.effort、
 * output_config.effort，因此目录允许同 id 按 provider 分开声明。
 *
 * 若只按 id 查找（`.find(m => m.id === id)`），同 id 的多个条目中始终只命中先声明的一条，
 * 而声明顺序与正确性无关。
 *
 * `base` 是模型库覆盖中的对应型号（`SpecOverride.base`）：第三方接口上的自定义名称按该型号的目录条目取得规格，
 * 显示名称仍为自定义名称。调用方必须传入与覆盖层相同的 `base`，否则各处取得的窗口与档位不一致。
 */
export function lookupModel(
  id: string,
  provider: ProviderKind,
  now = Date.now(),
  base?: string,
): ModelSpec {
  if (base !== undefined && base !== id) {
    const seed = lookupModel(base, provider, now)
    return seed.catalogued === false ? unknownModel(id, provider) : { ...seed, id, displayName: id }
  }
  const all = builtinCatalog(now)
  const exact = all.find((m) => m.id === id && m.provider === provider)
  if (exact) return exact

  const found = all.find((m) => m.id === id)
  // provider 与内置目录不符时（例如经第三方接口以 openai 兼容协议调用 claude），
  // 保留能力约束但改写 provider：协议由用户配置决定，不由模型名决定。
  //
  // 该分支**只保留能力约束，不保证能力属实**：改写了 provider 的条目描述的是
  // 另一种协议下的行为。因此它是后备处理，不代表支持；需要准确规格时，在目录中
  // 为该协议单独添加条目。
  if (found) {
    // 切换协议时不继承 Responses 的指令位置、工具条目、独立音频与客户端视频引用，也不继承 Claude 原生延迟加载。
    const {
      leadingDeveloperMessage: _developer,
      additionalTools: _responsesOnly,
      nativeToolDeferral: _nativeDeferred,
      audio: _audio,
      ...constraints
    } = found
    if (found.density.video && 'referenceTokens' in found.density.video) {
      const { audio: _rule, ...density } = found.density
      return { ...constraints, provider, video: false, density: { ...density, video: null } }
    }
    return { ...constraints, provider }
  }
  return unknownModel(id, provider)
}

/**
 * 该 spec 在**当前协议**上能否实际发送思考强度。
 *
 * 用于 `lookupModel` 的后备分支：目录中没有「Claude + 兼容协议」的条目时，
 * 该分支保留 Claude 的能力约束、只改写 `provider`，**只保留约束、
 * 不保证能力属实**。因此 `effortLevels` 仍为五档，但兼容协议不发送 Anthropic
 * 的 `output_config.effort`；界面若按五档渲染 chip，选择后不会有任何效果。
 *
 * 判据按协议区分：
 * - `anthropic`：适配器只要 `effortLevels` 非空即发送 `output_config.effort`。
 * - `openai_responses`：只能通过 `reasoning.effort` 发送。
 * - `gemini_generate_content`：只能通过 `thinkingConfig.thinkingLevel` 发送，参数格式同为命名档位。
 * - `openai_chat_completions`：`reasoning_effort`（OpenAI 的字段）或 `deepseek_thinking`
 *   （DeepSeek 需要同时发送两个字段），其余均无法发送。
 *
 * 与 `openai-compat.ts` 的 `buildReasoning` 是同一判断的两种用途：
 * 本函数判定能否发送，`buildReasoning` 决定使用哪些字段。修改一处时须同步检查另一处。
 */
export function effortIsTransmittable(spec: ModelSpec): boolean {
  if (spec.effortLevels.length === 0) return false
  if (spec.provider === 'anthropic_messages') return true
  if (spec.provider === 'openai_responses' || spec.provider === 'gemini_generate_content')
    return spec.thinking === 'reasoning_effort'
  return spec.thinking === 'reasoning_effort' || spec.thinking === 'deepseek_thinking'
}

/** 该 spec 在当前协议上可选的思考档位；无法发送时为空数组。模型列表与派发校验共用。 */
export function transmittableEffortLevels(spec: ModelSpec): EffortLevel[] {
  return effortIsTransmittable(spec) ? spec.effortLevels : []
}

/** 历史中的推理在该 spec 的协议上是否发送、发送哪种。 */
export interface ReasoningReplay {
  /** 思考正文回放到哪些 assistant 消息上。有原生条目的消息不再附带正文。 */
  text: 'none' | 'tool_turns' | 'all'
  /** 原生推理条目（带签名的思考块、加密推理）是否回放。 */
  opaque: boolean
  /** Google 签名属于返回的内容片段；工具表或更早上下文变化后仍须随原片段回传。 */
  signatures?: 'google_chat_signature'
}

/**
 * 历史推理的发送规则。**装配点的裁剪与各适配器的转换共用此规则**：两处分别判定时，
 * 估算计入的推理与实际发送的推理不一致，本地估算因此系统性地多出整段思考。
 *
 * - `anthropic`：带签名的思考块原样回放；Claude 不接受缺少签名的思考文字（静默丢弃），
 *   只有 `preserved` 系端点接受文字。
 * - `openai_responses`：由 `reasoningEcho` 声明，加密条目与文字条目二选一。
 * - `openai_chat_completions`：`reasoning_content` 字段，工具调用轮次始终携带（DeepSeek 思考模式
 *   缺少即返回 400，其余端点忽略该字段）；Google 回传签名，其余保留思考协议回传所有正文。
 * - `gemini_generate_content`：签名始终随原片段回传，缺少工具调用的签名返回 400；思考摘要不回传。
 */
export function reasoningReplay(spec: ModelSpec): ReasoningReplay {
  if (spec.provider === 'anthropic_messages') {
    const preserved =
      spec.chatReasoningProtocol === 'deepseek_preserved' ||
      spec.chatReasoningProtocol === 'preserved'
    return { opaque: true, text: preserved ? 'all' : 'none' }
  }
  if (spec.provider === 'openai_responses') {
    const text =
      spec.reasoningEcho === 'reasoning_text' || spec.reasoningEcho === 'reasoning_text_object'
    return { opaque: spec.reasoningEcho === 'encrypted_content', text: text ? 'all' : 'none' }
  }
  if (
    spec.provider === 'gemini_generate_content' ||
    spec.chatReasoningProtocol === 'google_signatures'
  ) {
    return { opaque: true, text: 'none', signatures: 'google_chat_signature' }
  }
  return { opaque: false, text: spec.chatReasoningProtocol === 'standard' ? 'tool_turns' : 'all' }
}

/** 一次请求可能包含多次独立计价的推理。 */
export interface CostUsage extends InferenceUsage {
  inferenceSteps?: readonly InferenceUsage[]
}

interface InferenceUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens?: number | null
  /** 全部缓存写入量，含 1 小时档。 */
  cacheWriteTokens?: number | null
  /** 其中按 1 小时档写入的部分。 */
  cacheWrite1hTokens?: number | null
}

/**
 * 按用量取价的依据。单价**按计费时刻与本次请求的大小取值**，不按创建 adapter 的时刻取值。
 *
 * adapter 每个 run 创建一次，而 run 可能持续很长时间：DeepSeek 的高峰时段每天有两段，
 * 08:55 开始、运行超过 09:00 的 run，若按创建 adapter 的时刻取价，整轮都会按空闲价计费。
 * 计费按请求逐次调用（`agent/loop/attempt.ts` 每收到一次 usage 计算一次），
 * 调用方传入的时刻即对应该次请求结束的时刻。
 *
 * 提示词大小同理：它随请求逐次增长，长上下文档必须按**本次请求**的大小判定，
 * 按整个 run 的最大值或首次请求的值判定都会使部分请求计价错误。
 * 三项之和才是本次请求的提示词大小：三个数互不重叠，遗漏缓存写入项会使长上下文档
 * 在冷启动请求上判定失效，而冷启动正是写入量最大的请求。
 */
function usageContext(usage: CostUsage, now: number): PriceContext {
  return {
    now,
    promptTokens: usage.inputTokens + (usage.cachedTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    outputTokens: usage.outputTokens,
  }
}

/** 本次请求计价时生效的条件，与同一时刻的 `computeCost` 为同一次判定。 */
export function costTerms(spec: ModelSpec, usage: CostUsage, now = Date.now()): PriceTerms {
  return priceTerms(spec, usageContext(usage, now))
}

/**
 * 按 usage 计算本次请求的费用。
 *
 * **币种为 `spec.pricing.currency`，不一定是美元**：阿里、月之暗面、智谱、
 * DeepSeek 等按人民币标价。本函数只返回数值，币种由调用方一并记入账本。
 */
export function computeCost(spec: ModelSpec, usage: CostUsage, now = Date.now()): number {
  // 按每次推理选择阶梯价，合计后仅舍入一次。
  if (usage.inferenceSteps?.length) {
    return round(
      usage.inferenceSteps.reduce((sum, step) => sum + inferenceCost(spec, step, now), 0),
    )
  }
  return round(inferenceCost(spec, usage, now))
}

function inferenceCost(spec: ModelSpec, usage: InferenceUsage, now: number): number {
  const p = priceAt(spec, usageContext(usage, now))
  // 请求中的断点不带有效期，第三方接口可改写为 1 小时档，上游按实际档位计费。上游回报分档时按分档计价；
  // 未回报（`cacheWrite1hTokens` 为空）时全部写入按 5 分钟档计。
  const writes1h = usage.cacheWrite1hTokens ?? 0
  const writes5m = Math.max(0, (usage.cacheWriteTokens ?? 0) - writes1h)
  // 沿用运行用量中「0 表示金额不明」的约定；没有单价时不估算订阅费用。
  if (p.input === null || p.output === null || p.cacheRead === null || p.cacheWrite5m === null) {
    return 0
  }
  if (writes1h > 0 && p.cacheWrite1h === null) return 0
  const total =
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      (usage.cachedTokens ?? 0) * p.cacheRead +
      writes5m * p.cacheWrite5m +
      writes1h * (p.cacheWrite1h ?? 0)) /
    1e6
  return total
}
