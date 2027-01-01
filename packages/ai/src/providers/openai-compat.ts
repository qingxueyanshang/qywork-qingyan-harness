/** Chat Completions 的 SDK 传输与本地媒体上传。 */
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { channelVendorOf, log } from '@qywork/core'
import OpenAI from 'openai'
import type { ModelSpec } from '../catalog.ts'
import { classifyProviderError, ProviderError } from '../errors.ts'
import { runLogFields } from '../media/http.ts'
import { MediaError } from '../media/types.ts'
import { type TransportTrace, traceFetch } from '../transport.ts'
import {
  type ChatRequest,
  PROVIDER_HEADERS,
  PROVIDER_HTTP,
  type ProviderProfile,
} from '../types.ts'
import { ChatCompletions } from './chat-completions.ts'

export { createThinkingSplitter, TOOL_MEDIA_NOTE } from './chat-completions.ts'
export { restoreStrictCalls, sendsStrict, strictify } from './chat-schema.ts'

export class OpenAICompatAdapter extends ChatCompletions {
  override get transmits(): {
    effort: boolean
    video: boolean
    mediaPaths?: boolean
    mediaUploadAbove?: number
  } {
    // 判据只有 `effortIsTransmittable` 一处，与 `buildReasoning` 实际发送的字段同源。
    // 恒为 true 会使 `qy probe` 的 effort 探针在无法发送该字段的模型上全部误判为通过。
    return {
      ...super.transmits,
      video: true,
      ...(this.dashScopeMedia
        ? { mediaPaths: true, mediaUploadAbove: DASHSCOPE_CHAT_INLINE_BYTES }
        : {}),
    }
  }
  private readonly client: OpenAI
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly dashScopeMedia: boolean
  private readonly uploadedMedia = new Map<string, Promise<string>>()

  constructor(profile: ProviderProfile, spec: ModelSpec) {
    const baseUrl = normalizeBaseUrl(profile.baseUrl)
    super(spec, channelVendorOf(baseUrl))
    this.apiKey = profile.apiKey || 'unset'
    this.baseUrl = baseUrl
    this.dashScopeMedia = this.vendor === 'alibaba'
    this.client = new OpenAI({
      apiKey: this.apiKey,
      // 必须显式为 null：缺省时 SDK 读取环境变量 OPENAI_ORG_ID 与 OPENAI_PROJECT_ID，以 `OpenAI-Organization`、
      // `OpenAI-Project` 请求头发给所有接口；组织与 key 不属于同一账号时官方接口拒绝请求。
      organization: null,
      project: null,
      ...PROVIDER_HTTP,
      baseURL: this.baseUrl,
      defaultHeaders: { ...PROVIDER_HEADERS, ...profile.headers },
    })
  }

  protected async prepare(req: ChatRequest) {
    const request = this.dashScopeMedia ? await this.prepareDashScopeMedia(req) : req
    return { request, headers: dashScopeMediaHeaders(this.dashScopeMedia, request) }
  }

  protected async open(
    req: ChatRequest,
    body: object,
    requestHeaders: Record<string, string>,
    trace: TransportTrace,
  ) {
    /*
     * 使用 SDK 构造请求、鉴权与重试策略，响应体由本地读取。
     *
     * `asResponse()` 返回原始 `Response`，SSE 由共用读取器解析。不要改为 SDK 的流迭代：
     * SDK 将 `[DONE]` 仅视为一个标记并继续等待 HTTP EOF，工具调用与用量须待对端关闭连接
     * 才交付，对端不关闭则持续等待。
     *
     * 兼容端点的字段集不统一（reasoning_content、prompt_cache_hit_tokens 等均不在
     * 官方类型中），因此请求体与响应在此边界处做类型断言，内部按 Record 处理。
     */
    const res = await this.client
      .withOptions({ fetch: traceFetch(trace, fetch, req.cloudAttempt) })
      .chat.completions.create(body as never, {
        ...(req.signal ? { signal: req.signal } : {}),
        ...(Object.keys(requestHeaders).length ? { headers: requestHeaders } : {}),
      })
      .asResponse()

    if (!res.body) {
      throw new ProviderError({
        code: 'provider_unavailable',
        message: '响应没有 body',
        provider: 'openai_chat_completions',
        status: res.status,
      })
    }

    return res.body.getReader()
  }

  private async prepareDashScopeMedia(req: ChatRequest): Promise<ChatRequest> {
    return prepareDashScopeMedia(req, async (media) => {
      const key = `${req.model}\0${media.path}\0${media.size}\0${media.mtimeMs}`
      let uploaded = this.uploadedMedia.get(key)
      if (!uploaded) {
        uploaded = uploadDashScopeMedia({
          apiKey: this.apiKey,
          baseUrl: this.baseUrl,
          model: req.model,
          path: media.path,
          size: media.size,
          ...(media.check ? { check: media.check } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        })
        this.uploadedMedia.set(key, uploaded)
        void uploaded.catch(() => this.uploadedMedia.delete(key))
      }
      return uploaded
    })
  }
}

/**
 * 将用户填写的 Base URL 归一为带版本段的 OpenAI 兼容根地址。
 *
 * 此处不是兼容代码，而是消除一个静默故障。实测形状：用户填写
 * `https://api.example.com/`（缺少 `/v1`），SDK 因此请求 `https://api.example.com/chat/completions`，
 * 而第三方接口对该错误路径返回 200 与 HTML 首页。SSE 解析器无法从 HTML 中
 * 解析出任何事件且不报错，该轮记为 0 token、0 步骤、`completed`，
 * 消息已发送而没有任何输出，账本中也无法查到原因。
 *
 * 补充 `/v1` 存在反例：部分兼容端点使用 `/v4` 等其他版本。版本段是用户明确
 * 提供的路由信息，不得覆盖，也不得拼接为 `/v4/v1`；仅在路径不含版本段
 * 时补充默认的 `/v1`。第三方接口将 API 部署在无版本路径（如 `/api`）时仍会补充默认版本，
 * 此时失败会明确报错（404 / 401），而非静默失败；两种错误的代价不对等。
 *
 * 空值使用官方根地址：`openai_responses` 一侧使用同一常量。
 */
export function normalizeBaseUrl(raw: string | undefined): string {
  const url = (raw ?? '').trim().replace(/\/+$/, '')
  if (!url) return 'https://api.openai.com/v1'
  return /\/v\d+(?:beta\d*)?(?:\/[^?#]*)?$/i.test(url) ? url : `${url}/v1`
}

/** Base64 编码使体积增加约三分之一，7 MB 的原文件编码后稳定低于百炼 10 MB 的 Data URL 上限。 */
export const DASHSCOPE_INLINE_SOURCE_BYTES = 7 * 1024 * 1024
/**
 * 对话中的本地视频超过该值时上传为 `oss://` 地址。
 *
 * 不要改用上方的 7 MB：那是端点可接受的内联上限，不是合适的阈值。内联的视频每次请求都完整重发，
 * 请求体随视频大小增长；上传为地址后请求中只保留一个地址，视频得以持续保留在请求中。
 */
export const DASHSCOPE_CHAT_INLINE_BYTES = 2 * 1024 * 1024
/** 百炼临时文件服务的官方硬上限；模型或凭证仍可返回更小的动态上限。 */
const DASHSCOPE_TEMP_FILE_MAX_BYTES = 1024 * 1024 * 1024

export async function prepareDashScopeMedia(
  req: ChatRequest,
  upload: (media: {
    path: string
    size: number
    mtimeMs: number
    check?: () => Promise<boolean>
  }) => Promise<string>,
): Promise<ChatRequest> {
  const messages = await Promise.all(
    req.messages.map(async (message) => {
      if (typeof message.content === 'string') return message
      const content = await Promise.all(
        message.content.map(async (block) => {
          if (block.type === 'text' || block.source.kind !== 'path') return block
          const { check } = block.source
          if (check && !(await check())) throw new Error('媒体已变化或无权读取，请重新读取')
          const info = await stat(block.source.path)
          if (info.size <= DASHSCOPE_CHAT_INLINE_BYTES) {
            const data = Buffer.from(await Bun.file(block.source.path).arrayBuffer()).toString(
              'base64',
            )
            return { ...block, source: { kind: 'base64' as const, data } }
          }
          const url = await upload({
            path: block.source.path,
            size: info.size,
            mtimeMs: info.mtimeMs,
            ...(check ? { check } : {}),
          })
          return { ...block, source: { kind: 'url' as const, url } }
        }),
      )
      return { ...message, content }
    }),
  )
  return { ...req, messages }
}

export function dashScopeMediaHeaders(enabled: boolean, req: ChatRequest): Record<string, string> {
  const hasUri = req.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some(
        (block) =>
          block.type !== 'text' &&
          block.source.kind === 'url' &&
          block.source.url.startsWith('oss://'),
      ),
  )
  return enabled && hasUri ? { 'X-DashScope-OssResourceResolve': 'enable' } : {}
}

interface DashScopeUploadPolicy {
  policy: string
  signature: string
  upload_dir: string
  upload_host: string
  max_file_size_mb?: string | number
  oss_access_key_id: string
  x_oss_object_acl: string
  x_oss_forbid_overwrite: string
}

/** 保留部署路径前缀，仅去除百炼兼容接口或 API 版本后缀。 */
export function dashScopeBaseUrl(baseUrl?: string): string {
  const url = new URL(baseUrl?.trim() || 'https://dashscope.aliyuncs.com')
  const prefix = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/(?:compatible-mode(?:\/v1)?|api\/v1|v1)$/, '')
  return `${url.origin}${prefix}`
}

interface DashScopeUpload {
  apiKey: string
  baseUrl: string
  model: string
  path: string
  size: number
  check?: () => Promise<boolean>
  signal?: AbortSignal
  fetcher?: (url: URL, init: RequestInit) => Promise<Response>
}

/**
 * 百炼临时文件上传：取上传凭证，再以表单上传到凭证给出的 OSS 地址，返回 `oss://` 地址。
 * `fetcher` 发出这两次请求，未提供时为 `fetch`，错误状态由 `providerHttpError` 归类；生成一侧传入经 `send` 的请求
 * （重试与请求诊断），错误状态由 `send` 抛出。同一份请求参数可能被重复发出：表单中的文件是 `Bun.file`，每次发出时重新读取文件。
 *
 * OSS 以 403 拒绝上传时写一行日志，重新取一次凭证并再上传一次：凭证是带有效期的签名，过期或失效时重新取得即可能恢复，
 * 与接口密钥无效属于不同情形。仍为 403 时报告素材上传被拒绝（`uploadRejected`）。取凭证一步的 401 / 403 是接口密钥的问题，
 * 不重新取凭证。重新取凭证只在本函数中做一次，与 `send` 对限流、连接失败与 5xx 的重试各自计数：`send` 不重试 403。
 */
export async function uploadDashScopeMedia(input: DashScopeUpload): Promise<string> {
  if (input.size > DASHSCOPE_TEMP_FILE_MAX_BYTES) {
    throw new Error('媒体超过百炼临时文件协议的 1 GB 上限')
  }
  // 取凭证在 `try` 之外：它的 403 是接口密钥的问题，不重新取凭证。
  const policy = await uploadPolicy(input)
  try {
    return await uploadFile(input, policy)
  } catch (err) {
    if (!ossRejected(err)) throw err
    // 只写 OSS 的错误码，不写错误正文：签名不一致时正文带有提交的签名与待签字符串。
    log.info('media', '百炼临时上传被 OSS 以 403 拒绝，重新获取上传凭证后再上传', {
      host: URL.parse(policy.upload_host)?.host ?? '',
      ossCode: ossErrorCode(err),
      ...runLogFields(),
    })
  }
  const renewed = await uploadPolicy(input)
  try {
    return await uploadFile(input, renewed)
  } catch (err) {
    throw ossRejected(err) ? uploadRejected(err) : err
  }
}

/** OSS 拒绝了上传凭证：上传一步的失败带有 403（`fetch` 一侧为 `providerHttpError`，`send` 一侧为 `MediaError`）。 */
function ossRejected(err: unknown): boolean {
  return (err as { status?: unknown } | null)?.status === 403
}

/** OSS 错误正文（XML）中的 `<Code>`，如 `AccessDenied`、`SignatureDoesNotMatch`；没有时为 `-`。 */
function ossErrorCode(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return /<Code>([\w.-]{1,64})<\/Code>/.exec(text)?.[1] ?? '-'
}

/**
 * 重新取凭证后 OSS 仍以 403 拒绝：失败码为 `invalid_request`（同一份请求再次发出得到同一个拒绝），
 * 不按 403 归为鉴权失败：接口密钥已在取凭证一步通过，被拒绝的是素材上传。
 * 生成一侧的失败是 `send` 抛出的 `MediaError`，保留其请求诊断（云端按其中的 OSS 主机名替换报错中的主机名）。
 */
function uploadRejected(cause: unknown): Error {
  const receipt = '已重新获取上传凭证，仍被拒绝'
  if (cause instanceof MediaError) {
    return new MediaError(`${cause.message}；${receipt}`, {
      status: 403,
      code: 'invalid_request',
      ...(cause.diagnostic ? { diagnostic: cause.diagnostic } : {}),
      cause,
    })
  }
  return new ProviderError({
    code: 'invalid_request',
    message: `素材上传被拒绝：${cause instanceof Error ? cause.message : String(cause)}；${receipt}`,
    provider: 'openai_chat_completions',
    status: 403,
    cause,
  })
}

/** 取上传凭证并校验其内容与文件大小上限。 */
async function uploadPolicy(input: DashScopeUpload): Promise<DashScopeUploadPolicy> {
  const send = input.fetcher ?? fetch
  const policyUrl = new URL(`${dashScopeBaseUrl(input.baseUrl)}/api/v1/uploads`)
  policyUrl.searchParams.set('action', 'getPolicy')
  policyUrl.searchParams.set('model', input.model)
  const policyResponse = await send(policyUrl, {
    headers: {
      authorization: `Bearer ${input.apiKey}`,
      'content-type': 'application/json',
    },
    ...(input.signal ? { signal: input.signal } : {}),
  })
  if (!policyResponse.ok) throw await providerHttpError(policyResponse)
  const payload = (await policyResponse.json()) as { data?: Partial<DashScopeUploadPolicy> }
  const policy = payload.data
  if (!policy) throw new Error('百炼上传凭证响应缺少 data')
  const required = [
    'policy',
    'signature',
    'upload_dir',
    'upload_host',
    'oss_access_key_id',
    'x_oss_object_acl',
    'x_oss_forbid_overwrite',
  ] as const
  for (const field of required) {
    if (typeof policy[field] !== 'string' || !policy[field]) {
      throw new Error(`百炼上传凭证响应缺少 ${field}`)
    }
  }
  const ready = policy as DashScopeUploadPolicy
  const maxFileSizeMb = Number(ready.max_file_size_mb)
  if (
    Number.isFinite(maxFileSizeMb) &&
    maxFileSizeMb > 0 &&
    input.size > maxFileSizeMb * 1024 * 1024
  ) {
    throw new Error(`媒体超过百炼上传凭证允许的 ${maxFileSizeMb} MB`)
  }
  return ready
}

/** 以表单把文件上传到凭证给出的 OSS 地址，返回 `oss://` 地址。 */
async function uploadFile(input: DashScopeUpload, ready: DashScopeUploadPolicy): Promise<string> {
  const send = input.fetcher ?? fetch
  const uploadUrl = new URL(ready.upload_host)
  if (uploadUrl.protocol !== 'https:' || !uploadUrl.hostname.endsWith('.aliyuncs.com')) {
    throw new Error('百炼上传凭证返回了无效的 OSS 地址')
  }
  const key = `${ready.upload_dir}/${crypto.randomUUID().slice(0, 8)}-${basename(input.path)}`
  const form = new FormData()
  form.set('OSSAccessKeyId', ready.oss_access_key_id)
  form.set('Signature', ready.signature)
  form.set('policy', ready.policy)
  form.set('x-oss-object-acl', ready.x_oss_object_acl)
  form.set('x-oss-forbid-overwrite', ready.x_oss_forbid_overwrite)
  form.set('key', key)
  form.set('success_action_status', '200')
  if (input.check && !(await input.check())) throw new Error('媒体已变化或无权读取，请重新读取')
  form.set('file', Bun.file(input.path), basename(input.path))
  const uploadResponse = await send(uploadUrl, {
    method: 'POST',
    body: form,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  if (!uploadResponse.ok) throw await providerHttpError(uploadResponse)
  return `oss://${key}`
}

/**
 * 对话一侧上传请求的错误状态，与对话请求本身同一分类（`classifyProviderError`）：带错误正文，按百炼的错误码归类。
 * 取凭证得到 429 `Throttling.AllocationQuota`「You exceeded your current quota」时按错误码归为限流（重发），不按原文归为额度用尽。
 */
async function providerHttpError(response: Response): Promise<ProviderError> {
  const body = (await response.text().catch(() => '')).trim()
  return classifyProviderError(
    'openai_chat_completions',
    Object.assign(new Error(body || `HTTP ${response.status}`), {
      status: response.status,
      headers: response.headers,
    }),
    null,
    body || null,
    'alibaba',
  )
}
