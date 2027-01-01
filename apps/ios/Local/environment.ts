// 脚本上下文独立于 WebKit，仅补充共享执行代码使用的宿主基元。
import { call, clearTimer, timer } from './native.ts'

class LocalAbort extends Error {
  constructor(message: string, name: string) {
    super(message)
    this.name = name
  }
}

class Signal {
  aborted = false
  reason: unknown
  private readonly callbacks = new Set<() => void>()

  addEventListener(event: string, callback: () => void) {
    if (event === 'abort' && !this.aborted) this.callbacks.add(callback)
  }
  removeEventListener(event: string, callback: () => void) {
    if (event === 'abort') this.callbacks.delete(callback)
  }
  throwIfAborted() {
    if (this.aborted) throw this.reason
  }
  abort(reason: unknown = new LocalAbort('已取消', 'AbortError')) {
    if (this.aborted) return
    this.aborted = true
    this.reason = reason
    for (const callback of this.callbacks) callback()
    this.callbacks.clear()
  }
  static timeout(ms: number) {
    const signal = new Signal()
    setTimeout(() => signal.abort(new LocalAbort('等待超时', 'TimeoutError')), ms)
    return signal
  }
  static any(inputs: Signal[]) {
    const result = new Signal()
    const cleanup: (() => void)[] = []
    for (const input of inputs) {
      const stop = () => {
        for (const fn of cleanup) fn()
        result.abort(input.reason)
      }
      if (input.aborted) {
        stop()
        break
      }
      input.addEventListener('abort', stop)
      cleanup.push(() => input.removeEventListener('abort', stop))
    }
    return result
  }
}

class Controller {
  readonly signal = new Signal()
  abort(reason?: unknown) {
    this.signal.abort(reason)
  }
}

class Encoder {
  encode(text = '') {
    const out = new Uint8Array(text.length * 3)
    let offset = 0
    for (const ch of text) {
      let n = ch.codePointAt(0)!
      if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd
      if (n < 128) {
        out[offset++] = n
        continue
      }
      if (n < 2048) out[offset++] = 192 | (n >> 6)
      else {
        if (n < 65536) out[offset++] = 224 | (n >> 12)
        else {
          out[offset++] = 240 | (n >> 18)
          out[offset++] = 128 | ((n >> 12) & 63)
        }
        out[offset++] = 128 | ((n >> 6) & 63)
      }
      out[offset++] = 128 | (n & 63)
    }
    return out.subarray(0, offset)
  }
}

class Decoder {
  constructor(
    label = 'utf-8',
    private readonly options: { fatal?: boolean; ignoreBOM?: boolean } = {},
  ) {
    if (!/^utf-?8$/i.test(label)) throw new RangeError('仅支持 UTF-8')
  }
  decode(input: Uint8Array | ArrayBuffer = new Uint8Array(), options?: { stream?: boolean }) {
    if (options?.stream) throw new Error('请先按字节组装完整帧')
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    const text = call<string>('decode', {
      bytes: Array.from(bytes),
      fatal: this.options.fatal === true,
    })
    return !this.options.ignoreBOM && text.startsWith('\ufeff') ? text.slice(1) : text
  }
}

if (!Symbol.asyncDispose)
  Object.defineProperty(Symbol, 'asyncDispose', { value: Symbol.for('Symbol.asyncDispose') })
class Cleanup {
  private work: Array<() => void | PromiseLike<void>> = []
  defer(fn: () => void | PromiseLike<void>) {
    this.work.push(fn)
  }
  async [Symbol.asyncDispose]() {
    const pending = this.work.splice(0).reverse()
    let failure: unknown
    for (const fn of pending) {
      try {
        await fn()
      } catch (error) {
        failure = error
      }
    }
    if (failure) throw failure
  }
}

// 与 WKWebView 使用同一系统解析器。此上下文只读取绝对网址，不发起网络请求。
class PageURL {
  constructor(raw: string) {
    Object.assign(this, call('parseURL', { raw }))
  }
}

Object.assign(globalThis, {
  URL: PageURL,
  crypto: {
    randomUUID: () => call<string>('uuid'),
    getRandomValues(buffer: Uint8Array) {
      buffer.set(call<number[]>('random', { count: buffer.length }))
      return buffer
    },
  },
  TextEncoder: Encoder,
  TextDecoder: Decoder,
  DOMException: LocalAbort,
  AbortController: Controller,
  AbortSignal: Signal,
  setTimeout: (fn: () => void, ms: number, ...args: unknown[]) => timer(fn, ms, false, args),
  clearTimeout: clearTimer,
  setInterval: (fn: () => void, ms: number, ...args: unknown[]) => timer(fn, ms, true, args),
  clearInterval: clearTimer,
  // 用量事件是普通 JSON 值，必须在后续累计之前生成独立快照。
  structuredClone: (value: unknown) => JSON.parse(JSON.stringify(value)),
})
if (!globalThis.AsyncDisposableStack) Object.assign(globalThis, { AsyncDisposableStack: Cleanup })
