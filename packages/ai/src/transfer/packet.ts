/** 仅用于已协商的模型请求。摘要覆盖还原后的完整 UTF-8 字节，不改变 JSON 序列化顺序。 */
export const PACKET = 'x-qy-packet'
export const ENCODING = 'qy-zstd'
export const RETENTION_MS = 180_000
export const BLOCK = 32 * 1024
export const HEADER = 52
export const LITERAL = 0xffffffff
export const EMPTY = '0'.repeat(32)

export function digest(bytes: Uint8Array) {
  return Bun.CryptoHasher.hash('sha256', bytes)
}
