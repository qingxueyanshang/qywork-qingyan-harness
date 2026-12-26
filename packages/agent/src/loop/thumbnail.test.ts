/**
 * 覆盖 `thumbnail.ts`、`thumbnail-worker.ts` 的图片编码、并发与缓存，以及 `request.ts` 的图片复用与中断。
 */
import { describe, expect, test } from 'bun:test'
import type { ChatRequest, ContentBlock } from '@qywork/ai'
import type { SinkPort } from '../registry.ts'
import { prepareImages } from './request.ts'
import { recompressedOf, thumbnailOf } from './thumbnail.ts'

/** 带噪声的渐变图，由固定序列生成；高熵输入便于验证 JPEG(85) 重新压缩后的字节变化。 */
function pixelsOf(width: number, height: number, transparent: boolean): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  let seed = 0x12345678
  for (let i = 0; i < pixels.length; i += 4) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    const x = (i / 4) % width
    const y = Math.floor(i / 4 / width)
    pixels[i] = (x * 7 + (seed >>> 24)) % 256
    pixels[i + 1] = (y * 5 + (seed >>> 16)) % 256
    pixels[i + 2] = ((x ^ y) * 3 + (seed >>> 8)) % 256
    pixels[i + 3] = 255
  }
  if (transparent) pixels[3] = 0
  return pixels
}

async function jpegOf(quality: number, width = 640, height = 360): Promise<Uint8Array> {
  const photon = await import('@silvia-odwyer/photon-node')
  return new photon.PhotonImage(pixelsOf(width, height, false), width, height).get_bytes_jpeg(
    quality,
  )
}

async function pngWithTransparency(width: number, height: number): Promise<Uint8Array> {
  const photon = await import('@silvia-odwyer/photon-node')
  return new photon.PhotonImage(pixelsOf(width, height, true), width, height).get_bytes()
}

describe('recompressedOf', () => {
  test('高质量 JPEG 重新压缩后尺寸不变、字节更小、MIME 为 image/jpeg', async () => {
    const photon = await import('@silvia-odwyer/photon-node')
    const original = await jpegOf(100)
    const out = await recompressedOf(original, 'image/jpeg')
    expect(out?.mime).toBe('image/jpeg')
    if (!out) throw new Error('重新压缩返回 null')
    const bytes = Buffer.from(out.data, 'base64')
    expect(bytes.length).toBeLessThan(original.length)
    const decoded = photon.PhotonImage.new_from_byteslice(new Uint8Array(bytes))
    expect([decoded.get_width(), decoded.get_height()]).toEqual([640, 360])
  })

  test('同一输入两次调用输出逐字相同', async () => {
    const original = await jpegOf(100)
    const first = await recompressedOf(original, 'image/jpeg')
    const second = await recompressedOf(new Uint8Array(original), 'image/jpeg')
    expect(first).not.toBeNull()
    expect(second).toEqual(first)
  })

  test('含透明像素的 PNG 原样返回', async () => {
    const original = await pngWithTransparency(64, 64)
    expect(await recompressedOf(original, 'image/png')).toEqual({
      data: Buffer.from(original).toString('base64'),
      mime: 'image/png',
    })
  })

  test('低质量或小尺寸的 JPEG 重新编码后字节未减少时原样返回', async () => {
    for (const original of [await jpegOf(30), await jpegOf(85, 16, 16)]) {
      expect(await recompressedOf(original, 'image/jpeg')).toEqual({
        data: Buffer.from(original).toString('base64'),
        mime: 'image/jpeg',
      })
    }
  })

  test('无法解码的字节返回 null', async () => {
    expect(await recompressedOf(new Uint8Array([0, 1, 2, 3]), 'image/jpeg')).toBeNull()
  })
})

test('并发编码相同图片只产生一份结果，缩略图与原尺寸互不覆盖，主线程可以继续处理事件', async () => {
  const original = await jpegOf(99, 1000, 600)
  const copy = new Uint8Array(original)
  let notified = false
  const timer = setTimeout(() => {
    notified = true
  }, 0)
  const [small, duplicate, full] = await Promise.all([
    thumbnailOf(original, 'image/jpeg'),
    thumbnailOf(copy, 'image/jpeg'),
    recompressedOf(original, 'image/jpeg'),
  ])
  clearTimeout(timer)
  expect(notified).toBe(true)
  expect(small).not.toBeNull()
  expect(duplicate).toBe(small)
  expect(full).not.toBeNull()
  expect(full?.data).not.toBe(small?.data)
  expect(original).toEqual(copy)
  expect(await thumbnailOf(copy, 'image/jpeg')).toBe(small)
  expect(await recompressedOf(copy, 'image/jpeg')).toBe(full)
})

const caps = {
  image: true,
  video: null,
  mediaRecovery: { level: 'thumbnail', budget: 1_000_000 },
} as const

function request(content: ContentBlock[]): ChatRequest {
  return {
    model: 'm',
    system: [],
    messages: [{ role: 'user', content }],
    tools: [],
    maxOutputTokens: null,
  }
}

test('按原顺序重复准备 162 张不同缩略图时不再读取原图，已回收的资源不从缓存恢复', async () => {
  const { PhotonImage } = await import('@silvia-odwyer/photon-node')
  const entries = new Map<string, { bytes: Uint8Array; contentHash: string }>()
  const blocks: ContentBlock[] = []
  for (let i = 0; i < 162; i++) {
    const pixels = pixelsOf(24, 24, false)
    pixels[0] = i
    const image = new PhotonImage(pixels, 24, 24)
    const bytes = image.get_bytes()
    image.free()
    const resourceId = `rs_${i}`
    const contentHash = `sha256:${Bun.CryptoHasher.hash('sha256', bytes, 'hex')}`
    entries.set(resourceId, { bytes, contentHash })
    blocks.push({
      type: 'image',
      mimeType: 'image/png',
      thumbnail: true,
      source: { kind: 'resource', resourceId, contentHash, bytes: bytes.length, size: null },
    })
  }
  const sink: SinkPort = {
    land() {
      throw new Error('只读')
    },
    stat(id) {
      const entry = entries.get(id)
      return entry
        ? { sizeBytes: entry.bytes.length, contentHash: entry.contentHash, mimeType: 'image/png' }
        : null
    },
    read: (id) => entries.get(id)?.bytes ?? null,
  }
  const first = await prepareImages(request(blocks), caps, sink, null)
  const sent = first.messages[0]!.content
  if (!Array.isArray(sent)) throw new Error('缺少图片')
  expect(sent.every((b) => b.type === 'image' && b.source.kind === 'base64' && !b.thumbnail)).toBe(
    true,
  )
  sink.read = (id) => {
    if (entries.has(id)) throw new Error('重复读取原图')
    return null
  }
  expect(await prepareImages(request(blocks), caps, sink, null)).toEqual(first)
  entries.delete('rs_0')
  const after = await prepareImages(request(blocks), caps, sink, null)
  expect(after.messages[0]!.content).toEqual([blocks[0]!, ...sent.slice(1)])
})

test('编码期间中断请求不提交结果，同图的其他请求仍可完成', async () => {
  const bytes = await jpegOf(97, 820, 450)
  const req = request([
    {
      type: 'image',
      mimeType: 'image/jpeg',
      thumbnail: true,
      source: { kind: 'base64', data: Buffer.from(bytes).toString('base64') },
    },
  ])
  const controller = new AbortController()
  const canceled = prepareImages({ ...req, signal: controller.signal }, caps, null, null)
  const active = prepareImages(req, caps, null, null)
  controller.abort(new Error('中断请求'))
  await expect(canceled).rejects.toThrow('中断请求')
  const content = (await active).messages[0]!.content
  expect(Array.isArray(content) && content[0]).toMatchObject({
    type: 'image',
    source: { kind: 'base64' },
  })
  expect(Array.isArray(content) && content[0]).not.toHaveProperty('thumbnail')
})
