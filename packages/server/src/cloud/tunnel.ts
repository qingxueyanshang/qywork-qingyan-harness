/**
 * 隧道客户端：以设备密钥连接云端 `/tunnel`，接收云端的推送，开启远程访问时把设备页面的 HTTP 请求与 WebSocket
 * 转发给本机的远程监听器。
 *
 * 不变量：
 * - 未开启远程访问（`localPort` 为 null）时 `hello.remote` 为 false，云端不登记设备页面；仍收到的 `http.open` 与 `ws.open`
 *   以 `close` 应答，不转发。
 * - 本模块不做鉴权：请求原样交给远程监听器，令牌由本机服务校验（`Pairing.verify`）。`pair.request` 仅在远程监听开启时签发临时令牌。
 * - `deviceRevoked` 与 `outdated` 是终态，不再重连；前者交由调用方删除本地的云端接口。
 *   `replaced` 也不再重连：同一份配置的另一个进程已经连接，两者交替重连会互相断开。
 *   它以独立的状态报告，界面据此提供重新连接（`RemoteAccess.reconnect`）。
 * - 连接断开时中止全部流：进行中的本机请求被取消，本机 WebSocket 被关闭。
 */

import {
  decodeData,
  encodeData,
  log,
  OWN_WINDOWS,
  parseControl,
  peerWindows,
  pumpBody,
  sendableCloseCode,
  TUNNEL_CLOSE,
  TUNNEL_DATA,
  TUNNEL_DEAD_MS,
  TUNNEL_PATH,
  TUNNEL_PING_MS,
  TUNNEL_PROTOCOL_VERSION,
  TunnelBudget,
  type TunnelControl,
  TunnelCredit,
  TunnelInbound,
  type TunnelNotifyEvent,
  TunnelOutbound,
  type TunnelPush,
  tunnelHeaders,
} from '@qywork/core'
import { extractToken, type Pairing } from '../pairing.ts'

export type TunnelStatus =
  | { state: 'connecting' }
  | { state: 'online' }
  | { state: 'offline'; message: string | null }
  | { state: 'outdated' }
  | { state: 'revoked' }
  /** 同一设备的另一条隧道取代了本连接，不再重连。 */
  | { state: 'replaced' }

export interface TunnelClientOptions {
  /** 云端接口来源，例如 `https://api.example.com`。 */
  apiOrigin: string
  key: string
  /** 远程监听器的端口；未开启远程访问时为 null。 */
  localPort: number | null
  pairing: Pick<Pairing, 'issueRemote' | 'revokeRemote' | 'revokeAll' | 'onRevoke'>
  onStatus: (status: TunnelStatus) => void
  /** 第 n 次重连前的等待时长（毫秒）。测试中缩短。 */
  backoffMs?: (attempt: number) => number
  /** 耗时达到该值的请求写入日志（毫秒），缺省为 `SLOW_REQUEST_MS`。测试中缩短。 */
  slowRequestMs?: number
  /** 云端的推送帧（`TunnelPush`）。 */
  onPush?: (type: TunnelPush) => void
  onProgress?: (frame: Extract<TunnelControl, { type: 'request.progress' }>) => void
}

interface HttpStream {
  kind: 'http'
  inbound: TunnelInbound
  credit: TunnelCredit
  abort: AbortController
  release?: () => void
}

interface WsStream {
  kind: 'ws'
  local: WebSocket
  /** 去掉查询串的路径与打开时刻，只用于日志。 */
  path: string
  openedAt: number
}

const OFFLINE_MESSAGE: Record<number, string> = {
  [TUNNEL_CLOSE.invalidKey]: '设备密钥无效',
  [TUNNEL_CLOSE.accountBanned]: '账号已被停用',
}

/**
 * 耗时达到该值的请求写入日志（毫秒），失败与中途关闭的请求一律写入。不要改为逐条记录：远程页面加载媒体时请求密集，
 * 日志只保留一个轮转文件，逐条记录会把更早的启动与错误记录挤出。
 */
const SLOW_REQUEST_MS = 1000

/**
 * 有响应体在途时探测往返的间隔（毫秒）：发送调度按往返中的最小值与送达速率计算在途上限。
 * 空闲时每 `IDLE_PROBE_MS` 探测一次，连接建立时立即探测一次：有数据在途时的样本都含排队时间，最小往返须来自空闲时的样本，
 * 否则在途上限把排队时间当作线路本身的往返，排队一直存在。
 */
const PROBE_MS = 250
const IDLE_PROBE_MS = 10_000

/** 日志中的请求路径不带查询串：媒体直链的查询串含令牌。 */
function pathOf(path: string): string {
  const q = path.indexOf('?')
  return q < 0 ? path : path.slice(0, q)
}

/** 手机一侧关闭码的含义，供查日志时不必对照关闭码表。云端未附关闭码时为 null。 */
function closeCause(code: number | undefined): string | null {
  if (code === undefined) return null
  if (code === 1000) return '页面主动关闭'
  if (code === 1001) return '页面离开或刷新'
  if (code === 1006) return '未收到关闭帧即断开（网络中断、页面被系统冻结或杀掉）'
  return '其他'
}

/** 退避：1 秒起每次加倍，上限 30 秒，另加至多 1 秒的随机量，使云端重启后各设备错开重连。 */
function defaultBackoff(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.random() * 1000
}

export class TunnelClient {
  private ws: WebSocket | null = null
  private streams = new Map<number, HttpStream | WsStream>()
  private stopped = false
  private attempt = 0
  private retry: ReturnType<typeof setTimeout> | null = null
  private current: TunnelStatus = { state: 'connecting' }
  private readonly backoff: (attempt: number) => number
  private readonly slowRequestMs: number
  /** 本条连接的发送调度（`TunnelOutbound`），收到 `welcome` 后按云端声明的窗口建立。 */
  private outbound: TunnelOutbound | null = null
  /** 云端声明的窗口；未声明时按 `peerWindows` 的缺省值。 */
  private peer = peerWindows({})
  /** 本端接收请求体的排队量；云端声明了窗口时按本端的 `connectionWindow` 检查。 */
  private budget = new TunnelBudget()
  /** 未收到应答的 `ping` 的发出时刻：同一时刻只有一个，往返按它计算。 */
  private pingSentAt: number | null = null

  constructor(private readonly opts: TunnelClientOptions) {
    this.backoff = opts.backoffMs ?? defaultBackoff
    this.slowRequestMs = opts.slowRequestMs ?? SLOW_REQUEST_MS
  }

  get status(): TunnelStatus {
    return this.current
  }

  start(): void {
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    this.ws?.close(1000)
    this.dropAll()
  }

  /** 上送一条通知；未连接时不发送。 */
  notify(event: TunnelNotifyEvent, conversationId: string, title: string): void {
    if (this.current.state === 'online') this.send({ type: 'notify', event, conversationId, title })
  }

  private setStatus(status: TunnelStatus): void {
    this.current = status
    this.opts.onStatus(status)
  }

  private send(frame: TunnelControl): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    if (frame.type === 'ping') {
      if (this.pingSentAt !== null) return
      this.pingSentAt = Date.now()
    }
    this.ws.send(JSON.stringify(frame))
  }

  private connect(): void {
    if (this.stopped) return
    const url = `${this.opts.apiOrigin.replace(/^http/, 'ws')}${TUNNEL_PATH}`
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    let lastFrame = Date.now()
    const heartbeat = setInterval(() => {
      // 休眠唤醒或网络切换后，失效的 TCP 连接可能没有关闭事件。
      if (Date.now() - lastFrame > TUNNEL_DEAD_MS) {
        log.warn('tunnel', '长时间未收到云端的帧，断开并重连', {
          silentMs: Date.now() - lastFrame,
        })
        ws.terminate()
      } else this.send({ type: 'ping' })
    }, TUNNEL_PING_MS)
    // 有响应体在途时按 `PROBE_MS` 探测往返，供发送调度按排队延迟收放在途上限。
    let probedAt = 0
    const probe = setInterval(() => {
      if (!this.outbound) return
      if (!this.outbound.busy && Date.now() - probedAt < IDLE_PROBE_MS) return
      probedAt = Date.now()
      this.send({ type: 'ping' })
    }, PROBE_MS)
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: TUNNEL_PROTOCOL_VERSION,
          key: this.opts.key,
          remote: this.opts.localPort !== null,
          scopedPairing: true,
          ...OWN_WINDOWS,
        }),
      )
    }
    ws.onmessage = (e) => {
      if (this.stopped || this.ws !== ws) return
      lastFrame = Date.now()
      if (typeof e.data === 'string') this.control(e.data)
      else this.data(new Uint8Array(e.data as ArrayBuffer))
    }
    ws.onclose = (e) => {
      clearInterval(heartbeat)
      clearInterval(probe)
      if (this.ws !== ws) return
      this.ws = null
      this.outbound?.close()
      this.outbound = null
      this.pingSentAt = null
      const streams = this.streams.size
      this.dropAll()
      this.closed(e.code, e.reason, streams)
    }
  }

  /** `streams` 是断开时仍在进行、随之中止的流数。 */
  private closed(code: number, reason: string, streams: number): void {
    if (this.stopped) return
    const fields = { code, reason, streams }
    // 普通网络断开与云端重启不改变授权，设备或账号被拒绝时立即收回所有已签发的令牌。
    if (
      code === TUNNEL_CLOSE.deviceRevoked ||
      code === TUNNEL_CLOSE.accountBanned ||
      code === TUNNEL_CLOSE.invalidKey ||
      code === TUNNEL_CLOSE.replaced ||
      code === TUNNEL_CLOSE.outdated
    ) {
      this.opts.pairing.revokeAll()
    }
    if (code === TUNNEL_CLOSE.deviceRevoked) {
      log.warn('tunnel', '设备已被移除，不再重连', fields)
      this.stopped = true
      this.setStatus({ state: 'revoked' })
      return
    }
    if (code === TUNNEL_CLOSE.outdated) {
      log.warn('tunnel', '云端要求更新应用，不再重连', fields)
      this.stopped = true
      this.setStatus({ state: 'outdated' })
      return
    }
    if (code === TUNNEL_CLOSE.replaced) {
      log.warn('tunnel', '同一设备在别处连接，不再重连', fields)
      this.stopped = true
      this.setStatus({ state: 'replaced' })
      return
    }
    this.setStatus({ state: 'offline', message: OFFLINE_MESSAGE[code] ?? null })
    const delay =
      code === TUNNEL_CLOSE.restarting ? Math.random() * 1000 : this.backoff(this.attempt)
    this.attempt = code === TUNNEL_CLOSE.restarting ? 0 : this.attempt + 1
    log.warn('tunnel', '隧道已断开', {
      ...fields,
      attempt: this.attempt,
      retryMs: Math.round(delay),
    })
    this.retry = setTimeout(() => this.connect(), delay)
  }

  private control(raw: string): void {
    const frame = parseControl(raw)
    if (!frame) return
    switch (frame.type) {
      case 'welcome': {
        const ws = this.ws
        if (!ws) return
        this.peer = peerWindows(frame)
        this.budget = new TunnelBudget(
          frame.window === undefined ? Number.POSITIVE_INFINITY : OWN_WINDOWS.connectionWindow,
        )
        // 不声明窗口的云端每读取 256 KB 才归还：不按速率控制在途上限，见 `TunnelOutbound`。
        this.outbound = new TunnelOutbound(
          { send: (f) => ws.readyState === WebSocket.OPEN && ws.send(f) },
          this.peer.connection,
          frame.window !== undefined,
        )
        this.send({ type: 'ping' })
        log.info('tunnel', '隧道已连接', {
          attempt: this.attempt,
          window: this.peer.stream,
          connectionWindow: Number.isFinite(this.peer.connection) ? this.peer.connection : null,
        })
        this.attempt = 0
        this.setStatus({ state: 'online' })
        return
      }
      case 'pong':
        if (this.pingSentAt !== null) this.outbound?.rtt(Date.now() - this.pingSentAt)
        this.pingSentAt = null
        return
      case 'pair.request':
        if (this.opts.localPort !== null && this.outbound) {
          this.send({ type: 'pair.reply', rid: frame.rid, ...this.opts.pairing.issueRemote() })
        }
        return
      case 'pair.revoke':
        this.opts.pairing.revokeRemote(frame.token)
        return
      case 'request.progress':
        this.opts.onProgress?.(frame)
        return
      case 'catalog.changed':
      case 'support.changed':
      case 'announcements.changed':
        this.opts.onPush?.(frame.type)
        return
      case 'http.open':
        if (this.opts.localPort === null) this.send({ type: 'close', sid: frame.sid })
        else this.openHttp(frame, this.opts.localPort)
        return
      case 'ws.open':
        if (this.opts.localPort === null) this.send({ type: 'close', sid: frame.sid })
        else this.openWs(frame, this.opts.localPort)
        return
      case 'window': {
        const stream = this.streams.get(frame.sid)
        if (stream?.kind === 'http') stream.credit.grant(frame.bytes)
        this.outbound?.acked(frame.sid, frame.bytes)
        return
      }
      case 'end': {
        const stream = this.streams.get(frame.sid)
        if (stream?.kind === 'http') stream.inbound.end()
        return
      }
      case 'close': {
        // 手机一侧关闭的连接：原因（`peerCode`）只有云端知道，电脑端的本机连接只会看到转交后的 1000。
        const stream = this.streams.get(frame.sid)
        if (stream?.kind === 'ws') {
          log.info('tunnel', '远程连接已由手机一侧关闭', {
            path: stream.path,
            peerCode: frame.peerCode ?? null,
            cause: closeCause(frame.peerCode),
            reason: frame.reason || null,
            aliveMs: Date.now() - stream.openedAt,
          })
        }
        this.drop(frame.sid, frame.code, frame.reason)
        return
      }
      default:
        return
    }
  }

  private data(raw: Uint8Array): void {
    const frame = decodeData(raw)
    if (!frame) return
    const stream = this.streams.get(frame.sid)
    if (!stream) return
    if (stream.kind === 'http') {
      if (frame.kind !== TUNNEL_DATA.body || !stream.inbound.push(frame.payload)) {
        this.drop(frame.sid)
        this.send({ type: 'close', sid: frame.sid })
      }
      return
    }
    if (frame.kind === TUNNEL_DATA.text) stream.local.send(new TextDecoder().decode(frame.payload))
    else if (frame.kind === TUNNEL_DATA.binary) stream.local.send(frame.payload)
  }

  private openHttp(open: TunnelControl & { type: 'http.open' }, port: number): void {
    const { sid } = open
    const started = Date.now()
    let headMs: number | null = null
    let status = 0
    let bytes = 0
    /** 耗时从云端打开流起算到响应体发完，包含按窗口等待云端读取的时间，反映电脑至云端线路的传输。 */
    const record = (outcome: 'done' | 'closed' | 'failed') => {
      const ms = Date.now() - started
      if (outcome === 'done' && status < 500 && ms < this.slowRequestMs) return
      const fields = { method: open.method, path: pathOf(open.path), status, bytes, headMs, ms }
      if (outcome === 'done') log.info('tunnel', '慢请求', fields)
      else log.warn('tunnel', outcome === 'closed' ? '请求中途关闭' : '请求失败', fields)
    }
    const abort = new AbortController()
    const credit = new TunnelCredit(this.peer.stream)
    const inbound = new TunnelInbound(
      (bytes) => this.send({ type: 'window', sid, bytes }),
      () => {},
      OWN_WINDOWS.window,
      this.budget,
    )
    const url = `http://127.0.0.1:${port}${open.path}`
    const stream: HttpStream = { kind: 'http', inbound, credit, abort }
    this.streams.set(sid, stream)
    // 在转发层中止仍在窗口中等待的下载和上传，不依赖回环连接何时关闭。
    const token = extractToken({ url, headers: new Headers(open.headers) })
    if (token) {
      stream.release = this.opts.pairing.onRevoke(token, () => {
        this.drop(sid)
        this.send({ type: 'close', sid })
      })
    }
    const hasBody = open.method !== 'GET' && open.method !== 'HEAD'
    const init: RequestInit & { decompress: boolean; duplex?: 'half' } = {
      method: open.method,
      headers: open.headers,
      signal: abort.signal,
      redirect: 'manual',
      // 响应字节原样转交：解压后仍带 `content-encoding` 时，手机会再解压一次。
      decompress: false,
      ...(hasBody ? { body: inbound.readable, duplex: 'half' } : {}),
    }
    void fetch(url, init)
      .then(async (res) => {
        if (this.streams.get(sid) !== stream) {
          status = res.status
          record('closed')
          await res.body?.cancel()
          return
        }
        status = res.status
        headMs = Date.now() - started
        this.send({
          type: 'http.head',
          sid,
          status: res.status,
          headers: tunnelHeaders(res.headers),
        })
        const counted =
          res.body?.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, out) {
                bytes += chunk.length
                out.enqueue(chunk)
              },
            }),
          ) ?? null
        const sent = await pumpBody(counted, sid, credit, {
          data: (frame) => this.streams.get(sid) === stream && this.outbound?.data(frame),
          control: (frame) => this.streams.get(sid) === stream && this.send(frame),
        })
        if (this.streams.get(sid) !== stream) return record('closed')
        this.outbound?.finish(sid)
        if (sent) {
          this.streams.delete(sid)
          record('done')
        } else record('closed')
      })
      .catch(() => {
        if (this.streams.get(sid) !== stream) return record('closed')
        record('failed')
        this.drop(sid)
        this.send({ type: 'close', sid })
      })
      .finally(() => stream.release?.())
  }

  private openWs(open: TunnelControl & { type: 'ws.open' }, port: number): void {
    const { sid } = open
    const local = new WebSocket(`ws://127.0.0.1:${port}${open.path}`, {
      headers: Object.fromEntries(open.headers),
    })
    local.binaryType = 'arraybuffer'
    const stream: WsStream = { kind: 'ws', local, path: pathOf(open.path), openedAt: Date.now() }
    this.streams.set(sid, stream)
    local.onopen = () => {
      if (this.streams.get(sid) === stream) this.send({ type: 'ws.accept', sid })
    }
    local.onmessage = (e) => {
      if (this.streams.get(sid) !== stream || !this.ws) return
      if (typeof e.data === 'string') {
        this.ws.send(encodeData(TUNNEL_DATA.text, sid, new TextEncoder().encode(e.data)))
      } else {
        this.ws.send(encodeData(TUNNEL_DATA.binary, sid, new Uint8Array(e.data as ArrayBuffer)))
      }
    }
    local.onclose = (e) => {
      if (this.streams.get(sid) !== stream) return
      this.streams.delete(sid)
      this.send({ type: 'close', sid, code: sendableCloseCode(e.code), reason: e.reason })
    }
  }

  /** 中止一条流。对 WebSocket 流，`code` 与 `reason` 转交给本机连接。 */
  private drop(sid: number, code?: number, reason?: string): void {
    const stream = this.streams.get(sid)
    if (!stream) return
    this.streams.delete(sid)
    if (stream.kind === 'http') {
      stream.release?.()
      stream.abort.abort()
      stream.credit.close()
      stream.inbound.fail(new Error('流已关闭'))
      this.outbound?.finish(sid)
    } else {
      stream.local.close(sendableCloseCode(code), reason)
    }
  }

  private dropAll(): void {
    for (const sid of [...this.streams.keys()]) this.drop(sid, 1001, '隧道已断开')
  }
}
