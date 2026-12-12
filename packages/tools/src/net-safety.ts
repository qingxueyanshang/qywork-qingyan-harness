/**
 * 网络访问的 SSRF 防护。
 *
 * **这是 agent 网络访问工具的前置条件，不是额外加固。** agent 会用模型生成的 URL 发出请求，
 * 这些 URL 可能来自模型读取到的网页内容、用户粘贴的文本，或由模型臆造。不拦截内网地址时，
 * 模型可以访问以下目标：
 *
 * - `169.254.169.254`：云厂商的元数据端点，一次请求即可取得实例凭证。
 * - `127.0.0.1` / `localhost`：本机上运行的其他服务，包括 qy 自身的 API。
 * - `10.x` / `192.168.x` / `172.16-31.x`：内网中的其他机器。
 *
 * **三个易遗漏的环节**：
 * 1. **重定向后必须重新校验。** 只检查首个 URL 无法拦截 `http://evil.com` 302 到
 *    `http://169.254.169.254`。因此 fetch 必须手动跟随重定向，每一跳都重新检查。
 * 2. **必须按解析后的 IP 判定，不能只检查主机名。** `metadata.evil.com` 的 A 记录可以
 *    指向 169.254.169.254，DNS 由攻击者控制。
 * 3. **IPv6 的等价写法**：`::1`、`::ffff:127.0.0.1`（IPv4 映射地址）、
 *    `fc00::/7`（唯一本地地址）都必须拦截。只匹配 `127.0.0.1` 字符串的检查无效。
 *
 * 默认拒绝：无法判定的地址一律拒绝。
 */

import { isIP } from 'node:net'
import {
  type BlockReason,
  checkUrl,
  readBounded,
  type SafetyOptions,
  WEB_PAGE_BYTES,
} from '@qywork/ai'

export {
  type BlockReason,
  checkUrl,
  classifyAddress,
  type SafetyOptions,
  type SafetyVerdict,
} from '@qywork/ai'

/** 单次请求最多跟随的重定向次数。 */
export const MAX_REDIRECTS = 5

export interface SafeFetchResult {
  ok: boolean
  status: number
  url: string
  contentType: string | null
  body: Uint8Array
  /**
   * 响应超过读取上限，`body` 只含开头部分。调用方必须告知模型，
   * 否则截断后的正文会被当作完整的远端内容保存与引用。
   */
  truncated: boolean
  /** 被拒绝时的原因。 */
  blocked?: { reason: BlockReason; message: string; url: string }
  redirects: string[]
}

/**
 * 经过 SSRF 防护的 fetch。
 *
 * **手动跟随重定向**，每一跳都重新校验。使用 `redirect: 'follow'` 由运行时自动跟随时，
 * 中间各跳完全不经过检查，这是最常见的绕过方式。
 */
export async function safeFetch(
  raw: string,
  opts: SafetyOptions & {
    signal?: AbortSignal
    maxBytes?: number
    timeoutMs?: number
    /** 默认 GET。只有插件的 net.fetch 使用非 GET 方法。 */
    method?: string
    /** 额外请求头。逐跳头与 host 会被剥离。 */
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<SafeFetchResult> {
  const redirects: string[] = []
  let current = raw
  let method = (opts.method ?? 'GET').toUpperCase()
  let body = opts.body
  let extraHeaders = sanitizeHeaders(opts.headers)
  const origin = originOf(raw)

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const verdict = await checkUrl(current, opts)
    if (!verdict.allowed) {
      return {
        ok: false,
        status: 0,
        url: current,
        contentType: null,
        body: new Uint8Array(0),
        truncated: false,
        blocked: {
          reason: verdict.reason ?? 'reserved',
          message: verdict.message ?? '被安全策略阻止',
          url: current,
        },
        redirects,
      }
    }

    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000)
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout

    // 按校验时解析得到的 IP 连接，不把主机名再交给 fetch 解析。
    // 两次解析之间存在 DNS 重绑定窗口：第一次返回公网 IP 并通过检查，
    // 第二次返回 127.0.0.1 / 169.254.169.254。
    const pinned = pinToAddress(current, verdict.resolved)

    const res = await fetch(pinned.url, {
      method,
      redirect: 'manual',
      signal,
      headers: {
        // 如实声明客户端身份。伪装成浏览器只会使站点的反爬策略更难诊断。
        'user-agent': 'qywork-agent/0.1 (+https://github.com/qywork)',
        accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5',
        ...extraHeaders,
        // URL 中是 IP，必须带上原主机名，虚拟主机才能正确路由。
        ...(pinned.host ? { host: pinned.host } : {}),
      },
      // TLS 证书仍按原主机名校验：servername 不正确时连接失败（已实测），
      // 因此固定 IP 不会降低证书校验强度。
      ...(pinned.servername ? { tls: { servername: pinned.servername } } : {}),
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
    } as RequestInit)

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) break
      redirects.push(current)
      const next = new URL(location, current).toString()

      // 跨源跳转必须丢弃 authorization。
      //
      // 保留时凭证会发往其他源：请求 api.example.com（带 token），
      // 对方返回 302 到 evil.com，凭证随重定向发出。
      // 浏览器默认执行此处理；这里手动跟随重定向，因此必须自行处理。
      if (originOf(next) !== origin) extraHeaders = dropAuth(extraHeaders)

      // 303 一律改为 GET；301/302 上的非 GET 请求也改为 GET 并丢弃请求体。
      // 规范要求保留方法，但主流客户端均改为 GET，服务端也按此实现；
      // 按规范保留会使真实站点在重定向后再次收到整个请求体。
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET')) {
        method = 'GET'
        body = undefined
      }
      current = next
      continue
    }

    const bounded = await readBounded(res, opts.maxBytes ?? WEB_PAGE_BYTES)
    return {
      ok: res.ok,
      status: res.status,
      url: current,
      contentType: res.headers.get('content-type'),
      body: bounded.bytes,
      truncated: bounded.truncated,
      redirects,
    }
  }

  return {
    ok: false,
    status: 0,
    url: current,
    contentType: null,
    body: new Uint8Array(0),
    truncated: false,
    blocked: { reason: 'reserved', message: `重定向超过 ${MAX_REDIRECTS} 跳`, url: current },
    redirects,
  }
}

/**
 * 逐跳头（hop-by-hop）与 host 不允许调用方指定。
 *
 * 这些头描述当前一跳连接的传输方式，由 fetch 自行计算。允许调用方覆盖 `host`
 * 会直接绕过 SSRF 防护：防护按 URL 中的主机解析 IP，而反向代理按 Host 头路由，
 * 两者不一致时，校验过的 IP 与实际访问的服务不再对应。
 */
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
  'content-length',
])

function sanitizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase().trim()
    if (!key || FORBIDDEN_HEADERS.has(key)) continue
    // 头值中的 CR/LF 可用于响应拆分与请求走私，含有时丢弃整个头。
    if (/[\r\n]/.test(String(v))) continue
    out[key] = String(v)
  }
  return out
}

/**
 * 把 URL 的主机替换为已解析的 IP，并返回需要随请求发送的原主机名。
 *
 * `resolved` 与原主机相同（主机名本身是 IP 字面量，或命中 allowHosts）时原样返回，
 * 不做多余改写。
 */
function pinToAddress(
  raw: string,
  resolved: string | undefined,
): { url: string; host?: string; servername?: string } {
  if (!resolved) return { url: raw }
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return { url: raw }
  }
  const original = u.hostname.replace(/^\[|\]$/g, '')
  if (original.toLowerCase() === resolved.toLowerCase()) return { url: raw }

  const host = u.host
  u.hostname = isIP(resolved) === 6 ? `[${resolved}]` : resolved
  return { url: u.toString(), host, servername: original }
}

/**
 * 跨源跳转时保留的请求头。
 *
 * 不能只删除 `authorization` / `cookie`：凭证同样常见于 `x-api-key` 等自定义头，
 * 插件的 net.fetch 即如此使用。因此采用白名单，名单之外的头一律丢弃：
 * 逐条枚举凭证头无法列全，而跨源之后需要保留的头数量很少。
 */
const CROSS_ORIGIN_KEEP = new Set(['accept', 'accept-language', 'user-agent', 'content-type'])

function dropAuth(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (CROSS_ORIGIN_KEEP.has(k)) out[k] = v
  }
  return out
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}
