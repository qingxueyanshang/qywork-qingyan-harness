/**
 * 投递额度：一次 provider 决策内全部工具结果共用的额度，以及超出额度时的续读落盘。
 *
 * 额度 = 决策开始时软阈值以下的剩余空间，由 `loop/tool-wave.ts` 在执行第一批工具之前开账。
 * 软阈值以上的部分留给本轮输出、下一批结果与估算误差（`loop/request.ts` 的 `softLimit`），
 * 此处不再另扣输出。
 *
 * 结果在执行时按额度定稿后落库，投影只读取已落库的 payload：额度随占用变化，但不改写历史字节。
 */

import {
  estimateContent,
  estimateImage,
  estimateJson,
  estimateVideo,
  imageSizeOfBase64,
  type TokenDensity,
  type VideoMeta,
} from '@qywork/ai'
import type { ImageSize, IntermediateResourceRef, ResourceCoverage, ResourceId } from '@qywork/core'
import { isStoredToolImage } from '@qywork/store'
import { type CompactThreshold, textsOf, thresholdBasis } from './loop/request.ts'
import type { SinkPort, ToolContext, ToolOutcome } from './registry.ts'
import { videoMetaOf } from './video-meta.ts'

const SPENT_KEY = 'ctx.batchSpent'
const SEQUENCE_KEY = 'ctx.batchSequence'
/** 当前投递批次的序号；尚未开账时没有上一批可沿用的结果。 */
export function batchSequence(state: Map<string, unknown>): number | undefined {
  return state.get(SEQUENCE_KEY) as number | undefined
}
const ROOM_KEY = 'ctx.batchRoom'
const RESERVE_KEY = 'ctx.batchReserve'
const CAPPED_KEY = 'ctx.batchCapped'

/**
 * 开账。每次 provider 决策调用一次，全部批次共用。返回传入的 `state`。
 *
 * `reserve` 是单次投递为下一次决策留出的量（`deliveryCap`），取半份尾部保留量（`tailRetain`）。
 * 必须由开账方传入：尾部保留量随触发线变化，只有开账方持有本轮的触发线。
 *
 * 不要改为每批开账一次：一次决策分多批执行时，逐批重新开账会使总量超过决策开始时的余量。
 */
export function openBatchBudget<T extends Map<string, unknown>>(
  state: T,
  room: number,
  reserve: number,
): T {
  state.set(SEQUENCE_KEY, (batchSequence(state) ?? 0) + 1)
  state.set(ROOM_KEY, Math.max(0, Math.floor(room)))
  state.set(RESERVE_KEY, Math.max(0, Math.floor(reserve)))
  state.set(SPENT_KEY, 0)
  state.set(CAPPED_KEY, false)
  return state
}

/**
 * 当前账目所属的决策中是否有投递触及单次上限：超出 `deliveryCap` 的准入被拒绝（`chargeBatchBudget`），
 * 或正文按该上限截短后部分投递（`recordCappedSpent`、`boundExecutedOutcome`）。
 *
 * 执行工具之前的检查点在开立下一次决策的账目之前读取它（`loop/compact.ts` 的 `compactBeforeTools`）。
 * 尚未开账时为 false。
 */
export function batchCapped(state: ReadonlyMap<string, unknown>): boolean {
  return state.get(CAPPED_KEY) === true
}

/**
 * 当前账目所属决策的结果是否会在下一次决策执行工具之前被收纳：触及单次上限，且投递量不低于预留量。
 * 预留量与自动收纳的回收下限同为半份尾部保留量；回收量为投递量减去信封，投递量不低于预留量时检查点收纳该段。
 * 下一次回复不调用工具时收纳不发生；本判定只决定缓存断点，判定不成立只影响计费，不影响请求内容。
 */
export function foldsBeforeNextDecision(state: ReadonlyMap<string, unknown>): boolean {
  if (!batchCapped(state)) return false
  const spent = state.get(SPENT_KEY)
  const reserve = state.get(RESERVE_KEY)
  return typeof spent === 'number' && typeof reserve === 'number' && spent >= reserve
}

function account(state: Map<string, unknown>): { room: number; reserve: number; spent: number } {
  const room = state.get(ROOM_KEY)
  // 不设默认额度：工具只经 AgentLoop 执行，未开账说明调用方遗漏了开账，设默认值等于不限额放行。
  if (typeof room !== 'number') throw new Error('投递额度未开账')
  return {
    room,
    reserve: state.get(RESERVE_KEY) as number,
    spent: (state.get(SPENT_KEY) as number | undefined) ?? 0,
  }
}

/** 本次决策的剩余额度（token）。单次投递的大小用 `deliveryCap` 确定，不要直接使用该值。 */
export function batchRemaining(ctx: Pick<ToolContext, 'state'>): number {
  const { room, spent } = account(ctx.state)
  return Math.max(0, room - spent)
}

/**
 * 正常投递额度的预留基准与软阈值以下自动收纳的尾部保留量（token）：触发线的 5/16，
 * 触发线与 `softLimit` 出自同一算式（`thresholdBasis`），比例为 80 时等于窗口的 1/4。
 *
 * 仅用于正常工具投递分页（`openBatchBudget` / `deliveryCap`）及软阈值以下的收纳检查点，
 * 与压缩时按剩余空间计算的尾部保留量分开：正常大文件读取不得受限于压后首请求目标。
 */
export function tailRetain(threshold: CompactThreshold): number {
  return Math.floor((thresholdBasis(threshold) * 5) / 1600)
}

/**
 * 压后完整请求的总量目标（token），含固定头、当前环境与受保护的历史。能压到目标时不超出目标：
 * 定向保留与尾部只在目标以内选取。超出目标只因必须保留的内容（固定开销、最近两条本人指令、尚未读取的末批结果），
 * 此时只多留摘要所需的空间。不要为了压低总量收纳尚未读取的末批：模型会把同一段重新读取一遍。
 */
export const COMPACTION_TARGET_TOKENS = 100_000

/**
 * 压后首个请求的硬顶（token）。不是填充目标：压缩端只按 `COMPACTION_TARGET_TOKENS` 选取。
 * 其余内容全部折叠后仍超过硬顶时，尚未读取的末批同样收纳；固定开销本身超过硬顶时如实报告超支。
 * 压后首个请求超过硬顶时（上一次压缩的摘要未完成），发送前再压缩一次，仍超过时不发送。
 */
export const COMPACTION_HARD_CAP_TOKENS = 150_000

/**
 * 受保护内容已越过软线时，在物理窗口余量内给摘要保留的预算（token）。
 *
 * 投影固定开销约 200 token，事实清单最多占其余部分的一半，剩余空间用于已有摘要块与新摘要块；
 * 低于该预算时，事实清单与摘要互相挤压，摘要器容易因输出空间不足而失败。
 */
export const COMPACTION_PROJECTION_FLOOR_TOKENS = 3_000

/**
 * 单次投递可用的额度上限（token）：为下一次决策留出开账时写入的预留量（半份尾部保留量）；
 * 余额不足时单次不超过预留量。
 *
 * 不要放宽到全部余额：填满余额的结果使占用达到软阈值，下一次发送前即越线，而此时该结果尚未
 * 被模型读取、不能收纳，只能调用模型写摘要。实测 1M 窗口读取约 3 倍窗口大小的文件：不留余量时
 * 11 次压缩中有 5 次是模型摘要。
 *
 * 按该上限截短的投递记为触及上限（`batchCapped`）：下一次决策开始前，执行工具之前的检查点先收纳该段，
 * 续读的下一段因此能读满余量。
 */
export function deliveryCap(ctx: Pick<ToolContext, 'state'>): number {
  const { room, reserve, spent } = account(ctx.state)
  const remaining = Math.max(0, room - spent)
  return Math.max(remaining - reserve, Math.min(remaining, reserve))
}

/** 未指定读取范围时使用窗口的 1/16（2k–12k token），不超过本次决策的安全余量。 */
export function firstPageCap(ctx: Pick<ToolContext, 'state' | 'contextWindow'>): number {
  const defaultInlineCap = Math.min(12_000, Math.max(2_000, Math.floor(ctx.contextWindow / 16)))
  return Math.min(deliveryCap(ctx), defaultInlineCap)
}

/**
 * 记录一笔已定稿的用量，不做准入判定。
 *
 * 用于已执行的工具：动作已经发生，结果不能改报失败。累计值允许超过额度，
 * 超过后余额按 0 报告，同一决策中后续的读取工具据此缩小投递量。
 */
export function recordBatchSpent(
  ctx: Pick<ToolContext, 'state'>,
  tokens: number,
): { remaining: number } {
  const { room, spent } = account(ctx.state)
  const next = spent + tokens
  ctx.state.set(SPENT_KEY, next)
  return { remaining: Math.max(0, room - next) }
}

/**
 * 记录一笔按单次投递上限截短的投递（部分投递），并记为触及上限（`batchCapped`）。
 *
 * 用于不经 `chargeBatchBudget` 的拒绝、直接按 `deliveryCap` 确定投递大小的调用方。不要改用
 * `recordBatchSpent`：不记为触及上限时，下一次决策开始前不收纳该段，续读段大小交替变化。
 */
export function recordCappedSpent(
  ctx: Pick<ToolContext, 'state'>,
  tokens: number,
): { remaining: number } {
  ctx.state.set(CAPPED_KEY, true)
  return recordBatchSpent(ctx, tokens)
}

/**
 * 只读工具的准入：不超过 `deliveryCap` 时记账并放行，超过时不记账、记为触及上限。`cap` 是当前单次投递的上限，
 * 无法整份投递的调用方据此确定部分投递的大小。
 *
 * 写入类工具不要使用它：副作用已经发生时报告「超出额度」等于告知模型操作未成功。
 */
export function chargeBatchBudget(
  ctx: Pick<ToolContext, 'state'>,
  tokens: number,
): { ok: boolean; cap: number } {
  const cap = deliveryCap(ctx)
  if (tokens > cap) {
    ctx.state.set(CAPPED_KEY, true)
    return { ok: false, cap }
  }
  const { spent } = account(ctx.state)
  ctx.state.set(SPENT_KEY, spent + tokens)
  return { ok: true, cap: deliveryCap(ctx) }
}

/**
 * 一段将作为工具结果投递的正文的估算大小。准入判定与请求估算使用同一估算函数（`estimateJson`）：
 * 改用其他函数时，扣除的额度与实际进入窗口的量不一致。
 */
export function deliveredTokens(text: string, density: TokenDensity): number {
  return estimateJson(text, density)
}

/**
 * 按一张图片的宽高扣除投递额度。余量不足以容纳时仍然投递并记录用量：报告失败的回合不产出内容，
 * 超出的部分由下一次发送前的压缩回收。
 */
export function chargeImage(
  ctx: Pick<ToolContext, 'state' | 'density'>,
  size: ImageSize | null,
): void {
  const tokens = estimateImage(size, ctx.density)
  if (!chargeBatchBudget(ctx, tokens).ok) recordBatchSpent(ctx, tokens)
}

/** 按一段原生发送的视频的时长与画面尺寸扣除投递额度（`estimateVideo`）。余量不足时的处理同 `chargeImage`。 */
export function chargeVideo(
  ctx: Pick<ToolContext, 'state' | 'density'>,
  meta: VideoMeta | null,
): void {
  const tokens = estimateVideo(meta, ctx.density)
  if (!chargeBatchBudget(ctx, tokens).ok) recordBatchSpent(ctx, tokens)
}

/**
 * 工具结果中一张图片的像素宽高：工具返回的 base64 读文件头，入库后的引用取记录的尺寸。
 * 与请求侧（`ai/tokens.ts` 的 `estimateContent`）取尺寸的方式相同。
 */
function outcomeImageSize(entry: unknown): ImageSize | null {
  if (isStoredToolImage(entry)) return entry.size ?? null
  const data = (entry as { data?: unknown } | null)?.data
  return typeof data === 'string' ? imageSizeOfBase64(data) : null
}

/** 工具结果中一段视频的元数据，按路径读取（`videoMetaOf`）。 */
function outcomeVideoMeta(entry: unknown): VideoMeta | null {
  const path = (entry as { path?: unknown } | null)?.path
  return typeof path === 'string' && path ? videoMetaOf(path) : null
}

/**
 * 一条结果放入信封后的占用：message 与 data 按写入 JSON 后的形式估算，计入换行等转义字符；
 * 图片按宽高、视频按时长与画面尺寸计（`estimateImage`、`estimateVideo`），附带文本块按声明的特征计数计
 * （`loop/request.ts` 的 `textsOf`，经 `estimateContent`），与请求侧的计算方法一致。
 *
 * 信封中 `tool` / `status` 等固定键约数十 token，不在此计算，由软阈值以上的预留空间覆盖。
 */
export function outcomeTokens(
  parts: { message: string; data?: Record<string, unknown> | undefined },
  density: TokenDensity,
): number {
  const data = parts.data ?? {}
  const images = Array.isArray(data.images) ? data.images : []
  const videos = Array.isArray(data.videos) ? data.videos : []
  const { images: _bytes, videos: _paths, texts: _texts, ...rest } = data
  return (
    deliveredTokens(JSON.stringify({ summary: parts.message, result: rest }), density) +
    estimateContent(textsOf(data), density) +
    images.reduce((n: number, e) => n + estimateImage(outcomeImageSize(e), density), 0) +
    videos.reduce((n: number, e) => n + estimateVideo(outcomeVideoMeta(e), density), 0)
  )
}

/**
 * 将 token 额度换算为字节数。
 *
 * 按每字节 token 数的上界反算：一个 ASCII 字节至多计入本类一项与一次连续段的起点（字母另计驼峰分段）；
 * 汉字在 UTF-8 中占三字节；其他字符至少一字节。取最大值，据此换算出的字节数对任何正文都不超出额度。
 * 该结果对常见文本偏保守；可以按实际内容计算的位置使用 `headBytesWithin`。
 */
export function tokensToBytes(tokens: number, density: TokenDensity): number {
  const d = density
  const perByte = Math.max(
    d.letter + d.word + d.caseBreak,
    d.digit,
    d.punct + d.punctRun,
    d.space,
    d.other,
    d.cjk / 3,
    d.rareCjk / 3,
  )
  return Math.max(0, Math.floor(tokens / perByte))
}

/**
 * 实测正文每 token 对应的最大字节数取整后加余量：各模型各类真实样本中最高为英文思考正文的 5.3（2026-10-27）。
 *
 * 不按系数反算下界：连续空白只计一次段起点，按系数反算时，较长的连续空白的下界趋近于 0，换算结果没有上限。
 */
const MAX_BYTES_PER_TOKEN = 8

/**
 * `tokens` 最多对应的字节数，再加一个码点的余量。用于确定先截取多少正文再估算的上限。
 * 连续空白等极端正文在该字节数内估算值仍可能低于额度，此时按该字节数截取，少投递而不超额。
 */
export function tokensToMaxBytes(tokens: number): number {
  return Math.max(0, Math.ceil(tokens * MAX_BYTES_PER_TOKEN) + 4)
}

/**
 * 在 `tokens` 额度内，正文开头最多可投递的字节数，结果位于码点边界上。
 *
 * 按写入 JSON 字符串后的实际估算值二分查找，不用 `tokensToBytes` 的上界换算：该换算对中文偏保守，
 * 实测会空出约四分之一的额度，多出的续读轮次都要重新支付一次前缀费用。
 * 二分范围限定在两档密度换算出的字节数之间，每次估算的量与额度处于同一量级。
 */
export function headBytesWithin(body: Uint8Array, tokens: number, density: TokenDensity): number {
  if (tokens <= 0) return 0
  const cost = (n: number) =>
    deliveredTokens(JSON.stringify(decodeUtf8Boundary(body.subarray(0, n), 'head')), density)
  let fit = Math.min(body.byteLength, tokensToBytes(tokens, density))
  let over = Math.min(body.byteLength, tokensToMaxBytes(tokens))
  if (cost(over) <= tokens) return over
  if (cost(fit) > tokens) fit = 0
  while (over - fit > 1) {
    const mid = (fit + over) >> 1
    if (cost(mid) <= tokens) fit = mid
    else over = mid
  }
  return fit
}

/**
 * 在 UTF-8 字符边界上解码。
 *
 * 从头部截取时丢弃末尾不完整的字符，从尾部截取时丢弃开头不完整的字符。
 * 用 `fatal: true` 逐字节回退比自行判断续字节更可靠：续字节的判定规则
 * 在四字节字符与代理对上容易出错。
 */
export function decodeUtf8Boundary(slice: Uint8Array, side: 'head' | 'tail'): string {
  const strict = new TextDecoder('utf-8', { fatal: true })
  // 最多回退 3 字节：UTF-8 单字符最长 4 字节。
  for (let back = 0; back <= 3 && back <= slice.byteLength; back++) {
    const candidate =
      side === 'head' ? slice.subarray(0, slice.byteLength - back) : slice.subarray(back)
    try {
      return strict.decode(candidate)
    } catch {
      // 仍位于字符中间，再回退一个字节。
    }
  }
  // 四次均失败说明该段不是合法 UTF-8（二进制输出）。使用宽松解码，替换字符如实保留。
  return new TextDecoder('utf-8').decode(slice)
}

/** `landHead` 的结果。 */
export interface HeadDelivery {
  /** 投递给模型的头部。 */
  text: string
  /** 头部在正文中的结束字节位置。等于 `totalBytes` 表示已完整投递。 */
  nextOffset: number
  totalBytes: number
  /** 正文存入正文库后的引用；已完整投递或存储失败时为 `null`。 */
  resource: IntermediateResourceRef | null
  /** 没有 sink 或落盘失败时的原因；非空时头部之后的部分不可续读。 */
  unavailable: string | null
}

/**
 * 投递额度内可容纳的头部，完整正文存储一次，供 `read_resource` 从 `nextOffset` 续读。
 *
 * 用于原工具无法按范围续读的正文：历史条目、记忆、技能、MCP 与插件的结果、`read_file` 的单行。
 * 只取头部、不取首尾摘录：续读从头部结束处继续，首尾摘录会使尾部被投递两次。
 */
export function landHead(
  sink: SinkPort | null,
  input: {
    toolName: string
    sourceType: string
    body: Uint8Array
    mimeType: string | null
    budgetBytes: number
    query?: string
  },
): HeadDelivery {
  const totalBytes = input.body.byteLength
  const text = decodeUtf8Boundary(
    input.body.subarray(0, Math.min(Math.max(0, input.budgetBytes), totalBytes)),
    'head',
  )
  const nextOffset = new TextEncoder().encode(text).byteLength
  if (nextOffset >= totalBytes) {
    return { text, nextOffset: totalBytes, totalBytes, resource: null, unavailable: null }
  }
  const coverage: ResourceCoverage = {
    deliveredBytes: nextOffset,
    totalBytes,
    truncated: true,
    ...(input.query ? { query: input.query } : {}),
  }
  if (!sink) return { text, nextOffset, totalBytes, resource: null, unavailable: '没有正文库' }
  try {
    const landed = sink.land({
      toolName: input.toolName,
      sourceType: input.sourceType,
      body: input.body,
      mimeType: input.mimeType,
      coverage,
    })
    return {
      text,
      nextOffset,
      totalBytes,
      resource: {
        resourceId: landed.resourceId as ResourceId,
        status: 'complete',
        contentHash: landed.contentHash,
        sizeBytes: totalBytes,
        mimeType: input.mimeType,
        coverage,
      },
      unavailable: null,
    }
  } catch (err) {
    return {
      text,
      nextOffset,
      totalBytes,
      resource: null,
      unavailable: err instanceof Error ? err.message : String(err),
    }
  }
}

/** 头部之后的续读说明。与 `landHead` 的结果一一对应，调用方将其拼接在头部之后。 */
export function continuationNote(head: HeadDelivery): string {
  if (head.nextOffset >= head.totalBytes) return ''
  const rest = head.totalBytes - head.nextOffset
  if (head.resource) {
    return (
      `\n\n[超出上下文剩余空间，已返回 ${head.nextOffset} / ${head.totalBytes} 字节。` +
      `完整内容已保存为 ${head.resource.resourceId}，用 read_resource 从 offset=${head.nextOffset} 续读。]`
    )
  }
  return `\n\n[超出上下文剩余空间，其余 ${rest} 字节未投递，且无法保存：${head.unavailable}。]`
}

/**
 * 已执行的第三方工具（MCP、插件）的结果按余额定稿。
 *
 * 结果不能改报失败，因此不做准入判定。超出余额时先把结构化 data 整份存入正文库，
 * 仍超出时再存入正文、只投递头部；返回结果保留 status / executed / errorKind 与资源地址，
 * 保持合法 JSON。最后按实际投递量记账。
 *
 * 不要按字符串截断 data：截断后的 JSON 不再合法，结构字段也会缺失。
 */
export function boundExecutedOutcome(
  ctx: Pick<ToolContext, 'state' | 'sink' | 'density'>,
  outcome: ToolOutcome,
  source: { toolName: string; sourceType: string },
): ToolOutcome {
  const remaining = deliveryCap(ctx)
  if (outcomeTokens(outcome, ctx.density) <= remaining) {
    recordBatchSpent(ctx, outcomeTokens(outcome, ctx.density))
    return outcome
  }
  ctx.state.set(CAPPED_KEY, true)

  const resources = [...(outcome.resources ?? [])]
  let message = outcome.message
  let data = outcome.data
  const { images, ...rest } = data ?? {}
  if (Object.keys(rest).length) {
    const body = new TextEncoder().encode(JSON.stringify(rest))
    const stored = landHead(ctx.sink, {
      toolName: source.toolName,
      sourceType: `${source.sourceType}:data`,
      body,
      mimeType: 'application/json',
      budgetBytes: 0,
    })
    if (stored.resource) resources.push(stored.resource)
    message +=
      stored.resource !== null
        ? `\n\n[结构化结果共 ${body.byteLength} 字节，已保存为 ${stored.resource.resourceId}，用 read_resource 读取。]`
        : `\n\n[结构化结果共 ${body.byteLength} 字节，超出上下文剩余空间且无法保存：${stored.unavailable}。]`
    data = images === undefined ? undefined : { images }
  }

  const fixed = outcomeTokens({ message: '', ...(data ? { data } : {}) }, ctx.density)
  if (outcomeTokens({ message, ...(data ? { data } : {}) }, ctx.density) > remaining) {
    const body = new TextEncoder().encode(message)
    const head = landHead(ctx.sink, {
      toolName: source.toolName,
      sourceType: source.sourceType,
      body,
      mimeType: 'text/plain',
      budgetBytes: headBytesWithin(body, remaining - fixed, ctx.density),
    })
    if (head.resource) resources.push(head.resource)
    message = head.text + continuationNote(head)
  }

  const bounded: ToolOutcome = {
    ...outcome,
    message,
    ...(resources.length ? { resources } : {}),
  }
  if (data) bounded.data = data
  else delete bounded.data
  recordBatchSpent(ctx, outcomeTokens(bounded, ctx.density))
  return bounded
}
