/** JavaScriptCore 中的 ZIP 成员读取。必须在 OOXML 初始化解码器之前加载。 */
import { Inflate } from 'fflate'

/** 每次读取只推进一段压缩输入，供 ZIP 读取器在输出超过声明长度时立即取消。 */
function* chunks(raw: Uint8Array) {
  let output: Uint8Array = new Uint8Array()
  const inflater = new Inflate((bytes) => {
    output = bytes
  })
  const step = 1024
  for (let start = 0; start < raw.length; start += step) {
    inflater.push(raw.subarray(start, start + step), start + step >= raw.length)
    if (output.length) yield output
  }
}

class OfficeInflater {
  private input?: Generator<Uint8Array, void>

  constructor(format: string) {
    if (format !== 'deflate-raw') throw new TypeError('仅支持 ZIP 原始压缩流')
  }

  readonly writable = {
    getWriter: () => ({
      write: (raw: Uint8Array) => {
        this.input = chunks(raw)
      },
      close: () => {
        if (!this.input) throw new Error('缺少 ZIP 数据')
      },
    }),
  }

  readonly readable = {
    getReader: () => ({
      read: () => this.input!.next(),
      cancel: () => this.input!.return(),
    }),
  }
}

if (!globalThis.DecompressionStream)
  Object.assign(globalThis, { DecompressionStream: OfficeInflater })

// XML 的 UTF-16BE 已由 ZIP 读取器换成小端字节序。UTF-8 继续使用宿主解码器。
if (!new TextDecoder().encoding) {
  const NativeDecoder = TextDecoder
  class DocumentDecoder {
    readonly encoding: string
    private readonly utf8?: TextDecoder

    constructor(
      label = 'utf-8',
      private readonly options: { fatal?: boolean; ignoreBOM?: boolean } = {},
    ) {
      if (/^utf-16(le)?$/i.test(label)) this.encoding = 'utf-16le'
      else {
        this.utf8 = new NativeDecoder(label as 'utf-8', options)
        this.encoding = 'utf-8'
      }
    }

    decode(input: Uint8Array = new Uint8Array(), options?: { stream?: boolean }) {
      if (this.utf8) return this.utf8.decode(input, options)
      if (input.length % 2) throw new TypeError('UTF-16 字节不完整')
      const words = new DataView(input.buffer, input.byteOffset, input.byteLength)
      let text = ''
      for (let i = 0; i < words.byteLength; i += 2)
        text += String.fromCharCode(words.getUint16(i, true))
      if (/[\ud800-\udfff]/u.test(text)) throw new TypeError('UTF-16 字符不完整')
      return !this.options.ignoreBOM && text.startsWith('\ufeff') ? text.slice(1) : text
    }
  }
  Object.assign(globalThis, { TextDecoder: DocumentDecoder })
}
