import { randomBytes } from 'node:crypto'
import { BLOCK, digest, EMPTY, ENCODING, HEADER, LITERAL, PACKET, RETENTION_MS } from './packet.ts'

interface Index {
  first: Map<string, number>
  hashes: Map<number, string>
}
interface Receipt {
  id: string
  index: Index
  expires: number
}

type Send = (body: string | Buffer, headers: Record<string, string>) => Promise<Response>

/** 优先在 JSON 字符串边界分块，长字符串内部定长分块。图像前的字段变化不应改变整幅图像的分块。 */
function blocks(bytes: Buffer, base?: Index) {
  const index: Index = { first: new Map(), hashes: new Map() }
  const parts: { start: number; size: number }[] = []
  const literals: Buffer[] = []
  let reused = 0
  for (let pos = 0; pos < bytes.length; ) {
    const window = bytes.subarray(pos, pos + BLOCK)
    const quote = window.lastIndexOf(34)
    const size = quote >= 0 && window.length === BLOCK ? quote + 1 : window.length
    const block = window.subarray(0, size)
    const hash = digest(block).toString('hex')
    index.hashes.set(pos, hash)
    if (!index.first.has(hash)) index.first.set(hash, pos)
    const last = parts.at(-1)
    // 重复块优先接续前一区间；基准中相同的块可能出现在多个位置。
    const next = last && last.start !== LITERAL ? last.start + last.size : pos
    const start = base?.hashes.get(next) === hash ? next : (base?.first.get(hash) ?? LITERAL)
    if (start === LITERAL) literals.push(block)
    else reused += size
    if (last && (start === LITERAL ? last.start === LITERAL : last.start + last.size === start)) {
      last.size += size
    } else parts.push({ start, size })
    pos += size
  }
  return { index, parts, literals, reused }
}

/** 帧头依次为目标摘要、基准回执、区间数；区间表之后为一帧新增字节。区间数为零表示全量。 */
async function encode(bytes: Buffer, plan: ReturnType<typeof blocks> | undefined, base?: Receipt) {
  const delta = base && plan?.reused ? plan : undefined
  const count = delta?.parts.length ?? 0
  const total = bytes.length - (delta?.reused ?? 0)
  const plain = delta ? Buffer.concat(delta.literals, total) : bytes
  const packed = total ? await Bun.zstdCompress(plain, { level: 1 }) : Buffer.alloc(0)
  const length = HEADER + count * 8 + packed.length
  if (length >= bytes.length) return null
  const out = Buffer.allocUnsafe(length)
  digest(bytes).copy(out)
  out.write(delta && base ? base.id : EMPTY, 32, 'hex')
  out.writeUInt32LE(count, 48)
  delta?.parts.forEach(({ start, size }, i) => {
    out.writeUInt32LE(start, HEADER + 8 * i)
    out.writeUInt32LE(size, HEADER + 8 * i + 4)
  })
  packed.copy(out, HEADER + 8 * count)
  return out
}

/** 发送端只保存分块摘要和已确认的回执，不保存正文。作用域由调用方绑定身份、分支、目标与型号。 */
export class PacketSender {
  private readonly receipts = new Map<string, Receipt>()
  private readonly salt = randomBytes(32)
  private entries = 0

  private forget(key: string) {
    const receipt = this.receipts.get(key)
    if (receipt) this.entries -= receipt.index.hashes.size
    this.receipts.delete(key)
  }

  async send(
    text: string,
    scope: string | null,
    supported: boolean,
    signal: AbortSignal | null | undefined,
    send: Send,
  ): Promise<Response> {
    signal?.throwIfAborted()
    const bytes = Buffer.from(text)
    const key =
      scope && bytes.length >= BLOCK
        ? new Bun.CryptoHasher('sha256').update(this.salt).update(scope).digest('hex').slice(0, 32)
        : EMPTY
    if (key === EMPTY && !supported) return send(text, {})
    const now = Date.now()
    for (const [k, item] of this.receipts) {
      if (item.expires > now) break
      this.forget(k)
    }
    const base = this.receipts.get(key)
    // 没有基准时只发全量，接收端确认保留后才建立索引。
    const plan = base ? blocks(bytes, base.index) : undefined
    const transmit = async (prior?: Receipt) => {
      signal?.throwIfAborted()
      const nonce = randomBytes(16).toString('hex')
      const packed =
        supported || prior ? await encode(bytes, prior ? plan : undefined, prior) : null
      signal?.throwIfAborted()
      const response = await send(packed ?? text, {
        [PACKET]: `${key}.${nonce}.${bytes.length}`,
        ...(packed ? { 'content-encoding': ENCODING } : {}),
      })
      const ack = response.headers.get(PACKET)
      if (response.ok && key !== EMPTY && ack === nonce && !signal?.aborted) {
        const expires = Date.now() + RETENTION_MS
        const index = plan?.index ?? blocks(bytes).index
        this.forget(key)
        this.receipts.set(key, { id: nonce, index, expires })
        this.entries += index.hashes.size
        for (const k of this.receipts.keys()) {
          if (this.entries <= 65536 && this.receipts.size <= 1024) break
          this.forget(k)
        }
      }
      return {
        response,
        missing:
          !!packed &&
          !!prior &&
          !!plan?.reused &&
          response.status === 409 &&
          ack === `miss.${nonce}`,
      }
    }
    const first = await transmit(base)
    if (!first.missing) return first.response
    // 唯一可补齐的答复由接收端在进入业务前签发，不能按 HTTP 状态或连接错误推断。
    await first.response.body?.cancel()
    if (this.receipts.get(key) === base) this.forget(key)
    return (await transmit()).response
  }
}
