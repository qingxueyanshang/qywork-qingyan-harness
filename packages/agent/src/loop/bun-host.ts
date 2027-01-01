import { statSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { videoMetaOf } from '../video-meta.ts'
import { imageDecodable } from './image-input.ts'
import { cachedImage, recompressedOf, thumbnailOf } from './thumbnail.ts'

export function digestText(text: string, digest?: (value: string) => string): string {
  return digest ? digest(text) : Bun.CryptoHasher.hash('sha256', text, 'hex')
}

/** 只有支持本地媒体的宿主才加载文件、解码器与工作线程。 */
export const media = {
  statSync,
  open,
  readFile,
  stat,
  relative,
  videoMetaOf,
  imageDecodable,
  cachedImage,
  recompressedOf,
  thumbnailOf,
  decode: (data: string) => Buffer.from(data, 'base64'),
  encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
  decodedLength: (data: string) => Buffer.byteLength(data, 'base64'),
}
