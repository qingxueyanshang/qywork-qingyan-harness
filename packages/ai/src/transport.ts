/**
 * 一次请求的传输层读数与响应体监督。
 *
 * 读数：响应头到达时刻、正文已接收字节数、最后一个字节到达时刻、SSE 注释行
 * （以 `:` 开头，服务端排队时的保活）条数。事件层的静默无法区分三种情形：
 * 响应头未到达（连接或代理层不通）、服务端排队中（只发送保活行，没有 data 事件）、
 * 模型尚未产出（不再收到任何字节）。失败诊断中必须能区分。
 *
 * 监督：响应头到达之后，本文件是判定响应体何时结束的唯一权威。2xx 正文只在读完、读取出错、
 * 调用方取消时结束，不按时间中止；非 2xx 正文按诊断读取上限截断。适配器与 AgentLoop 不另设计时。
 *
 * 每个请求各建一份读数，经 SDK 的 `withOptions({ fetch })` 绑定到该次调用，
 * 不放在适配器实例上：同一个适配器会被并发请求共用。
 */

import {
  CLIENT_VERSION_HEADER,
  type ProviderTransportReading,
  REQUEST_GROUP_HEADER,
  REQUEST_INPUT_HEADER,
  REQUEST_PROGRESS_HEADER,
} from '@qywork/core'
import pkg from '../package.json' with { type: 'json' }
import { ENCODING } from './transfer/packet.ts'
import { PacketSender } from './transfer/send.ts'
import type { ChatRequest } from './types.ts'

let cloud: { origin: string; device: string; sender: PacketSender } | undefined

/** 接收能力由当前设备的已认证清单声明，不写入配置。换设备或退出后废弃旧回执。 */
export function setCloudEncoding(origin: string, key: string, encoding: string | null) {
  if (encoding !== ENCODING || !key) {
    cloud = undefined
    return
  }
  const device = Bun.CryptoHasher.hash('sha256', key, 'hex')
  if (cloud?.origin !== origin || cloud.device !== device) {
    cloud = { origin, device, sender: new PacketSender() }
  }
}

/**
 * 云端模型网关在响应头中返回的请求号，即云端请求记录（`request_log`）的 id。成功、失败与网关自身的拒绝都返回。
 * 不使用 `x-request-id` 或 `request-id`：上游以这两个名称返回自己的请求号，同名时无法区分是哪一方的编号。
 * 云端引用本常量，名称只定义一处。
 */
export const CLOUD_REQUEST_ID_HEADER = 'x-qywork-request-id'

/** 云端模型网关接收的完整请求体（UTF-8 字节），与网关入口共用。 */
export const CLOUD_MAX_REQUEST_BYTES = 256 * 1024 * 1024

export interface TransportTrace {
  sentAt: number
  status: number | null
  headersAt: number | null
  bytes: number
  lastByteAt: number | null
  keepAliveLines: number
  /** 非 2xx 响应的正文（`boundedErrorBody` 读取的部分）。2xx 与未收到响应时为 null。 */
  errorBody: string | null
  /** 响应头中的云端请求号（`CLOUD_REQUEST_ID_HEADER`）；未收到响应或不是经云端的请求时为 null。 */
  cloudRequestId: string | null
}

export function newTrace(now = Date.now()): TransportTrace {
  return {
    sentAt: now,
    status: null,
    headersAt: null,
    bytes: 0,
    lastByteAt: null,
    keepAliveLines: 0,
    errorBody: null,
    cloudRequestId: null,
  }
}

/**
 * 失败时刻的读数。时长均相对于 `now`，写入诊断后不再依赖绝对时刻。
 *
 * `headersAt` 是例外：请求账的对应列记录的是时刻，非 2xx 时只有此路径能将它传出适配器。
 */
export function readTransport(trace: TransportTrace, now = Date.now()): ProviderTransportReading {
  return {
    status: trace.status,
    headersAfterMs: trace.headersAt === null ? null : trace.headersAt - trace.sentAt,
    headersAt: trace.headersAt,
    bytes: trace.bytes,
    sinceLastByteMs: trace.lastByteAt === null ? null : now - trace.lastByteAt,
    keepAliveLines: trace.keepAliveLines,
    ...(trace.cloudRequestId ? { cloudRequestId: trace.cloudRequestId } : {}),
  }
}

/**
 * 非 2xx 正文的诊断读取上限。这是读取错误正文的上限，不是模型的时限：
 * 错误正文由端点一次写完，在上限内未读完说明后续内容不会到达。
 *
 * 达到上限即结束，已读取的前缀连同状态码与响应头原样交给错误分类：容量拒绝的判据在正文中，
 * 只按状态码分类会将「上下文超限」与「参数错误」混为同一种 400。
 * 不要将这两个值调到模型时限的量级：一条永不结束的错误正文会使整轮请求阻塞于此。
 */
export const ERROR_BODY_TIMEOUT_MS = 2_000
const ERROR_BODY_MAX_BYTES = 32 * 1024

const COLON = 0x3a
const LF = 0x0a

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * 将一批字节记入 `trace`，返回下一批的行首状态。
 *
 * 注释行按行首为 `:` 计数，行首状态跨分片保持：一条保活行可能被分割在两个分片中。
 */
function count(trace: TransportTrace, chunk: Uint8Array, lineStart: boolean): boolean {
  trace.bytes += chunk.byteLength
  trace.lastByteAt = Date.now()
  let atLineStart = lineStart
  for (const byte of chunk) {
    if (atLineStart && byte === COLON) trace.keepAliveLines++
    atLineStart = byte === LF
  }
  return atLineStart
}

/**
 * 记录读数的 2xx 响应体。读取出错时释放连接，错误原样交给读取方。
 *
 * 不按时间中止：模型思考期间可以长时间不发送任何字节，静默不表示连接已断开。连接断开由读取出错给出：
 * 对端关闭或重置时立即出错；连接无声失效（对端不再应答，也不发送关闭）时由系统的 TCP 保活探测发现，
 * 实测（2026-12-01，Windows，Bun 1.4.2）静默约 70 秒后以 `ECONNRESET` 出错。不要在此加入静默计时：
 * 它把仍在生成的请求判为断开，随后的重发使同一轮计费两次。
 */
function observe(
  trace: TransportTrace,
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let lineStart = true
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          controller.close()
          return
        }
        lineStart = count(trace, result.value, lineStart)
        controller.enqueue(result.value)
      } catch (err) {
        controller.error(err)
        release()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      release()
    },
  })
}

/**
 * 非 2xx 正文的有界读取：读取到上限即取消上游，返回正文已完整的响应。
 *
 * 必须在此处读完：SDK 与原生路径都需要 `await res.text()` 才能分类，一条永不结束的
 * 错误正文会使它们阻塞于该步骤，而状态码、Retry-After 与可读前缀此时已经取得。
 */
async function boundedErrorBody(
  trace: TransportTrace,
  res: Response,
  body: ReadableStream<Uint8Array>,
  release: () => void,
): Promise<Response> {
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  let lineStart = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ERROR_BODY_TIMEOUT_MS)
  })
  try {
    while (total < ERROR_BODY_MAX_BYTES) {
      const result = await Promise.race([reader.read(), deadline])
      if (result === null || result.done) break
      lineStart = count(trace, result.value, lineStart)
      parts.push(result.value)
      total += result.value.byteLength
    }
  } finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => {})
    release()
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  trace.errorBody = new TextDecoder().decode(joined)
  return new Response(joined, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

/**
 * 包装 `fetch`：记录响应头与正文字节，并在响应头到达后接管响应体的生命周期。
 * 响应对象须重建：`body` 是一次性的流，接入监督后只能返回新建的响应。
 *
 * 每次调用只提交一份模型请求。仅在接收端明确拒绝本次增量且未进入业务时，按同一尝试补齐。
 * 响应头之前的期限由调用方的信号执行（`PROVIDER_HTTP.timeout`）。
 *
 * **释放连接依靠中止请求，而非取消 body。** 实测（Bun 1.3.14）：读取方调用 `cancel()` 之后
 * socket 仍保持打开，服务端既未收到断开也不会释放名额。因此此处自带中止器，
 * 与调用方的停止信号并联，正文提前结束（读取出错、调用方取消、错误正文读取到上限）时
 * 中止请求。调用方的信号仍然独立有效，两者不互相替代。
 */
export function traceFetch(
  trace: TransportTrace,
  base: Fetch = fetch,
  cloudAttempt?: ChatRequest['cloudAttempt'],
): Fetch {
  return async (input, init) => {
    const closing = new AbortController()
    const caller = init?.signal
    const signal = caller ? AbortSignal.any([caller, closing.signal]) : closing.signal
    let pending: Promise<Response> | undefined
    if (cloudAttempt && typeof init?.body === 'string') {
      const { requestId, groupId, branch, userInput } = cloudAttempt(
        Bun.hash.wyhash(init.body),
        Buffer.byteLength(init.body),
      )
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      )
      headers.set(REQUEST_PROGRESS_HEADER, requestId)
      headers.set(REQUEST_GROUP_HEADER, groupId)
      if (userInput) headers.set(REQUEST_INPUT_HEADER, userInput)
      headers.set(CLIENT_VERSION_HEADER, pkg.version)
      init = { ...init, headers }
      if (cloud && init.method?.toUpperCase() === 'POST' && !headers.has('content-encoding')) {
        const url = new URL(input instanceof Request ? input.url : input)
        const key =
          headers.get('authorization')?.replace(/^Bearer /i, '') ??
          headers.get('x-api-key') ??
          headers.get('x-goog-api-key')
        if (
          url.origin === cloud.origin &&
          key &&
          Bun.CryptoHasher.hash('sha256', key, 'hex') === cloud.device
        ) {
          const scope = branch ? JSON.stringify([url.pathname, branch]) : null
          pending = cloud.sender.send(init.body as string, scope, true, signal, (body, extra) => {
            const fields = new Headers(headers)
            fields.delete('content-length')
            for (const [k, v] of Object.entries(extra)) fields.set(k, v)
            return base(input, { ...init, headers: fields, body, signal, redirect: 'error' })
          })
        }
      }
    }
    const res = await (pending ?? base(input, { ...init, signal }))
    const release = () => {
      closing.abort()
    }
    trace.headersAt = Date.now()
    trace.status = res.status
    trace.cloudRequestId = res.headers.get(CLOUD_REQUEST_ID_HEADER)
    const body = res.body
    if (!body) return res
    if (!res.ok) return await boundedErrorBody(trace, res, body, release)
    return new Response(observe(trace, body, release), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}
