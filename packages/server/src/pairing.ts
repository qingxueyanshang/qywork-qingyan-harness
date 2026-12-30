/**
 * 配对与鉴权。
 *
 * 本机令牌随进程有效，不能经隧道分发。远程令牌只在对应设备授权期间有效，不落盘。
 * 每次打开设备均重新签发，云端按来源会话撤销。访问和重连不延长有效期。
 */

/** 远程控制端须在到期前通过云端重新打开设备。 */
export const REMOTE_TOKEN_TTL_MS = 15 * 60_000

interface Grant {
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
  connections: Set<() => void>
}

export class Pairing {
  private readonly grants = new Map<string, Grant>()
  readonly token: string
  readonly deviceName: string

  /** `token` 由外部提供（桌面外壳经标准输入交付），未提供时随进程生成。 */
  constructor(opts: { token?: string; deviceName?: string } = {}) {
    this.token = opts.token || generateToken()
    this.deviceName = opts.deviceName ?? 'QyWork'
  }

  issueRemote(): { token: string; deviceName: string } {
    const token = generateToken()
    const expiresAt = Date.now() + REMOTE_TOKEN_TTL_MS
    const timer = setTimeout(() => this.revokeRemote(token), REMOTE_TOKEN_TTL_MS)
    timer.unref()
    this.grants.set(token, { expiresAt, timer, connections: new Set() })
    return { token, deviceName: this.deviceName }
  }

  /** 监听器决定令牌的作用域。休眠恢复时计时器可能尚未执行，验证时也检查绝对期限。 */
  verify(candidate: string | null | undefined, remote = false): candidate is string {
    if (typeof candidate !== 'string' || !candidate) return false
    if (!remote) return timingSafeEqual(candidate, this.token)
    const grant = this.grants.get(candidate)
    if (!grant) return false
    if (Date.now() < grant.expiresAt) return true
    this.revokeRemote(candidate)
    return false
  }

  /** 已通过验证的连接随授权终止；普通断线只移除连接，不撤销同一来源的其他请求。 */
  onRevoke(token: string, close: () => void): () => void {
    const connections = this.grants.get(token)?.connections
    connections?.add(close)
    return () => connections?.delete(close)
  }

  revokeRemote(token: string): void {
    const grant = this.grants.get(token)
    if (!grant) return
    this.grants.delete(token)
    clearTimeout(grant.timer)
    for (const close of grant.connections) close()
  }

  revokeAll(): void {
    for (const token of this.grants.keys()) this.revokeRemote(token)
  }
}

function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 定长比较。长度不同时可以直接返回 false（长度本身不是秘密），
 * 但内容比较必须完整执行，不能在遇到第一个不同字符时返回。
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

/** 从请求中读取令牌：Authorization 头优先，其次 query（用于 WebSocket 握手）。 */
export function extractToken(req: Pick<Request, 'headers' | 'url'>): string | null {
  const auth = req.headers.get('authorization')
  if (auth?.startsWith('Bearer ')) return auth.slice(7)
  const url = new URL(req.url)
  return url.searchParams.get('token')
}
