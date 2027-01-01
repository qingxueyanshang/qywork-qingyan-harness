/**
 * Token 估算。**只用于面板与预算判断**，精确值一律以 provider 回报的 usage 为准。
 *
 * 文字按词法计数（`textFeatures`）：中文字、英文单词与字母、数字、标点、空白等十项，各项乘以该模型的
 * 实测系数（`TokenDensity`）后相加。系数按模型确定，由调用方传入，此处不取默认值：同一段中文，
 * deepseek 约 0.74 token/字，默认档按 1.1 计；提供默认值等于允许某个调用点改用另一套口径，
 * 而这种不一致不会产生任何报错。
 *
 * 四个易错点：
 *
 * - **不要改为「字符数 ÷ 每 token 字符数」。** 同一模型上英文正文约 5 字符/token，代码与 JSON 约 3，
 *   中文约 1.4 字/token，按字符数相除的算法无法同时适用：2026-10-27 用 31 段真实样本留一交叉验证，
 *   该算法在英文为主的思考正文上偏差 46%，词法计数的中位偏差 2%–4%。
 * - **英文单词与字母分别计数。** 只按单词计数时，一段很长的连续字母只计为一个单词，严重低估。
 * - **图片按宽高与该模型的图片规则计算（`estimateImage`），不按 base64 长度**：一张 1 MB 的图片约为
 *   137 万个 base64 字符，按字符估算为数十万 token，而 provider 实际只计数百至数千。
 * - **tool call 的参数须单独计算**：`write_file` 的整份文件正文位于 arguments 中，
 *   只计算 `m.content` 时该部分为 0。
 */

import { decodeImageBytes, type ImageSize, imageSizeOf } from '@qywork/core'
import { COMMON_HANZI } from './common-hanzi.ts'
import type {
  AudioMeta,
  ChatRequest,
  ContentBlock,
  TextFeatureCounts,
  ToolSchema,
  VideoMeta,
  WireMessage,
} from './types.ts'

/**
 * 常用汉字的码元集合（GB2312 一级汉字，`common-hanzi.ts`）。
 *
 * 常用字与其余汉字须分为两档：DeepSeek 实测随机非一级字 1.87 token / 字，常用中文约 0.74，
 * 合为一档时，按常用字取值会低估生僻字，按生僻字取值会高估常用中文一倍以上。
 */
const COMMON_HANZI_CODES: ReadonlySet<number> = new Set(
  [...COMMON_HANZI].map((c) => c.charCodeAt(0)),
)

/** 词法计数的十项。顺序即 `textFeatures` 的输出顺序。 */
export const TEXT_FEATURES = [
  'cjk',
  'rareCjk',
  'word',
  'letter',
  'caseBreak',
  'digit',
  'punctRun',
  'punct',
  'space',
  'other',
] as const

export type TextFeature = (typeof TEXT_FEATURES)[number]

/**
 * 一个 tokenizer 对各类内容的系数。真源是 `ModelSpec.density`（`catalog.ts`）。
 *
 * 标定方法固定：取真实会话中的各类样本（用户消息、模型正文、思考正文、工具调用参数、工具结果、
 * 系统提示、工具定义）与生僻字、其他字符两段构造样本，逐段发送，减去基线请求得到每段的真实 token 数，
 * 按十项计数做非负最小二乘拟合。经第三方接口调用时同样成立。新增模型档位前先按此方法测量，
 * 不要按 tokenizer 的词表大小推断。
 */
export interface TokenDensity {
  /** 常用汉字（`COMMON_HANZI`）与中文标点、全角符号，每字。 */
  cjk: number
  /** 其余中日韩表意文字（生僻字、扩展 A 区、兼容区），每字。 */
  rareCjk: number
  /** 每个英文单词（连续的 ASCII 字母）。 */
  word: number
  /** 每个 ASCII 字母。 */
  letter: number
  /** 单词内小写字母之后的大写字母（驼峰命名的分段处），每处。 */
  caseBreak: number
  /** 每个 ASCII 数字。 */
  digit: number
  /** 每段连续的 ASCII 标点。 */
  punctRun: number
  /** 每个 ASCII 标点。 */
  punct: number
  /** 每段连续的空白（空格、制表符、换行）。 */
  space: number
  /** 其余字符（非 ASCII 且非中日韩表意文字，如制表线、箭头、表情、带重音的字母），每个码点。 */
  other: number
  /** 每条消息的固定协议开销：role、分隔符、消息骨架。 */
  message: number
  image: ImageRule
  /** 原生视频的计数规则；`null` 表示该档的视频不原生发送（模型不接受，或本轮不能发送），视频块记 0。 */
  video: VideoRule | null
  /** 独立音频的计数与内联限制，不适用于视频音轨。 */
  audio?: AudioRule | null
}

export interface AudioRule {
  tokensPerSecond: number
  maxSeconds: number
  maxDataUrlBytes: number
  maxDecodedBytes: number
}

/** data URL 上限包含 MIME 前缀和补齐后的 base64 字符。 */
export function audioOutOfRange(
  meta: AudioMeta,
  mime: string,
  rule: AudioRule,
): 'bytes' | 'long' | 'format' | null {
  if (!['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm'].includes(mime))
    return 'format'
  if (`data:${mime};base64,`.length + 4 * Math.ceil(meta.bytes / 3) > rule.maxDataUrlBytes)
    return 'bytes'
  return meta.seconds !== null && meta.seconds > rule.maxSeconds ? 'long' : null
}

export function estimateAudio(
  meta: AudioMeta | null | undefined,
  mime: string,
  d: TokenDensity,
): number {
  if (!meta?.seconds || !d.audio || audioOutOfRange(meta, mime, d.audio)) return 0
  return Math.ceil(meta.seconds * d.audio.tokensPerSecond)
}

/**
 * 一张图片的计数规则：`base + clamp(宽 × 高, minPixels, maxPixels) / pixelsPerToken`。
 *
 * 各家先把图片缩放到像素上限之内再按像素块计数；按张固定计数的型号表现为 `minPixels` 与 `maxPixels` 相近。
 * 标定方法：同一张图在一条消息中发一张与两张，相减得到一张的 token 数，按 8 种尺寸（256×256 至 3840×2160）拟合。
 */
export interface ImageRule {
  pixelsPerToken: number
  minPixels: number
  maxPixels: number
  base: number
}

/**
 * 一段原生视频的计数规则：`min(maxTokens, base + 帧数 × 每帧 + 音频)`。帧数为 `min(round(秒数 × framesPerSecond), maxFrames)`，
 * 至少一帧；每帧按 `frame` 计，单帧像素上限取 `frame.maxPixels` 与 `maxTotalPixels / 帧数` 中较小者；
 * 有音轨时音频按 `round(秒数 × audioPerSecond)` 计。
 *
 * 各家按固定帧率取帧（或把相邻两帧合为一组），帧数取四舍五入；原视频的帧率不影响用量。
 * 不要改为向上取整：真实视频的时长常带小数部分（4.04 秒），向上取整多计一帧，短视频偏高 20% 以上。
 * 标定方法：同一段文字带与不带一段视频各发一次相减，按合成视频（320×240 至 3840×2160，0.5 秒至 2 小时）与
 * 生成的成片拟合。
 */
export type VideoRule = { referenceTokens: number; accepts: VideoRange } | FrameVideoRule

interface FrameVideoRule {
  framesPerSecond: number
  /** 单段视频最多取的帧数；`Infinity` 表示实测范围内没有上限。 */
  maxFrames: number
  frame: FrameRule
  /** 全部帧合计的像素预算：帧数多时每帧先等比缩小；`Infinity` 表示实测范围内没有该预算。 */
  maxTotalPixels: number
  base: number
  /** 有音轨时每秒另计的 token；不理解声音的模型为 0。 */
  audioPerSecond: number
  /** 单段视频的上限；`Infinity` 表示实测范围内没有上限。 */
  maxTokens: number
  /** 本轮原生发送的范围。目录中不设限（`ANY_VIDEO`），由 `agent` 的 `runDensity` 按模型规格与发送能力填写。 */
  accepts: VideoRange
}

/**
 * 一帧的计数规则：宽高各按 `patch` 像素分格，格数相乘再加 `base`。单帧像素超过 `maxPixels` 时先等比缩小，
 * 缩小后的宽高按格向下取整。
 *
 * 不要换成按像素面积计算（图片的 `ImageRule`）：分格时宽高各自取整，854×480 在 28 像素格下为 31×18 格，
 * 按面积计算偏低 4.5%。
 */
export interface FrameRule {
  patch: number
  /** 未缩小时宽高的取整方式：`ceil` 向上取整，`round` 取最近的整数。 */
  rounding: 'ceil' | 'round'
  maxPixels: number
  base: number
}

/** 原生发送的视频范围：字节数与时长（秒）。超出时发送前改为抽取关键帧，估算记 0。 */
export interface VideoRange {
  maxBytes: number
  minSeconds: number
  maxSeconds: number
}

export const ANY_VIDEO: VideoRange = {
  maxBytes: Number.POSITIVE_INFINITY,
  minSeconds: 0,
  maxSeconds: Number.POSITIVE_INFINITY,
}

/**
 * 视频超出原生发送范围的原因。无法读取时长或画面尺寸（`unknown`）时同样不原生发送：百炼与智谱对不写时长的 WebM、
 * 无法读取画面尺寸的 mp4 都以 400 拒绝（2026-10-27 实测），而抽帧仍可读取这类文件。
 */
export type VideoOutOfRange = 'bytes' | 'unknown' | 'short' | 'long'

export function videoOutOfRange(meta: VideoMeta, r: VideoRange): VideoOutOfRange | null {
  if (meta.bytes > r.maxBytes) return 'bytes'
  if (meta.seconds === null || meta.size === null) return 'unknown'
  if (meta.seconds < r.minSeconds) return 'short'
  return meta.seconds > r.maxSeconds ? 'long' : null
}

/**
 * 未标定的模型使用此档：各项取已实测各档（`catalog.ts`）的最大值并向上取整；生僻字取字节级上界：
 * 基本平面的汉字在 UTF-8 中占 3 字节，按字节回退的 tokenizer 每字节至多一个 token。
 *
 * 每一项都不低于任何已实测的模型，因此对已实测的 tokenizer 都偏高而不偏低。
 * 代价是读数偏高：未收录的模型只能偏高，不能偏低。
 */
export const DEFAULT_DENSITY: TokenDensity = {
  cjk: 1.1,
  rareCjk: 3,
  word: 0.33,
  letter: 0.2,
  caseBreak: 3.3,
  digit: 1.4,
  punctRun: 1.7,
  punct: 0.6,
  space: 0.82,
  other: 1.3,
  message: 6.4,
  // 每 token 像素取最小、像素上限取最大、固定开销取按张计数的型号（每张约 1350），对每个已测型号都不偏低。
  image: { pixelsPerToken: 770, minPixels: 0, maxPixels: 8_600_000, base: 1350 },
  // 每帧取各档中较大的计数（28 像素格向上取整、不缩小，每帧开销取较大者），每段开销与音频取较大者，上限取不设上限的一档。
  video: {
    framesPerSecond: 1,
    maxFrames: Number.POSITIVE_INFINITY,
    frame: { patch: 28, rounding: 'ceil', maxPixels: Number.POSITIVE_INFINITY, base: 10 },
    maxTotalPixels: Number.POSITIVE_INFINITY,
    base: 7,
    audioPerSecond: 7,
    maxTokens: Number.POSITIVE_INFINITY,
    accepts: ANY_VIDEO,
  },
}

/** 缩略图的长边像素：`agent` 的 `thumbnailOf` 按它缩小，估算按它换算缩略图的尺寸。 */
export const THUMBNAIL_EDGE = 768

/** 一张图片计为多少 token。宽高未知时按该规则的像素上限计：只能偏高，不能偏低。 */
export function estimateImage(size: ImageSize | null, d: TokenDensity): number {
  return Math.ceil(imageTokens(size, d.image))
}

function imageTokens(size: ImageSize | null, r: ImageRule): number {
  const pixels =
    size === null
      ? r.maxPixels
      : Math.min(r.maxPixels, Math.max(r.minPixels, size.width * size.height))
  return r.base + pixels / r.pixelsPerToken
}

/**
 * 一段视频计为多少 token。不原生发送的视频（该档没有视频规则、超出原生发送范围、无法读取时长或画面尺寸、
 * 文件已不存在）发送时被替换为一行说明，记 0。原生发送的视频都能读取时长与尺寸，因此估算覆盖全部发出的视频。
 */
export function estimateVideo(meta: VideoMeta | null, d: TokenDensity): number {
  const r = d.video
  if (!r || !meta || videoOutOfRange(meta, r.accepts)) return 0
  // 客户端引用不预发帧或音轨，时长和分辨率不参与首笔估算。
  if ('referenceTokens' in r) return r.referenceTokens
  if (meta.seconds === null || meta.size === null) return 0
  const frames = Math.min(r.maxFrames, Math.max(1, Math.round(meta.seconds * r.framesPerSecond)))
  const maxPixels = Math.min(r.frame.maxPixels, r.maxTotalPixels / frames)
  const audio = meta.audio ? Math.round(meta.seconds * r.audioPerSecond) : 0
  return Math.min(r.maxTokens, r.base + frames * frameTokens(meta.size, r.frame, maxPixels) + audio)
}

function frameTokens({ width, height }: ImageSize, r: FrameRule, maxPixels: number): number {
  const pixels = width * height
  if (pixels > maxPixels) {
    const scale = Math.sqrt(pixels / maxPixels)
    const cols = Math.max(1, Math.floor(width / scale / r.patch))
    return cols * Math.max(1, Math.floor(height / scale / r.patch)) + r.base
  }
  const fit = r.rounding === 'ceil' ? Math.ceil : Math.round
  return Math.max(1, fit(width / r.patch)) * Math.max(1, fit(height / r.patch)) + r.base
}

/** 依次尝试解码的 base64 前缀长度：48 B、4 KB、64 KB、256 KB，均为 4 的倍数。 */
const BASE64_HEADS = [64, 5464, 87_384, 349_528]
const SIZE_CACHE_LIMIT = 512
const sizeCache = new Map<string, ImageSize | null>()

/**
 * base64 图片的像素宽高，只解码文件头。JPEG 的尺寸位于第一个 SOF 段，其前可能有带缩略图的 EXIF，
 * 因此依次解码更长的前缀直至读出尺寸。按 base64 字符串缓存：估算按消息反复调用，同一张图只解析一次。
 */
export function imageSizeOfBase64(data: string): ImageSize | null {
  const hit = sizeCache.get(data)
  if (hit !== undefined) return hit
  let size: ImageSize | null = null
  for (const n of BASE64_HEADS) {
    size = imageSizeOf(decodeImageBytes(data.slice(0, n)))
    if (size || n >= data.length) break
  }
  if (sizeCache.size >= SIZE_CACHE_LIMIT) {
    const oldest = sizeCache.keys().next().value
    if (oldest !== undefined) sizeCache.delete(oldest)
  }
  sizeCache.set(data, size)
  return size
}

/** 图像块的像素宽高：base64 读文件头，正文库引用取入库时记录的尺寸，缩略图按 `THUMBNAIL_EDGE` 缩小。 */
function imageBlockSize(block: Extract<ContentBlock, { type: 'image' }>): ImageSize | null {
  const s = block.source
  const size =
    s.kind === 'base64' ? imageSizeOfBase64(s.data) : s.kind === 'resource' ? s.size : null
  if (!size || !block.thumbnail) return size
  // 与 `thumbnailOf` 的缩放算式相同。
  const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(size.width, size.height))
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  }
}

const NONE = 0
const LETTER = 1
const DIGIT = 2
const PUNCT = 3
const SPACE = 4

/**
 * 按码元计数十项特征（`TEXT_FEATURES`）。
 *
 * 字母、数字、标点、空白只按 ASCII 判定；中文标点与全角符号（U+3000–303F、U+FF00–FFEF）与常用字计入
 * `cjk`，基本区的其余汉字、扩展 A 区（U+3400–4DBF）、兼容区（U+F900–FAFF）计入 `rareCjk`；代理对按一个码点
 * 计入 `other`。标定脚本使用同一个函数，改动计数规则后必须重新标定全部档位。
 */
export function textFeatures(text: string): Record<TextFeature, number> {
  const f: Record<TextFeature, number> = {
    cjk: 0,
    rareCjk: 0,
    word: 0,
    letter: 0,
    caseBreak: 0,
    digit: 0,
    punctRun: 0,
    punct: 0,
    space: 0,
    other: 0,
  }
  let prev = NONE
  let prevLower = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) {
      if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
        const upper = c <= 0x5a
        f.letter++
        if (prev !== LETTER) f.word++
        else if (upper && prevLower) f.caseBreak++
        prevLower = !upper
        prev = LETTER
      } else if (c >= 0x30 && c <= 0x39) {
        f.digit++
        prev = DIGIT
      } else if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) {
        if (prev !== SPACE) f.space++
        prev = SPACE
      } else if (c > 0x20 && c < 0x7f) {
        f.punct++
        if (prev !== PUNCT) f.punctRun++
        prev = PUNCT
      } else {
        f.other++
        prev = NONE
      }
      continue
    }
    // 代理对的后半：前半已按一个码点计入。
    if (c >= 0xdc00 && c <= 0xdfff) continue
    if ((c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) || COMMON_HANZI_CODES.has(c))
      f.cjk++
    else if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0xf900 && c <= 0xfaff)
    )
      f.rareCjk++
    else f.other++
    prev = NONE
  }
  return f
}

function count(text: string, d: TokenDensity): number {
  if (!text) return 0
  return weigh(textFeatures(text), d)
}

/** 十项计数乘以系数之和。正文与声明了特征计数的文本块（`ContentBlock` 的 `features`）共用。 */
function weigh(f: TextFeatureCounts, d: TokenDensity): number {
  let total = 0
  for (const k of TEXT_FEATURES) total += f[k] * d[k]
  return Math.ceil(total)
}

/** 自然语言正文与代码。 */
export function estimateText(text: string, d: TokenDensity): number {
  return count(text, d)
}

/** 结构化数据（工具 schema、tool call 参数、工具结果 JSON），按序列化后的文本计数。 */
export function estimateJson(value: unknown, d: TokenDensity): number {
  if (value === undefined || value === null) return 0
  try {
    return count(typeof value === 'string' ? value : JSON.stringify(value), d)
  } catch {
    // 循环引用等。返回 0 而不是抛错：估算失败不应导致整轮请求无法发起。
    return 0
  }
}

/**
 * 一条消息的内容块。
 *
 * 图片按宽高计算（`estimateImage`），视频按时长与画面尺寸计算（`estimateVideo`）；
 * 不得经由 JSON 序列化估算：按 base64 长度估算会使读数严重偏高（量级见文件头）。
 * 声明了特征计数的文本块按该计数计、不按 `text` 计：发出的是另一段内容，`text` 只是它的标记。
 */
export function estimateContent(
  content: string | ContentBlock[] | undefined,
  d: TokenDensity,
): number {
  if (!content) return 0
  if (typeof content === 'string') return count(content, d)
  let total = 0
  for (const block of content) {
    if (block.type === 'text')
      total += block.features ? weigh(block.features, d) : count(block.text, d)
    else if (block.type === 'image') total += estimateImage(imageBlockSize(block), d)
    else if (block.type === 'audio') total += estimateAudio(block.meta, block.mimeType, d)
    else total += estimateVideo(block.meta, d)
  }
  return total
}

/**
 * 一条 wire 消息的全部占用。
 *
 * 五部分缺一不可：协议开销、正文、工具调用参数、思考正文、随工具结果附带的工具定义。
 */
export function estimateMessage(m: WireMessage, d: TokenDensity): number {
  let total = d.message + estimateContent(m.content, d)
  // 原生推理条目按 provider 回报的 token 数计：签名与密文按字节估算会高出数倍。
  // 存在该条目时思考正文不发送（`reasoningReplay`），两者只计一份。
  if (m.responseReasoning) total += m.responseReasoning.tokens
  else if (m.reasoningContent) total += estimateText(m.reasoningContent, d)
  for (const call of m.toolCalls ?? []) {
    total += estimateText(call.name, d) + estimateJson(call.arguments, d)
  }
  if (m.videoReplay) total += estimateJson(m.videoReplay.items, d)
  if (m.tools) total += estimateSchemas(m.tools, d)
  // 延迟工具加载的引用展开按当前定义大小计入；字段只由本地装配写入，适配器不发送。
  if (m._toolReferenceTokens) total += m._toolReferenceTokens
  return Math.ceil(total)
}

export function estimateMessages(messages: readonly WireMessage[], d: TokenDensity): number {
  let total = 0
  for (const m of messages) total += estimateMessage(m, d)
  return total
}

/** 工具 schema：按序列化后的 JSON 计数。 */
export function estimateSchemas(tools: readonly ToolSchema[], d: TokenDensity): number {
  const visible = tools.filter((t) => !t.deferLoading)
  return visible.length ? estimateJson(visible, d) : 0
}

/** 整个请求：冻结前缀 + 工具 schema + 全部消息。 */
export function estimateRequest(req: ChatRequest, d: TokenDensity): number {
  const system = req.system.reduce((n, b) => n + estimateText(b.text, d), 0)
  return system + estimateSchemas(req.tools, d) + estimateMessages(req.messages, d)
}
