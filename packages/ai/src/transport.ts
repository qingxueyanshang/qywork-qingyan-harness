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

import { ENCODING } from './transfer/packet.ts'
import { PacketSender } from './transfer/send.ts'
import {
  CLOUD_REQUEST_ID_HEADER,
  cloudHeaders,
  count,
  readErrorBytes,
  type TransportTrace,
} from './transfer/trace.ts'

export {
  CLOUD_MAX_REQUEST_BYTES,
  CLOUD_REQUEST_ID_HEADER,
  ERROR_BODY_TIMEOUT_MS,
  newTrace,
  readTransport,
  type TransportTrace,
} from './transfer/trace.ts'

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

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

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
  let joined: Uint8Array
  try {
    joined = await readErrorBytes(trace, body.getReader())
  } finally {
    release()
  }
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
      const { branch, fields } = cloudHeaders(init.body, cloudAttempt)
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      )
      for (const [name, value] of Object.entries(fields)) headers.set(name, value)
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
