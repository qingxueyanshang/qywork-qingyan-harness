/**
 * 上下文压缩：两段式流程，单一入口。
 *
 * 本文件只负责压缩方式；压缩时机由 `agent/loop/compact.ts` 决定（发送前按占用与软阈值判定），
 * 取数与落库由 `runtime/compaction.ts` 负责。
 *
 * 按内容性质分工：确定性内容由算法处理，叙事性内容由模型处理。
 * 工具结果正文、调用参数、文件路径、资源定位符经过一次概括即不再可靠，而模型会依据
 * 它们修改文件，因此收纳段（`condenseMessage`）只保留信封、不改写保留的字节；多轮意图、
 * 当前状态、关键决定无法用正则归纳，由摘要段处理。
 *
 * 四条不变量：
 *
 * 1. 压缩是投影，不销毁数据。压缩产出一份 manifest，构造请求时按它投影；
 *    Message、Step 与正文库的字节均不改动。因此压缩可撤销、可重放，历史面板
 *    始终显示完整会话。
 * 2. 两条边界，收纳线 ≥ 摘要线。摘要线以内替换为「摘要 + 事实清单」，
 *    摘要线到收纳线之间消息原样、工具正文精简，收纳线之后逐字原样。
 * 3. 摘要段失败不回退整次压缩。收纳段是确定性产物，模型未写出摘要时收纳段照常
 *    落库、摘要线不变。不要为此增加本地拼装的降级摘要：机械截取的摘要与模型写的
 *    摘要外观相同，用户无从分辨。
 * 4. 中断即丢弃，不设例外。信号 abort 之后一律返回 `aborted`，包括摘要已生成完成的
 *    情形。压缩不可逆地改写模型可见的历史，中断后落库等于用用户未等待的摘要替换其会话。
 *    不要为「摘要已生成完成」设例外：增加一条例外即形成两条规则，而重新执行压缩的成本
 *    是零次模型调用。
 */

import type {
  ChatRequest,
  ProviderUsage,
  TokenDensity,
  WireMessage,
  WireToolCall,
} from '@qywork/ai'
import { estimateMessages, estimateText } from '@qywork/ai'
import type {
  ActionKind,
  CompactionCut,
  CompactionFacts,
  CompactionManifest,
  CompactionSummaryBlock,
  FileReadProgress,
  Message,
  ToolCategory,
} from '@qywork/core'
import { FILE_TARGET_CATEGORIES } from '@qywork/core'
import { fitSummaryDraft } from './bounded-summary.ts'
import type { SinkPort } from './registry.ts'

/**
 * 摘录长度上限：segment、事实条目、被折叠的调用参数共用该长度。
 *
 * 「一条事实一两句话」是可读性取舍，运行期没有可测量的依据。
 */
const EXCERPT = 320

/**
 * 事实清单占投影预算（扣除投影的固定部分之后）的比例上限。
 *
 * 逐字事实与叙事摘要各占一半。不划分时，事实清单在预算紧张时占满整份预算，摘要段随即
 * 因没有空间而失败，刚裁剪好的事实清单也随之作废：摘要线不变，事实清单不进入 manifest。
 */
const FACTS_BUDGET_SHARE = 0.5

/**
 * 已有摘要块占摘要空间（投影预算扣除投影的固定部分与事实清单之后）的比例上限。
 *
 * 超过时先合并最早的若干块，其余空间留给本次的新块。判据只检查合计量，不考虑块数：按 token 前缀缓存的线路上，
 * 追加新块时旧块仍在缓存前缀中，合并使合并处之后的前缀全部失效，而合计量很小的多个块不需要合并。
 * 取 0.5 的依据：窗口 8 万、比例 80 的长任务中约二十次压缩合并一次；取 0.25 时约三次合并一次，
 * 压缩次数不减少，多出的合并请求与合并处之后的缓存失效随之增加。
 */
const KEPT_SUMMARIES_SHARE = 0.5

/**
 * 旧摘要与新增记录单次合并的输入上限（token）。
 * 避免在大窗口模型上把过长的旧摘要与新增记录一次性混入单次改写，导致遗漏或地址丢失。
 */
const MAX_SINGLE_SHOT_INPUT_TOKENS = 60_000

/** 单次合并所需的最小可用输出空间（token），低于该值时退回分段路径。 */
const MIN_SINGLE_SHOT_SUMMARY_TOKENS = 400

/** 单次合并中，去重原文地址占有效输出预算的比例上限；超过时退回分段合并以免挤占叙事空间。 */
const MAX_SINGLE_SHOT_ADDRESS_SHARE = 0.5

/**
 * 可折单元的戳记。
 *
 * 字典序即产生顺序：run id 与 step seq 都单调递增，seq 定宽补零。
 * 同一执行波次的全部消息共用一个戳，切分边界只落在戳之间。
 */
export function stepStamp(runId: string, seq: number): string {
  return `${runId}:${String(seq).padStart(9, '0')}`
}

/**
 * 执行记录地址：摘要中的 `[action:…]`、收纳后信封中的 `step_id` 与 `read_history` 的 `step_id` 参数都使用这一写法。
 * 不要只写 step id：它在跨 run 的会话中不唯一。
 */
export function recordAddress(runId: string, stepId: string): string {
  return `${runId}:${stepId}`
}

/**
 * 一条消息在折叠顺序中的位置。`null` 表示不参与折叠（摘要投影等无戳消息）。
 *
 * 先比较消息 id，同一消息内再比较 step 戳：消息本体的戳为空串，排在其执行记录之前。
 */
export function unitKey(m: WireMessage): string | null {
  return m._messageId ? `${m._messageId}|${m._step ?? ''}` : null
}

/** 边界在折叠顺序中的位置。必须与 `unitKey` 格式一致，否则边界切分位置错误。 */
export function cutKey(cut: CompactionCut): string {
  return `${cut.messageId}|${cut.step ?? ''}`
}

/** 摘要线：最后一块摘要覆盖到的位置。没有摘要块时为 null。 */
export function summaryCutOf(m: CompactionManifest | null): CompactionCut | null {
  return m?.summaries.at(-1)?.through ?? null
}

/** 收纳线。manifest 缺少该键时收纳线与摘要线重合。 */
export function condenseCutOf(m: CompactionManifest | null): CompactionCut | null {
  return m?.condensedThrough ?? summaryCutOf(m)
}

/**
 * 压缩记录中描述压缩结果的字段，全部取自端口返回的同一份 manifest。
 *
 * 端口返回 `compacted` 的每条记录都写入这些字段，不按 phase 判断：容量拒绝后请求未变小时
 * manifest 同样已改写。记录写入是整体覆盖 payload，每次写入都须带上全部字段。
 */
export function compactionRecordOf(m: CompactionManifest): {
  manifestRevision: number
  compactedMessages: number
  occupancyAfter?: number
  summaryCut: CompactionCut | null
  condenseCut: CompactionCut | null
  recentDialogueKeys?: string[]
} {
  return {
    manifestRevision: m.revision,
    compactedMessages: m.compactedMessageCount,
    ...(m.contextAfter ? { occupancyAfter: m.contextAfter.total } : {}),
    summaryCut: summaryCutOf(m),
    condenseCut: condenseCutOf(m),
    ...(m.recentDialogueKeys?.length ? { recentDialogueKeys: m.recentDialogueKeys } : {}),
  }
}

/**
 * 收纳一条消息：只保留信封，保留部分的字节不改写。
 *
 * 工具结果只保留 `step_id / tool / status / executed / summary` 与落盘定位符 `resources`，
 * 移除正文：超过投递上限的正文已写入 sink，`read_resource` 可按这些 id 取回原文。
 * 调用参数中的长字符串（如 `write_file` 的完整正文）折叠为摘录与标记。
 *
 * `reasoningContent` 原样保留：带 tool_calls 的历史 assistant 消息缺少思考正文时，
 * DeepSeek 类兼容端点返回 400。
 *
 * 产物必须是纯函数结果、逐字稳定：每次构造请求都会执行投影，混入时间戳或随机量会使
 * 缓存断点之前的字节每次变化，前缀缓存始终无法命中。
 */
export function condenseMessage(m: WireMessage, pruneReasoning = false): WireMessage {
  if (
    pruneReasoning === true &&
    m.role === 'assistant' &&
    (m.responseReasoning || m.reasoningContent !== undefined)
  ) {
    const { responseReasoning: _native, reasoningContent: _text, ...rest } = m
    m = rest
  }
  if (m.role === 'tool') {
    const content = condenseToolResult(m.content, m._record)
    return content === m.content ? m : { ...m, content }
  }
  if (!m.toolCalls?.length) return m
  return { ...m, toolCalls: m.toolCalls.map(foldCallArguments) }
}

/**
 * 媒体块被移出后信封中 `images_omitted` 的值，由装配阶段的换出（`loop/request.ts` 的
 * `evictedMedia` 与 `omitImages`）与收纳共用。
 *
 * 该值陈述「此前已发送给你、现已移出」这一传输事实：装配阶段只换出最后一条 assistant 之前的
 * 媒体，它们已随得到回应的请求发出；收纳只作用于收纳线之前的较早轮次。
 * 不要写为「你已看过」：端点收到请求不等于模型读取了图像，部分端点会丢弃媒体块而不报错。
 * 也不要只写 `true` 或「已提供」：移除图像会使其后的原生推理失效，模型会判断自己从未收到
 * 该图像，向用户否认之前的检查并反复重新读取。系统提示词「工作方式」一节有同一条规则。
 * 必须逐字稳定：每次构造请求时投影都会重新生成这段文字。
 * 其中的「约 8 MB」「约 5 MB」即 `loop/request.ts` 的 `MEDIA_RETAIN_HIGH_BYTES` 与 `THUMBNAIL_RETAIN_BYTES`，
 * 修改上限时一并修改（有测试核对）。写明「取回的画面计入同一上限」：模型在读取本说明时决定是否取回。
 */
export const IMAGES_OMITTED =
  '此图像或视频此前已随请求发送给你，现已从请求中移出。已记录的观察结论仍可沿用；需要核实画面时，用 read_history 按 step_id 取回。'

export function toolEvidence(tool: unknown, result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const d = result as Record<string, unknown>
  if (
    tool === 'read_file' &&
    typeof d.startLine === 'number' &&
    typeof d.endLine === 'number' &&
    typeof d.totalLines === 'number'
  ) {
    const range = `已返回第 ${d.startLine}–${d.endLine} 行，共 ${d.totalLines} 行。`
    // 短小的定位片段原样交接，保留缩进；长段、整文件及预览只交接读取范围。
    if (d.focusLine === d.startLine && !d.preview && typeof d.content === 'string') {
      const first = d.content.split('\n', 3).join('\n')
      return `${range}\n${first.length <= EXCERPT ? first : `${first.slice(0, EXCERPT)}…`}`
    }
    const partial = d.startLine > 1 || d.endLine < d.totalLines
    return partial &&
      !d.preview &&
      typeof d.content === 'string' &&
      d.content.length > 0 &&
      d.content.length <= EXCERPT
      ? `${range}\n${d.content}`
      : range
  }
  if (tool === 'grep' && Array.isArray(d.matches)) {
    const matches = d.matches.filter((x): x is string => typeof x === 'string')
    const text = matches.join('\n')
    if (text && text.length <= EXCERPT) return `命中摘录：${text}`
    // 长列表优先保留各文件的实际命中行，而不是仅保存排在前面的几段正文。上下文行不是命中。
    const groups = new Map<string, string[]>()
    for (const item of matches) {
      const [head, ...rows] = item.split('\n')
      const single = rows.length ? null : /^(.*?):(\d+)(?::|$)/u.exec(head ?? '')
      const path = single?.[1] ?? head
      const nums = single ? [single[2]!] : rows.flatMap((r) => /^(\d+)(?::|$)/u.exec(r)?.[1] ?? [])
      if (!path || !nums.length) continue
      const group = groups.get(path) ?? []
      group.push(...nums)
      groups.set(path, group)
    }
    if (groups.size)
      return `命中位置：${excerpt(Array.from(groups, ([path, lines]) => `${path}:${lines.join(',')}`).join('；'), EXCERPT * 5)}`
    if (text) return `命中摘录：${excerpt(text, EXCERPT)}`
  }
  if (tool === 'run_command' && typeof d.exitCode === 'number') {
    const output = d.exitCode === 0 ? d.stdout : d.stderr || d.stdout
    return `退出码 ${d.exitCode}${typeof output === 'string' && output.trim() ? `；输出摘录：${excerpt(output.trim(), EXCERPT)}` : ''}`
  }
  return undefined
}

function condenseToolResult(
  content: WireMessage['content'],
  record: string | undefined,
): WireMessage['content'] {
  /*
   * 块数组：丢弃媒体块与信封之后的附带文本块（`loop/request.ts` 的 `textsOf`），只收纳文本信封，
   * 丢弃媒体时在信封中标记 `images_omitted`，丢弃附带文本块时标记 `result_omitted`。
   *
   * 装配时仍保留的媒体（`loop/request.ts` 的 `evictedMedia` 未换出的部分）位于收纳线之前时同样丢弃：
   * 触发压缩说明上下文空间已紧张，较早轮次的媒体最先移出。标记不可省略：收纳后的信封与新生成的
   * 成功信封形状相同，缺少该字段时模型会认为图像仍然可见。需要再次查看时按原路径重新 `read_file`，
   * 或用 `step_id` 经 `read_history` 取回。附带文本块是结果正文，只有它时信封中没有 `result`，
   * 不另行标记时模型无法得知正文已移除。
   *
   * 不要改为 `return content` 原样返回，否则带图的工具结果永远无法收纳。
   */
  if (Array.isArray(content)) {
    const text = content.find((b) => b.type === 'text')
    if (!text) return content
    const env = parseEnvelope(text.text)
    if (!env) return text.text
    const dropped = content.some((b) => b.type === 'image' || b.type === 'video')
    const droppedText = content.some((b) => b.type === 'text' && b !== text)
    return condenseToolResult(
      JSON.stringify({
        ...env,
        ...(dropped ? { images_omitted: IMAGES_OMITTED } : {}),
        ...(droppedText ? { result_omitted: true } : {}),
      }),
      record,
    )
  }
  const env = parseEnvelope(content)
  if (!env) return content
  const evidence = env.evidence ?? toolEvidence(env.tool, env.result)
  // 地址只在收纳后写入：正文仍在请求中时不需要取回地址，接口生成的调用编号不进入模型可见的正文。
  return JSON.stringify({
    ...(record ? { step_id: record } : {}),
    tool: env.tool,
    status: env.status,
    executed: env.executed,
    summary:
      record &&
      env.status === 'success' &&
      env.tool === 'read_canvas' &&
      typeof env.summary === 'string' &&
      env.summary.length > EXCERPT
        ? env.summary.split('\n', 1)[0]
        : env.summary,
    ...(evidence ? { evidence } : {}),
    ...(env.resources ? { resources: env.resources } : {}),
    ...(env.images_omitted ? { images_omitted: IMAGES_OMITTED } : {}),
    // 已收纳的内容再次收纳必须逐字相同：每次构造请求都执行投影，产物一旦变化，缓存全部失效。
    ...(env.result !== undefined || env.result_omitted ? { result_omitted: true } : {}),
  })
}

/**
 * 工具结果信封的反序列化。
 *
 * 正文由 `agent/loop/request.ts` 与 `runtime/transcript.ts` 用 `JSON.stringify` 生成，
 * 此处执行逆操作。无法解析时原样返回：无法收纳时保留原文是安全的处理，
 * 而投影抛出异常会使整轮 run 失败。
 */
function parseEnvelope(content: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(content)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function foldCallArguments(call: WireToolCall): WireToolCall {
  const folded = foldValue(call.arguments, '', 1024)
  return folded === call.arguments
    ? call
    : { ...call, arguments: folded as Record<string, unknown> }
}

/** 路径是取回地址，不占正文摘录预算；批量参数即使折叠成计数，也要保留所有路径。 */
const pathField =
  /(?:path|paths|directory|directories|cwd|root|files|reference_images|reference_videos|reference_audios)$/i

function arrayFacts(value: unknown[], key: string) {
  const paths = new Set<string>()
  const ops = new Set<string>()
  const visit = (v: unknown, k: string) => {
    if (typeof v === 'string') {
      if (pathField.test(k)) paths.add(v)
      if (k === 'op') ops.add(v)
    } else if (Array.isArray(v)) {
      for (const item of v) visit(item, k)
    } else if (v && typeof v === 'object') {
      for (const [field, item] of Object.entries(v)) visit(item, field)
    }
  }
  visit(value, key)
  return {
    foldedItems: value.length,
    ...(paths.size ? { paths: [...paths] } : {}),
    ...(ops.size ? { ops: [...ops] } : {}),
  }
}

function foldValue(value: unknown, key: string, budget: number): unknown {
  if (typeof value === 'string') {
    if (pathField.test(key)) return value
    if (key === 'ops_json' && value.length > budget) {
      try {
        const ops: unknown = JSON.parse(value)
        if (Array.isArray(ops)) return JSON.stringify(arrayFacts(ops, key))
        if (ops && typeof ops === 'object' && 'foldedItems' in ops) return value
      } catch {
        /* 非 JSON 的原文仍可按步骤地址取回。 */
      }
    }
    const size = Math.min(EXCERPT, Math.max(24, budget))
    return value.length <= size
      ? value
      : `${value.slice(0, size - 24)}…[已折叠 ${value.length} 字符]`
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'string') && pathField.test(key)) return value
    if (value.length > Math.max(4, Math.floor(budget / 16))) return arrayFacts(value, key)
    const items = value.map((item) => foldValue(item, key, Math.floor(budget / value.length)))
    return items.some((item, i) => item !== value[i]) ? items : value
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    const folded = entries.map(
      ([k, v]) => [k, foldValue(v, k, Math.floor(budget / entries.length))] as const,
    )
    return folded.some(([, v], i) => v !== entries[i]![1]) ? Object.fromEntries(folded) : value
  }
  return value
}

/**
 * 判断一条用户消息是否包含硬约束。
 *
 * 只决定排序，不决定去留：约束类排在前面，裁剪时最后被裁。
 * 用它过滤去留时，正则每遗漏一条，该约束就只存在于摘要中（可能被改写）；
 * 实测在真实会话上命中 0 条。
 */
function looksLikeConstraint(text: string): boolean {
  return (
    /不要|不能|不得|不用|禁止|必须|务必|一定要|只能|只准|只改|只做|别|避免|千万/.test(text) ||
    /记住|注意|保持|优先|默认|统一|约定|定为|设为|采用|改用|改为|改成|换成|改回|取消|解除|放开|允许|批准|不再|先不|暂不|等.{0,6}再|通过后|完成后|之后再/.test(
      text,
    ) ||
    /\d+\s*(分钟|小时|天|周|秒|毫秒|次|条|个|行|MB|KB|GB|%|万|千)/.test(text)
  )
}

/** 后台命令结束回执中的任务编号。 */
const TASK_RECEIPT_SETTLED = /\[后台任务回执\]\s*任务\s+([^\s：:，,]+)\s+已结束/g

/** 从活动任务条目中提取任务编号（首个空白或左括号之前的部分）。 */
function taskIdOfEntry(entry: string): string {
  const match = /^[^\s（(]+/.exec(entry.trim())
  return match ? match[0] : entry.trim()
}

/** target 视为文件路径的动作类别。`run` / `call` / `query` 的 target 是命令串与查询串，不进入文件清单。 */
const FILE_ACTION_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  'read',
  'write',
  'edit',
  'delete',
])

export interface CompactionAction {
  stepId: string
  /** 发生时本次折叠区已收录的对话条数，仅用于交接时还原交错顺序，不落库。 */
  afterMessages?: number
  tool: string
  status: string
  /** 动作类别。与 `category` 共同决定 target 是否计入「涉及的文件」。 */
  actionKind: ActionKind | null
  /** 工具类目，由工具行的开头得出（`categoryOfHead`）；未知时为 null。 */
  category: ToolCategory | null
  target: string | null
  summary: string
  /** 回执中实际交付的定位与检查结果，不据此推定文件已修改或图像已核实。 */
  evidence?: string
  errorCode?: string | null
  /** 本次调用落盘的正文 id。压缩后依靠它从内容库读取原文。 */
  resourceIds?: readonly string[]
  /** 按行读取时本次读取的行段与文件总行数；其余调用为 null 或缺省。 */
  lines?: { from: number; to: number; total: number } | null
  /** 后台任务状态：`active` 表示仍在运行，`settled` 表示已结束或已停止。 */
  task?: { id: string; state: 'active' | 'settled'; label?: string } | null
}

export interface CompactionInput {
  /** 上一条摘要线到新折叠线之间的对话文本，按时间升序。 */
  messages: {
    /**
     * 取回地址，在摘要中写为 `[message:<id>]`。有两种格式：
     * `messages` 表中的行是 `MessageId`；run 内注入的用户消息是 `<runId>:<stepId>`，
     * 它不在 `messages` 表中（见 `StepKind` 的 `'user'`）。
     * 两种都由 `HistoryPort.message` 解析，对模型没有区别。
     */
    id: string
    role: 'user' | 'assistant'
    content: string
    origin?: NonNullable<Message['origin']>
    hasAttachments?: boolean
  }[]
  /** 同一区间内的工具动作事实。 */
  actions: CompactionAction[]
  /** 上一份 manifest。它的摘要块原样保留，本次的新块追加在其后。 */
  previous: CompactionManifest | null
  /** 摘要成功时覆盖到的最后一个单元。 */
  fold: CompactionCut
  /** 已读工具正文收纳到的位置；与摘要线一起选定时可省略。摘要失败也能单独推进此线。 */
  condenseThrough?: CompactionCut
  /** 仅收纳段即可使占用回到软阈值以下：不调用模型，只前移收纳线。 */
  condenseOnly: boolean
  /**
   * 会话主模型的估算密度，不是 summarizer 的：这些量描述主模型读取的上下文，
   * 改用摘要模型的密度等于用另一个 tokenizer 度量主模型的窗口。
   */
  density: TokenDensity
  /**
   * 新投影（`projectManifest` 的两条消息）的总预算（token），含投影的固定部分。
   * 固定部分先行扣除，其次是事实清单与保留的旧块，新块使用剩余部分。
   */
  projectionBudget: number
  /** 超长摘要全文写入本轮的正文库，当前投影只携带有界的节选与取回地址。 */
  summarySink?: Pick<SinkPort, 'land'>
  /** 当前模型窗口，用于判断能否将本就全部需要改写的旧摘要与新增记录一次交接。 */
  contextWindow?: number
  /** 摘要正文估算长度的常态观测值（token，p95），仅作提示词篇幅指引。无观测时为 null，此时按 headroom 指引。 */
  typicalSummaryTokens: number | null
  /** 被摘要替换的区段在收纳之后的占用（token），即「必须更小」检查的右侧。 */
  condensedRegionTokens: number
  /** 本次进入摘要线的会话消息条数。 */
  foldedMessageCount: number
  /**
   * 当前待办清单的文本，写法与工作区状态中的待办快照相同；没有待办清单时为 null。
   * 摘要器据此只把待办清单中没有的目标写入「未完成的目标」。
   */
  todos: string | null
  /** 摘要请求的记账钩子：一轮之内压缩时由主循环提供，手动压缩时由服务端提供。 */
  trace?: SummaryTrace
}

export type CompactionOutcome =
  /**
   * `summarized` 表示摘要线是否随之前移。为 false 时 `reasonCode` 说明摘要段未完成的原因；
   * 没有 `reasonCode` 表示无需调用模型（仅收纳段即已足够）。
   */
  | {
      status: 'compacted'
      manifest: CompactionManifest
      summarized: boolean
      reasonCode?: string
      message?: string
    }
  /** 折叠线以内没有新单元。这不是失败，调用方不应报错。 */
  | { status: 'skipped'; reasonCode: 'nothing_to_fold' }
  /** 摘要段未完成，且收纳线也无法前移：本次压缩没有产生任何结果。 */
  | { status: 'failed'; reasonCode: string; message: string }
  /**
   * 执行期间被中断，整次丢弃，没有任何持久副作用。
   *
   * 调用方不得将其作为失败上报：中断由用户主动发起，停止时额外显示一张错误卡片属于干扰信息。
   */
  | { status: 'aborted' }

/**
 * 摘要请求的记账钩子。一轮之内压缩时由主循环提供：摘要请求按该轮的普通请求写入
 * `provider_requests`，返回的 usage 计入所属轮次；手动压缩使用同一套记账钩子。
 */
export interface SummaryTrace {
  /**
   * 发送前登记，返回请求 id。`retryIndex` 大于 0 表示同一份摘要请求因暂时故障重发：沿用上一次登记的编号，
   * 只递增重发序号，与主请求的重发记账相同。
   */
  open(req: ChatRequest, adapter?: import('@qywork/ai').LlmAdapter, retryIndex?: number): string
  sent(requestId: string): void
  /**
   * `at` 是 `response_started` 带来的传输层观察时刻，不是调用时刻；`cloudRequestId` 是云端模型网关的请求号，
   * 不是经云端的请求时为 null。
   */
  headers(requestId: string, at: number, cloudRequestId: string | null): void
  firstEvent(requestId: string): void
  /** 每段非空内容都调用；`at` 是适配器解析该段时的观察时刻，不是调用时刻。 */
  content(
    requestId: string,
    at: number,
    kind?: import('@qywork/core').ProviderRequestContentKind,
  ): void
  diagnostic(requestId: string, diagnostic: import('@qywork/core').ProviderRequestDiagnostic): void
  settle(
    requestId: string,
    status: 'received' | 'uncertain' | 'rejected',
    usage: ProviderUsage | null,
    errorCode: string | null,
    finishReason?: string,
    errorMessage?: string | null,
    summaryTextTokens?: number | null,
  ): void
}

/** 由调用方注入的摘要生成器，预算单位为 token。返回 null 表示摘要为空或被输出上限截断。 */
export type Summarizer = (
  prompt: string,
  budgetTokens: number,
  trace?: SummaryTrace,
) => Promise<string | null>

/**
 * 摘要调用是否因中断而终止。
 *
 * 按 `name` 判定，不用 `instanceof DOMException`：中断可能由 `AbortSignal` 原生抛出，
 * 也可能由适配器层包装后抛出；跨 realm 时 `instanceof` 不成立，而 `name` 始终成立。
 */
function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null | undefined)?.name === 'AbortError'
}

/**
 * 执行一次压缩，产出新的 manifest。
 *
 * 不抛出异常：压缩失败时返回结构化结果，由调用方决定原样重试或放弃。
 * 抛出异常会使压缩失败与 run 异常终止在调用栈上无法区分。
 */
export async function compact(
  input: CompactionInput,
  summarize: Summarizer,
  signal?: AbortSignal,
): Promise<CompactionOutcome> {
  if (signal?.aborted) return { status: 'aborted' }
  const { previous, fold, condenseThrough = fold } = input
  const condensed = condenseCutOf(previous)
  const advancesCondense = cutKey(condenseThrough) > (condensed ? cutKey(condensed) : '')

  if (input.condenseOnly) {
    return {
      status: 'compacted',
      summarized: false,
      manifest: advanceCondense(previous, previous?.summaries ?? [], condenseThrough),
    }
  }

  const { facts, room } = summarySpace(input)

  let kept = previous?.summaries ?? []

  /**
   * 摘要段未完成时的终态：收纳线可前移时照常落库，无法前移时本次判定为失败。
   * 本次已合并的旧块随收纳一同落库：合并产物小于被合并的各块之和，摘要线不变。
   */
  const summaryFailed = (reasonCode: string, message: string): CompactionOutcome =>
    advancesCondense
      ? {
          status: 'compacted',
          summarized: false,
          reasonCode,
          message,
          manifest: advanceCondense(previous, kept, condenseThrough),
        }
      : { status: 'failed', reasonCode, message }

  const keptLimit = Math.floor(room * KEPT_SUMMARIES_SHARE)
  const segments = buildSegments(input.messages, input.actions, facts, previous?.facts)
  const replaced =
    (previous ? estimateMessages(projectManifest(previous), input.density) : 0) +
    input.condensedRegionTokens
  const keptHeadroom = headroomAfter(room, kept, fold, input.density)
  const overKeptLimit =
    keptLimit > 0 && estimateText(summariesText(kept), input.density) > keptLimit
  const mergeCount = overKeptLimit
    ? selectMergeCount(kept, keptLimit, input.density)
    : keptHeadroom <= 0
      ? kept.length
      : 0
  // 只有当既有旧块本就全部需要改写（不存在可原样保留的近端尾块）且输入、输出与地址余量均有界时，
  // 才把旧摘要与新增记录在同一次调用中交接；否则沿用原路径，确保近端块与缓存前缀不被多余改写。
  const combined =
    kept.length > 0 &&
    input.contextWindow &&
    (keptHeadroom <= 0 || overKeptLimit) &&
    mergeCount === kept.length
      ? formatCombinedPrior(kept)
      : null
  const singleShotHeadroom = combined ? headroomAfter(room, [], fold, input.density) : 0
  const singleShotNetRoom = combined
    ? singleShotHeadroom - Math.max(0, input.projectionBudget - replaced + 1)
    : 0
  const factsAddresses = new Set(factsContent(facts).match(ADDRESS) ?? [])
  // 将被单次合并替换的旧块中、事实清单尚未覆盖的真实原文地址。门禁与生成后补齐共用同一集合；
  // 新增执行记录已由输入上限约束，不按输出义务全量计入，同时保证单块旧摘要替换时也校验回查地址。
  const carriedOldAddresses = combined
    ? [...new Set(kept.flatMap(({ text }) => text.match(ADDRESS) ?? []))].filter(
        (address) =>
          !address.includes('…') && !address.includes('...') && !factsAddresses.has(address),
      )
    : []
  const carriedAddressTokens = carriedOldAddresses.length
    ? estimateText(carriedOldAddresses.join(' '), input.density)
    : 0
  const singleShotInputLimit = input.contextWindow
    ? Math.min(Math.floor(input.contextWindow / 2), MAX_SINGLE_SHOT_INPUT_TOKENS)
    : 0
  const combine =
    !!combined &&
    singleShotHeadroom >= MIN_SINGLE_SHOT_SUMMARY_TOKENS &&
    singleShotNetRoom >= MIN_SINGLE_SHOT_SUMMARY_TOKENS &&
    carriedAddressTokens <=
      Math.floor(Math.min(singleShotHeadroom, singleShotNetRoom) * MAX_SINGLE_SHOT_ADDRESS_SHARE) &&
    estimateText(
      `${combined}\n${segments.join('\n')}${factsContent(facts)}${input.todos ?? ''}`,
      input.density,
    ) +
      2048 <
      singleShotInputLimit
  const retained = () => (combine ? [] : kept)
  if (!combine && overKeptLimit) {
    const merged = await mergeEarliest(
      kept,
      keptLimit,
      room,
      summarize,
      input.density,
      input.trace,
      input.summarySink,
      signal,
    )
    if (merged === null || signal?.aborted) return { status: 'aborted' }
    if (Array.isArray(merged)) kept = merged
    else if (headroomAfter(room, kept, fold, input.density) <= 0) {
      // 必须先缩短旧摘要才能追加时，记录这次调用的真实结果，而不是把上游错误记为没有空间。
      return summaryFailed(merged.reasonCode, merged.message)
    }
  }
  const headroom = headroomAfter(room, retained(), fold, input.density)
  if (headroom <= 0) return summaryFailed('no_headroom', '折叠后仍没有容纳摘要的空间')
  // 历史分位数只作提示词篇幅指引，不充当协议容量上限，避免较小的历史观测截断正常摘要。
  const guideFloor = combine ? carriedAddressTokens * 2 : 1
  const promptGuide =
    input.typicalSummaryTokens === null
      ? headroom
      : Math.min(headroom, Math.max(guideFloor, input.typicalSummaryTokens))

  let summary: string | null
  try {
    summary = await summarize(
      buildSummaryPrompt(
        combine && combined ? [combined, ...segments] : segments,
        retained(),
        input.todos,
        promptGuide,
        facts,
      ),
      headroom,
      input.trace,
    )
  } catch (err) {
    // 中断与 provider 失败必须区分：中断时整次丢弃，其余失败只表示摘要段未完成。
    // 信号已中止时同样按中断处理：适配器把中断包装为 `ProviderError` 抛出，只按错误名判定会记为摘要失败。
    if (isAbortError(err) || signal?.aborted) return { status: 'aborted' }
    return summaryFailed('summary_error', err instanceof Error ? err.message : String(err))
  }

  // 摘要期间中止信号已触发（摘要器自行捕获了中断而未抛出）时，本次产物同样作废。
  // 落库端另有一道检查，两处依据同一个信号。
  if (signal?.aborted) return { status: 'aborted' }
  if (!summary?.trim()) return summaryFailed('summary_empty', '摘要为空或被输出上限截断')
  const netRoom = headroom - Math.max(0, input.projectionBudget - replaced + 1)
  if (netRoom <= 0) return summaryFailed('not_smaller', '新投影不小于被替换的内容')
  const oldAddresses = combine ? carriedOldAddresses : []
  // 被替换的旧块可能含有模型未引用的原文地址；裁剪前补齐缺项，使完整摘要也可回查。
  const missingAddresses = (text: string) => {
    const present = new Set(text.match(ADDRESS) ?? [])
    return oldAddresses.filter((address) => !present.has(address))
  }
  if (oldAddresses.length) {
    const missing = missingAddresses(summary)
    if (missing.length) summary += `\n\n原文地址：${missing.join(' ')}`
  }
  try {
    summary = fitSummaryDraft(summary, netRoom, input.density, fold, input.summarySink)
  } catch (err) {
    return summaryFailed('summary_error', err instanceof Error ? err.message : String(err))
  }
  if (summary === null) return summaryFailed('no_headroom', '可用空间不足以保留摘要引用')
  if (!input.summarySink && oldAddresses.length && missingAddresses(summary).length) {
    return summaryFailed('no_headroom', '摘要节选无法容纳旧记录的回查地址，已保留原摘要块')
  }

  const candidate: CompactionManifest = {
    revision: (previous?.revision ?? 0) + 1,
    summaries: [...retained(), { text: summary.trim(), through: fold }],
    condensedThrough: condenseThrough,
    compactedMessageCount: (previous?.compactedMessageCount ?? 0) + input.foldedMessageCount,
    facts,
    createdAt: Date.now(),
  }

  /*
   * 「必须更小」检查。
   *
   * 两侧使用同一估算方法，系统性偏差同向抵消。条件不成立时作废摘要段：投影大于被替换的
   * 内容时，本次压缩反而增大上下文，且不产生任何错误。
   * 该检查同时约束事实包与摘要块跨多次压缩的累积：每次折叠后，模型取得的总量必须净减少。
   */
  if (estimateMessages(projectManifest(candidate), input.density) >= replaced) {
    return summaryFailed('not_smaller', '新投影不小于被替换的内容')
  }

  return { status: 'compacted', summarized: true, manifest: candidate }
}

type SpaceInput = Pick<
  CompactionInput,
  'messages' | 'actions' | 'previous' | 'fold' | 'density' | 'projectionBudget'
>

/**
 * 事实清单与摘要块的空间划分：投影预算先扣除不随内容变化的固定部分，事实清单逐字保留、优先占用
 * （上限为其余部分的一半），摘要块使用剩余部分（`room`）。全程按 token 计，不做单位换算。
 */
function summarySpace(input: SpaceInput): { facts: CompactionFacts; room: number } {
  const contentBudget = input.projectionBudget - projectionFrame(input.density)
  const facts = fitFacts(
    extractFacts(input.messages, input.actions, input.previous?.facts),
    Math.floor(contentBudget * FACTS_BUDGET_SHARE),
    input.density,
  )
  return { facts, room: contentBudget - estimateText(factsContent(facts), input.density) }
}

/** 新块可用的空间：摘要块空间扣除保留的旧块与新块之前的分隔线。有旧块时每追加一块多一条分隔线。 */
function headroomAfter(
  room: number,
  kept: readonly CompactionSummaryBlock[],
  fold: CompactionCut,
  density: TokenDensity,
): number {
  return room - estimateText(summariesText([...kept, { text: '', through: fold }]), density)
}

/**
 * 按给定的折叠线，新块可用的空间（token），不计合并旧块可能释放的空间。
 *
 * 与 `compact()` 同一算式。选界（`runtime/compaction.ts`）据此判断保留的尾部是否给摘要留出了空间；
 * 两处分别计算时，选界判定的空间与摘要器实际得到的预算不一致。
 */
export function summaryHeadroom(input: SpaceInput): number {
  const { room } = summarySpace(input)
  return headroomAfter(room, input.previous?.summaries ?? [], input.fold, input.density)
}

/** 只前移收纳线：摘要线、事实包、消息计数原样沿用；摘要块取调用方给出的列表。 */
export function advanceCondense(
  previous: CompactionManifest | null,
  summaries: CompactionSummaryBlock[],
  fold: CompactionCut,
): CompactionManifest {
  return {
    revision: (previous?.revision ?? 0) + 1,
    summaries,
    condensedThrough: fold,
    compactedMessageCount: previous?.compactedMessageCount ?? 0,
    facts: previous?.facts ?? { filesTouched: [], openItems: [], userConstraints: [] },
    createdAt: Date.now(),
  }
}

/**
 * 合并或重压超标的旧摘要块，为本次新块腾出空间。
 *
 * 常态下合并最早一半以上（至少两块）；当未合并的尾段本身仍不小于目标空间（例如体积过大的历史摘要块）时，
 * 扩大范围直至合并全部旧块，单块超标时也支持重压至目标空间以内。
 * 只在一次本身即将落库的压缩中调用。合并产物必须小于被合并各块之和，否则保留原块；
 * 合并失败同样保留原块，不阻止追加新块。中断时返回 null。
 * 合并后的块覆盖到被合并的最后一块的位置，摘要线不变。
 */
/**
 * 计算超标旧块中需要合并的最早块数；返回 0 表示未超标或无需合并。
 * 常态下合并最早一半以上（至少两块）且令剩余尾段低于目标上限；尾段本身不小于上限时扩大至全部旧块。
 */
function selectMergeCount(
  blocks: readonly CompactionSummaryBlock[],
  targetTokens: number,
  density: TokenDensity,
): number {
  if (blocks.length === 0 || targetTokens <= 0) return 0
  const sizes = blocks.map((block) => estimateText(block.text, density))
  const total = sizes.reduce((sum, size) => sum + size, 0)
  if (total <= targetTokens) return 0
  if (blocks.length === 1) return 1
  let count = 0
  let merged = 0
  while (count < blocks.length) {
    merged += sizes[count]!
    count++
    const restTokens =
      count < blocks.length ? estimateText(summariesText(blocks.slice(count)), density) : 0
    if (count >= 2 && merged * 2 >= total && restTokens < targetTokens) break
  }
  return count
}

/** 单次交接时把本需全部改写的旧摘要块组织为带地址保留规则的前置材料。 */
function formatCombinedPrior(blocks: readonly CompactionSummaryBlock[]): string {
  const rule =
    '以下旧摘要须与下方新增执行记录合并为同一份交接摘要，同一事项以较晚记录为准；' +
    '生效约束、用户更正、待办归属、精确数值与文件路径原样保留。' +
    '旧摘要中的 `[message:…]` 与 `[action:…]` 是原文地址，合并之后原文只能凭这些地址用 read_history 取回；' +
    '每个保留条目附上原段中的对应地址，多条合并为一条时附上这几条的全部地址。'
  if (blocks.length === 1) {
    return `旧摘要（${rule}）：\n${blocks[0]!.text}`
  }
  return (
    `按时间先后排列的 ${blocks.length} 段旧摘要（${rule}）：\n\n` +
    blocks.map((block, i) => `### 第 ${i + 1} 段\n${block.text}`).join('\n\n')
  )
}

async function mergeEarliest(
  blocks: CompactionSummaryBlock[],
  targetTokens: number,
  room: number,
  summarize: Summarizer,
  density: TokenDensity,
  trace: SummaryTrace | undefined,
  sink: CompactionInput['summarySink'],
  signal?: AbortSignal,
): Promise<CompactionSummaryBlock[] | Extract<CompactionOutcome, { status: 'failed' }> | null> {
  const count = selectMergeCount(blocks, targetTokens, density)
  if (count === 0) return blocks
  const earliest = blocks.slice(0, count)
  const rest = blocks.slice(count)
  const merged = earliest.reduce((sum, block) => sum + estimateText(block.text, density), 0)
  const restWithSep =
    rest.length > 0
      ? estimateText(
          summariesText([{ text: '', through: earliest.at(-1)!.through }, ...rest]),
          density,
        )
      : 0
  const slotTokens = Math.max(1, targetTokens - restWithSep)
  let text: string | null
  const request = buildMergePrompt(earliest, {
    slotTokens,
    room,
    restTokens: restWithSep,
    mergedTokens: merged,
  })
  try {
    text = await summarize(request.prompt, request.budget, trace)
    if (signal?.aborted) return null
    if (text?.trim()) {
      text = fitSummaryDraft(
        text,
        Math.min(slotTokens, request.budget, merged - 1),
        density,
        earliest.at(-1)!.through,
        sink,
      )
      if (text === null)
        return {
          status: 'failed',
          reasonCode: 'no_headroom',
          message: '可用空间不足以保留摘要引用',
        }
    }
  } catch (err) {
    if (isAbortError(err)) return null
    return {
      status: 'failed',
      reasonCode: 'summary_error',
      message: err instanceof Error ? err.message : String(err),
    }
  }
  if (!text?.trim()) {
    return { status: 'failed', reasonCode: 'summary_empty', message: '摘要为空或被输出上限截断' }
  }
  return [{ text: text.trim(), through: earliest.at(-1)!.through }, ...rest]
}

/**
 * 把消息与动作展平为带来源标记的片段。
 *
 * `[message:id]` / `[action:id]` 前缀有意保留：摘要中提到某次读取（如 config.ts）时，
 * 可按 id 回溯原始记录。摘要是投影而不是替代，可追溯是其前提。
 */
function buildSegments(
  messages: CompactionInput['messages'],
  actions: CompactionAction[],
  facts: CompactionFacts,
  previousFacts: CompactionFacts | undefined,
): string[] {
  const retained = new Set(facts.userConstraints)
  const dialogue = messages.map((m) => {
    const text = (m.content ?? '').trim()
    const suffix = m.hasAttachments ? ATTACHED : ''
    if (m.role === 'assistant') return `[message:${m.id}] 助手：${text}`
    if (m.origin) return `[message:${m.id}] 后台回执：${text}${suffix}`
    const who = !retained.has(userFact(m.id, text) + suffix)
      ? '用户（未入事实清单）'
      : excerptedInFacts(text)
        ? '用户（事实清单只保存摘录）'
        : '用户'
    return `[message:${m.id}] ${who}：${text}${suffix}`
  })
  // 旧清单中的原话可能因为本次预算而退出；它们不在本段 messages 里，若不交接就再也不可见。
  const displaced = previousFacts?.userConstraints.filter((f) => !retained.has(f)) ?? []
  const out = displaced.length
    ? [
        `上段已收录、本次未入清单的旧用户记录（仅保留仍有效事项，无地址不要补写）：\n${displaced.join('\n')}`,
      ]
    : []
  let cursor = 0
  for (const a of actions) {
    const through = a.afterMessages ?? dialogue.length
    while (cursor < through && cursor < dialogue.length) out.push(dialogue[cursor++]!)
    const parts = [`工具=${a.tool}`, `状态=${a.status}`]
    if (a.target && !(a.tool === 'run_command' && a.target.length > EXCERPT))
      parts.push(`目标=${a.target}`)
    if (a.task) {
      parts.push(
        a.task.state === 'active'
          ? `后台任务=${a.task.id}（进行中，尚未结束）`
          : `后台任务=${a.task.id}（已结束）`,
      )
    }
    if (a.errorCode) parts.push(`错误=${a.errorCode}`)
    if (a.summary) parts.push(`结果=${excerpt(a.summary, EXCERPT)}`)
    if (a.evidence) parts.push(a.evidence)
    out.push(`[action:${a.stepId}] ${parts.join('；')}`)
  }
  while (cursor < dialogue.length) out.push(dialogue[cursor++]!)
  return out
}

/**
 * 提取精确事实包。
 *
 * 此部分不经过模型：文件路径、用户约束等事实一经摘要改写即不再可靠，
 * 而模型后续会依据它们修改文件。机械提取应保守，不能产生近似的路径。
 *
 * 与上一份 facts 合并而不是替换：压缩是增量的，早期确定的约束不能随新一次压缩消失。
 */
function extractFacts(
  messages: CompactionInput['messages'],
  actions: CompactionAction[],
  previous: CompactionFacts | undefined,
): CompactionFacts {
  const filesTouched = new Set(previous?.filesTouched ?? [])
  // 按动作类别与工具类目收录，不要按 target 是否形似路径收录：`run_command` 的 target 是整条命令串，
  // 用正则判定时整串命令都会被收录，实测清单增长到摘要的十余倍。只按动作类别收录时，查看网页、等待窗口、
  // 读取后台任务的标签页、窗口与任务编号同样进入清单。
  for (const a of actions) {
    if (
      a.target &&
      a.actionKind &&
      FILE_ACTION_KINDS.has(a.actionKind) &&
      a.category &&
      FILE_TARGET_CATEGORIES.has(a.category)
    ) {
      filesTouched.add(a.target)
    }
  }

  // 落盘产物的定位符。合并而不是替换：较早落盘的正文在压缩后仍须可以读取。
  const resources = new Set(previous?.resources ?? [])
  for (const a of actions) {
    for (const id of a.resourceIds ?? [])
      resources.add(
        `${a.tool === 'run_command' ? `${a.tool} [action:${a.stepId}]` : actionLabel(a)} → ${id}`,
      )
  }
  /*
   * 未解决项按时间顺序核销：同一工具对同一目标先失败后成功时，该失败不再列为未解决。
   * 判据要求工具与目标都相同，其他目标的成功不核销。只累加不核销时，
   * 模型每次压缩后都会读取到已解决的失败，并据此重做。
   */
  let openItems = [...(previous?.openItems ?? [])]
  for (const a of actions) {
    const failed = `${actionLabel(a)} 失败`
    if (a.status === 'failure') {
      openItems.push(`${failed}${a.errorCode ? `（${a.errorCode}）` : ''}`)
    } else if (a.status === 'success') {
      openItems = openItems.filter((item) => item !== failed && !item.startsWith(`${failed}（`))
    }
  }

  /*
   * 用户消息按发生顺序进入事实包；预算不足时才按类别决定保留谁，不能据此颠倒新旧要求。
   *
   * 用正则筛选去留会遗漏：在真实会话上三条正则均未命中。逐字收录不会使投影超过原文：
   * 事实包是原文的子集，上限由「必须更小」检查与 `fitFacts` 的预算保证。
   *
   * 长消息按全文判定约束，摘录带约束的句子并附原文地址：先截取头部再判定时，
   * 位于后部的「不要…」既不被判定为约束，也不进入事实包。
   * 带附件的消息标注附件：摘要不复述用户消息，事实包不标注时这一信息在投影中不再出现。
   */
  // 活动任务按编号增量维护：启动或仍在运行时登记，收到停止结果或结束回执时核销。
  const activeTaskMap = new Map<string, string>()
  for (const entry of previous?.activeTasks ?? []) {
    const id = taskIdOfEntry(entry)
    if (id) activeTaskMap.set(id, entry)
  }
  for (const a of actions) {
    if (!a.task) continue
    if (a.task.state === 'settled') {
      activeTaskMap.delete(a.task.id)
      continue
    }
    const existing = activeTaskMap.get(a.task.id)
    const label = a.task.label ?? existing ?? a.task.id
    activeTaskMap.delete(a.task.id)
    activeTaskMap.set(a.task.id, label)
  }

  const fresh: string[] = []
  for (const m of messages) {
    const text = (m.content ?? '').trim()
    if (!text || m.role !== 'user') continue
    if (m.origin === 'command') {
      for (const match of text.matchAll(TASK_RECEIPT_SETTLED)) {
        if (match[1]) activeTaskMap.delete(match[1])
      }
    }
    if (m.origin) continue
    fresh.push(userFact(m.id, text) + (m.hasAttachments ? ATTACHED : ''))
  }
  const userConstraints = dedupeKeepLatest([...(previous?.userConstraints ?? []), ...fresh])

  const filesRead = mergeReads(previous?.filesRead ?? [], actions)
  const activeTasks = [...activeTaskMap.values()]

  return {
    filesTouched: [...filesTouched],
    openItems: dedupeKeepLatest(openItems),
    userConstraints,
    ...(resources.size ? { resources: [...resources] } : {}),
    ...(filesRead.length ? { filesRead } : {}),
    ...(activeTasks.length ? { activeTasks } : {}),
  }
}

/** 把成功的按行读取并入读取进度：同一文件的行段按起点排序，重叠或相邻的合并。 */
function mergeReads(
  previous: readonly FileReadProgress[],
  actions: readonly CompactionAction[],
): FileReadProgress[] {
  const byPath = new Map<string, FileReadProgress>(
    previous.map((p) => [p.path, { ...p, ranges: p.ranges.map(([a, b]) => [a, b]) }]),
  )
  for (const a of actions) {
    if (a.status !== 'success' || a.actionKind !== 'read' || !a.target || !a.lines) continue
    const entry = byPath.get(a.target) ?? { path: a.target, totalLines: a.lines.total, ranges: [] }
    entry.totalLines = a.lines.total
    entry.ranges.push([a.lines.from, a.lines.to])
    byPath.set(a.target, entry)
  }
  return [...byPath.values()].map((entry) => {
    const sorted = [...entry.ranges].sort((x, y) => x[0] - y[0])
    const merged: [number, number][] = []
    for (const [from, to] of sorted) {
      const last = merged.at(-1)
      if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
      else merged.push([from, to])
    }
    return { ...entry, ranges: merged }
  })
}

/** 读取进度的一行：`path：已读第 1–27000、27001–30000 行（共 187500 行）`。 */
function readProgressLine(p: FileReadProgress): string {
  const ranges = p.ranges.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join('、')
  return `${p.path}：已读第 ${ranges} 行（共 ${p.totalLines} 行）`
}

/** 动作在事实清单中的名称：工具名加目标。未解决项按该名称逐字匹配核销。 */
function actionLabel(a: CompactionAction): string {
  if (a.tool === 'run_command' && a.target && a.target.length > EXCERPT)
    return `${a.tool} #${new Bun.CryptoHasher('sha256').update(a.target).digest('hex')}`
  return `${a.tool}${a.target ? ` ${a.target}` : ''}`
}

/** 用户消息带附件时的标注。执行记录片段与事实包共用同一写法。 */
const ATTACHED = '（含附件）'

/**
 * 用户消息在事实包中是否只保存摘录。`userFact` 与执行记录片段的标注共用该判定：
 * 两处分别判定时，摘要器补写的消息与事实包中被截断的消息不一致。
 */
function excerptedInFacts(text: string): boolean {
  return text.length > EXCERPT
}

/**
 * 一条用户消息在事实包中的写法。
 *
 * 未超出长度上限时写原文；超出时摘录带约束的句子，没有则取头部；截断过的附上 `[message:…]`，
 * 模型需要全文时据此用 `read_history` 取回。
 */
function isReference(text: string): boolean {
  return (
    /旧稿|评审稿|原稿|基线|参照|参考|对照|模板|baseline|reference/i.test(text) &&
    /[\\/]|[\w-]+\.[\w-]+/.test(text)
  )
}

function userFact(id: string, text: string): string {
  const source = `（原文 [message:${id}]）`
  if (!excerptedInFacts(text)) return text + (isReference(text) ? source : '')
  const sentences = text.split(/(?<=[。！？!?；;\n])/)
  const refs = sentences.filter(isReference)
  const hits = sentences.filter((s) => !isReference(s) && looksLikeConstraint(s))
  if (refs.length)
    return [...refs, ...(hits.length ? [excerpt(hits.join(' '), EXCERPT)] : [])].join(' ') + source
  return `${excerpt(hits.length ? hits.join(' ') : text, EXCERPT)}${source}`
}

function dedupeKeepLatest(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  // 从后往前去重再反转：重复项保留最近一次，较早的重复项丢弃。
  for (let i = list.length - 1; i >= 0; i--) {
    const v = list[i]!
    if (seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out.reverse()
}

/**
 * 把事实清单裁剪到预算以内。
 *
 * 收录顺序与裁剪顺序相反：约束最后被裁剪，其次是未解决项与落盘定位符，文件清单最先被裁剪：
 * 文件路径重新读取即可恢复，而「永远不要 force-push」这类约束一旦丢失将无法恢复。
 * 每类内部从最近向较早收录。
 *
 * 用户消息中带约束的先收录、其余后收录：两者混合按时间倒序收录时，较新的普通消息会先
 * 耗尽预算，较早的禁止性要求因此无法收录。
 *
 * 顺序写在代码中而不是配置中：它关系到正确性，不是偏好。
 */
function fitFacts(facts: CompactionFacts, budget: number, density: TokenDensity): CompactionFacts {
  let spent = 0
  const take = (list: readonly string[]): string[] => {
    const kept: string[] = []
    for (let i = list.length - 1; i >= 0; i--) {
      const cost = estimateText(`- ${list[i]!}\n`, density)
      if (spent + cost > budget) continue
      spent += cost
      kept.push(list[i]!)
    }
    return kept.reverse()
  }
  const binding = take(facts.userConstraints.filter(looksLikeConstraint))
  // 进行中的后台任务编号紧随用户硬约束收录，优先于普通对话消息与文件清单，避免丢失活动编号。
  const activeTasks = take(facts.activeTasks ?? [])
  const refs = take(facts.userConstraints.filter((t) => !looksLikeConstraint(t) && isReference(t)))
  const openItems = take(facts.openItems)
  const resources = take(facts.resources ?? [])
  const selected = new Set([
    ...binding,
    ...refs,
    ...take(facts.userConstraints.filter((t) => !looksLikeConstraint(t) && !isReference(t))),
  ])
  const userConstraints = facts.userConstraints.filter((t) => selected.has(t))
  // 读取进度排在文件清单之前：缺少读取进度时模型无法得知读取位置，会从头重新读取。
  const readLines = new Set(take((facts.filesRead ?? []).map(readProgressLine)))
  const filesRead = (facts.filesRead ?? []).filter((p) => readLines.has(readProgressLine(p)))
  const filesTouched = take(facts.filesTouched)
  return {
    filesTouched,
    openItems,
    userConstraints,
    ...(resources.length ? { resources } : {}),
    ...(filesRead.length ? { filesRead } : {}),
    ...(activeTasks.length ? { activeTasks } : {}),
  }
}

/**
 * 一个 token 约合多少个汉字。
 *
 * 用于把 token 预算换算为提示词中的字数要求：模型能遵循字数，无法遵循 token 数。
 * 取 0.6 而不是 1/1.5，预留一成余量：摘要中混有文件路径等 ASCII 内容，相同字数比纯中文
 * 消耗更多 token。摘要宁可偏短，也不能被 `max_tokens` 截断而作废。
 */
const CHARS_PER_TOKEN_ZH = 0.6

/**
 * 摘要的各节，摘要提示词与合并提示词共用：合并产物与新块使用同一组节。
 *
 * 分节输出而不是一段并列的自由要求：并列要求会被模型视为风格建议，分节使遗漏可以检查。
 * 被折叠区域的主要内容是执行记录而不是对话，因此各节标题按执行记录组织。
 *
 * 是否入选取决于预算，摘要只补充生效的更改、未收录的要求及事实之间的关系。
 * 新摘要不应把仍收录的整批原话重复保存一份。
 */
const SUMMARY_SECTIONS =
  `## 用户要求的更改与补充\n用户消息另行保存在事实清单中，标注「事实清单只保存摘录」或「未入事实清单」的记录，须在交接中补足其生效要求、已完成事项和未办项。` +
  `本节写事实清单不能体现的内容，每条附该消息的 \`[message:…]\` 地址：` +
  `用户对此前的要求、目标或做法所作的更改与选定，写明更改后的内容与生效条件；生效中的条件与授权优先于已作废的旧禁令，不得恢复已被更正替代的旧限制；` +
  `长消息中用户提出的要求与约束，含其中的具体数值。没有时写「无」。\n\n` +
  `## 已完成与产出\n注明产出路径及不可重复的编辑、提交、任务编号。已验收事项写明检查范围、结果与证据地址，对应的版本或修改记录，以及此后影响该结论的变化。` +
  `记录不足就注明未知，不推定已通过或版本未变；写明尚需验证的部分和重验条件。\n\n` +
  `## 关键发现与结论\n查明了什么、确定了什么、为何如此确定。保留判断理由；` +
  `视觉核对须保留已经明确写出的观察结果、对应画面或区域及仍待确认的细节。仅有图片读取记录不表示已核实画面，不推断其中的内容。` +
  `缺少理由会导致下一轮重复讨论。\n\n` +
  `## 当前状态与未解决\n正在进行什么、尚在运行的后台任务编号及其状态、在何处受阻、有哪些已知失败。未结束的任务不得记为已完成，也不得重复启动。\n\n` +
  `## 未完成的目标\n待办清单中没有的、尚未完成的目标，每条附原文地址。\n\n`

/**
 * 摘要提示词。各节见 `SUMMARY_SECTIONS`；要求不复述调用过程：收纳段的信封已逐条保留调用过程，
 * 摘要再复述即形成两份。
 */
function buildSummaryPrompt(
  segments: string[],
  previous: readonly CompactionSummaryBlock[],
  todos: string | null,
  budgetTokens: number,
  facts: CompactionFacts,
): string {
  /*
   * 旧块原样保留在投影中，新块只覆盖本次折叠的区段，提示词因此写明新块的范围。
   * 不要改为要求把旧摘要合并重写：每次重写都再压缩一次旧内容，实测编号与数值在重写中被删去。
   */
  const head = previous.length
    ? `已有摘要（按时间先后排列，原样保留在上下文中；本次只为以下执行记录写新的一段）：\n${summariesText(previous)}\n\n`
    : ''
  return (
    /*
     * 摘要以 user 角色投影在历史之前，没有时态说明时其中的任务状态与当前指令无法区分。
     * 时态、用户消息所在位置与待办清单的定义在投影消息中有同一份，修改时两处一并修改。
     */
    `${head}将以下执行记录压缩为一份交接摘要。摘要是历史记录，其中的任务状态是这段执行记录结束时的状态；` +
    `当前要做的事项以待办清单为准。按下列各节输出，不要开场白：\n\n` +
    SUMMARY_SECTIONS +
    `**不要复述工具调用过程**，只保留结论与产物；失败尝试的细节与重复的确认可以省略。\n\n` +
    /*
     * 篇幅指引保留给模型控制整体详略，防止无边界输出触发协议输出上限截断（`max_tokens` 作废整份摘要）。
     * 不以精确字数红线约束：思考模型面对精确字符上限时会反复逐字计数与改写，耗尽数万思考 token。
     */
    `请简明扼要地写出交接摘要，按实际需要精炼表述，篇幅大致不超过 ${roughCharGuide(budgetTokens * CHARS_PER_TOKEN_ZH)} 字，无需逐字计数。` +
    `优先保留生效约束、关键结论与未完成项；篇幅不足时省略已结束的过程，以完整条目结束。\n\n` +
    /*
     * 定位符必须完整保留在摘要中。
     *
     * 每条记录前的 `[message:…]` / `[action:…]` 是原文地址，摘要之后模型只能依靠它
     * 用 `read_history` 回溯原文。缺少定位符时，压缩从「把内容移到按需读取」变为
     * 「丢弃内容」；这段提示词用于防止这种情况。
     */
    `提到某条具体记录时，将其前面的 \`[message:…]\` 或 \`[action:…]\` 标记` +
    `**原样写入**（例如「按 [message:ms_x] 的要求…」）。标记是原文的地址，` +
    `缺失后无法回溯原文。不要生成不存在的标记。\n\n` +
    `当前待办清单：${todos ? `\n${todos}` : '无。'}\n\n` +
    `实际保留的事实清单：\n${factsContent(facts)}\n不要重复清单；补充已核实的关系，将相关参考文件的用途、精确路径与来源地址写在一起。\n\n` +
    `执行记录：\n${segments.join('\n')}`
  )
}

/** 将目标字数向下舍入为粗略篇幅，避免思考模型为满足精确上限反复计数。 */
function roughCharGuide(chars: number): number {
  const n = Math.max(1, Math.floor(chars))
  if (n < 100) return n <= 20 ? n : Math.floor(n / 10) * 10
  if (n < 1000) return Math.floor(n / 50) * 50
  return Math.floor(n / 100) * 100
}

/** 摘要中的原文地址：`[message:…]` 与 `[action:…]`，写法见 `buildSegments`。 */
const ADDRESS = /\[(?:message|action):[^\]\s]+\]/g

/**
 * 合并或重压旧摘要块的提示词。各节取 `SUMMARY_SECTIONS`，与摘要提示词相同，同一事项以较晚一段为准。
 *
 * 常态下（保留全部原文地址且叙述减半后仍给新摘要留出充裕空间）沿用被合并各块自身字数计算上限；
 * 当旧摘要远超当前空间预算（例如历史多轮累积导致去重地址本身已超标，或单块超标需重压）时，
 * 按实测字/token 比例收敛至 `slotTokens` 对应的字数上限，只强制保留未完成项、生效约束与最终产物的原文地址。
 */
function buildMergePrompt(
  blocks: readonly CompactionSummaryBlock[],
  budget: { slotTokens: number; room: number; restTokens: number; mergedTokens: number },
): { prompt: string; budget: number } {
  const source = blocks.map((block) => block.text).join('\n')
  const occurrences = source.match(ADDRESS) ?? []
  const addressChars = [...new Set(occurrences)].join('').length
  const narrativeChars =
    blocks.reduce((sum, block) => sum + block.text.length, 0) - occurrences.join('').length
  const naturalLimit = addressChars + Math.floor(narrativeChars / 2)
  const naturalTokens =
    source.length > 0 && budget.mergedTokens > 0
      ? Math.ceil(budget.mergedTokens * (naturalLimit / source.length))
      : 0
  const minReserve = Math.min(400, Math.floor(budget.room * 0.25))
  const tight =
    blocks.length === 1 || budget.room - (naturalTokens + budget.restTokens) < minReserve

  if (!tight) {
    return {
      budget: budget.mergedTokens,
      prompt:
        `以下是按时间先后排列的 ${blocks.length} 段交接摘要。把它们合并为一段，按下列各节输出，不要开场白；` +
        `同一事项以较晚一段的状态为准。各段中的结论、编号、数值与文件路径原样保留。\n\n` +
        SUMMARY_SECTIONS +
        /*
         * 地址的定义写在合并提示词中：合并产物替换原块之后，模型只能凭这些地址取回原文。
         * 只写「标记原样保留」时，模型在压缩篇幅时把地址当作可删的格式标记。
         */
        `\`[message:…]\` 与 \`[action:…]\` 是原文地址：合并之后，原文只能凭这些地址用 read_history 取回。` +
        `合并结果中的每个条目附上它在原段中所附的全部地址；几个条目合并为一条时，附上这几条的全部地址。\n\n` +
        `请精简合并，篇幅大致不超过 ${roughCharGuide(naturalLimit)} 字，无需逐字计数。缩短篇幅时优先精简叙述，地址与编号逐个保留，以完整条目结束。\n\n` +
        blocks.map((block, i) => `### 第 ${i + 1} 段\n${block.text}`).join('\n\n'),
    }
  }

  const slotBudget = Math.min(budget.slotTokens, budget.mergedTokens)
  const budgetChars = Math.max(
    1,
    budget.mergedTokens > 0
      ? Math.floor(source.length * (budget.slotTokens / budget.mergedTokens))
      : naturalLimit,
  )
  const limit = Math.min(naturalLimit, budgetChars)
  const intro =
    blocks.length === 1
      ? `以下是一段超出当前空间预算的历史交接摘要。请将其精简重压为一段，按下列各节输出，不要开场白；` +
        `生效约束、未完成项与最终产物的结论、编号、数值与文件路径原样保留。\n\n`
      : `以下是按时间先后排列的 ${blocks.length} 段交接摘要。把它们合并为一段，按下列各节输出，不要开场白；` +
        `同一事项以较晚一段的状态为准。生效约束、未完成项与最终产物的结论、编号、数值与文件路径原样保留。\n\n`
  const body =
    blocks.length === 1
      ? blocks[0]!.text
      : blocks.map((block, i) => `### 第 ${i + 1} 段\n${block.text}`).join('\n\n')
  return {
    budget: slotBudget,
    prompt:
      intro +
      SUMMARY_SECTIONS +
      `\`[message:…]\` 与 \`[action:…]\` 是原文地址，用于凭 read_history 取回原文。` +
      `当前空间紧张，**只必须保留未完成项、生效约束与最终产物的原文地址**；已结束或已被较晚阶段覆盖的早期地址可以省略。\n\n` +
      `请大幅精简合并，篇幅大致不超过 ${roughCharGuide(limit)} 字，无需逐字计数。优先保留未完成项、生效约束与最终产物，其余已结束过程高度概括，以完整条目结束。\n\n` +
      body,
  }
}

/**
 * 摘要块在投影中的正文：各块按先后顺序以分隔线相连，只有一块时即该块正文。
 * 预算估算与投影共用它：两处分别拼接时估算结果会不一致。
 */
function summariesText(blocks: readonly CompactionSummaryBlock[]): string {
  return blocks.map((block) => block.text).join('\n\n---\n\n')
}

/** 摘要消息中摘要块正文之前的标题。以空白结尾，与摘要块正文不合并为同一个词或标点段。 */
const SUMMARY_HEAD = '[此处是被压缩的早期对话摘要]\n\n'

/**
 * 摘要消息中摘要块正文之后的说明。以空白开头，与摘要块正文不合并为同一个词或标点段。
 *
 * 括号中的定义是能力边界而不是解释。该消息以 user 角色出现，没有时态说明时其中的任务状态与当前指令
 * 无法区分；旧块不改写，其中的目标可能已过期，因此写明以待办清单与最后一段为准；摘要不复述用户消息，
 * 因此指明约束所在的位置；摘录不全或更改互相冲突时，应按时间核对用户原文，而非由摘要覆盖原话。
 * 保留地址说明，使模型可回查原始证据而不必重做。
 * 不要写入 `revision`：只推进收纳线也会使其递增，而该消息紧跟 system，内容一变，
 * 整段历史的缓存前缀全部失效。
 */
const SUMMARY_NOTE =
  `\n\n（摘要是历史记录，其中的任务状态是被压缩的那一段结束时的状态；摘要分为多段时按时间先后排列，` +
  `同一事项以最后一段为准；当前要做的事项以待办清单为准。用户消息保存在其后的事实清单中，长消息为摘录；` +
  `「用户要求的更改与补充」记录更改与摘录未含的要求；发生冲突时以较新的用户原文为准，先后不明时按地址回查；` +
  `「未完成的目标」是待办清单之外尚未完成的目标。` +
  `摘要中的 [message:…] / [action:…] 是原文地址，需要原文时用 read_history 取回。）`

/**
 * 把 manifest 投影为发给模型的消息。
 *
 * 返回替代被压缩历史的两条消息：摘要与事实清单。
 * 事实清单单独成条而不是并入摘要，因为它必须逐字稳定：并入自由文本后会被后续压缩
 * 再次改写，文件路径无法承受多次改写。
 */
export function projectManifest(
  manifest: CompactionManifest,
): { role: 'user' | 'assistant'; content: string }[] {
  return [
    { role: 'user', content: `${SUMMARY_HEAD}${summariesText(manifest.summaries)}${SUMMARY_NOTE}` },
    { role: 'assistant', content: factsContent(manifest.facts) },
  ]
}

/**
 * 投影的固定部分（token）：`projectManifest` 两条消息的协议开销与摘要消息的标题、说明。
 * 投影的其余部分是摘要块正文（含块间分隔线）与事实清单正文，由 `compact()` 分别估算。
 *
 * 按片段分别估算再相加，结果不低于整条投影的估算：各片段之间以空白相接，相接处不产生新的词或标点段，
 * 分别取整只会偏高。不要改为对空摘要块的投影整条估算：标题末尾与说明开头的两段空白在空摘要时合并为一段，
 * 结果偏低，摘要写满预算时投影超出预算。
 */
function projectionFrame(density: TokenDensity): number {
  return (
    estimateMessages(
      [
        { role: 'user', content: SUMMARY_HEAD },
        { role: 'assistant', content: '' },
      ],
      density,
    ) + estimateText(SUMMARY_NOTE, density)
  )
}

/** 事实清单消息的正文。预算估算与投影共用它：两处分别拼接时估算结果会不一致。 */
function factsContent(f: CompactionFacts): string {
  const lines: string[] = []
  if (f.userConstraints.length)
    lines.push(`用户约束：\n${f.userConstraints.map((s) => `- ${s}`).join('\n')}`)
  if (f.activeTasks?.length) {
    lines.push(
      `进行中的任务（尚未结束，不得记为已完成，不得重复启动）：\n${f.activeTasks.map((s) => `- ${s}`).join('\n')}`,
    )
  }
  if (f.filesRead?.length) {
    lines.push(
      `读取进度（续读从未读的行开始）：\n${f.filesRead.map((p) => `- ${readProgressLine(p)}`).join('\n')}`,
    )
  }
  // 读取进度中已经逐字写出的路径不在下一行重列。只比较完整路径，不合并同名文件。
  const listedReads = new Set(f.filesRead?.map((entry) => entry.path))
  const otherFiles = f.filesTouched.filter((path) => !listedReads.has(path))
  if (otherFiles.length) lines.push(`涉及文件：${otherFiles.join('、')}`)
  if (f.resources?.length) {
    lines.push(
      `落盘产物（需要正文时用 read_resource 取回）：\n${f.resources.map((s) => `- ${s}`).join('\n')}`,
    )
  }
  if (f.openItems.length) lines.push(`未解决：\n${f.openItems.map((s) => `- ${s}`).join('\n')}`)
  return lines.length
    ? `已确认的事实清单（逐字保留，不要改写）：\n\n${lines.join('\n\n')}`
    : '已确认的事实清单：无。'
}

function excerpt(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}
