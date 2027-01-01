// 只能由应用签名资源使用；消息不会转交给 WebKit。
declare function __qyNative(json: string): string

export interface Reply {
  value?: unknown
  done?: boolean
  failure?: { code: string; message: string }
}

export function unpack<T>(reply: Reply): T {
  if (reply.failure) {
    throw Object.assign(new Error(reply.failure.message), { code: reply.failure.code })
  }
  return reply.value as T
}

export function call<T>(op: string, params: Record<string, unknown> = {}): T {
  return unpack<T>(JSON.parse(__qyNative(JSON.stringify({ ...params, op }))))
}

let next = 0
const receivers = new Map<number, (reply: Reply) => void>()
export function deliver(id: number, json: string) {
  const receive = receivers.get(id)
  if (!receive) return
  const reply: Reply = JSON.parse(json)
  if (reply.done || reply.failure) receivers.delete(id)
  receive(reply)
}

function start(op: string, params: Record<string, unknown>, receive: (reply: Reply) => void) {
  const id = ++next
  receivers.set(id, receive)
  try {
    call(op, { ...params, id })
  } catch (error) {
    receivers.delete(id)
    throw error
  }
  return id
}

function cancel(id: number) {
  if (receivers.delete(id)) call('cancel', { id })
}

export function timer(
  fn: (...args: unknown[]) => void,
  ms: number,
  repeat: boolean,
  args: unknown[],
) {
  return start('timer', { ms: Math.max(0, Math.trunc(ms || 0)), repeat }, () => fn(...args))
}
export const clearTimer = cancel

export function file<T>(op: string, params: Record<string, unknown>, signal?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted()
    // 等原生写线程送达实际提交结果，不能以取消请求代替完成回执。
    const abort = () => call('cancel', { id })
    const id = start(op, params, (reply) => {
      signal?.removeEventListener('abort', abort)
      try {
        resolve(unpack<T>(reply))
      } catch (error) {
        reject(error)
      }
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

type Header = { status: number; headers: Record<string, string> }
export async function* stream(body: string, headers: Record<string, string>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const replies: Reply[] = []
  let wake: (() => void) | undefined
  const id = start('stream', { body, headers }, (reply) => {
    replies.push(reply)
    wake?.()
  })
  const abort = () => {
    cancel(id)
    wake?.()
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      signal?.throwIfAborted()
      if (!replies.length)
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      wake = undefined
      signal?.throwIfAborted()
      const next = replies.shift()!
      const value = unpack<Header | { bytes: number[] }>(next)
      if (next.done) break
      yield 'bytes' in value ? { bytes: new Uint8Array(value.bytes) } : value
    }
  } finally {
    signal?.removeEventListener('abort', abort)
    cancel(id)
  }
}
