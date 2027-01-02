/**
 * 设置相关的请求：模型配置、工作区、插件、定时任务、team.json。
 *
 * 这些请求只在打开对应面板时使用，与会话主链路无关，因此单独成为一个模块：
 * 它们的总代码量超过会话链路，混放会使阅读 store 的人误认为它们位于热路径上。
 */

import type {
  Attachment,
  CanvasInputModel,
  CloudModel,
  CompactPercentSetting,
  ConversationSummary,
  Currency,
  EffortLevel,
  EnvDependency,
  MediaKind,
  MediaOperation,
  MediaOutput,
  MediaParamDefinition,
  PermissionMode,
  ProviderKind,
  ScheduleView,
  StoredMediaSpec,
  ThinkingMode,
  ToolCallCheck,
  ToolSchemaMode,
} from '@qywork/core'
import { attachmentTypeOf, baseNameOf } from '@qywork/core'
import { createEffect, createRoot, createSignal, on } from 'solid-js'
import { ApiError, type QyClient } from '../client.ts'
import { client } from './client.ts'
import { homeClient, isLocalExecution, isRemoteWorkspace, switchingDevice } from './devices.ts'
import { tauriInvoke } from './shell.ts'
import { state } from './state.ts'
import { type WorkspaceInfo, workspace } from './ui.ts'

// ───────────────────────── 配置 ─────────────────────────

/** 指向一个具体模型的二元组。模型 id 本身可能含斜杠，因此不能拼接为一个字符串。 */
export interface ModelRef {
  provider: string
  model: string
}

/** 单个模型在接口下的配置项。 */
export interface RedactedModel {
  /** 该模型在本接口上使用的协议，缺省时为接口的协议；由拉取写入（服务端 `StoredModel.kind`）。 */
  kind?: ProviderKind
  maxOutputTokens?: number
  /** 保存时原样回传，避免覆盖探测得到的实测结果。 */
  capabilities?: unknown
  /**
   * 用户为该模型选定的思考档位。
   *
   * 与 `capabilities` 一样存放在模型配置项中：各模型的档位集合不同，若使用全局值，
   * 在 Claude 上选定的 `xhigh` 切换到 DeepSeek 后是该模型不支持的档位。
   */
  effort?: EffortLevel
  /** 当前接口端点对控制参数的传输校准结论；不写入全局模型目录。 */
  transport?: {
    effort?: boolean
    effortLevels?: EffortLevel[]
    thinking?: ThinkingMode
    toolCalls?: ToolCallCheck
  }
  /** 该接口的实际价格，拉取模型时写入。 */
  price?: ChatPrice
  /** 上一次拉取时第三方接口的计费清单中已没有该型号。 */
  delisted?: true
}

/** 接口下的生成模型。 */
export interface RedactedMediaModel {
  kind: MediaKind
  /** 拉取时由渠道目录得到的规格，或对应的生成目录型号 `{ base }`。 */
  spec?: StoredMediaSpec
  delisted?: true
}

/** 每百万 Token 的价格。 */
export interface ChatPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  currency: Currency
  /** 分时段折扣。此时四项单价是高峰价。 */
  offPeak?: { rate: number; peakWindowsUtc: [number, number][]; peakWeekdaysUtc: number[] }
}

/** 接口的对外结构：明文 key 不离开服务进程，只返回是否已设置。 */
export interface RedactedProvider {
  kind: string
  baseUrl?: string
  models: Record<string, RedactedModel>
  /** 该接口下的生成模型，键为模型 id。与 `models` 分开存放：输入框的模型选择只列出 `models`。 */
  media?: Record<string, RedactedMediaModel>
  hasApiKey: boolean
  /**
   * 只写字段。读接口从不返回它（返回的是上方的 `hasApiKey`），
   * 仅在用户于设置中输入新 key 时携带；不携带表示沿用服务端已有的 key。
   *
   * 写入类型定义是为了由编译器检查该字段：使用 `as Partial<...>` 强制转换时，键名拼错
   * 不会报错，保存成功而 key 未改变，直到下一次调用模型才失败。
   */
  apiKey?: string
}
/**
 * 服务端配置的对外结构。该类型是手工复制的副本，且有意不完整。
 *
 * 需要复制是因为无法引用：真源 `QyConfig` 位于 `@qywork/runtime`(L5)，界面只依赖
 * `@qywork/core`(L0)。不完整是因为 `sandboxNetwork` 只在具备内核沙箱的平台上生效，
 * 在 Windows 上显示该开关没有实际作用（见 CLAUDE.md B5）。
 *
 * 因此缺少该字段是有意的，但保存时不得因此清除它：保存使用
 * 整份 PUT，服务端 `mergeConfig` 通过 `{ ...current, ...incoming }` 保留客户端
 * 未知的键。该语义由 `server/src/api/config.test.ts` 中保留未知顶层字段的测试锁定，
 * 修改此处前先阅读该测试。
 */
export interface RedactedConfig {
  updates?: { autoCheck: boolean; autoDownload: boolean }
  /** 当前默认「接口 × 模型」。可省略：出厂不预设模型，删除最后一个模型后同样不存在。 */
  active?: ModelRef
  /**
   * 各类别的默认生成模型。规则与 `active` 相同：保存时以该字段为准，未携带即表示没有默认值，
   * 因此删除某一类别的全部模型时须删除该类别的键，所有类别均被删除时省略整个字段。
   */
  mediaDefaults?: Partial<Record<MediaOutput, ModelRef>>
  providers: Record<string, RedactedProvider>
  /**
   * 模型参数的覆盖项，键为「模型 id | 协议」。
   *
   * 界面上的模型库表格只读。字段结构的真源在服务端（`StoredCatalogEntry`），
   * 此处不重复定义，只保证整份 PUT 时原样回传，否则会被清除。端点校准写入
   * `providers[].models[].transport`，不影响这份全局规格。
   */
  catalog?: Record<string, Record<string, unknown>>
  // 思考档位不在顶层：它是「接口 × 模型」配置项的属性，见 `RedactedModel.effort`。
  mode?: PermissionMode
  additionalDirectories?: string[]
  envAllowList?: string[]
  /** 是否允许 agent 控制内置浏览器。字段缺失视为启用，仅显式 `false` 表示关闭。 */
  browserEnabled?: boolean
  /** 是否允许 agent 操作本机上的其他应用。仅显式 `false` 表示关闭。 */
  desktopEnabled?: boolean
  desktopForeground?: boolean
  /** 是否允许 agent 使用 `office` 工具。字段缺失视为启用，仅显式 `false` 表示关闭。 */
  officeEnabled?: boolean
  /** 是否允许 agent 使用画布与生成工具。字段缺失视为启用，仅显式 `false` 表示关闭。 */
  mediaEnabled?: boolean
  /** 自动压缩的触发比例，按窗口分三档（`COMPACT_TIERS`）；1M 档缺省 45，其余档缺省 80。 */
  compactPercent?: CompactPercentSetting
  /** 是否在会话闲置超过缓存有效期且占用超过触发阈值时后台自动压缩。字段缺失视为开启，仅显式 `false` 表示关闭。 */
  idleCompaction?: boolean
  /** 闲时自动压缩的触发阈值（token），缺省为 200,000（20 万）。 */
  idleCompactionMinTokens?: number
}
export interface ConfigPayload {
  path: string
  config: RedactedConfig
  /** 该配置的版本指纹，保存时原样回传给服务端，用于乐观并发校验（见 `saveServerConfig`）。 */
  version: string
  notices: string[]
  problems: string[]
  /** `envAllowList` 留空时实际生效的列表，由服务端下发（真源在 `tools/shell.ts`）。 */
  defaultEnvAllowList: string[]
}

export async function loadServerConfig(via: QyClient = client): Promise<ConfigPayload> {
  const payload = await via.api<ConfigPayload>('/api/config')
  // 模型目录只属于执行端，读取控制端的更新偏好时不刷新。
  if (via === client) await reloadModelCatalog()
  return payload
}

/** 本次保存中的接口改名关系；仅用于服务端回填密钥，不写入配置。 */
export interface ProviderRename {
  from: string
  to: string
}

/**
 * 一次操作失败时显示的文字。`client.api` 抛出的 `ApiError` 的消息已是服务端说明的原因；
 * 没有收到响应（状态 0）或消息为空时使用 `fallback`，即本次操作的结果（如「保存失败」）：
 * 连接中断由顶部的连接状态条显示，此处不再重复。
 */
export function explainApiError(e: unknown, fallback: string): string {
  if (e instanceof ApiError && e.status === 0) return fallback
  return (e instanceof Error ? e.message : String(e)) || fallback
}

/**
 * 保存配置。
 *
 * 服务端先执行 `diagnoseConfig` 再落盘，存在致命问题时返回 422 且不写入。
 *
 * 422 的消息是以「；」连接的不合格项（`ApiError` 取错误体的 `problems`）：保存失败时必须指明
 * 哪一项不合格，只显示「保存失败」无法使用。
 *
 * `baseVersion` 是本次编辑所基于的版本指纹；服务端发现配置已被其他位置修改时返回 409，
 * 由 `configStore` 重新读取并重放。409 原样抛出（`ApiError`），不在此处包装为字符串：
 * 调用方需要按状态码判断是否重试。
 */
export async function saveServerConfig(
  config: RedactedConfig,
  baseVersion?: string,
  renameProvider?: ProviderRename,
  via: QyClient = client,
): Promise<ConfigPayload> {
  try {
    await via.api<{ ok: boolean }>('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        config,
        ...(baseVersion ? { baseVersion } : {}),
        ...(renameProvider ? { renameProvider } : {}),
      }),
    })
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) throw e
    throw new Error(explainApiError(e, '保存失败'))
  }
  return loadServerConfig(via)
}

// ───────────────────────── 模型目录 ─────────────────────────

/** 接口下的一个模型。 */
export interface ModelOption
  extends Pick<Extract<CloudModel, { output: 'chat' }>, 'group' | 'shortName'> {
  chatToolSchema: ToolSchemaMode
  id: string
  /** Base URL 留空时使用的官方地址；未登记时省略。 */
  defaultBaseUrl?: string
  /** 完整显示名称，账号对话模型包含分组名称。 */
  label: string
  /** 官方价倍率或每百万 token 的输入、输出积分。 */
  price?: { scale: number } | { input: number; output: number }
  /** 该模型支持的思考强度档位。空数组表示当前链路无法调节，界面据此不显示档位开关。 */
  effortLevels: EffortLevel[]
  /** 用户为该模型选定的档位。null 表示未选择，不发送思考字段。与上一字段同源。 */
  effort: EffortLevel | null
  /** 计价币种。阿里 / 月之暗面 / 智谱三家官网按人民币标价，符号不能一律显示为 $。 */
  currency: Currency
  /**
   * 是否接受图片输入。`null` 表示没有依据，照常允许；仅 `false` 时隐藏
   * 图片附件入口。与上方字段同源，各模型不同，因此不经由握手下发。
   */
  vision: boolean | null
  /** 是否支持通过当前协议直接输入视频。 */
  video: boolean
  /** false 表示内置目录中没有该模型，来自用户自行配置的模型 id（自建端点 / 第三方接口）。 */
  known: boolean
  /** 渠道已不再提供该型号：选择器不列为可选，只用于显示仍在使用它的会话与历史轮次的名称。 */
  delisted?: true
}

/** 一个接口。名称由用户在设置中指定，选择器按名称分组。 */
export interface ProviderModels {
  name: string
  models: ModelOption[]
}

/**
 * 模型库中的一条记录，即一个模型的参数。
 *
 * 模型库与接口相互独立：模型库描述模型的窗口、价格与支持的思考档位，接口描述
 * 使用的端点与 key。因此该类型不含任何接口字段。
 *
 */
export interface LibraryModel {
  id: string
  label: string
  versionNames?: readonly string[]
  contextWindow: number
  /** `null` 表示该模型的输出上限未经测定，请求中不发送该字段。 */
  maxOutputTokens: number | null
  /** 是否接受图片输入。`null` 表示厂商规格页未注明，不表示不支持。 */
  vision: boolean | null
  /** null = 厂商尚未公布单价。 */
  input: number | null
  output: number | null
  /** 缓存命中价。 */
  cacheRead: number | null
  /** 缓存写入价（5 分钟档）。 */
  cacheWrite: number | null
  currency: Currency
  effortLevels: EffortLevel[]
  /** 未选择强度时是否思考。 */
  thinksByDefault: boolean
  /**
   * 价格的例外说明：分时段折扣、长上下文分档计价。上方各项价格是厂商公布的标准价。
   * 它是能力边界，必须显示：只显示一个数字时与账单不一致，
   * 差价可达两倍。
   */
  priceNotes?: string[]
  /** 内置目录中的型号。只有内置型号能作为对应型号；用户添加的条目同样按厂商分组。 */
  builtin: boolean
}

export interface LibraryVendor {
  id: string
  displayName: string
  models: LibraryModel[]
}

/** 生成操作。与服务端生成目录的 `MediaOperation` 同一组值。 */
export type MediaOperationName = MediaOperation

/** 接口下的一个生成模型。 */
export interface MediaModelOption extends CanvasInputModel {
  onDevice?: true
  provider: string
  id: string
  kind: MediaKind
  output: MediaOutput
  label: string
  operations: MediaOperationName[]
  isDefault: boolean
  /** false 表示生成目录中没有该模型，参数表使用协议默认值。 */
  known: boolean
  /** 画布生成面板上的参数控件：目录中标注了界面名称的参数。 */
  params: MediaParamOption[]
  /** 上一次拉取时渠道已不再提供该型号，生成时被拒绝。 */
  delisted?: true
}

/** 生成面板上的一个参数控件。取值约束与服务端的参数校验使用同一份目录。 */
export type MediaParamOption = MediaParamDefinition & { label: string }

/** 生成目录中的一条记录。`params` 每行一个参数，与发给模型的文字相同。 */
export interface MediaLibraryModel {
  id: string
  label: string
  vendor: string | null
  kind: MediaKind
  /** 由服务端模型目录给出的接入方式。 */
  kinds: MediaKind[]
  output: MediaOutput
  operations: MediaOperationName[]
  maxImages: number
  maxVideos: number
  maxAudios?: number
  params: string[]
}

export interface ModelCatalog {
  /** 可选项：配置中实际存在的接口 × 模型。 */
  providers: ProviderModels[]
  /** 已配置的生成模型。不能用于对话，输入框的模型选择不读取它。 */
  media: MediaModelOption[]
  /** 内置生成目录。添加模型时据此识别生成模型，模型库的生成类页签显示该目录。 */
  mediaLibrary: MediaLibraryModel[]
  /** 当前默认「接口 × 模型」。可省略：出厂不预设模型时该字段不存在。 */
  active?: { provider: string; model: string }
  /** 模型参数表，不是可选列表：按接口下已添加的模型 id 从此处查询参数。 */
  library: LibraryVendor[]
}

/** 模型列表按需获取：并非每个会话都会打开选择器，无需在启动时请求。 */
export async function loadModels(): Promise<ModelCatalog> {
  return client.api<ModelCatalog>('/api/models')
}

/**
 * 模型目录：配置的派生状态，全应用只有一份。
 *
 * 它由服务端按配置中的「接口 × 模型」实时计算：窗口、档位、思考参数的判定都在
 * `@qywork/ai` 中，界面无法引用，因此只能来自服务端。
 *
 * 失效点位于统一的配置读取路径上（`loadServerConfig`），保存回执同样经过此处。
 * 读取配置可能采用外部写入的值，因此不能只在当前页面保存后刷新目录。
 * 各组件分别持有永不失效的缓存时，实测结果：设置页校准思考参数并写回配置后，
 * 输入区的目录仍是启动时获取的版本，档位需要重新加载整个页面才出现。
 */
const [modelCatalog, setModelCatalog] = createSignal<ModelCatalog | null>(null)
/** 获取失败的原因。此时模型列表为空，界面上等同于没有其他模型可选。 */
const [modelCatalogError, setModelCatalogError] = createSignal<string | null>(null)
const [modelCatalogLoading, setModelCatalogLoading] = createSignal(false)
let catalogSeq = 0

export { modelCatalog, modelCatalogError, modelCatalogLoading }

/**
 * 模型在界面上的名称：取模型目录中该接口下的显示名称（`/api/models` 的 `label`），与输入框的模型选择相同；
 * 目录中没有时（尚未同步到本机配置、已下架或已删除）为型号本身。按「接口 × 型号」查找，不要只按 id 查找：
 * 两个接口提供同一型号 id 时名称可能不同。
 */
export function modelName(provider: string, id: string): string {
  const catalog = modelCatalog()
  return (
    catalog?.providers.find((p) => p.name === provider)?.models.find((m) => m.id === id)?.label ??
    catalog?.media.find((m) => m.provider === provider && m.id === id)?.label ??
    id
  )
}

/** 首次有组件使用时获取一次。已取得或正在获取时不重复请求。 */
export function ensureModelCatalog(): Promise<void> {
  if (modelCatalog() || modelCatalogLoading()) return Promise.resolve()
  return reloadModelCatalog()
}

export async function reloadModelCatalog(): Promise<void> {
  // 以最后发出的请求为准。写盘后发出的请求才能取得新目录，而更早发出的请求
  // 可能更晚返回，不比对序号会用落盘前的目录覆盖落盘后的目录。
  const seq = ++catalogSeq
  setModelCatalogLoading(true)
  try {
    const next = await loadModels()
    if (seq !== catalogSeq) return
    setModelCatalog(next)
    setModelCatalogError(null)
  } catch (e) {
    if (seq === catalogSeq) {
      setModelCatalogError(e instanceof Error ? e.message : '模型列表加载失败')
    }
  } finally {
    if (seq === catalogSeq) setModelCatalogLoading(false)
  }
}

/**
 * 最近一次配置落盘（`config.changed`）的帧序号，`observeModelCatalog` 监听它重新读取。
 * 取帧序号，使连续两次落盘都触发监听。
 */
export const [configChange, setConfigChange] = createSignal<number | null>(null)

/**
 * 配置落盘（`config.changed`）与重新连接时重新读取模型目录；目录尚未被任何组件使用时不读取。
 *
 * 由入口在挂载后调用，不在模块顶层执行：顶层的 effect 会随 import 在单测中运行并发起请求。
 * 重新连接时也读取：断线期间的 `config.changed` 已丢失。
 */
export function observeModelCatalog(): () => void {
  const refresh = () => {
    if (modelCatalog() || modelCatalogLoading()) void reloadModelCatalog()
  }
  return createRoot((dispose) => {
    let connected = state.connection === 'ready'
    createEffect((wasReady: boolean) => {
      const ready = state.connection === 'ready'
      if (ready && !wasReady) {
        // 登录页与画布在握手前即可读取目录。首次只补读失败的请求，重连才重新取已加载的目录。
        if (!connected && modelCatalogLoading()) return false
        if (modelCatalogError()) void reloadModelCatalog()
        else if (connected) refresh()
        connected = true
      }
      return ready
    }, connected)
    createEffect(on(configChange, refresh, { defer: true }))
    return dispose
  })
}

// ───────────────────────── 连接测试 ─────────────────────────

/**
 * 一次探测的结果。
 *
 * `probes` 是每一步的原始结论，而不只是最终汇总，以便核查结论：
 * 只给出「支持思考：是」时，结论有误也无从排查。
 *
 * `detail` 由服务端脱敏后下发：它是 provider 的原始错误消息，可能包含
 * 请求 URL 乃至凭证。
 */
export interface ProbeStep {
  name: string
  ok: boolean
  detail: string
  /** true 表示该步骤未实际验证任何能力（本协议下客户端不发送该字段）。 */
  skipped?: boolean
  /** 已发请求，但只得到超时、限速或上游暂不可用。 */
  inconclusive?: boolean
}
export interface ProbeOutcome {
  toolCalls?: ToolCallCheck
  effortSource: 'catalog' | 'probe'
  reachable: boolean
  /** 当前链路上无法探测的能力项。与「已探测但被拒绝」含义不同，不能合并显示。 */
  untested: 'effort'[]
  /** 已尝试但未形成能力结论；不得显示为「不支持」。 */
  inconclusive: 'effort'[]
  effortLevels: EffortLevel[]
  thinking?: ThinkingMode
  thinkingObserved: boolean
  probes: ProbeStep[]
}
export interface ProbeResult {
  outcome: ProbeOutcome
  /** 当前接口端点的传输校准；不包含未探测的能力项。 */
  transport: NonNullable<RedactedModel['transport']>
}

/**
 * 实测指定接口下的指定模型。
 *
 * 探测的是已落盘的配置，不是界面上的草稿：请求体只携带名称，key 由服务端读取。
 * 允许探测草稿就需要端点接收临时的明文 key，即新增一条 key 的上行路径。
 *
 * 该操作会发送连接、档位与两轮工具契约请求，因此只由用户点击按钮触发。
 */
export function probeModel(provider: string, model: string): Promise<ProbeResult> {
  return scheduleWrite('/api/probe', {
    method: 'POST',
    body: JSON.stringify({ provider, model }),
  })
}

/** 拉取得到的一个型号。字段与服务端 `PulledModel` 一致，不含电脑端不会收到的渠道规格 `spec`。 */
export type PulledModel =
  | {
      id: string
      output: 'chat'
      kind?: ProviderKind
      known: boolean
      base?: string
      price?: ChatPrice
    }
  | {
      id: string
      output: MediaOutput
      kind: MediaKind
      known: boolean
      base?: string
    }
  | { id: string; output: 'unknown' }

export interface PullResult {
  /** `pricing` 是第三方接口的完整计费清单，只有它可以用来标记已下架。 */
  source: 'pricing' | 'models'
  models: PulledModel[]
}

/** 读取已保存接口上的型号、参数与价格。只读，不写配置；key 由服务端读取。 */
export function pullModels(provider: string): Promise<PullResult> {
  return client.api<PullResult>('/api/models/pull', {
    method: 'POST',
    body: JSON.stringify({ provider }),
  })
}

/** 当前项目。 */
export function loadWorkspace(): Promise<WorkspaceInfo | null> {
  return client.api<WorkspaceInfo | null>('/api/workspace')
}

/**
 * 本机已知的工作区列表（账本中出现过的工作区）。
 *
 * 用于「最近打开」，无需每次通过目录选择器查找。
 */
export interface KnownWorkspace {
  id: string
  /** 由远程监听器提供时缺少本字段与会话数。 */
  rootPath?: string
  name: string
  createdAt?: number
  lastOpenedAt: number
  unavailable?: boolean
  /** 该工作区下的会话数。统计口径与会话列表一致：不含机器会话与已归档会话。 */
  conversations: number
  /** 置顶时间。缺少该键表示未置顶。置顶项排在列表最前。 */
  pinnedAt?: number
}
export function loadKnownWorkspaces(
  via: QyClient = homeClient,
): Promise<{ workspaces: KnownWorkspace[] }> {
  return via.api<{ workspaces: KnownWorkspace[] }>('/api/workspaces')
}

/** 远程监听器要求显式给出项目，且须与路径中的项目相同，不能使用自动附带的当前项目。 */
const projectPath = (id: string, action = '', explicit = !isLocalExecution()) => {
  const target = encodeURIComponent(id)
  const path = `/api/workspaces/${target}${action}`
  return explicit ? `${path}?ws=${target}` : path
}

/**
 * 从列表中移除一个项目。
 *
 * 该操作是隐藏而非删除。服务端只设置 `removed_at` 标记：文件、会话、消息、run
 * 均保持不变，重新添加同一路径即全部恢复。目录本身也不改动：账本记录的是
 * 打开过哪些项目，不管理项目中的文件。
 *
 * 移除当前项目时返回同一事务中取得的目标项目和会话列表；非当前项目无需切换。
 */
export async function removeKnownWorkspace(
  id: string,
  via: QyClient = client,
): Promise<WorkspaceSnapshot | null> {
  const result = await via.api<{ next: WorkspaceSnapshot | null }>(projectPath(id), {
    method: 'DELETE',
  })
  return result.next
}

/**
 * 置顶 / 取消置顶。目标状态由调用方指定，而不是切换：并发时切换可能得到相反的结果。
 */
export function pinKnownWorkspace(
  id: string,
  pinned: boolean,
  via: QyClient = client,
): Promise<{ ok: boolean }> {
  return via.api<{ ok: boolean }>(projectPath(id), {
    method: 'PATCH',
    body: JSON.stringify({ pinned }),
  })
}

/** 重命名时显式指定目标项目，不使用当前打开的项目。旧设备的 PATCH 只接受置顶状态。 */
export async function renameKnownWorkspace(
  id: string,
  name: string,
  via: QyClient,
): Promise<string> {
  const unsupported = '此设备不支持重命名项目，请更新 QyWork'
  try {
    const result = await via.api<{ ok: true; name: string }>(projectPath(id, '', true), {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    })
    if (result?.ok !== true || typeof result.name !== 'string' || !result.name.trim())
      throw new Error(unsupported)
    return result.name
  } catch (e) {
    if (
      e instanceof ApiError &&
      (e.status === 405 || (e.status === 422 && e.message.includes('pinned')))
    )
      throw new Error(unsupported)
    throw e
  }
}

/**
 * 归档该项目当前的全部会话：从会话列表中移除，数据保持不变，
 * 此后新建的会话照常显示。
 *
 * 返回归档条数而不是布尔值：界面上必须能区分「0 条」与「成功」。
 */
export function archiveWorkspaceChats(
  id: string,
  via: QyClient = client,
): Promise<{ archived: number }> {
  return via.api<{ archived: number }>(projectPath(id, '/archive'), {
    method: 'POST',
  })
}

/**
 * 在系统文件管理器中定位该项目的目录。
 *
 * 只有桌面外壳具备该能力（经由 Rust 侧的 `reveal_workspace`）。浏览器 / 手机端
 * 无法使用，因此不显示该入口，而不是显示一个点击即报错的按钮（B5）。
 */
export function revealWorkspace(path: string): Promise<void> {
  return tauriInvoke<void>('reveal_workspace', { path })
}

/** 在系统文件管理器中选中一个本机文件；调用方只在桌面端提供入口。 */
export function revealFile(path: string): Promise<void> {
  return tauriInvoke<void>('reveal_file', { path })
}

/**
 * 将一个本机目录添加为项目，并将其置于「最近打开」的首位。
 *
 * 添加与切换使用同一条路径：服务端执行 upsert，已存在时更新 `last_opened_at`，不存在时插入一行。
 * 拆分为两个端点会形成两条写入同一字段的路径，而该字段正是分支监听与缺省 `?ws=` 的判据。
 */
export interface WorkspaceInput {
  /** 本机已存在的目录。与 `treeId` 均省略时在 `~/.qywork/workspaces/<name>/` 新建目录。 */
  path?: string
  /** 安卓系统目录授权的标识，只在授权所在的设备上有效。不与 `path` 同时给出。 */
  treeId?: string
  /** 显示名。省略且提供了 `path` 或 `treeId` 时沿用原项目名或取目录名。均省略时返回 422。 */
  name?: string
}

export interface WorkspaceSnapshot {
  workspace: { id: string; name: string; rootPath: string }
  conversations: ConversationSummary[]
  seq: number
}

export function addWorkspace(input: WorkspaceInput | { id: string }): Promise<WorkspaceSnapshot> {
  return client.api<WorkspaceSnapshot>('/api/workspaces', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

// ───────────────────────── 插件安装 ─────────────────────────

/**
 * 技能、MCP 服务、记忆与插件的变更序号，列出这些内容的页面据此重新读取。
 * 技能与 MCP 的写请求（`scheduleWrite`）完成后、会话中修改这些内容的工具执行完毕后递增。
 */
export const [extensionsRevision, setExtensionsRevision] = createSignal(0)
export function invalidateExtensions(): void {
  setExtensionsRevision((value) => value + 1)
}

/**
 * 安装插件即把一个本机已存在的目录复制到全局的 `plugins/` 目录。
 *
 * 没有 registry，因此不提供从市场安装；也有意不支持 `git clone <任意 URL>`：
 * 那等于从网络获取一段代码并在下次加载时运行。用户先自行 clone 并检查内容，
 * 再指定该目录；多出的这一步使用户能看到所安装的内容。
 */
/** 插件只有一个全局目录，因此安装与卸载都不指定层。 */
export function installPlugin(path: string): Promise<{ ok: boolean; id: string }> {
  return scheduleWrite('/api/plugins/install', {
    method: 'POST',
    body: JSON.stringify({ path }),
  })
}
export function uninstallPlugin(id: string): Promise<{ ok: boolean }> {
  return scheduleWrite(`/api/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** 打开系统目录选择器。用户取消时返回 null：取消不是错误。 */
export function pickWorkspace(): Promise<string | null> {
  return tauriInvoke<string | null>('pick_workspace')
}

/** 打开系统文件选择器，可多选。取消时返回空数组：取消不是错误。 */
export function pickFiles(): Promise<string[]> {
  return tauriInvoke<string[]>('pick_files')
}

// ───────────────────────── 定时任务 ─────────────────────────

export interface SchedulesPayload {
  schedules: ScheduleView[]
  /** 由服务端下发，不由各客户端分别定义：它是功能前提，不是补充说明。 */
  runtimeOnly: string
}

export function loadSchedules(): Promise<SchedulesPayload> {
  return client.api<SchedulesPayload>('/api/schedules')
}

async function scheduleWrite<T>(path: string, init: RequestInit): Promise<T> {
  try {
    return await client.api<T>(path, init)
  } catch (e) {
    throw new Error(explainApiError(e, '操作失败'))
  } finally {
    if (path.startsWith('/api/skills') || path.startsWith('/api/mcp')) invalidateExtensions()
  }
}

export function updateSchedule(
  id: string,
  s: Partial<ScheduleView>,
): Promise<{ schedule: ScheduleView }> {
  return scheduleWrite(`/api/schedules/${id}`, { method: 'PUT', body: JSON.stringify(s) })
}
export function deleteSchedule(id: string): Promise<{ ok: boolean }> {
  return scheduleWrite(`/api/schedules/${id}`, { method: 'DELETE' })
}
/** 立即运行一次。不更新 lastRunAt：试运行不应取消当天的自动触发。 */
export function runScheduleNow(id: string): Promise<{ ok: boolean; conversationId: string }> {
  return scheduleWrite(`/api/schedules/${id}/run`, { method: 'POST' })
}

export interface TeamRaw {
  path: string
  exists: boolean
  raw: string
}
export function loadTeamRaw(): Promise<TeamRaw> {
  return client.api<TeamRaw>('/api/team/raw')
}
export async function saveTeamRaw(raw: string): Promise<{ ok: boolean }> {
  try {
    return await client.api<{ ok: boolean }>('/api/team/raw', {
      method: 'PUT',
      body: JSON.stringify({ raw }),
    })
  } catch (e) {
    throw new Error(explainApiError(e, '保存失败'))
  }
}

// ───────────────────────── 记忆与技能 ─────────────────────────

// 记忆是 `<作用域>/memory/*.md`，技能是 `<作用域>/skills/<name>/`，都是普通文件。
// agent 可以随时通过工具写入，因此用户在界面上也必须能查看与删除；以下接口用于消除这一不对称。

/**
 * 记忆 / 技能 / MCP / 插件所属的层。
 *
 * - `builtin` 随程序发布，只读，不在界面上显示（服务端目前没有内容）。
 * - `project` 是工作区的 `.agents/`，随仓库保存，其他 CLI 也能读取。
 * - `global` 是 `~/.qywork/`，跨工作区。
 *
 * 优先级为 `builtin > project > global`，同名时优先级高的层生效。解析在服务端完成：
 * 界面上列出的条目必须与模型实际加载的条目一致，前端不得另行计算。
 */
export type Scope = 'builtin' | 'project' | 'global'

/**
 * 可写的两层，顺序即界面上标签页的顺序。内置层随程序发布，写入的内容会在下次升级时丢失。
 *
 * 标签只在此处定义：各页分别硬编码时，同一层在记忆页与 MCP 页的名称可能不同，
 * 用户无法得知它们是同一层。
 */
export const WRITABLE_SCOPES: { id: Scope; label: string }[] = [
  { id: 'global', label: '全局' },
  { id: 'project', label: '项目' },
]

export interface ScopeDir {
  scope: Scope
  dir: string
}

export interface MemoryEntry {
  key: string
  preview: string
  scope: Scope
  /**
   * 覆盖该条目的层，未被覆盖时为 null。
   *
   * 列表返回全部层的全部条目，而不是去重后的结果：设置页按层分列，
   * 去重会使被项目层覆盖的全局记忆从界面上消失。实际生效的条目由该字段判断。
   */
  shadowedBy: Scope | null
}
export function loadMemory(): Promise<{ dirs: ScopeDir[]; entries: MemoryEntry[] }> {
  return client.api<{ dirs: ScopeDir[]; entries: MemoryEntry[] }>('/api/memory')
}
export function deleteMemory(key: string, scope: Scope): Promise<{ ok: boolean }> {
  return scheduleWrite(`/api/memory/${encodeURIComponent(key)}?scope=${scope}`, {
    method: 'DELETE',
  })
}

export interface SkillMeta {
  name: string
  description: string
  /** 技能目录的绝对路径。技能在界面上只读，用户据此找到修改位置。 */
  dir: string
  scope: Scope
  /** 覆盖该技能的层。同名技能只加载优先级最高的一个。 */
  shadowedBy: Scope | null
}
export function loadSkills(): Promise<{ dirs: ScopeDir[]; skills: SkillMeta[] }> {
  return client.api<{ dirs: ScopeDir[]; skills: SkillMeta[] }>('/api/skills')
}
/** 将本机已存在的技能目录整体复制到指定层。 */
export function importSkill(
  scope: Scope,
  path: string,
): Promise<{
  ok: boolean
  installed: { name: string; dir: string; active: boolean; effective: SkillMeta }[]
}> {
  return scheduleWrite('/api/skills/import', {
    method: 'POST',
    body: JSON.stringify({ scope, path }),
  })
}

export interface SkillSourceListing {
  path: string
  parent: string | null
  selected: string | null
  entries: { name: string; path: string; directory: boolean }[]
  locations: { name: string; path: string; directory: boolean }[]
}

/** 本机统一选择器；安装仍经由 /api/skills/import。 */
export function listSkillSources(path?: string): Promise<SkillSourceListing> {
  return tauriInvoke<SkillSourceListing>('list_skill_sources', { path: path ?? null })
}
/** 按目录名删除，而不是前置元信息中的 name：两者可以不同，而磁盘上只有目录。 */
export function deleteSkill(dirName: string, scope: Scope): Promise<{ ok: boolean }> {
  return scheduleWrite(`/api/skills/${encodeURIComponent(dirName)}?scope=${scope}`, {
    method: 'DELETE',
  })
}

// ───────────────────────── MCP ─────────────────────────

/**
 * 已连接的 server 及其提供的工具。
 *
 * `failures` 与 `unsupported` 与成功项一起返回：只提供 prompts 的 server 会
 * 连接并握手成功、注册 0 个工具且不报任何错误；已配置但未产生任何工具的状态
 * 是本页最需要显示的状态。
 */
export interface McpServerRow {
  name: string
  scope: Scope
  serverInfo: { name?: string; version?: string }
  protocolVersion: string
  unsupported: string[]
  tools: { name: string; description: string }[]
}
export interface McpPayload {
  configPath: string
  files: { scope: Scope; path: string }[]
  servers: McpServerRow[]
  failures: { server: string; reason: string }[]
  /**
   * 已配置的 server 清单（含未连接成功的项）。不列出时它们会从界面上消失。
   * `disabled`：配置中显式设置了 `enabled: false`。
   * `pendingCommand`：项目配置中尚未启用的服务将要运行的命令，经模型询问并取得同意后启用。
   */
  configured: { name: string; scope: Scope; disabled?: boolean; pendingCommand?: string }[]
  error: string | null
}
export function loadMcp(): Promise<McpPayload> {
  return client.api<McpPayload>('/api/mcp')
}

/** 运行环境：QyWork 调用的外部程序是否已安装。服务端每次请求时重新探测。 */
export async function loadEnvironment(): Promise<EnvDependency[]> {
  return (await client.api<{ environment: EnvDependency[] }>('/api/host/environment')).environment
}

/**
 * 当前实际可调用的工具清单。输入区 `@` 与设置页都应以 `/api/tools` 为真源：
 * 它只列出注册成功的 MCP / 插件工具，不把清单中已声明但进程未启动的工具列为可调用。
 */
export interface ToolMeta {
  name: string
  category: string
  summary: string
  source: string
}
export function loadTools(): Promise<{ tools: ToolMeta[] }> {
  return client.api<{ tools: ToolMeta[] }>('/api/tools')
}

/** 将本机一份已有配置中的 server 合并到指定层。同名时不覆盖，服务端返回 409。 */
export function importMcp(
  scope: Scope,
  path: string,
): Promise<{
  ok: boolean
  names: string[]
  saved: boolean
  activation: { connected: boolean; failures: { server: string; reason: string }[] }
}> {
  return scheduleWrite(`/api/mcp/import?scope=${scope}`, {
    method: 'POST',
    body: JSON.stringify({ path }),
  })
}
/** 从指定层的 mcp.json 中删除一个 server 并刷新连接。 */
export function deleteMcp(name: string, scope: Scope): Promise<{ ok: boolean }> {
  return scheduleWrite(`/api/mcp/${encodeURIComponent(name)}?scope=${scope}`, {
    method: 'DELETE',
  })
}

// ───────────────────────── 附件 ─────────────────────────

/** 使用发起选择时的项目和会话。隧道可移除 Content-Length，文件长度随请求参数传递。 */
export async function uploadAttachment(
  file: File,
  conversationId: string,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Attachment> {
  if (switchingDevice()) throw new Error('正在切换设备')
  if (!file.size) throw new Error('空文件')
  const name = baseNameOf(file.name)
  const query = new URLSearchParams({
    conversation: conversationId,
    ws: workspaceId,
    size: String(file.size),
  })
  const remote = isRemoteWorkspace()
  const { attachment: a } = await client.api<{ attachment: Attachment }>(
    `/api/attachments?${query}`,
    {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-attachment-name': encodeURIComponent(name),
      },
      body: file,
    },
  )
  if (
    a?.name !== name ||
    a.size !== file.size ||
    a.type !== attachmentTypeOf(name) ||
    typeof a.mime !== 'string' ||
    typeof a.path !== 'string' ||
    !a.path ||
    (remote && !a.path.endsWith(`/attachments/${conversationId}/${baseNameOf(a.path)}`))
  ) {
    throw new Error('附件回执与上传文件不符')
  }
  return a
}

/**
 * 按路径获取附件的原始字节，供界面显示。
 *
 * 返回 blob URL，使用完毕必须调用 `URL.revokeObjectURL`，否则解码后的位图
 * 会一直占用内存，直到整页刷新。
 *
 * 不直接把地址交给 `<img src>`：`<img>` 无法携带 Authorization 头，
 * 而把令牌放入 URL 会使其随日志留存。
 *
 * 文件不存在与超过预览上限均返回 null：两者在界面上的处理相同（无法显示，
 * 改为显示文件名），无需区分。
 */
export async function attachmentBlobUrl(
  path: string,
  conversation = state.activeConversation,
  ws = workspace()?.id,
): Promise<string | null> {
  if (!conversation || !ws || switchingDevice()) return null
  try {
    const query = new URLSearchParams({ path, conversation, ws })
    const res = await client.raw(`/api/attachments/raw?${query}`, { redirect: 'error' })
    if (!res.ok) return null
    return URL.createObjectURL(await res.blob())
  } catch {
    return null
  }
}

// ───────────────────────── 窗口控制 ─────────────────────────

/**
 * 最小化 / 最大化 / 关闭。
 *
 * 关闭系统装饰后，这三个操作没有其他入口。只有桌面端有窗口：
 * `isDesktopShell()` 为假时界面不渲染这组按钮，而不是渲染点击即报错的按钮。
 */
export function windowMinimize(): Promise<void> {
  return tauriInvoke<void>('window_minimize')
}
/** 返回切换后的状态：true 表示当前为最大化。 */
export function windowToggleMaximize(): Promise<boolean> {
  return tauriInvoke<boolean>('window_toggle_maximize')
}
export function windowClose(): Promise<void> {
  return tauriInvoke<void>('window_close')
}
export function windowIsMaximized(): Promise<boolean> {
  return tauriInvoke<boolean>('window_is_maximized')
}

// ───────────────────────── 语音输入 ─────────────────────────

/**
 * 浏览器内置的语音识别构造器。
 *
 * 语音输入与模型无关，也不经过服务端：`SpeechRecognition` 是浏览器
 * 自带的能力，识别结果直接是文字，追加到草稿即可。后端没有 STT 通路，
 * 不要在后端查找。
 *
 * 特性检测不通过时返回 null，界面据此不渲染麦克风按钮：Tauri 的 WebView2
 * 不一定提供该 API，而点击后无响应的按钮会被理解为功能故障。
 */
export interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  start(): void
  stop(): void
  abort(): void
  onresult:
    | ((e: {
        resultIndex: number
        results: {
          length: number
          [i: number]: { isFinal: boolean; [j: number]: { transcript: string } }
        }
      }) => void)
    | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}

export function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = globalThis as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}
