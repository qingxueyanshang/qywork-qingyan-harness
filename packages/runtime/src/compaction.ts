/**
 * `CompactionPort` 的实际装配。
 *
 * loop 只依赖「投影历史」与「执行一次压缩」两个动作；manifest 存储在哪张表、
 * 可折单元如何从账本中取得、摘要预算的观测从何处查询，均由本层负责。
 *
 * 单元顺序必须与 loop 装配的结果逐字一致：两侧都依据 `stepsToUnits` /
 * `stepStamp` 生成标记，标记形式不同时会按两条不同的边界切分同一段内容。
 */

import { closeSync, openSync, readSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type {
  CompactionAction,
  CompactionInput,
  CompactionOutcome,
  CompactionPort,
  CompactionRunInput,
  Summarizer,
} from '@qywork/agent'
import {
  advanceCondense,
  audioMetaOf,
  COMPACTION_HARD_CAP_TOKENS,
  COMPACTION_PROJECTION_FLOOR_TOKENS,
  COMPACTION_TARGET_TOKENS,
  compact,
  condenseCutOf,
  condensedLedger,
  condenseMessage,
  cutKey,
  projectManifest,
  recordAddress,
  softLimit,
  summaryCutOf,
  summaryHeadroom,
  tailRetain,
  toolEvidence,
  unitKey,
  videoMetaOf,
} from '@qywork/agent'
import type { TokenDensity, WireMessage } from '@qywork/ai'
import {
  estimateAudio,
  estimateImage,
  estimateMessages,
  estimateText,
  estimateVideo,
} from '@qywork/ai'
import type {
  ActionKind,
  Attachment,
  CompactionCut,
  CompactionManifest,
  ConversationId,
  MessageId,
  ProviderKind,
  Step,
  TodoItem,
} from '@qywork/core'
import {
  categoryOfHead,
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
  type ImageSize,
  imageSizeOf,
  isInlineImage,
  isInlineVideo,
  isNoticeStep,
  mimeOf,
} from '@qywork/core'
import {
  getConversation,
  latestSentProviderRequest,
  listMessages,
  listRuns,
  listSteps,
  type Store,
  setCompactionManifest,
  summaryOutputPercentile,
} from '@qywork/store'
import { shrunkSize, treeFs } from '@qywork/tools'
import { todoListText } from './prompt.ts'
import { treeAttachmentMeta } from './session/attachments.ts'
import {
  attachmentsOf,
  latestContextSnapshot,
  replayedContextByUser,
  stepsToUnits,
} from './transcript.ts'

/**
 * 摘要输出的观测分位。
 *
 * 取 p95 而不是最大值：硬上界由 headroom 提供，该值只需覆盖常态；
 * 超出预算的那一次由「截断作废」检查捕获，并作为更大的样本进入下一次的分布。
 */
const SUMMARY_PERCENTILE = 0.95

/**
 * 新块空间的下限（token）：本次要写摘要而新块空间低于该值时，选界把跨过保留预算的单元一并折叠。
 *
 * 取值依据最差情形夹具上的真实摘要请求（按 `estimateText` 计）：所给预算在 800 至 2,000 之间时，
 * claude-opus-5-5 写出的摘要在 600 至 1,250 之间、不随预算缩短，预算低于 900 时 5 次中 3 次超出预算而作废；
 * gpt-6.1-sol 与 deepseek-flash 写出 270 至 600。取 2,000，高于观测到的最长摘要约六成。
 */
const MIN_SUMMARY_TOKENS = 2_000

export interface CompactionDeps {
  store: Store
  conversationId: ConversationId
  /** 解析附件的相对路径，与发送时（`withAttachments`）相同。 */
  workspaceRoot: string
  /** run 创建时固定的消息高水位，压缩范围不得越过它。 */
  messageIdUpperBound: MessageId | null
  /** 摘要生成器。 */
  summarize: Summarizer
  summarySink?: NonNullable<CompactionInput['summarySink']>
  /** 与当前主模型的历史投影同源；压缩不能使用另一套 wire 形状。 */
  preserveAssistantReasoning?: boolean
  /** 仅在收纳区内移除已结束用户轮次的思考字段。 */
  pruneOldTurnReasoning?: boolean
  /** 生成压后读数的实际路线；手动压缩未必已有该路线的请求记录。 */
  route?: { providerName: string; providerKind: ProviderKind }
}

type ProjectionManifest = CompactionManifest & {
  pruneBeforeUser?: string
  /**
   * 压缩时刻落入折叠区（摘要线或收纳线以内）且仍有未完成项的待办链单元键。
   *
   * 固定在 manifest 中，不随后续新增的 `write_todos` 临时移除或改写收纳区内的旧待办，
   * 以保持两次压缩之间的投影严格只追加、避免破坏压后前缀缓存。
   */
  pinnedTodoKeys?: string[]
  /**
   * 收纳区（摘要线之后、收纳线以内）中仍逐字保留参数与结果的调用 id：定向保留选出的工作集已读正文
   * 与余量内补回的近期结果。压缩时一次选定并固定在 manifest 中，两次压缩之间投影保持不变。
   */
  keptCalls?: string[]
  /** 摘要线与收纳线之间已完成的步骤。仅在压缩时生成。 */
  condensedSteps?: string
}

/** 可折单元在账本侧的形态。切分边界只位于单元之间。 */
export interface Unit {
  key: string
  cut: CompactionCut
  tokens: number
  messages: WireMessage[]
  /** 会话消息行；执行记录单元为 null。 */
  row: CompactionInput['messages'][number] | null
  /** 单元中助手正文的取回地址 `<runId>:<stepId>`；会话消息单元与没有助手正文的单元为 null。 */
  assistantId: string | null
  actions: CompactionAction[]
}

/** JPEG 的尺寸位于第一个 SOF 段，其前可能有带缩略图的 EXIF（上限 64 KB），读取该长度即足够。 */
const IMAGE_HEAD_BYTES = 256 * 1024

/** 文件头中的像素宽高。文件不存在时返回 undefined：发送时跳过该附件，只留一行说明。 */
function attachmentSize(abs: string): ImageSize | null | undefined {
  let fd: number
  try {
    fd = openSync(abs, 'r')
  } catch {
    return undefined
  }
  try {
    const head = new Uint8Array(IMAGE_HEAD_BYTES)
    return imageSizeOf(head.subarray(0, readSync(fd, head, 0, head.length, 0)))
  } finally {
    closeSync(fd)
  }
}

/**
 * 附件中的媒体按发送时的形态估算，与请求侧（`estimateContent`）相同：图片读取文件头，长边超过上限时按发送前的缩放
 * （`shrunkSize`）换算，无法读取尺寸时按尺寸未知计；视频按时长与画面尺寸计（`estimateVideo`）。
 * 其他文件只以路径写入正文，不计入；文件已不存在时不计入。
 */
function attachmentMediaTokens(
  workspaceRoot: string,
  files: readonly Attachment[],
  density: TokenDensity,
): number {
  let total = 0
  for (const a of files) {
    const abs = isAbsolute(a.path) ? resolve(a.path) : resolve(workspaceRoot, a.path)
    if (treeFs.owns(abs)) {
      const meta = treeAttachmentMeta(abs)
      if (isInlineVideo(a.path)) total += estimateVideo(meta?.video ?? null, density)
      else if (density.audio && mimeOf(a.path).startsWith('audio/'))
        total += estimateAudio(meta?.audio ?? null, mimeOf(a.path), density)
      else if (isInlineImage(a.path)) total += estimateImage(meta?.image ?? null, density)
      continue
    }
    if (isInlineVideo(a.path)) {
      total += estimateVideo(videoMetaOf(abs), density)
      continue
    }
    if (density.audio && mimeOf(a.path).startsWith('audio/')) {
      total += estimateAudio(audioMetaOf(abs), mimeOf(a.path), density)
      continue
    }
    if (!isInlineImage(a.path)) continue
    const size = attachmentSize(abs)
    if (size === undefined) continue
    total += estimateImage(size && shrunkSize(size), density)
  }
  return total
}

/** 摘要线内仍发送的近期正文：请求装配与运行面板使用同一形态，不重复发送思考、媒体或工具。 */
export function recentDialogueMessage(msg: WireMessage): WireMessage | null {
  if ((msg.role !== 'user' && msg.role !== 'assistant') || msg.toolCalls?.length) return null
  return {
    role: msg.role,
    content:
      typeof msg.content === 'string' ? msg.content : msg.content.filter((b) => b.type === 'text'),
    _group: 'historyMessages',
    ...(msg._userText !== undefined ? { _userText: msg._userText } : {}),
    ...(msg._messageId ? { _messageId: msg._messageId } : {}),
    ...(msg._step ? { _step: msg._step } : {}),
  }
}

export class RuntimeCompaction implements CompactionPort {
  /**
   * 内存中的当前 manifest。
   *
   * 读取一次后缓存，而不是每次投影都查询数据库：投影在每次构造请求时都会调用，
   * 一轮数十次，每次执行一条 SQL 查询没有必要。压缩由本对象执行，因此本对象始终持有最新值。
   */
  private manifest: CompactionManifest | null
  /**
   * 最新 run 的完整快照。回放去重后，某一段可能只出现在早期轮次，被摘要线折叠时从此处
   * 补回，模型取得的仍是完整的当前快照。空快照同样覆盖旧 run，不得把旧上下文误补回。
   */
  private readonly latestContext: ReturnType<typeof latestContextSnapshot>

  constructor(private readonly deps: CompactionDeps) {
    this.manifest = getConversation(deps.store, deps.conversationId)?.compactionManifest ?? null
    this.latestContext = latestContextSnapshot(
      deps.store,
      deps.conversationId,
      deps.messageIdUpperBound,
    )
  }

  /** 最新快照中在 `visible` 里未找到的段，按快照顺序生成待补回的上下文消息。 */
  private missingContext(visible: readonly WireMessage[]): WireMessage[] {
    if (!this.latestContext) return []
    const { userMessageId, segments } = this.latestContext
    return segments
      .filter(
        (segment) =>
          !visible.some(
            (message) =>
              message.role === 'context' &&
              message._group === segment.group &&
              message.content === segment.content,
          ),
      )
      .map((segment) => ({
        role: 'context' as const,
        content: segment.content,
        _group: segment.group,
        _messageId: userMessageId,
      }))
  }

  /**
   * 投影，分三区。
   *
   * 摘要线以内 → 替换为「摘要 + 事实清单」两条；摘要线到收纳线之间 → 消息保持原样、
   * 工具正文替换为信封；收纳线之后 → 逐字保留。模型因此取得保真度逐级变化的历史。
   *
   * 判断边界使用单元键而不是数组下标：用户消息之前还有其所属的运行上下文，
   * assistant/tool 也按执行批次成组。按下标切分会破坏这些结构。
   */
  project(history: WireMessage[]): WireMessage[] {
    return this.projectWith(this.manifest, history)
  }

  /** 按指定 manifest 投影。压缩估算回收量时以压缩前后两份 manifest 各投影一次（`CompactionRunInput.measure`）。 */
  private projectWith(
    m: ProjectionManifest | null,
    history: WireMessage[],
    pruneBeforeUser = m?.pruneBeforeUser ?? m?.condensedThrough?.messageId,
  ): WireMessage[] {
    if (!m) return history

    const summary = summaryCutOf(m)
    const condense = condenseCutOf(m)
    const summaryKey = summary ? cutKey(summary) : null
    const condenseKey = condense ? cutKey(condense) : null
    const boundKey = maxKey(summaryKey, condenseKey)
    const todoFacts = resolvePinnedTodoFacts(m, messageUnits(history), boundKey)
    const todoTable = todoFacts.find((fact) => fact.pinned.size > 0)
    const kept = m.keptCalls?.length ? new Set(m.keptCalls) : null

    const activeUser = history.findLast((msg) => msg.role === 'user' && !msg._step)?._messageId
    const prune = (msg: WireMessage) =>
      this.deps.pruneOldTurnReasoning === true &&
      !!activeUser &&
      !!msg._messageId &&
      !!pruneBeforeUser &&
      msg._messageId < pruneBeforeUser &&
      msg._messageId < activeUser
    let ledgerOwner = -1
    let lastUser = -1
    let hasLedgerRegion = false
    let folded = 0
    const out: WireMessage[] = []
    for (const msg of history) {
      const key = unitKey(msg)
      if (key === null) {
        out.push(msg)
        continue
      }
      if (summaryKey !== null && key <= summaryKey) {
        folded++
        // 只补回最近问答的普通正文，不补回同一批中的工具、媒体或思考。
        if (m.recentDialogueKeys?.includes(key)) {
          const recent = recentDialogueMessage(msg)
          if (recent) out.push(recent)
        }
        continue
      }
      if (
        !hasLedgerRegion &&
        m.condensedSteps &&
        condenseKey !== null &&
        key <= condenseKey &&
        msg.role === 'assistant' &&
        msg.toolCalls?.length
      ) {
        hasLedgerRegion = true
        ledgerOwner = lastUser
      }
      if (msg.role === 'user') lastUser = out.length
      out.push(
        condenseKey !== null && key <= condenseKey
          ? condenseExcept(msg, withKept(pinsAt(key, todoTable), kept), prune(msg))
          : msg,
      )
    }

    // 一条都未折叠说明摘要线与当前历史不一致（切换了会话、消息被删除）。
    // 此时插入两条摘要只会增加两条无用的消息。
    if (folded === 0) {
      // 内部上下文必须归属用户消息，不得放在 assistant 工具调用或其结果之前。
      if (ledgerOwner >= 0 && m.condensedSteps) {
        out.splice(ledgerOwner, 0, {
          role: 'context',
          _group: 'summary',
          content: m.condensedSteps,
        })
      }
      return out
    }

    const manifest = projectManifest(m).map((p) => ({
      role: p.role,
      content:
        p.role === 'assistant' && hasLedgerRegion && m.condensedSteps
          ? `${p.content}\n\n${m.condensedSteps}`
          : p.content,
      _group: 'summary' as const,
    }))
    const pinnedTodos =
      summaryKey === null
        ? []
        : todoFacts
            .filter((fact) => fact.key <= summaryKey)
            .flatMap((fact) =>
              fact.messages.map((msg) => condenseExcept(msg, fact.pinned, prune(msg))),
            )

    return [
      ...this.missingContext(out),
      ...(manifest[0] ? [manifest[0]] : []),
      ...pinnedTodos,
      ...manifest.slice(1),
      ...out,
    ]
  }

  /**
   * 执行一次压缩并落库。
   *
   * 顺序固定：选界 → 可行性 → 收纳 → 足够时落库 → 不足时调用模型 → 落库前检查信号。
   * `signal` 逐层传递到落库点之前。可以缺省：手动压缩不属于任何 run。
   */
  async run(input: CompactionRunInput): Promise<CompactionOutcome> {
    if (input.signal?.aborted) return { status: 'aborted' }
    const { store, conversationId } = this.deps
    const previous = this.manifest
    const summary = summaryCutOf(previous)
    const condense = condenseCutOf(previous)
    const summaryKey = summary ? cutKey(summary) : ''
    const condenseKey = condense ? cutKey(condense) : ''

    const threshold = {
      contextWindow: input.contextWindow,
      compactPercent: input.compactPercent,
    }
    const limit = softLimit(threshold)
    const deliveryRetain = tailRetain(threshold)
    const idleMinTokens = input.idleMinTokens ?? IDLE_COMPACTION_MIN_TOKENS_DEFAULT
    if (
      (input.trigger === 'automatic' && input.occupancy < limit) ||
      (input.trigger === 'idle' && input.occupancy <= idleMinTokens)
    ) {
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    }
    const units = this.collectUnits(input.density)
    // 回收量按同一请求的实测比值折算，不能从接口真值直接减去本地估算。
    const scale =
      input.estimatedOccupancy > 0 && input.occupancy > 0
        ? input.occupancy / input.estimatedOccupancy
        : 1
    const beforeMessages = input.measure((history) => this.projectWith(previous, history))
    const fixedHead = Math.max(0, input.estimatedOccupancy - beforeMessages)
    const targetTotal = Math.min(COMPACTION_TARGET_TOKENS, limit)
    const historyRoom = Math.max(0, Math.floor(targetTotal / scale) - fixedHead)
    // 手动整理需选出一段旧历史；自动收纳以完整请求余量为初值，最终按投影核算。
    const manualTail = Math.min(deliveryRetain, Math.floor(historyRoom / 2))
    const retain =
      input.trigger === 'manual'
        ? Math.min(
            manualTail,
            Math.max(
              1,
              Math.floor(units.reduce((n, u) => n + (u.key > summaryKey ? u.tokens : 0), 0) / 4),
            ),
          )
        : historyRoom
    let foldIndex = foldIndexOf(units, retain, input.latestUnitSeen)
    const lastFoldable = units.length - (input.latestUnitSeen ? 1 : 2)
    const firstNew = units.findIndex((u) => u.key > summaryKey)
    if (firstNew < 0 || firstNew > lastFoldable)
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    foldIndex = foldIndex < 0 ? lastFoldable : Math.max(firstNew, foldIndex)
    // 最近两条本人发言按对话顺序保护，不设长度门槛。回执、执行通知与助手是否已经答复均不参与选择。
    const recentInstructions = units
      .filter((u) => u.row?.role === 'user' && !u.row.origin)
      .slice(-2)
    const instructionKeys = new Set(recentInstructions.map((u) => u.key))
    const recentDialogueKeys = [...instructionKeys]
    const reply = units.findLast(
      (u) =>
        u.assistantId &&
        recentInstructions.some((q) => q.cut.messageId === u.cut.messageId && q.key < u.key) &&
        u.messages.some(
          (m) =>
            m.role === 'assistant' &&
            !m.toolCalls?.length &&
            typeof m.content === 'string' &&
            m.content.trim(),
        ),
    )
    // 助手答复额外占用可压缩历史预算；它的大小不影响用户原文是否保留。
    if (
      reply?.messages.some(
        (m) =>
          m.role === 'assistant' &&
          !m.toolCalls?.length &&
          typeof m.content === 'string' &&
          (input.trigger !== 'manual' || estimateText(m.content, input.density) <= manualTail / 2),
      )
    )
      recentDialogueKeys.push(reply.key)
    const rawTodoFacts = currentTodoFacts(units)
    const todoFacts = rawTodoFacts[0] && hasOpenTodos(rawTodoFacts[0]) ? rawTodoFacts : []
    const todoTable = todoFacts[0]
    // 各单元发生时进行中的待办，供执行记录按待办归属。单元内的整表从下一单元起生效。
    const todoAt = new Map<string, string | null>()
    let currentTodo: string | null = null
    for (const u of units) {
      todoAt.set(u.key, currentTodo)
      const next = inProgressTodoOf(u.messages)
      if (next !== undefined) currentTodo = next
    }

    // 收纳段：折叠线以内的工具正文替换为信封。不调用模型，回收量可当场估算。
    const messages: CompactionInput['messages'] = []
    const actions: CompactionAction[] = []
    let foldedMessageCount = 0
    let condensedRegion = 0
    const activeUser = units.findLast((u) => u.row?.role === 'user' && !u.cut.step)?.cut.messageId
    const absorb = (u: Unit) => {
      // 摘要线以内的内容已不在投影中，无需再收纳或摘要。
      if (u.key <= summaryKey) return
      if (u.row) {
        messages.push(u.row)
        foldedMessageCount++
      }
      for (const m of u.messages) {
        if (
          u.assistantId &&
          m.role === 'assistant' &&
          typeof m.content === 'string' &&
          m.content.trim()
        ) {
          // 地址使用助手正文自身的 step：若使用所属用户消息的 id，模型按摘要中的标记读取到的是用户的原话。
          messages.push({
            id: u.assistantId,
            role: 'assistant',
            content: m.content,
          })
        }
      }
      for (const a of u.actions) {
        actions.push({ ...a, afterMessages: messages.length, todo: todoAt.get(u.key) ?? null })
      }

      const pinned = pinsAt(u.key, todoTable)
      const condensed = estimateMessages(
        u.messages.map((message) =>
          condenseExcept(
            message,
            pinned,
            this.deps.pruneOldTurnReasoning === true &&
              !!activeUser &&
              u.cut.messageId < activeUser,
          ),
        ),
        input.density,
      )
      condensedRegion += condensed
    }

    const unconsumed = input.latestUnitSeen ? undefined : units.at(-1)?.key
    // 空摘要骨架保留的内容仍包含可压缩的已读尾部；只有这部分与交接共用历史预算。
    let condenseIndex = -1
    const condenseThrough = (fold: Unit, index = condenseIndex) => {
      const tools = units[index]
      const cut = tools && tools.key > fold.key ? tools : fold
      return condense && condenseKey > cut.key ? condense : cut.cut
    }
    const ledgerFor = (from: string, to: string) =>
      condensedLedger(
        units
          .filter((u) => u.key > from && u.key <= to)
          .flatMap((u) => u.actions.map((a) => ({ ...a, todo: todoAt.get(u.key) ?? null }))),
        Math.min(3000, Math.floor(targetTotal / 32)),
        input.density,
      )
    const localTotal = (fold: Unit) => {
      const through = condenseThrough(fold)
      const condenseCandidate: ProjectionManifest = {
        ...advanceCondense(previous, previous?.summaries ?? [], through),
        condensedSteps: ledgerFor(summaryKey, cutKey(through)),
        recentDialogueKeys,
        pinnedTodoKeys: pinnedTodoKeysFor(todoFacts, maxKey(summaryKey || null, cutKey(through))),
      }
      const afterCondenseMessages = input.measure((history) =>
        this.projectWith(condenseCandidate, history, activeUser),
      )
      return Math.max(
        0,
        input.occupancy - Math.round((beforeMessages - afterCondenseMessages) * scale),
      )
    }
    const planFor = (fold: Unit, index = condenseIndex) => {
      const through = condenseThrough(fold, index)
      const pinnedKeys = pinnedTodoKeysFor(todoFacts, cutKey(through))
      const skeleton: ProjectionManifest = {
        revision: (previous?.revision ?? 0) + 1,
        summaries: [{ text: '', through: fold.cut }],
        condensedThrough: through,
        compactedMessageCount: (previous?.compactedMessageCount ?? 0) + foldedMessageCount,
        facts: { filesTouched: [], openItems: [], userConstraints: [] },
        recentDialogueKeys,
        pinnedTodoKeys: pinnedKeys,
        createdAt: 0,
      }
      let skeletonFolded = false
      const skeletonMessages = input.measure((history) => {
        const projected = this.projectWith(skeleton, history, activeUser)
        skeletonFolded = projected.some((message) => message._group === 'summary')
        return projected
      })
      const skeletonProjection = estimateMessages(projectManifest(skeleton), input.density)
      const baseMessages = skeletonFolded
        ? Math.max(0, skeletonMessages - skeletonProjection)
        : skeletonMessages
      const baseTotal = Math.max(
        0,
        input.occupancy - Math.round((beforeMessages - baseMessages) * scale),
      )
      const protectedKeys = new Set(todoFacts.map((fact) => fact.key))
      const protectedMessages = input.measure((history) =>
        this.projectWith(skeleton, history, activeUser).filter((msg) => {
          if (msg._group === 'summary') return false
          const key = unitKey(msg)
          return (
            key === null ||
            msg.role === 'context' ||
            key === unconsumed ||
            protectedKeys.has(key) ||
            (msg.role === 'user' && instructionKeys.has(key))
          )
        }),
      )
      const seenTail = Math.max(0, baseMessages - protectedMessages)
      // 软阈值决定何时压缩，不是模型窗口上限。摘要投影只受历史目标和压后真实窗口余量约束。
      const physicalRoom = Math.max(0, Math.floor((input.contextWindow - baseTotal) / scale))
      // 总量目标先扣除真实固定开销和必须保留的尾部。仅当总量目标连摘要骨架都容不下时，退到可行下限。
      const totalRoom = Math.floor((targetTotal - baseTotal) / scale)
      // 摘要本身保持紧凑；它的长度上限不参与本地收纳是否达标的判断。
      const summaryRoom = Math.max(4000, Math.floor(input.contextWindow / 64))
      const projectionBudget = Math.min(
        physicalRoom,
        totalRoom > skeletonProjection
          ? Math.min(summaryRoom, totalRoom)
          : COMPACTION_PROJECTION_FLOOR_TOKENS,
      )
      const target = Math.max(targetTotal, baseTotal + Math.floor(projectionBudget * scale))
      return {
        historyTarget: seenTail + Math.max(0, Math.floor((target - baseTotal) / scale)),
        projectionBudget,
        baseTotal,
        target,
        protectedMessages,
      }
    }
    // 先确定只收纳工具是否足够。需要摘要时，两条线分别选取：较新的大工具结果
    // 可以收纳，不因此连带摘要它之前仍有空间发送的问答和参数说明。
    /*
     * 定向保留：存在工作集候选（本会话写过且之后未再修改的文件、反复读取的文件）时，收纳线按
     * 「目标减预留」选取，压缩后在目标以内先保留候选的已读正文，余量按时间由近及远补回其余结果。
     * 没有候选时不预留，选界与此前完全相同。
     */
    const keep = keepCandidates(units, summaryKey)
    const keepReserve = keep.length ? Math.floor(targetTotal * KEEP_RESERVE_SHARE) : 0
    let condenseOnly = false
    if (input.trigger !== 'manual') {
      // 已被拒绝的请求即使符合常规目标也不能原样重发。此时用已读工具正文实际可回收的空间恢复，
      // 不以只缩小一个小回执作为恢复成功的依据；未消费批次仍然完整保留。
      const belowTargetRecovery = input.trigger === 'recovery' && input.occupancy <= targetTotal
      const localTarget = belowTargetRecovery ? input.occupancy - 1 : targetTotal
      const localFits = (i: number) => localTotal(units[i]!) <= localTarget
      let upper = belowTargetRecovery ? lastFoldable : foldIndex
      condenseOnly = localFits(upper)
      if (!condenseOnly && upper < lastFoldable) {
        upper = lastFoldable
        condenseOnly = localFits(upper)
      }
      if (condenseOnly) {
        const first = units.findIndex((u) => u.key > condenseKey && u.key > summaryKey)
        if (first < 0 || first > lastFoldable)
          return { status: 'skipped', reasonCode: 'nothing_to_fold' }
        // 是否只收纳按目标判定；收纳线再按「目标减预留」选取，达不到时收纳全部可折单元。
        foldIndex = belowTargetRecovery
          ? upper
          : keepReserve > 0
            ? firstFit(
                first,
                Math.max(first, lastFoldable),
                (i) => localTotal(units[i]!) <= localTarget - keepReserve,
              )
            : firstFit(first, Math.max(first, upper), localFits)
      } else {
        condenseIndex = lastFoldable
        foldIndex = lastFoldable
      }
    }
    let plan = planFor(units[foldIndex]!)
    if (input.trigger === 'manual' && plan.target > targetTotal && foldIndex < lastFoldable) {
      foldIndex = lastFoldable
      plan = planFor(units[foldIndex]!)
    }
    // 空间不足时可以折叠助手答复，不能截短最近两条本人指令。
    if (
      !condenseOnly &&
      plan.target > targetTotal &&
      reply &&
      recentDialogueKeys.includes(reply.key) &&
      !instructionKeys.has(reply.key)
    ) {
      recentDialogueKeys.splice(recentDialogueKeys.indexOf(reply.key), 1)
      plan = planFor(units[foldIndex]!)
    }
    /*
     * 硬顶：助手答复可折叠、其余内容全部折叠后，压后请求仍超过硬顶时，未读末批按已读处理，同样可以收纳。
     * 只在这种情形下收纳未读末批：收纳后模型需要按回放地址重读，硬顶以内始终逐字保留。
     */
    if (
      !input.latestUnitSeen &&
      input.trigger !== 'manual' &&
      planFor(units[lastFoldable]!).target > COMPACTION_HARD_CAP_TOKENS
    ) {
      return this.run({ ...input, latestUnitSeen: true })
    }
    if (condenseIndex >= 0 && plan.target <= targetTotal) {
      // 保留完整折叠点已算出的可行投影预算，不按保底值钳制，避免常规压缩反复把摘要空间压窄到触发旧块合并。
      const reserve = plan.projectionBudget
      const fits = (p: typeof plan) => p.target <= targetTotal && p.projectionBudget >= reserve
      // 收纳线另为定向保留留出预留；摘要线仍按目标选取，不因预留多摘要问答。
      const fitsCondense = (p: typeof plan) =>
        fits(p) && p.baseTotal + Math.floor(p.projectionBudget * scale) <= targetTotal - keepReserve
      foldIndex = firstFit(firstNew, lastFoldable, (i) => fits(planFor(units[i]!)))
      condenseIndex = firstFit(foldIndex, lastFoldable, (i) =>
        fitsCondense(planFor(units[foldIndex]!, i)),
      )
      plan = planFor(units[foldIndex]!)
    }
    // 只收纳时 compact 不读取摘要材料，也不需要查询历史摘要的输出分位数。
    if (!condenseOnly) {
      for (let i = firstNew; i <= foldIndex; i++) absorb(units[i]!)
    }
    /*
     * 本次要写摘要、而新块空间低于下限时，在保留最后一个单元的前提下多折叠一个已查看单元，
     * 仅在多折叠能够扩大投影预算（尚未被最低保底值钳位，或受限于小窗口上限）时执行。
     */
    if (
      !condenseOnly &&
      units[foldIndex]!.key > summaryKey &&
      foldIndex < units.length - 2 &&
      summaryHeadroom({
        messages,
        actions,
        previous,
        fold: units[foldIndex]!.cut,
        density: input.density,
        projectionBudget: plan.projectionBudget,
      }) < MIN_SUMMARY_TOKENS
    ) {
      foldIndex++
      absorb(units[foldIndex]!)
      plan = planFor(units[foldIndex]!)
    }
    const fold = units[foldIndex]!
    const { projectionBudget } = plan

    // 可行性：本次必须实际推进一条边界线。收纳足够时摘要线不动，此时要求收纳线能够前移。
    if (fold.key <= summaryKey || (condenseOnly && fold.key <= condenseKey)) {
      return { status: 'skipped', reasonCode: 'nothing_to_fold' }
    }

    const typicalSummaryTokens = condenseOnly
      ? null
      : summaryOutputPercentile(
          store,
          getConversation(store, conversationId)?.workspaceId ?? '',
          SUMMARY_PERCENTILE,
        )

    const outcome = await compact(
      {
        messages,
        actions,
        previous,
        fold: fold.cut,
        condenseThrough: condenseThrough(fold),
        condenseOnly,
        ...(!condenseOnly && keep.length
          ? { selectedEvidence: selectedSourceText(units, keep, fold.key) }
          : {}),
        density: input.density,
        projectionBudget,
        contextWindow: input.contextWindow,
        ...(this.deps.summarySink ? { summarySink: this.deps.summarySink } : {}),
        typicalSummaryTokens,
        condensedRegionTokens: condensedRegion,
        foldedMessageCount,
        // 是否仍需在后续请求中置顶，不决定本次交接能否看到已完成事项。
        todos:
          !condenseOnly && rawTodoFacts[0]
            ? todoListText(todoItemsOf(rawTodoFacts[0])) || null
            : null,
        ...(input.trace ? { trace: input.trace } : {}),
      },
      async (...args) => {
        input.onProgress?.('summarizing')
        return this.deps.summarize(...args)
      },
      input.signal,
    )

    if (outcome.status === 'compacted') {
      input.onProgress?.('saving')
      /*
       * 落库前最后一次检查信号。
       *
       * 检查点必须紧邻这条 UPDATE：中间每插入一个 await 就多出一个时间窗口，
       * 而这条 UPDATE 不可逆：它改写模型此后取得的全部历史。用户点击停止
       * 之后写入的 manifest 既不是用户等待的结果，也无法撤销。
       *
       * 落库与更新内存的顺序不能颠倒：颠倒后中途崩溃会留下「内存已压缩、数据库中没有」的状态，
       * 下次启动时该投影丢失，模型重新取得全部历史。
       */
      if (input.signal?.aborted) return { status: 'aborted' }
      // 回收量按发送请求的同一装配计量；系统提示词与工具表不随压缩变化，不在此计量。
      const savedSummary = summaryCutOf(outcome.manifest)
      const savedCondense = condenseCutOf(outcome.manifest)
      const savedBound = maxKey(
        savedSummary ? cutKey(savedSummary) : null,
        savedCondense ? cutKey(savedCondense) : null,
      )
      const next: ProjectionManifest = {
        ...outcome.manifest,
        ...(savedCondense
          ? {
              condensedSteps: ledgerFor(
                savedSummary ? cutKey(savedSummary) : '',
                cutKey(savedCondense),
              ),
            }
          : {}),
        recentDialogueKeys,
        ...(activeUser ? { pruneBeforeUser: activeUser } : {}),
        pinnedTodoKeys: pinnedTodoKeysFor(todoFacts, savedBound),
      }
      // 定向保留在压缩结果确定后选取：摘要正文的长度此时已知，保留量不会使压后总量超出目标。
      if (keepReserve > 0 && savedCondense) {
        const unkept =
          input.occupancy -
          Math.round((beforeMessages - input.measure((h) => this.projectWith(next, h))) * scale)
        const kept = selectKept(
          units,
          keep,
          savedSummary ? cutKey(savedSummary) : '',
          cutKey(savedCondense),
          Math.floor((targetTotal - unkept) / scale),
          input.density,
        )
        // 单项差值不含同批调用参数及装配开销，按完整请求复核候选前缀，不放宽总量目标。
        let low = 0
        let high = kept.length
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          const measured = input.measure((h) =>
            this.projectWith({ ...next, keptCalls: kept.slice(0, mid) }, h),
          )
          if (input.occupancy - Math.round((beforeMessages - measured) * scale) <= targetTotal)
            low = mid
          else high = mid - 1
        }
        if (low) next.keptCalls = kept.slice(0, low)
      }
      const recovered = beforeMessages - input.measure((history) => this.projectWith(next, history))
      const latestSent = latestSentProviderRequest(store, conversationId)
      const manifest: ProjectionManifest = {
        ...next,
        contextAfter: {
          basedOnProviderRequestId: latestSent?.id ?? null,
          model: input.model,
          ...{
            contextWindow: input.contextWindow,
            ...(this.deps.route ?? {
              providerName: getConversation(store, conversationId)?.provider,
            }),
          },
          total: Math.max(0, input.occupancy - Math.round(recovered * scale)),
          measured: Math.max(0, input.estimatedOccupancy - recovered),
          ...(plan.baseTotal !== null
            ? {
                target: plan.target,
                floor: plan.baseTotal,
                historyTarget: plan.historyTarget,
                fixedHead,
                protectedMessages: plan.protectedMessages,
                historyMeasured: Math.max(0, beforeMessages - recovered - plan.protectedMessages),
              }
            : {}),
        },
      }
      setCompactionManifest(store, conversationId, manifest)
      this.manifest = manifest
      return { ...outcome, manifest }
    }
    return outcome
  }

  /**
   * 把整条会话展开为可折单元序列。
   *
   * 口径与 `buildHistory` 一致：被接替的 run 不收录（失败尝试中的输出不应进入摘要），
   * 仍在 running 的批次不收录（结果未知，不能视为已完成，`stepsToUnits` 整批跳过）。
   * 本 run 已终结的 step 包含在内：run 内增长的正是这些 step，不压缩它们就没有实际压缩效果。
   *
   * 只读，另由消息条目重建（`monitor/request-items.ts`）调用：条目必须按压缩所用的同一份单元划分，
   * 否则边界判定落在不同的单元上。
   */
  collectUnits(density: TokenDensity): Unit[] {
    const { store, conversationId, messageIdUpperBound } = this.deps
    const byUser = new Map<string, ReturnType<typeof listRuns>>()
    for (const r of listRuns(store, conversationId)) {
      if (!r.userMessageId) continue
      const list = byUser.get(r.userMessageId) ?? []
      list.push(r)
      byUser.set(r.userMessageId, list)
    }
    const contextByUser = replayedContextByUser(store, conversationId)

    const units: Unit[] = []
    for (const m of listMessages(store, conversationId, messageIdUpperBound)) {
      const cut: CompactionCut = { messageId: m.id }
      const wire: WireMessage = {
        role: m.role,
        content: m.content,
        _group: 'historyMessages',
        _messageId: m.id,
      }
      const context: WireMessage[] = (contextByUser.get(m.id) ?? []).map((segment) => ({
        role: 'context' as const,
        content: segment.content,
        _group: segment.group,
        _messageId: m.id,
      }))
      units.push({
        key: cutKey(cut),
        cut,
        // 附件中的媒体与装配侧（`estimateContent`）口径一致；图片按 base64 长度估算会高出两个数量级。
        tokens:
          estimateMessages([...context, wire], density) +
          attachmentMediaTokens(this.deps.workspaceRoot, m.attachments, density),
        messages: [...context, wire],
        row: {
          id: m.id,
          role: m.role,
          content: m.content,
          ...(m.origin ? { origin: m.origin } : {}),
          ...(m.attachments.length ? { hasAttachments: true } : {}),
        },
        assistantId: null,
        actions: [],
      })
      for (const r of byUser.get(m.id) ?? []) {
        for (const u of stepsToUnits(listSteps(store, r.id), {
          messageId: m.id,
          ...(this.deps.preserveAssistantReasoning !== undefined
            ? { preserveAssistantReasoning: this.deps.preserveAssistantReasoning }
            : {}),
        })) {
          const stepCut: CompactionCut = { messageId: m.id, step: u.stamp }
          const files = attachmentsOf(u.userStep)
          units.push({
            key: cutKey(stepCut),
            cut: stepCut,
            tokens:
              estimateMessages(u.messages, density) +
              attachmentMediaTokens(this.deps.workspaceRoot, files, density),
            messages: u.messages,
            /*
             * run 内注入的用户消息同样需要 `row`，否则该消息折叠进摘要线之后
             * 不会有任何内容进入摘要：下方组装摘要段时只收录 `row` 与 assistant 正文，
             * 不包含 user 角色的单元消息，而该单元的 `actions` 为空。
             * 其后果是用户调整方向的消息在一次压缩后完全丢失，模型继续按调整之前的判断执行。
             *
             * id 使用 `<runId>:<stepId>`：该消息不在 `messages` 表中，
             * 由 `HistoryPort.message` 的复合形式解析。
             */
            // 执行事实不是用户消息，不以用户的名义进入摘要。
            row:
              u.userStep && !isNoticeStep(u.userStep)
                ? {
                    id: `${r.id}:${u.userStep.id}`,
                    role: 'user' as const,
                    content: u.userStep.content ?? '',
                    ...(u.userStep.payload?.kind === 'user' && u.userStep.payload.origin
                      ? { origin: u.userStep.payload.origin }
                      : {}),
                    ...(files.length ? { hasAttachments: true } : {}),
                  }
                : null,
            assistantId: u.textStep ? `${r.id}:${u.textStep.id}` : null,
            actions: u.steps.map((s) => actionOf(r.id, s)),
          })
        }
      }
    }
    return units
  }
}

interface TodoFact {
  key: string
  messages: WireMessage[]
  /**
   * 该事实中逐字保留的调用 id。整表为 `write_todos` 调用，回执为空集。
   *
   * 粒度必须是调用而不是单元：同一执行批次中还有其他工具，实测一份 261,929
   * 字符的子 agent 回执与 `write_todos` 同批，按单元保留会把该回执一并固定在窗口中，
   * 收纳线前移而占用不下降。
   */
  pinned: ReadonlySet<string>
}

const NO_PINS: ReadonlySet<string> = new Set()

/** 把 wire history 按执行单元分组；同一批 assistant 调用与全部结果必须一同保留或一同移除。 */
function messageUnits(history: readonly WireMessage[]): { key: string; messages: WireMessage[] }[] {
  const units = new Map<string, WireMessage[]>()
  for (const message of history) {
    if (!message._step) continue
    const key = unitKey(message)
    if (!key) continue
    const messages = units.get(key) ?? []
    messages.push(message)
    units.set(key, messages)
  }

  return [...units].map(([key, messages]) => ({ key, messages }))
}

/**
 * 当前待办的最小验收链：最近成功整表，以及它之后明确绑定父待办的成功子任务回执。
 * 回执不是 completed；固定保留回执，使长会话压缩后父会话仍能验收或决定返工。
 * 新整表表示父会话已经作出更新，因此替换此前的待验收链。
 */
function currentTodoFacts(units: readonly { key: string; messages: WireMessage[] }[]): TodoFact[] {
  let facts: TodoFact[] = []
  for (const unit of units) {
    const table = successfulCallIds(unit.messages, 'write_todos')
    if (table.length > 0) {
      facts = [{ key: unit.key, messages: unit.messages, pinned: new Set(table) }]
      continue
    }
    if (
      facts.length > 0 &&
      successfulCallIds(
        unit.messages,
        'subagent',
        (args) => typeof args.parentTodo === 'string' && args.parentTodo.trim().length > 0,
      ).length > 0
    ) {
      facts.push({ key: unit.key, messages: unit.messages, pinned: NO_PINS })
    }
  }
  return facts
}

/** 摘要和执行记录归属采用生效清单，不改写被置顶的原始调用。 */
function todoItemsOf(table: {
  messages: readonly WireMessage[]
  pinned: ReadonlySet<string>
}): TodoItem[] {
  const call = table.messages
    .flatMap((message) => (message.role === 'assistant' ? (message.toolCalls ?? []) : []))
    .findLast((item) => table.pinned.has(item.id))
  if (!call) return []
  const reply = table.messages.find((m) => m.role === 'tool' && m.toolCallId === call.id)
  const todos = (reply && toolEnvelope(reply.content)?.result?.todos) ?? call.arguments.todos
  return Array.isArray(todos) ? (todos as TodoItem[]) : []
}

/** 仍有未完成项的待办清单才跨摘要置顶：全部已完成的旧清单与工作区状态一致，不再占据前缀。 */
function hasOpenTodos(table: TodoFact): boolean {
  return todoItemsOf(table).some((item) => item.status !== 'completed')
}

/**
 * 单元内最后一次成功的 `write_todos` 整表中进行中的条目。整表没有进行中的项时为 null，
 * 单元内没有成功的整表时为 undefined（沿用此前的归属）。
 */
function inProgressTodoOf(messages: readonly WireMessage[]): string | null | undefined {
  const id = successfulCallIds(messages, 'write_todos').at(-1)
  if (!id) return undefined
  const todos = todoItemsOf({ messages, pinned: new Set([id]) })
  const item = todos.find((todo) => todo.status === 'in_progress')
  return typeof item?.content === 'string' ? item.content : null
}

function maxKey(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return a > b ? a : b
}

/** 压缩时刻落入 `boundKey` 以内且仍有未完成项的待办链单元键；已全部完成或已在保留尾部时为空。 */
function pinnedTodoKeysFor(facts: readonly TodoFact[], boundKey: string | null): string[] {
  if (boundKey === null) return []
  const table = facts[0]
  if (!table || !hasOpenTodos(table) || table.key > boundKey) return []
  return facts.filter((fact) => fact.key <= boundKey).map((fact) => fact.key)
}

/**
 * 解析本次投影应固定的待办链。
 *
 * 带有 `pinnedTodoKeys` 的 manifest 按冻结的单元键解析，后续新增 `write_todos` 不会改动折叠区前缀；
 * 缺少该字段的 manifest 只扫描 `boundKey` 以内的单元，同样保证压后严格只追加。
 */
function resolvePinnedTodoFacts(
  m: ProjectionManifest,
  units: readonly { key: string; messages: WireMessage[] }[],
  boundKey: string | null,
): TodoFact[] {
  if (boundKey === null) return []
  if (m.pinnedTodoKeys !== undefined) {
    if (m.pinnedTodoKeys.length === 0) return []
    const keySet = new Set(m.pinnedTodoKeys)
    const tableKey = m.pinnedTodoKeys[0]!
    const facts: TodoFact[] = []
    for (const unit of units) {
      if (unit.key > boundKey || !keySet.has(unit.key)) continue
      if (unit.key === tableKey) {
        const ids = successfulCallIds(unit.messages, 'write_todos')
        if (ids.length === 0) continue
        facts.push({ key: unit.key, messages: unit.messages, pinned: new Set(ids) })
      } else {
        facts.push({ key: unit.key, messages: unit.messages, pinned: NO_PINS })
      }
    }
    return facts
  }
  const bounded = currentTodoFacts(units.filter((unit) => unit.key <= boundKey))
  return bounded[0] && hasOpenTodos(bounded[0]) ? bounded : []
}

/** 单元在收纳区中逐字保留的调用 id。只有最近整表所在的单元有此项。 */
function pinsAt(key: string, table: TodoFact | undefined): ReadonlySet<string> {
  return table?.key === key ? table.pinned : NO_PINS
}

/** 待办置顶与定向保留的并集；没有定向保留时原样返回，投影不重建集合。 */
function withKept(
  pins: ReadonlySet<string>,
  kept: ReadonlySet<string> | null,
): ReadonlySet<string> {
  if (!kept) return pins
  if (pins.size === 0) return kept
  return new Set([...pins, ...kept])
}

/**
 * 定向保留预留的比例（相对压后总量目标）。
 *
 * 实测压后空转中的读取多数是本会话自己写过的文件与反复读取的技能文件，而旧的收纳只按时间先后保留尾部，
 * 这些正文在压缩后全部变为一行信封。预留只改变目标以内保留谁，不增加压后总量。
 */
const KEEP_RESERVE_SHARE = 0.2

/** 定向保留的候选工具：读取文件、技能、文档、画布、记忆与落盘正文。 */
const KEEP_READ_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'read_skill',
  'read_office',
  'read_canvas',
  'read_memory',
  'read_resource',
])

/** 修改文件的工具：修改之前读取的正文可能已失效，不保留。 */
const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'edit_file',
  'write_file',
  'write_office',
  'edit_canvas',
])

interface KeepCandidate {
  callId: string
  key: string
  /** 0：本会话写过的文件；1：反复读取的文件。数值小的先保留。 */
  priority: number
  order: number
}

/** 调用所指的对象：文件路径、技能名、记忆键或落盘编号。 */
function subjectOf(args: Record<string, unknown>): string {
  const value = args.path ?? args.name ?? args.key ?? args.resource_id
  return typeof value === 'string' ? value : ''
}

/** 一组消息中结果为成功的全部调用 id。 */
function successfulIds(messages: readonly WireMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool' || !message.toolCallId) continue
    if (toolEnvelopeStatus(message.content) === 'success') ids.add(message.toolCallId)
  }
  return ids
}

/**
 * 定向保留的候选：摘要线之后各对象最近一次成功的读取，且读取之后该对象未再修改。
 * 本会话写过的对象优先，其次是重复读取的对象；同级的较新者优先。
 *
 * 按行读取时，只有行段与此前的读取重叠才算重复：分段顺序读完一个大文件不是重读，
 * 保留上一段只会挤占下一段的投递空间。
 */
function keepCandidates(units: readonly Unit[], afterKey: string): KeepCandidate[] {
  const calls: {
    callId: string
    key: string
    name: string
    subject: string
    lines: [number, number] | null
    order: number
  }[] = []
  for (const u of units) {
    const ok = successfulIds(u.messages)
    for (const message of u.messages) {
      if (message.role !== 'assistant') continue
      for (const call of message.toolCalls ?? []) {
        if (!ok.has(call.id)) continue
        const subject = subjectOf(call.arguments)
        if (!subject) continue
        const result = u.messages.find((m) => m.role === 'tool' && m.toolCallId === call.id)
        const source = result ? readResult(result.content) : null
        // 并列命中只有索引；它没有交付文件正文，不能将上一次真正读取的片段挤出工作集。
        if (
          call.name === 'read_file' &&
          source?.preview === true &&
          typeof source.content !== 'string'
        )
          continue
        calls.push({
          callId: call.id,
          key: u.key,
          name: call.name,
          subject,
          lines:
            typeof source?.startLine === 'number' && typeof source.endLine === 'number'
              ? [source.startLine, source.endLine]
              : null,
          order: calls.length,
        })
      }
    }
  }
  const lastWrite = new Map<string, number>()
  const repeated = new Set<string>()
  const seen = new Map<string, ([number, number] | null)[]>()
  for (const c of calls) {
    if (FILE_WRITE_TOOLS.has(c.name)) lastWrite.set(c.subject, c.order)
    if (!KEEP_READ_TOOLS.has(c.name)) continue
    const earlier = seen.get(c.subject) ?? []
    const lines = c.lines
    if (earlier.some((range) => !range || !lines || (range[0] <= lines[1] && lines[0] <= range[1])))
      repeated.add(c.subject)
    seen.set(c.subject, [...earlier, lines])
  }
  const latest = new Map<string, KeepCandidate | null>()
  for (const c of calls) {
    if (!KEEP_READ_TOOLS.has(c.name)) continue
    const written = lastWrite.get(c.subject)
    const stale = written !== undefined && written > c.order
    const priority = written !== undefined ? 0 : repeated.has(c.subject) ? 1 : null
    // 较新的读取替代较旧的；摘要线以内的读取只用于判定，不作为候选。
    latest.set(
      c.subject,
      stale || priority === null || c.key <= afterKey
        ? null
        : { callId: c.callId, key: c.key, priority, order: c.order },
    )
  }
  return [...latest.values()]
    .filter((c): c is KeepCandidate => c !== null)
    .sort((a, b) => a.priority - b.priority || b.order - a.order)
}

/** 摘要器接收工作集内已投递的原文，不从磁盘重新读取文件。只选本次摘要线以内的文本。 */
function selectedSourceText(
  units: readonly Unit[],
  candidates: readonly KeepCandidate[],
  through: string,
): string[] {
  let chars = 6000
  const out: string[] = []
  const byKey = new Map(units.map((u) => [u.key, u]))
  for (const c of candidates) {
    if (c.key > through || chars <= 0) continue
    const m = byKey
      .get(c.key)
      ?.messages.find((msg) => msg.role === 'tool' && msg.toolCallId === c.callId)
    if (!m?._record || typeof m.content !== 'string') continue
    try {
      const text: unknown = JSON.parse(m.content).result?.content
      if (typeof text !== 'string' || !text.trim()) continue
      const excerpt = text.slice(0, Math.min(chars, 1500))
      out.push(`[action:${m._record}]\n${excerpt}`)
      chars -= excerpt.length
    } catch {
      /* 非文本信封不进入摘要材料。 */
    }
  }
  return out
}

/** 读取工具信封中实际投递的结果，索引回执和文件正文都来自同一层。 */
function readResult(
  content: WireMessage['content'],
): { preview?: unknown; content?: unknown; startLine?: unknown; endLine?: unknown } | null {
  const text =
    typeof content === 'string' ? content : content.find((block) => block.type === 'text')?.text
  if (!text) return null
  try {
    return JSON.parse(text).result ?? null
  } catch {
    return null
  }
}

/**
 * 在余量内选出收纳区中逐字保留的调用：先保留落在本次收纳区中的候选，再按时间由近及远补回其余结果。
 * 每一项的代价是逐字正文与信封的差，超过余量的项不再选取。
 */
function selectKept(
  units: readonly Unit[],
  candidates: readonly KeepCandidate[],
  fromKey: string,
  throughKey: string,
  room: number,
  density: TokenDensity,
): string[] {
  const results = new Map<string, { key: string; message: WireMessage }>()
  for (const u of units) {
    if (u.key <= fromKey || u.key > throughKey) continue
    for (const message of u.messages) {
      if (message.role !== 'tool' || !message.toolCallId) continue
      if (toolEnvelopeStatus(message.content) !== 'success') continue
      results.set(message.toolCallId, { key: u.key, message })
    }
  }
  const costOf = (message: WireMessage) =>
    estimateMessages([message], density) - estimateMessages([condenseMessage(message)], density)
  const kept: string[] = []
  let left = room
  const take = (callId: string) => {
    const hit = results.get(callId)
    if (!hit || kept.includes(callId)) return
    const cost = costOf(hit.message)
    if (cost <= 0 || cost > left) return
    left -= cost
    kept.push(callId)
  }
  for (const c of candidates) take(c.callId)
  for (const callId of [...results.keys()].reverse()) take(callId)
  return kept
}

/**
 * 收纳一条消息，但 `pinned` 中的调用逐字保留：其参数与结果不替换为信封，
 * 同一条消息中的其余调用、同一单元中的其余消息正常收纳。
 *
 * 投影、收纳量估算、事实清单三处共用本函数：三处各写一份判断必然产生偏差，
 * 口径不一致时压缩会报告一个实际无法达到的回收量。
 */
function condenseExcept(
  message: WireMessage,
  pinned: ReadonlySet<string>,
  pruneReasoning = false,
): WireMessage {
  // 绝大多数消息不在事实中，直接返回原对象而不重建：投影在每次构造请求时都会执行。
  if (pinned.size === 0) return condenseMessage(message, pruneReasoning)
  if (message.role === 'tool') {
    return message.toolCallId && pinned.has(message.toolCallId)
      ? message
      : condenseMessage(message, pruneReasoning)
  }
  const condensed = condenseMessage(message, pruneReasoning)
  if (!condensed.toolCalls) return condensed
  return {
    ...condensed,
    toolCalls: condensed.toolCalls.map(
      (call) =>
        (pinned.has(call.id)
          ? message.toolCalls?.find((original) => original.id === call.id)
          : null) ?? call,
    ),
  }
}

function successfulCallIds(
  messages: readonly WireMessage[],
  name: string,
  accepts: (args: Record<string, unknown>) => boolean = () => true,
): string[] {
  return messages
    .filter((message) => message.role === 'assistant')
    .flatMap((message) => message.toolCalls ?? [])
    .filter(
      (call) =>
        call.name === name &&
        accepts(call.arguments) &&
        messages.some(
          (message) =>
            message.role === 'tool' &&
            message.toolCallId === call.id &&
            toolEnvelopeStatus(message.content) === 'success',
        ),
    )
    .map((call) => call.id)
}

function toolEnvelopeStatus(content: WireMessage['content']): string | null {
  const status = toolEnvelope(content)?.status
  return typeof status === 'string' ? status : null
}

function toolEnvelope(
  content: WireMessage['content'],
): { status?: unknown; result?: { todos?: unknown } } | null {
  const text =
    typeof content === 'string' ? content : content.find((block) => block.type === 'text')?.text
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 折叠线：最后一个不保留的单元的下标。`-1` 表示尾部尚未累积足够的保留预算，没有可折叠的单元。
 *
 * 未读末批逐字保留；已读尾部按预算保留完整单元，不拆分工具调用与结果。
 */
function foldIndexOf(units: Unit[], retain: number, latestUnitSeen: boolean): number {
  let spent = 0
  for (let i = units.length - 1; i >= 0; i--) {
    spent += units[i]!.tokens
    if (spent <= retain) continue
    return i === units.length - 1 && !latestUnitSeen ? i - 1 : i
  }
  return -1
}

/** 上界已核实可行；只在完整单元之间查找更早的可行边界。 */
function firstFit(lo: number, hi: number, fits: (index: number) => boolean): number {
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(mid)) hi = mid
    else lo = mid + 1
  }
  return hi
}

function actionOf(runId: string, step: Step): CompactionAction {
  const payload = step.payload as {
    args?: Record<string, unknown>
    action?: { kind?: ActionKind; head?: string; target?: string | null }
    outcome?: {
      message?: string
      errorKind?: string
      resources?: { resourceId?: string }[]
      data?: unknown
    }
  } | null
  const tool = step.toolName ?? 'unknown'
  const target = payload?.action?.target ?? null
  const summary = payload?.outcome?.message ?? ''
  const task = taskOf(tool, step.status, target, summary, payload?.args, payload?.outcome?.data)
  const evidence = toolEvidence(tool, payload?.outcome?.data)
  return {
    stepId: recordAddress(runId, step.id),
    tool,
    status: step.status,
    actionKind: payload?.action?.kind ?? null,
    category: categoryOfHead(payload?.action?.head),
    target,
    summary,
    ...(evidence ? { evidence } : {}),
    errorCode: payload?.outcome?.errorKind ?? null,
    resourceIds: (payload?.outcome?.resources ?? []).flatMap((r) =>
      typeof r.resourceId === 'string' && r.resourceId.trim() ? [r.resourceId] : [],
    ),
    lines: linesOf(payload?.outcome?.data),
    ...(task ? { task } : {}),
  }
}

/** 从工具动作载荷中提取后台任务状态（启动/运行中或已结束/已停止）。 */
function taskOf(
  tool: string,
  status: string,
  target: string | null,
  summary: string,
  args: Record<string, unknown> | undefined,
  data: unknown,
): CompactionAction['task'] {
  const d = data as { taskId?: unknown } | null | undefined
  const dataTaskId = typeof d?.taskId === 'string' && d.taskId.trim() ? d.taskId.trim() : null
  if (tool === 'background_command') {
    const argTaskId =
      typeof args?.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : null
    const id = dataTaskId ?? argTaskId
    if (!id) return null
    const settled = status === 'success' && (args?.stop === true || /已结束|已被停止/.test(summary))
    if (settled) return { id, state: 'settled' }
    return status === 'success' ? { id, state: 'active' } : null
  }
  if (!dataTaskId) return null
  if (/已结束|已被停止/.test(summary)) return { id: dataTaskId, state: 'settled' }
  const label =
    target && tool !== 'run_command'
      ? `${dataTaskId}（${tool} ${target}）`
      : `${dataTaskId}（${tool}）`
  return { id: dataTaskId, state: 'active', label }
}

/** 按行读取的结果带起止行号与总行数（`read_file`）；其余结果没有这三项。 */
function linesOf(data: unknown): { from: number; to: number; total: number } | null {
  const d = data as
    | { startLine?: unknown; endLine?: unknown; totalLines?: unknown }
    | null
    | undefined
  return typeof d?.startLine === 'number' &&
    typeof d.endLine === 'number' &&
    typeof d.totalLines === 'number'
    ? { from: d.startLine, to: d.endLine, total: d.totalLines }
    : null
}
