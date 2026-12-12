/**
 * 联网工具。
 *
 * 与本地工具不同的两条约束：
 *
 * 1. 必须经过 SSRF 防护（`net-safety.ts`）。URL 来自模型，模型的 URL 来自它读取的
 *    网页内容；不拦截内网地址时，模型可以经本工具发起 SSRF 请求。
 * 2. 产出进入 sink。网页正文是典型的不可重放内容：同一个 URL 次日获取的
 *    不是同一份字节。截断丢弃的部分无法再取回，因此必须先落盘。
 */

import { deliveredTokens, recordBatchSpent, type ToolSpec } from '@qywork/agent'
import { checkUrl, httpStatusName, shareablePageUrl, WEB_PAGE_BYTES } from '@qywork/ai'
import type { IntermediateResourceRef } from '@qywork/core'
import { badIntMessage, intArg } from './args.ts'
import { safeFetch } from './net-safety.ts'
import { deliver, excerptBytes } from './sink.ts'
import {
  DEEPSEEK_QUERY_MAX,
  FETCH_SOURCE_LABEL,
  type FetchOutcome,
  SEARCH_SOURCE_LABEL,
  type SearchFailure,
  SearchPort,
} from './web/port.ts'

export const webFetchTool: ToolSpec = {
  name: 'web_fetch',
  description:
    '读取公开网页正文。默认依次尝试云端、DeepSeek 官方接口和本机；原始 HTML 仅由本机读取。' +
    '只允许 http/https 且不能指向内网地址。超长正文会自动保存，用 read_resource 取回全文。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL，含协议' },
      raw: { type: 'boolean', description: 'true=返回原始 HTML，不转纯文本。默认 false' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  verb: '读取',
  category: 'web',
  facet: '读取',
  summary: '读取网页正文',
  targetExtractor: (a) => (typeof a.url === 'string' ? a.url : null),
  // 网络访问有副作用：会把 URL（可能含敏感路径）暴露给第三方，也可能触发对方的写操作。
  permissionEffect: 'network',
  // 不同 URL 之间互不影响，可以并行。
  parallelSafe: true,
  resourceKeys: (a) => [`url:${String(a.url ?? '')}`],

  async fn(args, ctx) {
    const url = String(args.url ?? '').trim()
    if (!url) return { status: 'failure', message: '缺少 url' }

    const port = args.raw === true ? null : ctx.port(SearchPort)
    const pageUrl = port?.fetchPage ? shareablePageUrl(url) : null
    let page: FetchOutcome = { ok: false, failures: [] }
    if (pageUrl && port) {
      const verdict = await checkUrl(pageUrl)
      if (!verdict.allowed) {
        return {
          status: 'failure',
          message: `${verdict.message}（规则：${verdict.reason}）`,
          errorKind: 'blocked_by_policy',
          data: { blockedUrl: url, reason: verdict.reason },
        }
      }
      if (!ctx.signal.aborted) page = await port.fetchPage(pageUrl, ctx.signal)
    }
    if (ctx.signal.aborted)
      return { status: 'failure', message: '网页读取已停止', errorKind: 'network_error' }
    const prior = page.failures.length
      ? `（${page.failures.map((f) => `${FETCH_SOURCE_LABEL[f.source]}失败：${f.reason}`).join('；')}）`
      : ''
    let res: Awaited<ReturnType<typeof safeFetch>>
    try {
      if (page.ok) {
        const body = new TextEncoder().encode(page.content)
        res = {
          ok: true,
          status: 200,
          url: pageUrl!,
          redirects: [],
          body: body.subarray(0, WEB_PAGE_BYTES),
          truncated: body.length > WEB_PAGE_BYTES,
          contentType: 'text/markdown',
        }
      } else {
        res = await safeFetch(url, { signal: ctx.signal })
      }
    } catch (err) {
      return {
        status: 'failure',
        message: `请求失败：${err instanceof Error ? err.message : String(err)}${prior}`,
        errorKind: fetchErrorKind(err),
      }
    }

    if (res.blocked) {
      // 被安全策略拦截时说明是哪条规则：模型据此判断应更换 URL 还是放弃，
      // 只返回「失败」时它会原地重试同一个地址。
      return {
        status: 'failure',
        message: `${res.blocked.message}（规则：${res.blocked.reason}）`,
        errorKind: 'blocked_by_policy',
        data: { blockedUrl: res.blocked.url, reason: res.blocked.reason },
      }
    }

    if (!res.ok) {
      return {
        status: 'failure',
        message: `HTTP ${res.status} ${httpStatusName(res.status)}${prior}`,
        errorKind: 'http_error',
        data: { status: res.status, url: res.url },
      }
    }

    const contentType = res.contentType ?? ''
    const isHtml = contentType.includes('html')
    const text =
      args.raw === true || !isHtml
        ? new TextDecoder('utf-8').decode(res.body)
        : htmlToText(new TextDecoder('utf-8').decode(res.body))

    const landed = deliver(ctx.sink, {
      toolName: 'web_fetch',
      sourceType: 'http',
      body: new TextEncoder().encode(text),
      mimeType: contentType || 'text/plain',
      query: url,
      budget: excerptBytes(ctx),
    })
    // 摘录计入本次决策的额度：`deliver` 已把它限制在 8 KB 与剩余额度之内，
    // 一次决策中多次外部获取合计仍为一笔。
    // 必须使用 `recordBatchSpent` 而不是 `chargeBatchBudget`：抓取已发生、摘录已投递，
    // 超额时后者不累加，同一决策中其余读取工具会按不存在的余额准入。
    recordBatchSpent(ctx, deliveredTokens(landed.text, ctx.density))

    // 响应超过读取上限时，保存的也只是开头部分：在覆盖事实中记录取得不完整，
    // 避免它被当作完整的远端正文引用。
    const acquisition = res.truncated
      ? { acquisition: 'partial', acquiredBytes: res.body.byteLength }
      : {}
    const resources: IntermediateResourceRef[] = landed.resourceId
      ? [
          {
            resourceId: landed.resourceId as never,
            status: landed.status,
            contentHash: null,
            sizeBytes: landed.coverage.totalBytes ?? 0,
            mimeType: contentType || null,
            coverage: { ...landed.coverage, ...acquisition },
          },
        ]
      : []

    return {
      status: 'success',
      // 必须把重定向链告知模型：最终 URL 可能与请求的地址不同，
      // 而模型接下来可能基于该 URL 拼接相对路径。
      message:
        (res.redirects.length
          ? `已抓取（经 ${res.redirects.length} 次重定向，最终 ${res.url}）`
          : '已抓取') +
        `。来源：${FETCH_SOURCE_LABEL[page.ok ? page.source : 'local']}${prior}` +
        (res.truncated ? `；响应超过读取上限，只取得开头 ${res.body.byteLength} 字节` : ''),
      data: {
        url: res.url,
        ...(page.ok
          ? { source: page.source, title: page.title }
          : { source: 'local', finalUrl: res.url }),
        contentType,
        content: landed.text,
        ...(landed.coverage.truncated ? { coverage: landed.coverage } : {}),
        ...acquisition,
        ...(res.redirects.length ? { redirects: res.redirects } : {}),
      },
      ...(resources.length ? { resources } : {}),
    }
  },
}

/**
 * HTML 转纯文本。
 *
 * 有意不引入 DOM 解析库：agent 需要的是可读正文，不是精确的文档结构。
 * 引入一个 200 kB 的解析器只为使列表缩进更准确，得不偿失。
 *
 * 顺序很重要：先去除 script/style（其内容不是正文，混入后只是噪声），
 * 再把块级标签替换为换行（否则整页会合并为一行），最后去除其余标签。
 */
export function htmlToText(html: string): string {
  return (
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, '')
      // 开闭标签都替换为换行：只替换闭标签时相邻段落之间只有一个换行，
      // 段落分隔丢失（各段正文连成一段）。多出的空行由后续步骤压缩。
      .replace(/<\/?(p|div|section|article|tr|h[1-6]|blockquote|pre)\b[^>]*>/gi, '\n')
      .replace(/<\/li>/gi, '\n')
      .replace(/<(br|hr)\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      // &amp; 必须最后替换，否则 &amp;lt; 会经两步还原为 <，
      // 把页面上原本要显示的实体文本变成标签。
      .replace(/&amp;/g, '&')
      // 三个以上的换行压缩为两个：保留段落分隔，去除大片空白。
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}

/**
 * 网页搜索。
 *
 * 来源的选择与切换由 `SearchPort` 的实现方负责（云端、DeepSeek 官方接口、DuckDuckGo），本工具只校验参数并写出结果。
 * 说明写明结果取自哪个来源，以及在它之前失败的来源与原因：会话流的工具行据此显示完整的搜索过程。
 */
export const webSearchTool: ToolSpec = {
  name: 'web_search',
  description:
    '搜索网页，返回标题、链接与摘要。用于查找文档、查找报错的解决方案、查询库的用法。' +
    '获得链接后用 web_fetch 读取全文。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: `搜索词，不超过 ${DEEPSEEK_QUERY_MAX} 个字符` },
      limit: { type: 'integer', description: '返回条数，默认 8，最大 20' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  verb: '搜索',
  category: 'web',
  facet: '搜索',
  summary: '按关键词搜索网页',
  targetExtractor: (a) => (typeof a.query === 'string' ? a.query : null),
  permissionEffect: 'network',
  parallelSafe: true,
  resourceKeys: (a) => [`search:${String(a.query ?? '')}`],

  async fn(args, ctx) {
    const query = String(args.query ?? '').trim()
    if (!query) return { status: 'failure', message: '缺少 query' }
    // 无法解析为整数时终止：`Math.min(20, NaN)` 是 NaN，`slice(0, NaN)` 是空数组，
    // 继续执行会得到一次「搜索成功，0 条结果」。
    const rawLimit = intArg(args.limit, 8)
    if (rawLimit === null) {
      return {
        status: 'failure',
        message: badIntMessage('limit', args.limit),
        errorKind: 'invalid_args',
      }
    }
    const limit = Math.min(20, Math.max(1, rawLimit))

    const port = ctx.port(SearchPort)
    if (!port) return { status: 'failure', message: '联网搜索不可用', errorKind: 'network_error' }
    const outcome = await port.search(query, limit, ctx.signal)

    if (!outcome.ok) {
      return {
        status: 'failure',
        message: failureMessage(outcome.failures, ctx.signal.aborted),
        // 全部来源都超时时记为 timeout，工具行显示「超时」；其余为 network_error。
        errorKind:
          outcome.failures.length > 0 && outcome.failures.every((f) => f.timeout)
            ? 'timeout'
            : 'network_error',
        data: {
          query,
          failures: outcome.failures.map(({ source, reason }) => ({ source, reason })),
        },
      }
    }

    const via = `来源：${SEARCH_SOURCE_LABEL[outcome.source]}${triedBefore(outcome.failures)}`
    if (outcome.hits.length === 0) {
      return {
        status: 'success',
        message: `未找到「${query}」的结果。${via}`,
        data: { results: [], query, source: outcome.source },
      }
    }
    // 命中条目的完整标题、网址、站点、日期与摘录已位于 data.results，message 仅保留计数与来源，
    // 避免同一批结果在发给模型的信封中出现两份；界面展开区直接从 data.results 渲染可读详情。
    return {
      status: 'success',
      message: `找到 ${outcome.hits.length} 条。${via}`,
      data: { results: outcome.hits, query, source: outcome.source },
    }
  },
}

/** 成功之前失败的来源，写在来源名称之后的括号中；没有时为空串。 */
function triedBefore(failures: readonly SearchFailure[]): string {
  if (!failures.length) return ''
  return `（${failures.map((f) => `${SEARCH_SOURCE_LABEL[f.source]}失败：${f.reason}`).join('；')}）`
}

/**
 * 全部来源失败时的说明：逐个列出来源与原因。未尝试云端与 DeepSeek 搜索时说明这两个来源的启用条件：
 * 此时用户既未登录，也没有 DeepSeek 官方接口的 Key，只有不需要凭证的来源可用。
 */
function failureMessage(failures: readonly SearchFailure[], aborted: boolean): string {
  if (aborted) return '联网搜索已停止'
  const detail = failures.map((f) => `${SEARCH_SOURCE_LABEL[f.source]}：${f.reason}`).join('；')
  const onlyKeyless = failures.every((f) => f.source === 'duckduckgo' || f.source === 'browser')
  return (
    `联网搜索失败。${detail}。` +
    (onlyKeyless
      ? '登录账号，或在模型库中添加 DeepSeek 官方接口的 API Key 后，可使用 DeepSeek 搜索。'
      : '')
  )
}

/** `safeFetch` 的请求超时（`AbortSignal.timeout`）以 `TimeoutError` 拒绝，记为 `timeout`；其余网络错误为 `network_error`。 */
function fetchErrorKind(err: unknown): 'timeout' | 'network_error' {
  return err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network_error'
}
