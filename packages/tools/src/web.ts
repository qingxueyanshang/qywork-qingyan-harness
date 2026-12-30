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

import { readFile, stat } from 'node:fs/promises'
import {
  chargeImage,
  deliveredTokens,
  imageDecodable,
  recordBatchSpent,
  type ToolContext,
  type ToolSpec,
} from '@qywork/agent'
import {
  checkUrl,
  httpStatusName,
  imageSearchQuery,
  SEARCH_IMAGE_BYTES,
  SEARCH_IMAGE_QUERY_MAX,
  shareablePageUrl,
  WEB_PAGE_BYTES,
} from '@qywork/ai'
import {
  type IntermediateResourceRef,
  imageSizeOf,
  isInlineImage,
  squareMediaMime,
} from '@qywork/core'
import { badIntMessage, intArg } from './args.ts'
import { MAX_IMAGE_BYTES, shrinkImage } from './image.ts'
import { safeFetch } from './net-safety.ts'
import { resolveInWorkspace, rootsOf } from './paths.ts'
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
    '读取公开网页正文或查看图片。网页依次尝试云端、DeepSeek 官方接口和本机；原始 HTML 与指定的图片仅由本机读取。' +
    '只允许 http/https 且不能指向内网地址。超长正文会自动保存，用 read_resource 取回全文。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL，含协议' },
      raw: { type: 'boolean', description: 'true=返回原始 HTML，不转纯文本。默认 false' },
      image: {
        type: 'boolean',
        description:
          '查看图片直链时设为 true，包括搜图结果的 image.url 或 image.thumbnail。支持 JPEG、PNG、WebP、GIF，最大 10 MiB。',
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  verb: '读取',
  category: 'web',
  facet: '读取',
  summary: '读取网页正文或图片',
  targetExtractor: (a) => (typeof a.url === 'string' ? a.url : null),
  // 网络访问有副作用：会把 URL（可能含敏感路径）暴露给第三方，也可能触发对方的写操作。
  permissionEffect: 'network',
  // 不同 URL 之间互不影响，可以并行。
  parallelSafe: true,
  resourceKeys: (a) => [`url:${String(a.url ?? '')}`],

  async fn(args, ctx) {
    const url = String(args.url ?? '').trim()
    if (!url) return { status: 'failure', message: '缺少 url' }

    const image = args.image === true
    if (image && args.raw === true)
      return { status: 'failure', message: 'image 与 raw 不能同时启用', errorKind: 'invalid_args' }
    const imageError =
      ctx.vision === false
        ? '当前模型不支持图片输入，请读取来源页正文。'
        : ctx.imagesRejected
          ? '本轮图片输入被拒绝，可读取来源页正文，下一轮可重新读取图片。'
          : null
    if (image && imageError) return { status: 'failure', message: imageError }
    const port = args.raw === true || image ? null : ctx.port(SearchPort)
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
        res = await safeFetch(url, {
          signal: ctx.signal,
          ...(image
            ? {
                maxBytes: MAX_IMAGE_BYTES,
                headers: { accept: 'image/jpeg,image/png,image/webp,image/gif' },
              }
            : {}),
        })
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
    // 临时图片链接可以没有扩展名，也可能返回 application/octet-stream。
    const mime = page.ok ? null : squareMediaMime(res.body)
    if (image || mime?.startsWith('image/') || /^image\/(png|jpeg|webp|gif)\b/i.test(contentType)) {
      if (imageError) return { status: 'failure', message: imageError }
      if (res.truncated)
        return {
          status: 'failure',
          message: image
            ? '图片超过 10 MiB，请改用缩略图。'
            : '图片超过网页读取上限，请用 image=true 读取。',
        }
      const size = imageSizeOf(res.body)
      if (!mime?.startsWith('image/') || !size?.width || !size.height)
        return {
          status: 'failure',
          message: '未取得有效的 JPEG、PNG、WebP 或 GIF 图片，请核对图片直链。',
        }
      // 限制网络图片解码后的内存，防止小体积压缩数据展开为超大位图。
      if (size.width * size.height * 4 > 256 * 1024 * 1024)
        return { status: 'failure', message: '图片分辨率过高，请改用缩略图。' }
      if (!(await imageDecodable(res.body))) {
        return {
          status: 'failure',
          errorKind: 'invalid_image',
          message: '图片不完整或无法解码，未发送。',
        }
      }
      const fit = await shrinkImage(res.body, mime)
      const sent = imageSizeOf(fit.bytes)
      chargeImage(ctx, sent)
      const note =
        sent && (sent.width !== size.width || sent.height !== size.height)
          ? `，发送尺寸 ${sent.width}×${sent.height}`
          : ''
      return {
        status: 'success',
        message: `已读取图片（原图 ${size.width}×${size.height}${note}）。来源：本机读取${prior}`,
        data: {
          url: res.url,
          source: 'local',
          contentType: mime,
          ...(res.redirects.length ? { redirects: res.redirects } : {}),
          images: [{ data: Buffer.from(fit.bytes).toString('base64'), mime: fit.mime }],
        },
      }
    }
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

/** 本机路径只用于读取。工具参数与结果均不保存编码后的图片。 */
async function queryImage(input: unknown, region: unknown, ctx: ToolContext) {
  if (typeof input !== 'string' || !input.trim()) return '以图搜图须提供图片路径或公开图片地址'
  const value = input.trim()
  if (/^https?:\/\//i.test(value)) return { url: value, region }
  if (!isInlineImage(value)) return '请提供 JPEG、PNG、GIF、WebP 图片路径或公开图片地址'
  try {
    const path = await resolveInWorkspace(rootsOf(ctx), value, { mustExist: true })
    const info = await stat(path)
    if (!info.isFile()) return '图片路径须指向文件'
    if (info.size > SEARCH_IMAGE_BYTES) return '图片不能超过 32 MiB'
    return { base64: (await readFile(path, { signal: ctx.signal })).toString('base64'), region }
  } catch (err) {
    return ctx.signal.aborted
      ? '联网搜索已停止'
      : `无法读取图片：${err instanceof Error ? err.message : String(err)}`
  }
}

/** 网页与图片搜索共用来源选择和记账。 */
export const webSearchTool: ToolSpec = {
  name: 'web_search',
  description:
    '搜索网页或图片。网页返回标题、链接与摘要，用 web_fetch 读取全文。搜图返回图片链接和来源页，用 web_fetch 的 image=true 查看原图或缩略图。' +
    '以图搜图会向搜索服务提交整张图片，即使指定区域也只限用户同意联网检索的图片。',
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
        description: `搜索词，网页最多 ${DEEPSEEK_QUERY_MAX} 字，图片最多 ${SEARCH_IMAGE_QUERY_MAX} 字。以图搜图时可省略或提供辅助描述`,
      },
      image: {
        type: 'string',
        description: '以图搜图的工作区图片路径或公开 HTTP(S) 图片地址，最大 32 MiB',
      },
      region: {
        type: 'object',
        description: '以图搜图的局部区域，按左上角和右下角相对坐标填写，范围 0 到 1，默认整图',
        properties: {
          x_min: { type: 'number', minimum: 0, maximum: 1 },
          y_min: { type: 'number', minimum: 0, maximum: 1 },
          x_max: { type: 'number', minimum: 0, maximum: 1 },
          y_max: { type: 'number', minimum: 0, maximum: 1 },
        },
        additionalProperties: false,
      },
      limit: { type: 'integer', description: '返回条数，默认 8，最大 20' },
    },
    additionalProperties: false,
  },
  verb: '搜索',
  category: 'web',
  facet: '搜索',
  summary: '搜索网页和图片',
  targetExtractor: (a) =>
    typeof a.image === 'string' ? a.image : typeof a.query === 'string' ? a.query : null,
  permissionEffect: 'network',
  parallelSafe: true,
  resourceKeys: (a) => [`search:${String(a.image ?? a.query ?? '')}`],

  async fn(args, ctx) {
    const type =
      args.type === undefined ? (args.image === undefined ? 'text' : 'image_to_image') : args.type
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (type !== 'image_to_image' && (args.image !== undefined || args.region !== undefined))
      return {
        status: 'failure',
        message: '仅以图搜图接受 image 和 region',
        errorKind: 'invalid_args',
      }
    if (type === 'text' && !query) return { status: 'failure', message: '缺少 query' }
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
    const image =
      type === 'image_to_image' ? await queryImage(args.image, args.region, ctx) : undefined
    if (typeof image === 'string')
      return { status: 'failure', message: image, errorKind: 'invalid_args' }
    const input = type === 'text' ? query : await imageSearchQuery(type, args.query, image)
    if (type !== 'text' && typeof input === 'string')
      return { status: 'failure', message: input, errorKind: 'invalid_args' }
    const outcome = await port.search(input, limit, ctx.signal)

    if (!outcome.ok) {
      if (!outcome.failures.length && !ctx.signal.aborted && type !== 'text')
        return {
          status: 'failure',
          message: '图片搜索需要登录账号或配置 DeepSeek 官方接口的 API Key。',
          errorKind: 'network_error',
        }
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
        message: query ? `未找到「${query}」的结果。${via}` : `未找到相似图片。${via}`,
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
