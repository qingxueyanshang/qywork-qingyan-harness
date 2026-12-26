/** 请求超限后的图片处理。原尺寸重新压缩与缩略图按内容、格式和目标尺寸分别复用。 */
import { Worker } from 'node:worker_threads'
import { THUMBNAIL_EDGE } from '@qywork/ai'
import type { EncodedImage, ImageJob, ImageReply } from './thumbnail-worker.ts'

/** 图片尺寸未知时的缩略图字节估算值。 */
export const THUMBNAIL_BYTES = 64 * 1024

/** 缓存按实际 base64 字节数计算，原尺寸与缩略图共用 128 MiB。 */
const CACHE_BYTES = 128 * 1024 * 1024
const cache = new Map<string, EncodedImage>()
let cachedBytes = 0

function keyOf(hash: string, mime: string, thumbnail: boolean): string {
  return `${hash}:${thumbnail ? THUMBNAIL_EDGE : 0}:${mime}`
}

/** 正文库已校验资源存在时，直接按其内容哈希读取，不再展开原图。 */
export function cachedImage(
  hash: string,
  mime: string,
  thumbnail: boolean,
): EncodedImage | undefined {
  const key = keyOf(hash, mime, thumbnail)
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
  }
  return hit
}

function remember(key: string, result: EncodedImage): void {
  if (result.data.length > CACHE_BYTES) return
  cache.set(key, result)
  cachedBytes += result.data.length
  for (const [old, image] of cache) {
    if (cachedBytes <= CACHE_BYTES) break
    cache.delete(old)
    cachedBytes -= image.data.length
  }
}

const pending = new Map<string, ReturnType<typeof Promise.withResolvers<EncodedImage | null>>>()
let worker: Worker | null = null

/** 同一内容的并发请求共用一次编码；线程只在有未完成的任务时阻止进程退出。 */
function workerOf(): Worker {
  if (worker) return worker
  const script = import.meta.url.endsWith('.ts') ? './thumbnail-worker.ts' : './thumbnail-worker.js'
  const w = new Worker(new URL(script, import.meta.url))
  worker = w
  w.unref()
  w.on('message', ({ key, result }: ImageReply) => {
    if (worker !== w) return
    const job = pending.get(key)
    if (!job) return
    pending.delete(key)
    if (result) remember(key, result)
    job.resolve(result)
    if (!pending.size) w.unref()
  })
  const fail = (error: Error) => {
    if (worker !== w) return
    worker = null
    for (const job of pending.values()) job.reject(error)
    pending.clear()
  }
  w.on('error', fail)
  w.on('exit', (code) => fail(new Error(`图片计算线程退出，退出码 ${code}`)))
  return w
}

async function encode(
  bytes: Uint8Array,
  mime: string,
  thumbnail: boolean,
): Promise<EncodedImage | null> {
  const hash = `sha256:${Bun.CryptoHasher.hash('sha256', bytes, 'hex')}`
  const hit = cachedImage(hash, mime, thumbnail)
  if (hit) return hit
  const key = keyOf(hash, mime, thumbnail)
  const active = pending.get(key)
  if (active) return active.promise
  const w = workerOf()
  const job = Promise.withResolvers<EncodedImage | null>()
  // 输入可能是共享缓冲区的视图，不转移调用方的所有权。
  w.postMessage({ key, bytes, mime, edge: thumbnail ? THUMBNAIL_EDGE : 0 } satisfies ImageJob)
  if (!pending.size) w.ref()
  pending.set(key, job)
  return job.promise
}

export function thumbnailOf(bytes: Uint8Array, mime: string): Promise<EncodedImage | null> {
  return encode(bytes, mime, true)
}

export function recompressedOf(bytes: Uint8Array, mime: string): Promise<EncodedImage | null> {
  return encode(bytes, mime, false)
}
