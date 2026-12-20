import { promisify } from 'node:util'
import { constants, zstdDecompress } from 'node:zlib'
import { BLOCK, digest, EMPTY, ENCODING, HEADER, LITERAL, PACKET, RETENTION_MS } from './packet.ts'

const decompress = promisify(zstdDecompress)

/** 只接受协商格式的独立帧：没有字典，声明原长，禁止拼接帧和尾随数据。 */
async function unpack(input: Buffer, expected: number) {
  if (!expected && !input.length) return Buffer.alloc(0)
  if (expected <= 0 || input.length < 6 || input.readUInt32LE() !== 0xfd2fb528) throw Error()
  const flags = input[4] as number
  const sizeCode = flags >> 6
  const single = (flags & 32) !== 0
  if (flags & 31 || (!single && !sizeCode) || sizeCode === 3) throw Error()
  let pos = single ? 5 : 6
  const width = 1 << sizeCode
  const size = input.readUIntLE(pos, width) + (width === 2 ? 256 : 0)
  if (size !== expected) throw Error()
  pos += width
  for (;;) {
    const h = input.readUIntLE(pos, 3)
    const type = (h >> 1) & 3
    if (type === 3) throw Error()
    pos += 3 + (type === 1 ? 1 : h >>> 3)
    if (h & 1) break
  }
  if (pos !== input.length) throw Error()
  const result = await decompress(input, {
    maxOutputLength: expected,
    params: { [constants.ZSTD_d_windowLogMax]: 20 },
  })
  if (result.length !== expected) throw Error()
  return result
}

interface Snapshot {
  owner: string
  id: string
  bytes: Buffer
  expires: number
}

interface Packet {
  key: string
  id: string
  size: number
  encoded: boolean
}

/** 在认证后、内存预约前读取。无编码的普通请求不参加复用。 */
export function requestPacket(headers: Headers): Packet | null | Response {
  const encoding = headers.get('content-encoding')?.toLowerCase()
  const meta = headers.get(PACKET)
  if (!meta && (!encoding || encoding === 'identity')) return null
  const match = /^([a-f0-9]{32})\.([a-f0-9]{32})\.([1-9][0-9]{0,8})$/.exec(meta ?? '')
  if (!match || (encoding && encoding !== ENCODING) || match[2] === EMPTY) return invalid()
  const size = Number(match[3])
  const length = Number(headers.get('content-length'))
  if (!Number.isSafeInteger(length) || length <= 0 || (encoding ? length >= size : length !== size))
    return invalid()
  return { key: match[1] as string, id: match[2] as string, size, encoded: !!encoding }
}

function invalid() {
  return Response.json(
    { error: { code: 'invalid_request', message: '请求体编码无效' } },
    { status: 400 },
  )
}

/** 每个作用域只保留一个精确回执。淘汰影响传输量，不影响目标内容。 */
export class PacketReceiver {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly usage = new Map<string, number>()
  private used = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly limit: number,
    private readonly share: number,
  ) {}

  private remove(key: string, entry: Snapshot) {
    this.snapshots.delete(key)
    this.used -= entry.bytes.length
    const remaining = (this.usage.get(entry.owner) ?? 0) - entry.bytes.length
    if (remaining) this.usage.set(entry.owner, remaining)
    else this.usage.delete(entry.owner)
  }

  private sweep() {
    clearTimeout(this.timer)
    for (const [key, entry] of this.snapshots) {
      const delay = entry.expires - Date.now()
      if (delay > 0) {
        this.timer = setTimeout(() => this.sweep(), delay)
        this.timer.unref()
        break
      }
      this.remove(key, entry)
    }
  }

  /** 仅对已通过校验的成功请求确认保存；调用方交付之后不得更改字节。 */
  remember(packet: Packet, owner: string, domain: string, bytes: Buffer, response: Response) {
    if (
      !response.ok ||
      packet.key === EMPTY ||
      bytes.length < BLOCK ||
      bytes.length > Math.min(this.limit, this.share)
    )
      return
    const key = JSON.stringify([owner, domain, packet.key])
    const old = this.snapshots.get(key)
    if (old) this.remove(key, old)
    for (const [k, entry] of this.snapshots) {
      if ((this.usage.get(owner) ?? 0) + bytes.length <= this.share) break
      if (entry.owner === owner) this.remove(k, entry)
    }
    for (const [k, entry] of this.snapshots) {
      if (this.used + bytes.length <= this.limit && this.snapshots.size < 4096) break
      this.remove(k, entry)
    }
    this.snapshots.set(key, { owner, id: packet.id, bytes, expires: Date.now() + RETENTION_MS })
    this.used += bytes.length
    this.usage.set(owner, (this.usage.get(owner) ?? 0) + bytes.length)
    this.sweep()
    response.headers.set(PACKET, packet.id)
  }

  async restore(
    packet: Packet,
    owner: string,
    domain: string,
    input: Buffer,
  ): Promise<Buffer | Response> {
    if (!packet.encoded) return input.length === packet.size ? input : invalid()
    try {
      const count = input.readUInt32LE(48)
      const offset = HEADER + count * 8
      if (count > 2 * Math.ceil(packet.size / BLOCK) || offset > input.length) return invalid()
      const id = input.toString('hex', 32, 48)
      if ((count === 0) !== (id === EMPTY)) return invalid()
      const key = JSON.stringify([owner, domain, packet.key])
      const base = count ? this.snapshots.get(key) : undefined
      if (count && (!base || base.id !== id || base.expires <= Date.now())) {
        return new Response(null, { status: 409, headers: { [PACKET]: `miss.${packet.id}` } })
      }
      const output = count ? Buffer.allocUnsafe(packet.size) : null
      let total = 0
      let reused = 0
      const literals: { pos: number; n: number }[] = []
      for (let i = HEADER; i < offset; i += 8) {
        const start = input.readUInt32LE(i)
        const n = input.readUInt32LE(i + 4)
        if (!n || total + n > packet.size || !base || !output) return invalid()
        if (start === LITERAL) literals.push({ pos: total, n })
        else {
          if (start + n > base.bytes.length) return invalid()
          base.bytes.copy(output, total, start, start + n)
          reused += n
        }
        total += n
      }
      if (count && total !== packet.size) return invalid()
      const edits = await unpack(input.subarray(offset), packet.size - reused)
      let cursor = 0
      for (const { pos, n } of literals) {
        if (!output) return invalid()
        edits.copy(output, pos, cursor, cursor + n)
        cursor += n
      }
      const result = output ?? edits
      return digest(result).equals(input.subarray(0, 32)) ? result : invalid()
    } catch {
      return invalid()
    }
  }
}
