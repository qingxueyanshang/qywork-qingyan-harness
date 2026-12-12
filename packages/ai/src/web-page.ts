/** 网页读取的地址校验及响应解析，电脑端与云端网关共用。 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type BlockReason =
  | 'scheme_not_allowed'
  | 'loopback'
  | 'private_network'
  | 'link_local'
  | 'cloud_metadata'
  | 'reserved'
  | 'dns_failed'
  | 'malformed_url'
  | 'port_not_allowed'

export interface SafetyVerdict {
  allowed: boolean
  reason?: BlockReason
  /** 展示给用户与模型的说明，必须具体到能据此判断拒绝原因。 */
  message?: string
  /** 解析得到的地址。放行时用它建立连接，以避免 DNS 重绑定。 */
  resolved?: string
}

/** 只允许 http/https。file:// 可读取本地文件，ftp/gopher 是常见的 SSRF 利用协议。 */
const ALLOWED_SCHEMES = new Set(['http:', 'https:'])

/**
 * 允许的端口。
 *
 * 不限制端口时，`http://127.0.0.1:6379` 这类攻击内网 Redis 的请求也会被放行。
 * 主机检查已拦截回环地址，端口限制可以额外拦截内网机器上的非 Web 服务。
 */
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443, 3000, 8000])

/** 云厂商元数据端点。命中即拒绝，并单独归类：这类端点风险最高。 */
const METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200', // 阿里云
  'fd00:ec2::254', // AWS IMDSv6
])

export interface SafetyOptions {
  /**
   * 允许访问私有网络，默认 false。
   * 仅在用户于配置中显式开启时为 true，用于本地开发时访问自行启动的服务。
   */
  allowPrivate?: boolean
  /** 额外放行的主机名（用户显式配置的内网服务）。 */
  allowHosts?: string[]
  /** DNS 解析超时。默认 3 秒。 */
  dnsTimeoutMs?: number
}

/**
 * 带超时的 DNS 解析。
 *
 * `dns.lookup()` 没有超时参数，经由系统解析器执行。DNS 被劫持、上游不可达
 * 或查询不存在的 TLD 时，它可能等待到系统级超时（数十秒），期间整个工具调用处于阻塞状态。
 *
 * 超时按解析失败处理（默认拒绝），不放行。
 */
async function resolveWithTimeout(host: string, timeoutMs: number): Promise<string> {
  const timer = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('dns timeout')), timeoutMs).unref?.(),
  )
  const res = await Promise.race([lookup(host), timer])
  return res.address
}

/**
 * 校验一个 URL 是否允许请求。
 *
 * 需要 DNS 解析，因此是异步函数。**返回的 `resolved` 应当用于实际连接**：
 * 校验时与连接时各解析一次，两次之间的间隔即为 DNS 重绑定攻击的入口。
 */
export async function checkUrl(raw: string, opts: SafetyOptions = {}): Promise<SafetyVerdict> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { allowed: false, reason: 'malformed_url', message: `URL 无法解析：${raw}` }
  }

  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    return {
      allowed: false,
      reason: 'scheme_not_allowed',
      message: `只允许 http/https，收到 ${url.protocol}`,
    }
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')

  if (opts.allowHosts?.includes(host)) {
    return { allowed: true, resolved: host }
  }

  if (METADATA_HOSTS.has(host)) {
    return {
      allowed: false,
      reason: 'cloud_metadata',
      message: `拒绝访问云元数据端点：${host}`,
    }
  }

  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  if (!ALLOWED_PORTS.has(port)) {
    return { allowed: false, reason: 'port_not_allowed', message: `端口 ${port} 不在允许列表内` }
  }

  // 主机名本身是 IP 时无需解析。
  const literal = isIP(host)
  let address = host
  if (!literal) {
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return { allowed: false, reason: 'loopback', message: '拒绝访问本机' }
    }
    try {
      address = await resolveWithTimeout(host, opts.dnsTimeoutMs ?? 3000)
    } catch {
      // 无法解析即拒绝。放行会把判定交给 fetch，而 fetch 此时已在建立连接。
      return { allowed: false, reason: 'dns_failed', message: `域名解析失败：${host}` }
    }
  }

  const verdict = classifyAddress(address)
  if (verdict && !(opts.allowPrivate && verdict.reason === 'private_network')) {
    return { allowed: false, ...verdict }
  }

  return { allowed: true, resolved: address }
}

/**
 * 按解析得到的 IP 分类。
 *
 * 返回 null 表示公网地址。
 */
export function classifyAddress(address: string): { reason: BlockReason; message: string } | null {
  const v = isIP(address)
  if (v === 4) return classifyV4(address)
  if (v === 6) return classifyV6(address)
  return { reason: 'reserved', message: `无法识别的地址：${address}` }
}

function classifyV4(address: string): { reason: BlockReason; message: string } | null {
  const p = address.split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { reason: 'reserved', message: `非法 IPv4：${address}` }
  }
  const [a, b] = p as [number, number, number, number]

  if (a === 127) return { reason: 'loopback', message: `拒绝访问回环地址 ${address}` }
  if (a === 0) return { reason: 'reserved', message: `拒绝访问保留地址 ${address}` }
  // 169.254/16 是链路本地段，云元数据端点位于该段内。
  if (a === 169 && b === 254) {
    return { reason: 'link_local', message: `拒绝访问链路本地地址 ${address}（含云元数据端点）` }
  }
  if (a === 10) return { reason: 'private_network', message: `拒绝访问内网地址 ${address}` }
  if (a === 172 && b >= 16 && b <= 31) {
    return { reason: 'private_network', message: `拒绝访问内网地址 ${address}` }
  }
  if (a === 192 && b === 168) {
    return { reason: 'private_network', message: `拒绝访问内网地址 ${address}` }
  }
  // 100.64/10 运营商级 NAT，198.18/15 基准测试段，224+ 组播与保留。
  if (a === 100 && b >= 64 && b <= 127) {
    return { reason: 'private_network', message: `拒绝访问 CGNAT 地址 ${address}` }
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return { reason: 'reserved', message: `拒绝访问保留地址 ${address}` }
  }
  if (a >= 224) return { reason: 'reserved', message: `拒绝访问组播/保留地址 ${address}` }

  return null
}

/**
 * 展开为 8 组 16 位数。`::` 补零，尾部的点分十进制段折算为两组。
 *
 * IPv6 **只能按展开后的数值判定，不能按字面量匹配**：同一地址有大量等价写法，
 * `::ffff:127.0.0.1` 与 `::ffff:7f00:1` 是同一个回环地址，按写法枚举必然遗漏。
 *
 * 无法解析时返回 null，调用方按默认拒绝处理。
 */
function expandV6(address: string): number[] | null {
  // 区域标识（fe80::1%eth0）不参与地址判定。
  const bare = (address.split('%')[0] ?? '').toLowerCase()
  const halves = bare.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const parts = side.split(':')
    const out: number[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? ''
      // 尾部允许一个点分十进制段（::ffff:127.0.0.1），它占两组。
      if (part.includes('.')) {
        if (i !== parts.length - 1) return null
        const oct = part.split('.').map(Number)
        if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null
        }
        out.push(((oct[0] as number) << 8) | (oct[1] as number))
        out.push(((oct[2] as number) << 8) | (oct[3] as number))
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }

  const head = parseSide(halves[0] ?? '')
  const tail = halves.length === 2 ? parseSide(halves[1] ?? '') : []
  if (head === null || tail === null) return null

  if (halves.length === 1) return head.length === 8 ? head : null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null
  return [...head, ...new Array<number>(fill).fill(0), ...tail]
}

function classifyV6(address: string): { reason: BlockReason; message: string } | null {
  const g = expandV6(address)
  if (!g) return { reason: 'reserved', message: `无法识别的 IPv6 地址：${address}` }

  if (g.every((x) => x === 0)) return { reason: 'reserved', message: '拒绝访问未指定地址' }
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) {
    return { reason: 'loopback', message: `拒绝访问回环地址 ${address}` }
  }

  // IPv4 映射（::ffff:x）与 IPv4 兼容（::x）地址：低 32 位即 IPv4 地址，
  // 必须还原为 IPv4 后判定，否则加一个前缀即可绕过全部 IPv4 规则。
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const hi = g[6] as number
    const lo = g[7] as number
    return classifyV4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.'))
  }

  const first = g[0] as number
  // fc00::/7 唯一本地地址，相当于 IPv6 的内网段。
  if ((first & 0xfe00) === 0xfc00) {
    return { reason: 'private_network', message: `拒绝访问 IPv6 内网地址 ${address}` }
  }
  // fe80::/10 链路本地。
  if ((first & 0xffc0) === 0xfe80) {
    return { reason: 'link_local', message: `拒绝访问 IPv6 链路本地地址 ${address}` }
  }
  // ff00::/8 组播。
  if ((first & 0xff00) === 0xff00) {
    return { reason: 'reserved', message: `拒绝访问 IPv6 组播地址 ${address}` }
  }
  return null
}

/**
 * 按上限读取响应体。
 *
 * 不能直接调用 `res.arrayBuffer()`：对方可以返回无限流，导致内存耗尽。
 * Content-Length 不可信（可以不发送，也可以与实际不符），因此按实际读取的字节数计算。
 *
 * `truncated` 按实际读取的字节判定：读满上限后再读一次，流未结束即为截断。
 */
export async function readBounded(
  res: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  const reader = res.body.getReader()
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
    truncated = total > maxBytes || (total === maxBytes && !(await reader.read()).done)
  } finally {
    // 提前停止时必须主动取消，否则连接会保持到超时。
    await reader.cancel().catch(() => {})
  }

  const out = new Uint8Array(Math.min(total, maxBytes))
  let off = 0
  for (const c of chunks) {
    if (off >= out.byteLength) break
    const slice = c.subarray(0, out.byteLength - off)
    out.set(slice, off)
    off += slice.byteLength
  }
  return { bytes: out, truncated }
}

/** 本机网页读取与网页抓取接口共用的正文读取上限。 */
export const WEB_PAGE_BYTES = 4 * 1024 * 1024

/** DeepSeek 网页抓取只接受最长 8192 个字符的 HTTP(S) 地址。片段只在浏览器内使用。 */
export function shareablePageUrl(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.username || url.password || !ALLOWED_SCHEMES.has(url.protocol)) return null
  // 带访问凭证、临时签名的链接只由电脑读取，不转交网页抓取服务。
  for (const name of url.searchParams.keys()) {
    if (
      /(?:^|[-_])(?:token|access_?token|auth|authorization|credential|password|passwd|api_?key|key|signature|sig|sign|secret|session|sessionid|securitytoken|ticket|jwt|code)$/i.test(
        name,
      )
    )
      return null
  }
  const value = raw.split('#', 1)[0]!.trim()
  return [...value].length <= 8192 ? value : null
}

/** 接口只在返回有效正文时计费。按实际字节限制响应，JSON 中单个字符至多转义为六个字节。 */
export async function readWebPage(
  res: Response,
): Promise<{ title: string; content: string; credits?: number } | null> {
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  const { bytes, truncated } = await readBounded(res, WEB_PAGE_BYTES * 6 + 1024)
  if (truncated) return null
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
  if (
    !data ||
    typeof data !== 'object' ||
    !('title' in data) ||
    typeof data.title !== 'string' ||
    !('content' in data) ||
    typeof data.content !== 'string' ||
    !data.content.trim()
  )
    return null
  return {
    title: data.title,
    content: data.content,
    ...('credits' in data && typeof data.credits === 'number' ? { credits: data.credits } : {}),
  }
}
