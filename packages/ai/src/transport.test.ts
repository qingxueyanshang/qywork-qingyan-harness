/**
 * 覆盖 `transport.ts`：`traceFetch` 记录响应头、正文字节与保活行数，并在响应头到达后接管
 * 响应体：2xx 只在读完、读取出错或调用方取消时结束，不按静默时长中止；非 2xx 按诊断读取上限截断；
 * 一次调用只发出一份请求；`readTransport` 将读数转换为失败诊断中的字段。
 *
 * 对端是本机 server，正文分片发送：一条保活行被分割在两个分片中时只计一次。
 * 服务端按路径记录收到的请求次数（`hits`），用于核对客户端没有另发第二份请求。
 */

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { CLIENT_VERSION_HEADER, REQUEST_GROUP_HEADER, REQUEST_PROGRESS_HEADER } from '@qywork/core'
import pkg from '../package.json' with { type: 'json' }
import { ENCODING, PACKET } from './transfer/packet.ts'
import { PacketReceiver, requestPacket } from './transfer/receive.ts'
import {
  ERROR_BODY_TIMEOUT_MS,
  newTrace,
  readTransport,
  setCloudEncoding,
  traceFetch,
} from './transport.ts'

const enc = new TextEncoder()
const SSE = { 'content-type': 'text/event-stream' }

/** 响应头之前、正文两段之间的等待。须远长于本机回环的往返，又不使用例按真实时间等待过久。 */
const SLOW_HEADERS_MS = 400
const PAUSE_MS = 400

let server: ReturnType<typeof Bun.serve>
let base = ''
const hits = new Map<string, number>()
/** 由用例调用：`/reset` 的正文开头一段被读取之后才重置连接，重置不会与读取开头一段竞争。 */
let releaseReset = () => {}

/**
 * 永不结束的正文：调用方必须自行取消，否则读取方持续挂起。
 *
 * `prefix` 不能为空：`Bun.serve` 在正文的第一个分片写入后才发送响应头，
 * 不写入任何字节时客户端无法收到响应头，因而无法测试响应头之后的静默。
 */
function endless(prefix: string, status: number, headers: Record<string, string>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(prefix))
    },
  })
  return new Response(body, { status, headers })
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      hits.set(path, (hits.get(path) ?? 0) + 1)
      if (path === '/empty') return new Response(null, { status: 204 })
      if (path === '/slow-headers') {
        await Bun.sleep(SLOW_HEADERS_MS)
        return new Response('data: {"a":1}\n\n', { headers: SSE })
      }
      if (path === '/pause') {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode('data: {"a":1}\n\n'))
            await Bun.sleep(PAUSE_MS)
            controller.enqueue(enc.encode('data: {"b":2}\n\n'))
            controller.close()
          },
        })
        return new Response(body, { headers: SSE })
      }
      if (path === '/reset') {
        const released = new Promise<void>((resolve) => {
          releaseReset = resolve
        })
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode('data: {"a":1}\n\n'))
            await released
            // 不传原因：`Bun.serve` 将带原因的正文错误写入标准错误。连接随即被关闭，客户端以 `ECONNRESET` 出错。
            controller.error()
          },
        })
        return new Response(body, { headers: SSE })
      }
      if (path === '/hung-error') {
        return endless('{"error":{"message":"No available accounts', 503, {
          'content-type': 'application/json',
          'retry-after': '60',
        })
      }
      if (path === '/huge-error') {
        return endless('x'.repeat(200 * 1024), 503, { 'content-type': 'application/json' })
      }
      const chunks = [': keep-al', 'ive\n\n: keep-alive\n\ndata: {"a":1}\n\n', 'data: [DONE]\n\n']
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const c of chunks) {
            controller.enqueue(enc.encode(c))
            await Bun.sleep(5)
          }
          controller.close()
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

test('清单必须与设备及站点一致；换型号、换分支、撤销和重新协商不沿用回执', async () => {
  const receiver = new PacketReceiver(4 << 20, 2 << 20)
  const text = JSON.stringify({ memory: '测试记忆', input: '历史'.repeat(23000) })
  const send = async (branch: string, token = 'device', url = base, platform = true) => {
    let kind = 'plain'
    const attempt = () => ({
      requestId: 'pr_item',
      groupId: 'pr_group',
      branch,
      userInput: 'source',
    })
    const res = await traceFetch(
      newTrace(),
      async (_, init) => {
        const h = new Headers(init?.headers)
        expect(h.get('x-qywork-user-input')).toBe(platform ? 'source' : null)
        if (!h.has(PACKET)) {
          expect(init?.body).toBe(text)
          return new Response(null)
        }
        const buf = Buffer.from(init?.body as Uint8Array)
        h.set('content-length', String(buf.length))
        const packet = requestPacket(h)
        if (!packet || packet instanceof Response) throw Error('编码元数据缺失')
        const bytes = await receiver.restore(packet, 'user', 'device', buf)
        if (bytes instanceof Response) return bytes
        expect(bytes.toString()).toBe(text)
        kind = buf.readUInt32LE(48) ? 'delta' : 'full'
        const r = new Response(null)
        receiver.remember(packet, 'user', 'device', bytes, r)
        return r
      },
      platform ? attempt : undefined,
    )(`${url}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: text,
    })
    expect(res.ok).toBe(true)
    return kind
  }
  try {
    expect(await send('a')).toBe('plain')
    setCloudEncoding(base, 'device', ENCODING)
    expect(await send('a')).toBe('full')
    expect(await send('a')).toBe('delta')
    expect(await send('b')).toBe('full')
    expect(await send('a', 'other')).toBe('plain')
    expect(await send('a', 'device', 'https://api.example.com')).toBe('plain')
    expect(await send('a', 'device', base, false)).toBe('plain')
    setCloudEncoding(base, 'device', null)
    expect(await send('a')).toBe('plain')
    setCloudEncoding(base, 'device', ENCODING)
    expect(await send('a')).toBe('full')
  } finally {
    setCloudEncoding(base, '', null)
  }
})

test('云端请求号、重发组号和客户端版本号只写入本次请求头，不更改模型输入和共用请求头', async () => {
  const headers = new Headers({ 'content-type': 'application/json' })
  const sent: (string | null)[][] = []
  const send = async (_: unknown, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    sent.push([
      h.get(REQUEST_PROGRESS_HEADER),
      h.get(REQUEST_GROUP_HEADER),
      h.get(CLIENT_VERSION_HEADER),
    ])
    expect(h.get('content-type')).toBe('application/json')
    expect(init?.body).toBe('{}')
    return new Response(null)
  }
  for (const requestId of ['pr_one', 'pr_two', undefined]) {
    const attempt = requestId ? () => ({ requestId, groupId: 'pr_one' }) : undefined
    await traceFetch(newTrace(), send, attempt)(base, { method: 'POST', headers, body: '{}' })
  }
  expect(sent).toEqual([
    ['pr_one', 'pr_one', pkg.version],
    ['pr_two', 'pr_one', pkg.version],
    [null, null, null],
  ])
  expect(headers.has(REQUEST_PROGRESS_HEADER)).toBe(false)
  expect(headers.has(REQUEST_GROUP_HEADER)).toBe(false)
  expect(headers.has(CLIENT_VERSION_HEADER)).toBe(false)
})

test('内置请求按最终协议的 UTF-8 字节数检查大小，超限时不调用网络发送', async () => {
  const body = JSON.stringify({ text: '文件名：测试', stream: true })
  const trace = newTrace()
  const request = traceFetch(
    trace,
    async () => {
      throw new Error('不应发送')
    },
    (_hash, bytes) => {
      expect(bytes).toBe(enc.encode(body).length)
      throw new Error('超限')
    },
  )
  await expect(request(base, { method: 'POST', body })).rejects.toThrow('超限')
  expect(trace.headersAt).toBeNull()
})

test('记录响应头、正文字节与保活行，正文原样透传', async () => {
  const trace = newTrace()
  const res = await traceFetch(trace)(`${base}/sse`)
  expect(trace.status).toBe(200)
  expect(trace.headersAt).not.toBeNull()
  expect(trace.bytes).toBe(0)

  const text = await res.text()
  expect(text).toBe(': keep-alive\n\n: keep-alive\n\ndata: {"a":1}\n\ndata: [DONE]\n\n')
  expect(trace.bytes).toBe(enc.encode(text).byteLength)
  expect(trace.keepAliveLines).toBe(2)
  expect(trace.lastByteAt).not.toBeNull()

  const reading = readTransport(trace, trace.lastByteAt! + 1500)
  expect(reading).toEqual({
    status: 200,
    headersAfterMs: trace.headersAt! - trace.sentAt,
    headersAt: trace.headersAt,
    bytes: trace.bytes,
    sinceLastByteMs: 1500,
    keepAliveLines: 2,
  })
})

test('响应头未到达时读数全部为空，状态码为 null', () => {
  const trace = newTrace(1000)
  expect(readTransport(trace, 4000)).toEqual({
    status: null,
    headersAfterMs: null,
    headersAt: null,
    bytes: 0,
    sinceLastByteMs: null,
    keepAliveLines: 0,
  })
})

test('没有正文的响应只记录状态码与响应头时刻', async () => {
  const trace = newTrace()
  await traceFetch(trace)(`${base}/empty`)
  expect(trace.status).toBe(204)
  expect(trace.headersAt).not.toBeNull()
  expect(trace.bytes).toBe(0)
  expect(trace.lastByteAt).toBeNull()
})

/**
 * 原始失败形状：模型思考期间正文静默，传输层按静默时长中止仍在生成的流，随后的重发使同一轮计费两次。
 */
test('2xx 正文中途静默后继续：读完且不报错，对端只收到一份请求', async () => {
  const trace = newTrace()
  const started = Date.now()
  const res = await traceFetch(trace)(`${base}/pause`)
  expect(await res.text()).toBe('data: {"a":1}\n\ndata: {"b":2}\n\n')
  // 静默确实发生在两段之间：耗时短于静默时长时，本用例只验证了一次普通读取。
  expect(Date.now() - started).toBeGreaterThanOrEqual(PAUSE_MS * 0.9)
  expect(trace.bytes).toBe(enc.encode('data: {"a":1}\n\ndata: {"b":2}\n\n').byteLength)
  expect(hits.get('/pause')).toBe(1)
})

/**
 * 原始失败形状：响应头迟到时另发第二份相同的请求，原请求仍在处理，两份都计费。
 */
test('响应头迟到：只发出一份请求，响应头时刻按实际到达记录', async () => {
  const trace = newTrace()
  const res = await traceFetch(trace)(`${base}/slow-headers`)
  expect(trace.headersAt! - trace.sentAt).toBeGreaterThanOrEqual(SLOW_HEADERS_MS * 0.9)
  expect(await res.text()).toBe('data: {"a":1}\n\n')
  expect(hits.get('/slow-headers')).toBe(1)
})

/** 连接断开由读取出错给出：对端关闭或重置连接时，读取方立即失败，不依赖任何计时。 */
test('对端在正文中途重置连接：读取方立即以连接错误失败，已接收的字节计入读数', async () => {
  const trace = newTrace()
  const res = await traceFetch(trace)(`${base}/reset`)
  const reader = res.body!.getReader()
  const first = await reader.read()
  expect(new TextDecoder().decode(first.value)).toBe('data: {"a":1}\n\n')
  releaseReset()
  const started = Date.now()
  const err = await reader.read().then(
    () => null,
    (e: unknown) => e,
  )
  expect((err as { code?: string } | null)?.code).toBe('ECONNRESET')
  expect(Date.now() - started).toBeLessThan(2_000)
  expect(trace.bytes).toBe(enc.encode('data: {"a":1}\n\n').byteLength)
  expect(hits.get('/reset')).toBe(1)
})

test('非 2xx 正文永不结束时按时限截断，状态码与响应头原样返回', async () => {
  // 诊断读取时限缩短为 100 毫秒，其余计时器保持原值。
  const SHORT = 100
  const original = globalThis.setTimeout
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) =>
    original(fn, ms === ERROR_BODY_TIMEOUT_MS ? SHORT : ms)) as typeof setTimeout)
  try {
    const trace = newTrace()
    const started = Date.now()
    const res = await traceFetch(trace)(`${base}/hung-error`)
    const text = await res.text()
    const elapsed = Date.now() - started
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(text).toBe('{"error":{"message":"No available accounts')
    expect(elapsed).toBeGreaterThanOrEqual(SHORT * 0.9)
    expect(elapsed).toBeLessThan(ERROR_BODY_TIMEOUT_MS)
    expect(trace.status).toBe(503)
    expect(trace.bytes).toBe(text.length)
  } finally {
    timers.mockRestore()
  }
})

test('非 2xx 正文超过字节上限时提前结束读取，不等待时限届满', async () => {
  const trace = newTrace()
  const started = Date.now()
  const res = await traceFetch(trace)(`${base}/huge-error`)
  const text = await res.text()
  expect(text.length).toBeGreaterThanOrEqual(32 * 1024)
  expect(Date.now() - started).toBeLessThan(1_500)
  expect(trace.bytes).toBe(text.length)
})
