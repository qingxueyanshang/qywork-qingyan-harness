/** Node.js 提供 BLAKE2b-512。按 Tauri 的 Minisign 格式同时校验文件签名和受信注释。 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'

function decode(value) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('签名编码无效')
  return bytes
}

function check(path) {
  const [, encoded] = decode(process.env.QYWORK_UPDATER_PUBLIC_KEY)
    .toString()
    .trimEnd()
    .split(/\r?\n/)
  const key = decode(encoded)
  const lines = decode(readFileSync(`${path}.sig`, 'utf8').trim())
    .toString()
    .trimEnd()
    .split(/\r?\n/)
  const [, payload, comment, global] = lines
  const signature = decode(payload)
  const prefix = 'trusted comment: '
  if (
    key.length !== 42 ||
    key.toString('latin1', 0, 2) !== 'Ed' ||
    lines.length !== 4 ||
    signature.length !== 74 ||
    !signature.subarray(2, 10).equals(key.subarray(2, 10)) ||
    !comment.startsWith(prefix)
  )
    return false
  const publicKey = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url') },
  })
  const algorithm = signature.toString('latin1', 0, 2)
  if (algorithm !== 'ED' && algorithm !== 'Ed') return false
  const file = readFileSync(path)
  const data = algorithm === 'ED' ? createHash('blake2b512').update(file).digest() : file
  const signed = signature.subarray(10)
  return (
    verify(null, data, publicKey, signed) &&
    verify(
      null,
      Buffer.concat([signed, Buffer.from(comment.slice(prefix.length))]),
      publicKey,
      decode(global),
    )
  )
}

try {
  if (process.argv.length < 3 || !process.argv.slice(2).every(check)) process.exitCode = 1
} catch {
  process.exitCode = 1
}
