/**
 * 与 `qy serve` 的连接层。
 *
 * 各端共用连接层：
 * - 令牌来源：桌面从注入的全局变量读取，远程页面从云端打开设备时地址的 fragment 读取。
 * - 握手的 origin 用于审计，指令的 entry 标识操作入口。均不授予权限。
 *
 * 主要复杂度在重连。移动网络断线是常态，因此：
 * - 使用指数退避加抖动，避免服务端恢复时全部客户端同时重连造成过载。
 * - 重连时携带 `resume`（流身份与位置），由服务端补发缺口；无法补发时置 `resync`，
 *   由调用方重新获取全量数据。不得静默丢弃事件：界面停留在不完整的状态且没有任何提示，
 *   比明确报错更难排查。
 *
 * 一个实例只连接一台设备。操作另一台设备时，接入点在打开设备之后才提供（`bind`），此前的请求与指令一律
 * 失败，不发往页面自身的来源；令牌到期前以 `renew` 更换，不更换设备。
 */

import type {
  AgentEvent,
  ClientCommand,
  ClientOrigin,
  CommandRejectedFrame,
  ConversationId,
  EventEnvelope,
  FollowUp,
  HelloErrFrame,
  HelloFrame,
  HelloOkFrame,
  ServerCapabilities,
} from '@qywork/core'
import { BROWSER_VIEW_PATH, decodePairingUrl } from '@qywork/core'
import { createSignal } from 'solid-js'
import { androidHost, host } from './devices/target.ts'
import { workspace } from './store/ui.ts'

/** `offline` 只用于另一台设备：设备当前无法打开，恢复后由 `store/devices.ts` 重新连接。 */
export type ConnectionState =
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'unauthorized'
  | 'offline'
  | 'closed'

/**
 * 每个 REST 请求都携带所属项目。
 *
 * 在这一个出口统一添加，不在各调用点分别添加。服务端同时服务多个项目，
 * 缺少该参数时回落到最近打开的项目；切换项目的瞬间该回落是错误的：
 * 前端已切换到 B，而请求返回的仍是 A 的会话列表。
 *
 * 调用方已写入 `ws=` 时不覆盖（目前没有这类调用；覆盖调用方显式指定的参数
 * 是最难排查的一类问题）。首屏尚未确定项目时不携带，服务端回落到最近打开的项目，
 * 即首屏要显示的项目。
 */
function withWorkspace(path: string, id: string | undefined): string {
  if (!id || path.includes('ws=')) return path
  return `${path}${path.includes('?') ? '&' : '?'}ws=${encodeURIComponent(id)}`
}

export interface ClientOptions {
  /**
   * 收到一帧。
   *
   * 传入整个信封，而不是拆分后的 `event` 与 `seq`。所属会话记录在信封上
   * （`EventEnvelope.conversationId`），消费方必须据此丢弃不属于当前会话的事件：
   * 服务端的订阅过滤无法覆盖 `subscribe` 指令的往返窗口。
   * 拆分参数后该字段无法传递，接收方只能假定收到的事件都属于已订阅的会话。
   */
  onEvent(frame: EventEnvelope<AgentEvent>, replay?: boolean): void
  onState(state: ConnectionState, detail?: string): void
  /** 服务端无法补发时触发，调用方须重新获取全量数据。 */
  onResync(): void
  /**
   * 握手完成之后，服务端事件流身份发生了变化。
   *
   * 这是区分「同一连接断线后重连」与「sidecar 已替换为另一个进程」的唯一可靠依据。
   * 开发编排据此在后端完成替换后刷新整页，使页面与后端同时更新；
   * 普通断线重连不会触发。
   */
  onStreamChanged(): void
  onCapabilities(caps: ServerCapabilities): void
  /** 连接不可用时指令的拒绝说明。另一台设备的连接由调用方重新打开，不提示重新打开应用；未给出时按本机连接说明。 */
  unavailableMessage?(): string | undefined
  /**
   * 握手报告的当前运行中会话。每次握手都必须整表替换：
   * 重连无法补齐缺口时，客户端持有的是断线前的数据，已执行完毕的轮次会持续显示为运行中。
   */
  onBusy(
    conversations: ConversationId[],
    settled: HelloOkFrame['settledConversations'],
    prompts: HelloOkFrame['busyPrompts'],
  ): void
  confirmedBusy(): ConversationId[]
  onPanelTabs(tabs: HelloOkFrame['panelTabs']): void
  /**
   * 指令被服务端拒绝。必须实现：不处理即为静默丢弃，用户的操作没有任何反馈。
   */
  onRejected(frame: CommandRejectedFrame): void
  /** 一个 REST 请求结束：收到响应或确认未收到响应。调用方求心于慢请求与失败并上报。 */
  onRequest(timing: RequestTiming): void
}

/**
 * 一个 REST 请求的耗时。`ms` 对 `api` 含读完响应体，对 `raw` 只到收到响应头；`status` 为 0 表示未收到响应。
 * `path` 不带查询串。调用方自行中止的请求不报告。
 */
export interface RequestTiming {
  method: string
  path: string
  status: number
  ms: number
}

/** 去掉地址中的令牌。续期前后同一文件的地址只有令牌不同，按此比较时视为同一文件。 */
export function withoutToken(url: string): string {
  return url.replace(/([?&]token=)[^&#]*/, '$1')
}

export interface Endpoint {
  base: string
  /** 空串表示使用网页登录态，不携带 Authorization。 */
  token: string
  origin: ClientOrigin
}

/** 尚未提供接入点时的地址。`.invalid` 不会被解析，媒体地址因此不会指向页面自身的来源。 */
const UNBOUND_BASE = 'https://device.invalid'

/**
 * 本类与浏览器之间的两个接缝。
 *
 * 用途是使重连语义可测试。不要把「握手被拒后是否重连」的判断放回消息回调：
 * 那样运行时依赖真实 WebSocket 与 `location` / `sessionStorage`，无法用测试锁定
 * 「版本不一致时不得无限重连」这一行为。
 *
 * 生产环境使用默认实现，测试传入替身 socket。这是接缝而不是开关：
 * 行为只有一套，只是 socket 来源有两个。
 */
export interface SocketLike {
  addEventListener(type: string, fn: (e: { data?: unknown }) => void, opts?: unknown): void
  send(data: string): void
  close(): void
  readonly readyState: number
}

export interface ClientDeps {
  /** `null` 表示接入点稍后由 `bind` 提供。 */
  endpoint: Endpoint | null
  open?: (url: string) => SocketLike
  /** REST 请求附带的项目，缺省为当前项目。固定指向宿主的实例不附带：当前项目可能属于另一台设备。 */
  workspace?: () => string | undefined
}

/**
 * 工作区文件原始字节的接口路径，供 `raw` 读取与 `fileUrl` 拼接。`version` 为内容的版本（如修改时间）：
 * 非空时服务端允许浏览器按地址长期缓存，文件改写后版本改变、地址随之改变。不知道版本时传空串，服务端禁止缓存。
 */
export function rawFilePath(path: string, version: string | number): string {
  return `/api/files/raw?path=${encodeURIComponent(path)}&v=${encodeURIComponent(version)}`
}

/**
 * 工作区文件的直链（`fileUrl`）加上宽度 `width`：位图由服务端缩小到该宽度后返回，原图不宽于该宽度时返回原图。
 * 远程访问时画布卡片与图片预览按显示尺寸取图。
 */
export function scaledFileUrl(url: string, width: number): string {
  const u = new URL(url, location.href)
  u.searchParams.set('w', String(Math.ceil(width)))
  return u.toString()
}

/**
 * 视频文件的直链（`fileUrl`）加上时刻 `at`（秒）：服务端只返回呈现该时刻所需的帧组成的 MP4，时刻与时长同原视频。
 * 画布卡片的封面据此解码，不载入原视频。
 */
export function frameFileUrl(url: string, at: number): string {
  const u = new URL(url, location.href)
  u.searchParams.set('frame', String(at))
  return u.toString()
}

/**
 * 解析接入点。
 *
 * 优先级：URL fragment（扫码进入）> 注入的全局变量（Tauri）> 同源加空令牌。
 * fragment 读取后立即从地址栏清除：令牌留在地址栏中会随分享、截图与浏览器历史记录泄露。
 */
export function resolveEndpoint(): Endpoint {
  const injected = (globalThis as Record<string, unknown>).__QYWORK__ as
    | { token?: string; base?: string }
    | undefined

  if (location.hash.includes('t=')) {
    const decoded = decodePairingUrl(location.href)
    if (decoded?.token) {
      history.replaceState(null, '', `${location.pathname}${location.search}`)
      try {
        sessionStorage.setItem('qywork.token', decoded.token)
      } catch {
        // 隐私模式下 sessionStorage 可能不可用；影响仅限于刷新后需要重新扫码。
      }
      return { base: decoded.url || location.origin, token: decoded.token, origin: clientOrigin() }
    }
  }

  if (injected?.token) {
    return { base: injected.base ?? location.origin, token: injected.token, origin: clientOrigin() }
  }

  let stored = ''
  try {
    stored = sessionStorage.getItem('qywork.token') ?? ''
  } catch {
    stored = ''
  }
  return {
    base: location.origin,
    token: stored,
    origin: clientOrigin(),
  }
}

/** 描述当前页面而非所选设备。网页的系统信息仅用于提示，不等同于本机宿主。 */
function operationEntry(): NonNullable<FollowUp['operator']>['entry'] {
  if (androidHost) return 'android'
  if (host === 'local' && (globalThis as { __QYWORK__?: { token?: string } }).__QYWORK__?.token)
    return 'desktop'
  if (typeof navigator === 'undefined') return 'web'
  const ua = navigator.userAgent
  if (
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  )
    return 'ios-web'
  if (/Android/i.test(ua)) return 'android-web'
  if (/Windows NT|Macintosh|X11|CrOS/i.test(ua)) return 'desktop-web'
  return 'web'
}

function clientOrigin(): ClientOrigin {
  const entry = operationEntry()
  if (entry === 'desktop' || entry === 'desktop-web') return 'desktop'
  return entry === 'web' ? 'external' : 'mobile'
}

/**
 * REST 调用失败。
 *
 * `message` 是服务端说明的原因，界面各处直接显示：错误体是 JSON 时取 `problems`（以「；」连接）、
 * `message` 或 `error`，否则取正文原文，正文为空时为「请求失败（状态码）」。
 * 状态码与路径只放在 `status` 与 `path` 中，不要写入 `message`：写入后界面显示的是
 * 「409 /api/files/create: {"error":"exists",…}」这样的整段原文。
 *
 * `status` 为 0 表示没有收到响应（服务未监听、正在重启、连接中途断开）：`api` 与 `raw` 把 `fetch` 抛出的
 * `TypeError` 转为此形状，界面不显示浏览器原文（「Failed to fetch」）。
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    body: string,
  ) {
    super(apiReason(status, body))
    this.name = 'ApiError'
  }
}

function apiReason(status: number, body: string): string {
  if (status === 0) return '未收到服务响应'
  const text = body.trim()
  try {
    const obj = JSON.parse(text) as { problems?: unknown; message?: unknown; error?: unknown }
    if (Array.isArray(obj.problems) && obj.problems.length) return obj.problems.join('；')
    for (const m of [obj.message, obj.error]) if (typeof m === 'string' && m) return m
  } catch {}
  return text.slice(0, 200) || `请求失败（${status}）`
}

export class QyClient {
  private ws: SocketLike | null = null
  private lastSeq = 0
  /** 握手前产生的补发帧只用于恢复记录，不触发语音播报。 */
  private replayThrough = 0
  /**
   * 服务端事件流的身份。`null` 表示尚未握手，此时 `lastSeq` 不能用于续传。
   *
   * 位置脱离流身份没有意义：sidecar 重启后 seq 从 0 重新计数，只报告一个数字
   * 会被判定为「已是最新」。因此这两个值只以 `resume` 整体出现，见 `HelloFrame`。
   */
  private streamId: string | null = null
  private attempt = 0
  private closed = false
  /**
   * 终态已连同具体原因报告过。
   *
   * `closed` 只表示「不再重连」，不包含原因。握手被拒时服务端发出 hello.err 后
   * 立即 close，两个事件相继到达：先报告 unauthorized（「令牌无效」），
   * 若 close 处理器随后无条件报告 closed（「连接已断开」），泛化的提示会覆盖
   * 能指导用户下一步操作的具体原因。
   */
  private terminalReported = false
  private endpoint: Endpoint | null
  private readonly open: (url: string) => SocketLike
  private readonly workspaceId: () => string | undefined
  /** 首次取得接入点时变化，使此前生成的媒体地址重新计算。续期不改变它：更换地址会使正在播放的媒体重新加载。 */
  private readonly bound: () => boolean
  private readonly setBound: (value: boolean) => void
  /** 正在切换到另一台设备。此时指令不得再发往原设备，由界面保留用户的输入。 */
  frozen = false
  /**
   * 已声明的订阅。`null` 表示尚未声明，与「声明了空集」含义不同。
   *
   * 该区分须逐层传到服务端：重连时 hello 帧携带它，服务端按同一规则解释
   * （`Subscriber.conversations`）。若以 `[]` 初始化、再用 `length` 判断是否携带，
   * 「明确订阅空集」会退化为「未声明」，服务端因此推送全部会话，
   * 切换项目后重连一次就会重新收到其他会话的事件。
   */
  private subscribed: string[] | null = null
  private canvas: HelloFrame['canvas']
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** 本机时钟减服务端时钟，每次握手按 `HelloOkFrame.serverTime` 更新。握手之前为 0。 */
  private clockOffset = 0

  constructor(
    private readonly opts: ClientOptions,
    deps?: ClientDeps,
  ) {
    this.endpoint = deps ? deps.endpoint : resolveEndpoint()
    this.open = deps?.open ?? ((url) => new WebSocket(url) as unknown as SocketLike)
    this.workspaceId = deps?.workspace ?? (() => workspace()?.id)
    const [bound, setBound] = createSignal(this.endpoint !== null)
    this.bound = bound
    this.setBound = setBound
  }

  /** 提供接入点，或在令牌失效后更换。须为同一台设备：流位置与订阅沿用。随后由调用方 `connect()`。 */
  bind(endpoint: Endpoint): void {
    this.stopRetry()
    const stale = this.ws
    this.ws = null
    stale?.close()
    this.endpoint = endpoint
    this.closed = false
    this.terminalReported = false
    this.attempt = 0
    this.setBound(true)
  }

  /**
   * 令牌到期之前更换。连接可用时先以新令牌建立连接，握手成功后再关闭原连接：
   * 服务端按令牌限定连接的期限，先断开会使界面每次续期都显示重新连接。
   */
  renew(endpoint: Endpoint): void {
    const current = this.ws
    if (this.closed || current?.readyState !== WebSocket.OPEN || !this.streamId) {
      this.bind(endpoint)
      this.connect()
      return
    }
    this.endpoint = endpoint
    this.attach(endpoint, current)
  }

  /** 本实例生成的地址在令牌更换后的新地址。令牌未更换，或地址不属于本实例时为 null。 */
  renewedUrl(url: string): string | null {
    const endpoint = this.endpoint
    if (!endpoint || !url.startsWith(`${endpoint.base}/`)) return null
    const token = `token=${encodeURIComponent(endpoint.token)}`
    const next = url.replace(/(?<=[?&])token=[^&#]*/, token)
    return next === url ? null : next
  }

  /** 连接是否已放弃重连。握手被拒或调用方主动 close 之后为真。 */
  get terminated(): boolean {
    return this.closed
  }

  get token(): string {
    return this.endpoint?.token ?? ''
  }
  get base(): string {
    this.bound()
    return this.endpoint?.base ?? UNBOUND_BASE
  }
  get origin(): ClientOrigin {
    return this.endpoint?.origin ?? 'external'
  }
  get paired(): boolean {
    return this.token.length > 0
  }

  /**
   * 把服务端时刻换算为本机时刻。服务端时刻须经此换算后才能与 `Date.now()` 相减：
   * 两台设备的时钟差会原样计入差值。换算误差为握手帧的传输时长。
   */
  localTime(serverTime: number): number {
    return serverTime + this.clockOffset
  }

  connect(): void {
    if (this.closed) return
    /*
     * 已存在连接时不再新建。
     *
     * 服务端按连接注册订阅者，两条连接会产生两份相同的事件流，而回调的是同一个
     * `onEvent`：正文每个 token 显示两次，同一轮出现两条读数条（第二条为 0.0s，
     * 因为 `runStartedAt` 已被第一条清除）。断开时由 `close` 处理器把 `ws` 置为 null，
     * 重连经由 `scheduleReconnect`，因此本判断不会阻止正常重连。
     */
    if (this.ws) return
    const endpoint = this.endpoint
    if (!endpoint?.token) {
      this.opts.onState('unauthorized', '未配对，请在桌面端扫码配对')
      return
    }

    // 重连尝试开始时保留等待期间的重试时间：清空后界面会在「重新连接中 · N 秒后重试」
    // 与「重新连接中…」之间来回切换，同一次重连显示两条提示。
    if (this.attempt === 0) this.opts.onState('connecting')
    this.attach(endpoint, null)
  }

  /** 建立一条连接。`replaces` 为续期时仍在使用的连接，新连接握手成功后才接替它。 */
  private attach(endpoint: Endpoint, replaces: SocketLike | null): void {
    const wsBase = endpoint.base.replace(/^http/, 'ws')
    // 令牌只放在 hello 帧中：服务端在握手中校验，被拒时回复 `hello.err`，客户端据此停止重连。
    const url = `${wsBase}/stream?origin=${endpoint.origin}`
    const ws = this.open(url)
    if (!replaces) this.ws = ws
    let announced: string[] | null = null

    ws.addEventListener('open', () => {
      announced = this.subscribed
      const hello: HelloFrame = {
        type: 'hello',
        token: endpoint.token,
        origin: endpoint.origin,
        ...(this.streamId && this.lastSeq > 0
          ? {
              resume: {
                streamId: this.streamId,
                lastSeq: this.lastSeq,
                busyConversations: this.opts.confirmedBusy(),
              },
            }
          : {}),
        // 判定 `!== null` 而不是 `.length`：空集须原样携带，见 `subscribed` 的注释。
        ...(this.subscribed !== null ? { subscribe: this.subscribed as never } : {}),
        ...(this.canvas !== undefined ? { canvas: this.canvas } : {}),
      }
      ws.send(JSON.stringify(hello))
    })

    ws.addEventListener('message', (e) => {
      // 此时尚未校验帧的形状：只声明分发所需的两处判据（`type` 与事件信封的
      // `seq`/`event`），识别出帧类型后各分支再使用协议中的完整类型。
      let msg: { type?: string; seq?: number; event?: unknown }
      try {
        msg = JSON.parse(String(e.data))
      } catch {
        return
      }

      // 已被接替的连接不再处理：同一位置之后的事件由新连接交付。续期被拒时原连接继续使用到令牌到期。
      if (this.ws !== ws && !(replaces && msg.type === 'hello.ok')) return

      if (msg.type === 'hello.ok') {
        if (this.ws !== ws) {
          const current = this.ws
          if (this.closed || (current && current !== replaces)) {
            ws.close()
            return
          }
          this.stopRetry()
          this.ws = ws
          current?.close()
        }
        const ok = msg as HelloOkFrame
        // 握手成功后才重置退避计数：open 事件不代表服务端接受了该连接。
        this.attempt = 0
        this.clockOffset = Date.now() - ok.serverTime
        // 事件流已更换（服务端重启过）或服务端放弃补发时，本地的 seq
        // 都不再是有效位置，统一对齐到服务端当前值。
        const previousStreamId = this.streamId
        const sameStream = ok.streamId === previousStreamId
        this.streamId = ok.streamId
        this.replayThrough = ok.currentSeq
        if (!sameStream || ok.resync) this.lastSeq = ok.currentSeq
        this.opts.onCapabilities(ok.capabilities)
        this.opts.onBusy(ok.busyConversations, ok.settledConversations, ok.busyPrompts)
        this.opts.onPanelTabs(ok.panelTabs)
        this.opts.onState('ready')
        // 续期握手期间修改的订阅只发给了原连接。
        if (replaces && this.subscribed !== null && this.subscribed !== announced)
          this.subscribe(this.subscribed, this.canvas)
        if (ok.resync) this.opts.onResync()
        // 首次握手没有之前的事件流，不得刷新；否则刷新后的新 client 会再次把首次连接
        // 判定为后端替换，形成无限刷新。只有已连接过一个事件流、现在取得另一个事件流时才通知。
        if (previousStreamId !== null && !sameStream) this.opts.onStreamChanged()
        return
      }
      if (msg.type === 'hello.err') {
        this.terminalReported = true
        // 握手被拒是终态，不按 reason 分支。
        //
        // 服务端只返回 bad_token，无论重连多少次，携带的都是同一个令牌。
        //
        // 若出现可稍后恢复的原因（如连接数超限），在此处按 reason
        // 分支。此处不预留该分支：没有生产者的分支会被误认为生效的逻辑。
        this.closed = true
        this.opts.onState('unauthorized', (msg as HelloErrFrame).message)
        return
      }
      if (msg.type === 'command.rejected') {
        this.opts.onRejected(msg as CommandRejectedFrame)
        return
      }
      if (typeof msg.seq === 'number' && msg.event) {
        const frame = msg as EventEnvelope<AgentEvent>
        /*
         * 已处理过的位置直接丢弃。投递必须幂等：断线补发的窗口与实时流可能重叠
         * （`bus.replayFrom` 按握手时刻的 `lastSeq` 计算缺口），补发的事件会与
         * 已收到的事件重复。重复投递不会报错，但会使正文每个 token 显示两次、
         * 同一轮出现两条读数条。
         *
         * 服务端 `seq` 从 1 开始（`bus.publish` 使用 `++this.seq`），因此初值 0 不会
         * 把第一帧误判为重复。
         */
        if (frame.seq <= this.lastSeq) return
        this.lastSeq = frame.seq
        this.opts.onEvent(frame, frame.seq <= this.replayThrough)
      }
    })

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return
      this.ws = null
      if (this.closed) {
        // 已报告过带原因的终态时，不再以泛化状态覆盖。
        if (!this.terminalReported) this.opts.onState('closed')
        return
      }
      this.scheduleReconnect()
    })

    // error 之后必然跟随 close，重连逻辑只注册在 close 上，避免退避计数推进两次。
    ws.addEventListener('error', () => {})
  }

  /**
   * 等待中的重连立即进行。页面回到前台或网络恢复时调用：页面在后台期间重连持续失败，
   * 退避已增长到上限，不处理时回到前台后仍要等待剩余的时长。没有等待中的重连时不做任何事。
   */
  reconnectNow(): void {
    if (!this.reconnectTimer) return
    this.stopRetry()
    this.connect()
  }

  private stopRetry(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    this.attempt++
    // 指数退避上限 15s，叠加 30% 抖动以错开同时重连的客户端。
    const backoff = Math.min(15_000, 400 * 2 ** Math.min(this.attempt, 6))
    const delay = backoff * (0.7 + Math.random() * 0.6)
    this.opts.onState('reconnecting', `${Math.round(delay / 1000)} 秒后重试`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  /**
   * 发送一条指令。
   *
   * 连接不可用时必须报告失败，否则调用方无法区分指令未发送与服务端尚未响应。
   *
   * 发生连接错误时通过已有的拒绝回执通道报告；返回值仅表示本次是否已写入连接，不代表服务端已经受理。
   */
  send(cmd: ClientCommand): boolean {
    if (!this.closed && !this.frozen && this.ws?.readyState === WebSocket.OPEN) {
      const user =
        cmd.type === 'message.send' || cmd.type === 'goal.set' || cmd.type === 'goal.resume'
      this.ws.send(JSON.stringify(user ? { ...cmd, entry: operationEntry() } : cmd))
      return true
    }
    this.opts.onRejected({
      type: 'command.rejected',
      command: cmd.type,
      reason: 'not_ready',
      // 仍在自动重连时不提示重新打开应用：重连成功后直接重试即可。
      message: this.frozen
        ? '正在切换项目'
        : (this.opts.unavailableMessage?.() ??
          (this.closed ? '连接已断开，请重新打开应用' : '重新连接中…')),
      // 幂等键与服务端的拒绝回执保持一致。
      ...('clientRequestId' in cmd ? { clientRequestId: cmd.clientRequestId } : {}),
    })
    return false
  }

  /**
   * 声明该连接接收哪些会话的事件。
   *
   * 空数组表示不接收任何会话，而不是接收全部。服务端按同一规则解释
   * （`Subscriber.conversations`）：未声明表示全部接收，空集表示明确退订。
   * 切换项目时必须区分二者：此时旧会话不应继续推送，而新会话尚未选定。
   */
  subscribe(conversationIds: string[], canvas?: HelloFrame['canvas']): void {
    this.subscribed = conversationIds
    this.canvas = canvas
    // 未连通时只记录：下一次握手的 hello 帧携带它。不要改为经 `send` 报告 `not_ready`：
    // 服务重启后的一秒重连期间切换子会话页，会显示一条与实际状态不符的断线提示。
    if (this.frozen || this.ws?.readyState !== WebSocket.OPEN) return
    this.send({
      type: 'subscribe',
      conversationIds: conversationIds as never,
      ...(canvas !== undefined ? { canvas } : {}),
    })
  }

  close(): void {
    this.closed = true
    this.stopRetry()
    this.ws?.close()
  }

  /**
   * 模型更新的广播对所有订阅者可见。广播已收到时不重复应用迟到的响应，以免覆盖后续的会话属性。
   * 响应先到时不能推进实时连接的序号：其间其他事件仍须完整接收。
   */
  async setConversationModel(id: string, provider: string, model: string): Promise<void> {
    const frame = await this.api<EventEnvelope>(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider, model }),
    })
    if (frame.seq > this.lastSeq) this.opts.onEvent(frame)
  }

  /** REST 请求。令牌经由 Authorization 头传递，不放入 query（避免写入访问日志）。 */
  async api<T>(path: string, init?: RequestInit): Promise<T> {
    // 仅在调用方未指定时才默认 JSON。若在之后无条件覆盖，
    // 二进制上传（附件）的 `image/png` 会被改写为 `application/json`，
    // 服务端据此归类，每张图片都会被识别为普通文件。
    const given = new Headers(init?.headers ?? {})
    if (init?.body && !given.has('content-type')) {
      given.set('content-type', 'application/json')
    }
    const started = Date.now()
    const res = await this.request(path, init, given, started)
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      this.timed(path, init, res.status, started)
      throw new ApiError(res.status, path, text)
    }
    const body = (await res.json()) as T
    this.timed(path, init, res.status, started)
    return body
  }

  /**
   * 取得原始 `Response`，不解析 JSON。
   *
   * 用于读取二进制内容（附件缩略图）。此处不判定 `res.ok`：调用方须按状态码
   * 分别处理（404 表示文件不存在，413 表示超出大小上限，两者在界面上都表现为无法显示），
   * 在此处抛错会使调用方无法取得状态码。
   */
  async raw(path: string, init?: RequestInit): Promise<Response> {
    const given = new Headers(init?.headers ?? {})
    const started = Date.now()
    const res = await this.request(path, init, given, started)
    this.timed(path, init, res.status, started)
    return res
  }

  /**
   * 发出请求。没有收到响应时 `fetch` 抛出 `TypeError`，报告为状态 0 并转为状态 0 的 `ApiError`；
   * 中止请求抛出的 `AbortError` 原样抛出，调用方按它判断是否由自己取消。
   */
  private async request(
    path: string,
    init: RequestInit | undefined,
    headers: Headers,
    started: number,
  ) {
    const endpoint = this.endpoint
    // 不要改为以空地址发出：相对地址会把另一台设备的请求发给页面自身的来源。
    if (!endpoint) throw new ApiError(0, path, '')
    if (endpoint.token) headers.set('authorization', `Bearer ${endpoint.token}`)
    const url = `${endpoint.base}${withWorkspace(path, this.workspaceId())}`
    try {
      return await fetch(url, { ...init, headers })
    } catch (e) {
      if (e instanceof TypeError) {
        this.timed(path, init, 0, started)
        throw new ApiError(0, path, '')
      }
      throw e
    }
  }

  private timed(path: string, init: RequestInit | undefined, status: number, started: number) {
    const q = path.indexOf('?')
    this.opts.onRequest({
      method: init?.method ?? 'GET',
      path: q < 0 ? path : path.slice(0, q),
      status,
      ms: Date.now() - started,
    })
  }

  /**
   * 工作区文件的直链，用作 `<img>` / `<video>` / `<audio>` 的 `src`。
   *
   * 媒体元素自行发起请求，无法携带 Authorization 头，令牌只能放在查询串中（服务端对 `/api/`
   * 接受 query 令牌，与 WebSocket 握手相同；服务端不记录请求地址）。直链使视频可边播放边加载、
   * 可拖动进度，内存占用不随文件大小增长。
   * `version` 为内容的版本（如修改时间），必填：媒体元素与按地址缓存的读数以地址识别内容，
   * 地址不随内容变化时，同一路径的文件被改写后仍显示旧内容。一次性读取不需要地址，使用 `raw`。
   */
  /**
   * 远程查看内置浏览器页面的连接地址（`BROWSER_VIEW_PATH`）。令牌放在查询串中，理由同 `fileUrl`：
   * 该连接不发送 hello，服务端在升级时校验。
   */
  browserViewUrl(tabId: string): string {
    const wsBase = this.base.replace(/^http/, 'ws')
    const path = withWorkspace(
      `${BROWSER_VIEW_PATH}?tabId=${encodeURIComponent(tabId)}`,
      this.workspaceId(),
    )
    return `${wsBase}${path}&token=${encodeURIComponent(this.token)}`
  }

  /** 上传一个交给内置浏览器页面的文件，返回编号（查看连接的 `files` 回答使用）。 */
  async uploadBrowserFile(tabId: string, file: File): Promise<string> {
    const path = `/api/browser/uploads?tabId=${encodeURIComponent(tabId)}&name=${encodeURIComponent(file.name)}`
    const res = await this.raw(path, { method: 'POST', body: file })
    if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
    return ((await res.json()) as { upload: string }).upload
  }

  fileUrl(path: string, version: string | number): string {
    return `${this.base}${withWorkspace(rawFilePath(path, version), this.workspaceId())}&token=${encodeURIComponent(this.token)}`
  }

  /**
   * 本机级资源（不属于任何项目，如个性化的背景图片）的直链。令牌放在查询串中，理由同 `fileUrl`；
   * 不附加 `ws=`：这些资源与项目无关。
   */
  assetUrl(path: string): string {
    const sep = path.includes('?') ? '&' : '?'
    return `${this.base}${path}${sep}token=${encodeURIComponent(this.token)}`
  }
}
