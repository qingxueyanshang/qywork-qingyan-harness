import {
  CLIENT_VERSION_HEADER,
  type ProviderTransportReading,
  REQUEST_GROUP_HEADER,
  REQUEST_INPUT_HEADER,
  REQUEST_PROGRESS_HEADER,
} from '@qywork/core'
import { utf8Length, wyhash } from '#text-bytes'
import pkg from '../../package.json' with { type: 'json' }
import type { ChatRequest } from '../types.ts'

/** 标识只根据最终发送的 JSON 原文生成，宿主不得重新序列化。 */
export function cloudHeaders(body: string, attempt: NonNullable<ChatRequest['cloudAttempt']>) {
  const { requestId, groupId, branch, userInput } = attempt(wyhash(body), utf8Length(body))
  return {
    branch,
    fields: {
      [REQUEST_PROGRESS_HEADER]: requestId,
      [REQUEST_GROUP_HEADER]: groupId,
      ...(userInput ? { [REQUEST_INPUT_HEADER]: userInput } : {}),
      [CLIENT_VERSION_HEADER]: pkg.version,
    },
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

/**
 * 将一批字节记入 `trace`，返回下一批的行首状态。
 *
 * 注释行按行首为 `:` 计数，行首状态跨分片保持：一条保活行可能被分割在两个分片中。
 */
export function count(trace: TransportTrace, chunk: Uint8Array, lineStart: boolean): boolean {
  trace.bytes += chunk.byteLength
  trace.lastByteAt = Date.now()
  let atLineStart = lineStart
  for (const byte of chunk) {
    if (atLineStart && byte === COLON) trace.keepAliveLines++
    atLineStart = byte === LF
  }
  return atLineStart
}

/** 原生异步分片和 Web 流共用错误正文的读取边界。 */
export interface ByteReader {
  read(): Promise<{ done: true } | { done: false; value: Uint8Array }>
  cancel(): Promise<void>
}

export async function readErrorBytes(
  trace: TransportTrace,
  reader: ByteReader,
): Promise<Uint8Array> {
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
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  trace.errorBody = new TextDecoder().decode(joined)
  return joined
}
