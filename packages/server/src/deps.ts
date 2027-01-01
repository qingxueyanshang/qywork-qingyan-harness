/**
 * 指令处理共用的依赖集合。
 *
 * 独立成文件以避免循环依赖：`commands.ts` 调用 `run-control.ts` 与 `team-run.ts`，
 * 而后两者都需要该类型。放在任一方都会使两个模块互相 import。
 */

import { type PortEntry, provide } from '@qywork/agent'
import { CLOUD_PROVIDER, type ConversationId, deviceFeatures } from '@qywork/core'
import { type OfficeHost, OfficeStatusPort, type QyConfig } from '@qywork/runtime'
import type { ContentStore, Store } from '@qywork/store'
import {
  androidTimelineAvailable,
  androidVideoDecoder,
  BrowserPort,
  BrowserSearchPort,
  CloudSkillPort,
  desktopVideoDecoder,
  LockedSkillsPort,
  MobileOfficePort,
  type MobilePython,
  OfficePort,
  RenderPort,
  SquarePort,
  TimelineExportPort,
  VideoDecoderPort,
} from '@qywork/tools'
import type { ServerWebSocket } from 'bun'
import type { BrowserCoordinator } from './browser/coordinator.ts'
import type { MobileBrowser } from './browser/mobile/index.ts'
import type { EventBus } from './bus.ts'
import type { CanvasService } from './canvas/service.ts'
import type { CommandTaskTable } from './command-tasks/table.ts'
import type { DesktopCoordinator } from './desktop/coordinator.ts'
import type { AndroidRenderer } from './render/android.ts'
import type { RenderQueue } from './render/queue.ts'
import type { RunManager } from './runs.ts'
import type { SubagentRegistry } from './subagents.ts'

/**
 * **此处不含 `workspaceRoot`。**
 *
 * 运行目录是会话的属性，不是连接的属性，由
 * `workspaceRootOf(store, conversationId)` 实时查询（`@qywork/store`）。
 * 不要在此处设置进程级常量：设置后一个进程只能服务一个项目，切换项目必须重启；
 * 而同一条会话可以同时在桌面端和手机上打开，当前工作区不应由连接决定。
 */
export interface CommandDeps {
  ws: ServerWebSocket<SocketData>
  store: Store
  content: ContentStore
  config: QyConfig
  bus: EventBus
  runs: RunManager
  /** 运行中的子 agent。生命期跟随会话，因此它与 `runs` 同级，不归属于任务派发通道。 */
  subagents: SubagentRegistry
  /**
   * 转入后台的命令。理由同 `subagents`：命令的生命期不归属任何一轮。
   * 未传入时会话中的 `run_command` 没有 `background` 参数，前台等待不会提前结束。
   */
  commands?: CommandTaskTable
  /**
   * 内置浏览器的控制协调器。**没有原生宿主时不传入**：会话装配据此决定
   * 本轮是否提供浏览器能力，不提供必然报错的端口。
   */
  browser?: BrowserCoordinator
  mobileBrowser?: MobileBrowser
  /**
   * 电脑控制的协调器。**没有宿主凭据时不传入**：会话装配据此决定本轮是否提供
   * 桌面能力；用户是否启用由协调器按配置实时判定。
   */
  desktop?: DesktopCoordinator
  /** 画布服务：会话中的 `canvas` 工具与界面共用同一实例。未传入时会话中没有 `canvas` 工具。 */
  canvas?: CanvasService
  /** Office 执行程序的宿主。会话按其当前是否提供端口决定是否注册 `office`。 */
  office?: OfficeHost
  /** 页面渲染的任务队列：Office 工具经它请求后台渲染窗口绘制页面。未传入时无法查看页面。 */
  renders?: RenderQueue
  mobileRenderer?: AndroidRenderer
  /** 从云端读取当前的型号与倍率并写入配置。未配置云端地址时不传入。 */
  syncCloudPrices?: () => Promise<void>
  /** 会话的内置技能读取端口，沿用该会话已用过的技能版本；未登录时为 null，空清单仍需处理其他账号的历史标记。 */
  builtinSkills?: (conversationId: ConversationId) => CloudSkillPort | null
  /** 工作区 `workspaceRoot` 的创作广场端口；未登录时为 null。未配置云端地址时不传入。 */
  squarePort?: (workspaceRoot: string) => SquarePort | null
}

/** 主会话、成员和面板共用同一判定。每次装配各自持有控制身份，不将手机网页当作桌面搜索宿主。 */
export async function hostPortsOf(
  deps: Pick<
    CommandDeps,
    'config' | 'office' | 'renders' | 'browser' | 'mobileBrowser' | 'mobileRenderer'
  >,
  owner: ConversationId,
  workspaceId: string | null,
): Promise<PortEntry[]> {
  const features = deviceFeatures(process.platform)
  const ports: PortEntry[] = []
  if (features.office && deps.office) {
    const status = deps.office.status()
    if (status.enabled && !status.available) await deps.office.refresh()
    ports.push(...officePortsOf(deps.office, deps.renders))
  }
  if (!workspaceId) return ports
  const media = deps.config.mediaEnabled !== false
  if (process.platform === 'android') {
    const mobile = deps.mobileBrowser
    const [decoder, timeline, browser, renderer] = await Promise.all([
      media && androidVideoDecoder(),
      media && androidTimelineAvailable(),
      deps.config.browserEnabled !== false && mobile?.refresh(),
      deps.config.officeEnabled !== false && deps.mobileRenderer?.port(),
    ])
    if (decoder) ports.push(provide(VideoDecoderPort, decoder))
    if (timeline) ports.push(provide(TimelineExportPort, { available: androidTimelineAvailable }))
    if (browser && mobile?.available())
      ports.push(provide(BrowserPort, mobile.portFor(owner, workspaceId)))
    const enabled = () => deps.config.officeEnabled !== false
    if (features.mobileOffice && enabled()) {
      ports.push(provide(MobileOfficePort, { enabled }))
      if (renderer) ports.push(provide(RenderPort, renderer))
    }
    return ports
  }
  const worker = media && deps.office?.decoder?.()
  if (worker) ports.push(provide(VideoDecoderPort, desktopVideoDecoder(worker)))
  if (deps.config.browserEnabled !== false && deps.browser?.available()) {
    ports.push(
      provide(BrowserPort, deps.browser.portFor(owner, workspaceId)),
      provide(BrowserSearchPort, deps.browser.searchPortFor(owner, workspaceId)),
    )
  }
  return ports
}

/**
 * 会话装配时的 Office 端口：状态端口始终附带（运行环境一节据此写明文档库是否可用）；宿主当前提供端口时
 * 附带 `OfficePort`，否则工具不注册。
 *
 * 开关开启而文档库不可用时先重新探测：模型或用户在上一轮之后以命令安装了文档库时，本轮即注册 `office`，
 * 不要求重启或打开设置页。探测只读取已安装的包与注册表（本机实测约 0.12 秒），可用时不重新探测。
 */
function officePortsOf(office: OfficeHost, renders?: RenderQueue): PortEntry[] {
  const port = office.port()
  return [
    provide(OfficeStatusPort, { status: () => office.status() }),
    ...(port ? [provide(OfficePort, port)] : []),
    ...(renders ? [provide(RenderPort, renders)] : []),
  ]
}

/**
 * 会话装配时的内置技能端口：本轮经云端接口（`provider`）发送时附带读取端口；经其他接口发送时只附带技能清单
 * （`LockedSkillsPort`），上下文末尾据此标明这些技能本轮不可用。读取端口不能附带给其他接口：标记只由云端网关替换，
 * 发往其他接口时模型取得的只是标记，同名的本地技能也会被内置技能覆盖。
 */
export function builtinSkillPortOf(
  deps: Pick<CommandDeps, 'builtinSkills'>,
  provider: string | undefined,
  conversationId: ConversationId,
): PortEntry[] {
  const port = deps.builtinSkills?.(conversationId)
  if (!port) return []
  return provider === CLOUD_PROVIDER
    ? [provide(CloudSkillPort, port)]
    : [provide(LockedSkillsPort, { packages: port.packages })]
}

/** 会话装配时的创作广场端口：本机已登录云端账号时附带，否则 `square` 不注册。 */
export function squarePortOf(
  deps: Pick<CommandDeps, 'squarePort'>,
  workspaceRoot: string,
): PortEntry[] {
  const port = deps.squarePort?.(workspaceRoot)
  return port ? [provide(SquarePort, port)] : []
}

/** 每条 WebSocket 连接各自的状态。握手前 `authed` 为 false。 */
export interface SocketData {
  id: string
  authed: boolean
  /** 在升级时由监听器写入，不采信客户端的 origin。 */
  remoteClient?: boolean
  /** 升级请求属于应用的同源回环连接。远程监听器不能设置。 */
  localAndroid?: boolean
  mobilePython?: MobilePython
  remoteToken?: string
  releaseGrant?: () => void
  origin: 'desktop' | 'mobile' | 'cli' | 'external'
  /**
   * 该连接对应的原生宿主类型。`null` 表示普通配对客户端。
   *
   * **由服务端在升级时按 URL 路径判定并固定**，不读取客户端自报的任何字段：三类帧
   * （聊天指令、浏览器资源操作、桌面控件操作）经由三条完全不同的处理路径，
   * 依据自报字段区分等于允许任何已配对客户端注册为宿主。
   */
  native: 'browser' | 'desktop' | null
  /**
   * 远程查看连接（`/browser/view`）所查看的页面 id，其余连接为 `null`。由服务端在升级时按 URL 写入，
   * 该连接只承载画面与输入，不解析聊天指令。
   */
  view: string | null
  /** 升级成功的时刻，关闭时用于计算连接的持续时长。 */
  openedAt: number
}
