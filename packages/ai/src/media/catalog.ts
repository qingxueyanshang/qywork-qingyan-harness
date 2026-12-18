/**
 * 生成模型目录：每个生成模型在某条生成协议上支持的操作、参考图数量上限与参数。
 *
 * 按「模型 id × 协议」精确匹配，或使用该模型已声明的协议映射；其他组合使用协议默认规格。
 * 字段与对话目录不同：生成模型的思考档位由各型号的参数表声明，不使用对话配置。
 *
 * 只收录官方模型：各厂商当前最新一代，以及第三方接口仍普遍提供的上一代（gpt-image-2、gpt-image-2.5）。
 * 未收录的型号仍可经接口调用，使用协议默认的参数表；扩展渠道保存的规格由登记的渠道解析（`extension.ts`）。
 *
 * 参数使用接口自身的字段名，不做跨厂商统一。生成质量 `quality` 与分辨率 `size` 分别声明；
 * 火山的尺寸可写 `size: 2K`，百炼可写 `size: 2048*2048`，各自遵守接口约束。
 * 用户参数原样发给接口，发送前按本表校验（`params.ts`）；水印默认关闭，由生成入口显式补齐。
 *
 * 条目逐条与官方文档核对，核对日期写在每组上方。
 *
 * 价格按接口回报的计量计算，不在本地估算用量。单价逐条与官方价格页核对；按分辨率、清晰度等分档的，
 * 按回报的规格取档；无法取得档位或没有价目时金额记 0，界面显示 N/A。不写入未核实的单价：
 * 账本中虚构的金额与真实金额无法区分。
 */

import {
  type BuiltinMediaKind,
  type ChannelSpec,
  type CloudModelSpec,
  type Currency,
  isBuiltinMediaKind,
  type MediaInputLimits,
  type MediaKind,
  type MediaMeterParams,
  type MediaOperation,
  type MediaParamSpec,
  type MediaPriceSchedule,
  type MediaPriceTerm,
  type MediaQuote,
  type MediaUnit,
  type MentionStyle,
  mediaKindOutput,
  resolveMediaParam,
  type StoredMediaSpec,
  type UnitPrice,
} from '@qywork/core'
import { ARK_AUDIO_DEFAULT, SEED_AUDIO } from './catalog-ark-audio.ts'
import { GOOGLE_XAI_DEFAULTS, GOOGLE_XAI_MODELS } from './catalog-google-xai.ts'
import { HAPPYWAN_MODELS } from './catalog-happywan.ts'
import { MIMO_AUDIO_MODELS, MIMO_SPEECH_DEFAULT } from './catalog-mimo-audio.ts'
import { MINIMAX_AUDIO_MODELS, MINIMAX_VOICE } from './catalog-minimax-audio.ts'
import { MINIMAX_IMAGE_DEFAULT, MINIMAX_IMAGE_MODELS } from './catalog-minimax-image.ts'
import { MINIMAX_VIDEO_DEFAULT, MINIMAX_VIDEO_MODELS } from './catalog-minimax-video.ts'
import { PIXVERSE_VIDEO_DEFAULT, PIXVERSE_VIDEO_MODELS } from './catalog-pixverse-video.ts'
import { QWEN_AUDIO_MODELS } from './catalog-qwen-audio.ts'
import { type MediaAdapterFactory, mediaChannelOf, mediaProtocolOf } from './extension.ts'
import { seedream55Price } from './seedream-price.ts'
import type { MediaUsage } from './types.ts'

/**
 * 界面上一项「宽高比 × 分辨率」对应的尺寸取值。省略 `ratio` 表示宽高比由模型决定；省略 `tier` 表示没有档位；
 * 省略 `value` 表示不发送该参数。
 */
export interface MediaShape {
  ratio?: string
  tier?: string
  value?: string
}

/** 宽高比，顺序即界面上的显示顺序。 */
const RATIOS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'] as const

/**
 * 按档位计算各宽高比的尺寸：总像素取档位边长的平方，宽、高向下取整为 16 的倍数，
 * 因此总像素不超过该档。调用方须保证每档都在接口文档的像素范围内（目录测试逐项核对）。
 *
 * `shorthand`：接口接受档位简写（「2K」）时，「自动」即简写本身，宽高比由模型决定；不接受时「自动」取值为 `auto`，
 * 未提供 `auto` 则不发送。`maxSide`：单边上限，超出时按比例缩小到上限以内。
 */
function sizeTable(opts: {
  tiers: readonly { tier: string; side: number }[]
  sep: 'x' | '*'
  shorthand: boolean
  auto?: string
  maxSide?: number
}): MediaShape[] {
  const out: MediaShape[] = opts.shorthand ? [] : [opts.auto ? { value: opts.auto } : {}]
  const down16 = (n: number) => Math.floor(n / 16) * 16
  for (const { tier, side } of opts.tiers) {
    if (opts.shorthand) out.push({ tier, value: tier })
    for (const ratio of RATIOS) {
      const [a, b] = ratio.split(':').map(Number) as [number, number]
      const w = side * Math.sqrt(a / b)
      const h = side * Math.sqrt(b / a)
      const fit = Math.min(1, (opts.maxSide ?? Number.POSITIVE_INFINITY) / Math.max(w, h))
      out.push({ ratio, tier, value: `${down16(w * fit)}${opts.sep}${down16(h * fit)}` })
    }
  }
  return out
}

const TIER_1K = { tier: '1K', side: 1024 }
const TIER_2K = { tier: '2K', side: 2048 }

export interface MediaModelSpec {
  id: string
  displayName: string
  vendor: string | null
  kind: MediaKind
  operations: readonly MediaOperation[]
  /** 提示词字符上限；仅在官方文档明确给出时声明。 */
  maxPromptLength?: number
  /**
   * 参考图、参考视频的数量上限与传递方式（首尾帧不计入）。传递方式由目录声明，不按模型名推测：
   * OpenAI 的修改使用 multipart `/edits`，其余均放入 JSON。
   * `types`：同一协议下各厂商的素材类型名不同时（百炼上的万相与可灵），写明各用途在请求中的类型名；省略时使用协议的类型名。
   */
  inputs: MediaInputLimits
  params: readonly MediaParamSpec[]
  /** false 表示协议默认规格：目录与保存的渠道规格中都没有该型号。 */
  catalogued: boolean
  /**
   * 官方单价，按接口回报的计量计算金额。以下情形没有单价，金额不明：协议默认、按 id 回退到其他协议（第三方接口价格不同）、
   * 接口不回报计量的模型（OpenAI 语音合成）。接口直接回报扣费金额的模型（可灵官方）无需单价。
   */
  price?: MediaPrice
  /**
   * 提示词中指代第 n 个参考素材的写法（`{n}` 从 1 起，按类别分别计数），使用接口原生写法。
   * 画布把 `@` 引用与手写的素材编号都编译为该写法；大模型的本轮快照中也列出该写法。未登记的模型按素材名写入提示词，手写编号按原文发送。
   */
  mention?: MentionStyle
  /** 已核实的其他协议映射；未声明的协议不继承原生参数与能力。 */
  mappings?: Partial<Record<MediaKind, MediaMapping>>
  /** 通用视频端点中厂商扩展字段的请求结构。 */
  videoFormat?: 'dashscope' | 'ark' | 'veo' | 'kling-omni'
  /**
   * 请求中的型号名。目录 id 与接口的型号名不同时使用该值（如型号名与其他类别的目录 id 重名，目录 id 加后缀区分）；
   * 省略时使用配置中的型号名。
   */
  apiModel?: string
  /**
   * 各尺寸所属的分辨率档位：键为 `size` 的取值。参数表中没有分辨率参数、档位由尺寸决定的型号声明，
   * 计量按此取得档位（`meterParamsOf`）。
   */
  resolutionBySize?: Readonly<Record<string, string>>
  /** 百炼新音频端点及输入结构；省略时使用原有 Qwen-TTS 多模态端点。 */
  speechFormat?: 'qwen-audio-tts' | 'qwen-audio-next'
}

type MediaMapping = Partial<
  Pick<MediaModelSpec, 'operations' | 'inputs' | 'params' | 'videoFormat'>
>

export interface MediaPrice {
  currency: Currency
  /** 每百万输入、输出 Token 单价，与实际用量计价共用。 */
  tokenRates?: { input: number; output: number }
  /** 公布的结构化价目表，供云端后台与账号界面按倍率折算展示。 */
  schedule?: MediaPriceSchedule | ((at?: number) => MediaPriceSchedule)
  /** 缺少计价所需的计量时返回 null。 */
  cost(u: MediaUsage): number | null
  /**
   * 按发送前已确定的参数与输入推算计量，供界面在发送前显示本次花费（`quoteMedia`）。
   * 计量须待接口回报才能确定的（按 token 计价、档位由接口决定、计费秒数含输入视频时长）不实现，或返回 null。
   * 推算的计量必须与接口成功后回报的计量口径一致，否则发送前显示的金额与账本不一致。
   */
  usageOf?(params: Record<string, unknown>, inputs: MediaInputCount): MediaUsage | null
  /** 无确定报价时，为预留积分提供有依据的用量上限；不用于展示花费或实际结算。 */
  usageCap?(params: Record<string, unknown>, inputs: MediaInputCount): MediaUsage
}

/** 一次请求中参考图与参考视频的数量（首尾帧计入图）。 */
export interface MediaInputCount {
  images: number
  videos: number
}

/**
 * 发送前的花费：计量由 `usageOf` 按参数推算（未填写的参数取目录中的接口默认值），金额由同一个 `cost` 计算。
 * Token 用量未知时返回单价；其余无法推算或金额不明的情形返回 null。
 */
export function quoteMedia(
  spec: MediaModelSpec,
  params: Record<string, unknown>,
  inputs: MediaInputCount,
): MediaQuote | null {
  const price = spec.price
  if (!price) return null
  if (price.tokenRates)
    return { cost: null, currency: price.currency, tokenRates: price.tokenRates }
  if (!price.usageOf) return null
  const defaults: Record<string, unknown> = {}
  for (const p of spec.params) {
    const value = resolveMediaParam(p, '', params, inputs.images).default
    if (value !== undefined) defaults[p.name] = value
  }
  const usage = price.usageOf({ ...defaults, ...params }, inputs)
  const cost = usage ? price.cost(usage) : null
  return cost !== null && cost > 0 ? { cost, currency: price.currency } : null
}

/** 读取官方价的结构化价目表；未声明时返回 null。 */
export function mediaPriceSchedule(
  price: MediaPrice | undefined,
  at = Date.now(),
): MediaPriceSchedule | null {
  if (!price?.schedule) return null
  return typeof price.schedule === 'function' ? price.schedule(at) : price.schedule
}

/** 按倍率折算价目表中的各项单价，保留最多 6 位小数。 */
export function scaleMediaSchedule(
  schedule: MediaPriceSchedule,
  ratio: number,
): MediaPriceSchedule {
  return {
    unit: schedule.unit,
    items: schedule.items.map((item) => ({
      ...(item.label !== undefined ? { label: item.label } : {}),
      rate: Math.round(item.rate * ratio * 1e6) / 1e6,
    })),
  }
}

/**
 * 一次生成的金额。接口直接回报扣费金额时以回报为准，其次按目录单价计算；两者均无时金额记 0（金额不明）。
 */
export function mediaCost(
  spec: MediaModelSpec,
  usage: MediaUsage,
): { cost: number; currency: Currency } {
  if (usage.billed) return { cost: usage.billed.amount, currency: usage.billed.currency }
  const currency = spec.price?.currency ?? 'USD'
  const cost = spec.price?.cost(usage)
  return { cost: cost !== null && cost !== undefined && cost > 0 ? cost : 0, currency }
}

/** 按档位取单价。档位不在表中（接口回报了表外的规格）时返回 undefined，金额按不明处理。 */
function tier(rates: Record<string, number>, key: string | undefined): number | undefined {
  return key === undefined ? undefined : rates[key]
}

/**
 * 按张计价。`output` 给出每张输出图的单价（可按计量分档），`input` 是每张参考图的单价，
 * `firstInputFree` 表示首张参考图免费（火山 Seedream 5.0 Pro）。
 */
function perImage(
  currency: Currency,
  output: (u: MediaUsage) => number | undefined,
  input: { rate: number; firstInputFree?: boolean } | null = null,
): MediaPrice {
  return {
    currency,
    cost(u) {
      const rate = output(u)
      if (u.images === undefined || rate === undefined) return null
      const inputs = u.inputImages ?? 0
      const billedInputs = input?.firstInputFree ? Math.max(inputs - 1, 0) : inputs
      return u.images * rate + billedInputs * (input?.rate ?? 0)
    },
  }
}

/** 按秒计价，单价按计量分档。 */
function perSecond(currency: Currency, rate: (u: MediaUsage) => number | undefined): MediaPrice {
  return {
    currency,
    cost(u) {
      const r = rate(u)
      return u.seconds === undefined || r === undefined ? null : u.seconds * r
    },
  }
}

/** 按每百万输出 token 计价，单价按计量分档（Seedance）。 */
function perMillionOutputTokens(
  currency: Currency,
  rate: (u: MediaUsage) => number | undefined,
): MediaPrice {
  return {
    currency,
    cost(u) {
      const r = rate(u)
      return u.outputTokens === undefined || r === undefined ? null : (u.outputTokens * r) / 1e6
    },
  }
}

// ── 价格（2026-09-26 核对官方价格页，不计免费额度；除万相视频 3.0 外均为原价）──
// OpenAI「Pricing」图像生成：GPT Image 2、2.5 与 2.6 文字输入 $5、图片输入 $8、图片输出 $30，每百万 token
// （2026-10-22 核对 2，2026-11-05 核对 2.6）；
// Images API 不计缓存输入。
const imageTokenPrice = (
  currency: Currency,
  text: number,
  image: number,
  output: number,
): MediaPrice => ({
  currency,
  schedule: {
    unit: '1m_tokens',
    items: [
      { label: '文字输入', rate: text },
      { label: '图片输入', rate: image },
      { label: '图片输出', rate: output },
    ],
  },
  cost: (u) =>
    u.outputTokens === undefined
      ? null
      : ((u.inputTextTokens ?? 0) * text +
          (u.inputImageTokens ?? 0) * image +
          u.outputTokens * output) /
        1e6,
})
const flatImagePrice = (currency: Currency, rate: number): MediaPrice => ({
  ...perImage(currency, () => rate),
  schedule: { unit: 'image', items: [{ rate }] },
})
const gptImagePrice = imageTokenPrice('USD', 5, 8, 30)
// MiniMax 价格页（2026-11-11 核对）：H3-Image 文本输入 ¥15、图片输入 ¥10、图片输出 ¥25，每百万 token；
// Highspeed 的图片输入 ¥20、图片输出 ¥50。4K 的限时五折截至 2026-11-18，不计入。
// 火山方舟「模型价格」：Seedream 5.0 Pro 单图 ≤ 261 万像素 ¥0.30、> 261 万像素 ¥0.60，输入图首张免费、第 2 张起 ¥0.02；
// 像素按 `output_tokens`（像素总数 / 256）折算每张。Flash 每张 ¥0.12，输入图免费。
const seedreamTieredPrice = (
  low: number,
  high: number,
  input: { rate: number; firstInputFree?: boolean },
): MediaPrice => ({
  ...perImage(
    'CNY',
    (u) =>
      u.outputTokens === undefined || !u.images
        ? undefined
        : (u.outputTokens * 256) / u.images <= 2_610_000
          ? low
          : high,
    input,
  ),
  schedule: {
    unit: 'image',
    items: [
      { label: '1K/1.5K', rate: low },
      { label: '2K', rate: high },
      { label: input.firstInputFree ? '参考图（第 2 张起）' : '参考图', rate: input.rate },
    ],
  },
})
const seedreamFlashPrice: MediaPrice = {
  ...flatImagePrice('CNY', 0.12),
  // 每次生成一张，输入图免费。
  usageOf: (_params, inputs) => ({ images: 1, inputImages: inputs.images }),
}
// 百炼「模型调用价格」：千问图像 3.0 Pro 输出 1k ¥0.25、2k ¥0.5，3.0 输出 ¥0.18，输入均 ¥0.02 每张；
// 发送前按指定尺寸计算档位，成功后仍按接口回报的 `output_image_type` 记账。
const qwenImagePrice = (rates: Record<string, number>): MediaPrice => {
  const r1 = rates.qima_output_1k
  const r2 = rates.qima_output_2k
  return {
    ...perImage('CNY', (u) => tier(rates, u.imageTier), { rate: 0.02 }),
    schedule: {
      unit: 'image',
      items:
        r1 !== undefined && r2 !== undefined && r1 === r2
          ? [
              { label: '输出', rate: r1 },
              { label: '参考图', rate: 0.02 },
            ]
          : [
              ...Object.entries(rates).map(([k, rate]) => ({
                label: k === 'qima_output_1k' ? '1K' : k === 'qima_output_2k' ? '2K' : k,
                rate,
              })),
              { label: '参考图', rate: 0.02 },
            ],
    },
    usageOf: (p, inputs) => {
      const size = typeof p.size === 'string' ? /^(\d+)\*(\d+)$/.exec(p.size) : null
      if (!size) return null
      const pixels = Number(size[1]) * Number(size[2])
      if (!(pixels > 0)) return null
      return {
        images: Number(p.n),
        inputImages: inputs.images,
        imageTier: pixels <= 2_250_000 ? 'qima_output_1k' : 'qima_output_2k',
      }
    },
  }
}
// 千问图像 2.1 Pro（2026-10-14 核对官方型号页）：北京地域每张输出 ¥0.25，参考图不另计费。
// 2.1 Turbo（2026-11-11 核对价格页）：北京地域每张输出 ¥0.1。
const qwenImage21Price = (rate: number): MediaPrice => ({
  ...flatImagePrice('CNY', rate),
  usageOf: (p) => ({ images: Number(p.n) }),
})
// 万相图像 2.7 Pro ¥0.50、2.7 ¥0.20 每张，只按输出计费。
// 万相视频 3.0 Prime 480P ¥0.45、720P ¥0.9、1080P ¥1.8 每秒；计费秒数含输入视频时长。
// 3.0 原价 ¥0.3、¥0.6、¥1.2，价目页标「限时 7 折」且未写截止日期（2026-11-11 核对），目录按折后价填写。
const wanVideoPrice = (rates: Record<string, number>): MediaPrice => ({
  ...perSecond('CNY', (u) => tier(rates, u.resolution)),
  schedule: {
    unit: 'second',
    items: Object.entries(rates).map(([label, rate]) => ({ label, rate })),
  },
  // 有参考视频时计费秒数含输入视频时长，发送前无法确定，不估算；-1（由模型决定）同样不估算。
  usageOf: (p, inputs) => {
    const seconds = Number(p.duration)
    if (inputs.videos > 0 || !(seconds > 0) || typeof p.resolution !== 'string') return null
    return { seconds, resolution: p.resolution.toLowerCase() }
  },
})
/** Seedance 每百万 token 单价：同价分辨率以斜线分组，每组依次为不含、含参考视频的价格。 */
function seedancePrice(rates: Record<string, [number, number]>): MediaPrice {
  const tiers = Object.entries(rates)
  const byResolution = new Map(
    tiers.flatMap(([group, pair]) => group.split('/').map((r) => [r, pair] as const)),
  )
  return {
    ...perMillionOutputTokens(
      'CNY',
      (u) => byResolution.get(u.resolution ?? '')?.[u.videoInput ? 1 : 0],
    ),
    schedule: {
      unit: '1m_tokens',
      items: tiers.flatMap(([label, [plain, withVideo]]) => [
        { label, rate: plain },
        { label: `${label}（含视频）`, rate: withVideo },
      ]),
    },
  }
}
// 百炼「模型调用价格」：千问语音合成 3 按输入字符 ¥0.8 每万字符（一个汉字计 2 个字符，接口回报值已按此计算），输出不计费。
const qwenSpeechPrice: MediaPrice = {
  currency: 'CNY',
  schedule: { unit: '10k_chars', items: [{ rate: 0.8 }] },
  cost: (u) => (u.characters === undefined ? null : (u.characters / 10_000) * 0.8),
}
// 百炼「模型调用价格」：可灵 3.0 按秒，按清晰度（std 720P / pro 1080P / 4k）、有无声音、有无参考视频分档。
// 无声 ¥0.6 / ¥0.8 / ¥3.0，有声 ¥0.9 / ¥1.2 / ¥3.0；Omni 有参考视频（仅支持无声）时与有声同价；Turbo 固定有声 ¥0.8 / ¥1.0。
const KLING_SILENT = { '720p': 0.6, '1080p': 0.8, '4k': 3.0 }
const KLING_SOUND = { '720p': 0.9, '1080p': 1.2, '4k': 3.0 }
const KLING_ITEMS: readonly MediaPriceTerm[] = [
  { label: '无声 720p', rate: 0.6 },
  { label: '无声 1080p', rate: 0.8 },
  { label: '有声 720p', rate: 0.9 },
  { label: '有声 1080p', rate: 1.2 },
  { label: '4k', rate: 3.0 },
]
/** 百炼上可灵的清晰度档位与接口回报的 `SR` 的对应关系（`videoUsage` 将 `SR` 规整为 `720p` / `1080p` / `4k`）。 */
const KLING_MODE_RESOLUTION: Record<string, string> = { std: '720p', pro: '1080p', '4k': '4k' }
const klingBailianPrice = (
  rates: (u: MediaUsage) => Record<string, number> | undefined,
  items: readonly MediaPriceTerm[],
): MediaPrice => ({
  ...perSecond('CNY', (u) => {
    const table = rates(u)
    return table ? tier(table, u.resolution) : undefined
  }),
  schedule: { unit: 'second', items },
  // 有参考视频时时长由输入视频决定（编辑）或另有上限，不估算。
  usageOf: (p, inputs) => {
    const seconds = Number(p.duration)
    const resolution = KLING_MODE_RESOLUTION[String(p.mode)]
    if (inputs.videos > 0 || !(seconds > 0) || !resolution) return null
    return { seconds, resolution, ...(typeof p.audio === 'boolean' ? { audio: p.audio } : {}) }
  },
})

// ── OpenAI GPT Image（2026-09-25 核对 developers.openai.com 图像生成指南与 edits 参考）──
const gptImageParams: readonly MediaParamSpec[] = [
  {
    name: 'size',
    label: '尺寸',
    type: 'string',
    pattern: '^(auto|\\d+x\\d+)$',
    default: 'auto',
    sizeLimits: { minPixels: 655360, maxPixels: 8294400, maxRatio: 3, maxSide: 3840, multiple: 16 },
    // 4K 档按总像素上限（3840x2160）取边长 2880；21:9 等宽幅另受单边 3840 限制。
    shapes: sizeTable({
      tiers: [TIER_1K, TIER_2K, { tier: '4K', side: 2880 }],
      sep: 'x',
      shorthand: false,
      auto: 'auto',
      maxSide: 3840,
    }),
    description: '输出尺寸；auto 由模型决定',
  },
  {
    name: 'quality',
    label: '生成质量',
    type: 'enum',
    values: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
    valueLabels: { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', auto: '自动' },
    default: 'auto',
    description: '生成质量档位，影响细节、耗时与费用，不改变输出分辨率',
  },
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 10,
    default: 1,
    description: '一次生成的张数',
  },
  {
    name: 'output_format',
    label: '输出格式',
    advanced: true,
    type: 'enum',
    values: ['png', 'jpeg', 'webp'],
    default: 'png',
    rules: [{ when: { params: { background: ['transparent'] } }, values: ['png', 'webp'] }],
    description: '输出格式',
  },
  {
    name: 'output_compression',
    label: '压缩质量',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 100,
    rules: [{ when: { params: { output_format: ['png'] } }, available: false }],
    description: 'jpeg / webp 的压缩质量',
  },
  {
    name: 'background',
    label: '背景',
    advanced: true,
    type: 'enum',
    values: ['transparent', 'opaque', 'auto'],
    valueLabels: { transparent: '透明', opaque: '不透明', auto: '自动' },
    default: 'auto',
    rules: [{ when: { params: { output_format: ['jpeg'] } }, values: ['opaque', 'auto'] }],
    description: '背景；transparent 须搭配 png 或 webp',
  },
]
// GPT Image 2（2026-10-22 核对图像生成指南与模型页）：尺寸约束与 2.5 相同；质量只到 high；
// 透明背景已停用，请求 transparent 时接口返回 400；不接受 input_fidelity。
const gptImage2Params: readonly MediaParamSpec[] = gptImageParams.map((p) => {
  if (p.name === 'quality') return { ...p, values: ['low', 'medium', 'high', 'auto'] }
  if (p.name !== 'background') return p
  const { rules: _rules, ...rest } = p
  return { ...rest, values: ['opaque', 'auto'], description: '背景' }
})

// GPT Image 2.6 Sunburst / Flare（2026-11-05 核对图像生成指南、generations 与 edits 参考）：质量档位与 2.5 相同；
// 尺寸与背景的约束官方只对 2.5 写明，沿用 2.5。新增 complexity（low / medium / high，指南写明省略时为 high，
// 不另计费）与 GIF 输出：只在生成接口可用，frame_count 取 generations 参考的 2–16（指南写 2–64，以接口参数表为准），
// frame_duration_ms 取指南的 20–2000 毫秒，GIF 不接受自定义 output_compression。
// 不收录 SVG 输出：SVG 另按编写模型的费率计 token，官方未给出该费率，按图像单价记账会得出错误的金额。
const NOT_GIF = ['png', 'jpeg', 'webp']
const gptImage26Params: readonly MediaParamSpec[] = [
  ...gptImageParams.map((p): MediaParamSpec => {
    if (p.name === 'output_format') {
      // 两条规则依次收紧：修改接口不输出 GIF；透明背景只能是 png 或 webp。透明背景一条须在后。
      return {
        ...p,
        values: [...NOT_GIF, 'gif'],
        rules: [{ when: { operations: ['edit'] }, values: NOT_GIF }, ...(p.rules ?? [])],
        description: '输出格式；gif 仅生成时可用',
      }
    }
    if (p.name === 'output_compression') {
      return {
        ...p,
        rules: [{ when: { params: { output_format: ['png', 'gif'] } }, available: false }],
      }
    }
    return p
  }),
  {
    name: 'complexity',
    label: '复杂度',
    type: 'enum',
    values: ['low', 'medium', 'high'],
    valueLabels: { low: '低', medium: '中', high: '高' },
    default: 'high',
    description: '构图规划的投入，与生成质量 quality 分别设置；不另计费',
  },
  {
    name: 'frame_count',
    label: '帧数',
    advanced: true,
    type: 'integer',
    min: 2,
    max: 16,
    default: 9,
    operations: ['generate'],
    rules: [{ when: { params: { output_format: NOT_GIF } }, available: false }],
    description: 'GIF 的帧数，仅 output_format 为 gif 时有效',
  },
  {
    name: 'frame_duration_ms',
    label: '帧时长',
    advanced: true,
    type: 'integer',
    min: 20,
    max: 2000,
    default: 200,
    operations: ['generate'],
    rules: [{ when: { params: { output_format: NOT_GIF } }, available: false }],
    description: 'GIF 每帧时长（毫秒），按 10 毫秒取整，仅 output_format 为 gif 时有效',
  },
]

// ── MiniMax H3-Image（2026-11-11 核对「文生图」「图片编辑」接口）──
// 接口为 OpenAI 形状的 `/v1/images/generations` 与 multipart `/v1/images/edits`，同步返回，默认返回 24 小时有效的地址。
// 尺寸只提供「宽x高」：省略尺寸时接口按 4K 出图。不提供 `aspect_ratio` 与 `area`，两者与「宽x高」互斥。
const h3ImageParams: readonly MediaParamSpec[] = [
  {
    name: 'size',
    label: '尺寸',
    type: 'string',
    pattern: '^\\d+x\\d+$',
    default: '2048x2048',
    sizeLimits: { minPixels: 655_360, maxPixels: 20_000_000, maxRatio: 3 },
    shapes: sizeTable({
      tiers: [TIER_1K, TIER_2K, { tier: '4K', side: 4096 }],
      sep: 'x',
      shorthand: false,
    }).filter((s) => s.value !== undefined),
    description: '输出尺寸，宽x高；总像素 655,360 至 20,000,000，宽高比不超过 3:1',
  },
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 10,
    default: 1,
    description: '一次生成的张数',
  },
  {
    name: 'output_format',
    label: '输出格式',
    advanced: true,
    type: 'enum',
    values: ['png', 'jpeg', 'webp'],
    default: 'jpeg',
    description: '输出格式',
  },
  {
    name: 'output_compression',
    label: '压缩质量',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 100,
    default: 95,
    rules: [{ when: { params: { output_format: ['png'] } }, available: false }],
    description: 'jpeg / webp 的压缩质量',
  },
  {
    name: 'aigc_watermark',
    label: '水印',
    advanced: true,
    type: 'boolean',
    default: false,
    description: '在图片上添加可见的 AIGC 标识',
  },
]

// ── Meta Muse Image（2026-11-11 核对「Image generation」与价目页）──
// 接口为 OpenAI 形状的 `/v1/images/generations`，默认返回 `b64_json`；每张生成的图片 $0.01，与提示词长度和 reasoning_strength 无关。
// `size` 只决定宽高比，实际像素由模型决定；接口拒绝未列出的顶层字段。
// 修改接口的 multipart 字段名要求为 `image` 或 `image[N]`，与本协议适配器发送的字段名不同，只登记生成。
const museImageParams: readonly MediaParamSpec[] = [
  {
    name: 'size',
    label: '尺寸',
    type: 'string',
    pattern: '^\\d+x\\d+$',
    sizeLimits: { minPixels: 1, maxPixels: 4096 ** 2, maxRatio: 16 },
    shapes: sizeTable({ tiers: [TIER_1K], sep: 'x', shorthand: false }),
    description: '宽x高，只决定宽高比，实际像素由模型决定；不填写时使用默认宽高比',
  },
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 10,
    default: 1,
    description: '一次生成的张数',
  },
  {
    name: 'reasoning_strength',
    label: '生成质量',
    type: 'enum',
    values: ['high', 'low'],
    valueLabels: { high: '高', low: '低' },
    default: 'high',
    description: 'high 经多轮完善后返回，low 一轮后返回、速度较快；不影响价格',
  },
  {
    name: 'output_format',
    label: '输出格式',
    advanced: true,
    type: 'enum',
    values: ['webp', 'png', 'jpeg'],
    default: 'webp',
    description: '输出格式',
  },
]

// ── 火山方舟 Seedream 5.0（2026-09-25 核对方舟「图片生成 API」与模型列表）──
const seedreamParams: readonly MediaParamSpec[] = [
  {
    name: 'size',
    label: '尺寸',
    type: 'string',
    pattern: '^(1K|1\\.5K|2K|\\d+x\\d+)$',
    default: '2K',
    sizeLimits: {
      minPixels: 921600,
      maxPixels: 4624220,
      maxRatio: 16,
      tiers: { '1K': 1024 ** 2, '1.5K': 1536 ** 2, '2K': 2048 ** 2 },
    },
    shapes: sizeTable({
      tiers: [TIER_1K, { tier: '1.5K', side: 1536 }, TIER_2K],
      sep: 'x',
      shorthand: true,
    }),
    description: '输出尺寸；只写档位时宽高比写在提示词中，由模型决定',
  },
  {
    name: 'output_format',
    label: '输出格式',
    advanced: true,
    type: 'enum',
    values: ['png', 'jpeg'],
    default: 'jpeg',
    rules: [{ when: { params: { background: ['transparent'] } }, values: ['png'], default: 'png' }],
    description: '输出格式',
  },
  {
    name: 'background',
    label: '背景',
    advanced: true,
    type: 'enum',
    values: ['transparent', 'opaque'],
    valueLabels: { transparent: '透明', opaque: '不透明' },
    default: 'opaque',
    operations: ['edit'],
    description: '透明背景，仅在输入一张带透明通道的图片时可用，输出为 png',
    available: false,
    rules: [{ when: { imageCount: 1 }, available: true }],
  },
  {
    name: 'watermark',
    label: '水印',
    advanced: true,
    type: 'boolean',
    default: false,
    description: '在右下角添加「AI 生成」水印',
  },
]

// Seedream 5.5 的 4K 规格使用明确宽高，不发送 4K 档位简写；输出格式默认 png。
// 透明背景不限输入：文生图与参考图生图均可，参考图不需要透明通道；auto 由模型按提示词与输出格式决定。
// jpeg 与 transparent 同时出现时接口报错。不支持组图与流式输出。
const seedream55Params: readonly MediaParamSpec[] = seedreamParams.map((p): MediaParamSpec => {
  if (p.name === 'size')
    return {
      ...p,
      sizeLimits: { ...p.sizeLimits!, maxPixels: 8_294_400 },
      shapes: [
        ...p.shapes!,
        { tier: '4K', ratio: '16:9', value: '3840x2160' },
        { tier: '4K', ratio: '9:16', value: '2160x3840' },
      ],
    }
  if (p.name === 'output_format') return { ...p, default: 'png' }
  if (p.name !== 'background') return p
  const { operations: _operations, available: _available, ...rest } = p
  return {
    ...rest,
    values: ['auto', 'transparent', 'opaque'],
    valueLabels: { auto: '自动', transparent: '透明', opaque: '不透明' },
    default: 'auto',
    rules: [{ when: { params: { output_format: ['jpeg'] } }, values: ['auto', 'opaque'] }],
    description: '背景；transparent 输出带透明通道的 png，auto 由模型按提示词与输出格式决定',
  }
})

// ── 百炼千问图像 3.0（2026-09-25 核对「千问图像生成与编辑 API」）──
const qwenImageParams: readonly MediaParamSpec[] = [
  {
    name: 'size',
    label: '尺寸',
    type: 'string',
    pattern: '^\\d+\\*\\d+$',
    sizeLimits: { minPixels: 512 ** 2, maxPixels: 2048 ** 2, maxRatio: 8 },
    shapes: sizeTable({ tiers: [TIER_1K, TIER_2K], sep: '*', shorthand: false }),
    description: '输出尺寸，宽与高以星号分隔；不填写时由模型决定',
  },
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 6,
    default: 1,
    description: '一次生成的张数',
  },
  {
    name: 'negative_prompt',
    label: '排除内容',
    advanced: true,
    type: 'string',
    maxLength: 500,
    description: '不希望出现的内容，最多 500 字',
  },
  {
    name: 'seed',
    label: '随机种子',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 2147483647,
    description: '随机种子；同一种子与提示词得到相近结果',
  },
  {
    name: 'prompt_extend',
    label: '提示词扩写',
    advanced: true,
    type: 'boolean',
    default: true,
    description: '由模型扩写提示词',
  },
  {
    name: 'prompt_extend_mode',
    label: '扩写方式',
    advanced: true,
    type: 'enum',
    values: ['direct', 'agent'],
    valueLabels: { direct: '直接扩写', agent: '智能扩写' },
    default: 'direct',
    rules: [
      { when: { operations: ['edit'] }, values: ['direct'] },
      { when: { params: { prompt_extend: [false] } }, available: false },
    ],
    description: '扩写方式',
  },
  {
    name: 'enable_thinking',
    label: '思考',
    advanced: true,
    type: 'boolean',
    default: true,
    rules: [{ when: { params: { prompt_extend: [false] } }, available: false }],
    description: '生成前先推理；仅开启提示词扩写时生效',
  },
  {
    name: 'watermark',
    label: '水印',
    advanced: true,
    type: 'boolean',
    default: false,
    description: '添加「Qwen-Image」水印',
  },
]

// 2.1 Pro 与 2.1 Turbo（2026-11-11 核对同一 API，两款的参数在 2.1 系列下合并说明）：最多 10 张参考图，不支持 negative_prompt。
// 透明背景由提示词控制，输出 PNG；接口未提供 background、output_format 或独立 mask 字段。
const qwenImage21Params = qwenImageParams.filter((p) => p.name !== 'negative_prompt')

/**
 * 百炼万相 2.7 图像（2026-09-30 核对「万相-图像生成与编辑 2.7 API 参考」）。
 * Pro 支持 1K / 2K / 4K（4K 仅限文生图），普通版仅支持 1K / 2K，可用档位由调用方通过 `pro` 指定。
 */
function wanImageParams(pro: boolean): readonly MediaParamSpec[] {
  return [
    {
      name: 'size',
      label: '尺寸',
      type: 'string',
      pattern: pro ? '^(1K|2K|4K|\\d+\\*\\d+)$' : '^(1K|2K|\\d+\\*\\d+)$',
      default: '2K',
      sizeLimits: {
        minPixels: 768 ** 2,
        maxPixels: (pro ? 4096 : 2048) ** 2,
        maxRatio: 8,
        tiers: { '1K': 1024 ** 2, '2K': 2048 ** 2, ...(pro ? { '4K': 4096 ** 2 } : {}) },
      },
      rules: [
        {
          when: { operations: ['edit'] },
          sizeLimits: {
            minPixels: 768 ** 2,
            maxPixels: 2048 ** 2,
            maxRatio: 8,
            tiers: { '1K': 1024 ** 2, '2K': 2048 ** 2, '4K': 4096 ** 2 },
          },
        },
      ],
      shapes: sizeTable({
        tiers: pro ? [TIER_1K, TIER_2K, { tier: '4K', side: 4096 }] : [TIER_1K, TIER_2K],
        sep: '*',
        shorthand: true,
      }),
      description:
        '输出尺寸，宽与高以星号分隔；只写档位时文生图输出正方形，有输入图时沿用最后一张输入图的宽高比' +
        (pro ? '；有输入图时最大 2K，4K 仅限文生图' : ''),
    },
    ...wanImageRest,
  ]
}

const wanImageRest: readonly MediaParamSpec[] = [
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 4,
    default: 1,
    description: '一次生成的张数',
  },
  {
    name: 'thinking_mode',
    label: '思考',
    advanced: true,
    type: 'boolean',
    default: true,
    operations: ['generate'],
    description: '生成前先推理，仅对文生图生效',
  },
  {
    name: 'seed',
    label: '随机种子',
    advanced: true,
    type: 'integer',
    min: 0,
    max: 2147483647,
    description: '随机种子；同一种子与提示词得到相近结果',
  },
  {
    name: 'watermark',
    label: '水印',
    advanced: true,
    type: 'boolean',
    default: false,
    description: '添加水印',
  },
]

// ── 百炼万相 3.0 视频（2026-09-25 核对「万相 3.0 视频生成 API」）──
const wanVideoParams: readonly MediaParamSpec[] = [
  {
    name: 'ratio',
    label: '宽高比',
    type: 'enum',
    values: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    default: 'adaptive',
    description: '画幅；adaptive 按输入自动适配，竖版使用 9:16',
  },
  {
    name: 'resolution',
    label: '分辨率',
    type: 'enum',
    values: ['1080P', '720P', '480P'],
    default: '1080P',
    description: '分辨率',
  },
  {
    name: 'duration',
    label: '时长',
    type: 'integer',
    min: 2,
    max: 30,
    auto: -1,
    default: 5,
    description: '时长（秒），2 到 30；-1 表示由模型决定；有参考视频时上限由输入决定',
  },
  { name: 'audio', label: '声音', type: 'boolean', default: true, description: '是否生成声音' },
  {
    name: 'seed',
    label: '随机种子',
    advanced: true,
    type: 'integer',
    min: -1,
    max: 2147483647,
    description: '随机种子；同一种子得到相近结果',
  },
  {
    name: 'prompt_extend',
    label: '提示词扩写',
    advanced: true,
    type: 'boolean',
    default: true,
    description: '由模型扩写提示词',
  },
  {
    name: 'watermark',
    label: '水印',
    advanced: true,
    type: 'boolean',
    default: false,
    description: '添加水印',
  },
]

/** Seedance 2.6 与 2.5 系列共用任务类型与参数限制，分辨率按型号指定。 */
function seedanceOmniParams(resolutions: readonly string[]): readonly MediaParamSpec[] {
  return [
    {
      name: 'ratio',
      label: '宽高比',
      type: 'enum',
      values: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      default: 'adaptive',
      description: '画幅；首帧、首尾帧、编辑、延长时只能取 adaptive',
      rules: [
        { when: { operations: ['image_to_video', 'first_last_frame'] }, values: ['adaptive'] },
        {
          when: { params: { omni_reference_task_type: ['edit', 'extend'] } },
          values: ['adaptive'],
        },
      ],
    },
    {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: resolutions,
      default: '720p',
      description: '分辨率',
    },
    {
      name: 'duration',
      label: '时长',
      type: 'integer',
      min: 4,
      max: 30,
      auto: -1,
      default: -1,
      description: '时长（秒），4 到 30；-1 表示由模型决定；编辑时只能取 -1',
      rules: [{ when: { params: { omni_reference_task_type: ['edit'] } }, values: [-1] }],
    },
    {
      name: 'omni_reference_task_type',
      label: '任务类型',
      type: 'enum',
      values: ['auto', 'reference', 'edit', 'extend'],
      valueLabels: { auto: '自动', reference: '参考生成', edit: '编辑', extend: '延长' },
      default: 'auto',
      operations: ['reference_to_video', 'video_to_video'],
      rules: [{ when: { operations: ['reference_to_video'] }, values: ['auto', 'reference'] }],
      description:
        '有参考素材时的任务类型：reference 参考生成、edit 编辑参考视频、extend 延长参考视频；显式指定时，参数不合规会在提交时报错，不扣费',
    },
    {
      name: 'generate_audio',
      label: '声音',
      type: 'boolean',
      default: true,
      description: '是否生成同步声音',
    },
    {
      name: 'return_last_frame',
      label: '返回尾帧',
      type: 'boolean',
      default: false,
      description: '同时返回尾帧图（jpeg，尺寸和水印设置与视频一致），可用作下一段视频的首帧',
    },
    {
      name: 'output_format',
      type: 'enum',
      label: '输出格式',
      advanced: true,
      values: ['mp4', 'mov'],
      default: 'mp4',
      description: '输出格式；mov 色彩精度高、播放兼容性差',
    },
    {
      name: 'watermark',
      label: '水印',
      advanced: true,
      type: 'boolean',
      default: false,
      description: '在右下角添加「AI 生成」水印',
    },
  ]
}

/**
 * 火山方舟 Seedance 2.0 系列（2026-09-25 核对方舟「创建视频生成任务 API」逐参数的「模型支持」与模型列表）。
 * 与 2.5 的差别：时长上限 15，画幅不受输入限制，没有 `omni_reference_task_type` 与 `output_format`；
 * 可用清晰度因型号而异，由调用方传入。
 */
function seedance20Params(resolutions: readonly string[]): readonly MediaParamSpec[] {
  return [
    {
      name: 'ratio',
      label: '宽高比',
      type: 'enum',
      values: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      default: 'adaptive',
      description: '画幅；adaptive 按输入或提示词自动选择',
    },
    {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: resolutions,
      default: '720p',
      description: '分辨率',
    },
    {
      name: 'duration',
      label: '时长',
      type: 'integer',
      min: 4,
      max: 15,
      auto: -1,
      description: '时长（秒），4 到 15；-1 表示由模型决定',
    },
    {
      name: 'generate_audio',
      label: '声音',
      type: 'boolean',
      default: true,
      description: '是否生成同步声音',
    },
    {
      name: 'return_last_frame',
      label: '返回尾帧',
      type: 'boolean',
      default: false,
      description: '同时返回尾帧图（jpeg，与视频同尺寸、无水印），可用作下一段视频的首帧',
    },
    {
      name: 'watermark',
      label: '水印',
      advanced: true,
      type: 'boolean',
      default: false,
      description: '在右下角添加「AI 生成」水印',
    },
  ]
}

/**
 * 百炼上的可灵 3.0（2026-09-25 核对百炼「可灵视频生成 API 参考」）。仅在北京地域开放。
 * 与万相使用同一端点，但 `media[].type` 的取值不同（参考图为 `refer`，视频分为 `feature` 与 `base`），见目录的 `types`。
 * 不支持 `input` 中的多镜头、主体与负向提示词字段：多镜头可写入提示词，官方允许将负向描述写入提示词。
 */
function klingBailianParams(opts: { modes: readonly string[]; audio: boolean }): MediaParamSpec[] {
  return [
    {
      name: 'mode',
      label: '清晰度',
      type: 'enum',
      values: opts.modes,
      valueLabels: { std: '720P', pro: '1080P', '4k': '4K' },
      default: 'pro',
      description: '清晰度档位：std 为 720P，pro 为 1080P，4k 为 4K',
    },
    {
      name: 'aspect_ratio',
      label: '宽高比',
      type: 'enum',
      values: ['16:9', '9:16', '1:1'],
      default: '16:9',
      operations: ['text_to_video', 'reference_to_video', 'video_to_video'],
      description: '画幅；编辑视频时沿用输入视频的宽高比，此参数无效',
    },
    {
      name: 'duration',
      label: '时长',
      type: 'integer',
      min: 3,
      max: 15,
      default: 5,
      description: '时长（秒）；有参考视频时 3 到 10，编辑视频时沿用输入视频时长，此参数无效',
      rules: [
        { when: { operations: ['video_to_video'] }, max: 10 },
        {
          when: { operations: ['video_to_video'], params: { video_type: ['base'] } },
          available: false,
        },
      ],
    },
    ...(opts.audio
      ? [
          {
            name: 'audio',
            label: '声音',
            type: 'boolean',
            default: false,
            description: '是否生成声音；输入中有视频时只能取 false',
            rules: [{ when: { operations: ['video_to_video'] }, values: [false] }],
          } as const,
        ]
      : []),
  ]
}

/**
 * 百炼上可灵的参考视频以 `media[].type` 区分用途，接口没有单独的参数字段。此处以该参数交由大模型选择，
 * 百炼适配器将其写入视频项的类型，不作为参数发送。取值为接口原值。
 */
const klingBailianVideoType: MediaParamSpec = {
  name: 'video_type',
  label: '视频用途',
  type: 'enum',
  values: ['feature', 'base'],
  valueLabels: { feature: '参考生成', base: '编辑视频' },
  default: 'feature',
  operations: ['video_to_video'],
  description:
    '参考视频的用途：feature 用作特征参考（参考镜头、风格，或生成上一 / 下一镜头），base 用作待编辑视频',
}

/**
 * 可灵开放平台官方接口的 3.0（2026-09-25 核对 kling.ai/document-api 的 3.0、3.0 Omni、3.0 Turbo 各页）。
 * 参数均在 `settings` 中；画幅仅在文生视频时可设，首帧、首尾帧沿用首帧的宽高比。
 */
function klingParams(opts: {
  resolutions: readonly string[]
  audio: readonly string[] | null
  multiShot: boolean
}): MediaParamSpec[] {
  return [
    {
      name: 'aspect_ratio',
      label: '宽高比',
      type: 'enum',
      values: ['16:9', '9:16', '1:1'],
      default: '16:9',
      operations: ['text_to_video', 'reference_to_video'],
      description: '画幅',
    },
    {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: opts.resolutions,
      default: '720p',
      description: '分辨率',
    },
    {
      name: 'duration',
      label: '时长',
      type: 'integer',
      min: 3,
      max: 15,
      default: 5,
      description: '时长（秒）',
    },
    ...(opts.audio
      ? [
          {
            name: 'audio',
            label: '声音',
            type: 'enum',
            values: opts.audio,
            valueLabels: { native: '有声', off: '无声' },
            default: 'off',
            description: 'native 生成匹配画面的声音，off 无声',
          } as const,
        ]
      : []),
    ...(opts.multiShot
      ? [
          {
            name: 'multi_shot',
            label: '多镜头',
            advanced: true,
            type: 'boolean',
            default: true,
            description:
              '多镜头；提示词按「shot 序号, 秒数, 描述;」写分镜，各镜头秒数之和等于总时长',
          } as const,
        ]
      : []),
  ]
}

/**
 * 可灵开放平台官方接口的 4.0 与 4.0 Flash（2026-12-16 核对 kling.ai/document-api 的 4.0、4.0 Flash 创建任务页）。
 * 参数均在 `settings`。文生视频的画幅不含 adaptive，全能参考默认为 adaptive；图生视频沿用输入图片的比例，不发送画幅。
 * 官方接口的参考视频只接受公网地址，本机文件不能作为视频素材，目录不声明视频输入。
 */
function kling4Params(opts: {
  ratios: readonly string[]
  resolutions: readonly string[]
  defaultResolution: string
  maxSeconds: number
  dynamicRange: boolean
}): MediaParamSpec[] {
  return [
    {
      name: 'aspect_ratio',
      label: '宽高比',
      type: 'enum',
      values: [...opts.ratios, 'adaptive'],
      valueLabels: { adaptive: '自适应' },
      default: 'adaptive',
      operations: ['text_to_video', 'reference_to_video'],
      description: '画幅；adaptive 按提示词或参考素材决定',
      rules: [{ when: { operations: ['text_to_video'] }, values: opts.ratios, default: '16:9' }],
    },
    {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: opts.resolutions,
      default: opts.defaultResolution,
      description: '分辨率',
    },
    ...(opts.dynamicRange
      ? [
          {
            name: 'dynamic_range',
            label: '动态范围',
            type: 'enum',
            values: ['sdr', 'hdr'],
            valueLabels: { sdr: 'SDR', hdr: 'HDR' },
            default: 'sdr',
            description: '动态范围；hdr 仅在 1080p 与 4k 时可用',
            rules: [{ when: { params: { resolution: ['720p'] } }, values: ['sdr'] }],
          } satisfies MediaParamSpec,
        ]
      : []),
    {
      name: 'duration',
      label: '时长',
      type: 'integer',
      min: 3,
      max: opts.maxSeconds,
      default: 10,
      description: `时长（秒），3 到 ${opts.maxSeconds}`,
    },
  ]
}

const KLING4_RATIOS = ['21:9', '16:9', '9:16', '1:1', '4:3', '3:4'] as const

/**
 * 可灵开放平台官方接口的 4.5 Preview（2026-12-16 核对 kling.ai/document-api 的 4.5 Preview 文生、图生任务页）。
 * 480p 为样片，样片生正片（`/draft-to-video/kling-4.5-preview`）未接入。图生视频沿用首帧比例，不发送画幅。
 * `prompt_mode` 的 precision 需企业白名单权限。
 */
const kling45Params: readonly MediaParamSpec[] = [
  {
    name: 'aspect_ratio',
    label: '宽高比',
    type: 'enum',
    values: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    valueLabels: { adaptive: '自适应' },
    default: 'adaptive',
    operations: ['text_to_video'],
    description: '画幅；adaptive 按提示词决定',
  },
  {
    name: 'resolution',
    label: '分辨率',
    type: 'enum',
    values: ['480p', '1080p'],
    default: '1080p',
    description: '分辨率；480p 输出样片',
  },
  {
    name: 'duration',
    label: '时长',
    type: 'integer',
    min: 3,
    max: 45,
    default: 30,
    description: '时长（秒），3 到 45',
  },
  {
    name: 'prompt_mode',
    label: '提示词模式',
    type: 'enum',
    values: ['director', 'precision'],
    valueLabels: { director: '导演', precision: '精准' },
    default: 'director',
    advanced: true,
    description: '提示词模式；precision 需开通企业白名单',
  },
]

/**
 * 可灵开放平台官方接口的 Image 4.0（2026-11-20 核对 kling.ai/document-api 的 Image 4.0「图片生成」页）。
 * 参数均在 `settings` 中。只接入单张模式：组图模式的张数由 `series_amount` 决定，与按 `n` 计量的张数不一致。
 */
const klingImageParams: readonly MediaParamSpec[] = [
  {
    name: 'resolution',
    label: '分辨率',
    type: 'enum',
    values: ['2k', '4k', '8k'],
    valueLabels: { '2k': '2K', '4k': '4K', '8k': '8K' },
    default: '2k',
    description: '分辨率',
  },
  {
    name: 'aspect_ratio',
    label: '宽高比',
    type: 'enum',
    values: ['auto', ...RATIOS],
    valueLabels: { auto: '自动' },
    default: 'auto',
    description: '画幅；auto 按输入内容决定',
  },
  {
    name: 'n',
    label: '张数',
    type: 'integer',
    min: 1,
    max: 9,
    default: 1,
    description: '一次生成的张数',
  },
]

// ── OpenAI 语音（2026-09-25 核对 developers.openai.com 语音合成指南与 speech 参考）──
const openaiSpeechParams: readonly MediaParamSpec[] = [
  {
    name: 'voice',
    label: '音色',
    type: 'string',
    default: 'alloy',
    presets: [
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'fable',
      'nova',
      'onyx',
      'sage',
      'shimmer',
      'verse',
      'marin',
      'cedar',
    ],
    description: '音色',
  },
  {
    name: 'instructions',
    type: 'string',
    description: '语气、情绪、语速等朗读要求，用自然语言描述',
  },
  {
    name: 'response_format',
    type: 'enum',
    values: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'],
    default: 'mp3',
    description: '音频格式',
  },
  { name: 'speed', type: 'number', min: 0.25, max: 4, default: 1, description: '语速倍数' },
]

// ── 百炼千问语音合成 3（2026-09-25 核对「千问语音合成 API」与「支持的系统音色」）──
const qwenSpeechParams: readonly MediaParamSpec[] = [
  {
    name: 'voice',
    label: '音色',
    type: 'string',
    default: 'Cherry',
    presets: [
      'Cherry',
      'Serena',
      'Ethan',
      'Moon',
      'Kai',
      'Neil',
      'Maia',
      'Momo',
      'Vivian',
      'Chelsie',
      'Bella',
      'Ryan',
      'Katerina',
      'Eldric Sage',
      'Mia',
      'Mochi',
      'Bellona',
      'Vincent',
      'Bunny',
      'Elias',
      'Arthur',
      'Nini',
      'Seren',
      'Pip',
      'Stella',
      'Nofish',
      'Jennifer',
      'Aiden',
    ],
    description:
      '系统音色；Cherry 明快女声、Serena 温柔女声、Ethan 北方口音男声、Moon 随性男声、Kai 舒缓男声、Neil 新闻播音男声',
  },
  {
    name: 'language_type',
    type: 'enum',
    values: [
      'Auto',
      'Chinese',
      'English',
      'German',
      'Italian',
      'Portuguese',
      'Spanish',
      'Japanese',
      'Korean',
      'French',
      'Russian',
    ],
    default: 'Auto',
    description: '朗读语种',
  },
]

const IMAGE_OPERATIONS: readonly MediaOperation[] = ['generate', 'edit']
const SPEECH_OPERATIONS: readonly MediaOperation[] = ['speech']
const NO_INPUTS: MediaModelSpec['inputs'] = { maxImages: 0, maxVideos: 0, transport: 'json' }
/** 百炼上可灵的素材类型名；视频的类型由参数 `video_type` 决定，此处为未填写时的取值。 */
const KLING_BAILIAN_TYPES: MediaModelSpec['inputs']['types'] = {
  reference: 'refer',
  video: 'feature',
}
const VIDEO_OPERATIONS: readonly MediaOperation[] = [
  'text_to_video',
  'image_to_video',
  'first_last_frame',
  'reference_to_video',
  'video_to_video',
]

const spec = (
  id: string,
  displayName: string,
  vendor: string,
  kind: MediaKind,
  operations: readonly MediaOperation[],
  inputs: MediaModelSpec['inputs'],
  params: readonly MediaParamSpec[],
  price?: MediaPrice,
  mention?: MentionStyle,
  mappings?: MediaModelSpec['mappings'],
): MediaModelSpec => ({
  id,
  displayName,
  vendor,
  kind,
  operations,
  inputs,
  params,
  catalogued: true,
  ...(price ? { price } : {}),
  ...(mention ? { mention } : {}),
  ...(mappings ? { mappings } : {}),
})

/** 万相视频经第三方接口转发时只接受内联图像；本机视频、音频需要百炼原生的临时上传。 */
const WAN_VIDEO_MAPPING: MediaModelSpec['mappings'] = {
  openai_videos: {
    videoFormat: 'dashscope',
    operations: ['text_to_video', 'image_to_video', 'first_last_frame', 'reference_to_video'],
    inputs: { maxImages: 10, maxVideos: 0, maxAudios: 0, transport: 'json' },
  },
}
const ARK_VIDEO_MAPPING: MediaModelSpec['mappings'] = {
  openai_videos: { videoFormat: 'ark' },
}

/** 图片兼容接口接受宽x高；原生接口使用宽*高，目录中的尺寸与界面选项一起转换。 */
function compatibleImageParams(params: readonly MediaParamSpec[]): MediaParamSpec[] {
  return params.map((p) => {
    if (p.name !== 'size') return p
    const next = { ...p, description: p.description.replaceAll('*', 'x') }
    if (next.pattern) next.pattern = next.pattern.replace('\\*', 'x')
    if (typeof next.default === 'string') next.default = next.default.replace('*', 'x')
    if (next.shapes)
      next.shapes = next.shapes.map((s) => ({
        ...s,
        ...(s.value ? { value: s.value.replace('*', 'x') } : {}),
      }))
    return next
  })
}

// ── 提示词中指代素材的写法（2026-09-29 核对官方文档原文）──
// 方舟 Seedance 2.0 系列：「提示词中必须使用"素材类型+序号"格式引用素材，序号为请求体中该素材在同类素材中的排序」。
const SEEDANCE_20_MENTION: MentionStyle = { image: '图片{n}', video: '视频{n}', audio: '音频{n}' }
// Seedance 2.6 与 2.5 系列按素材类别分别编号。
const SEEDANCE_AT_MENTION: MentionStyle = {
  image: '@图片{n}',
  video: '@视频{n}',
  audio: '@音频{n}',
}
// 百炼万相 3.0：「prompt中可以用"图1""视频1""音频1"等指代 media 数组中对应顺序的媒体素材」，「图和视频分别计数」。
// 百炼上的可灵使用 `<<<>>>` 写法，文档未写明是否按类别分别计数，因此未登记。
const WAN_MENTION: MentionStyle = { image: '图{n}', video: '视频{n}', audio: '音频{n}' }
// 可灵 Image 4.0：参考素材的 `id` 在任务内唯一，提示词以 `@id` 指代；适配器按输入顺序把 id 设为 ref_1 起。
const KLING_IMAGE_MENTION: MentionStyle = { image: '@ref_{n}' }

const SEEDS: readonly MediaModelSpec[] = [
  SEED_AUDIO,
  ...GOOGLE_XAI_MODELS,
  ...QWEN_AUDIO_MODELS,
  ...MINIMAX_AUDIO_MODELS,
  ...MINIMAX_IMAGE_MODELS,
  ...MINIMAX_VIDEO_MODELS,
  ...PIXVERSE_VIDEO_MODELS,
  ...MIMO_AUDIO_MODELS,
  spec(
    'gpt-image-2',
    'GPT Image 2',
    'OpenAI',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    gptImage2Params,
    gptImagePrice,
  ),
  spec(
    'gpt-image-2.5-flare',
    'GPT Image 2.5 Flare',
    'OpenAI',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    gptImageParams,
    gptImagePrice,
  ),
  spec(
    'gpt-image-2.5-sunburst',
    'GPT Image 2.5 Sunburst',
    'OpenAI',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    gptImageParams,
    gptImagePrice,
  ),
  spec(
    'gpt-image-2.6-flare',
    'GPT Image 2.6 Flare',
    'OpenAI',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    gptImage26Params,
    gptImagePrice,
  ),
  spec(
    'gpt-image-2.6-sunburst',
    'GPT Image 2.6 Sunburst',
    'OpenAI',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    gptImage26Params,
    gptImagePrice,
  ),
  spec(
    'muse-image-1.0',
    'Muse Image 1.0',
    'Meta',
    'openai_images',
    ['generate'],
    { maxImages: 0, maxVideos: 0, transport: 'json' },
    museImageParams,
    { ...flatImagePrice('USD', 0.01), usageOf: (p) => ({ images: Number(p.n) }) },
  ),
  spec(
    'MiniMax-H3-Image',
    'MiniMax H3 Image',
    'MiniMax',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    h3ImageParams,
    imageTokenPrice('CNY', 15, 10, 25),
  ),
  spec(
    'MiniMax-H3-Image-Highspeed',
    'MiniMax H3 Image Highspeed',
    'MiniMax',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    h3ImageParams,
    imageTokenPrice('CNY', 15, 20, 50),
  ),
  spec(
    'doubao-seedream-5-5-261028',
    'Seedream 5.5',
    '火山引擎',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    seedream55Params,
    seedream55Price,
  ),
  spec(
    'doubao-seedream-5-0-pro-260628',
    'Seedream 5.0 Pro',
    '火山引擎',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    seedreamParams,
    seedreamTieredPrice(0.3, 0.6, { rate: 0.02, firstInputFree: true }),
  ),
  spec(
    'doubao-seedream-5-0-flash-260915',
    'Seedream 5.0 Flash',
    '火山引擎',
    'openai_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    seedreamParams,
    seedreamFlashPrice,
  ),
  spec(
    'qwen-image-3.0-pro',
    'Qwen Image 3.0 Pro',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 3, maxVideos: 0, transport: 'json' },
    qwenImageParams,
    qwenImagePrice({ qima_output_1k: 0.25, qima_output_2k: 0.5 }),
    undefined,
    { openai_images: { params: compatibleImageParams(qwenImageParams) } },
  ),
  spec(
    'qwen-image-3.0',
    'Qwen Image 3.0',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 3, maxVideos: 0, transport: 'json' },
    qwenImageParams,
    qwenImagePrice({ qima_output_1k: 0.18, qima_output_2k: 0.18 }),
    undefined,
    { openai_images: { params: compatibleImageParams(qwenImageParams) } },
  ),
  spec(
    'qwen-image-2.1-pro',
    'Qwen Image 2.1 Pro',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    qwenImage21Params,
    qwenImage21Price(0.25),
    undefined,
    { openai_images: { params: compatibleImageParams(qwenImage21Params) } },
  ),
  spec(
    'qwen-image-2.1-turbo',
    'Qwen Image 2.1 Turbo',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    qwenImage21Params,
    qwenImage21Price(0.1),
    undefined,
    { openai_images: { params: compatibleImageParams(qwenImage21Params) } },
  ),
  spec(
    'wan2.7-image-pro',
    'Wan 2.7 Image Pro',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 9, maxVideos: 0, transport: 'json' },
    wanImageParams(true),
    flatImagePrice('CNY', 0.5),
    undefined,
    { openai_images: { params: compatibleImageParams(wanImageParams(true)) } },
  ),
  spec(
    'wan2.7-image',
    'Wan 2.7 Image',
    '阿里云',
    'dashscope_images',
    IMAGE_OPERATIONS,
    { maxImages: 9, maxVideos: 0, transport: 'json' },
    wanImageParams(false),
    flatImagePrice('CNY', 0.2),
    undefined,
    { openai_images: { params: compatibleImageParams(wanImageParams(false)) } },
  ),
  ...HAPPYWAN_MODELS,
  spec(
    'wan3.0-video',
    'Wan 3.0 Video',
    '阿里云',
    'dashscope_videos',
    VIDEO_OPERATIONS,
    { maxImages: 10, maxVideos: 5, maxAudios: 5, transport: 'json' },
    wanVideoParams,
    wanVideoPrice({ '480p': 0.21, '720p': 0.42, '1080p': 0.84 }),
    WAN_MENTION,
    WAN_VIDEO_MAPPING,
  ),
  spec(
    'wan3.0-video-prime',
    'Wan 3.0 Video Prime',
    '阿里云',
    'dashscope_videos',
    VIDEO_OPERATIONS,
    { maxImages: 10, maxVideos: 5, maxAudios: 5, transport: 'json' },
    wanVideoParams,
    wanVideoPrice({ '480p': 0.45, '720p': 0.9, '1080p': 1.8 }),
    WAN_MENTION,
    WAN_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-6-261215',
    'Seedance 2.6',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    {
      maxImages: 30,
      maxVideos: 10,
      maxAudios: 10,
      transport: 'json',
      maxImageBytes: 30 * 1024 * 1024,
      videoMimeTypes: ['video/mp4', 'video/quicktime'],
      maxVideoBytes: 200 * 1024 * 1024,
      audioMimeTypes: ['audio/wav', 'audio/mpeg'],
      maxAudioBytes: 15 * 1024 * 1024,
    },
    seedanceOmniParams(['720p', '1080p', '4k']),
    seedancePrice({ '720p': [70, 42], '1080p': [77, 46], '4k': [31, 19] }),
    SEEDANCE_AT_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-6-flash-261215',
    'Seedance 2.6 Flash',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    // 方舟尚未列出 2.6 Flash 的素材数量上限，暂沿用 2.5 Flash 的本地预设。
    { maxImages: 10, maxVideos: 5, maxAudios: 5, transport: 'json' },
    seedanceOmniParams(['720p', '1080p']),
    seedancePrice({ '720p': [28, 17], '1080p': [25, 15] }),
    SEEDANCE_AT_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-5-260628',
    'Seedance 2.5',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    { maxImages: 30, maxVideos: 10, maxAudios: 10, transport: 'json' },
    seedanceOmniParams(['480p', '720p', '1080p', '4k']),
    seedancePrice({ '480p/720p': [70, 42], '1080p': [77, 46], '4k': [31, 19] }),
    SEEDANCE_AT_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-5-flash-261115',
    'Seedance 2.5 Flash',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    { maxImages: 10, maxVideos: 5, maxAudios: 5, transport: 'json' },
    seedanceOmniParams(['480p', '720p']),
    seedancePrice({ '480p/720p': [46, 28] }),
    SEEDANCE_AT_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-0-260128',
    'Seedance 2.0',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    { maxImages: 9, maxVideos: 3, maxAudios: 3, transport: 'json', audioRequiresVisual: true },
    seedance20Params(['480p', '720p', '1080p', '4k']),
    seedancePrice({ '480p/720p': [46, 28], '1080p': [51, 31], '4k': [26, 16] }),
    SEEDANCE_20_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-0-fast-260128',
    'Seedance 2.0 Fast',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    { maxImages: 9, maxVideos: 3, maxAudios: 3, transport: 'json', audioRequiresVisual: true },
    seedance20Params(['480p', '720p']),
    seedancePrice({ '480p/720p': [37, 22] }),
    SEEDANCE_20_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'doubao-seedance-2-0-mini-260615',
    'Seedance 2.0 Mini',
    '火山引擎',
    'ark_videos',
    VIDEO_OPERATIONS,
    { maxImages: 9, maxVideos: 3, maxAudios: 3, transport: 'json', audioRequiresVisual: true },
    seedance20Params(['480p', '720p']),
    seedancePrice({ '480p/720p': [23, 14] }),
    SEEDANCE_20_MENTION,
    ARK_VIDEO_MAPPING,
  ),
  spec(
    'kling/kling-v3-omni-video-generation',
    '可灵 3.0 Omni',
    '快手',
    'dashscope_videos',
    VIDEO_OPERATIONS,
    {
      maxImages: 7,
      maxVideos: 1,
      transport: 'json',
      types: KLING_BAILIAN_TYPES,
      inlineImages: false,
      combinations: [
        { roles: [] },
        { roles: ['first_frame'] },
        { roles: ['first_frame', 'last_frame'] },
        { roles: ['reference'] },
        { roles: ['video'] },
        { roles: ['video', 'reference'], maxImages: 4 },
        { roles: ['video', 'first_frame'], params: { video_type: 'feature' } },
      ],
    },
    [...klingBailianParams({ modes: ['std', 'pro', '4k'], audio: true }), klingBailianVideoType],
    klingBailianPrice(
      (u) => (u.videoInput || u.audio ? KLING_SOUND : u.audio === false ? KLING_SILENT : undefined),
      KLING_ITEMS,
    ),
  ),
  spec(
    'kling/kling-v3-video-generation',
    '可灵 3.0',
    '快手',
    'dashscope_videos',
    ['text_to_video', 'image_to_video', 'first_last_frame'],
    { ...NO_INPUTS, inlineImages: false },
    klingBailianParams({ modes: ['std', 'pro', '4k'], audio: true }),
    klingBailianPrice(
      (u) => (u.audio ? KLING_SOUND : u.audio === false ? KLING_SILENT : undefined),
      KLING_ITEMS,
    ),
  ),
  spec(
    'kling/kling-v3-turbo-video-generation',
    '可灵 3.0 Turbo',
    '快手',
    'dashscope_videos',
    ['text_to_video', 'image_to_video'],
    { ...NO_INPUTS, inlineImages: false },
    klingBailianParams({ modes: ['std', 'pro'], audio: false }),
    klingBailianPrice(
      () => ({ '720p': 0.8, '1080p': 1.0 }),
      [
        { label: '720p', rate: 0.8 },
        { label: '1080p', rate: 1.0 },
      ],
    ),
  ),
  spec(
    'kling-4.0',
    'Kling Image 4.0',
    '快手',
    'kling_images',
    IMAGE_OPERATIONS,
    { maxImages: 10, maxVideos: 0, transport: 'json' },
    klingImageParams,
    undefined,
    KLING_IMAGE_MENTION,
  ),
  // Omni 的文生、首尾帧与参考图均使用同一端点；视频仍要求公网地址。
  {
    ...spec(
      'kling-3.0-omni',
      '可灵 3.0 Omni',
      '快手',
      'kling_videos',
      ['text_to_video', 'image_to_video', 'first_last_frame', 'reference_to_video'],
      { maxImages: 7, maxVideos: 0, transport: 'json', framesWithReferences: true },
      klingParams({
        resolutions: ['720p', '1080p', '4k'],
        audio: ['native', 'off'],
        multiShot: true,
      }),
    ),
    videoFormat: 'kling-omni',
  },
  spec(
    'kling-3.0',
    '可灵 3.0',
    '快手',
    'kling_videos',
    ['text_to_video', 'image_to_video', 'first_last_frame'],
    NO_INPUTS,
    klingParams({
      resolutions: ['720p', '1080p', '4k'],
      audio: ['native', 'off'],
      multiShot: true,
    }),
  ),
  spec(
    'kling-3.0-turbo',
    '可灵 3.0 Turbo',
    '快手',
    'kling_videos',
    ['text_to_video', 'image_to_video'],
    NO_INPUTS,
    klingParams({ resolutions: ['720p', '1080p'], audio: null, multiShot: false }),
  ),
  // 4.0 的图生视频支持首帧、中间帧与尾帧；中间帧没有对应的输入用途，未接入。
  // 官方型号名 kling-4.0 与图像条目相同，视频条目的目录 id 加 -video 后缀区分，请求仍发送官方型号名。
  {
    ...spec(
      'kling-4.0-video',
      '可灵 4.0',
      '快手',
      'kling_videos',
      ['text_to_video', 'image_to_video', 'first_last_frame', 'reference_to_video'],
      {
        maxImages: 10,
        maxVideos: 0,
        transport: 'json',
        framesWithReferences: true,
        maxReferences: 15,
      },
      kling4Params({
        ratios: KLING4_RATIOS,
        resolutions: ['720p', '1080p', '4k'],
        defaultResolution: '1080p',
        maxSeconds: 30,
        dynamicRange: true,
      }),
    ),
    apiModel: 'kling-4.0',
  },
  spec(
    'kling-4.0-flash',
    '可灵 4.0 Flash',
    '快手',
    'kling_videos',
    ['text_to_video', 'image_to_video', 'reference_to_video'],
    {
      maxImages: 10,
      maxVideos: 0,
      transport: 'json',
      framesWithReferences: true,
      maxReferences: 15,
    },
    kling4Params({
      ratios: KLING4_RATIOS,
      resolutions: ['720p'],
      defaultResolution: '720p',
      maxSeconds: 20,
      dynamicRange: false,
    }),
  ),
  spec(
    'kling-4.5-preview',
    '可灵 4.5 Preview',
    '快手',
    'kling_videos',
    ['text_to_video', 'image_to_video', 'first_last_frame'],
    NO_INPUTS,
    kling45Params,
  ),
  spec(
    'gpt-4o-mini-tts',
    'GPT-4o mini TTS',
    'OpenAI',
    'openai_speech',
    SPEECH_OPERATIONS,
    NO_INPUTS,
    openaiSpeechParams,
  ),
  spec(
    'qwen3-tts-flash',
    'Qwen3 TTS Flash',
    '阿里云',
    'dashscope_speech',
    SPEECH_OPERATIONS,
    NO_INPUTS,
    qwenSpeechParams,
    qwenSpeechPrice,
  ),
  spec(
    'qwen3-tts-instruct-flash',
    'Qwen3 TTS Instruct Flash',
    '阿里云',
    'dashscope_speech',
    SPEECH_OPERATIONS,
    NO_INPUTS,
    [
      ...qwenSpeechParams,
      {
        name: 'instructions',
        type: 'string',
        description: '语气、情绪、语速等朗读要求，使用中文或英文描述',
      },
      {
        name: 'optimize_instructions',
        type: 'boolean',
        description: '由模型改写朗读要求，使其更容易被遵循',
      },
    ],
    qwenSpeechPrice,
  ),
]

/**
 * 目录未收录的模型使用的协议默认：只包含协议文档中的通用字段。
 *
 * 参数表取保守写法：多声明一个接口不接受的字段会导致请求被拒绝；少声明一个字段只使大模型少一个可调参数。
 */
/**
 * 云端协议的协议默认：只在配置中缺少云端规格时使用（配置校验拒绝这种情形）。有云端规格时参数表取自云端规格。
 */
const cloudDefault = (
  kind: MediaKind,
  operations: readonly MediaOperation[],
): Omit<MediaModelSpec, 'id' | 'displayName'> => ({
  vendor: null,
  kind,
  operations,
  inputs: { maxImages: 0, maxVideos: 0, transport: 'json' },
  params: [],
  catalogued: false,
})

const PROTOCOL_DEFAULTS: Record<BuiltinMediaKind, Omit<MediaModelSpec, 'id' | 'displayName'>> = {
  ...GOOGLE_XAI_DEFAULTS,
  qywork_images: cloudDefault('qywork_images', IMAGE_OPERATIONS),
  qywork_videos: cloudDefault('qywork_videos', VIDEO_OPERATIONS),
  qywork_speech: cloudDefault('qywork_speech', SPEECH_OPERATIONS),
  openai_images: {
    vendor: null,
    kind: 'openai_images',
    operations: IMAGE_OPERATIONS,
    inputs: { maxImages: 16, maxVideos: 0, transport: 'multipart' },
    params: [
      {
        name: 'size',
        type: 'string',
        pattern: '^(auto|\\d+x\\d+)$',
        description: '宽x高，如 1024x1024',
      },
      {
        name: 'n',
        label: '张数',
        type: 'integer',
        min: 1,
        max: 10,
        default: 1,
        description: '一次生成的张数',
      },
    ],
    catalogued: false,
  },
  dashscope_images: {
    vendor: null,
    kind: 'dashscope_images',
    operations: IMAGE_OPERATIONS,
    inputs: { maxImages: 3, maxVideos: 0, transport: 'json' },
    params: [
      { name: 'size', type: 'string', description: '尺寸，写法以该模型文档为准' },
      {
        name: 'n',
        label: '张数',
        type: 'integer',
        min: 1,
        max: 4,
        default: 1,
        description: '一次生成的张数',
      },
    ],
    catalogued: false,
  },
  /*
   * 第三方接口的 `/v1/videos`：各家共用的只有提交、查询、获取内容三条路径与 `seconds` / `size` 两个字段。
   * 未登记型号只提供通用文生字段；已核实型号使用目录中声明的映射。
   */
  openai_videos: {
    vendor: null,
    kind: 'openai_videos',
    operations: ['text_to_video'],
    inputs: { maxImages: 0, maxVideos: 0, transport: 'json' },
    params: [
      {
        name: 'seconds',
        type: 'string',
        description: '时长（秒），以字符串表示，如 "5"',
      },
      {
        name: 'size',
        label: '尺寸',
        type: 'string',
        shapes: [{}, { ratio: '16:9', value: '1280x720' }, { ratio: '9:16', value: '720x1280' }],
        description: '宽x高，如 1280x720、720x1280',
      },
    ],
    catalogued: false,
  },
  ark_videos: {
    vendor: null,
    kind: 'ark_videos',
    operations: VIDEO_OPERATIONS,
    inputs: { maxImages: 9, maxVideos: 3, transport: 'json' },
    params: seedanceOmniParams(['480p', '720p', '1080p']).filter((p) =>
      ['resolution', 'ratio', 'duration', 'watermark'].includes(p.name),
    ),
    catalogued: false,
  },
  kling_images: {
    vendor: null,
    kind: 'kling_images',
    operations: IMAGE_OPERATIONS,
    inputs: { maxImages: 10, maxVideos: 0, transport: 'json' },
    // 分辨率档位因型号而异（Image 4.0 为 2K / 4K / 8K），未登记型号不提供。
    params: klingImageParams.filter((p) => p.name !== 'resolution'),
    catalogued: false,
  },
  kling_videos: {
    vendor: null,
    kind: 'kling_videos',
    operations: ['text_to_video', 'image_to_video'],
    inputs: NO_INPUTS,
    params: klingParams({ resolutions: ['720p', '1080p'], audio: null, multiShot: false }),
    catalogued: false,
  },
  openai_speech: {
    vendor: null,
    kind: 'openai_speech',
    operations: SPEECH_OPERATIONS,
    inputs: NO_INPUTS,
    params: openaiSpeechParams.filter((p) => ['voice', 'response_format'].includes(p.name)),
    catalogued: false,
  },
  dashscope_speech: {
    vendor: null,
    kind: 'dashscope_speech',
    operations: SPEECH_OPERATIONS,
    inputs: NO_INPUTS,
    params: qwenSpeechParams.filter((p) => p.name === 'voice'),
    catalogued: false,
  },
  minimax_speech: {
    vendor: null,
    kind: 'minimax_speech',
    operations: SPEECH_OPERATIONS,
    inputs: NO_INPUTS,
    params: [MINIMAX_VOICE],
    catalogued: false,
  },
  minimax_images: MINIMAX_IMAGE_DEFAULT,
  minimax_videos: MINIMAX_VIDEO_DEFAULT,
  pixverse_videos: PIXVERSE_VIDEO_DEFAULT,
  ark_audio: ARK_AUDIO_DEFAULT,
  mimo_speech: MIMO_SPEECH_DEFAULT,
  dashscope_videos: {
    vendor: null,
    kind: 'dashscope_videos',
    operations: VIDEO_OPERATIONS,
    inputs: { maxImages: 10, maxVideos: 5, transport: 'json' },
    params: wanVideoParams.filter((p) =>
      ['resolution', 'ratio', 'duration', 'watermark'].includes(p.name),
    ),
    catalogued: false,
  },
}

/**
 * 各内置协议中表示张数、时长（秒）与分辨率档位的参数名。协议决定请求形状，同一协议的参数名相同。
 * 登记的协议在登记时给出（`registerMediaProtocol`）；读取一律经 `meterParamsFor`。
 */
const METER_PARAMS: Readonly<Record<BuiltinMediaKind, MediaMeterParams>> = {
  openai_images: { count: 'n', resolution: 'resolution' },
  dashscope_images: { count: 'n' },
  gemini_images: { resolution: 'image_size' },
  xai_images: { count: 'n', resolution: 'resolution' },
  minimax_images: { count: 'n' },
  kling_images: { count: 'n', resolution: 'resolution' },
  openai_videos: { seconds: 'seconds', resolution: 'resolution' },
  ark_videos: { seconds: 'duration', resolution: 'resolution' },
  dashscope_videos: { seconds: 'duration', resolution: 'resolution' },
  kling_videos: { seconds: 'duration', resolution: 'resolution' },
  gemini_videos: { resolution: 'resolution' },
  veo_videos: { seconds: 'durationSeconds', resolution: 'resolution' },
  xai_videos: { seconds: 'duration', resolution: 'resolution' },
  minimax_videos: { seconds: 'duration', resolution: 'resolution' },
  pixverse_videos: { seconds: 'duration', resolution: 'quality' },
  openai_speech: {},
  dashscope_speech: {},
  minimax_speech: {},
  ark_audio: {},
  mimo_speech: {},
  gemini_speech: {},
  // 云端协议的计量参数名在云端规格中（`CloudModelSpec.meter`）。
  qywork_images: {},
  qywork_videos: {},
  qywork_speech: {},
}

/**
 * 协议的计量参数名。计量的唯一来源：云端型号的计量参数名由云端按上游协议取得（`cloudModelSpec`）。
 * 协议未登记时抛出（`mediaKindOutput` 同理）。
 */
export function meterParamsFor(kind: MediaKind): MediaMeterParams {
  if (isBuiltinMediaKind(kind)) return METER_PARAMS[kind]
  const registered = mediaProtocolOf(kind)
  if (!registered) throw new Error(`生成协议 ${kind} 未登记`)
  return registered.meter
}

/** 型号在指定上游协议与保存规格下交给电脑端的规格（`CloudModelSpec`），由云端调用。 */
export function cloudModelSpec(
  id: string,
  kind: MediaKind,
  saved?: StoredMediaSpec,
): CloudModelSpec {
  const spec = lookupMediaModel(id, kind, saved)
  return {
    operations: [...spec.operations],
    inputs: spec.inputs,
    params: [...spec.params],
    ...(spec.maxPromptLength ? { maxPromptLength: spec.maxPromptLength } : {}),
    ...(spec.mention ? { mention: spec.mention } : {}),
    ...(spec.resolutionBySize ? { resolutionBySize: spec.resolutionBySize } : {}),
    meter: { ...meterParamsFor(kind) },
  }
}

/** 参数的取值：请求中未填写时取默认值。 */
function paramValue(p: MediaParamSpec, params: Record<string, unknown>): string | undefined {
  const v = params[p.name] ?? resolveMediaParam(p, '', params).default
  return v === undefined ? undefined : String(v)
}

/** 档位取分辨率参数；参数表中没有分辨率参数而规格声明了 `resolutionBySize` 时，取尺寸所属的档位。 */
function meterTier(spec: MediaModelSpec, resolution: MediaParamSpec | undefined) {
  if (resolution)
    return {
      values: (resolution.values ?? []).map(String),
      of: (params: Record<string, unknown>) => paramValue(resolution, params),
    }
  const size = spec.params.find((p) => p.name === 'size')
  const bySize = spec.resolutionBySize
  if (!size || !bySize) return undefined
  return {
    values: [...new Set(Object.values(bySize))],
    of: (params: Record<string, unknown>) => {
      const v = paramValue(size, params)
      return v !== undefined && Object.hasOwn(bySize, v) ? bySize[v] : undefined
    },
  }
}

/**
 * 型号规格中的计量参数与分辨率档位；规格中没有的为 undefined。`names` 为计量参数名：目录与渠道型号取协议的
 * `meterParamsFor`，云端型号取云端规格中的 `meter`。档位的 `values` 为型号可选的全部档位，`of` 按请求参数取得档位。
 */
export function meterParamsOf(spec: MediaModelSpec, names: MediaMeterParams) {
  const param = (name: string | undefined) =>
    name === undefined ? undefined : spec.params.find((p) => p.name === name)
  return {
    count: param(names.count),
    seconds: param(names.seconds),
    resolution: meterTier(spec, param(names.resolution)),
  }
}

/**
 * 按参数推算计量（计费单位的数量与档位）。参数未填写时取规格的默认值。无法确定时返回 null：
 * 按秒计费而规格没有时长参数、按档位定价而规格没有档位（`meterParamsOf`）或档位不在单价表中。`prompt` 只用于按字符计费，
 * 发送前尚无提示词时传 null，按字符计费的计量随之不明。
 */
export function meterFromParams(
  spec: MediaModelSpec,
  names: MediaMeterParams,
  unit: MediaUnit,
  price: UnitPrice,
  params: Record<string, unknown>,
  prompt: string | null,
): { units: number; resolution?: string } | null {
  const p = meterParamsOf(spec, names)
  const value = (param: { name: string; default?: unknown } | undefined) =>
    param === undefined ? undefined : (params[param.name] ?? param.default)
  let resolution: string | undefined
  if (typeof price !== 'number') {
    resolution = p.resolution?.of(params)
    if (resolution === undefined || !Object.hasOwn(price, resolution)) return null
  }
  let units: number
  if (unit === 'request') units = 1
  else if (unit === 'image') units = p.count ? Number(value(p.count) ?? 1) : 1
  else if (unit === 'second') units = Number(value(p.seconds))
  else if (prompt === null) return null
  else units = Array.from(prompt).length / 10_000
  if (!Number.isFinite(units) || units <= 0) return null
  return { units, ...(resolution !== undefined ? { resolution } : {}) }
}

/**
 * 云端型号的价格：发送前的计量按参数推算（与云端结算同一函数），金额为计量 × 单价，币种为积分。
 * 生成完成后的金额取云端回报的扣费（`MediaUsage.billed`），不按本地计量计算。
 */
function unitMediaPrice(
  spec: MediaModelSpec,
  names: MediaMeterParams,
  unit: MediaUnit,
  price: UnitPrice,
): MediaPrice {
  const rate = (resolution: string | undefined) =>
    typeof price === 'number' ? price : resolution === undefined ? undefined : price[resolution]
  return {
    currency: 'CREDIT',
    usageOf(params) {
      const m = meterFromParams(spec, names, unit, price, params, null)
      if (!m) return null
      const tier = m.resolution !== undefined ? { resolution: m.resolution } : {}
      if (unit === 'image') return { images: m.units, ...tier }
      if (unit === 'second') return { seconds: m.units, ...tier }
      return tier
    },
    cost(u) {
      const r = rate(u.resolution)
      if (r === undefined) return null
      if (unit === 'image') return u.images === undefined ? null : u.images * r
      if (unit === 'second') return u.seconds === undefined ? null : u.seconds * r
      if (unit === 'request') return r
      return u.characters === undefined ? null : (u.characters / 10_000) * r
    },
  }
}

/** 内置的全部生成模型，供模型库页使用。 */
export function mediaCatalog(): readonly MediaModelSpec[] {
  return SEEDS
}

/** 按 id 查找条目，不区分协议。添加模型时据此判断该模型是否为生成模型及其类别。 */
export function findMediaModel(id: string): MediaModelSpec | undefined {
  return SEEDS.find((m) => m.id === id)
}

/** 条目已核实的协议：目录协议加已登记的兼容映射。设置页的接入方式与加载配置时的协议校正共用。 */
export function mediaKindsOf(spec: MediaModelSpec): MediaKind[] {
  return [spec.kind, ...(Object.keys(spec.mappings ?? {}) as MediaKind[])]
}

/**
 * 模型在指定协议上的规格。顺序唯一：配置中保存的规格 → 同协议的目录条目 → 已登记的协议映射 → 协议默认。
 *
 * `saved` 是保存在该型号配置中的规格（`StoredMediaModel.spec`）。渠道规格由登记该渠道的使用方解析
 * （`registerMediaChannel`），渠道不使用该协议时按目录与协议默认解析；保存的规格先于目录：渠道的型号可与内置型号同名
 * （如 gpt-image-2），请求结构与价格以渠道为准。对应型号 `{ base }` 按该目录 id 在同一协议上取规格，id 与显示名称为自定义名称，
 * 不带单价。云端规格 `{ cloud }` 中的参数表与能力由云端型号清单下发，单价为积分，按其中的计量参数名计量；
 * id 与显示名称为型号 id，不带厂商。
 * 生成工具、画布、提示词与适配器都经由本函数取得规格，调用方必须传入同一份保存的规格，否则各处参数不一致。
 * 没有映射的组合使用协议默认，不继承无法正确序列化的原生参数、输入能力或官方单价。
 */
export function lookupMediaModel(
  id: string,
  kind: MediaKind,
  saved?: StoredMediaSpec,
): MediaModelSpec {
  return resolveMediaModel(id, kind, saved).spec
}

/** 画布按尺寸对照表展示的分辨率也是计价档位。自动尺寸没有确定档位，不按最低档推算。 */
function withSizeTiers(spec: MediaModelSpec): MediaModelSpec {
  if (spec.resolutionBySize || mediaKindOutput(spec.kind) !== 'image') return spec
  const shapes = spec.params.find((p) => p.name === 'size')?.shapes
  if (!shapes) return spec
  const tiers = new Map<string, string>()
  for (const { value, tier } of shapes) {
    if (!value || !tier) continue
    if (tiers.has(value) && tiers.get(value) !== tier) return spec
    tiers.set(value, tier)
  }
  return tiers.size ? { ...spec, resolutionBySize: Object.fromEntries(tiers) } : spec
}

/**
 * 规格与构造适配器的方式：渠道规格适用且渠道给出适配器时为渠道的适配器，登记的协议为协议的适配器，
 * 内置协议为 undefined（`buildMediaAdapter` 按协议构造）。两者由同一次解析得出：分开判断时，
 * 适配器可能按渠道构造而规格取自目录。
 */
export function resolveMediaModel(
  id: string,
  kind: MediaKind,
  saved?: StoredMediaSpec,
): { spec: MediaModelSpec; adapter?: MediaAdapterFactory } {
  const protocolAdapter = mediaProtocolOf(kind)?.adapter
  const resolved = (spec: MediaModelSpec, adapter = protocolAdapter) =>
    adapter ? { spec, adapter } : { spec }
  if (saved && 'cloud' in saved) {
    const { spec, unit, unitPrice } = saved.cloud
    const model: MediaModelSpec = {
      id,
      displayName: id,
      vendor: null,
      kind,
      operations: spec.operations,
      inputs: spec.inputs,
      params: spec.params,
      catalogued: true,
      ...(spec.maxPromptLength ? { maxPromptLength: spec.maxPromptLength } : {}),
      ...(spec.mention ? { mention: spec.mention } : {}),
      ...(spec.resolutionBySize ? { resolutionBySize: spec.resolutionBySize } : {}),
    }
    return resolved(
      unit === null
        ? model
        : { ...model, price: unitMediaPrice(model, spec.meter, unit, unitPrice) },
    )
  }
  if (saved && 'base' in saved) {
    const { price: _price, apiModel: _apiModel, ...rest } = lookupMediaModel(saved.base, kind)
    return resolved({ ...rest, id, displayName: id })
  }
  const channel = mediaChannelOf(saved)
  const fromChannel = channel?.spec(id, kind, saved as ChannelSpec)
  if (channel && fromChannel)
    return resolved(withSizeTiers(fromChannel), channel.adapter ?? protocolAdapter)
  const exact = SEEDS.find((m) => m.id === id && m.kind === kind)
  if (exact) return resolved(withSizeTiers(exact))
  const byId = SEEDS.find((m) => m.id === id && mediaKindOutput(m.kind) === mediaKindOutput(kind))
  const mapping = byId?.mappings?.[kind]
  if (byId && mapping) {
    const { price: _price, mappings: _mappings, apiModel: _apiModel, ...rest } = byId
    return resolved(withSizeTiers({ ...rest, ...mapping, kind }))
  }
  return resolved({ ...protocolDefault(kind), id, displayName: id })
}

/** 协议默认的规格；登记的协议取登记时给出的默认规格。协议未登记时抛出。 */
function protocolDefault(kind: MediaKind): Omit<MediaModelSpec, 'id' | 'displayName'> {
  if (isBuiltinMediaKind(kind)) return PROTOCOL_DEFAULTS[kind]
  const registered = mediaProtocolOf(kind)
  if (!registered) throw new Error(`生成协议 ${kind} 未登记`)
  return { ...registered.defaults, kind }
}
