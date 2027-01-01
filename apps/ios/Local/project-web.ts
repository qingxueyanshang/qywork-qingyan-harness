/** 联网工具只提交正式接口的请求体；鉴权、请求地址和取消由原生宿主处理。 */
import {
  deliveredTokens,
  recordBatchSpent,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from '@qywork/agent/loop'
import {
  CLOUD_PROVIDER,
  type CloudFetchRequest,
  type CloudFetchResponse,
  type CloudSearchHit,
  type CloudSearchRequest,
  type CloudSearchResponse,
  FETCH_SPEND_KIND,
  type MediaSpend,
  type ResourceId,
  SEARCH_SPEND_KIND,
} from '@qywork/core'
import { intArg } from '../../../packages/tools/src/args.ts'
import { deliver, excerptBytes } from '../../../packages/tools/src/sink.ts'
import { file } from './native.ts'

type Spend = (ctx: ToolContext, spend: MediaSpend) => void
const labels = { search: '云端搜索', fetch: '云端网页读取' }
const pageBytes = 4 * 1024 * 1024

// JSContext 的 URL 由宿主的公开网址检查器提供，不包含 URLSearchParams。
function publicAddress(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const raw = input.split('#', 1)[0]!.trim()
  if (!/^https?:\/\//i.test(raw) || /[\0-\x20\\]/.test(raw) || [...raw].length > 8192) return null
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (
      url.username ||
      url.password ||
      !host ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(host) ||
      host === 'metadata.goog'
    )
      return null
    if (host.includes(':')) {
      if (!/^\[?[23][0-9a-f]{3}:/i.test(host)) return null
    } else if (
      !host.includes('.') ||
      (/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|22[4-9]|2[34]\d|25[0-5])\./.test(
        host,
      ) &&
        /^\d+(?:\.\d+){3}$/.test(host))
    )
      return null
    const port = /:(\d+)$/.exec(url.origin)?.[1]
    if (port && !['80', '443', '8080', '8443', '3000', '8000'].includes(port)) return null
    const query = raw.indexOf('?')
    if (query >= 0)
      for (const pair of raw.slice(query + 1).split('&')) {
        const key = decodeURIComponent(pair.split('=', 1)[0]!)
        if (
          /(?:^|[-_])(?:token|access_?token|auth|authorization|credential|password|passwd|api_?key|key|signature|sig|sign|secret|session|sessionid|securitytoken|ticket|jwt|code)$/i.test(
            key,
          )
        )
          return null
      }
    return raw
  } catch {
    return null
  }
}

function invalid(message: string, errorKind = 'invalid_args'): ToolOutcome {
  return { status: 'failure', executed: false, message, errorKind }
}

const coordinate = { type: 'number', minimum: 0, maximum: 1 }
const regionFields = { x_min: coordinate, y_min: coordinate, x_max: coordinate, y_max: coordinate }
function regionOf(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).some((k) => !Object.hasOwn(regionFields, k))) return null
  const { x_min = 0, y_min = 0, x_max = 1, y_max = 1 } = value as Record<string, unknown>
  if (
    typeof x_min !== 'number' ||
    typeof y_min !== 'number' ||
    typeof x_max !== 'number' ||
    typeof y_max !== 'number' ||
    !(0 <= x_min && x_min < x_max && x_max <= 1 && 0 <= y_min && y_min < y_max && y_max <= 1)
  )
    return null
  return { x_min, y_min, x_max, y_max }
}

function searchBody(args: Record<string, unknown>): CloudSearchRequest | string {
  const limit = intArg(args.limit, 8)
  if (limit === null) return 'limit 须为整数'
  const count = Math.min(20, Math.max(1, limit))
  const type = args.type ?? (args.image === undefined ? 'text' : 'image_to_image')
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (type !== 'image_to_image' && (args.image !== undefined || args.region !== undefined))
    return '仅以图搜图接受 image 和 region'
  if (type === 'text')
    return query && [...query].length <= 128 ? { query, count } : '网页搜索词须为 1–128 个字符'
  if (type !== 'text_to_image' && type !== 'image_to_image') return '搜索类型无效'
  if (
    (type === 'text_to_image' || args.query !== undefined) &&
    (!query || [...query].length > 10_000)
  )
    return '图片搜索词须为 1–10000 个字符'
  if (type === 'text_to_image') return { type, query, count }
  const url = publicAddress(args.image)
  if (!url) return '以图搜图仅支持不含访问凭证的公开 HTTP(S) 图片网址，不上传项目文件'
  const region = args.region === undefined ? undefined : regionOf(args.region)
  if (region === null) return '区域坐标须在 0 到 1 之间，且 x_min < x_max、y_min < y_max'
  return { type, count, ...(query ? { query } : {}), image: { url, ...(region ? { region } : {}) } }
}

function validHit(hit: CloudSearchHit, image: boolean) {
  if (
    typeof hit?.title !== 'string' ||
    typeof hit.url !== 'string' ||
    typeof hit.snippet !== 'string'
  )
    return false
  if (
    (hit.date != null && typeof hit.date !== 'string') ||
    (hit.site != null && typeof hit.site !== 'string')
  )
    return false
  if (!hit.image) return !image
  return (
    typeof hit.image === 'object' &&
    !Array.isArray(hit.image) &&
    Object.values(hit.image).every((item) => typeof item === 'string')
  )
}

function results(reply: CloudSearchResponse, body: CloudSearchRequest): ToolOutcome {
  const query = body.query ?? ''
  if (
    !Array.isArray(reply.results) ||
    !reply.results.every((hit) =>
      validHit(hit, body.type === 'text_to_image' || body.type === 'image_to_image'),
    )
  )
    return badReply()
  const hits = reply.results.map(({ title, url, snippet, date, site, image }) => ({
    title,
    url,
    snippet,
    ...(date ? { date } : {}),
    ...(site ? { site } : {}),
    ...(image ? { image } : {}),
  }))
  const summary = hits.length
    ? `找到 ${hits.length} 条`
    : query
      ? `未找到「${query}」的结果`
      : '未找到相似图片'
  return {
    status: 'success',
    message: `${summary}。来源：${labels.search}`,
    data: { results: hits, query, source: 'cloud' },
  }
}

function page(reply: CloudFetchResponse, url: string, ctx: ToolContext): ToolOutcome {
  if (typeof reply.title !== 'string' || typeof reply.content !== 'string' || !reply.content.trim())
    return badReply()
  const bytes = new TextEncoder().encode(reply.content)
  const contentType = 'text/markdown'
  const landed = deliver(ctx.sink, {
    toolName: 'web_fetch',
    sourceType: 'http',
    body: bytes.subarray(0, pageBytes),
    mimeType: contentType,
    query: url,
    budget: excerptBytes(ctx),
  })
  recordBatchSpent(ctx, deliveredTokens(landed.text, ctx.density))
  const truncated = bytes.length > pageBytes
  const partial = truncated ? { acquisition: 'partial' as const, acquiredBytes: pageBytes } : {}
  const coverage = { ...landed.coverage, ...partial }
  return {
    status: 'success',
    message: `已读取网页。来源：${labels.fetch}${truncated ? `；响应超过读取上限，只取得开头 ${pageBytes} 字节` : ''}`,
    data: {
      url,
      source: 'cloud',
      title: reply.title,
      contentType,
      content: landed.text,
      ...(coverage.truncated ? { coverage } : {}),
      ...partial,
    },
    ...(landed.resourceId
      ? {
          resources: [
            {
              resourceId: landed.resourceId as ResourceId,
              status: landed.status,
              contentHash: null,
              sizeBytes: coverage.totalBytes ?? 0,
              mimeType: contentType,
              coverage,
            },
          ],
        }
      : {}),
  }
}

function badReply(): ToolOutcome {
  return { status: 'failure', message: '云端联网工具响应无效', errorKind: 'invalid_response' }
}

/** 仅在宿主提供正式接口和本轮用量记录时注册。每笔只使用该次响应中的实扣积分。 */
export function cloudWebTools(onSpend: Spend): ToolSpec[] {
  async function request(
    ctx: ToolContext,
    operation: 'search' | 'fetch',
    body: CloudSearchRequest | CloudFetchRequest,
  ): Promise<ToolOutcome> {
    let response: CloudSearchResponse | CloudFetchResponse
    try {
      response = await file(
        operation === 'search' ? 'web.search' : 'web.fetch',
        { body: JSON.stringify(body) },
        ctx.signal,
      )
    } catch (error) {
      const code = (error as { code?: string }).code
      return {
        status: 'failure',
        message: ctx.signal.aborted
          ? `${labels[operation]}已停止`
          : error instanceof Error
            ? error.message
            : `${labels[operation]}失败`,
        errorKind:
          code === 'http_408' || code === 'http_504' || code === 'timeout'
            ? 'timeout'
            : 'network_error',
      }
    }
    if (!Number.isFinite(response?.credits) || response.credits < 0) return badReply()
    if (response.credits > 0)
      onSpend(ctx, {
        kind: operation === 'search' ? SEARCH_SPEND_KIND : FETCH_SPEND_KIND,
        provider: CLOUD_PROVIDER,
        model: labels[operation],
        output: operation,
        quantity: 1,
        cost: response.credits,
        currency: 'CREDIT',
        at: Date.now(),
      })
    if (ctx.signal.aborted)
      return {
        status: 'failure',
        message: `${labels[operation]}已停止`,
        errorKind: 'network_error',
      }
    if ('url' in body) return 'content' in response ? page(response, body.url, ctx) : badReply()
    return 'results' in response ? results(response, body) : badReply()
  }
  return [
    {
      name: 'web_search',
      verb: '搜索',
      category: 'web',
      facet: '搜索',
      summary: '云端搜索网页与图片链接',
      permissionEffect: 'network',
      parallelSafe: true,
      targetExtractor: (a) =>
        typeof a.image === 'string' ? a.image : typeof a.query === 'string' ? a.query : null,
      resourceKeys: (a) => [`search:${String(a.image ?? a.query ?? '')}`],
      description:
        '通过云端搜索网页或图片链接。用 web_fetch 读取公开网页正文。以图搜图仅支持用户同意联网检索的公开图片网址，指定区域也会提交完整网址。不上传项目文件。',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['text', 'text_to_image', 'image_to_image'],
            description: '网页搜索（默认）、以文搜图、以图搜图',
          },
          query: {
            type: 'string',
            description: '网页最多 128 字，搜图最多 10000 字。以图搜图可省略',
          },
          image: { type: 'string', description: '公开 HTTP(S) 图片网址' },
          region: {
            type: 'object',
            properties: regionFields,
            additionalProperties: false,
            description: '相对坐标，默认整图',
          },
          limit: { type: 'integer', description: '返回条数，默认 8，最大 20' },
        },
        additionalProperties: false,
      },
      async fn(args, ctx) {
        const body = searchBody(args)
        return typeof body === 'string' ? invalid(body) : request(ctx, 'search', body)
      },
    },
    {
      name: 'web_fetch',
      verb: '读取',
      category: 'web',
      facet: '读取',
      summary: '云端读取公开网页正文',
      permissionEffect: 'network',
      parallelSafe: true,
      targetExtractor: (a) => (typeof a.url === 'string' ? a.url : null),
      resourceKeys: (a) => [`url:${String(a.url ?? '')}`],
      description:
        '通过云端读取公开 HTTP(S) 网页的 Markdown 正文。不使用登录状态，不读取图片或原始 HTML。超长正文按回执中的资源编号用 read_resource 续读。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '不含访问凭证的完整公开网址' } },
        required: ['url'],
        additionalProperties: false,
      },
      async fn(args, ctx) {
        if (
          (args.image !== undefined && args.image !== false) ||
          (args.raw !== undefined && args.raw !== false)
        )
          return invalid('云端网页读取不支持图片或原始 HTML')
        const url = publicAddress(args.url)
        if (!url) return invalid('仅支持不含访问凭证的公开 HTTP(S) 网页网址', 'blocked_by_policy')
        return request(ctx, 'fetch', { url })
      },
    },
  ]
}
