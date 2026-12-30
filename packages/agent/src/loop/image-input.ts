/** 文件、附件与历史图片共用解码检查。只缓存内容指纹和检查结果，不保存图片副本。 */
const checks = new Map<string, Promise<boolean>>()
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')
const JPEG_SCAN = Buffer.from([0xff, 0xda])
const JPEG_END = Buffer.from([0xff, 0xd9])

export function imageDecodable(bytes: Uint8Array): Promise<boolean> {
  const key = Bun.CryptoHasher.hash('sha256', bytes, 'hex')
  const cached = checks.get(key)
  if (cached) return cached
  const result = checkImage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (checks.size >= 1024) checks.delete(checks.keys().next().value!)
  checks.set(key, result)
  return result
}

/** 解码器可能容忍文件截断。先核对容器结束标记，再解码像素；不改变发送编码。 */
async function checkImage(bytes: Buffer): Promise<boolean> {
  if (!bytes.length) return false
  if (bytes[0] === 0x89 && !bytes.includes(PNG_END, 8)) return false
  // 内嵌预览也有结束标记，主图的结束标记须在最后一个扫描段之后。
  if (bytes[0] === 0xff && bytes.lastIndexOf(JPEG_END) <= bytes.lastIndexOf(JPEG_SCAN)) return false
  // GIF 压缩数据中也可出现 0x3b，末尾必须是子块终止符和文件结束符。
  if (bytes[0] === 0x47 && (bytes.at(-2) !== 0 || bytes.at(-1) !== 0x3b)) return false
  if (bytes[0] === 0x52 && (bytes.length < 12 || bytes.readUInt32LE(4) + 8 > bytes.length))
    return false
  try {
    await new Bun.Image(bytes).resize(1, 1, { filter: 'nearest' }).png().bytes()
    return true
  } catch {
    return false
  }
}
