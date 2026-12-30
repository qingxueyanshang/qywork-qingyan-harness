/**
 * 多设备测试的页面环境：只替换 `fetch`、`WebSocket` 与页面重新加载，其余为产品代码。
 *
 * 断言以实际发出的地址、令牌与 `ws` 为准：发错设备的错误只能在这里观察到。
 * 宿主与执行目标在模块加载时确定，因此每种页面使用独立的测试文件，先 `installPage` 再动态导入产品模块。
 */

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { deviceFeatures, type ServerCapabilities } from '@qywork/core'

/** 未连接桌面组件的执行端握手。 */
export function capabilitiesFor(platform: string): ServerCapabilities {
  const features = deviceFeatures(platform)
  return {
    features,
    ...(!features.shell ? { hostTools: false } : {}),
    browser: { connected: false, runtimeSupported: false },
    desktop: { connected: false, workerReady: false, authorized: false, missing: [] },
    sandbox: { backend: 'none', active: false, reason: '' },
  }
}

export const HOME = 'http://127.0.0.1:7717'
export const PHONE = 'https://phone.qywork.io'

export interface Sent {
  origin: string
  method: string
  path: string
  ws: string | null
  auth: string | null
  body: unknown
}

type Reply = Response | Promise<Response>

export class FakeSocket {
  static all: FakeSocket[] = []
  readyState = 0
  readonly sent: { type: string; [key: string]: unknown }[] = []
  private readonly handlers = new Map<string, ((e: { data?: unknown }) => void)[]>()

  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  addEventListener(type: string, fn: (e: { data?: unknown }) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn])
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.fire('close')
  }
  private fire(type: string, data?: unknown): void {
    for (const fn of this.handlers.get(type) ?? []) fn({ data })
  }
  deliver(message: unknown): void {
    this.fire('message', JSON.stringify(message))
  }
  /** 建立连接，服务端随后可以接受或拒绝握手。 */
  start(): void {
    this.readyState = 1
    this.fire('open')
  }
  accept(currentSeq = 1): void {
    this.start()
    this.deliver({
      type: 'hello.ok',
      streamId: 'stream-1',
      serverTime: Date.now(),
      capabilities: { browser: { connected: false }, desktop: {} },
      busyConversations: [],
      currentSeq,
      resync: false,
      panelTabs: [],
    })
  }
  reject(): void {
    this.start()
    this.deliver({ type: 'hello.err', reason: 'bad_token', message: '令牌无效' })
    this.close()
  }
}

export const requests: Sent[] = []

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** 设备打开后的配对地址。 */
export const pairing = (token: string): { url: string } => ({
  url: `${PHONE}/#t=${token}&n=Pocket`,
})

let answer: (request: Sent) => Reply | undefined = () => undefined

/** 设置应答。没有给出应答的请求返回 404，不抛出：页面上的辅助读取各自处理失败。 */
export function respond(next: typeof answer): void {
  answer = next
}

export function installPage(
  url: string,
  options: { globals?: Record<string, unknown>; session?: Record<string, unknown> } = {},
): void {
  GlobalRegistrator.register({ url })
  Object.assign(globalThis, options.globals)
  for (const [key, value] of Object.entries(options.session ?? {}))
    sessionStorage.setItem(key, JSON.stringify(value))
  Object.assign(globalThis, {
    WebSocket: Object.assign(FakeSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }),
    fetch: async (input: string, init?: RequestInit) => {
      const target = new URL(input, location.href)
      const sent: Sent = {
        origin: target.origin,
        method: init?.method ?? 'GET',
        path: target.pathname,
        ws: target.searchParams.get('ws'),
        auth: new Headers(init?.headers).get('authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      }
      requests.push(sent)
      return (await answer(sent)) ?? json({ message: '没有应答' }, 404)
    },
  })
}

export async function uninstallPage(): Promise<void> {
  await GlobalRegistrator.unregister()
}
