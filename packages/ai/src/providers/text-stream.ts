/** 固定网关的原生传输。凭证和目的地址仅由宿主持有。 */
import { imageSizeOf, squareMediaMime } from '@qywork/core'
import type { ModelSpec } from '../catalog.ts'
import { ProviderError } from '../errors.ts'
import {
  type ByteReader,
  CLOUD_REQUEST_ID_HEADER,
  cloudHeaders,
  count,
  readErrorBytes,
  type TransportTrace,
} from '../transfer/trace.ts'
import type { ChatRequest, LlmAdapter } from '../types.ts'
import { ChatCompletions } from './chat-completions.ts'

type StreamPart = { status: number; headers: Record<string, string> } | { bytes: Uint8Array }
export type TextStream = (
  body: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
) => AsyncIterable<StreamPart>

/** 只接收宿主已提供的内联图片，不能把地址、路径或其他媒体交给固定网关。 */
function inlineImage(mime: string, data: string): boolean {
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.fromBase64(data, { lastChunkHandling: 'strict' })
  } catch {
    return false
  }
  const size = imageSizeOf(bytes)
  if (!size?.width || !size.height || squareMediaMime(bytes) !== mime) return false
  // 文件头只能确认尺寸；缺少结束标记的页面不能作为已发送的完整图片。
  switch (mime) {
    case 'image/png':
      return (
        bytes.length > 45 &&
        [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130].every((b, i) => bytes.at(i - 12) === b)
      )
    case 'image/jpeg':
      return bytes.at(-2) === 255 && bytes.at(-1) === 217
    case 'image/webp':
      return new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true) + 8 === bytes.length
    case 'image/gif':
      return bytes.at(-2) === 0 && bytes.at(-1) === 59
    default:
      return false
  }
}

class TextChat extends ChatCompletions {
  constructor(
    spec: ModelSpec,
    private readonly send: TextStream,
  ) {
    super({ ...spec, vision: spec.vision === true, video: false, audio: false }, null)
  }

  protected async prepare(req: ChatRequest) {
    if (req.model !== this.spec.id || !req.cloudAttempt) {
      throw new ProviderError({
        code: 'invalid_request',
        provider: this.kind,
        message: '网关请求缺少匹配的型号或尝试编号',
      })
    }
    for (const message of req.messages) {
      if (!Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block.type === 'text') continue
        if (
          this.spec.vision &&
          (message.role === 'user' || message.role === 'tool') &&
          block.type === 'image' &&
          block.source.kind === 'base64' &&
          inlineImage(block.mimeType, block.source.data)
        )
          continue
        throw new ProviderError({
          code: 'invalid_request',
          provider: this.kind,
          message: this.spec.vision
            ? '本机仅支持文本与完整的内联图片，未发送本次请求'
            : '当前型号未声明视觉能力，仅支持文本输入',
        })
      }
    }
    return {
      request: req,
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    }
  }

  protected async open(
    req: ChatRequest,
    body: object,
    headers: Record<string, string>,
    trace: TransportTrace,
  ): Promise<ByteReader> {
    req.signal?.throwIfAborted()
    const json = JSON.stringify(body)
    const { fields } = cloudHeaders(json, req.cloudAttempt!)
    const close = new AbortController()
    const signal = req.signal ? AbortSignal.any([req.signal, close.signal]) : close.signal
    const stream = this.send(json, { ...headers, ...fields }, signal)[Symbol.asyncIterator]()
    let lineStart = true
    const reader: ByteReader = {
      async read() {
        const part = await stream.next()
        if (part.done) return { done: true }
        if (!('bytes' in part.value)) throw new Error('网关重复返回响应头')
        if (trace.status! >= 200 && trace.status! < 300) {
          lineStart = count(trace, part.value.bytes, lineStart)
        }
        return { done: false, value: part.value.bytes }
      },
      async cancel() {
        if (close.signal.aborted) return
        close.abort()
        await stream.return?.()
      },
    }
    try {
      const first = await stream.next()
      if (first.done || !('status' in first.value)) throw new Error('网关未返回响应头')
      const { status, headers: response } = first.value
      trace.headersAt = Date.now()
      trace.status = status
      for (const [name, value] of Object.entries(response)) {
        if (name.toLowerCase() === CLOUD_REQUEST_ID_HEADER) trace.cloudRequestId = value
      }
      if (status < 200 || status >= 300) {
        await readErrorBytes(trace, reader)
        throw Object.assign(new Error(trace.errorBody || `HTTP ${status}`), {
          status,
          headers: response,
        })
      }
      return reader
    } catch (err) {
      await reader.cancel().catch(() => {})
      throw err
    }
  }
}

export function buildTextAdapter(spec: ModelSpec, stream: TextStream): LlmAdapter {
  if (
    spec.provider !== 'openai_chat_completions' ||
    !spec.id.trim() ||
    typeof stream !== 'function'
  ) {
    throw new ProviderError({
      code: 'invalid_request',
      provider: spec.provider,
      message: '缺少可用的文本型号、协议或网关传输',
    })
  }
  return new TextChat(spec, stream)
}
