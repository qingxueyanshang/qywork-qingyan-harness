/** UTF-8 请求的 64 位 wyhash。与网关相同，初始种子为零，按小端序读取。 */
const K0 = 0xa0761d6478bd642fn
const K1 = 0xe7037ed1a0b428dbn
const K2 = 0x8ebc6af09c88c6e3n
const K3 = 0x589965cc75374cc3n
const encoder = new TextEncoder()

export function utf8Length(text: string): number {
  return encoder.encode(text).byteLength
}

function mix(a: bigint, b: bigint): bigint {
  const product = a * b
  return BigInt.asUintN(64, product) ^ (product >> 64n)
}

export function wyhash(text: string): bigint {
  const bytes = encoder.encode(text)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const n = bytes.length
  let seed = mix(K0, K1)
  let a = 0n
  let b = 0n
  if (n <= 16) {
    if (n >= 4) {
      const offset = (n >> 3) << 2
      const pair = (high: number, low: number) =>
        (BigInt(view.getUint32(high, true)) << 32n) | BigInt(view.getUint32(low, true))
      a = pair(0, offset)
      b = pair(n - 4, n - 4 - offset)
    } else if (n) {
      a = BigInt((bytes[0]! << 16) | (bytes[n >> 1]! << 8) | bytes[n - 1]!)
    }
  } else {
    const read = (at: number) => view.getBigUint64(at, true)
    let i = 0
    if (n > 48) {
      let second = seed
      let third = seed
      for (; i + 48 < n; i += 48) {
        seed = mix(read(i) ^ K1, read(i + 8) ^ seed)
        second = mix(read(i + 16) ^ K2, read(i + 24) ^ second)
        third = mix(read(i + 32) ^ K3, read(i + 40) ^ third)
      }
      seed ^= second ^ third
    }
    for (; i + 16 < n; i += 16) seed = mix(read(i) ^ K1, read(i + 8) ^ seed)
    a = read(n - 16)
    b = read(n - 8)
  }
  const product = (a ^ K1) * (b ^ seed)
  return mix(K0 ^ BigInt(n) ^ BigInt.asUintN(64, product), K1 ^ (product >> 64n))
}
