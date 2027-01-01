/** 项目内的 Git 对象。只按完整对象编号读取，不加载 alternates、配置或外部过滤器。 */
import { Unzlib } from 'fflate'

export const textLimit = 16 * 1024 * 1024
export const objectId = /^(?:[\da-f]{40}|[\da-f]{64})$/
export const decode = (bytes: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
export const hex = (data: Uint8Array) =>
  Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('')
export const view = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
export interface GitFiles {
  read(path: string): Promise<Uint8Array | null>
  list(path: string): Promise<{ name: string; kind: 'file' | 'dir' }[]>
  hash(data: Uint8Array, width: number): string
  check(path: string): void
  compare?(
    path: string,
    id: string,
    details: boolean,
  ): Promise<{ changed: boolean; content: Uint8Array | null } | null>
  signal: AbortSignal
}
export function objectBytes(type: string, data: Uint8Array) {
  const header = new TextEncoder().encode(`${type} ${data.length}\0`)
  const bytes = new Uint8Array(header.length + data.length)
  bytes.set(header)
  bytes.set(data, header.length)
  return bytes
}

function inflate(bytes: Uint8Array, signal: AbortSignal) {
  const chunks: Uint8Array[] = []
  let size = 0
  const decoder = new Unzlib((chunk) => {
    size += chunk.length
    if (size > textLimit) throw new Error('Git 对象超过可展开的大小')
    chunks.push(chunk)
  })
  for (let p = 0; p < bytes.length; p += 1024) {
    signal.throwIfAborted()
    decoder.push(bytes.subarray(p, p + 1024), p + 1024 >= bytes.length)
  }
  const output = new Uint8Array(size)
  let pos = 0
  for (const chunk of chunks) {
    output.set(chunk, pos)
    pos += chunk.length
  }
  return output
}

/** 增量对象的复制范围必须在基对象内，输出必须与声明长度相同。 */
function applyDelta(base: Uint8Array, delta: Uint8Array) {
  let pos = 0
  const invalid = () => new Error('Git 增量对象无效')
  function byte() {
    if (pos >= delta.length) throw invalid()
    return delta[pos++]!
  }
  function length() {
    let size = 0
    for (let scale = 1; scale <= 2 ** 28; scale *= 128) {
      const n = byte()
      size += (n & 127) * scale
      if (n < 128) return size
    }
    throw invalid()
  }
  if (length() !== base.length) throw invalid()
  const size = length()
  if (size > textLimit) throw invalid()
  const out = new Uint8Array(size)
  let cursor = 0
  while (pos < delta.length) {
    const op = byte()
    if (!op) throw invalid()
    if (op < 128) {
      if (pos + op > delta.length) throw invalid()
      out.set(delta.subarray(pos, pos + op), cursor)
      cursor += op
      pos += op
    } else {
      let start = 0,
        count = 0
      for (let i = 0; i < 4; i++) if (op & (1 << i)) start += byte() * 256 ** i
      for (let i = 0; i < 3; i++) if (op & (16 << i)) count += byte() * 256 ** i
      count ||= 65536
      if (start + count > base.length) throw invalid()
      out.set(base.subarray(start, start + count), cursor)
      cursor += count
    }
  }
  if (cursor !== size) throw invalid()
  return out
}

interface GitObject {
  type: string
  data: Uint8Array
}
/** v2 索引按编号排序。对象边界取下一个物理偏移，禁止把整个包交给单个解压器。 */
function readPack(files: GitFiles, idx: Uint8Array, pack: Uint8Array, width: number) {
  const index = view(idx),
    header = view(pack)
  const invalid = () => new Error('Git 对象包或索引无效')
  const count = index.getUint32(1028)
  const offsets = 1032 + count * (width + 4)
  if (
    index.getUint32(0) !== 0xff744f63 ||
    index.getUint32(4) !== 2 ||
    offsets + count * 4 + width * 2 > idx.length ||
    decode(pack.subarray(0, 4)) !== 'PACK' ||
    ![2, 3].includes(header.getUint32(4)) ||
    header.getUint32(8) !== count
  )
    throw invalid()
  const checksum = files.hash(pack.subarray(0, -width), width)
  if (
    checksum !== hex(pack.subarray(-width)) ||
    checksum !== hex(idx.subarray(-2 * width, -width)) ||
    files.hash(idx.subarray(0, -width), width) !== hex(idx.subarray(-width))
  )
    throw invalid()
  const byId = new Map<string, number>()
  for (let i = 0; i < count; i++) {
    const pos = 1032 + i * width,
      offset = index.getUint32(offsets + i * 4)
    if (offset < 12 || offset >= pack.length - width || offset >= 2 ** 31) throw invalid()
    byId.set(hex(idx.subarray(pos, pos + width)), offset)
  }
  const ordered = [...byId.values()].sort((a, b) => a - b)
  const ends = new Map(ordered.map((p, i) => [p, ordered[i + 1] ?? pack.length - width]))
  function unpack(at: number, depth: number): GitObject {
    const end = ends.get(at)
    if (!end || depth > 64) throw invalid()
    let pos = at,
      b = pack[pos++]!
    const kind = (b >> 4) & 7
    let size = b & 15
    for (let scale = 16; b & 128; scale *= 128) {
      if (pos >= end || scale > 2 ** 32) throw invalid()
      b = pack[pos++]!
      size += (b & 127) * scale
    }
    if (size > textLimit) throw new Error('Git 对象超过可展开的大小')
    let base: GitObject | undefined
    if (kind === 6) {
      b = pack[pos++]!
      let distance = b & 127
      while (b & 128) {
        if (pos >= end || distance >= at) throw invalid()
        b = pack[pos++]!
        distance = (distance + 1) * 128 + (b & 127)
      }
      if (!distance) throw invalid()
      base = unpack(at - distance, depth + 1)
    } else if (kind === 7) {
      const offset = byId.get(hex(pack.subarray(pos, pos + width)))
      if (offset === undefined) throw invalid()
      pos += width
      base = unpack(offset, depth + 1)
    }
    const data = inflate(pack.subarray(pos, end), files.signal)
    if (data.length !== size) throw invalid()
    if (base) return { type: base.type, data: applyDelta(base.data, data) }
    const type = ['', 'commit', 'tree', 'blob', 'tag'][kind]
    if (!type) throw invalid()
    return { type, data }
  }
  return (id: string) => {
    const offset = byId.get(id)
    return offset === undefined ? null : unpack(offset, 0)
  }
}

export function objectReader(files: GitFiles) {
  const packs = new Map<string, ReturnType<typeof readPack>>()
  let names: string[] | undefined
  return async (id: string, type: 'tree' | 'commit' | 'blob') => {
    files.signal.throwIfAborted()
    if (!objectId.test(id)) throw new Error('Git 对象编号无效')
    const width = id.length / 2
    const raw = await files.read(`.git/objects/${id.slice(0, 2)}/${id.slice(2)}`)
    if (raw) {
      const bytes = inflate(raw, files.signal)
      const zero = bytes.indexOf(0)
      const data = bytes.subarray(zero + 1)
      if (
        zero < 0 ||
        decode(bytes.subarray(0, zero)) !== `${type} ${data.length}` ||
        files.hash(bytes, width) !== id
      )
        throw new Error('Git 对象内容与编号不符')
      return data
    }
    names ??= (await files.list('.git/objects/pack'))
      .filter((e) => e.kind === 'file' && /^pack-[0-9a-f]+\.idx$/.test(e.name))
      .map((e) => `.git/objects/pack/${e.name.slice(0, -4)}`)
    for (const path of names) {
      let pack = packs.get(path)
      if (!pack) {
        const idx = await files.read(`${path}.idx`),
          data = await files.read(`${path}.pack`)
        if (!idx || !data) throw new Error('Git 对象包不完整')
        pack = readPack(files, idx, data, width)
        packs.set(path, pack)
      }
      const value = pack(id)
      if (!value) continue
      if (value.type !== type || files.hash(objectBytes(type, value.data), width) !== id)
        throw new Error('Git 对象内容与编号不符')
      return value.data
    }
    throw new Error('项目中缺少 Git 对象')
  }
}
