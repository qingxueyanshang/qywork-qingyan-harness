/**
 * `qy serve`：本地 HTTP 与 WebSocket 服务。
 *
 * 桌面端与手机端连接同一个服务、使用同一套协议。桌面端不经由 Tauri IPC 取得数据，
 * 它是本服务的一个 Web 客户端：手机端因此无需第二套后端，两端的能力也不会出现差异。
 *
 * 绑定地址由调用方决定（`qy serve` 默认 127.0.0.1）。手机经云端隧道访问（`cloud/remote.ts`），
 * 不直接连接本服务。任何监听地址上令牌鉴权都是强制的（见 pairing.ts）。
 */

import { mkdirSync, opendirSync } from 'node:fs'
import { join } from 'node:path'
import { lookupMediaModel } from '@qywork/ai'
import type {
  AgentEvent,
  ClientCommand,
  ConversationId,
  EventEnvelope,
  HelloFrame,
  TunnelPush,
} from '@qywork/core'
import {
  BROWSER_VIEW_PATH,
  CHAT_OUTPUT_PARAMS,
  conversationSummary,
  isChatOutput,
  log,
  NATIVE_BROWSER_PATH,
  NATIVE_DESKTOP_PATH,
} from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import {
  acquireExtensions,
  cancelMediaTask,
  collectResourceGarbage,
  collectSecrets,
  configDir,
  createOfficeHost,
  listMediaModels,
  releaseExtensions,
  resolveChatModel,
  resolveMediaModel,
  savedDisplayName,
} from '@qywork/runtime'
import type { ProcessExitObservation, ScheduleClaim, Store } from '@qywork/store'
import {
  ContentStore,
  contentPathFor,
  getConversation,
  getWorkspace,
  getWorkspaceByPath,
  listPanelTabs,
  listWorkspaces,
  loadToolImages,
  markProviderRequestWaiting,
  mediaTaskUsage,
  nextScheduledAt,
  recoverStaleRuns,
  upsertWorkspace,
} from '@qywork/store'
import { androidTimelineAvailable, detectMobilePython, type MobilePython } from '@qywork/tools'
import type { ServerWebSocket } from 'bun'
import { uiMediaPort } from './api/canvas.ts'
import { watchConfig } from './api/config.ts'
import { handleApi, json } from './api/index.ts'
import { createPythonTerminalApi } from './api/python-terminal.ts'
import { announcePet } from './appearance.ts'
import { serveArt } from './art.ts'
import { BrowserBridge } from './browser/bridge.ts'
import { browserCapability } from './browser/capability.ts'
import { BrowserCoordinator } from './browser/coordinator.ts'
import { createAndroidBrowser } from './browser/mobile/index.ts'
import { browserPages, browserTabsOf, publishBrowserTabs } from './browser/remote/pages.ts'
import { watchUploads } from './browser/remote/uploads.ts'
import { BrowserView } from './browser/remote/view.ts'
import { EventBus } from './bus.ts'
import { CanvasService } from './canvas/service.ts'
import { CloudAccount } from './cloud/account.ts'
import { watchCharges } from './cloud/charges.ts'
import { watchRunEnds } from './cloud/notify.ts'
import { cloudOrigin } from './cloud/origin.ts'
import { RemoteAccess } from './cloud/remote.ts'
import { remoteBrowserPages, remoteBrowserUrl, remoteFileCheck } from './cloud/remote-browser.ts'
import { remoteTransfer } from './cloud/remote-transfer.ts'
import { renameCloudConversations } from './cloud/rename.ts'
import { watchRequestProgress } from './cloud/request-progress.ts'
import { cloudSkillPort, usedSkillVersions } from './cloud/skills/port.ts'
import { CommandTaskTable } from './command-tasks/table.ts'
import { handleCommand, reject } from './commands.ts'
import { forkWithAttachments } from './conversations/fork.ts'
import type { SocketData } from './deps.ts'
import { DesktopBridge } from './desktop/bridge.ts'
import { desktopCapability } from './desktop/capability.ts'
import { DesktopCoordinator } from './desktop/coordinator.ts'
import { createGitWatch } from './git-watch.ts'
import { handleHello } from './handshake.ts'
import { CORS_HEADERS, hostLabel, type WebSource, withCors } from './http-util.ts'
import { startIdleCompaction } from './idle-compaction.ts'
import { extractToken, Pairing, timingSafeEqual } from './pairing.ts'
import { servePluginUi } from './plugin-ui.ts'
import { type PowerPort, startPowerGuard } from './power.ts'
import { sanitizeProcessExitObservation } from './process-exit.ts'
import { AndroidRenderer } from './render/android.ts'
import { RenderQueue } from './render/queue.ts'
import { compactConversation, submitMessage, topLevelPanelEnvelope } from './run-control.ts'
import { RunManager } from './runs.ts'
import { startScheduler } from './scheduler.ts'
import { squarePort } from './square/port.ts'
import { SubagentRegistry } from './subagents.ts'

export interface ServeOptions {
  store: Store
  config: QyConfig
  /**
   * 正文库。未传入时在主账本旁打开一个（`:memory:` 账本对应内存正文库）。
   * 超出预算的工具输出写入此处，模型用 read_resource 读取。
   */
  content?: ContentStore
  /**
   * 启动时作为项目的目录。
   *
   * 未传入是合法的，且与传入进程 cwd 含义不同。未传入时由服务端决定：
   * 账本中有项目时使用最近打开的项目，没有任何项目时创建默认工作区。
   *
   * 不要以进程 cwd 作为默认值：桌面外壳的 cwd 是安装目录或 `src-tauri`，
   * 登记后会产生一个用户未请求的项目。
   */
  workspaceRoot?: string
  port: number
  host: string
  /** 网页的来源；未提供时只提供 API，其余路径返回纯文本。 */
  web?: WebSource
  /** 由外部注入的令牌（桌面外壳启动 sidecar 时经标准输入交付），未传入时自行生成。 */
  token?: string
  /**
   * 原生宿主连接的凭据（桌面外壳启动 sidecar 时经标准输入交付）。
   *
   * 一份凭据用于两条宿主路径：`/native/browser` 与 `/native/desktop` 由同一个桌面外壳进程发起，
   * 同一次启动只有一个随机值；宿主类型由服务端按 URL 路径判定，不采用客户端自报的字段。
   *
   * 未传入时两条路径都不存在：宿主连接一律拒绝，浏览器控制与电脑控制两项能力都不发布。
   * 不要为它设置默认值：有默认值即任何人都能注册宿主。
   */
  hostKey?: string
  updateHostKey?: string
  /** 桌面外壳观察到的上一个 qy serve 进程的终态，仅用于本次启动时回收孤儿 run。 */
  previousProcessExit?: ProcessExitObservation
  /**
   * 调度 tick 间隔，毫秒。缺省为 `SCHEDULER_TICK_MS`。
   *
   * 仅用于让回归测试以真实计时器驱动生产环境的推进路径，避免等待时间达到分钟级。
   * 不要用它调节生产精度：到期判定以分钟为单位，修改此值只会增加无效的 tick。
   */
  schedulerTickMs?: number
  /** 后台闲时压缩的扫描间隔，毫秒。仅用于回归测试。 */
  idleCompactionTickMs?: number
  /**
   * 系统电源接口。传入时任务运行期间阻止系统睡眠，并按下一次定时任务唤醒系统，见 `power.ts`。
   * 未传入时不调整系统电源状态：回归测试创建的服务不应向本机登记请求与唤醒定时器。
   */
  power?: PowerPort
  /** 电源状态的同步间隔，毫秒。理由同 `schedulerTickMs`，仅用于回归测试。 */
  powerTickMs?: number
  /**
   * 是否连接云端隧道（推送通道与远程访问）。只有 `qy serve` 传入 true。
   *
   * 缺省不连接：测试与脚本启动的服务常读取用户的真实配置，设备密钥与桌面端相同，
   * 连接后云端会关闭桌面端正在使用的隧道（同一设备只保留一条）。
   */
  remote?: boolean
  /** 浏览器动作之后等待页面静默的两个上限，毫秒。缺省为 `NETWORK_IDLE_MS` 与 `SETTLE_CEILING_MS`，仅用于回归测试。 */
  browserSettle?: { networkIdleMs?: number; ceilingMs?: number }
}

/** 首次运行时创建的工作区名称。已写入磁盘的目录名是历史事实，不要修改（D2）。 */
const DEFAULT_WORKSPACE_NAME = '默认工作区'

/**
 * HTTP 入口的资源安全上限，不是图片或视频的模型能力上限。
 *
 * 仅当浏览器无法取得绝对路径时（手机经云端访问电脑），附件才上传到本机服务，按流写入磁盘；桌面拖入始终只传路径。
 * 上限与云端隧道的请求体上限相同，按手机拍摄的视频设定，同时阻止已配对客户端以无上限的请求耗尽磁盘。
 * 具体模型更小的限制由 Provider 凭证或请求判定。
 */
const MAX_HTTP_REQUEST_BODY_BYTES = 4 * 1024 * 1024 * 1024

/**
 * 决定启动时使用的项目，是首次运行时项目选择的唯一权威。
 *
 * 三种来源，优先级从高到低：
 *
 * 1. 显式传入根目录：直接使用（`qy serve --cwd <目录>` 是 CLI 的常规用法）。
 * 2. 账本中已有项目：使用最近打开且目录可用的项目。目录全部失效时等待用户选择。
 *    首次之后的每次启动都经由此条，因此用户在界面中切换过的项目不会被启动目录替换。
 *    它与侧栏顺序无关：侧栏按「置顶 > 添加先后」稳定排列，不随切换重排。
 * 3. 没有任何项目：在 `~/.qywork/workspaces/默认工作区/` 创建一个。
 *
 * 第 3 条不能省略：无条件登记启动目录时，桌面端的启动目录是 QyWork 的源码树，
 * 首次运行得到的默认项目将是本仓库。
 *
 * 使用 `mkdirSync` 创建目录：账本行与目录必须同时存在，异步创建会产生一段
 * 「行已存在、目录尚未创建」的时间窗，期间任何工具调用都因根目录不存在而失败。
 */
function bootstrapWorkspace(store: Store, explicitRoot?: string): string | null {
  if (explicitRoot) {
    const name = explicitRoot.split(/[\\/]/).filter(Boolean).pop() ?? 'workspace'
    const known = getWorkspaceByPath(store, explicitRoot)
    upsertWorkspace(store, explicitRoot, known?.name ?? name)
    return explicitRoot
  }

  const projects = listWorkspaces(store, 'recent')
  for (const project of projects) {
    try {
      opendirSync(project.rootPath).closeSync()
    } catch {
      continue
    }
    if (project !== projects[0]) upsertWorkspace(store, project.rootPath, project.name)
    return project.rootPath
  }

  const rootPath = join(configDir(), 'workspaces', DEFAULT_WORKSPACE_NAME)
  if (projects.length || getWorkspaceByPath(store, rootPath)) return null
  mkdirSync(rootPath, { recursive: true })
  log.info('server', '首次运行，已创建默认工作区', { rootPath })
  upsertWorkspace(store, rootPath, DEFAULT_WORKSPACE_NAME)
  return rootPath
}

export function serve(opts: ServeOptions) {
  const bus = new EventBus()
  watchConfig(opts.config, () => {
    if (origin && cloud) void mobileBrowser?.identify(origin, cloud.skillAccount())
    void mobileRenderer?.identify(cloud?.skillAccount() ?? null)
    remote.sync()
    bus.publish({ type: 'config.changed' })
  })
  // 运行中的子 agent 与 run 同级：它们的生命周期跟随会话，而非派发它们的那一轮。
  const subagents = new SubagentRegistry()
  const runs = new RunManager(opts.store, bus, subagents)
  // 转入后台的命令同样不归属任何一轮；快照只发给打开该会话的客户端。
  const commands = new CommandTaskTable(
    (event, conversationId) => bus.publish(event, conversationId),
    opts.store,
  )
  // 画布的写入与画布上的生成仅经由此实例；事件不带会话 id，推送给所有客户端。
  // 使用对话模型的类别（art、text）参数表与指代写法是固定的，不查生成目录；模型须配置在接口下，与生成时同一判定（`resolveChatModel`）。
  const canvas = new CanvasService({
    workspaceIdOf: (root) => getWorkspaceByPath(opts.store, root)?.id,
    paramSpecsOf: (output, pick) => {
      if (isChatOutput(output))
        return resolveChatModel(opts.config, pick) ? CHAT_OUTPUT_PARAMS[output] : undefined
      const target = resolveMediaModel(opts.config, output, pick)
      return target ? lookupMediaModel(target.model, target.kind, target.spec).params : undefined
    },
    // 使用对话模型的类别按接口下声明的对话模型查找。
    providersOf: (output, model) =>
      isChatOutput(output)
        ? Object.keys(opts.config.providers).filter((p) => opts.config.providers[p]?.models[model])
        : listMediaModels(opts.config)
            .filter((m) => m.output === output && m.model === model)
            .map((m) => m.provider),
    displayNameOf: (output, pick) => savedDisplayName(opts.config, output, pick),
    publish: (event) => bus.publish(event),
    updating: () => runs.updating,
    taskOwner: (workspaceId, task) => {
      const id = mediaTaskUsage(opts.store, workspaceId, task)?.conversationId
      if (!id) return undefined
      const source = getConversation(opts.store, id as ConversationId)
      return source?.parentConversationId ?? source?.id
    },
    // 撤销请求最长等待 10 秒：超时按撤销失败处理，停止本地等待并保留任务。
    cancelTask: (task) => cancelMediaTask(opts.config, task, AbortSignal.timeout(10_000)),
    mediaSpecOf: (output, pick) => {
      const target = resolveMediaModel(opts.config, output, pick)
      if (!target) return undefined
      const spec = lookupMediaModel(target.model, target.kind, target.spec)
      return { ...spec, id: savedDisplayName(opts.config, output, target) ?? spec.displayName }
    },
  })
  /*
   * 浏览器宿主连接与控制协调器。没有凭据时两者都不创建：宿主路径不接受连接，
   * 会话装配也无法取得端口，界面不会出现点击即报错的入口。
   */
  const mobileBrowser = createAndroidBrowser(() => opts.config.browserEnabled !== false)
  const offMobileBrowser = mobileBrowser?.onChange((browser) =>
    bus.publish({ type: 'browser.state', browser }),
  )
  const browserBridge = opts.hostKey ? new BrowserBridge(opts.hostKey) : null
  const browser = browserBridge
    ? new BrowserCoordinator(
        browserBridge,
        () => opts.config.browserEnabled !== false,
        () => `http://127.0.0.1:${boundPort}`,
        opts.browserSettle,
      )
    : null
  /*
   * 宿主连接或断开时重新广播能力投影。
   *
   * 握手只报告一次，而宿主在应用启动之后才连接：若只依赖握手中的值，界面需等待
   * 下一次重连才显示浏览器入口。判定与握手共用 `browserCapability`。
   */
  const offBrowserHost = browserBridge?.onHostChange(() => {
    bus.publish({ type: 'browser.state', browser: browserCapability(browserBridge) })
  })
  /** 桌面外壳以外的客户端的页签清单、上传文件与查看连接（`browser/remote/`）。 */
  const offBrowserTabs = browserBridge ? publishBrowserTabs(browserBridge, bus) : null
  const offBrowserUploads = browserBridge ? watchUploads(browserBridge) : null
  const browserViews = new Map<string, BrowserView>()
  /*
   * 桌面宿主连接与电脑控制协调器。与浏览器共用同一份宿主凭据：两条路径由同一个
   * 桌面外壳进程发起，同一次启动只有一个随机值；宿主类型由 URL 路径判定，
   * 不采用客户端自报的字段。没有凭据时两者都不创建。
   *
   * 两个开关都在使用时读取 `opts.config`：该对象由 `/api/config` 的 PUT 原地改写，
   * 保存快照会使设置中的修改需重启才生效。前台接管开关随每条请求下发到 worker，
   * 运行中关闭后，下一次派发即被拒绝。
   *
   * 两个开关缺省时均视为启用（`!== false`），显式 `false` 为关闭。前台操作配置与控件能力
   * 分别判断；模型可见状态与 worker 请求帧读取同一份配置。
   */
  const desktopBridge = opts.hostKey
    ? new DesktopBridge(opts.hostKey, () => opts.config.desktopForeground !== false)
    : null
  const desktop = desktopBridge
    ? new DesktopCoordinator(
        desktopBridge,
        () => opts.config.desktopEnabled !== false,
        (id) => getConversation(opts.store, id as ConversationId)?.title,
      )
    : null
  const offDesktopHost = desktopBridge?.onHostChange(() => {
    bus.publish({ type: 'desktop.state', desktop: desktopCapability(desktopBridge) })
  })
  const offDesktopTarget = desktop?.onTargetChange((targets) => {
    bus.publish({ type: 'desktop.target', targets })
  })
  /*
   * Office 执行程序：启动时探测一次本机的 Python、文档库与办公软件，之后按缓存为会话提供端口。
   * 开关在使用时读取 `opts.config`，理由与电脑控制相同：设置修改后无需重启。
   */
  const office = createOfficeHost(() => opts.config)
  void office.refresh()
  /*
   * 页面渲染的任务队列。桌面端启动时（有宿主凭据）外壳随即创建后台渲染窗口，任务等待它领取；
   * 否则没有渲染窗口，查看页面时立即答复不可用。
   */
  const renders = new RenderQueue(Boolean(opts.hostKey))
  const mobileRenderer =
    process.platform === 'android' && process.env.QYWORK_HOST_SOCKET
      ? new AndroidRenderer(renders, process.env.QYWORK_HOST_SOCKET)
      : null
  // 只在本机用户通过鉴权后自检。多个页面共用同一个结果，终端表与服务同寿命。
  const pythonLife = new AbortController()
  let pythonReady: Promise<MobilePython | null> | undefined
  let terminal: ReturnType<typeof createPythonTerminalApi> | undefined
  function localPython() {
    pythonReady ??= detectMobilePython(false, pythonLife.signal)
      .then((host) => {
        if (host) terminal = createPythonTerminalApi(host)
        return host
      })
      .catch(() => {
        if (!pythonLife.signal.aborted) log.warn('server', '本机隔离 Python 自检未通过')
        return null
      })
    return pythonReady
  }
  const gitWatch = createGitWatch(opts.store, bus, opts.config)
  // 令牌只有这一个持有者。外部注入的令牌也传给它，使鉴权只有一条路径。
  const pairing = new Pairing({
    deviceName: hostLabel(),
    ...(opts.token ? { token: opts.token } : {}),
  })
  const token = pairing.token
  // 工作台页面地址中的随机段，见 `plugin-ui.ts`。每次启动重新生成，界面每次按 `/api/plugins` 取得。
  const pluginUiKey = crypto.randomUUID()

  const workspaceRoot = bootstrapWorkspace(opts.store, opts.workspaceRoot)

  // 正文库与主账本放在同一目录。在此处打开而不是每个 run 单独打开：SQLite 连接有开销，
  // 且 GC 需要一个跨 run 存活的句柄。
  const content =
    opts.content ?? new ContentStore(contentPathFor(opts.store.db.filename || ':memory:'))
  const ownsContent = opts.content === undefined

  /**
   * 预加载启动项目的扩展，并在服务运行期间持有一份引用。
   *
   * 扩展清单不在此处保存供握手使用。扩展中的 MCP 与编排按工作区区分
   * （`.agents/mcp.json`、`.qy/team.json` 位于项目目录下），而一条 WebSocket 连接
   * 跨越用户打开的所有项目：保存一份会使 A 项目的 MCP 显示在 B 项目上，
   * 且只在重连时更新。清单由各项目的设置页按项目实时读取。
   *
   * 此处仍然 acquire：各个 Session 各自 acquire / release，引用计数保证
   * 子进程只启动一套；服务持有一份引用，使启动项目的插件不会在两轮之间反复启动与终止。
   * 异步执行、不阻塞服务启动：单个加载缓慢的插件不应导致整个服务无法启动。
   *
   * `stop()` 先中止仍在进行的加载（插件启动、MCP 握手），尚未完成的进程随之终止；之后仍等待加载结束
   * 再释放：句柄在加载结束后才取得，连接表也在加载结束时写入，提前释放无法关闭其后写入的进程。
   * 该信号经 live 持有成为本进程全部扩展加载的期限（`runtime/extensions.ts` 的 `lifetime`）：
   * 各项目的会话、设置页与修改 MCP 配置后的刷新发起的加载同样随之中止。
   */
  const extensionsLoading = new AbortController()
  const extensionsReady =
    workspaceRoot === null
      ? null
      : acquireExtensions(
          workspaceRoot,
          (line) => log.info('extensions', line),
          true,
          [],
          extensionsLoading.signal,
        )
          .then((ext) => {
            for (const f of ext.mcp.failures) {
              log.warn('extensions', `MCP ${f.server}：${f.reason}`)
            }
            for (const f of ext.plugins.failures) {
              log.warn('extensions', `插件加载失败 ${f.dir}：${f.reason}`)
            }
            if (ext.team.error) log.warn('extensions', `team 配置：${ext.team.error}`)
            return ext
          })
          .catch((err) => {
            log.error('extensions', `扩展加载失败：${String(err)}`)
            return null
          })

  // 回收上次进程留下的 running run，必须在开始服务之前执行：
  // 不回收时 hasRun 始终为真，用户在该会话中无法发送任何消息，会话被永久锁定。
  //
  // 只回收无进程运行的 run（判据见 `store/repos/runs.ts` 的 `isOrphan`）。不加区分地回收
  // 会使本进程启动时把其他进程正在运行的轮次判为中断：账本是共享的，
  // 一台机器上可以同时存在多个写入者。
  const previousExit = opts.previousProcessExit
    ? sanitizeProcessExitObservation(opts.previousProcessExit, collectSecrets(opts.config))
    : undefined
  const stale = recoverStaleRuns(opts.store, previousExit)
  if (stale.recovered > 0) {
    log.warn('runs', '已回收上次残留的执行记录', {
      recovered: stale.recovered,
      // 在工具执行期间中断、结果不可信的轮次数
      ambiguous: stale.ambiguous,
      previousExit: previousExit?.exitKind ?? null,
    })
  }
  // 跳过的数量同样记录。否则「回收了 0 个」有两种含义（没有残留，或残留均仍在运行），
  // 两者在排查会话为何仍显示执行中时指向不同的方向。
  if (stale.heldByOthers > 0) {
    log.info('runs', '另有执行记录由其他运行中的进程持有，未回收', {
      heldByOthers: stale.heldByOthers,
    })
  }
  // 这些 step 的内容无法解析，所在会话的历史读取会报告同一列无法解析。
  if (stale.corruptSteps.length > 0) {
    log.error('runs', '执行步骤的 payload 不是合法 JSON，回收已跳过其内容', {
      steps: stale.corruptSteps,
    })
  }

  /*
   * 正文回收。位于残留 run 回收与任务导入之后、开始接受执行之前：引用集合需在账本稳定后
   * 才有效，而本次回收要清除的正是上次进程在登记引用之前退出所留下的孤儿正文。
   *
   * 失败只写一行 stderr，不阻止启动：回收针对的是磁盘空间，不影响正确性；下一次启动或
   * 下一次删除会话时会再次回收。此处不设定时器，也不按时间删除仍被引用的正文。
   */
  const collectGarbage = () => collectResourceGarbage(opts.store, content)
  try {
    const { removed } = collectGarbage()
    if (removed > 0) log.info('content', '已回收未被引用的正文', { removed })
  } catch (err) {
    log.error('content', `正文回收失败：${err instanceof Error ? err.message : String(err)}`)
  }

  const unsubscribers = new Map<string, () => void>()

  const origin = cloudOrigin()
  const cloud = origin
    ? new CloudAccount(opts.config, origin, {
        onChange: () => remote.sync(),
        onIdentity: (account) => {
          void mobileBrowser?.identify(origin, account)
          void mobileRenderer?.identify(account)
        },
        onPetChanged: (id) => announcePet(bus, id, false),
        onModelsRenamed: (renamed) => renameCloudConversations(opts.store, bus, renamed),
      })
    : null
  // 云端账号提供的会话依赖：使用云端型号前同步倍率、本轮的内置技能端口与创作广场端口。
  const cloudDeps =
    cloud && origin
      ? {
          syncCloudPrices: () => cloud.syncModels(),
          builtinSkills: (conversationId: ConversationId) => {
            const packages = cloud.builtinSkills()
            return cloud.hasKey()
              ? cloudSkillPort({
                  config: opts.config,
                  origin,
                  packages,
                  account: cloud.skillAccount(),
                  usedVersions: () => usedSkillVersions(opts.store, conversationId),
                })
              : null
          },
          squarePort: (workspaceRoot: string) =>
            cloud.hasKey()
              ? squarePort({ account: cloud, config: opts.config, workspaceRoot, office })
              : null,
        }
      : {}

  const sessionDeps = {
    store: opts.store,
    content,
    config: opts.config,
    bus,
    runs,
    subagents,
    commands,
    canvas,
    office,
    renders,
    ...(mobileRenderer ? { mobileRenderer } : {}),
    ...(browser ? { browser } : {}),
    ...(mobileBrowser ? { mobileBrowser } : {}),
    ...(desktop ? { desktop } : {}),
    ...cloudDeps,
  }

  /*
   * 交付一次定时触发：认领时新建的会话先广播，再把 prompt 作为一条用户消息发送。
   *
   * 两个入口（tick 与「立即运行」）共用此函数：分别实现时，其中一处若遗漏广播，
   * 该会话需刷新一次才出现在左栏。
   *
   * 使用 `submitMessage` 而不是 `startRun`：认领提交与进程内占位之间存在时间窗，
   * 用户恰好在此期间发送消息时，直接启动一轮会被拒绝为 `run.error`，本次触发随之丢失。
   * 经由 `submitMessage` 则作为跟进消息排队，与手动发送消息使用同一路径。
   */
  const submitSchedule = (claim: ScheduleClaim): Promise<void> => {
    if (claim.created) {
      bus.publish({
        type: 'conversation.created',
        conversation: conversationSummary(claim.created),
      })
    }
    return submitMessage(
      claim.conversationId,
      { id: crypto.randomUUID(), content: claim.schedule.prompt, steer: false },
      sessionDeps,
    )
  }

  /* 定时任务调度。推进函数位于 `scheduler.ts`，此处只负责启动与停止。 */
  const scheduler = startScheduler(
    {
      store: opts.store,
      config: opts.config,
      canStart: () => !runs.updating,
      submit: submitSchedule,
    },
    opts.schedulerTickMs,
  )

  /* 后台闲时压缩调度。开关默认开启，经由同一个 `compactConversation` 执行并向前台广播。 */
  const idleCompaction = startIdleCompaction(
    {
      store: opts.store,
      config: opts.config,
      canStart: () => !runs.updating,
      bus,
      isBusy: (id) => runs.isBusy(id),
      compact: (id, signal) =>
        compactConversation(
          id,
          {
            store: opts.store,
            content,
            config: opts.config,
            bus,
            runs,
            subagents,
            commands,
            canvas,
            office,
            renders,
            ...(mobileRenderer ? { mobileRenderer } : {}),
            ...(browser ? { browser } : {}),
            ...(mobileBrowser ? { mobileBrowser } : {}),
            ...(desktop ? { desktop } : {}),
            ...cloudDeps,
          },
          { trigger: 'automatic', signal },
        ),
    },
    opts.idleCompactionTickMs,
  )

  /* 运行中的会话与画布生成都计入忙碌：更新占位与阻止睡眠使用同一判据。 */
  const busyCount = () => runs.busyConversations().length + canvas.runs.busyCount
  const power = opts.power
    ? startPowerGuard(
        {
          busy: () => busyCount() > 0,
          nextWakeAt: () => nextScheduledAt(opts.store, Date.now()),
          port: opts.power,
        },
        opts.powerTickMs,
      )
    : null

  /**
   * 远程监听器：只绑定 127.0.0.1 的随机端口，隧道客户端把手机的请求转发给它（`cloud/tunnel.ts`）。
   *
   * 与主监听器分开的原因：
   * - 关闭远程访问时 `stop(true)` 断开全部手机连接，主监听器上的桌面端连接不受影响；
   * - 经隧道到达的请求在本机看来都来自回环地址，而 `/internal/*` 与原生宿主路径只凭回环地址与宿主凭据判定，
   *   因此这里对它们一律返回 404。
   *
   * 两个监听器共用同一份 handler，因此共用同一个 bus / runs / store。handler 在下方定义，这里经后赋值的引用使用它。
   */
  let remoteServer: ReturnType<typeof Bun.serve<SocketData>> | null = null
  let boundPort = opts.port
  const remoteListener = {
    start: (): number => {
      remoteServer ??= Bun.serve<SocketData>({
        ...handlers,
        async fetch(req: Request, srv: Bun.Server<SocketData>) {
          const { pathname } = new URL(req.url)
          if (
            pathname.startsWith('/internal/') ||
            pathname === NATIVE_BROWSER_PATH ||
            pathname === NATIVE_DESKTOP_PATH
          ) {
            return new Response('not found', { status: 404 })
          }
          const res = await handlers.fetch(req, srv, true)
          if (!res) return
          const response = await remoteTransfer(req, res)
          if (pathname.startsWith('/api/')) {
            response.headers.set('referrer-policy', 'no-referrer')
            response.headers.set('x-content-type-options', 'nosniff')
            response.headers.set('content-security-policy', "sandbox; default-src 'none'")
            if (!response.headers.has('etag')) response.headers.set('cache-control', 'no-store')
          }
          return response
        },
        port: 0,
        hostname: '127.0.0.1',
      })
      return remoteServer.port ?? 0
    },
    stop: (): void => {
      remoteServer?.stop(true)
      remoteServer = null
    },
  }

  /*
   * 云端账号与远程访问。未配置云端地址时账号为 null（`/api/cloud/state` 回答 unavailable），远程访问始终不可用。
   * 登录与退出改变云端接口后，远程访问按新的登录状态启停隧道。账号在运行依赖之前声明。
   */
  const progress = watchRequestProgress(bus, (id, at) =>
    markProviderRequestWaiting(opts.store, id, at),
  )
  const remote: RemoteAccess = new RemoteAccess({
    config: opts.config,
    origin,
    tunnel: opts.remote === true,
    listener: remoteListener,
    pairing,
    onRevoked: () => cloud?.revoked() ?? Promise.resolve(),
    // 隧道是云端的推送通道（`PUSH`）。重新连上时界面重新读取公告与客服对话：断开期间的变化没有推送。
    onPushChannel: (online) => {
      cloud?.setPushChannel(online)
      if (!online) return progress.disconnected()
      bus.publish({ type: 'announcements.changed' })
      bus.publish({ type: 'support.changed' })
    },
    onPush: (type) => PUSH[type](),
    onProgress: progress.update,
  })
  /** 云端推送帧的处理：型号清单由账号同步写入配置（`cloud/account.ts`），公告与客服消息由界面重新读取。 */
  const PUSH: Record<TunnelPush, () => void> = {
    'catalog.changed': () => void cloud?.catalogChanged(),
    'support.changed': () => bus.publish({ type: 'support.changed' }),
    'announcements.changed': () => bus.publish({ type: 'announcements.changed' }),
  }
  const offCharges = origin ? watchCharges(bus, opts.store, opts.config, origin) : null
  // 一轮结束时经隧道上送通知；隧道未连接时不发送。
  const offRunNotify = watchRunEnds(bus, opts.store, (event, conversationId, title) =>
    remote.notify(event, conversationId, title),
  )

  function bindGrant(ws: ServerWebSocket<SocketData>): boolean {
    const credential = ws.data.remoteToken
    if (!ws.data.remoteClient) return true
    if (!pairing.verify(credential, true)) {
      ws.close(4401, 'unauthorized')
      return false
    }
    ws.data.releaseGrant = pairing.onRevoke(credential, () => {
      ws.data.authed = false
      ws.close(4401, 'unauthorized')
    })
    return true
  }

  // handler 单独定义，供两个监听器共用。
  // 只写第一个类型参数：Bun 的签名是 serve<WebSocketData, R extends string>，
  // 第二个参数是路由表的路径键，此处经由 fetch 手动分派，没有路由表。
  const handlers = {
    // agent 的一轮可能运行较长时间，默认超时会断开 WebSocket。
    idleTimeout: 255,
    maxRequestBodySize: MAX_HTTP_REQUEST_BODY_BYTES,

    async fetch(req: Request, srv: Bun.Server<SocketData>, remoteClient = false) {
      const url = new URL(req.url)
      const localAndroid = () =>
        process.platform === 'android' &&
        !remoteClient &&
        srv.requestIP(req)?.address === '127.0.0.1' &&
        url.origin === `http://127.0.0.1:${boundPort}` &&
        (req.headers.get('origin') === url.origin ||
          (req.method === 'GET' && url.pathname !== '/stream' && !req.headers.has('origin')))

      if (url.pathname === '/internal/app-update') {
        const address = srv.requestIP(req)?.address
        if (
          !opts.updateHostKey ||
          !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? '') ||
          !timingSafeEqual(req.headers.get('x-qywork-update-key') ?? '', opts.updateHostKey)
        ) {
          return new Response('unauthorized', { status: 401 })
        }
        if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
        const body = (await req.json().catch(() => null)) as { action?: unknown } | null
        if (!body || typeof body !== 'object') return json({ error: 'invalid action' }, 400)
        if (body.action === 'cancel') {
          runs.cancelUpdate()
          return json({ claimed: false })
        }
        /*
         * 外壳的自动检查与自动下载读取这里，不自行解析配置文件。缺省时两项均开启；
         * 手工写入的不合法取值原样返回，外壳不采用，本轮不做自动操作。
         */
        if (body.action === 'preferences') {
          return json(
            opts.config.updates === undefined
              ? { autoCheck: true, autoDownload: true }
              : opts.config.updates,
          )
        }
        if (body.action !== 'claim') return json({ error: 'invalid action' }, 400)
        return json({
          claimed: canvas.runs.busyCount === 0 && runs.claimUpdate(),
          busy: busyCount(),
        })
      }

      /*
       * ── 原生宿主连接 ──
       *
       * 必须排在 `/stream` 之前单独判断：这两条路径不校验配对令牌，校验的是宿主凭据与回环地址，
       * 且升级后各自使用独立的帧处理路径。宿主类型由路径决定并写入 `ws.data.native`，
       * 之后的三处分派都只读取该字段。
       */
      if (url.pathname === NATIVE_BROWSER_PATH || url.pathname === NATIVE_DESKTOP_PATH) {
        const kind = url.pathname === NATIVE_BROWSER_PATH ? 'browser' : 'desktop'
        const bridge = kind === 'browser' ? browserBridge : desktopBridge
        if (!bridge?.accepts(req, srv.requestIP(req)?.address ?? null)) {
          return new Response('unauthorized', { status: 401 })
        }
        const ok = srv.upgrade(req, {
          data: {
            id: crypto.randomUUID(),
            authed: true,
            origin: 'cli' as const,
            native: kind,
            view: null,
            openedAt: Date.now(),
          },
        })
        return ok ? undefined : new Response('upgrade failed', { status: 400 })
      }

      // ── WebSocket 升级 ──
      if (url.pathname === '/stream') {
        /*
         * 令牌在 hello 帧中校验（`handshake.ts`），不在升级时校验：浏览器无法读取升级被拒的状态码，
         * 客户端只能观察到连接关闭，因此无限重连，用户无法得知原因。hello 通过之前，该连接不订阅事件，
         * 指令一律忽略（`commands.ts`）；不发送 hello 的连接由空闲超时关闭。
         */
        const ok = srv.upgrade(req, {
          data: {
            id: crypto.randomUUID(),
            authed: false,
            remoteClient,
            localAndroid: localAndroid(),
            origin: remoteClient
              ? 'external'
              : ((url.searchParams.get('origin') as SocketData['origin']) ?? 'external'),
            native: null,
            view: null,
            openedAt: Date.now(),
          },
        })
        return ok ? undefined : new Response('upgrade failed', { status: 400 })
      }

      /*
       * ── 远程查看内置浏览器的页面（`browser/remote/view.ts`）──
       *
       * 令牌在升级时校验：该连接不发送 hello，客户端在连接关闭后不自动重连，显示连接已断开。
       */
      if (url.pathname === BROWSER_VIEW_PATH) {
        const tabId = url.searchParams.get('tabId') ?? ''
        const credential = url.searchParams.get('token')
        if (!pairing.verify(credential, remoteClient)) {
          return new Response('unauthorized', { status: 401 })
        }
        const tab = browserBridge?.tab(tabId)
        if (!tab) return new Response('not found', { status: 404 })
        if (remoteClient) {
          const project = getWorkspace(opts.store, tab.workspaceId as never, 'listed')
          if (
            !project ||
            url.searchParams.getAll('ws').length !== 1 ||
            project.id !== url.searchParams.get('ws') ||
            !(await remoteBrowserUrl(project.rootPath, tab.url))
          ) {
            return new Response('not found', { status: 404 })
          }
        }
        const ok = srv.upgrade(req, {
          data: {
            id: crypto.randomUUID(),
            authed: true,
            origin: 'external' as const,
            native: null,
            view: tabId,
            remoteClient,
            ...(remoteClient ? { remoteToken: credential } : {}),
            openedAt: Date.now(),
          },
        })
        return ok ? undefined : new Response('upgrade failed', { status: 400 })
      }

      // ── 跨源预检：必须在校验令牌之前响应 ──
      // 按规范预检请求不带 Authorization，按同一标准校验只会得到 401，
      // 而预检返回 401 时实际请求不会发出。详见 CORS_HEADERS。
      if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
        return new Response(null, { status: 204, headers: CORS_HEADERS })
      }

      // ── 健康检查：唯一免鉴权的端点，只返回 `{ ok: true }` ──
      if (url.pathname === '/api/health') {
        return withCors(json({ ok: true }))
      }

      if (url.pathname.startsWith('/api/')) {
        const credential = extractToken(req)
        const renderRequest =
          mobileRenderer?.accepts(url, req, remoteClient, srv.requestIP(req)?.address) === true
        if (!credential || (!renderRequest && !pairing.verify(credential, remoteClient))) {
          return withCors(json({ error: 'unauthorized', message: '令牌无效' }, 401))
        }
        try {
          const pythonRoute = url.pathname.startsWith('/api/python/')
          const python =
            !renderRequest &&
            localAndroid() &&
            req.headers.has('authorization') &&
            (pythonRoute ||
              url.pathname === '/api/tools' ||
              /^\/api\/conversations\/[^/]+\/context$/.test(url.pathname))
              ? await localPython()
              : null
          if (python && url.pathname === '/api/python/terminal') srv.timeout(req, 0)
          const res = await handleApi(url, req, {
            ...(python && terminal ? { pythonTerminal: terminal } : {}),
            store: opts.store,
            config: opts.config,
            bus,
            runs,
            commands,
            canvas,
            renders,
            ...(mobileRenderer ? { mobileRenderer, renderRequest } : {}),
            remoteClient,
            pairing,
            token: credential,
            port: srv.port ?? opts.port,
            cloud,
            remote,
            requestTransfer: progress.read,
            // 定时任务的「立即运行」经由此处，与自动触发使用同一个函数。
            // 以注入方式提供而不由 api 模块 import：后者会形成循环依赖（server → api → server）。
            //
            // 投递失败时当场写一行日志。认领已提交，HTTP 侧已返回 200；丢弃错误
            // 会留下一条有会话、无 Run 的记录，且无从查明成因。
            submitSchedule: (claim) => {
              void submitSchedule(claim).catch((err: unknown) => {
                log.error(
                  'scheduler',
                  `定时任务「${claim.schedule.title}」启动失败：${err instanceof Error ? err.message : String(err)}`,
                  { scheduleId: claim.schedule.id },
                )
              })
            },
            topLevelEnvelope: (id, workspace, options) =>
              topLevelPanelEnvelope(sessionDeps, workspace, id, options, python),
            watchGit: () => gitWatch.retarget(),
            collectGarbage,
            forkConversation: (id, title) =>
              forkWithAttachments(opts.store, content, id, title, (owner) =>
                owner === id ? subagents.has(id) : runs.isBusy(owner),
              ),
            loadToolImages: (steps) => loadToolImages(opts.store, content, steps),
            closeBrowserPages: (conversationId) =>
              mobileBrowser?.closeConversation(conversationId) ??
              browser?.closeConversation(conversationId) ??
              Promise.resolve(),
            ...(mobileBrowser ? { mobileBrowser } : {}),
            browserPages: browserBridge && !remoteClient ? browserPages(browserBridge) : null,
            ...(browserBridge && remoteClient
              ? {
                  remotePages: (id: string, root: string) =>
                    remoteBrowserPages(browserBridge, id, root),
                }
              : {}),
            restartBrowser: browserBridge
              ? () => browserBridge.request('restart').then(() => {})
              : null,
            office,
            pluginUiKey,
          })
          if (res) return withCors(res)
        } catch (err) {
          return withCors(json({ error: err instanceof Error ? err.message : String(err) }, 500))
        }
        return withCors(json({ error: 'not found', message: '接口不存在' }, 404))
      }

      // ── Art 页面的引导页与库文件：随应用发布的静态内容，不校验令牌（见 art.ts） ──
      const art = serveArt(url.pathname)
      if (art) return art

      // ── 工作台页面：已安装插件目录中的文件，地址带启动时生成的随机段（见 plugin-ui.ts） ──
      const workbench = !remoteClient && (await servePluginUi(url.pathname, pluginUiKey))
      if (workbench) return workbench

      // ── 静态资源 ──
      if (opts.web) {
        const served = await opts.web(url)
        if (served) return served
      }
      return new Response('QyWork server', { status: 200 })
    },

    websocket: {
      async message(ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
        if (ws.data.remoteToken && !pairing.verify(ws.data.remoteToken, true)) return
        if (ws.data.view !== null) {
          browserViews.get(ws.data.id)?.input(String(raw))
          return
        }
        // 宿主连接只处理各自的资源操作，这两条路径上不解析聊天指令。
        if (ws.data.native === 'browser') {
          browserBridge?.message(ws, String(raw))
          return
        }
        if (ws.data.native === 'desktop') {
          desktopBridge?.message(ws, String(raw))
          return
        }
        let frame: HelloFrame | ClientCommand
        try {
          frame = JSON.parse(String(raw))
          if (!frame || typeof frame.type !== 'string') throw new Error('invalid frame')
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'bad json' }))
          return
        }

        if (frame.type === 'hello') {
          let timelineExport = false
          let python: MobilePython | null = null
          if (
            process.platform === 'android' &&
            !ws.data.remoteClient &&
            frame.origin === 'mobile' &&
            pairing.verify(frame.token, false)
          ) {
            const [timeline, isolated] = await Promise.all([
              androidTimelineAvailable(),
              ws.data.localAndroid && ws.data.remoteClient === false ? localPython() : null,
              mobileBrowser?.refresh(),
            ])
            python = isolated
            if (ws.readyState !== 1) return
            timelineExport = timeline
          }
          if (python && !ws.data.authed) ws.data.mobilePython = python
          handleHello(ws, frame, {
            timelineExport,
            mobilePython: !!python,
            bus,
            verify: (candidate) => pairing.verify(candidate, ws.data.remoteClient),
            unsubscribers,
            config: opts.config,
            runs,
            busyCanvas: () => canvas.runs.busyCanvas(),
            office,
            browser: () => mobileBrowser?.capability() ?? browserCapability(browserBridge),
            desktop: () => desktopCapability(desktopBridge),
            announceGit: () => gitWatch.announce(),
            announceDesktopTarget: () => {
              bus.publish({ type: 'desktop.target', targets: desktop?.targets() ?? [] })
            },
            announceBrowserTabs: () => {
              bus.publish({ type: 'browser.tabs', tabs: browserTabsOf(browserBridge) })
            },
            panelTabs: () => listPanelTabs(opts.store),
          })
          if (ws.data.authed && !ws.data.releaseGrant) bindGrant(ws)
          if (ws.data.authed && !ws.data.remoteClient) void mobileBrowser?.refresh()
          return
        }

        const cmd = frame as ClientCommand
        /*
         * 指令处理抛出异常时也必须回执。此处 await 之外没有捕获方，抛出即成为一条
         * unhandled rejection：客户端无法收到任何帧，界面上无法区分「服务端正在处理」与
         * 「服务端出错」。
         *
         * 只回执并记录日志，不重试：重试会把一次故障放大为一连串相同的失败。
         */
        try {
          if (ws.data.remoteClient && ws.data.authed && cmd.type !== 'subscribe') {
            const conv =
              typeof cmd.conversationId === 'string' &&
              getConversation(opts.store, cmd.conversationId)
            if (!conv || !getWorkspace(opts.store, conv.workspaceId, 'listed')) {
              return reject(
                ws,
                cmd.type,
                'invalid_payload',
                '会话或项目不存在',
                'clientRequestId' in cmd ? cmd.clientRequestId : undefined,
              )
            }
          }
          await handleCommand(cmd, {
            ws,
            ...sessionDeps,
          })
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          log.error('ws', `指令 ${cmd.type} 处理失败：${detail}`, { id: ws.data.id })
          reject(
            ws,
            cmd.type,
            'internal_error',
            `服务端处理该指令时出错：${detail}`,
            'clientRequestId' in cmd ? cmd.clientRequestId : undefined,
          )
        }
      },
      open(ws: ServerWebSocket<SocketData>) {
        if (ws.data.view !== null && browserBridge) {
          if (!bindGrant(ws)) return
          const view = new BrowserView(ws, browserBridge, ws.data.view)
          const tab = browserBridge.tab(ws.data.view)
          const project =
            ws.data.remoteClient &&
            tab &&
            getWorkspace(opts.store, tab.workspaceId as never, 'listed')
          if (ws.data.remoteClient && !project) return ws.close(4404, 'not found')
          browserViews.set(ws.data.id, view)
          void view.start(project ? remoteFileCheck(project.rootPath) : undefined)
          log.info('ws', 'open', { id: ws.data.id, origin: 'browser-view' })
          return
        }
        if (ws.data.native) {
          if (ws.data.native === 'browser') browserBridge?.open(ws)
          else desktopBridge?.open(ws)
          log.info('ws', 'open', { id: ws.data.id, origin: `native-${ws.data.native}` })
          return
        }
        log.info('ws', 'open', { id: ws.data.id, origin: ws.data.origin })
      },
      /*
       * 关闭码与原因是判断哪一端先断开的唯一依据：1000/1001 是对端正常关闭，1006 是未收到
       * 关闭帧（对端进程已退出或连接被中断），1008 是本端握手拒绝，1013 是本端因发送缓冲超过上限
       * 而关闭（`handshake.ts` 的 `sendOrClose`）。时长用于区分
       * 「连接后立即断开」与「连接数小时后断开」。
       */
      close(ws: ServerWebSocket<SocketData>, code: number, reason: string) {
        ws.data.releaseGrant?.()
        log.info('ws', 'close', {
          id: ws.data.id,
          origin: ws.data.origin,
          code,
          reason: ws.data.remoteClient ? undefined : reason,
          seconds: Math.round((Date.now() - ws.data.openedAt) / 1000),
        })
        if (ws.data.view !== null) {
          browserViews.get(ws.data.id)?.close()
          browserViews.delete(ws.data.id)
          return
        }
        if (ws.data.native) {
          if (ws.data.native === 'browser') browserBridge?.close(ws)
          else desktopBridge?.close(ws)
          return
        }
        unsubscribers.get(ws.data.id)?.()
        unsubscribers.delete(ws.data.id)
      },
    },
  }

  const server = Bun.serve<SocketData>({
    ...handlers,
    port: opts.port,
    hostname: opts.host,
  })
  boundPort = server.port ?? opts.port
  log.info('server', '开始服务', {
    port: boundPort,
    host: opts.host,
    workspace: workspaceRoot,
    streamId: bus.streamId,
  })
  remote.sync()
  void mobileRenderer?.identify(cloud?.skillAccount() ?? null)

  // 分支名跟随 `.git/HEAD`，理由与边界见 `git-watch.ts`。
  gitWatch.retarget()

  void canvas.runs
    .recover(
      listWorkspaces(opts.store).map((ws) => ({ id: ws.id, root: ws.rootPath })),
      (ws, version) => {
        // 配置暂不可用时保留任务号，不能把启动恢复视为远端任务失败。
        if (!resolveMediaModel(opts.config, 'video', version.made)?.apiKey) return undefined
        return uiMediaPort({ store: opts.store, config: opts.config, workspaceId: ws.id })
      },
    )
    .catch((err: unknown) => log.error('canvas', `接续任务失败：${String(err)}`))

  /*
   * 分批数据迁移（`Migration.background`）在开始服务之后执行，批与批之间让出事件循环。
   * 不要移到打开账本时同步执行：迁移时间随账本增长，超过桌面外壳等待握手的时限后进程被终止，每次启动都从头开始。
   * 用 setTimeout 而不是直接调用：第一批须在调用方输出握手之后执行。
   */
  const migrationStarted = Date.now()
  let batches = 0
  let migrationTimer = setTimeout(function migrate() {
    try {
      if (opts.store.migrateInBackground(content)) {
        batches++
        migrationTimer = setTimeout(migrate, 0)
      } else if (batches) {
        log.info('store', '分批迁移已完成', { batches, ms: Date.now() - migrationStarted })
      }
    } catch (err) {
      log.error('store', `分批迁移失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, 0)

  return {
    server,
    bus,
    runs,
    content,
    token,
    browser,
    desktop,
    port: boundPort,
    // 启动横幅应显示实际生效的工作区。调用方传入的值可能为空（未传 --cwd），
    // 此时由 bootstrapWorkspace 决定，只有此处知道结果。
    workspaceRoot,
    remote,
    async stop() {
      log.info('server', '停止服务', { port: boundPort })
      clearTimeout(migrationTimer)
      extensionsLoading.abort()
      pythonLife.abort()
      scheduler.stop()
      idleCompaction.stop()
      power?.stop()
      gitWatch.stop()
      offMobileBrowser?.()
      offBrowserHost?.()
      offBrowserTabs?.()
      offBrowserUploads?.()
      browser?.stop()
      offDesktopHost?.()
      offDesktopTarget?.()
      desktop?.stop()
      runs.interruptAll()
      // 子 agent 跟随会话而非 run，关闭服务时需单独停止：否则会留下一批无人接收回执的进程。
      subagents.interruptAll()
      // 后台命令同理：应用退出即结束全部命令。
      commands.stopAll()
      await Promise.all([
        canvas.stop(),
        mobileBrowser?.stop(),
        mobileRenderer?.stop(),
        pythonReady?.then((host) => host?.idle()),
      ])
      // 被中止的轮次与子 agent 在此写入终态。调用方随后关闭账本并退出进程，不等待时它们停留在 running，
      // 下次启动按进程退出回收，与正常关闭的轮次记为不同的结论。
      await Promise.all([runs.idle(), subagents.idle()])
      offCharges?.()
      offRunNotify()
      progress.stop()
      remote.stop()
      server.stop(true)
      // 插件是子进程，不显式关闭会留下孤儿进程；sidecar 与截图脚本遵循同一约束。
      const ext = await extensionsReady
      if (ext) await releaseExtensions(ext)
      // 只关闭自己打开的正文库：外部传入的正文库由调用方管理，代为关闭会使其下一次读取抛出异常。
      if (ownsContent) content.close()
    },
  }
}

// ───────────────────────── WebSocket ─────────────────────────

export type AgentEventFrame = EventEnvelope<AgentEvent>
