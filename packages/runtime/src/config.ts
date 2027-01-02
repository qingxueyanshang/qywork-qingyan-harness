/**
 * 本地配置。
 *
 * 无账号体系：全部配置保存在本机的一个 JSON 文件中，接口由用户填写。
 * 不提供云同步、登录与数据上报。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { globalScopeRoot } from '@qywork/agent'
import {
  applyTransportCapabilities,
  builtinCatalog,
  CHAT_REASONING_PROTOCOLS,
  type ChatReasoningProtocol,
  CLOUD_MAX_REQUEST_BYTES,
  findMediaModel,
  isLocalEndpoint,
  type LongContextTier,
  lookupModel,
  type MediaModelSpec,
  type ModelSpec,
  type OffPeakDiscount,
  ProviderError,
  type ProviderProfile,
  type TransportCapabilities,
} from '@qywork/ai'
import {
  CACHE_ROUTINGS,
  type CacheRouting,
  CLOUD_PROVIDER,
  type CompactPercentSetting,
  CURRENCIES,
  type Currency,
  cloudMediaSpecProblem,
  compactPercentOf,
  compactPercentProblems,
  EFFORT_ORDER,
  type EffortLevel,
  type GenerateOutput,
  idleCompactionMinTokensOf,
  idleCompactionMinTokensProblems,
  isChatOutput,
  isCloudMediaKind,
  isMediaKind,
  log,
  MEDIA_OUTPUTS,
  type MediaKind,
  type MediaOutput,
  mediaKindOutput,
  mediaKinds,
  type PermissionMode,
  PROVIDER_KINDS,
  type ProviderKind,
  REASONING_ECHOES,
  type ReasoningEcho,
  type StoredMediaSpec,
  THINKING_MODES,
  type ThinkingMode,
  TOOL_SCHEMA_MODES,
} from '@qywork/core'
import { CREDENTIAL_NAME_PATTERN, normalizeAdditionalDirectories } from '@qywork/tools'
import { installedSpeech } from './speech/engine.ts'
import { speechModel } from './speech/model.ts'

/**
 * 权限模式。只有两种，不提供逐次审批。
 *
 * 逐次审批的粒度与实际授权不一致：用户依据界面显示的 `npm test` 批准，
 * 实际批准的是「任意本机操作 + 全部凭证」：`run_command` 是唯一能同时
 * 绕过 `resolveInWorkspace` 与 SSRF 防护的路径。审批弹窗频繁时，用户会开启
 * 「全部自动批准」开关，审批随之失效。因此只提供两种边界明确的模式。
 *
 * - `auto`：不弹窗。文件工具的路径限定在工作区内，`run_command` 经 `policy.ts` 的
 *   拒绝清单检查。被拒绝时不弹窗，而是把理由作为工具失败返回给模型，由模型改用其他做法。
 * - `full`：不裁决，全部放行；路径边界与受保护目录同样不设。
 *
 * `full` 唯一不豁免的是凭证剥离：它防范的是凭证泄漏，不是越权。
 * 不要把「禁止写 `.qy/`」也写成不豁免：`resolveWritablePath` 在 `unrestricted` 下
 * 直接放行，写成不豁免与代码不符。
 */

/**
 * 指向具体模型的二元指针。
 *
 * 不使用 `"接口/模型"` 拼接串：模型 id 本身可能含斜杠
 * （openrouter 的 `anthropic/claude-3`），拼接后无法无歧义地拆分。
 */
export interface ModelRef {
  /** `providers` 的键。 */
  provider: string
  model: string
}

export interface QyConfig {
  updates?: { autoCheck: boolean; autoDownload: boolean }
  /**
   * 当前生效的「接口 × 模型」。可缺省：出厂不预设模型，用户完成配置之前该字段不存在。
   * 缺省时新会话不带默认模型，发送在启动 run 前被明确拒绝（`no_model`），不回退到任何模型。
   */
  active?: ModelRef
  providers: Record<string, StoredProvider>
  /** 用户修改过的模型参数，键由 `catalogKey` 生成。见 `StoredCatalogEntry`。 */
  catalog?: Record<string, StoredCatalogEntry>
  /**
   * 各类别的默认生成模型：生成工具未指定模型时使用。与 `active` 是同一种指针，指向某个接口的 `media` 表。
   * 缺少某一类别表示该类别没有默认模型；该类别添加第一个模型时由设置页设置。
   */
  mediaDefaults?: Partial<Record<MediaOutput, ModelRef>>
  /**
   * 新会话的权限模式，默认 auto。只在创建顶层会话时写入会话行，之后由会话自己的 `mode` 决定；
   * 输入区开关只修改当前会话，不修改本字段。
   */
  mode?: PermissionMode
  /**
   * 是否允许 agent 控制内置浏览器。缺省时视为启用，只有显式 `false` 表示关闭。
   *
   * 关闭时装配方不注入浏览器端口，浏览器工具整组不注册；运行中关闭后，下一次页面操作即被拒绝。
   * 只限制 AI 控制：用户在内置浏览器中手动浏览不受影响。
   */
  browserEnabled?: boolean
  /**
   * 是否允许 agent 操作本机上的其他应用（电脑控制）。缺省时视为启用，只有显式 `false` 表示关闭。
   *
   * 关闭时装配方不注入桌面端口，桌面工具整组不注册，而不是注册一组调用必然报错的工具。
   *
   * 它与握手中的 `capabilities.desktop` 含义不同：后者报告本机当前的客观
   * 状态（宿主是否已连接、worker 是否已启动、系统是否已授权），本字段是用户的选择。
   *
   * 模拟鼠标键盘的操作由 `desktopForeground` 单独控制，缺省时视为启用。
   */
  desktopEnabled?: boolean
  /**
   * 是否允许 agent 使用前台操作：指针、键盘与窗口管理。缺省时视为启用，显式 `false` 表示关闭。
   *
   * 关闭时只有后台语义动作可用：它们经控件接口发出，不移动真实指针、不改变焦点、
   * 不切换前台窗口。启用后可以使用模拟鼠标键盘与窗口管理，是否切换前台窗口由宿主按平台与目标窗口
   * 决定；后台动作失败不会自动重发为前台动作。
   *
   * 该值随每条桌面请求下发到执行组件：运行中关闭后，下一次派发即被拒绝。
   */
  desktopForeground?: boolean
  /**
   * 是否允许 agent 使用 Office 工具制作 Word / PPT / Excel。缺省时视为启用，只有显式 `false` 表示关闭。
   *
   * 关闭时装配方不注入 Office 端口，工具不注册。本机没有可用的 Python 与文档库时，
   * 开启状态下同样不注册：该情形由能力状态决定，与本字段无关。
   */
  officeEnabled?: boolean
  /**
   * 是否允许 agent 使用画布与生成工具（`read_canvas`、`edit_canvas`、`run_canvas`、`retrieve_canvas`、`generate_*`、`retrieve_media`）。
   * 缺省时视为启用，只有显式 `false` 表示关闭。
   *
   * 关闭时这些工具均不注册，提示词中的画布能力行与生成模型参数表随之省略。
   * 只限制 agent：用户在画布页直接运行生成卡不受影响。开启而未配置某一类生成模型时，
   * 该类别的生成工具同样不注册：该情形由模型配置决定，与本字段无关。
   */
  mediaEnabled?: boolean
  /**
   * 是否允许经云端远程访问本机（手机打开电脑上的页面）。缺省视为关闭，只有显式 `true` 表示开启。
   * 开启且已登录云端账号时，服务连接云端隧道；未登录时该值保留，登录后生效。
   */
  remote?: boolean
  /**
   * Office 工具使用的 Python 解释器绝对路径。缺省时在 PATH 中查找 `python`，排除 Windows 商店别名。
   */
  officePython?: string
  /**
   * 工作区之外额外可读写的绝对路径。
   *
   * 该字段同时服务于沙箱与电脑控制两项需求，二者方向相反：前者把边界收紧到工作区，后者
   * 需要访问工作区之外。没有该清单时，访问工作区外的任何路径只能切换到 `full`，即放弃全部裁决，
   * 而不只是开放一个目录。有了该清单，边界仍是白名单，只是白名单中不止一项。
   *
   * 三层都必须接入该字段：路径解析（`resolveInWorkspace`）、静态规则（`policy.ts`）、
   * 沙箱 bind 清单（`tools/process/sandbox.ts`）。缺少任何一层，该字段即只有声明而没有消费方。
   * 测试覆盖「清单内可写 / 清单外仍拒 / 软链逃逸 / 相对路径被拒」四种情形。
   *
   * `full` 下该层不设。不要写成「`full` 不豁免它」，这与代码不符：
   * `Session.decide` 在 `full` 下放行并带上 `unrestrictedPaths: true`，`resolveInWorkspace` 直接返
   * 回目标路径。「完全访问」的定义是不裁决，路径层同样不设；只放开权限检查而保留路径层，会形
   * 成「`read_file` 被拒、`run_command` 读取到」的两套账（见 CLAUDE.md E）。不受模式影响的是凭证
   * 剥离。
   *
   * 只接受绝对路径：相对路径以启动 qy 时所在的目录为基准，从其他目录启动时含义改变。
   */
  additionalDirectories?: string[]
  /**
   * shell 命令是否允许网络访问。默认 `'allow'`。
   *
   * 只有两档，不提供域名白名单：中间档需要在沙箱内启动代理、在沙箱外转发，
   * 并使 TLS 校验信任自签 CA。这套组件在不同机器上会以多种方式失效，
   * 失效时网络间歇性不可用，危害大于不提供该功能。
   *
   * `'deny'` 只在具备内核沙箱的平台上生效（`qy config` 报告当前档位）。
   * 没有沙箱的平台上该值不生效，`configNotices` 会明确提示，
   * 不允许静默失效。
   */
  sandboxNetwork?: 'allow' | 'deny'
  /**
   * 允许透传给子进程的环境变量名（大小写不敏感）。
   *
   * 默认剥离名称形似凭证的变量，但部分命令确实需要这类变量（如 `GITHUB_TOKEN`）。
   * 它只豁免名称模式匹配，不豁免值匹配：变量的值若等于
   * 已配置的 API Key，无论名称如何都必须剥离。
   */
  envAllowList?: string[]
  /**
   * 自动压缩的触发比例，按模型窗口分三档（`core` 的 `COMPACT_TIERS`），整数百分比；
   * 缺省取各档默认值（1M 档为 45，500K 与 256K 档为 80）。下一轮开始时生效，一轮之内不变。
   */
  compactPercent?: CompactPercentSetting
  /**
   * 闲时压缩开关。字段缺失视为开启，仅显式 `false` 表示关闭。会话闲置超过缓存有效期且占用超过触发阈值时在后台自动压缩。
   */
  idleCompaction?: boolean
  /**
   * 闲时压缩的触发阈值（token），须为 100,000 至 800,000 之间 50,000 的倍数的整数，缺省为 200,000（20 万）。
   */
  idleCompactionMinTokens?: number
}

/**
 * 接口 = 一套凭证 + 一个端点 + 其下的若干模型。
 *
 * 凭证属于接口层，不属于模型。扁平档案（一个档案一个模型）会使
 * 同一厂商的三个模型把同一个 key 与同一个 baseUrl 各存三份：
 * 修改端点须改三处，遗漏一处时部分模型可用、部分不可用。
 */
export interface StoredProvider {
  kind: ProviderKind
  /**
   * 明文 key。这是取得 key 的唯一途径。
   *
   * 不要并列添加 `apiKeyEnv`（环境变量名）等第二个取值字段。两个字段意味着
   * 两条取值路径：界面显示的与实际发送的可能是两个不同的 key，而两者都显示「已配置」。
   * 凭证剥离不依赖第二个字段：按值剥离依据此处的明文，按名称剥离依据
   * `CREDENTIAL_NAME_PATTERN`，两条规则均已存在。
   */
  apiKey?: string
  baseUrl?: string
  headers?: Record<string, string>
  /** 键是模型 id。 */
  models: Record<string, StoredModel>
  /**
   * 该接口下的生成模型，键是模型 id。与对话模型共用本接口的 key 与地址。
   *
   * 不合并到 `models`：输入框模型选择、子 agent 可选清单、`resolveModel` 都把 `models` 作为对话模型遍历，
   * 合并后须在每一处排除生成模型；遗漏一处，生成模型就会被当作对话模型发送请求。
   */
  media?: Record<string, StoredMediaModel>
}

/** 生成模型在所属接口下的配置项。 */
export interface StoredMediaModel {
  /** 生成请求使用的协议。添加时默认取目录协议，保存后不随接口地址变化。 */
  kind: MediaKind
  /**
   * 该型号的规格来源，解析顺序见 `lookupMediaModel`。只有两种：对应型号 `{ base }` 是同类别的生成目录 id，
   * 拉取或手动添加时按名称识别得到；云端协议保存云端型号清单下发的规格与单价（`CloudMediaSpec`），不含上游协议与渠道规格。
   * 渠道规格不保存在电脑端的配置中（`diagnoseConfig` 拒绝）。
   */
  spec?: StoredMediaSpec
  /**
   * 界面上该型号在本接口下显示的名称；缺省时取 `lookupMediaModel` 给出的名称（生成目录）或型号 id。
   * 由云端同步写入。
   */
  displayName?: string
  /** 上一次拉取时渠道的计费清单中已没有该型号。生成工具不再向它提交。 */
  delisted?: true
}

/**
 * 模型库的键：模型 id + 协议。
 *
 * 使用两维是因为同一个模型在不同协议上能力不同（DeepSeek 经 chat/completions 时
 * 无法控制思考，经 Responses 时 `reasoning.effort:'none'` 能关闭思考），
 * 内置目录同样按这两维索引（`lookupModel`）。一维覆盖会把一份参数
 * 套用到两条 seed 上。
 *
 * 分隔符取 `|`：模型 id 可能含斜杠（openrouter 的 `anthropic/claude-3`），但不含 `|`。
 * 不要改为 `/`：改后无法无歧义地拆分，一次性迁移的幂等判据也随之失效。
 */
export function catalogKey(model: string, kind: ProviderKind): string {
  return `${model}|${kind}`
}

/**
 * 用户修改过的模型参数，也是内置目录之上唯一的覆盖层。
 *
 * 窗口、上限、单价是模型本身的属性；思考三项（`thinking` / `effortLevels` /
 * `thinksByDefault`）是该模型在该协议上的能力。两类都由键的第二维
 * （协议）区分，不分开存储。这些官方模型规格不由探测生成。
 *
 * 模型库与接口无关。模型库描述模型在某一协议上的规格，接口描述使用哪个端点与
 * 哪个 key。两者唯一的关联是接口下的模型 id：参数按
 * `catalogKey(id, 接口的 kind)` 从模型库中查询。
 *
 * 允许修改的原因：内置目录是源码中的 seed，其中七家厂商的窗口与价格记录于 2026-07-30，
 * 未逐条实测（见 `catalog.ts`）。厂商调价后目录即失准，并直接体现为
 * 账本金额错误；没有覆盖机制时用户无法修正。
 *
 * 字段全部可选：只写修改过的字段，其余沿用 seed。目录中没有的 id 也能写入条目
 * （`vendor` 决定它在界面上归入哪个分组），用于修正「未收录模型计价按 0 计算、
 * 账本显示 $0」的问题。
 *
 * 字段必须与 `@qywork/ai` 的 `SpecOverride` 一致：合并在该包中进行。
 */
export interface StoredCatalogEntry {
  displayName?: string
  /** 所属厂商分组。目录中已有的条目无需填写，沿用 seed。 */
  vendor?: string
  contextWindow?: number
  maxOutputTokens?: number
  /**
   * 是否接受图片输入。缺省时沿用目录条目（未收录的模型归入「不裁决」一档）。
   * 只有填 `false` 才拒绝图片；第三方接口的自定义模型名通过该字段纠正。
   */
  vision?: boolean
  /** 每百万 token 的输入 / 输出单价。 */
  input?: number
  output?: number
  /** 缓存命中价。 */
  cacheRead?: number
  /** 缓存写入价（5 分钟档）。 */
  cacheWrite?: number
  /** 1 小时档的缓存写入价。只在配置文件中填写；覆盖中含单价而没有该项时取 5 分钟档的写入价。 */
  cacheWrite1h?: number
  currency?: Currency
  /** 分时段折扣，替换目录中的折扣。接口价格（`ModelPrice`）经 `resolveModel` 合成到此处；模型库界面不编辑该项。 */
  offPeak?: OffPeakDiscount
  /** 用量阶梯价，替换目录中的分档。来源与合成方式同 `offPeak`。 */
  longContext?: LongContextTier[]
  thinking?: ThinkingMode
  effortLevels?: EffortLevel[]
  thinksByDefault?: boolean
  chatReasoningProtocol?: ChatReasoningProtocol
  /**
   * 带 tool_calls 的历史是否回传推理原文。同属「该模型在该协议上的能力」，
   * 只有 Responses 适配器读取该字段；保存时同一条 entry 会复制到该 id 使用的每种协议，
   * chat 键上的副本不产生影响。
   */
  reasoningEcho?: ReasoningEcho
  /**
   * 缓存路由字段的发送方式。与思考三项同属「该模型在该协议上的能力」，
   * 来源也相同（手动填写或目录 seed；当前探针不检测缓存命中）。
   *
   * 该字段比思考参数更依赖端点：缓存是「端点 × 模型」组合的属性，
   * 同一个模型经不同第三方接口时结论可能不同。
   */
  cacheRouting?: CacheRouting
  /** 对应型号：第三方接口的自定义名称按模型库中该型号的规格取得窗口、档位与能力。由拉取模型时选择。 */
  base?: string
  /**
   * 本条的显示名称、对应型号、窗口与输出上限归云端同步所有：本机模型库收录该型号后同步删除这四项，
   * 云端修改或清空规格后同步替换或删除。同步只写入后三项：云端型号的显示名称写在云端接口的型号条目上
   * （`StoredModel.displayName`）。其余字段不受影响。不参与规格合并。
   */
  cloud?: true
}

/**
 * 模型在所属接口下的配置项。
 *
 * 模型能力全部在模型库中，按「模型 × 协议」索引；此处存储用户偏好，以及当前接口
 * 接受哪些思考档位的实测结论。后者只作用于当前路线，不修改官方模型目录。
 */
export interface StoredModel {
  /**
   * 该模型在本接口上使用的协议；缺省时为接口的 `kind`。同一个接口按不同协议提供不同型号时使用
   * （例如模型网关上 Claude 使用 Anthropic Messages、GPT 使用 Responses），由拉取按价格清单的
   * `supported_endpoint_types` 写入。只在 `resolveModel` 中合成，不要在其他位置读取接口的 `kind` 代替它。
   */
  kind?: ProviderKind
  /**
   * 用户为该模型选定的思考档位。`undefined` 表示未选择，不发送思考字段。
   *
   * 该字段按「接口 × 模型」存储，因为各模型的档位集合不同。
   * 不能使用全局的 `config.effort`，本仓库接入的模型档位数从 0 到 5 不等：
   *
   * ```
   * claude-opus-5        low medium high xhigh max
   * deepseek-v4-flash              high       max      ← 没有 low/medium/xhigh
   * gemini-3.1-pro       low medium high                ← 没有 xhigh/max
   * kimi-k3              low        high       max      ← 没有 medium
   * qwen3.7-max          （无档位）
   * deepseek(responses)  （同一模型在该协议上无档位）
   * ```
   *
   * 单一全局值无法容纳这种差异：在 Claude 上选择的 `xhigh` 切换到 DeepSeek 后是
   * 其词表中不存在的值。只使用一家模型时全局字段足够，本仓库同时接入多家，还允许
   * Agent Team 的每个角色各带一个模型（`team-run.ts` 的 `backend.model`）。
   *
   * 这不构成第二个真源：真源仍只有 config.json，只是键的粒度为
   * 「接口 × 模型」。不要在会话表上另存思考档位，那会形成第二个真源。
   */
  effort?: EffortLevel
  /** 该接口对控制参数的透传能力；不属于全局模型能力。 */
  transport?: TransportCapabilities
  /**
   * 该接口的实际价格，由拉取模型时从第三方接口的公开价格折算，每百万 Token。
   *
   * 不写入模型库覆盖层（`catalog`）：覆盖层按「型号 × 协议」保存、与接口无关，写入后同名同协议的官方接口也会改价。
   * `resolveModel` 把它合成进该接口的覆盖对象，适配器与账本读取的仍是同一个对象。
   */
  price?: ModelPrice
  /**
   * 界面上该型号在本接口下显示的名称；缺省时取模型库中的名称或型号 id。由云端同步写入。
   * 不写入模型库覆盖层：覆盖层与接口无关，写入后同名同协议的其他接口也显示该名称。
   */
  displayName?: string
  /** 账号对话模型的分组与组内名称，不参与模型解析。 */
  group?: { id: string; name: string }
  shortName?: string
  /** 本机缺少官方价而按单价记账时，保留云端的官方价倍率供选择器显示。 */
  officialRatio?: number
  /** 上一次拉取时第三方接口的计费清单中已没有该型号。 */
  delisted?: true
}

/**
 * 每百万 Token 的价格，字段与模型库覆盖的价格字段相同。两种形状：四项单价；或倍率 `scale`（模型库官方价乘以该值，
 * 长上下文分档保留）。云端内置模型在模型库中有官方价时写入倍率，否则写入单价。
 */
export type ModelPrice = UnitModelPrice | { scale: number; currency: Currency }

export interface UnitModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 1 小时档的缓存写入价。拉取不写入该项，只在配置文件中填写；缺省时取 `cacheWrite`。 */
  cacheWrite1h?: number
  currency: Currency
  /** 分时段折扣。此时四项单价是高峰价。 */
  offPeak?: OffPeakDiscount
  /** 用量阶梯价（第三方接口自己的分档），四项单价为基础档。 */
  longContext?: LongContextTier[]
}

/** 用量阶梯价不合法时返回 true：阈值须为正整数且升序，各档单价为非负数，说明为字符串。 */
function invalidTiers(value: unknown): boolean {
  if (value === undefined) return false
  if (!Array.isArray(value)) return true
  const price = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0
  let last = 0
  for (const t of value as Partial<LongContextTier>[]) {
    if (
      !t ||
      !Number.isInteger(t.thresholdTokens) ||
      (t.thresholdTokens as number) <= last ||
      !price(t.input) ||
      !price(t.output) ||
      !price(t.cacheRead) ||
      (t.cacheWrite5m !== undefined && !price(t.cacheWrite5m)) ||
      (t.cacheWrite1h !== undefined && !price(t.cacheWrite1h)) ||
      typeof t.note !== 'string'
    )
      return true
    last = t.thresholdTokens as number
  }
  return false
}

/** 分时段折扣不合法时返回 true。折扣直接参与计价：结构错误时计价抛出异常，取值越界时金额记错。 */
function invalidOffPeak(value: unknown): boolean {
  if (value === undefined) return false
  const o = value as Partial<OffPeakDiscount> | null
  const hour = (h: unknown) => typeof h === 'number' && h >= 0 && h <= 24
  return !(
    o &&
    typeof o === 'object' &&
    typeof o.rate === 'number' &&
    o.rate >= 0 &&
    o.rate < 1 &&
    Array.isArray(o.peakWindowsUtc) &&
    o.peakWindowsUtc.every(
      (w) => Array.isArray(w) && w.length === 2 && hour(w[0]) && hour(w[1]) && w[0] < w[1],
    ) &&
    Array.isArray(o.peakWeekdaysUtc) &&
    o.peakWeekdaysUtc.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) &&
    (o.holidays === undefined ||
      (Array.isArray(o.holidays.dates) &&
        o.holidays.dates.every((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) &&
        typeof o.holidays.utcOffsetHours === 'number' &&
        Math.abs(o.holidays.utcOffsetHours) <= 14)) &&
    (o.note === undefined || typeof o.note === 'string')
  )
}

const OFF_PEAK_RULE =
  'offPeak 必须包含 0 到 1 之间的 rate、UTC 小时区间数组 peakWindowsUtc 与星期数组 peakWeekdaysUtc（0 为周日）；holidays 为日期数组 dates（YYYY-MM-DD）与时区偏移 utcOffsetHours'

/**
 * 把接口层与模型配置项展开为一次请求所需的全部信息。
 *
 * 派生值，不落盘。落盘的是两层结构，而调用方需要扁平结构；
 * 由各调用方自行组合会导致组合方式不一致。
 */
export interface ResolvedModel {
  /** 接口名，即 `providers` 的键。 */
  provider: string
  kind: ProviderKind
  model: string
  apiKey?: string
  baseUrl?: string
  headers?: Record<string, string>
  /**
   * 模型库中的对应条目，按「模型 id × 接口的 kind」查询，并合成该接口的价格（`StoredModel.price`）。
   * 两者都没有时为 undefined。
   */
  spec?: StoredCatalogEntry
  /** 用户为该模型选定的思考档位。undefined 表示未选择，不发送思考字段。 */
  effort?: EffortLevel
  transport?: TransportCapabilities
  /** 接口下该模型标为已下架（`StoredModel.delisted`）。 */
  delisted?: true
  /**
   * 云端型号所属对话分组。只用于确定接口是否已核实支持原生延迟工具加载；
   * 第三方接口与本地模型没有此字段。
   */
  group?: { id: string; name: string }
}

/**
 * 全局层的根目录。配置文件、全局记忆、全局技能都位于该目录下。
 *
 * 定义在 `@qywork/agent`：tools 的作用域解析与 agent 的凭证、位置判定使用同一个根目录，而这两个包
 * 位于更底层，无法引用本包。各自计算时，修改 `QYWORK_HOME` 会使配置与全局记忆位于两个不同的目录，
 * 凭证判定保护的也不再是实际的配置文件。
 */
export function configDir(): string {
  return globalScopeRoot()
}

export function configPath(): string {
  return join(configDir(), 'config.json')
}

export function dataPath(): string {
  return join(configDir(), 'qywork.sqlite3')
}

/**
 * 无可用模型时的拒绝文案。启动 run 的路径（`session.ask`、`run-control`、`team-run`）
 * 共用此常量；界面端在选择器空态与提交拦截处显示相同文案。
 */
export const NO_MODEL_MESSAGE = '未配置模型'

/**
 * 出厂配置：不预设任何模型，仅含空接口表与默认权限模式。首次启动即为未配置状态，
 * 由界面提示用户配置。
 */
const DEFAULT_CONFIG: QyConfig = {
  providers: {},
  mode: 'auto',
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 读取配置文件。文件不存在时返回默认配置；无法读取或无法解析时抛出，报错写明文件路径与解析器原文。
 *
 * 不要改为以默认配置继续：之后任何一次保存（设置页、`qy probe`、`qy init --force`）都会以默认配置
 * 整体覆盖原文件，接口与 API Key 随之丢失，而用户只是手工编辑时留下了一处语法错误。
 */
export async function loadConfig(): Promise<QyConfig> {
  const path = configPath()
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULT_CONFIG)
    throw new Error(
      `无法读取配置文件：${err instanceof Error ? err.message : String(err)}。文件：${path}`,
    )
  }

  let parsed: Partial<QyConfig>
  try {
    parsed = JSON.parse(raw) as Partial<QyConfig>
  } catch (err) {
    throw new Error(
      `配置文件无法解析，修复后重新启动：${err instanceof Error ? err.message : String(err)}。文件：${path}`,
    )
  }

  // 其余字段的取值由 `diagnoseConfig` 校验；`providers` 不是对象时后续每一处读取都会失败，因此在此停止。
  if (parsed.providers !== undefined && !isRecord(parsed.providers)) {
    throw new Error(`配置文件中的 providers 必须是对象，修复后重新启动。文件：${path}`)
  }
  const cfg: QyConfig = { ...structuredClone(DEFAULT_CONFIG), ...parsed }
  // 迁移只修改内存中的配置，下一次保存时随整份写回。
  for (const n of migrateCloudMediaSpecs(cfg)) log.warn('config', n)
  for (const n of migrateChannelMediaModels(cfg)) log.warn('config', n)
  return cfg
}

/** 删除接口下的一个生成型号与指向它的默认生成模型。 */
function dropMediaModel(cfg: QyConfig, name: string, id: string): void {
  delete cfg.providers[name]!.media![id]
  for (const output of MEDIA_OUTPUTS) {
    const ref = cfg.mediaDefaults?.[output]
    if (ref?.provider === name && ref.model === id) delete cfg.mediaDefaults![output]
  }
}

/**
 * 删除带上游协议的云端生成型号（云端规格中有 `kind`）及指向它们的默认生成模型：云端规格改为云端下发的参数表，
 * 电脑端不保存上游协议与渠道规格。这些条目只由云端同步写入，下一次同步型号清单时按清单重新写入。
 */
function migrateCloudMediaSpecs(cfg: QyConfig): string[] {
  const notices: string[] = []
  for (const [name, provider] of Object.entries(cfg.providers)) {
    for (const [id, stored] of Object.entries(provider?.media ?? {})) {
      const cloud = (stored?.spec as { cloud?: { kind?: unknown } } | undefined)?.cloud
      if (cloud?.kind === undefined) continue
      dropMediaModel(cfg, name, id)
      notices.push(`已删除云端生成型号 ${name} / ${id}，同步型号清单时按清单重新写入。`)
    }
  }
  return notices
}

/**
 * 删除协议不是有效值或保存了渠道规格的生成型号，及指向它们的默认生成模型：电脑端只支持内置的生成协议，
 * 型号规格只保存对应型号或云端规格。这些条目无法按其协议或规格发送请求。
 */
function migrateChannelMediaModels(cfg: QyConfig): string[] {
  const notices: string[] = []
  for (const [name, provider] of Object.entries(cfg.providers)) {
    for (const [id, stored] of Object.entries(provider?.media ?? {})) {
      const spec = stored?.spec as object | undefined
      if (
        stored?.kind !== speechModel.kind &&
        isMediaKind(stored?.kind) &&
        !(spec && typeof spec === 'object' && 'channel' in spec)
      )
        continue
      dropMediaModel(cfg, name, id)
      notices.push(`已删除生成型号 ${name} / ${id}：电脑端不支持该型号保存的协议或规格。`)
    }
  }
  return notices
}

/** 重命名遇到读方占用时的重试上限。读取配置只占用文件数十微秒。 */
const RENAME_RETRY_MS = 1000

/**
 * 整份写回配置文件。
 *
 * 先写入同目录的临时文件再重命名：直接覆盖时若进程在写入中途退出，文件处于截断状态，下次读取解析失败、
 * 回退到默认配置，接口与 key 全部丢失。重命名在同一卷上是原子操作，读方只会读取到旧文件或新文件。
 *
 * Windows 上目标文件正被另一个进程读取时重命名返回 EPERM / EBUSY（读方打开文件时不允许删除共享），
 * 因此在 `RENAME_RETRY_MS` 内短暂休眠后重试。
 */
export async function saveConfig(cfg: QyConfig): Promise<void> {
  const path = configPath()
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
    const deadline = Date.now() + RENAME_RETRY_MS
    for (;;) {
      try {
        await rename(temporary, path)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if ((code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= deadline) throw err
        await Bun.sleep(10)
      }
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * 解析模型应使用的接口与凭证。
 *
 * 规则：先查找声明了该模型的接口，未找到时归入当前接口。后者覆盖
 * 「同一厂商内更换模型」这一最常见的情形（例如在 DeepSeek 接口下于 v4-flash 与
 * v4-pro 之间切换）。不传模型名时取当前生效的「接口 × 模型」。
 *
 * 两个接口都声明了同一个模型时当前接口优先。不要改为
 * `Object.values(...).find(...)`：它取决于对象键的枚举顺序，用户选择 A 接口时
 * 请求可能发往 B，且保存顺序改变后结果随之改变。
 *
 * 多个接口都声明了该模型且均不是当前接口时，返回 undefined，不按枚举顺序选择：
 * 选错时端点、key、价目表同时改变且不报错，因此以解析失败交由调用方报错。
 * 该情形只在仅传模型名的入口（CLI `--model`、单轮指定、手动压缩）遇到多接口同名时出现；
 * 传 `ModelRef` 的路径已指定接口，不经过此处。
 *
 * 传 `ModelRef` 时接口已明确指定，不再推测：会话记录的接口与模型、生成调用指定的接口与模型写明的是
 * 「哪个接口的哪个模型」，再次推测只会改变用户指定的接口。
 *
 * 独立为函数是因为有多个消费方：`Session.resolveProfile` 决定本轮请求实际发往的接口，
 * `/api/models` 决定界面上该模型显示的协议与思考强度档位。
 * 两处各自实现时，界面显示该模型可调节思考，而实际协议不发送思考字段，
 * 控件选择后无效，且只在部分配置下出现。
 */
export function resolveModel(cfg: QyConfig, model?: string | ModelRef): ResolvedModel | undefined {
  const ref = typeof model === 'object' ? model : undefined
  const wanted = typeof model === 'object' ? model.model : (model ?? cfg.active?.model)
  // 既未指定模型、也没有当前默认模型时无法解析。
  if (wanted === undefined) return undefined

  let name: string | undefined
  if (ref) {
    name = ref.provider
  } else {
    const owners = Object.keys(cfg.providers).filter((n) => cfg.providers[n]?.models[wanted])
    const preferred = cfg.active?.provider
    if (preferred && owners.includes(preferred)) {
      name = preferred
    } else if (owners.length > 1) {
      // 多接口同名且均不是当前接口：不推测。见函数头说明。
      return undefined
    } else {
      name = owners[0] ?? preferred
    }
  }
  if (name === undefined) return undefined

  const provider = cfg.providers[name]
  if (!provider) return undefined
  const declared = provider.models[wanted]
  // 协议在此处合成一次：模型自带的协议优先，缺省时为接口的协议。下游只读取返回值的 `kind`。
  const kind = declared?.kind ?? provider.kind
  // 模型库中的覆盖按「模型 id × 协议」查询。无论接口是否声明过该模型都能取得：
  // 参数是模型在该协议上的属性，不是接口下模型配置项的属性。接口价格在此合成进同一个覆盖对象。
  const entry = cfg.catalog?.[catalogKey(wanted, kind)]
  const spec = declared?.price ? { ...entry, ...declared.price } : entry

  return {
    provider: name,
    kind,
    model: wanted,
    ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(provider.headers ? { headers: provider.headers } : {}),
    ...(declared?.effort ? { effort: declared.effort } : {}),
    ...(declared?.transport ? { transport: declared.transport } : {}),
    ...(declared?.group ? { group: declared.group } : {}),
    ...(spec ? { spec } : {}),
    ...(declared?.delisted ? { delisted: true as const } : {}),
  }
}

/**
 * 一次对话请求的接口画像：轮次与手动压缩共用，两处发出的请求使用同一组字段。
 *
 * 无法解析时抛出普通 `Error`，说明是接口不存在、模型配置在多个接口下还是未配置；已下架时抛出 `model_not_found`
 * 并按名称提及模型。不要发出请求后等待接口拒绝：云端网关的拒绝正文只有型号的对外编号，用户无法判断是哪一个模型。
 */
export function profileOf(cfg: QyConfig, target?: string | ModelRef): ProviderProfile {
  const stored = resolveModel(cfg, target)
  if (!stored) throw new Error(unresolvedMessage(cfg, target))
  if (stored.delisted) {
    throw new ProviderError({
      code: 'model_not_found',
      message: `「${modelLabel(cfg, stored)}」已下架，请换用其他模型`,
      provider: stored.kind,
    })
  }
  return resolvedProfile(stored)
}

/** 会话和画布共用实际选中的接口。只有内置云端接口使用网关请求体上限。 */
export function resolvedProfile(stored: ResolvedModel): ProviderProfile {
  return {
    kind: stored.kind,
    apiKey: stored.apiKey ?? '',
    model: stored.model,
    ...(stored.provider === CLOUD_PROVIDER ? { maxRequestBytes: CLOUD_MAX_REQUEST_BYTES } : {}),
    ...(stored.baseUrl ? { baseUrl: stored.baseUrl } : {}),
    ...(stored.headers ? { headers: stored.headers } : {}),
    ...(stored.spec ? { spec: stored.spec } : {}),
    ...(stored.transport ? { transport: stored.transport } : {}),
    // 首版只对已验证的自营云端 Claude（Anthropic Messages）渠道开启原生延迟工具加载；其他渠道保持现状。
    ...(stored.provider === CLOUD_PROVIDER &&
    stored.kind === 'anthropic_messages' &&
    stored.group?.name === '自营分组'
      ? { nativeToolDeferral: true as const }
      : {}),
  }
}

/** `resolveModel` 返回 undefined 的原因，与它的三种失败一一对应。 */
function unresolvedMessage(cfg: QyConfig, target: string | ModelRef | undefined): string {
  const providers = Object.keys(cfg.providers).join('、') || '（无）'
  if (typeof target === 'object')
    return `配置中没有名为「${target.provider}」的接口。可用：${providers}`
  const model = target ?? cfg.active?.model
  if (model === undefined) return NO_MODEL_MESSAGE
  const owners = Object.keys(cfg.providers).filter((name) => cfg.providers[name]?.models[model])
  if (owners.length > 1)
    return `模型 ${model} 同时配置在多个接口下（${owners.join('、')}），请在模型选择中指定接口`
  if (cfg.active?.provider)
    return `配置中没有名为「${cfg.active.provider}」的接口。可用：${providers}`
  return `配置中没有模型 ${model}`
}

/**
 * 「接口 × 模型」实际生效的模型规格：目录条目叠加模型库覆盖与该接口条目的 transport，
 * 与适配器（`buildAdapter`）的计算相同。模型列表与派发子 agent 时的档位校验读取它，
 * 不要在调用方另行拼装：两处结果不一致时，界面可选的档位与派发时接受的档位不同。
 */
export function modelSpecOf(cfg: QyConfig, ref: ModelRef): ModelSpec | undefined {
  const resolved = resolveModel(cfg, ref)
  if (!resolved) return undefined
  return applyTransportCapabilities(
    lookupModel(resolved.model, resolved.kind, undefined, resolved.spec?.base),
    resolved.transport,
    resolved.spec,
  )
}

/**
 * 模型窗口所在档的自动压缩比例，轮次启动、上下文面板与手动压缩各在使用前调用一次。
 *
 * 配置不合法（手工写入配置文件）时抛出错误码为 `invalid_request` 的 `ProviderError`，不改用缺省值：
 * 轮次与手动压缩在写入 run 之前终止，面板接口返回同一报错。不要改为抛出普通 `Error`：调用方按
 * `ProviderError.code` 取错误码，未分类的错误只能记为 `internal_error`。`provider` 取模型规格的协议，只用于诊断。
 * 写接口已拒绝不合法的值（`diagnoseConfig`），只有绕过写接口的修改会到达此处。
 */
export function compactPercentFor(
  cfg: QyConfig,
  spec: Pick<ModelSpec, 'contextWindow' | 'provider'>,
): number {
  const problems = compactPercentProblems(cfg.compactPercent)
  if (problems.length) {
    throw new ProviderError({
      code: 'invalid_request',
      message: `配置文件 ${configPath()} 中的自动压缩比例不合法：${problems.join('；')}`,
      provider: spec.provider,
    })
  }
  return compactPercentOf(spec.contextWindow, cfg.compactPercent)
}

/**
 * 闲时自动压缩的触发阈值（token），后台扫描与闲时压缩入口共用。
 *
 * 配置不合法（手工写入配置文件）时抛出错误码为 `invalid_request` 的 `ProviderError`，不改用缺省值。
 */
export function idleCompactionMinTokensFor(
  cfg: QyConfig,
  provider: ProviderKind = 'openai_chat_completions',
): number {
  const problems = idleCompactionMinTokensProblems(cfg.idleCompactionMinTokens)
  if (problems.length) {
    throw new ProviderError({
      code: 'invalid_request',
      message: `配置文件 ${configPath()} 中的闲时压缩触发阈值不合法：${problems.join('；')}`,
      provider,
    })
  }
  return idleCompactionMinTokensOf(cfg.idleCompactionMinTokens)
}

/** 一次生成请求所需的全部信息。派生值，不落盘。 */
export interface ResolvedMediaModel {
  onDevice?: true
  /** 接口名，即 `providers` 的键。 */
  provider: string
  model: string
  kind: MediaKind
  output: MediaOutput
  apiKey?: string
  baseUrl?: string
  headers?: Record<string, string>
  /** 保存的规格，取规格时传给 `lookupMediaModel`。 */
  spec?: StoredMediaSpec
  delisted?: true
}

/**
 * 解析本次使用的生成模型：指定时按指定的接口与模型查询，未指定时取该类别的默认模型。
 *
 * 指定的模型不在该接口的 `media` 表中或类别不一致时，返回 undefined，不回退到其他模型：
 * 调用方已指定模型，替换即改变调用方的选择，而生成按次计费。
 */
export function resolveMediaModel(
  cfg: QyConfig,
  output: MediaOutput,
  ref?: ModelRef,
): ResolvedMediaModel | undefined {
  const target = ref ?? cfg.mediaDefaults?.[output]
  if (!target) return undefined
  if (isSpeechRef(output, target) && !cfg.providers[target.provider]?.media?.[target.model])
    return installedSpeech() ? speechModel : undefined
  const provider = cfg.providers[target.provider]
  const stored = provider?.media?.[target.model]
  if (!provider || !stored || mediaKindOutput(stored.kind) !== output) return undefined
  return {
    provider: target.provider,
    model: target.model,
    kind: stored.kind,
    output,
    ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(provider.headers ? { headers: provider.headers } : {}),
    ...(stored.spec ? { spec: stored.spec } : {}),
    ...(stored.delisted ? { delisted: true as const } : {}),
  }
}

/** 已配置的生成模型。`isDefault` 表示它是该类别的默认模型。 */
export interface MediaModelEntry {
  onDevice?: true
  provider: string
  model: string
  kind: MediaKind
  output: MediaOutput
  isDefault: boolean
  /** 保存的规格，取规格时传给 `lookupMediaModel`。 */
  spec?: StoredMediaSpec
  /** 保存的显示名称，见 `StoredMediaModel.displayName`。 */
  displayName?: string
  delisted?: true
}

const isSpeechRef = (output: GenerateOutput, ref: ModelRef) =>
  output === speechModel.output &&
  ref.provider === speechModel.provider &&
  ref.model === speechModel.model

/** 按配置顺序列出生成模型，再加入当前执行设备安装的型号，不改写用户接口与默认选择。 */
export function listMediaModels(cfg: QyConfig): MediaModelEntry[] {
  const rows: MediaModelEntry[] = []
  for (const [provider, p] of Object.entries(cfg.providers)) {
    for (const [model, m] of Object.entries(p.media ?? {})) {
      const output = mediaKindOutput(m.kind)
      const d = cfg.mediaDefaults?.[output]
      rows.push({
        provider,
        model,
        kind: m.kind,
        output,
        isDefault: d?.provider === provider && d.model === model,
        ...(m.spec ? { spec: m.spec } : {}),
        ...(m.displayName ? { displayName: m.displayName } : {}),
        ...(m.delisted ? { delisted: true as const } : {}),
      })
    }
  }
  if (!cfg.providers[speechModel.provider]?.media?.[speechModel.model] && installedSpeech())
    rows.push({ ...speechModel, isDefault: false })
  return rows
}

/**
 * 模型选择中生成模型的名称：保存的显示名称；没有时为 `lookupMediaModel` 给出的名称（生成目录）；
 * 都没有时为型号 id。`/api/models` 的 `label` 与提供给大模型的生成模型清单使用同一名称。
 */
export function mediaModelLabel(
  m: Pick<MediaModelEntry, 'model' | 'displayName'>,
  spec: MediaModelSpec,
): string {
  return m.displayName ?? (spec.catalogued ? spec.displayName : m.model)
}

/**
 * 对话模型的名称：接口下保存的显示名称；没有时为模型库中的名称；模型库未收录时为型号 id。
 * `/api/models` 的 `label`、提供给大模型的已配置模型清单、子 agent 与角色清单、派发报错使用同一名称。
 * 不要让大模型按型号 id 判断模型：云端型号的 id 是对外编号，不含厂商与型号信息。
 */
export function modelLabel(cfg: QyConfig, ref: ModelRef): string {
  const saved = cfg.providers[ref.provider]?.models[ref.model]?.displayName
  if (saved) return saved
  const spec = modelSpecOf(cfg, ref)
  return spec && spec.catalogued !== false ? spec.displayName : ref.model
}

/**
 * 接口下为该模型保存的显示名称（`StoredModel.displayName` / `StoredMediaModel.displayName`，由云端同步写入）；
 * 没有时为 undefined。使用对话模型的类别（`isChatOutput`）按 `models` 查找，其余类别按 `media` 查找。
 * 向用户提及模型的文字经 `modelMention` 使用它。
 */
export function savedDisplayName(
  cfg: QyConfig,
  output: GenerateOutput,
  ref: ModelRef,
): string | undefined {
  const provider = cfg.providers[ref.provider]
  if (isSpeechRef(output, ref) && !provider?.media?.[ref.model]) return speechModel.displayName
  return isChatOutput(output)
    ? provider?.models[ref.model]?.displayName
    : provider?.media?.[ref.model]?.displayName
}

/**
 * 收集本机所有已知凭证明文，交给启动子进程的工具剥离。
 *
 * 收集所有接口的 key，不只是 `active` 接口的：用户配置三家接口就有三个 key，
 * 模型能读取哪一个与当前使用哪个模型无关。
 *
 * 按值剥离是唯一不依赖命名习惯的规则：用户把 key 复制到 `MY_STUFF` 时，
 * 只有按值匹配才能识别。因此该函数的用途是收集全部明文。
 *
 * 凭证的位置有三处：接口的 `apiKey`；接口请求头中名称形似凭证（`CREDENTIAL_NAME_PATTERN`）的值；
 * MCP server 的 `env` 与 `headers` 中名称形似凭证的值。后者不在本配置中，由持有已加载 MCP 配置的
 * 调用方传入 `mcp`。
 */
export function collectSecrets(
  cfg: QyConfig,
  mcp?: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>,
): { values: string[] } {
  const values = new Set<string>()
  const named = (entries: Record<string, string> | undefined) => {
    for (const [name, value] of Object.entries(entries ?? {})) {
      if (CREDENTIAL_NAME_PATTERN.test(name) && value) values.add(credentialValue(value))
    }
  }
  for (const p of Object.values(cfg.providers ?? {})) {
    if (p.apiKey) values.add(p.apiKey)
    named(p.headers)
  }
  for (const server of Object.values(mcp ?? {})) {
    named(server.env)
    named(server.headers)
  }
  return { values: [...values] }
}

/**
 * 去除认证方案前缀（`Bearer `、`Basic ` 等）后的值。
 *
 * 不要按整段请求头值匹配：命令输出中通常只出现令牌本身，整段值始终无法匹配。
 */
function credentialValue(raw: string): string {
  return /^[A-Za-z][\w-]*\s+(\S+)$/.exec(raw.trim())?.[1] ?? raw.trim()
}

/** 保存的对应型号不合法时返回原因：必须只含 `base`，且是与该型号协议同类别的生成目录 id。 */
function mediaBaseProblem(spec: object, kind: MediaKind): string | null {
  const { base, ...rest } = spec as { base?: unknown }
  if (Object.keys(rest).length) return '对应型号只能包含 base'
  const entry = typeof base === 'string' ? findMediaModel(base) : undefined
  return entry && mediaKindOutput(entry.kind) === mediaKindOutput(kind)
    ? null
    : 'base 必须是生成目录中与该型号同类别的型号'
}

/**
 * 配置合规性检查：仅检出结构性错误——此类配置落盘后会静默破坏后续请求。包含两类：
 * 思考档位与模型库枚举值须在允许集合内（越界值将原样发送至 provider 并返回 400，或导致
 * 对应字段不再发送）；`active` 须指向已存在的接口。两类均阻止保存（返回 422 且不落盘）。
 *
 * 缺少 API Key 不属此列，由 `diagnoseRunnable` 处理：若将其计为保存阻断，则「新增接口、
 * 新增模型、随后补填 Key」的配置顺序无法完成。返回空数组表示结构合规、允许落盘；
 * 本函数不校验 Key 的有效性。
 */
export function diagnoseConfig(cfg: QyConfig, invalidFields?: Set<string>): string[] {
  const problems: string[] = []
  // 诊断正文可能包含用户输入、模型名称和本机路径，运行日志只使用校验处指定的字段。
  function addProblem(field: string, ...messages: string[]): void {
    if (messages.length) invalidFields?.add(field)
    problems.push(...messages)
  }
  if (cfg.mode !== undefined && cfg.mode !== 'auto' && cfg.mode !== 'full') {
    addProblem('mode', '新对话默认权限必须是 auto 或 full')
  }
  if (
    cfg.updates !== undefined &&
    (!cfg.updates ||
      typeof cfg.updates.autoCheck !== 'boolean' ||
      typeof cfg.updates.autoDownload !== 'boolean')
  ) {
    addProblem('updates', '更新设置必须包含 autoCheck 和 autoDownload 布尔值')
  }
  // 非布尔值落盘后按真值判定，关闭会被读取为开启，而界面开关显示的是
  // 按另一种方式计算出的结果。
  if (cfg.browserEnabled !== undefined && typeof cfg.browserEnabled !== 'boolean') {
    addProblem('browserEnabled', 'browserEnabled 必须是 true 或 false')
  }
  if (cfg.desktopEnabled !== undefined && typeof cfg.desktopEnabled !== 'boolean') {
    addProblem('desktopEnabled', 'desktopEnabled 必须是 true 或 false')
  }
  if (cfg.desktopForeground !== undefined && typeof cfg.desktopForeground !== 'boolean') {
    addProblem('desktopForeground', 'desktopForeground 必须是 true 或 false')
  }
  if (cfg.officeEnabled !== undefined && typeof cfg.officeEnabled !== 'boolean') {
    addProblem('officeEnabled', 'officeEnabled 必须是 true 或 false')
  }
  if (cfg.mediaEnabled !== undefined && typeof cfg.mediaEnabled !== 'boolean') {
    addProblem('mediaEnabled', 'mediaEnabled 必须是 true 或 false')
  }
  if (cfg.remote !== undefined && typeof cfg.remote !== 'boolean') {
    addProblem('remote', 'remote 必须是 true 或 false')
  }
  if (cfg.idleCompaction !== undefined && typeof cfg.idleCompaction !== 'boolean') {
    addProblem('idleCompaction', 'idleCompaction 必须是 true 或 false')
  }
  if (
    cfg.officePython !== undefined &&
    (typeof cfg.officePython !== 'string' || !isAbsolute(cfg.officePython))
  ) {
    addProblem('officePython', 'officePython 必须是 Python 解释器的绝对路径')
  }
  // 不合法的比例落盘后，每一轮都在启动前以配置错误终止（`compactPercentFor`）。
  addProblem('compactPercent', ...compactPercentProblems(cfg.compactPercent))
  addProblem(
    'idleCompactionMinTokens',
    ...idleCompactionMinTokensProblems(cfg.idleCompactionMinTokens),
  )

  /*
   * 思考档位必须在词表里。
   *
   * 校验必须在此处进行：这是配置写入的唯一入口（`/api/config` 收到不合法内容时返回 422
   * 且不落盘）。不在词表中的值落盘后，下一轮会被原样发送给 provider，
   * 并返回 400，而错误信息中只有 provider 的原文。
   */
  for (const [name, p] of Object.entries(cfg.providers)) {
    // 接口的协议决定未单独声明协议的模型按哪种协议发送；不在词表中时每一轮都在装配适配器时失败。
    if (!PROVIDER_KINDS.includes(p.kind)) {
      addProblem(
        'providers.kind',
        `接口 ${name} 的协议 "${String(p.kind)}" 不是有效值。可选：${PROVIDER_KINDS.join('、')}`,
      )
    }
    // 缺少模型表时其余校验无法进行，按不合格项报告，不抛出：抛出使写接口返回 500 而不是 422。
    if (typeof p.models !== 'object' || p.models === null || Array.isArray(p.models)) {
      addProblem('providers.models', `接口 ${name} 的 models 必须是对象`)
      continue
    }
    for (const [id, m] of Object.entries(p.models)) {
      if (m.kind !== undefined && !PROVIDER_KINDS.includes(m.kind)) {
        addProblem(
          'models.kind',
          `${name} / ${id} 的协议 "${String(m.kind)}" 不是有效值。可选：${PROVIDER_KINDS.join('、')}`,
        )
      }
      if (m.effort !== undefined && !EFFORT_ORDER.includes(m.effort)) {
        addProblem(
          'models.effort',
          `${name} / ${id} 的思考强度 "${m.effort}" 不是有效值。\n` +
            `  可选：${EFFORT_ORDER.join('、')}\n` +
            `  这是**档位全集**；该模型实际支持的档位以官方目录和界面选项为准。`,
        )
      }
      if (m.transport?.effort !== undefined && typeof m.transport.effort !== 'boolean') {
        addProblem(
          'transport.effort',
          `${name} / ${id} 的 transport.effort 必须是 true 或 false。\n` +
            `  它只表示当前接口是否透传 effort，不定义模型有哪些档位。`,
        )
      }
      const levels = m.transport?.effortLevels
      if (
        levels !== undefined &&
        (!Array.isArray(levels) || levels.some((level) => !EFFORT_ORDER.includes(level)))
      ) {
        addProblem(
          'transport.effortLevels',
          `${name} / ${id} 的 transport.effortLevels 必须是有效思考档位数组。`,
        )
      }
      if (m.transport?.thinking !== undefined && !THINKING_MODES.includes(m.transport.thinking)) {
        addProblem('transport.thinking', `${name} / ${id} 的 transport.thinking 不是有效参数格式。`)
      }
      // 价格直接进入账本，不合法的值会使该接口全部用量记错。
      const price = m.price
      const scale = (price as { scale?: unknown } | undefined)?.scale
      if (price && scale !== undefined) {
        if (
          typeof scale !== 'number' ||
          !Number.isFinite(scale) ||
          scale <= 0 ||
          !CURRENCIES.includes(price.currency) ||
          Object.keys(price).some((k) => k !== 'scale' && k !== 'currency')
        ) {
          addProblem(
            'price.scale',
            `${name} / ${id} 的 price 为倍率时只包含正数 scale 与 currency（${CURRENCIES.join('、')}）。`,
          )
        }
      } else if (
        price !== undefined &&
        (!price ||
          !['input', 'output', 'cacheRead', 'cacheWrite'].every((k) => {
            const v = (price as unknown as Record<string, unknown>)[k]
            return typeof v === 'number' && Number.isFinite(v) && v >= 0
          }) ||
          !CURRENCIES.includes(price.currency))
      ) {
        addProblem(
          'price',
          `${name} / ${id} 的 price 必须包含非负数 input、output、cacheRead、cacheWrite 与 currency（${CURRENCIES.join('、')}）。`,
        )
      } else if (
        price &&
        'cacheWrite1h' in price &&
        !(
          typeof price.cacheWrite1h === 'number' &&
          Number.isFinite(price.cacheWrite1h) &&
          price.cacheWrite1h >= 0
        )
      ) {
        addProblem('price.cacheWrite1h', `${name} / ${id} 的 price.cacheWrite1h 必须是非负数。`)
      } else if (price && 'offPeak' in price && invalidOffPeak(price.offPeak)) {
        addProblem('price.offPeak', `${name} / ${id} 的 price.${OFF_PEAK_RULE}。`)
      } else if (price && 'longContext' in price && invalidTiers(price.longContext)) {
        addProblem(
          'price.longContext',
          `${name} / ${id} 的 price.longContext 必须是按阈值升序的数组，每档含正整数 thresholdTokens、非负数单价与 note。`,
        )
      }
      if (m.delisted !== undefined && m.delisted !== true)
        addProblem('delisted', `${name} / ${id} 的 delisted 只能为 true。`)
      if (m.displayName !== undefined && (typeof m.displayName !== 'string' || !m.displayName))
        addProblem('displayName', `${name} / ${id} 的 displayName 必须是非空字符串。`)
      if (
        m.group !== undefined &&
        (!m.group ||
          typeof m.group.id !== 'string' ||
          !m.group.id ||
          typeof m.group.name !== 'string' ||
          !m.group.name)
      )
        addProblem('group', `${name} / ${id} 的分组编号与名称必须是非空字符串。`)
      if (m.shortName !== undefined && (typeof m.shortName !== 'string' || !m.shortName))
        addProblem('shortName', `${name} / ${id} 的 shortName 必须是非空字符串。`)
      if (
        m.officialRatio !== undefined &&
        (!Number.isFinite(m.officialRatio) || m.officialRatio <= 0)
      )
        addProblem('officialRatio', `${name} / ${id} 的官方价倍率必须是正数。`)
      const check = m.transport?.toolCalls
      if (
        check !== undefined &&
        (!check ||
          !PROVIDER_KINDS.includes(check.kind) ||
          typeof check.model !== 'string' ||
          typeof check.baseUrl !== 'string' ||
          !TOOL_SCHEMA_MODES.includes(check.schema) ||
          !Number.isFinite(check.checkedAt) ||
          !['passed', 'failed', 'inconclusive'].includes(check.status))
      ) {
        addProblem(
          'transport.toolCalls',
          `${name} / ${id} 的 transport.toolCalls 不是有效工具检测记录。`,
        )
      }
    }
  }

  /*
   * 模型库中的枚举字段与键的协议维都必须在词表中。
   *
   * 不校验时错误大多是静默的：`thinking` 写错时 `effortIsTransmittable` 恒为 false，
   * 该模型的 effort 不再发送；`cacheRouting` 写错时缓存路由字段不再发送；
   * 键的协议维写错时该覆盖不匹配任何请求（查询方式见 `resolveModel`）。
   * 三种情形都不报错，而模型库界面原样显示用户填写的字符串，看似已生效。
   *
   * 文案必须写明修改位置：该检查会阻止 `qy exec` 启动，只说明取值无效而不说明修改位置时，
   * 用户未必有终端可用于排查。
   */
  const vocabularies = [
    ['thinking', THINKING_MODES],
    ['chatReasoningProtocol', CHAT_REASONING_PROTOCOLS],
    ['reasoningEcho', REASONING_ECHOES],
    ['cacheRouting', CACHE_ROUTINGS],
  ] as const
  for (const [key, entry] of Object.entries(cfg.catalog ?? {})) {
    const kind = key.slice(key.lastIndexOf('|') + 1)
    if (!PROVIDER_KINDS.includes(kind as ProviderKind)) {
      addProblem(
        'catalog.kind',
        `模型库的键 "${key}" 中的协议 "${kind}" 不是有效值。\n` +
          `  可选：${PROVIDER_KINDS.join('、')}\n` +
          `  该覆盖不会匹配任何请求。修改 ${configPath()} 中 "catalog" 下的键名。`,
      )
    }
    for (const [field, allowed] of vocabularies) {
      const value = (entry as Record<string, unknown>)[field]
      if (value === undefined) continue
      if (!(allowed as readonly string[]).includes(value as string)) {
        addProblem(
          `catalog.${field}`,
          `模型库 "${key}" 的 ${field} "${String(value)}" 不是有效值。\n` +
            `  可选：${allowed.join('、')}\n` +
            `  在设置 → 模型库中重新选择，或修改 ${configPath()} 中 "catalog" 下的对应字段。`,
        )
      }
    }
    // 对应型号不在模型库中时取得的是默认规格，与用户的选择不一致且不报错。
    if (
      entry.base !== undefined &&
      (typeof entry.base !== 'string' || !builtinCatalog().some((m) => m.id === entry.base))
    ) {
      addProblem(
        'catalog.base',
        `模型库 "${key}" 的对应型号 "${String(entry.base)}" 不在模型库中。\n` +
          `  在设置 → 模型中重新拉取并选择，或修改 ${configPath()} 中 "catalog" 下的 base。`,
      )
    }
    if (invalidOffPeak(entry.offPeak))
      addProblem('catalog.offPeak', `模型库 "${key}" 的 ${OFF_PEAK_RULE}。`)
    if (invalidTiers(entry.longContext))
      addProblem(
        'catalog.longContext',
        `模型库 "${key}" 的 longContext 必须是按阈值升序的数组，每档含正整数 thresholdTokens、非负数单价与 note。`,
      )
  }

  /*
   * 生成模型的协议必须在词表中，默认生成模型必须指向已存在且类别一致的配置项。
   * 前者错误时适配器无法分派；后者错误时生成工具未指定模型即无法解析，报告的却是「没有默认模型」。
   */
  for (const [name, p] of Object.entries(cfg.providers)) {
    for (const [id, m] of Object.entries(p.media ?? {})) {
      if (m?.kind === speechModel.kind || !isMediaKind(m?.kind)) {
        addProblem(
          'media.kind',
          `${name} / ${id} 的生成协议 "${String(m?.kind)}" 不是有效值。\n` +
            `  可选：${mediaKinds()
              .filter((kind) => kind !== speechModel.kind)
              .join('、')}\n` +
            `  修改 ${configPath()} 中该接口 "media" 下的对应条目。`,
        )
      }
      // 保存的规格直接决定请求字段与素材上限，不合法的规格会使画布开放接口不接受的素材。
      // 云端协议的参数表与单价都在云端规格中，没有规格时无法校验参数与报价。
      if (m && isMediaKind(m.kind) && isCloudMediaKind(m.kind) && m.spec === undefined) {
        addProblem(
          'media.spec.missing',
          `${name} / ${id} 缺少云端规格；退出账号后重新登录即可写入。`,
        )
      }
      if (m?.spec !== undefined && isMediaKind(m.kind)) {
        const problem = isCloudMediaKind(m.kind)
          ? cloudMediaSpecProblem(m.spec, m.kind)
          : m.spec && typeof m.spec === 'object' && 'base' in m.spec
            ? mediaBaseProblem(m.spec, m.kind)
            : '只能保存对应型号（base）'
        if (problem)
          addProblem(
            'media.spec',
            `${name} / ${id} 的规格不合法：${problem}。\n` +
              `  在设置 → 模型中重新拉取，或修改 ${configPath()} 中该条目的 "spec"。`,
          )
      }
      if (m?.delisted !== undefined && m.delisted !== true)
        addProblem('delisted', `${name} / ${id} 的 delisted 只能为 true。`)
      if (m?.displayName !== undefined && (typeof m.displayName !== 'string' || !m.displayName))
        addProblem('displayName', `${name} / ${id} 的 displayName 必须是非空字符串。`)
    }
  }
  for (const [output, ref] of Object.entries(cfg.mediaDefaults ?? {})) {
    const stored = ref ? cfg.providers[ref.provider]?.media?.[ref.model] : undefined
    if (!MEDIA_OUTPUTS.includes(output as MediaOutput)) {
      addProblem(
        'mediaDefaults.output',
        `默认生成模型的类别 "${output}" 不是有效值。可选：${MEDIA_OUTPUTS.join('、')}`,
      )
    } else if (!ref || !stored) {
      addProblem(
        'mediaDefaults.model',
        `默认生成模型 "${ref?.provider} / ${ref?.model}" 不在配置中。\n` +
          `  修改 ${configPath()} 中的 "mediaDefaults"。`,
      )
    } else if (!isMediaKind(stored.kind) || mediaKindOutput(stored.kind) !== output) {
      addProblem(
        'mediaDefaults.kind',
        `默认生成模型 "${ref.provider} / ${ref.model}" 不属于 ${output} 类别。`,
      )
    }
  }

  /*
   * 没有 active 不是致命问题：出厂即为该状态，也是保存中间状态（删除全部模型后保存）的合法形式。
   * 不能报告为 problem：`/api/config` PUT 遇到 problem 即返回 422 且不落盘，用户删除最后
   * 一个模型后将无法保存。未配置模型的拦截位于启动 run 的路径上（`no_model`），不在此处。
   */
  if (!cfg.active) return problems

  const stored = cfg.providers[cfg.active.provider]
  if (!stored) {
    const names = Object.keys(cfg.providers)
    addProblem(
      'active.provider',
      `配置中不存在名为 "${cfg.active.provider}" 的接口。\n` +
        `  已有接口：${names.length ? names.join('、') : '（无）'}\n` +
        `  修改 ${configPath()} 中的 "active.provider"，或运行 qy init 重建配置。`,
    )
  } else if (typeof stored.models === 'object' && !stored.models?.[cfg.active.model]) {
    // 默认模型不在其接口下时，新会话按该接口发送这个模型，而按模型名解析的入口（`qy doctor`、配置提醒）指向另一个接口。
    addProblem(
      'active.model',
      `默认模型 "${cfg.active.provider} / ${cfg.active.model}" 不在该接口的模型中。\n` +
        `  在设置 → 模型中重新选择默认模型，或修改 ${configPath()} 中的 "active"。`,
    )
  }

  return problems
}

/**
 * 运行前置检查：`active` 接口是否已配置 API Key。与 `diagnoseConfig` 区分——缺少 Key
 * 属配置过程中的合法中间态，仅阻止运行、不阻止保存：设置页据此提示，配置照常落盘；
 * `qy exec` 据此提前退出并给出配置文件路径，而非 provider 返回的 401。本机端点不要求 Key，
 * 判定与发送请求时相同（`isLocalEndpoint`）。`active` 指向不存在的接口属结构性错误，
 * 由 `diagnoseConfig` 处理。
 */
export function diagnoseRunnable(cfg: QyConfig): string[] {
  // 出厂没有 active 是正常状态。未配置模型的拦截位于启动 run 的路径上（no_model），不在此处。
  if (!cfg.active) return []
  const stored = cfg.providers[cfg.active.provider]
  if (!stored) return []
  if (stored.apiKey || isLocalEndpoint(stored.baseUrl)) return []
  return [
    `未配置 API Key：接口 "${cfg.active.provider}" 的 apiKey 为空。\n` +
      `  配置文件：${configPath()}\n` +
      `  推荐做法：运行 qy init\n` +
      `  或手动修改为：\n${indent(exampleProvider(cfg.active, stored))}`,
  ]
}

/**
 * 配置提醒：不阻断运行，但每次都须显示。
 *
 * 终端（`qy` 启动时打印）与设置页（按 markdown 渲染）共用同一份文案。
 * 因此正文使用 markdown（列表用 `- `，不用缩进和 `·`），处理方式也不能只给出命令行操作：
 * 桌面端用户不一定有终端可用，只写「运行 xxx 命令」的提醒对其无效。
 * 不为界面另写一份措辞：同一件事有两套文案时，修改容易遗漏其中一套。
 *
 * 与 `diagnoseConfig` 分开是因为调用方对两者的处置完全不同：
 * `qy exec` 遇到 `diagnoseConfig` 的问题会直接退出（没有 key 时无法发送请求，
 * 继续执行只会返回 401）。而模型未收录等提醒不应阻断执行，
 * 因此不能与配置错误合并。
 */
export function configNotices(cfg: QyConfig): string[] {
  const notices: string[] = []

  // 额外根目录配置错误时必须立即提示，不允许静默失效。
  // 配置后不生效是该字段最常见的失败方式。
  const extras = normalizeAdditionalDirectories(cfg.additionalDirectories)
  for (const p of extras.problems) notices.push(p)
  if (extras.dirs.length > 0) {
    // 不是错误，但必须每次提示：这些目录在工作区之外，模型可以读写。
    notices.push(
      `已开放工作区之外的 ${extras.dirs.length} 个目录（模型可读写）：\n` +
        extras.dirs.map((d) => `- ${d}`).join('\n'),
    )
  }

  /*
   * 当前模型不在内置目录中且没有实测能力时，必须提醒。
   *
   * 该问题由双端点冒烟测试发现：`gpt-5.4-mini` 不在目录中，
   * `lookupModel` 回退到 `unknownModel()` 的保守值，因此
   *
   * - 适配器从不请求推理（`thinking: 'none'` 时省略整个 reasoning 字段），
   *   实测 `reasoning_tokens` 恒为 0，而界面仍将其显示为支持思考的模型；
   * - 计价全部为零，`qy usage` 显示 $0，账本与实际不符。
   *
   * 两者都不报错。保守默认值本身正确（发送端点不支持的字段会使请求每次返回 400），
   * 缺少的是提示。对应 ARCHITECTURE §27「不能把『没测』写成『不支持』」一条。
   */
  const active = resolveModel(cfg)
  // 模型库中已有该模型的条目时不提醒：用户已明确填写模型规格。
  if (active && !active.spec) {
    const spec = lookupModel(active.model, active.kind)
    if (spec.catalogued === false) {
      notices.push(
        `模型 ${active.model} 不在内置目录中：\n` +
          `- 思考档位按当前接口的端点探测结果或模型规格配置确定\n` +
          `- 计价按 0 计算，用量显示为 $0\n` +
          `- 上下文窗口按 ${Math.round(spec.contextWindow / 1000)}K 计算，真实窗口更大时压缩会提前触发\n` +
          `\n端点探测可以检测当前接口接受的思考档位，无法取得窗口与价格；这些规格需在模型库对应条目中明确填写。`,
      )
    }
  }

  if (cfg.sandboxNetwork === 'deny') {
    // 已配置但本机没有沙箱时该配置完全不生效，必须提示：
    // 用户配置该项时预期模型执行的命令无法访问外网，而实际没有任何限制。
    notices.push(
      '配置中的 sandboxNetwork: "deny" 仅在具备内核沙箱的平台上生效' +
        '（Linux / WSL2 的 bubblewrap、macOS 的 seatbelt）。' +
        '本机档位见「权限与沙箱」一节，或 `qy config` 输出末行的「shell 沙箱」' +
        '；显示 none 即表示该配置未生效。',
    )
  }

  return notices
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
}

function exampleProvider(active: ModelRef, p: StoredProvider): string {
  return JSON.stringify(
    {
      active,
      providers: {
        [active.provider]: {
          kind: p.kind,
          apiKey: 'sk-你的key',
          ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
          models: { [active.model]: {} },
        },
      },
    },
    null,
    2,
  )
}
