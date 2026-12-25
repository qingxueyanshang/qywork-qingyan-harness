/**
 * 覆盖范围：`cloud/tunnel.ts`、`cloud/remote.ts`、`cloud/remote-transfer.ts`，以及 `server.ts` 的远程监听器。
 * 云端是本文件中的模拟隧道中心，帧格式与云端仓库的隧道中心相同；本机一侧前半部分是一个简单的 HTTP 与 WebSocket 服务，
 * 后半部分是完整的 `serve()`。
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  CLOUD_PROVIDER,
  decodeData,
  encodeData,
  type LogRecord,
  setLogSink,
  TUNNEL_CLOSE,
  TUNNEL_CONNECTION_WINDOW,
  TUNNEL_DATA,
  TUNNEL_PROTOCOL_VERSION,
  TUNNEL_STREAM_WINDOW,
  TUNNEL_WINDOW,
  type TunnelControl,
} from '@qywork/core'
import { loadConfig, type QyConfig, saveConfig } from '@qywork/runtime'
import { ContentStore, contentPathFor, Store } from '@qywork/store'
import type { ServerWebSocket } from 'bun'
import { EventBus } from '../bus.ts'
import { serve } from '../server.ts'
import { RemoteAccess } from './remote.ts'
import { watchRequestProgress } from './request-progress.ts'
import { TunnelClient, type TunnelStatus } from './tunnel.ts'

type Received =
  | { control: TunnelControl }
  | { data: { kind: number; sid: number; payload: Uint8Array } }

/** 模拟的隧道中心：接受 hello、应答 welcome，按测试的需要向电脑端发起请求。 */
class FakeCloud {
  readonly server: ReturnType<typeof Bun.serve<undefined>>
  hellos: { protocol: number; key: string; remote?: boolean }[] = []
  /** 设定后，下一次 hello 以该关闭码拒绝。 */
  reject: number | null = null
  ws: ServerWebSocket<undefined> | null = null
  private frames: Received[] = []
  private wake: (() => void) | null = null
  private sid = 1
  closes: number[] = []

  constructor() {
    this.server = Bun.serve<undefined>({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req, srv) =>
        srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 }),
      websocket: {
        message: (ws, raw) => {
          if (typeof raw === 'string') {
            const control = JSON.parse(raw) as TunnelControl
            if (control.type === 'hello') {
              this.hellos.push(control)
              if (this.reject !== null) {
                const code = this.reject
                this.reject = null
                ws.close(code)
                return
              }
              this.ws = ws
              ws.send(JSON.stringify({ type: 'welcome' }))
              return
            }
            if (control.type === 'ping') return
            this.frames.push({ control })
          } else {
            this.frames.push({ data: decodeData(new Uint8Array(raw))! })
          }
          this.wake?.()
        },
        close: (ws) => {
          if (this.ws === ws) this.ws = null
          this.closes.push(Date.now())
          this.wake?.()
        },
      },
    })
  }

  get origin(): string {
    return `http://127.0.0.1:${this.server.port}`
  }

  send(frame: TunnelControl): void {
    this.ws?.send(JSON.stringify(frame))
  }

  async next<T>(pick: (r: Received) => T | undefined, ms = 3000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      for (let i = 0; i < this.frames.length; i++) {
        const hit = pick(this.frames[i] as Received)
        if (hit !== undefined) {
          this.frames.splice(i, 1)
          return hit
        }
      }
      const left = deadline - Date.now()
      if (left <= 0) throw new Error('等待帧超时')
      await Promise.race([
        new Promise<void>((r) => {
          this.wake = r
        }),
        Bun.sleep(left),
      ])
    }
  }

  control<K extends TunnelControl['type']>(
    type: K,
    sid?: number,
  ): Promise<TunnelControl & { type: K }> {
    return this.next((r) =>
      'control' in r &&
      r.control.type === type &&
      (sid === undefined || (r.control as { sid?: number }).sid === sid)
        ? (r.control as TunnelControl & { type: K })
        : undefined,
    )
  }

  /** 经隧道发起一个 HTTP 请求，读取完整响应（按窗口归还）。 */
  async request(
    method: string,
    path: string,
    headers: [string, string][] = [],
    body?: Uint8Array,
  ): Promise<{ status: number; headers: [string, string][]; body: Uint8Array }> {
    const sid = this.sid++
    this.send({ type: 'http.open', sid, method, path, headers })
    if (body) {
      let credit = TUNNEL_WINDOW
      for (let at = 0; at < body.length; at += 64 * 1024) {
        while (credit <= 0) credit += (await this.control('window', sid)).bytes
        const piece = body.subarray(at, at + 64 * 1024)
        credit -= piece.length
        this.ws?.send(encodeData(TUNNEL_DATA.body, sid, piece))
      }
    }
    this.send({ type: 'end', sid })
    const head = await this.control('http.head', sid)
    const chunks: Uint8Array[] = []
    for (;;) {
      const r = await this.next((x) =>
        ('data' in x && x.data.sid === sid) ||
        ('control' in x &&
          (x.control as { sid?: number }).sid === sid &&
          x.control.type !== 'window')
          ? x
          : undefined,
      )
      if ('data' in r) {
        chunks.push(r.data.payload.slice())
        this.send({ type: 'window', sid, bytes: r.data.payload.length })
        continue
      }
      if (r.control.type !== 'end') throw new Error(`流被中止：${r.control.type}`)
      break
    }
    return { status: head.status, headers: head.headers, body: Buffer.concat(chunks) }
  }

  newSid(): number {
    return this.sid++
  }

  stop(): Promise<void> {
    return this.server.stop(true)
  }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await Bun.sleep(5)
  }
}

describe('隧道客户端', () => {
  const cloud = new FakeCloud()
  let received: { path: string; headers: Headers; body: number }[] = []
  const local = Bun.serve<undefined>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === '/ws') {
        return srv.upgrade(req, { data: undefined })
          ? undefined
          : new Response('no', { status: 400 })
      }
      const body = (await req.arrayBuffer()).byteLength
      received.push({ path: url.pathname + url.search, headers: req.headers, body })
      if (url.pathname === '/gzip') {
        return new Response(gzipSync('压缩的内容'), {
          headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' },
        })
      }
      if (url.pathname === '/redirect') return Response.redirect('/elsewhere', 302)
      return new Response(`收到 ${body} 字节`, { status: 201 })
    },
    websocket: {
      message: (ws, raw) => {
        ws.send(`回声：${raw}`)
      },
      open: (ws) => {
        ws.send('已连接')
      },
      close: () => {
        localClosed++
      },
    },
  })
  const statuses: TunnelStatus[] = []
  let client: TunnelClient | null = null
  /** 本机 WebSocket 服务上已关闭的连接数。 */
  let localClosed = 0

  const start = (pairing = { token: 'tok', deviceName: '电脑' }) => {
    statuses.length = 0
    client = new TunnelClient({
      apiOrigin: cloud.origin,
      key: 'qyd_key',
      localPort: local.port ?? 0,
      pairing: () => pairing,
      onStatus: (s) => statuses.push(s),
      backoffMs: () => 20,
    })
    client.start()
    return client
  }

  afterEach(() => {
    client?.stop()
    client = null
    received = []
  })

  afterAll(async () => {
    await cloud.stop()
    await local.stop(true)
  })

  test('握手携带设备密钥、协议版本、远程访问开关与本端的窗口，welcome 后状态为在线', async () => {
    const c = start()
    await until(() => c.status.state === 'online')
    expect(cloud.hellos.at(-1)).toEqual({
      type: 'hello',
      protocol: TUNNEL_PROTOCOL_VERSION,
      key: 'qyd_key',
      remote: true,
      window: TUNNEL_STREAM_WINDOW,
      connectionWindow: TUNNEL_CONNECTION_WINDOW,
    } as never)
    expect(c.status).toEqual({ state: 'online' })
  })

  test('HTTP 请求转发给本机：路径、请求头与大于窗口的请求体原样送达；响应字节不解压；重定向原样返回', async () => {
    const c = start()
    await until(() => c.status.state === 'online')
    const big = new Uint8Array(TUNNEL_WINDOW * 2 + 5).fill(1)
    const res = await cloud.request('POST', '/upload?x=1', [['x-test', '1']], big)
    expect(res.status).toBe(201)
    expect(new TextDecoder().decode(res.body)).toBe(`收到 ${big.length} 字节`)
    expect(received[0]?.path).toBe('/upload?x=1')
    expect(received[0]?.headers.get('x-test')).toBe('1')

    const gz = await cloud.request('GET', '/gzip')
    expect(Object.fromEntries(gz.headers)['content-encoding']).toBe('gzip')
    expect(Buffer.from(gz.body)).toEqual(gzipSync('压缩的内容'))

    const redirect = await cloud.request('GET', '/redirect')
    expect(redirect.status).toBe(302)
  })

  test('WebSocket 转发：本机接受后双向传递消息，云端关闭时关闭本机连接', async () => {
    const c = start()
    await until(() => c.status.state === 'online')
    const closedBefore = localClosed
    const sid = cloud.newSid()
    cloud.send({ type: 'ws.open', sid, path: '/ws', headers: [] })
    await cloud.control('ws.accept', sid)
    const text = (await cloud.next((r) => ('data' in r && r.data.sid === sid ? r.data : undefined)))
      .payload
    expect(new TextDecoder().decode(text)).toBe('已连接')
    cloud.ws?.send(encodeData(TUNNEL_DATA.text, sid, new TextEncoder().encode('你好')))
    const echo = await cloud.next((r) => ('data' in r && r.data.sid === sid ? r.data : undefined))
    expect(new TextDecoder().decode(echo.payload)).toBe('回声：你好')
    cloud.send({ type: 'close', sid, code: 4000, reason: '手机已关闭' })
    // 本机连接关闭后不再回传 close：云端已删除该流。
    await until(() => localClosed > closedBefore)
  })

  /**
   * 原始失败形状：路径拼在 `http://127.0.0.1:<端口>` 之后，`@127.0.0.1:<另一端口>/x` 使前半部分成为用户信息，
   * 请求发往本机的另一个端口。
   */
  test('path 不以 / 开头的 http.open 与 ws.open 被丢弃，本机其他端口未收到请求', async () => {
    const hits: string[] = []
    const other = Bun.serve<undefined>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        hits.push(new URL(req.url).pathname)
        return srv.upgrade(req, { data: undefined }) ? undefined : new Response('other')
      },
      websocket: { message: () => {} },
    })
    try {
      const c = start()
      await until(() => c.status.state === 'online')
      const path = `@127.0.0.1:${other.port}/x`
      cloud.send({ type: 'http.open', sid: cloud.newSid(), method: 'GET', path, headers: [] })
      cloud.send({ type: 'ws.open', sid: cloud.newSid(), path, headers: [] })
      // 控制帧按顺序处理：其后的请求完成时，前两帧已处理完毕。被错误转发的请求经另一条连接
      // 到达另一个端口，与上面的请求之间没有先后保证，只能留出一段时间确认它没有到达。
      expect((await cloud.request('GET', '/after')).status).toBe(201)
      await Bun.sleep(100)
      expect(hits).toEqual([])
    } finally {
      await other.stop(true)
    }
  })

  test('日志记录连接、断开原因与慢请求；请求路径不带查询串', async () => {
    const records: LogRecord[] = []
    setLogSink((r) => {
      if (r.scope === 'tunnel') records.push(r)
    })
    try {
      statuses.length = 0
      const c = new TunnelClient({
        apiOrigin: cloud.origin,
        key: 'qyd_key',
        localPort: local.port ?? 0,
        pairing: () => ({ token: 'tok', deviceName: '电脑' }),
        onStatus: (s) => statuses.push(s),
        backoffMs: () => 20,
        slowRequestMs: 0,
      })
      client = c
      c.start()
      await until(() => c.status.state === 'online')
      expect(records.at(-1)).toMatchObject({ message: '隧道已连接', fields: { attempt: 0 } })

      const res = await cloud.request('GET', '/files/raw?token=secret')
      await until(() => records.some((r) => r.message === '慢请求'))
      const slow = records.find((r) => r.message === '慢请求')!
      expect(slow.fields).toMatchObject({
        method: 'GET',
        path: '/files/raw',
        status: 201,
        bytes: res.body.length,
      })
      expect(JSON.stringify(slow)).not.toContain('secret')

      // 手机一侧以 1006 断开时云端转交 1000，原始关闭码在 `peerCode`；日志写出原因，路径同样不带查询串。
      const sid = cloud.newSid()
      cloud.send({ type: 'ws.open', sid, path: '/ws?token=secret', headers: [] })
      await cloud.control('ws.accept', sid)
      cloud.send({ type: 'close', sid, code: 1000, peerCode: 1006 })
      await until(() => records.some((r) => r.message === '远程连接已由手机一侧关闭'))
      const phoneClosed = records.find((r) => r.message === '远程连接已由手机一侧关闭')!
      expect(phoneClosed.fields).toMatchObject({
        path: '/ws',
        peerCode: 1006,
        cause: '未收到关闭帧即断开（网络中断、页面被系统冻结或杀掉）',
        aliveMs: expect.any(Number),
      })
      expect(JSON.stringify(phoneClosed)).not.toContain('secret')

      cloud.ws?.close(4000, '测试断开')
      await until(() => records.some((r) => r.message === '隧道已断开'))
      expect(records.find((r) => r.message === '隧道已断开')?.fields).toMatchObject({
        code: 4000,
        reason: '测试断开',
        attempt: 1,
      })
      await until(() => c.status.state === 'online')
    } finally {
      setLogSink(null)
    }
  })

  test('应答 pair.request：返回当前进程的令牌与设备名', async () => {
    const c = start({ token: 'process-token', deviceName: '我的电脑' })
    await until(() => c.status.state === 'online')
    cloud.send({ type: 'pair.request', rid: 'r1' })
    expect(await cloud.control('pair.reply')).toEqual({
      type: 'pair.reply',
      rid: 'r1',
      token: 'process-token',
      deviceName: '我的电脑',
    })
  })

  test('隧道意外中断时自动重连，不将暂时离线报告为明确的错误', async () => {
    const c = start()
    await until(() => c.status.state === 'online')
    cloud.ws?.terminate()
    await until(() => statuses.length >= 3)
    expect(statuses).toEqual([
      { state: 'online' },
      { state: 'offline', message: null },
      { state: 'online' },
    ])
  })

  test('设备已被移除或需要更新时进入终态且不再重连；其余关闭按退避重连', async () => {
    cloud.reject = TUNNEL_CLOSE.deviceRevoked
    const revoked = start()
    await until(() => revoked.status.state === 'revoked')
    const hellos = cloud.hellos.length
    // 确认没有重连：退避为 20 ms，重连的 hello 会在这段时间内到达；不重连时没有可等待的事件。
    await Bun.sleep(100)
    expect(cloud.hellos.length).toBe(hellos)
    revoked.stop()

    cloud.reject = TUNNEL_CLOSE.outdated
    const outdated = start()
    await until(() => outdated.status.state === 'outdated')
    outdated.stop()

    cloud.reject = TUNNEL_CLOSE.invalidKey
    const retried = start()
    await until(() => retried.status.state === 'online')
    expect(statuses.map((s) => s.state)).toEqual(['offline', 'online'])
    expect(statuses[0]).toEqual({ state: 'offline', message: '设备密钥无效' })

    // 云端重启：立即重连。
    cloud.ws?.close(TUNNEL_CLOSE.restarting)
    await until(() => statuses.length >= 4)
    expect(statuses.slice(2).map((s) => s.state)).toEqual(['offline', 'online'])
  })

  test('被同一设备的另一条隧道替换时进入 replaced 且不再重连', async () => {
    const c = start()
    await until(() => c.status.state === 'online')
    const hellos = cloud.hellos.length
    cloud.ws?.close(TUNNEL_CLOSE.replaced)
    await until(() => c.status.state === 'replaced')
    // 确认没有重连：退避为 20 ms，重连的 hello 会在这段时间内到达；不重连时没有可等待的事件。
    await Bun.sleep(100)
    expect(cloud.hellos.length).toBe(hellos)
  })

  test('请求进度只更新本次发送，保活响应头不重置阶段，重试、输出、停止后不接收旧进度', async () => {
    const bus = new EventBus()
    const waits: [string, number][] = []
    const tracking = watchRequestProgress(bus, (id, at) => waits.push([id, at]))
    const client = new TunnelClient({
      apiOrigin: cloud.origin,
      key: 'qyd_key',
      localPort: null,
      pairing: () => ({ token: 'tok', deviceName: '电脑' }),
      onStatus: (status) => {
        if (status.state !== 'online') tracking.disconnected()
      },
      onProgress: tracking.update,
    })
    const runId = 'rn_tracking' as const
    const send = (requestId: string, phase = 'sent') =>
      bus.publish(
        { type: 'run.request', runId, requestId, phase, attempt: 0, max: 5, at: 0 } as never,
        'cv_tracking' as never,
      )
    const push = (requestId: string, percent: number) =>
      cloud.send({ type: 'request.progress', requestId, stage: 'upload', percent })
    try {
      client.start()
      await until(() => cloud.ws !== null)
      send('pr_old')
      push('pr_old', 20)
      await until(() => tracking.read('pr_old') !== undefined)
      const first = tracking.read('pr_old')
      expect(first).toEqual({ stage: 'upload', waitingSince: null })
      tracking.update({
        type: 'request.progress',
        requestId: 'pr_old',
        stage: 'upload',
        percent: 43,
      })
      send('pr_old', 'headers')
      expect(tracking.read('pr_old')).toBe(first)
      tracking.disconnected()
      expect(tracking.read('pr_old')).toBeUndefined()
      bus.publish({ type: 'run.retrying', runId } as never, 'cv_tracking' as never)
      send('pr_new')
      push('pr_old', 95)
      cloud.send({ type: 'request.progress', requestId: 'pr_new', stage: 'received' })
      await until(() => tracking.read('pr_new')?.stage === 'received')
      expect(tracking.read('pr_new')?.waitingSince).toBeNull()
      expect(tracking.read('pr_old')).toBeUndefined()
      tracking.update({ type: 'request.progress', requestId: 'pr_new', stage: 'forwarding' })
      const waitingSince = tracking.read('pr_new')?.waitingSince
      if (waitingSince == null) throw new Error('云端发起上游请求后没有记录等待起点')
      for (const stage of ['upstream', 'returning'] as const) {
        tracking.update({ type: 'request.progress', requestId: 'pr_new', stage })
        expect(tracking.read('pr_new')).toEqual({ stage, waitingSince })
      }
      tracking.disconnected()
      expect(tracking.read('pr_new')).toEqual({ stage: 'received', waitingSince })
      bus.publish({ type: 'text.delta', runId, delta: '好' } as never, 'cv_tracking' as never)
      tracking.update({ type: 'request.progress', requestId: 'pr_new', stage: 'returning' })
      expect(tracking.read('pr_new')).toBeUndefined()
      send('pr_read')
      bus.publish(
        { type: 'tool.started', runId, batchId: 'pr_read' } as never,
        'cv_tracking' as never,
      )
      tracking.update({ type: 'request.progress', requestId: 'pr_read', stage: 'returning' })
      expect(tracking.read('pr_read')).toBeUndefined()
      send('pr_stop')
      bus.publish({ type: 'run.finished', runId } as never, 'cv_tracking' as never)
      tracking.update({ type: 'request.progress', requestId: 'pr_stop', stage: 'received' })
      expect(tracking.read('pr_stop')).toBeUndefined()
      expect(waits).toEqual([['pr_new', waitingSince]])
    } finally {
      client.stop()
      tracking.stop()
    }
  })

  /** 原始失败形状：云端上架或调价、发布公告后，电脑端要等用户打开账号窗口或窗口重新获得焦点才重新读取。 */
  test('隧道是推送通道：连上与停止时告知账号，云端的三种推送帧按类型转交', async () => {
    const channel: boolean[] = []
    const pushes: string[] = []
    const access = new RemoteAccess({
      config: {
        providers: {
          [CLOUD_PROVIDER]: {
            kind: 'anthropic_messages',
            apiKey: 'qyd_key',
            baseUrl: cloud.origin,
            models: {},
          },
        },
        remote: true,
      } as QyConfig,
      origin: cloud.origin,
      tunnel: true,
      listener: { start: () => local.port ?? 0, stop: () => {} },
      pairing: () => ({ token: 'tok', deviceName: '电脑' }),
      onRevoked: async () => {},
      onPushChannel: (online) => channel.push(online),
      onPush: (type) => pushes.push(type),
      backoffMs: () => 20,
    })
    try {
      access.sync()
      await until(() => channel.at(-1) === true)
      cloud.send({ type: 'catalog.changed' })
      cloud.send({ type: 'announcements.changed' })
      cloud.send({ type: 'support.changed' })
      await until(() => pushes.length === 3)
      expect(pushes).toEqual(['catalog.changed', 'announcements.changed', 'support.changed'])
    } finally {
      access.stop()
    }
    expect(channel.at(-1)).toBe(false)
  })

  /** 原始失败形状：未开启远程访问时隧道不连接，客服回复与型号变更无法推送到电脑端。 */
  test('未开启远程访问时隧道仍连接：hello.remote 为 false，设备页面的请求以 close 应答，推送照常转交，不上送一轮结束的通知', async () => {
    const channel: boolean[] = []
    const pushes: string[] = []
    let listening = 0
    const access = new RemoteAccess({
      config: {
        providers: {
          [CLOUD_PROVIDER]: {
            kind: 'anthropic_messages',
            apiKey: 'qyd_key',
            baseUrl: cloud.origin,
            models: {},
          },
        },
      } as QyConfig,
      origin: cloud.origin,
      tunnel: true,
      listener: {
        start: () => {
          listening++
          return local.port ?? 0
        },
        stop: () => {},
      },
      pairing: () => ({ token: 'tok', deviceName: '电脑' }),
      onRevoked: async () => {},
      onPushChannel: (online) => channel.push(online),
      onPush: (type) => pushes.push(type),
      backoffMs: () => 20,
    })
    try {
      access.sync()
      await until(() => channel.at(-1) === true)
      expect(cloud.hellos.at(-1)?.remote).toBe(false)
      expect(listening).toBe(0)
      expect(access.snapshot()).toMatchObject({ available: true, enabled: false, tunnel: null })

      const httpSid = cloud.newSid()
      cloud.send({
        type: 'http.open',
        sid: httpSid,
        method: 'GET',
        path: '/api/workspace',
        headers: [],
      })
      expect(await cloud.control('close', httpSid)).toEqual({ type: 'close', sid: httpSid })
      const wsSid = cloud.newSid()
      cloud.send({ type: 'ws.open', sid: wsSid, path: '/ws', headers: [] })
      expect(await cloud.control('close', wsSid)).toEqual({ type: 'close', sid: wsSid })
      expect(received).toEqual([])

      cloud.send({ type: 'support.changed' })
      await until(() => pushes.includes('support.changed'))

      access.notify('run.finished', 'cv_1', '标题')
      cloud.send({ type: 'pair.request', rid: 'after-notify' })
      // 控制帧按顺序上送：pair.reply 之前没有 notify，说明通知未发送。
      const first = await cloud.next((r) =>
        'control' in r &&
        (r.control.type === 'notify' ||
          (r.control.type === 'pair.reply' && r.control.rid === 'after-notify'))
          ? r.control
          : undefined,
      )
      expect(first).toMatchObject({
        type: 'pair.reply',
        rid: 'after-notify',
      })
    } finally {
      access.stop()
    }
  })

  /** 原始失败形状：删除本地云端接口时写入配置失败，拒绝无人处理，`qy serve` 随之退出。 */
  test('设备已被移除而删除本地云端接口失败：记录日志，不成为未处理的拒绝', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    let attempts = 0
    const access = new RemoteAccess({
      config: {
        providers: {
          [CLOUD_PROVIDER]: {
            kind: 'anthropic_messages',
            apiKey: 'qyd_key',
            baseUrl: cloud.origin,
            models: {},
          },
        },
        remote: true,
      } as QyConfig,
      origin: cloud.origin,
      tunnel: true,
      listener: { start: () => local.port ?? 0, stop: () => {} },
      pairing: () => ({ token: 'tok', deviceName: '电脑' }),
      onRevoked: async () => {
        attempts++
        throw new Error('注入的配置写入失败')
      },
      backoffMs: () => 20,
    })
    try {
      cloud.reject = TUNNEL_CLOSE.deviceRevoked
      access.sync()
      await until(() => attempts === 1)
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
      expect(rejections).toEqual([])
      expect(access.snapshot().tunnel).toEqual({ state: 'revoked' })
    } finally {
      access.stop()
      process.off('unhandledRejection', onRejection)
    }
  })
})

describe('远程访问经 serve() 装配', () => {
  const cloud = new FakeCloud()
  let handle: ReturnType<typeof serve> | null = null
  let store: Store
  let content: ContentStore
  let dir = ''
  const previousCloud = process.env.QYWORK_CLOUD

  /*
   * 工作区目录不在此处删除：关闭数据库不保证释放文件句柄（见 `Store.close`），Windows 上同一进程内删除
   * 会以 EBUSY 失败。整轮的临时目录由 `scripts/run-tests.ts` 在测试子进程退出之后统一清理。
   */
  afterAll(async () => {
    await handle?.stop()
    store?.close()
    content?.close()
    await cloud.stop()
    if (previousCloud === undefined) delete process.env.QYWORK_CLOUD
    else process.env.QYWORK_CLOUD = previousCloud
  })

  test('经隧道只能访问令牌保护的接口；/internal 与原生宿主路径返回 404；关闭开关后断开；设备被移除后删除云端接口', async () => {
    dir = await mkdtemp(join(tmpdir(), 'qywork-remote-'))
    process.env.QYWORK_CLOUD = cloud.origin
    const config: QyConfig = {
      providers: {
        [CLOUD_PROVIDER]: {
          kind: 'anthropic_messages',
          baseUrl: cloud.origin,
          apiKey: 'qyd_device',
          models: { 'claude-sonnet-5-5': {} },
        },
      },
      active: { provider: CLOUD_PROVIDER, model: 'claude-sonnet-5-5' },
      remote: true,
    }
    await saveConfig(config)
    const dbPath = join(dir, 'db.sqlite3')
    store = new Store({ path: dbPath })
    content = new ContentStore(contentPathFor(dbPath))

    // 未传入 remote 的 serve()（测试与脚本）即使配置开启了远程访问也不连接云端：
    // 否则会以同一设备密钥替换桌面端的隧道。
    const quiet = serve({
      store,
      config: await loadConfig(),
      workspaceRoot: dir,
      content,
      port: 0,
      host: '127.0.0.1',
    })
    // 隧道客户端在 serve() 返回前即已创建，快照为空说明没有创建；hello 由连接异步发出，
    // 不连接时没有可等待的事件，留出一段时间确认没有到达。
    expect(quiet.remote.snapshot().tunnel).toBeNull()
    await Bun.sleep(200)
    expect(cloud.hellos.length).toBe(0)
    await quiet.stop()

    handle = serve({
      store,
      config: await loadConfig(),
      workspaceRoot: dir,
      content,
      port: 0,
      host: '127.0.0.1',
      updateHostKey: 'update-key',
      remote: true,
    })
    await until(() => handle?.remote.snapshot().tunnel?.state === 'online')
    expect(cloud.hellos.at(-1)?.key).toBe('qyd_device')

    const internal = await cloud.request('POST', '/internal/app-update', [
      ['x-qywork-update-key', 'update-key'],
    ])
    expect(internal.status).toBe(404)
    expect((await cloud.request('GET', '/native/desktop')).status).toBe(404)
    expect((await cloud.request('GET', '/api/workspace')).status).toBe(401)

    cloud.send({ type: 'pair.request', rid: 'r' })
    const { token } = await cloud.control('pair.reply')
    expect(token).toBe(handle.token)
    const authed = await cloud.request('GET', '/api/workspace', [
      ['authorization', `Bearer ${token}`],
    ])
    expect(authed.status).toBe(200)

    // JSON 响应在本机压缩并带 etag；再次请求携带 if-none-match 时应答 304，正文不经隧道。
    const header = (r: { headers: [string, string][] }, name: string) =>
      r.headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? null
    const bearer: [string, string] = ['authorization', `Bearer ${token}`]
    const plain = await cloud.request('GET', '/api/tools', [bearer])
    expect(header(plain, 'content-encoding')).toBeNull()
    expect(plain.body.length).toBeGreaterThan(1024)
    const packed = await cloud.request('GET', '/api/tools', [bearer, ['accept-encoding', 'gzip']])
    expect(header(packed, 'content-encoding')).toBe('gzip')
    expect(packed.body.length).toBeLessThan(plain.body.length)
    expect(Buffer.from(gunzipSync(packed.body)).equals(Buffer.from(plain.body))).toBe(true)
    const etag = header(packed, 'etag')
    expect(etag).toBe(header(plain, 'etag'))
    expect(header(packed, 'cache-control')).toBe('private, no-cache')
    const unchanged = await cloud.request('GET', '/api/tools', [
      bearer,
      ['accept-encoding', 'gzip'],
      ['if-none-match', etag ?? ''],
    ])
    expect(unchanged.status).toBe(304)
    expect(unchanged.body.length).toBe(0)

    // 另一个进程接管了隧道：状态为 replaced，重新连接后恢复在线。
    const base = `http://127.0.0.1:${handle.port}`
    const auth = { authorization: `Bearer ${handle.token}` }
    cloud.ws?.close(TUNNEL_CLOSE.replaced)
    await until(() => handle?.remote.snapshot().tunnel?.state === 'replaced')
    const again = await fetch(`${base}/api/pairing/reconnect`, { method: 'POST', headers: auth })
    expect(again.status).toBe(200)
    await until(() => handle?.remote.snapshot().tunnel?.state === 'online')

    // 关闭开关：隧道以 remote 为 false 重新连接（仍是推送通道），开关写入配置，设备页面的请求不再转发。
    const off = await fetch(`${base}/api/pairing/remote`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: false }),
    })
    expect(((await off.json()) as { enabled: boolean; tunnel: unknown }).tunnel).toBeNull()
    await until(() => cloud.hellos.at(-1)?.remote === false && cloud.ws !== null)
    expect((await loadConfig()).remote).toBeUndefined()
    const refused = cloud.newSid()
    cloud.send({
      type: 'http.open',
      sid: refused,
      method: 'GET',
      path: '/api/workspace',
      headers: [],
    })
    expect((await cloud.control('close', refused)).sid).toBe(refused)

    // 重新开启后，云端答复设备已被移除：本地删除云端接口，远程访问不再可用。
    await fetch(`${base}/api/pairing/remote`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: true }),
    })
    await until(() => cloud.hellos.at(-1)?.remote === true && cloud.ws !== null)
    cloud.ws?.close(TUNNEL_CLOSE.deviceRevoked)
    await until(() => handle?.remote.snapshot().available === false)
    const saved = await loadConfig()
    expect(saved.providers[CLOUD_PROVIDER]).toBeUndefined()
    expect(saved.active).toBeUndefined()
    const state = await (await fetch(`${base}/api/cloud/state`, { headers: auth })).json()
    expect(state).toEqual({ state: 'signed_out', reason: 'revoked' })
  })
})
