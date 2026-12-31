/** 宠物同步包：四字节大端清单长度、UTF-8 清单、按首次引用顺序排列的原始图片。重复帧只传输一次。 */
import { isPetId, type PetEntry, parsePetPack, petFrameFiles } from '../pet.ts'

export const PET_IMAGE_MAX_BYTES = 4 * 1024 * 1024
export const PET_BUNDLE_MAX_BYTES = 64 * 1024 * 1024
const MANIFEST_MAX = 256 * 1024

function manifest(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null
  const { id, updatedAt, pack, sizes } = raw as Record<string, unknown>
  if (Object.keys(raw).length !== 4 || typeof id !== 'string' || !isPetId(id)) return null
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return null
  const parsed = parsePetPack(pack)
  if (!parsed.ok || !Array.isArray(sizes) || sizes.length !== petFrameFiles(parsed.value).length)
    return null
  if (!sizes.every((n) => Number.isSafeInteger(n) && n > 0 && n <= PET_IMAGE_MAX_BYTES)) return null
  return { entry: { id, updatedAt, pack: parsed.value }, sizes: sizes as number[] }
}

export function encodePetBundle(entry: PetEntry, frames: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const sizes = frames.map((f) => f.byteLength)
  const meta = { ...entry, sizes }
  if (!manifest(meta)) throw new Error('宠物同步包无效')
  const head = new TextEncoder().encode(JSON.stringify(meta))
  const total = sizes.reduce((sum, n) => sum + n, 4 + head.length)
  if (head.length > MANIFEST_MAX || total > PET_BUNDLE_MAX_BYTES)
    throw new Error('宠物同步包超过大小限制')
  const data = new Uint8Array(total)
  new DataView(data.buffer).setUint32(0, head.length)
  data.set(head, 4)
  let offset = 4 + head.length
  for (const frame of frames) {
    data.set(frame, offset)
    offset += frame.byteLength
  }
  return data
}

/** 本机读取单帧时只读清单，按完整文件长度检查边界。 */
export function petBundleIndex(data: Uint8Array, length: number) {
  if (data.byteLength < 4 || length > PET_BUNDLE_MAX_BYTES) return null
  const size = new DataView(data.buffer, data.byteOffset, 4).getUint32(0)
  let offset = 4 + size
  if (size > MANIFEST_MAX || offset > data.byteLength) return null
  let meta: unknown
  try {
    meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(4, offset)))
  } catch {
    return null
  }
  const parsed = manifest(meta)
  if (!parsed) return null
  const ranges = parsed.sizes.map((n) => {
    const start = offset
    offset += n
    return { start, end: offset }
  })
  return offset === length ? { entry: parsed.entry, ranges } : null
}

export function parsePetBundle(data: Uint8Array): { entry: PetEntry; frames: Uint8Array[] } | null {
  const index = petBundleIndex(data, data.byteLength)
  if (!index) return null
  const frames = index.ranges.map(({ start, end }) => data.subarray(start, end))
  return { entry: index.entry, frames }
}
