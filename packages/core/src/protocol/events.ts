/**
 * 流式事件协议：服务端到客户端的唯一实时通道。
 *
 * 设计约束：
 * 1. 桌面 WebView 与手机浏览器消费同一份事件流，不存在第二套协议。
 * 2. 事件按 `seq` 全序。客户端断线重连时携带 `lastSeq`，服务端补发缺口；
 *    移动端网络中断是常态，不能依赖重新获取全量数据来恢复。
 * 3. delta 类事件只携带增量，不携带累积文本。累积由客户端完成，以节省带宽（对手机端尤为重要）。
 * 4. 每个事件都能独立表明所属的 run / step，不依赖前序事件的隐含状态。
 */

import type { UiPreferences } from '../domain/appearance/preferences.ts'
import type { CanvasNodeState } from '../domain/canvas.ts'
import type { ConversationId, MessageId, RunId, StepId } from '../domain/ids.ts'
import type {
  Attachment,
  BackgroundCommand,
  CompactionManifest,
  CompactionStage,
  ContextBreakdown,
  ContextOmitted,
  ConversationSummary,
  FileChange,
  FollowUp,
  Goal,
  NodeState,
  PermissionMode,
  RunUsage,
  StopReason,
  TodoItem,
  ToolActionStatus,
  ToolOutcomeWire,
} from '../domain/model.ts'
import type { BrowserCapability, DesktopCapability } from './transport.ts'
import type { TransferReading } from './tunnel.ts'

export interface EventEnvelope<T extends AgentEvent = AgentEvent> {
  /** 本连接内全序单调递增，从 1 开始。 */
  seq: number
  /** 服务端发出时刻（epoch ms）。 */
  at: number
  /**
   * 事件所属的会话。缺省表示工作区级事件（如 git 状态），对所有客户端可见。
   *
   * 该字段必须随帧发出，不能只保存在服务端内存中。服务端用它过滤订阅；帧上不携带时，
   * 客户端只能假定收到的帧都属于已订阅的会话，而该假定在三处不成立：空订阅集被视为
   * 订阅全部、断线补发不过滤、`subscribe` 指令的往返窗口。任一处都会导致切换会话后显示上一个会话的内容。
   *
   * 事件体自带 `conversationId` 的只有 `conversation.updated` 与 `run.started` 两个，
   * 而混入其他会话的主要是 `text.delta` / `tool.*` / `run.finished` 等不带该字段的事件，
   * 因此归属只能放在信封上，而不是逐个事件补充字段。
   */
  conversationId?: ConversationId
  event: T
}

export type AgentEvent =
  // ── 会话 ──
  | ConversationCreatedEvent
  | ConversationArchivedEvent
  | ConversationDeletedEvent
  | ConversationUpdatedEvent
  | ConversationBusyEvent
  // ── run 生命周期 ──
  | RunStartedEvent
  | RunRequestEvent
  | { type: 'run.transfer'; runId: RunId; requestId: string; transfer: TransferReading | null }
  | RunRetryingEvent
  | RunFinishedEvent
  | RunErrorEvent
  // ── 模型输出 ──
  | TextDeltaEvent
  | ThinkingDeltaEvent
  /** 替换同一步骤的展示区间；空数组撤销预览。 */
  | ({ type: 'thinking.progress'; runId: RunId } & ThinkingProgress)
  | ThinkingInterruptedEvent
  | ToolGeneratingEvent
  // ── 工具 ──
  | ToolStartedEvent
  | ToolDeltaEvent
  | ToolFinishedEvent
  | ToolImagesUndeliveredEvent
  // ── 状态面板 ──
  | UsageEvent
  | ContextEvent
  | TodosEvent
  | GoalEvent
  | CompactionEvent
  // ── 工作区实时性 ──
  | FileChangedEvent
  | CanvasRunEvent
  | CanvasExportEvent
  | GitStateEvent
  | BrowserStateEvent
  | BrowserTabsEvent
  | PanelTabsEvent
  | DesktopStateEvent
  | DesktopTargetEvent
  | PersonalizationChangedEvent
  | PreferencesChangedEvent
  | PetsChangedEvent
  | ConfigChangedEvent
  | SupportChangedEvent
  | AnnouncementsChangedEvent
  // ── 多智能体 ──
  | TeamMemberEvent
  | TeamOutputEvent
  // ── 跟进消息 ──
  | QueueChangedEvent
  | MessageInjectedEvent
  // ── 后台命令 ──
  | CommandsChangedEvent

// ─────────────────────────────── 会话 ───────────────────────────────

/**
 * 服务端自行创建了一条会话。
 *
 * 工作区级事件：信封上不带 `conversationId`。若按会话过滤下发，只有已订阅该会话的客户端
 * 能收到，而本事件要解决的正是该会话尚未出现在列表中的问题。
 *
 * 负载是会话列表中的一行（`ConversationSummary`），客户端直接插入列表，无需重新请求列表。
 *
 * 创建会话后通知其他页面，发起页根据会话标识合并响应和事件。
 */
export interface ConversationCreatedEvent {
  type: 'conversation.created'
  conversation: ConversationSummary
}

/** 归档影响所有页面的会话列表。信封不带会话归属，只传此次实际归档的标识。 */
export interface ConversationArchivedEvent {
  type: 'conversation.archived'
  workspaceId: string
  conversationIds: ConversationId[]
}

/** 删除提交后通知全部页面，包含随主会话一并删除的子会话。 */
export interface ConversationDeletedEvent {
  type: 'conversation.deleted'
  workspaceId: string
  conversationIds: ConversationId[]
}

/**
 * 会话属性变更：模型、标题、权限模式、最近修改时间。
 *
 * 必须经事件总线广播，不能只返回给发起方：手机与桌面可能同时打开同一个会话，
 * 一端切换模型而另一端仍显示旧模型时，下一轮的实际用量与计价将与界面不一致。
 */
export interface ConversationUpdatedEvent {
  type: 'conversation.updated'
  conversationId: ConversationId
  /** 接口名。与 `model` 一同发出：两端显示的当前模型由接口与模型共同确定，而不是仅由模型确定。 */
  provider: string
  model: string
  title: string
  mode: PermissionMode
  /** 账本中的 `updated_at`，即侧栏中该会话行显示的时间。 */
  updatedAt: number
}

/**
 * 会话是否正在运行。
 *
 * 工作区级事件：信封上不带 `conversationId`，所有客户端都能收到。
 * run 生命周期的三个事件按订阅过滤，只有打开该会话的客户端能收到；而左栏需要为
 * 列表中的每个会话渲染状态，只能取得当前会话的 run 事件时，界面无法显示哪些会话正在运行。
 *
 * 本事件与 run 生命周期不构成两本账：两者都出自 `RunManager` 的占位与释放，
 * 这是判定会话是否在运行的唯一裁决点。不要在别处补发本事件。
 */
export interface ConversationBusyEvent {
  type: 'conversation.busy'
  conversationId: ConversationId
  busy: boolean
  /** 运行中主会话的最近一条用户输入摘要，不随回执改变。 */
  prompt?: string
  /** 仅顶层会话结束时附带。中断及轮次交接不产生结果。 */
  result?: ConversationResult
}

/** 提醒标题取最近一条用户输入摘要，不发送整条消息或轮次明细。 */
export interface ConversationResult {
  title: string
  outcome: 'done' | 'awaiting_user' | 'failed'
}

// ─────────────────────────────── 跟进消息 ───────────────────────────────

/**
 * 会话中排队的跟进消息。内容是完整快照，不是增量。
 *
 * 使用增量（入队 / 出队 / 状态变更）时，客户端需自行维护一份与服务端一致的队列，
 * 同时客户端还有乐观添加的本地卡片；服务端对重复的 clientRequestId 去重时，两份状态必然不一致。
 * 整体替换快照不存在该问题，且队列长度很小，无需节省这部分字节。
 *
 * 按会话过滤下发（与 `conversation.busy` 不同）：卡片只出现在当前打开的会话中。
 */
export interface QueueChangedEvent {
  type: 'queue.changed'
  conversationId: ConversationId
  queue: FollowUp[]
  /**
   * 本次变更中离开队列、作为新一轮开头发出的条目：一轮收尾时取出的队首，或空闲时点击「发送」的条目。
   *
   * 客户端在移除卡片的同一次处理中把它显示到会话流。只由 `run.started` 显示时，两者之间隔着服务端的
   * 准备阶段：卡片已消失而消息尚未出现，输入框变矮使正文先下移，消息出现后再上移。
   */
  started?: FollowUp
}

/**
 * 一条跟进消息已注入当前轮次。
 *
 * `stepId` 指向 `steps` 中 `kind='user'` 的行，必须携带，理由与
 * `ThinkingDeltaEvent.stepId` 相同：由客户端自行生成 id 时，实时插入的气泡
 * 与刷新后按 step 重建的气泡会成为两条记录。
 *
 * 客户端收到本事件时须同时移除队列中对应的卡片；队列的权威仍是 `queue.changed`，
 * 本事件只负责会话流中的这一条消息。
 */
export interface MessageInjectedEvent {
  type: 'message.injected'
  runId: RunId
  stepId: StepId
  /** 队列条目的 id，客户端据此移除对应的卡片。 */
  followUpId: string
  content: string
  attachments?: Attachment[]
  /**
   * 同 `Message.origin`：消息的投递者，缺失表示用户本人。
   *
   * 界面据此决定将该帧渲染为回执条目还是用户气泡。必须与落库一侧取值相同
   * （step 的 `payload.origin`），否则实时渲染为气泡、刷新后又变为回执条目。
   */
  origin?: 'subagent' | 'workflow' | 'command'
}

// ─────────────────────────────── 后台命令 ───────────────────────────────

/**
 * 会话中正在后台运行的命令。内容是完整快照，理由同 `QueueChangedEvent`。
 *
 * 按会话过滤下发：只在打开该会话的客户端显示。快照的另一个来源是
 * `GET /api/conversations/:id/queue`，两者读取服务端同一张任务表。
 */
export interface CommandsChangedEvent {
  type: 'commands.changed'
  conversationId: ConversationId
  commands: BackgroundCommand[]
}

// ─────────────────────────────── run 生命周期 ───────────────────────────────

export interface RunStartedEvent {
  type: 'run.started'
  runId: RunId
  conversationId: ConversationId
  model: string
  userMessageId: MessageId | null
  /** 发起本轮的消息标识，客户端据此核对本地气泡或尚未确认的队列卡片。 */
  clientRequestId?: string
  /**
   * 本轮的开始时刻（服务端时钟，毫秒），与 `runs.created_at` 相同。
   *
   * 取服务端接受这条消息的时刻，早于本事件发出：其间还有同步云端价格、装配工具、扫描技能与运行环境等准备步骤。
   * 界面的耗时从此处起算，不得改用收到本事件的时刻，否则准备阶段的等待不计入耗时。
   * 客户端须先按握手时的时差换算为本机时刻（`HelloOkFrame.serverTime`），再与本机时钟比较。
   */
  startedAt: number
  /**
   * 本轮回答的用户消息正文。服务端自行发起的轮次依靠它渲染用户气泡。
   *
   * 用户在界面上按回车时，气泡由客户端乐观插入；而目标自动继续、定时触发、
   * 跟进消息单独发起这三条路径没有客户端动作，正文只存在于服务端刚写入 `messages`
   * 表的行中。缺少该字段时，这几轮在界面上只有模型的回答而没有用户气泡，
   * 需刷新页面后界面才显示该消息，而账本中该消息一直存在。
   *
   * 客户端按 `clientRequestId` 将本地条目替换为账本中的真实 id；没有对应条目时补充一条。
   *
   * `origin` 同 `Message.origin`：消息的投递者，缺失表示用户本人。界面据此决定将该帧
   * 渲染为回执条目还是用户气泡。必须与落库一侧取值相同（`messages.origin`），
   * 否则实时渲染为气泡、刷新后又变为回执条目。
   */
  userMessage: {
    content: string
    attachments?: Attachment[]
    origin?: 'subagent' | 'workflow' | 'command'
  } | null
}

export interface RunFinishedEvent {
  type: 'run.finished'
  runId: RunId
  status: 'done' | 'failed' | 'interrupted'
  /** 始终非空：不存在未给出原因的结束。 */
  stopReason: StopReason
  /** 停止的具体依据。`no_progress` 时记录重复的内容；其余终态不带该字段。 */
  stopDetail?: string
  usage: RunUsage
  /**
   * 本 run 累计的文件变更汇总，供「N 个文件已更改 +x -y」一栏展示。
   *
   * 本事件不含步数与耗时，不要添加。步数在本事件上指循环轮次，而 `Run.stepCount` 指
   * steps 表中的行数，同名不同义；耗时由客户端按自身计时计算（从收到 `run.started`
   * 到收到本事件的间隔），因为用户关心的是等待时长。两个字段均无消费者。
   */
  fileChanges: FileChange[]
}

/**
 * 本轮出错。不保证存在对应的 `run.finished`。
 *
 * 以下四种情况在本轮开始之前即被拒绝：会话已有任务在运行、未找到会话的项目目录、
 * 三处均未取得模型、装配 adapter 时抛出异常（未配置 key、档案解析失败）。它们发生在
 * run 建立之前：`runId` 为空串，账本中也没有本轮的 run 行，因此不会再有 `run.finished`。
 *
 * 这几种情况的终态是 `conversation.busy: false`，由服务端释放会话占位时发出。
 * 客户端不要依据本事件清除「运行中」状态：忙闲的裁决点只有占位与释放一处，
 * 在此处增加判断即形成第二本账。唯一不附带忙闲事件的是「会话已有任务在运行」：
 * 占位属于另一轮，该会话此时确实仍在运行，清除状态是错误的。
 */
export interface RunErrorEvent {
  type: 'run.error'
  /** 本轮开始之前被拒绝时为空串：此时 run 尚不存在。 */
  runId: RunId
  /** 归类后的错误码，前端据此决定提示内容（如配置 key、充值、更换模型）。 */
  code: ErrorCode
  message: string
  detail?: Record<string, unknown>
}

/**
 * 本次 provider 请求所处的阶段。
 *
 * `sent` 表示已调用底层 fetch（不表示对端已接收），`headers` 表示响应头已到达而模型尚未输出。
 * 两个阶段各发一次，携带同一个 `requestId`，界面据此把「正在重连」依次替换为「正在请求」
 * 与「等待响应」。缺少本事件时，退避结束到首段内容之间没有任何事件，
 * 界面只能停留在上一阶段的状态文字上。
 *
 * `attempt` 是本次故障链内的重发序号（首发为 0），与 `run.retrying` 共用同一份预算；
 * 它不是 `provider_requests.retry_index`：该列按 turn 重新计数，跨自动继续的轮次会清零。
 */
export interface RunRequestEvent {
  type: 'run.request'
  /** 首次请求时提示本轮未能恢复的历史技能，不阻止用户继续对话。 */
  skillNotice?: string
  runId: RunId
  /** `provider_requests` 中对应行的 id；刷新快照与实时事件据此对应到同一次请求。 */
  requestId: string
  phase: 'sent' | 'headers'
  attempt: number
  /** 重发上限。真源是 `RESEND_LIMIT`，界面不硬编码该值。 */
  max: number
  /** 本次请求是等待服务恢复期间的重发：`attempt` 与 `max` 按 `RECOVERY_WAITS_MS` 计数。 */
  recovery?: true
  /**
   * 该阶段的观察时刻。`headers` 取传输层记录的响应头到达时刻，不取事件产生时刻；
   * 两者之差即首包等待的毫秒数。
   */
  at: number
}

/**
 * 流中断后正在重发。
 *
 * 两种形式都发出本事件（判据在 `agent/loop/attempt.ts` 的尝试循环中）：正文未显示时，
 * 原样重发同一份字节；正文已显示时，将其作为上一条消息加入 transcript，携带当前上下文重发。
 * 界面据此将阶段字段显示为「等待重试，N 秒后」；否则界面显示的是失败请求遗留的
 * 部分思考与「正在思考…」，而模型此时没有任何输出。
 *
 * 不设配对的「重发结束」事件。下一次 `run.request` 即结束信号，
 * 再发一条事件等于在两处表达同一事实，两处必然不一致。
 */
export interface RunRetryingEvent {
  type: 'run.retrying'
  runId: RunId
  /** 失败请求在 `provider_requests` 中的行 id。 */
  requestId: string
  /** 重发序号，从 1 开始。 */
  attempt: number
  /** 重发上限。真源是 `RESEND_LIMIT`，界面不硬编码该值。 */
  max: number
  /**
   * 重发已用尽，正在等待服务恢复：`attempt` 与 `max` 按 `RECOVERY_WAITS_MS` 计数，`backoffMs` 是最长等待，
   * 同一端点与模型上其他请求成功时提前重发。
   */
  recovery?: true
  /** 上次失败的分类说明，与请求诊断中的首个 cause 相同；旧服务端可省略。 */
  reason?: string
  /** 本次等待时长。0 表示立即重发，不进入倒计时。 */
  backoffMs: number
  /** 等待开始的时刻。倒计时截止点为 `at + backoffMs`，客户端不使用本地当前时刻计算。 */
  at: number
}

/**
 * 思考所属的请求失败，且失败时尚未输出正文。账本中这些 step 已写为 failure。
 *
 * 在重发之前与本轮以失败结束之前发出；已输出正文时不发出，该段思考随正文保留。
 * 前端保留这些思考并标注已中断：不标注时，重发生成的内容紧接其后，与被中断的思考无法区分；
 * 删除时，已显示的内容随之消失。ID 由产生这些 step 的 AgentLoop 给出，前端不按「末尾几条」推测。
 */
export interface ThinkingInterruptedEvent {
  type: 'thinking.interrupted'
  runId: RunId
  stepIds: StepId[]
}

export type ErrorCode =
  | 'no_api_key'
  | 'auth_failed'
  | 'rate_limited'
  | 'insufficient_quota'
  | 'context_overflow'
  | 'model_not_found'
  /**
   * 尚未配置任何模型：本轮显式指定、会话当前、配置默认三处均未取得模型。
   *
   * 与 `model_not_found` 区分：后者表示指定的模型在上游不存在，本码表示未配置任何模型，
   * 修复方式不同（前者修改模型名，后者在设置中选择接口与模型）。始终不可重发。
   */
  | 'no_model'
  /**
   * 请求或配置不合法：上游明确拒绝了本次请求（4xx 参数错误、网关按字节数拒收），或本地在发出请求之前
   * 判定配置不合法（缺少 Base URL、自动压缩比例不合法）。
   *
   * 与 `provider_unavailable` 的区别在于同一份字节重发后是否可能得到不同结果：
   * 本码始终不会，因此不在 `agent` 的重发表中。
   */
  | 'invalid_request'
  /**
   * 云端网关拒绝了请求中的技能标记：未获得技能包的使用权益（`skill_not_granted`）、标记无效（`skill_marker_invalid`）、
   * 替换技能内容后请求体超过上限（`skill_content_too_large`）。正文是网关的说明。
   *
   * 不要归入 `auth_failed`：设备密钥有效，检查密钥不能解决。也不要归入 `invalid_request`：400 的该码会使 `agent` 按
   * 「接口拒绝图片」移除图片后重发。同一份请求重发得到同一个拒绝，不在重发表中。
   */
  | 'skill_rejected'
  | 'provider_unavailable'
  | 'network_error'
  | 'tool_execution_failed'
  | 'workspace_unavailable'
  | 'internal_error'

// ─────────────────────────────── 模型输出 ───────────────────────────────

export interface TextDeltaEvent {
  type: 'text.delta'
  runId: RunId
  stepId: StepId
  /** 仅含增量。 */
  delta: string
  /** 该段内容到达本地的时刻，与写入 `provider_requests.last_content_at` 的值相同。 */
  at: number
}

/** 工具参数正在生成。它还不是可执行的调用，不创建工具步骤，也不写入模型历史。 */
export interface ToolGeneratingEvent {
  type: 'tool.generating'
  runId: RunId
  /** 该段内容到达本地的时刻，与写入 `provider_requests.last_content_at` 的值相同。 */
  at: number
}

/**
 * 思考增量。与 `text.delta` 结构相同，`stepId` 指向 `steps` 中 `kind='thinking'` 的行。
 *
 * `stepId` 不是可选字段。缺少它时客户端只能自行生成 id，实时条目的 id 与刷新后按 step
 * 重放得到的 id 永不相等，同一段思考在两条路径下成为两条记录。
 */
export interface ThinkingDeltaEvent {
  type: 'thinking.delta'
  runId: RunId
  stepId: StepId
  delta: string
  /** 部分 provider 只返回摘要级思考。 */
  redacted: boolean
  /** 该段内容到达本地的时刻，与写入 `provider_requests.last_content_at` 的值相同。 */
  at: number
}

/** 仅用于显示。区间按同一思考步骤原文的 UTF-16 下标计算，右端不包含在内。 */
export interface ThinkingProgress {
  stepId: StepId
  length: number
  ranges: [number, number][]
}

// ─────────────────────────────── 工具 ───────────────────────────────

export interface ToolStartedEvent {
  type: 'tool.started'
  runId: RunId
  stepId: StepId
  toolCallId: string
  toolName: string
  /** 同一 provider 响应中的调用共用该值。 */
  batchId: string
  callIndex: number
  /** index 相同表示属于同一批并行执行的调用。 */
  waveIndex: number
  args: Record<string, unknown>
  /**
   * 工具行的标题来源。普通工具由注册表解析，协议内的客户端工具由适配器提供。
   * 仅记录已确认的调用，不按模型生成的工具名推断。
   */
  action: ActionDescriptor
}

export interface ActionDescriptor {
  /** 适配器已按协议回传结果。步骤仅供展示与计时，不能再组装为普通工具消息。 */
  providerManaged?: true
  /** 由 `verb` 查 `VERB_KINDS` 得出，决定展开内容的分支与上下文压缩的「涉及的文件」。 */
  kind: ActionKind
  /** 工具类目的开头（`TOOL_CATEGORY_HEADS`）。随调用写入：插件卸载、MCP 服务删除后历史记录仍能显示。 */
  head: string
  /** 本次调用位于同批首次电脑或网页控制之前。仅用于延续操作阶段，不代表控制已开始。 */
  precedesControl?: true
  /** 动词，取自 `VERB_KINDS`。 */
  verb: string
  /** 显示的对象：动词直接作用的对象。没有时为 null；执行后确定的名称见结果的 `subject`。 */
  object: string | null
  /** 可稳定归属的单一目标，如文件路径，用于权限范围与并行冲突判定。可以是不透明的编号，不要直接显示。 */
  target: string | null
}

/**
 * 一次工具调用面向用户表达的唯一动作语义，共七个取值。
 *
 * `run` 与 `call` 的分界是本机执行还是跨进程 / 跨网络调用：`run_command` 直接在
 * 用户本机执行，属于 `run`；MCP server 与插件提供的工具是外部进程提供的能力，
 * 一律属于 `call`：其行为不由本机决定，界面上也不应称为「运行」。
 *
 * 该维度只表达执行了什么动作，不表达所属领域。不要加入 `search / fetch / plan / delegate`
 * 等取值：它们都是领域而非动作（搜索属于查询，fetch 属于读取，plan 属于创建或编辑，
 * delegate 属于运行）；加入后 `plan` 与对象「计划」会组合出「规划计划」这类动宾同义重复。
 * 领域由另一个维度（工具分类）表达。
 *
 * 不设「未知 / 其他」取值。普通工具必须已注册，协议内的客户端工具也必须明确声明动作。
 *
 * 这些值会写入磁盘（`steps.payload.action.kind`），因此修改该联合类型不只是修改类型别名：
 * 删除、改名，或把某类工具改归到其他取值时，必须在同一次改动中附带数据迁移
 * （示例为迁移 16，`store/migrations/016-action-kind-six.ts`）。缺少迁移时不会报错，而是回放历史会话时
 * 卡片标题无法取得动词，界面直接显示 `undefined`。
 */
export type ActionKind = 'query' | 'read' | 'write' | 'edit' | 'delete' | 'run' | 'call'

/** 长时间运行工具的中间输出（shell stdout、下载进度、子 agent 的输出流）。 */
export interface ToolDeltaEvent {
  type: 'tool.delta'
  runId: RunId
  stepId: StepId
  channel: 'stdout' | 'stderr' | 'progress'
  delta: string
}

export interface ToolFinishedEvent {
  type: 'tool.finished'
  runId: RunId
  stepId: StepId
  toolCallId: string
  status: ToolActionStatus
  outcome: ToolOutcomeWire
  durationMs: number
}

/**
 * 图片未送达提示与关联的工具记录。只有用户附件时 stepIds 为空，提示仍由对应的执行记录还原。
 */
export interface ToolImagesUndeliveredEvent {
  type: 'tool.images_undelivered'
  runId: RunId
  noticeId: StepId
  message: string
  stepIds: StepId[]
}

// ─────────────────────────────── 状态面板 ───────────────────────────────

export interface UsageEvent {
  type: 'usage'
  /** 已结束轮次的迟报，只更新对应的收尾读数。 */
  settlement?: true
  runId: RunId
  usage: RunUsage
}

export interface ContextEvent {
  type: 'context'
  runId: RunId
  tokens: number
  limit: number
  /** 保留一位小数。1M 窗口下取整会把 2139 显示为 0%，因此小数位不能省略。 */
  percent: number
  /**
   * 该总数是实测值、由最近真实值向前投影的值，还是纯本地估算。
   *
   * 必须显式标明。`actual` 是当前请求回执中的值，`projected` 是最近真实值加本地增量，
   * `estimated` 是纯字符上界。不要改用 `max(全量估算, provider 真值)`：
   * 两个数的计量方式不同，锚点失效时显示值会无故回到字符上界。
   */
  source: 'actual' | 'projected' | 'estimated'
  /**
   * 超过该值时，下一次发送前会执行一次压缩。
   *
   * 读数条上渲染该刻度，使压缩的触发点可见；缺少刻度时，用户只能根据压缩卡的出现
   * 反推触发点。
   */
  compactAt: number
  /** 分组占用，供上下文面板渲染堆叠条。 */
  breakdown: ContextBreakdown
  /** 未发送给模型的原文部分。 */
  omitted: ContextOmitted
}

export interface TodosEvent {
  type: 'todos'
  runId: RunId
  todos: TodoItem[]
}

/** 会话级目标快照。所属会话由信封上的 conversationId 指定，删除后没有目标时为 null。 */
export interface GoalEvent {
  type: 'goal'
  goal: Goal | null
}

/**
 * 一次压缩的进度与结果。
 *
 * 四个 phase 不能合并为三个。`skipped`（没有可压缩的内容）与 `failed`（压缩失败）
 * 对用户含义不同：前者无需任何操作，后者表示上下文仍然已满、下一轮很可能
 * 直接报错。合并后界面只能一律显示为失败。
 *
 * 被中断的压缩由 run 收尾，正在进行的记录随之标记为停止。
 */
export interface CompactionEvent {
  type: 'compaction'
  runId: RunId
  stepSeq: number
  phase: 'started' | 'done' | 'skipped' | 'failed'
  /** 运行中重复发送 started，更新同一个 step 的真实处理阶段。 */
  stage?: CompactionStage
  manifest?: CompactionManifest
  /** `phase='done'` 专有：摘要线随之前移（true），或只收纳了工具正文（false）。 */
  summarized?: boolean
  reasonCode?: string
  /** 失败详情，与压缩步骤保存的脱敏原文一致。 */
  message?: string
}

// ─────────────────────────────── 工作区实时性 ───────────────────────────────

/**
 * 文件变更广播，是实时预览的基础：agent 修改文件后，桌面与手机同时可见。
 * 有可靠明细时按路径去重；执行类工具只能确定文件快照可能已改变时，`changes` 为空，
 * 消费方仍须使文件视图失效，但不能据此编造增删统计。
 */
export interface FileChangedEvent {
  type: 'file.changed'
  /** 画布写入的定位信息，不计入本轮文件变更。 */
  canvas?: { workspaceId?: string; path: string; revision?: string }
  changes: FileChange[]
  /** 所属的 run；外部编辑器修改的文件为 null。 */
  runId: RunId | null
}

/**
 * 画布上一张生成卡的运行状态。工作区级事件，信封上不带 `conversationId`。
 *
 * 与 `file.changed` 分开发送：后者表示磁盘内容已变化，本事件表示生成卡的状态。生成图像失败时
 * 不写入任何文件，只有 `file.changed` 时界面无法得知失败，卡片会一直停留在生成中。
 */
export interface CanvasRunEvent {
  type: 'canvas.run'
  /** 同一次生成或取回的身份，随卡片移动而保留，不是远端任务号。 */
  runId?: string
  /** 画布所在的项目。同时打开多个项目时据此丢弃其他项目的事件，与 `git.state` 相同。 */
  workspaceId: string
  /** 画布文件的工作区相对路径（正斜杠）。 */
  path: string
  nodeId: string
  state: 'running' | 'done' | 'failed'
  /** 进度取自同一条运行记录，不需重新读取整个画布。 */
  progress?: Extract<CanvasNodeState, { state: 'running' }>
  /** 本次生成已回报费用，运行面板应重新查询账本。 */
  usageChanged?: true
  /** `failed` 时的错误原文。 */
  message?: string
}

/**
 * 大模型请求界面导出一条时间线。工作区级事件，信封上不带 `conversationId`。
 *
 * 编码只在界面进行（`renderTimeline`）：只有发起会话在前台时打开画布，其他会话的导出在后台执行；
 * 服务端以该时间线的导出会话完成作为结果（`CanvasExports.requestExport`）。
 */
export interface CanvasExportEvent {
  type: 'canvas.export'
  workspaceId: string
  /** 请求导出的顶层会话，不改变工作区级事件的分发范围。 */
  ownerConversationId?: string
  /** 画布文件的工作区相对路径（正斜杠）。 */
  path: string
  /** 时间线节点的 id。 */
  nodeId: string
}

/**
 * 个性化已保存或恢复为默认。
 *
 * 工作区级事件：信封上不带 `conversationId`，所有客户端都能收到。个性化是本机级数据，
 * 设置页与 `personalize` 工具都会修改它；各屏幕据此重新读取，修改无需刷新即生效。
 * 不携带内容：各屏幕读取时按自己的端点生成图片直链，内容随事件下发时各端仍需再次获取图片。
 */
export interface PersonalizationChangedEvent {
  type: 'personalization.changed'
}

/**
 * 界面偏好已保存。工作区级事件，所有客户端都能收到。
 * 携带保存后的完整内容：内容很小且不含密钥，各屏幕直接应用，不再读取一次（经远程隧道时一次往返约 0.5–2 秒）。
 */
export interface PreferencesChangedEvent {
  type: 'preferences.changed'
  preferences: UiPreferences
}

/** 宠物库中的一只宠物已保存或删除。理由同 `PersonalizationChangedEvent`。 */
export interface PetsChangedEvent {
  type: 'pets.changed'
  id: string
  removed: boolean
}

/**
 * 配置已写入磁盘。工作区级事件，所有客户端都能收到。
 *
 * 设置页保存、云端登录与退出、云端型号清单同步都会写入配置；各屏幕据此重新读取模型目录。
 * 不携带内容：配置含密钥，各屏幕经已有的读取接口取得脱敏后的结果。
 */
export interface ConfigChangedEvent {
  type: 'config.changed'
}

/**
 * 本账号的客服对话可能已变化：云端推送了新消息，或隧道重新连上（断开期间的消息没有推送）。本机级事件，所有客户端都能收到。
 * 不携带内容：各屏幕经 `/api/cloud/state`（未读数）与 `/api/cloud/support`（对话）重新读取。
 */
export interface SupportChangedEvent {
  type: 'support.changed'
}

/**
 * 云端的公告可能已变化：已发布、修改、撤回或删除，或隧道重新连上（断开期间的变化没有推送）。本机级事件，所有客户端都能收到。
 * 不携带内容：各屏幕经 `/api/cloud/announcements` 重新读取。
 */
export interface AnnouncementsChangedEvent {
  type: 'announcements.changed'
}

export interface GitStateEvent {
  type: 'git.state'
  /**
   * 该状态所属的项目。
   *
   * 不能省略。git 状态是工作区级事件，经全局广播（`bus.visibleTo` 对不属于任何会话的
   * 事件一律放行）。同时打开多个项目时，若不带该字段，B 项目的分支会显示在
   * 正在查看 A 项目的界面上，且该值看起来完全合理，难以察觉。
   */
  workspaceId: string
  /**
   * 当前分支名，是本事件唯一的状态字段。
   *
   * 不要添加改动数、暂存数、领先 / 落后数：它们没有消费者。界面上唯一使用 git 状态的
   * 是输入框上方的分支标签。会话修改了哪些文件由 step 账本的 `fileChanges` 回答，
   * 不经由本事件。
   */
  branch: string
}

/**
 * 内置浏览器能力已变化。进程级事件，信封上不带 `conversationId`。
 *
 * 握手只报告一次，而原生宿主在应用启动后才建立连接：只有握手中的能力时，
 * 界面要等到下一次重连才能显示浏览器入口。本事件与握手中的 `capabilities.browser`
 * 是同一份投影，客户端原地替换。
 */
export interface BrowserStateEvent {
  type: 'browser.state'
  browser: BrowserCapability
}

/**
 * 内置浏览器中列入页签条的页面的完整清单。进程级事件，信封上不带 `conversationId`。
 *
 * 供桌面外壳以外的客户端显示页签并远程查看（`/browser/view`）：页面由电脑上的宿主持有，这些客户端无法读取宿主的推送。
 * 握手后、宿主连接或断开时、页面新建、关闭、导航与标题变化时发送；宿主未连接时为空数组。桌面外壳的界面读取宿主的推送，
 * 不使用本事件。
 */
export interface BrowserTabsEvent {
  type: 'browser.tabs'
  tabs: BrowserTabView[]
}

/** 握手后只同步变动的页签。其余页签可能仍在本地等待提交，不能从清单缺项推断它们已关闭。 */
export type PanelTabsEvent = { type: 'panel.tabs' } & (
  | { opened: SharedPanelTab }
  | { closed: Pick<SharedPanelTab, 'workspaceId' | 'conversationId' | 'id'> }
)

/** 共享页签。按会话内的打开顺序排列；`id` 由类型与对象确定（`sharedPanelTabId`），同一对象只有一页。 */
export type SharedPanelTab = {
  id: string
  workspaceId: string
  conversationId: string
  /** 页签标题，打开时确定，此后不变。 */
  title: string
} & ({ kind: 'canvas' | 'file'; path: string } | { kind: 'plugin'; workbench: string })

/**
 * 共享页签的 id：画布与文件预览为 `<类型>-<文件路径>`，工作台为 `plugin-<插件 id>/<工作台 id>`。
 * 客户端与服务端使用同一规则：打开同一对象得到同一 id，客户端先显示的页与服务端随后推送的页是同一页。
 */
export function sharedPanelTabId(
  tab: { kind: 'canvas' | 'file'; path: string } | { kind: 'plugin'; workbench: string },
): string {
  return tab.kind === 'plugin' ? `plugin-${tab.workbench}` : `${tab.kind}-${tab.path}`
}

/** `browser.tabs` 中的一个页面。 */
export interface BrowserTabView {
  /** 手动打开和模型创建的页面均只在所属会话中列出。 */
  conversationId?: string
  tabId: string
  url: string
  title: string
  /** 页面所属的工作区，创建时确定。 */
  workspaceId: string
}

/**
 * 电脑控制能力已变化。进程级事件，信封上不带 `conversationId`。
 *
 * 理由与 `browser.state` 相同：桌面宿主在应用启动后才建立连接，授权与 worker 状态
 * 之后还会变化。本事件与握手中的 `capabilities.desktop` 是同一份投影。
 */
export interface DesktopStateEvent {
  type: 'desktop.state'
  desktop: DesktopCapability
}

/**
 * 在途桌面请求的目标快照，按请求发出顺序全局广播。每条窗口请求结束即移除，不等待窗口释放。
 * 界面只显示当前会话的目标；空数组表示没有在途窗口请求。
 */
export interface DesktopTargetEvent {
  type: 'desktop.target'
  targets: {
    conversationId: string
    app: string
    /** 宿主是否已确认本次请求占用前台。不同请求之间不沿用。 */
    foreground: boolean
  }[]
}

// ─────────────────────────────── 多智能体 ───────────────────────────────

/**
 * 单次派发任务卡上唯一子节点的 id。
 *
 * 一次 `subagent` 调用即一张只有一个节点的图，与编排共用下方的事件通道，
 * 而该通道按节点 id 定位卡片中的节点，因此两侧必须使用同一个值。
 *
 * 该 id 不显示在界面上：界面上该节点显示的是执行者名称。
 */
export const SUBAGENT_NODE_ID = 'child'

/**
 * 派发任务卡上一个节点的状态已变化。与写入 step payload `nodes` 的是同一份 `NodeState`：
 * 流式期间读取本事件，刷新后读取落库的数据，两者结构相同。
 */
export interface TeamMemberEvent {
  type: 'team.member'
  runId: RunId
  /** 所属卡片：该次派发调用的 step id。一条会话中可能有多张图卡。 */
  stepId: string
  nodeId: string
  state: NodeState
}

/**
 * 外部 CLI 节点的中间输出。
 *
 * 仅外部 CLI 节点发出本事件：内置子 agent 的过程保留在其子会话中，打开节点即可查看；
 * 外部 CLI 是本机的另一个进程，执行完毕前的输出若不发出，界面无从查看。
 *
 * 与 `tool.delta` 分开，是因为多了一个维度：一张图中可以有多个 CLI 节点同时运行，
 * 混入同一个 `stepId` 的缓冲后无法区分各段输出所属的节点。
 *
 * 不落库：流式期间读取本事件，刷新后读取落库的逐节点产出。
 */
export interface TeamOutputEvent {
  type: 'team.output'
  runId: RunId
  /** 所属的图卡。 */
  stepId: string
  /** 所属的节点。 */
  nodeId: string
  /**
   * stdout 与 stderr 合并为一条流，不作区分：观察进程执行时二者本身即交错输出，
   * 分开需要多一份状态或一个无人读取的字段。执行失败的诊断另有来源：
   * 节点终态中的 `error` 包含 stderr 的末尾部分。
   */
  delta: string
}
