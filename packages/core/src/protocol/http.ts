/**
 * HTTP 响应契约。
 *
 * 此处只放服务端与前端共同依赖的响应结构。服务端有超过 100 个 `json(...)`，绝大多数只有一个
 * 消费者，结构写在处理函数中即可。移入此处的判据只有一条：同一个响应的结构已在两处以上分别定义。
 * 两个用量响应即属此类：服务端、设置页、运行面板各有一份，三份互不校验，修改一个字段名时
 * 另外两份不会报类型错误。
 *
 * 放在 core 的原因：依赖只能指向底层，而 `apps/web` 只依赖 `@qywork/core`。放在 `store` 或 `server`
 * 中前端无法引用，只能复制定义。放在此处后，写入方（store）、发送方（server）、渲染方（web）
 * 使用同一份定义。
 */

import type { ConversationId, MessageId, ProviderRequestId, RunId } from '../domain/ids.ts'
import type { CloudMediaPricing, MediaOutput, MediaUnit } from '../domain/media.ts'
import type {
  ContextBreakdown,
  ContextGroup,
  ContextOmitted,
  Currency,
  FileChange,
  Message,
  ProviderRequestContentKind,
  ProviderRequestStatus,
  Run,
  Step,
  TodoItem,
  UsageBucket,
  UsageLedgerRow,
  UsageTotals,
  WirePrefixComparison,
} from '../domain/model.ts'
import type { CacheMissAttribution } from '../domain/monitor/cache-miss.ts'
import type { RechargeTier } from '../domain/recharge/recharge.ts'
import type { SubagentKind } from '../domain/workflow.ts'
import type { LogLevel } from '../log.ts'
import type { ThinkingProgress } from './events.ts'
import type { TransferReading } from './tunnel.ts'

/**
 * `POST /api/client-log`：界面上报的运行记录，写入电脑端的运行日志。
 * 远程打开的界面在手机上运行，加载失败、断线与慢请求只有界面自己能观察到。
 */
export interface ClientLogEntry {
  /** 界面一侧的毫秒时间戳；记录可能在恢复连接之后才送达。 */
  at: number
  level: LogLevel
  message: string
  fields?: Record<string, string | number | boolean | null>
}

export interface ClientLogRequest {
  /** 界面所在的端：`desktop` 或 `mobile`（与事件流握手的 `origin` 相同）。 */
  origin: string
  /** 界面是否嵌入在云端网页中，即经云端远程打开。 */
  embedded: boolean
  entries: ClientLogEntry[]
}

/** 一次上报的条数上限，界面按它分批，服务端拒绝超出的请求。 */
export const CLIENT_LOG_MAX_ENTRIES = 20

/**
 * 插件工作台页面（`/plugin-ui/*`）的沙箱标志。服务端写入响应头 `Content-Security-Policy: sandbox`，
 * 界面写入 iframe 的 `sandbox` 属性。不含 `allow-same-origin`：页面取得不透明源。
 *
 * 两处都需要：响应头在该地址被直接打开时生效；iframe 属性在框架内导航到不带该响应头的文档之后仍然生效，
 * 只有响应头时，导航后的文档按其自身的源运行。
 */
export const PLUGIN_UI_SANDBOX =
  'allow-scripts allow-forms allow-popups allow-modals allow-downloads'

/**
 * `GET /api/conversations/:id/history`：会话流中一页完整轮次。
 *
 * 一页以用户消息为边界：`messages` 是选中的用户消息，`runs` 与 `steps` 是它们名下的
 * 完整记录（助手回复与工具记录都在 steps 中），因此翻页不会把一轮工具调用从中间截断。
 * `nextCursor` 是下一页的排他上界；null 表示已到最早一页。
 *
 * `todos` 不构成独立的第二份状态，只是服务端由同一批 steps 记录投影出的当前快照。
 * 它必须随首屏一并返回：最新一次 `write_todos` 可能早于当前页，前端不能为查找它
 * 而加载全部历史。
 */
/** 一条用户输入在会话索引中的条目。 */
export interface ConversationTurnRef {
  /** 发起轮次的输入为消息 id，运行中途追加的输入为 step id；与界面会话流中该条目的 id 相同。 */
  id: string
  /** 正文的开头；正文为空时为附件名。 */
  text: string
  /** 该输入之后、下一条用户输入之前第一段回复正文的开头；没有回复时为空串。 */
  reply: string
}

export interface ConversationHistoryPage {
  messages: Message[]
  runs: Run[]
  steps: Step[]
  todos: TodoItem[]
  /**
   * 本页引用的工作流在本页之前的派发和审查步骤，按执行顺序排列。
   * 只用于折叠任务图，不在本页显示额外的审查行。
   */
  workflowStarts: Step[]
  /**
   * 早于本页的全部用户输入，按时间升序，不含回执；本页已是最早一页时为空。
   * 与 `todos` 相同，是同一账本的投影：会话索引列出整条会话的用户输入，前端不能为此加载全部历史。
   */
  earlierTurns: ConversationTurnRef[]
  nextCursor: MessageId | null
}

export interface ConversationHistoryPageResponse extends ConversationHistoryPage {
  /** 由本页的原生思考条目派生，不随历史返回签名或密文。 */
  thinkingProgress?: ThinkingProgress[]
  /**
   * 会话当前正在运行的轮次与请求。
   *
   * 落库账本无法回答当前请求处于哪一阶段，而事件环容量有限，长时间断线后无法补发，
   * 因此刷新只能从此处恢复。该字段由服务端从 RunManager 的当前 run 与同一份请求账本
   * 实时读取，不是第二份状态：每个字段都能在 `provider_requests` 的对应行中找到来源。
   */
  live: ConversationLiveSnapshot
}

/** 会话运行状态的只读快照。没有运行中的轮次时 `runId` 为 null，序号照常携带。 */
export interface ConversationLiveSnapshot {
  runId: string | null
  /**
   * 生成快照时事件总线的序号。
   *
   * 客户端据此判定先后：序号更大的实时事件比快照新，不得被快照覆盖；
   * 序号不大于该值的迟到事件已包含在快照中，直接丢弃。「没有运行中的轮次」同样按序号裁决：
   * 历史请求在途期间新一轮开始时，该快照比已收到的 `run.started` 旧。
   */
  seq: number
  /** 本轮最近一次主请求；尚未登记任何请求时为 null。 */
  request: LiveRequestSnapshot | null
}

/** 最近一次主请求（`purpose='turn'`）在账本中的记录。 */
export interface LiveRequestSnapshot {
  requestId: string
  /** 仅在云端进度可用且尚未收到内容时提供。 */
  transfer?: TransferReading
  /** 本次故障链内的重发序号，首发为 0。与 `run.request` 口径相同。 */
  attempt: number
  max: number
  /** 正处于等待服务恢复阶段，与 `run.retrying` / `run.request` 的 `recovery` 相同。 */
  recovering: boolean
  /** 上次失败的分类说明，从同一故障链的请求诊断恢复。 */
  retryReason?: string | null
  status: ProviderRequestStatus
  sentAt: number | null
  headersAt: number | null
  waitingSince: number | null
  /** 已累计至最后一段内容，不含从该段到当前时刻的间隔。 */
  contentWaitMs: number
  toolArgumentMs: number
  firstContentAt: number | null
  lastContentAt: number | null
  lastContentKind: ProviderRequestContentKind | null
  lastVisibleAt: number | null
  /** 退避开始的服务端时刻，来自本次重试裁决。 */
  backoffAt?: number
  /**
   * 退避倒计时的截止点（等待开始时刻 + 退避时长）。
   * 仅在本次请求已失败且下一次尚未发出时非空。立即重发时为 0，避免时钟偏差产生倒计时。
   */
  backoffUntil: number | null
}

/**
 * `GET /api/conversations/:id/changes?before&limit`：会话修改过的文件，按轮次分页。
 *
 * 与 `todos` 同类：服务端由 steps 记录投影出的视图，不构成独立的第二份状态。
 * 不并入历史页：历史页按完整用户轮次分页，一页中可能没有写入任何文件，变更面板
 * 若用它翻页，会把整段会话流连同 Markdown 一并加载到主区。此处按写入过文件的轮次分页，
 * 未写入文件的轮次在查询中直接跳过。`before` 与历史页相同，为用户消息 id、排他上界。
 *
 * `totals` 是整条会话的合计，不是本页的合计：每一轮的写入先经 `foldFileChanges` 折叠为
 * 净效果再相加，与界面各行使用同一个折叠函数；两侧分别折叠时，先创建后删除的文件
 * 会从行中消失，却仍计入表头的数字。`paths` 返回去重后的路径而不只返回数量：
 * 实时追加一条变更时，客户端需判断该路径是否已计入，仅有数量无法判断。
 */
export interface ConversationChangesPageResponse {
  /** 最新的轮次在前。 */
  turns: ConversationChangeTurn[]
  totals: { paths: string[]; additions: number; deletions: number }
  nextCursor: MessageId | null
}

export interface ConversationChangeTurn {
  userMessageId: MessageId
  text: string
  origin: 'subagent' | 'workflow' | 'command' | null
  createdAt: number
  /** 本轮中的每一次写入，按发生顺序排列。 */
  steps: ConversationChangeStep[]
}

/**
 * 一次写入。三种来源使用同一结构：
 * - 本会话的文件类工具：`via` 为 null，`args` 是该步骤的调用参数（正文取自其中）；
 * - 内置子 agent 的文件类工具：来自子会话的 step，`via` 是该子 agent；
 * - shell 与外部 CLI：来自工作区观察器，`fileChanges` 不含行数；外部 CLI 的 `via` 是对应节点。
 */
export interface ConversationChangeStep {
  id: string
  toolName: string
  args?: Record<string, unknown>
  fileChanges: FileChange[]
  via: { name: string } | null
}

/**
 * `GET /api/usage`：本机最近若干天的用量。
 *
 * `workspaceTotals` 单独返回，而不由前端用总量自行相减：本机合计与当前工作区合计
 * 是两个都会被查询的问题，无法相减得出。
 */
export interface UsageResponse {
  days: number
  /** 区间起点（毫秒）。返回给调用方，以表明数据的覆盖范围。 */
  since: number
  by: string
  totals: UsageTotals
  rows: UsageBucket[]
  workspaceTotals: UsageTotals
}

/**
 * `GET /api/cloud/state`：云端账号状态。`unavailable` 表示未配置云端服务，界面不显示账号入口。
 * `provider` 是配置中云端接口的名称：模型设置页据此不提供它的编辑与删除，移除只经退出。
 */
export type CloudState =
  | { state: 'unavailable' }
  | { state: 'signed_out'; reason?: 'revoked' }
  | {
      state: 'signed_in'
      /** 账号编号在各设备间一致；不能用于鉴权。 */
      accountId?: string
      /** 云端确认的本机登记；缺失时不合并远程项目。 */
      deviceId?: string
      email: string
      /**
       * 用户名：只用于显示，可以重名，不用于登录；未设置时为空字符串，界面此时显示邮箱。
       * 云端暂时无法访问时为本设备上一次取得的值。
       */
      name: string
      credits: number | null
      /** 头像的 data URL；未设置或云端暂时无法访问时为 null。 */
      avatar: string | null
      provider: string
      /** 云端地址：账号窗口据此打开官网首页。 */
      origin: string
      /** 云端已开通微信支付充值；false 时账号窗口不显示「充值」。云端暂时无法访问时为 false。 */
      recharge: boolean
      /** 设备支持读取和确认充值福利。未声明时只提交实付金额。 */
      rechargeOffers?: boolean
      /**
       * 账号的公告已读位置，官网与各台电脑共用；没有记录时为 null。
       * 云端暂时无法访问时为本设备上一次取得的值；本次运行中从未取得时缺省，界面不据此判定未读。
       */
      announcementRead?: AnnouncementRead | null
      /** 云端已开通客服消息；false 时账号窗口不显示「联系客服」。云端暂时无法访问时为 false。 */
      support: boolean
      /** 客服回复中未读的条数。云端暂时无法访问时为 0。 */
      supportUnread: number
    }

/** 客服对话中的一个附件。内容经 `GET /api/cloud/support/files/:id` 读取。 */
export interface SupportAttachment {
  id: string
  name: string
  mime: string
  size: number
}

/** `GET /api/cloud/support`：客服对话中的一条消息，旧者在前，只含最近的 200 条。 */
export interface SupportMessage {
  id: string
  /** true 为客服的回复。 */
  fromAdmin: boolean
  body: string
  attachments: SupportAttachment[]
  createdAt: string
}

/** `GET /api/cloud/recharge`：关闭或到期时档位为空，长期活动的到期时间为 null。 */
export interface CloudRechargeOffer {
  tiers: RechargeTier[]
  expiresAt: string | null
  serverNow: string
}

/** `POST /api/cloud/recharge`：仅提交金额时按原额到账，提交预计赠送时核对并锁定活动报价。 */
export interface CloudRechargeOrder {
  orderNo: string
  /** 付款码的内容，界面据此绘制二维码。 */
  codeUrl: string
  /** 实付金额（元）。 */
  amount: number
  bonusCredits: number
  totalCredits: number
  /** 付款码的有效期，与活动到期时间无关。 */
  expiresAt: string
  /** 使用服务器时钟判断付款码是否仍可出示。 */
  serverNow?: string
}

/** `GET /api/cloud/recharge/:orderNo`：pending 待支付或核对中，paid 已到账，expired 过期且核对结束。 */
export type CloudRechargeStatus = 'pending' | 'paid' | 'expired'

/** `POST /api/cloud/redeem`：本次兑换得到的积分与兑换之后的账号状态。 */
export interface CloudRedeemResult {
  credits: number
  state: CloudState
}

/**
 * `GET /api/cloud/release-notes?version=`：云端为该版本发布的版本公告。没有、已撤回或未配置云端时为 null。
 * `body` 是 Markdown。
 */
export interface ReleaseNotes {
  version: string
  title: string
  body: string
  publishedAt: string
}

/**
 * `GET /api/cloud/announcements`：云端已发布的公告，新者在前，与官网顶栏的公告相同。未配置云端时为空数组。
 * `body` 是 Markdown。
 */
export interface Announcement {
  id: string
  /** release 版本更新，notice 通知。 */
  kind: 'release' | 'notice'
  /** 版本公告的版本号；通知为 null。 */
  version: string | null
  title: string
  body: string
  publishedAt: string
  /** 本次弹窗开启时间；未开启时为 null。 */
  popupAt: string | null
}

/** 公告按发布时间标记已读，弹窗按开启时间确认展示。两者均为云端 UTC 时间。 */
export interface AnnouncementRead {
  publishedAt: string
  popupAt: string | null
}

/**
 * 账号概览中的用量：云端统计的本账号用量。token 四项与云端计费口径相同：输入不含缓存命中与缓存写入。
 */
export interface CloudUsage {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 累计消耗的积分。 */
  credits: number
  /** 近 53 周中有请求的日期（`YYYY-MM-DD`，按电脑所在时区分日），升序。 */
  days: { day: string; requests: number; tokens: number; credits: number }[]
}

/**
 * 账号概览中的型号：云端当前提供的型号。对话型号为售价倍率与单价（基础档乘以倍率），单位为积分 / 百万 token，
 * 云端未定价时为 null；生成型号为计费单位与单价（积分 / 单位），可按分辨率档位分别定价。
 */
export type CloudModel =
  | {
      output: 'chat'
      id: string
      /** 分组只用于展示。组内显示短名，组外使用云端给出的完整名称。 */
      group?: { id: string; name: string }
      shortName?: string
      displayName?: string
      ratio: number
      /** true：售价为官方价乘以倍率；false：售价为后台填写的单价乘以倍率，界面不列出倍率。 */
      official: boolean
      price: { input: number; output: number; cacheRead: number; cacheWrite: number } | null
    }
  | ({ output: MediaOutput; id: string } & CloudMediaPricing)

/** `GET /api/cloud/requests`：云端的一条请求记录，按时间倒序分页。 */
export interface CloudRequest {
  id: string
  /**
   * 型号的显示名称，由云端给出：型号已不在型号清单中时本机目录中没有它。为 null 时型号未知（余额不大于 0 时
   * 云端在读取请求之前拒绝），或云端删除该型号时未记录名称（此时 `delisted` 为 true）。
   */
  model: string | null
  /** 型号已不在云端的型号清单中。 */
  delisted: boolean
  /** 失败原因（如「429 请求过多」「连接中断」）；成功为 null。 */
  failure: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** 本次请求已计费的读取量为零，但上游没有报告该字段。 */
  cacheReadMissing?: boolean
  /** 云端已按估算用量结算。 */
  estimated?: boolean
  cacheWriteTokens: number
  /** 缓存写入中按 1 小时档计价的部分。 */
  cacheWrite1hTokens: number
  /** 按长上下文档计价。 */
  longContext: boolean
  /** 按空闲时段的折扣价计价。 */
  offPeak: boolean
  /** 生成任务的计量：张数、秒数、次数或万字符，按分辨率计价时带档位；对话请求为 null，token 四项为 0。 */
  mediaMeter: { units: number; unit: MediaUnit; resolution?: string } | null
  /** 本次扣除的积分。 */
  credits: number
  startedAt: string
}

/** 图片搜索只提交公开网址或图片内容，不传本机路径。区域坐标为相对值。 */
export type ImageSearchQuery =
  | { type: 'text_to_image'; query: string }
  | {
      type: 'image_to_image'
      query?: string
      image: ({ url: string } | { base64: string }) & {
        region?: { x_min: number; y_min: number; x_max: number; y_max: number }
      }
    }

/** 联网搜索 POST /v1/tools/search，省略类型时搜索网页。 */
export type CloudSearchRequest = ({ query: string; type?: 'text' } | ImageSearchQuery) & {
  count: number
}

/** POST /v1/tools/fetch 只传入公开网页的地址，返回 Markdown 正文与实际扣除的积分。 */
export interface CloudFetchRequest {
  url: string
}
export interface CloudFetchResponse {
  title: string
  content: string
  credits: number
}

/** 云端联网搜索的一条结果。`date` 为 RFC 3339 时间，`site` 为站点名称；来源未提供时为 null。 */
export interface CloudSearchHit {
  title: string
  url: string
  snippet: string
  date: string | null
  site: string | null
  /** 来源页中的匹配图片。原站地址可能缺失，图片服务的原图与缩略图链接有效期为七天。 */
  image?: { original?: string; url?: string; thumbnail?: string; alt?: string }
}

/** 云端联网搜索的响应：结果与本次扣除的积分。没有结果时不扣费，`credits` 为 0。 */
export interface CloudSearchResponse {
  results: CloudSearchHit[]
  credits: number
}

/**
 * `GET /api/cloud/account`：账号窗口的全部内容，在一次云端请求中取得。拆成多个并行请求时，
 * 每个请求各自新建到云端的连接，经代理的 TLS 握手每次需数秒。
 */
export interface CloudAccountOverview {
  state: Extract<CloudState, { state: 'signed_in' }>
  /** 账号窗口打开时的活动报价，付款前由云端核对。 */
  rechargeOffer?: CloudRechargeOffer
  usage: CloudUsage
  models: CloudModel[]
  /** 内置技能，取自云端型号清单。 */
  skills: CloudSkill[]
  /** 第一页使用记录，条数与 `/api/cloud/requests` 的每页条数相同。 */
  requests: CloudRequest[]
}

/**
 * 内置技能：所有登录账号可用，正文只在云端。云端型号清单（`/v1/catalog`）的 `skills` 与账号概览共用此形状。
 * `name` 与 `description` 取最新版本根目录 `SKILL.md` 的前置元信息（`parseSkillFrontmatter`）。
 */
export interface CloudSkill {
  /** 技能包标识。电脑端以 `cloud-skill://<标识>` 读取其中的文件。 */
  id: string
  name: string
  description: string
}

/**
 * `GET /api/conversations/:id/usage`：单个会话的完整花费。
 *
 * `entries` 逐笔返回，而不只返回合计：合计中包含压缩摘要等不属于任何轮次的开销，
 * 只返回合计时，界面上总数大于各轮之和的差额无从解释。
 */
/**
 * 会话的轮次。子会话的轮次单独列出：它们不属于该会话的对话流，
 * 但计入同一笔花费，运行页需将其并入同一份清单与合计。
 */
export interface ConversationRunsResponse {
  /** 轮次与本机账本同时读取，云端核对不阻塞运行面板。 */
  ledger: ConversationUsageResponse
  runs: Run[]
  /** 子会话的轮次。`name` 是对应子 agent 的名称（子会话标题），三种子 agent 规则相同。 */
  childRuns: { name: string; run: Run }[]
}

export interface ConversationUsageResponse {
  totals: UsageTotals
  entries: UsageLedgerRow[]
  /** 云端模型已结算的积分。按本地请求号区分同一步的多次发送，不含生成与搜索。 */
  cloud?: {
    runs: Record<string, number>
    requests: Record<string, number>
    /** 按轮次和尝试编号保留云端明确给出的结算方式。 */
    estimated?: Record<string, Record<string, boolean>>
  }
}

/**
 * 右侧面板概要页中由服务端提供的两组。待办与后台任务另有实时快照（`todos`、`commands.changed`），不在此处。
 *
 * - `subagents`：该会话派发的子会话，按创建顺序。运行状态不在此处：取 `conversation.busy`，派发方占用子会话时发布。
 * - `canvases`：该会话及其子会话中画布工具的目标，工作区相对路径，最近使用的在前；只含工作区中仍存在的画布文件。
 */
export interface ConversationBoardResponse {
  subagents: { id: ConversationId; title: string; kind: SubagentKind }[]
  canvases: string[]
}

/**
 * `GET /api/canvas/list`：工作区中的画布文件（工作区相对路径，不含临时目录 `.tmp` 中的画布）与各自的修改时间（毫秒），最近修改的在前。
 * 供画布检索面板使用；按名称筛选在界面中进行。
 */
export interface CanvasListResponse {
  canvases: { path: string; modifiedAt: number }[]
}

/**
 * `GET /api/conversations/:id/requests[?after=<请求编号>]`：本会话的主请求序列，即逐请求趋势所需的部分。
 * 用量、各阶段时刻、工具耗时与金额在 `/request-details`，两者按 `id` 对应。不要合为一个响应：
 * 合并后每行约 800 字节，1300 次请求的会话整段读取即超过 1 MB。
 *
 * 只含本会话自身轮次的主请求：摘要请求不发送会话上下文，子会话各是一个会话，均不在其中。
 * 带 `after` 时 `requests` 是该请求之后的行，`compactions` 是创建时刻晚于该请求创建时刻的记录，
 * 内容与整段读取的对应部分相同；客户端删除本地序列中该请求之后的部分再追加。
 * `tools` 每次都是整个会话的合计。
 */
export interface ConversationRequestsResponse {
  /** 按创建顺序排列。 */
  requests: MonitorRequest[]
  /** 已改写 manifest 的压缩记录，按创建时刻排列。 */
  compactions: MonitorCompaction[]
  tools: ToolCallTotal[]
  /**
   * 本会话摘要请求的耗时合计（毫秒）：各摘要请求从发出到完成的时长之和，没有发出或完成时刻的不计入。
   * 与 `tools` 相同，每次都是整个会话的合计。
   */
  compactionMs: number
}

/** 一次主请求。 */
export interface MonitorRequest {
  id: ProviderRequestId
  runId: RunId
  turnIndex: number
  retryIndex: number
  status: ProviderRequestStatus
  /** 已收到工具请求，用量尚未确定。 */
  usagePending?: true
  /** 请求行的创建时刻。压缩记录位于创建时刻不早于它的第一条请求之前，与 `cacheMiss` 的判据相同。 */
  createdAt: number
  /**
   * 对账后的分组占用。总数在有用量时为「输入 + 命中 + 写入」，没有用量时为发出时的运行中读数，
   * 此时 `estimated` 为 true。消息条目重建与界面各处使用同一结果。
   */
  breakdown: ContextBreakdown
  estimated: boolean
  /** 本次请求所在轮次的压缩触发线；早于该字段的旧行为 null。 */
  compactAt: number | null
  /** 缓存未命中归因；没有用量或未回报命中量时为 null。 */
  cacheMiss: CacheMissAttribution | null
}

/**
 * `GET /api/conversations/:id/request-details[?after=<请求编号>]`：本会话主请求的明细，
 * 行与 `/requests` 的 `requests` 逐条对应，`after` 的含义相同。
 */
export interface ConversationRequestDetailsResponse {
  details: MonitorRequestDetail[]
}

export interface MonitorRequestDetail {
  id: ProviderRequestId
  sentAt: number | null
  headersAt: number | null
  /** 首次获知云端发起模型请求的时刻。缺少进度时与会话状态栏一样按响应头分段。 */
  waitingSince: number | null
  /** 首段至完成之间的等待和接收调用参数时长，均不再计入输出。 */
  contentWaitMs: number
  toolArgumentMs: number
  firstContentAt: number | null
  completedAt: number | null
  /** 上游回报的用量；未回报时为 null。其中的 null 表示上游未回报该项，不表示 0。 */
  usage: {
    input: number
    output: number
    cached: number | null
    cacheReadMissing?: true
    cacheWrite: number | null
    /** 缓存写入中按 1 小时档写入的部分。 */
    cacheWrite1h: number | null
  } | null
  omitted: ContextOmitted
  /** 本次请求所产生批次的工具执行时长（毫秒），同一波次取最长一次；没有已记录时长的调用时为 null。 */
  toolMs: number | null
  /**
   * 本次请求发出之前的重试等待（毫秒）：同一轮中紧邻的上一次往返是未成功的主请求（`rejected` / `uncertain`）时，
   * 取实际等待，不超过重试裁决的计划时长；无裁决时取其完成至本次发出的间隔。两者之间夹有摘要请求时为 null，该段时间计入压缩。
   */
  retryWaitMs: number | null
  /** 金额。只在带用量且状态为 `received` 的行上有值；该轮的用量账中没有对应记录时为 null。 */
  cost: { amount: number; currency: Currency } | null
  /** 与同会话同路线上一笔主请求的协议前缀比对结果；缺失前缀诊断的早期请求无此字段。 */
  prefixComparison?: WirePrefixComparison
}

/**
 * `GET /api/requests/:id/items`：一次主请求的消息条目。摘要请求返回 422。
 *
 * 条目不逐请求保存，按账本的现状重建，一律是估算值：取该请求发出之前已存在的单元，按其前最近一次改写
 * manifest 的压缩记录的两条边界判定每个单元是原文、已收纳还是已被摘要替代（后者不列出），逐条估算后
 * 按 `breakdown` 等比对齐。待办清单、附件文件、摘要正文、媒体缩放与推理剥离取的是读取时的状态，
 * 不是该请求发出时的状态。
 */
export interface RequestItemsResponse {
  requestId: ProviderRequestId
  /** 与 `/requests` 中该请求的 `breakdown`、`estimated` 相同。 */
  breakdown: ContextBreakdown
  estimated: boolean
  /**
   * 覆盖该请求的压缩记录带边界，或该请求之前没有压缩。为 false 时（早于边界字段的旧记录之后的请求）
   * `items` 只含信封条目，消息部分只有 `breakdown` 的分组合计。
   */
  boundaryKnown: boolean
  /** 摘要分组只有分组合计，没有条目；信封明细缺失时信封分组同样只有分组合计。 */
  items: RequestItem[]
  /** 与上一次主请求的条目差；没有上一次请求或任一方的边界未知时为 null。 */
  diff: { added: RequestItem[]; removed: RequestItem[] } | null
  /** 本轮的用户消息，取开头一段。 */
  userMessage: string | null
  /** 本次新进入的内容：`diff.added` 中各消息的名称，取开头一段。 */
  entered: string | null
  /** 本次的回复：本请求产生的正文，取开头一段；只调用了工具时为 null。 */
  reply: string | null
}

/** 一个条目：一条消息在一个分组中的部分，或一项信封明细。工具结果分为执行记录与工具结果正文两个条目。 */
export interface RequestItem {
  /** 同一内容在相邻请求中相同，新增与移除按它比较。 */
  id: string
  group: ContextGroup
  /** 消息条目所属的会话消息与单元戳；信封条目为 null。 */
  messageId: MessageId | null
  step: string | null
  /** 信封条目为 null。 */
  role: 'user' | 'assistant' | 'tool' | 'context' | null
  /** `condensed` 表示该单元位于收纳线以内，工具正文已替换为信封。 */
  state: 'raw' | 'condensed'
  /** 工具名，或正文开头的一段；系统提示词为 null。 */
  label: string | null
  /** 估算值，已按比例对齐到 `breakdown` 中所在分组的值。 */
  tokens: number
}

/** 一次改写了 manifest 的压缩。 */
export interface MonitorCompaction {
  createdAt: number
  /** 早于该字段的旧记录为 null。 */
  trigger: 'manual' | 'automatic' | 'overflow' | null
  /** 摘要线随之前移。 */
  summarized: boolean
  /** 压缩前占用；旧记录为 null。 */
  occupancy: number | null
  /** 压缩后占用，与 `occupancy` 同一口径；旧记录为 null。 */
  occupancyAfter: number | null
}

/** 本会话一个工具的调用次数与累计执行时长。 */
export interface ToolCallTotal {
  toolName: string
  /** 调用次数，含运行中与被中断的调用。 */
  calls: number
  /**
   * 已记录时长的调用的执行时长之和（毫秒），同一波次的并行调用分别计入。
   * 运行中与被中断的调用没有时长，不计入本项。
   */
  durationMs: number
}
