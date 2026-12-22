/**
 * 覆盖范围：`thumbnail.ts` 的 `recompressedOf`。
 */
import { describe, expect, test } from 'bun:test'
import { recompressedOf } from './thumbnail.ts'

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
