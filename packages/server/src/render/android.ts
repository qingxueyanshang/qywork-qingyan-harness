/** 安卓隔离渲染窗口的本机授权。任务、文件和交回的页面均由共用队列管理。 */
import { randomBytes } from 'node:crypto'
import { NO_RENDERER, type RenderPort } from '@qywork/tools'
import { timingSafeEqual } from '../pairing.ts'
import type { RenderQueue } from './queue.ts'

const routes: Record<string, string[]> = {
  'GET /api/render/next': [],
  'GET /api/render/file': ['job'],
  'POST /api/render/page': ['job', 'key', 'label', 'width', 'height', 'range'],
  'POST /api/render/done': ['job'],
  'POST /api/render/fail': ['job'],
  'GET /api/fonts/families': [],
  'GET /api/fonts': ['name'],
  'GET /api/fonts/file': ['name', 'id'],
}

export class AndroidRenderer {
  private key = ''
  private account: string | null | undefined
  private changing = Promise.resolve()
  private closed = false

  constructor(
    private readonly queue: RenderQueue,
    private readonly socket: string,
  ) {}

  private async host(path: string, body?: string) {
    return fetch(`http://host/render/${path}`, {
      unix: this.socket,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { method: 'POST', body }),
    }).catch(() => null)
  }

  /** 同步撤销旧租约。宿主按顺序收取凭据，不等待窗口上线才宣布服务启动。 */
  identify(account: string | null) {
    if (this.closed || (this.account === account && this.key)) return this.changing
    this.account = account
    const replace = this.key !== ''
    this.key = ''
    this.queue.disconnect()
    const key = randomBytes(32).toString('hex')
    this.key = key
    this.changing = this.changing.then(async () => {
      if (replace) await this.host('key', '')
      if (this.key !== key) return
      const result = await this.host('key', key)
      if (result?.status !== 204 && this.key === key) this.key = ''
    })
    return this.changing
  }

  accepts(url: URL, request: Request, remote: boolean, address?: string): boolean {
    if (remote || !this.key || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? ''))
      return false
    const allowed = routes[`${request.method} ${url.pathname}`]
    if (
      !allowed ||
      !timingSafeEqual(request.headers.get('authorization') ?? '', `Bearer ${this.key}`)
    )
      return false
    for (const name of url.searchParams.keys()) {
      if (!allowed.includes(name) || url.searchParams.getAll(name).length !== 1) return false
    }
    return true
  }

  private async ready(key: string): Promise<boolean> {
    if (!key || key !== this.key || !this.queue.connected()) return false
    const status = await this.host('status')
    return (
      status?.status === 200 &&
      (await status.text().catch(() => '')) === 'ready' &&
      key === this.key &&
      this.queue.connected()
    )
  }

  async port(): Promise<RenderPort | null> {
    const key = this.key
    if (!(await this.ready(key))) return null
    return {
      render: async (path, format, signal) => {
        if (!(await this.ready(key)) || key !== this.key) return { ok: false, message: NO_RENDERER }
        return this.queue.render(path, format, signal)
      },
    }
  }

  stop() {
    this.closed = true
    this.key = ''
    this.queue.disconnect()
    return this.changing.then(() => this.host('key', ''))
  }
}
