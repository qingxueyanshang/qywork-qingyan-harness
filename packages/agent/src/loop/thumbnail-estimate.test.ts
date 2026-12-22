/**
 * 覆盖范围：`loop/request.ts` 的 `thumbnailBlockBytes` 与 `recompressBlockBytes` 估算，
 * 以及 `payloadSnapshotOf`、`inlineBytesExceed`、`mediaBytes`、`thumbnailBytes`、`shrinkImages` 对它的共用。
 */
import { describe, expect, test } from 'bun:test'
import type { ChatRequest, ContentBlock, WireMessage } from '@qywork/ai'
import { THUMBNAIL_EDGE } from '@qywork/ai'
import {
  type InputMediaCapabilities,
  inlineBytesExceed,
  mediaBytes,
  payloadSnapshotOf,
  shrinkImages,
  thumbnailBytes,
} from './request.ts'

const PLAIN: InputMediaCapabilities = { image: true, video: null }
const THUMBNAIL: InputMediaCapabilities = {
  image: true,
  video: null,
  mediaRecovery: { level: 'thumbnail', budget: 1_000_000 },
}
const RECOMPRESS: InputMediaCapabilities = {
  image: true,
  video: null,
  mediaRecovery: { level: 'recompress' },
}

const b64 = (decoded: number) => Math.ceil(decoded / 3) * 4

function req(messages: WireMessage[]): ChatRequest {
  return { model: 'm', system: [], messages, tools: [] } as unknown as ChatRequest
}

function imageMessage(
  bytes: number,
  size: { width: number; height: number } | null,
  thumbnail = false,
): WireMessage {
  const block: ContentBlock = {
    type: 'image',
    mimeType: 'image/jpeg',
    source: { kind: 'resource', resourceId: 'rs_1', bytes, size },
    ...(thumbnail ? { thumbnail: true } : {}),
  }
  return { role: 'tool', toolCallId: 'c1', content: [block] }
}

/** 仅文件头合法的 PNG：`imageSizeOfBase64` 从 IHDR 读出尺寸。 */
function pngBase64(width: number, height: number, bytes: number): string {
  const b = Buffer.alloc(bytes)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b.toString('base64')
}

describe('缩略图单块估算', () => {
  test('按缩略图像素与原图字节的较大值估算，未知尺寸退回 THUMBNAIL_BYTES，未缩放时不超过原图', () => {
    // 1470×1088 → 768×568：原图字节项 165,000 大于像素项 161,403。
    expect(thumbnailBytes(imageMessage(1_000_000, { width: 1470, height: 1088 }), PLAIN)).toBe(
      165_000,
    )
    // 1355×1568 → 664×768：像素项 188,683 大于原图字节项 115,500。
    expect(thumbnailBytes(imageMessage(700_000, { width: 1355, height: 1568 }), PLAIN)).toBe(
      188_683,
    )
    // 长边不超过 THUMBNAIL_EDGE：不缩放，结果不超过原图，按原图计。
    expect(
      thumbnailBytes(imageMessage(66_931, { width: THUMBNAIL_EDGE - 268, height: 279 }), PLAIN),
    ).toBe(66_931)
    // 估算不超过原图。
    expect(thumbnailBytes(imageMessage(100_000, { width: 1470, height: 1088 }), PLAIN)).toBe(
      100_000,
    )
    // 尺寸未知时保持原行为。
    expect(thumbnailBytes(imageMessage(300_000, null), PLAIN)).toBe(64 * 1024)
  })

  test('同一输入重复估算结果相同，与缩略图缓存无关', () => {
    const message = imageMessage(1_000_000, { width: 1470, height: 1088 }, true)
    const first = payloadSnapshotOf(req([message]), null, THUMBNAIL)
    const second = payloadSnapshotOf(req([message]), null, THUMBNAIL)
    expect(second).toEqual(first)
    expect(thumbnailBytes(message, THUMBNAIL)).toBe(165_000)
    expect(payloadSnapshotOf(req([message]), null, THUMBNAIL)).toEqual(first)
  })

  test('base64 图片按文件头尺寸估算，未设置恢复级别时字节数与指纹不变', () => {
    const data = pngBase64(1470, 1088, 300_000)
    const block: ContentBlock = {
      type: 'image',
      mimeType: 'image/png',
      source: { kind: 'base64', data },
      thumbnail: true,
    }
    const message: WireMessage = { role: 'tool', toolCallId: 'c1', content: [block] }
    const plain = payloadSnapshotOf(req([message]), null, PLAIN)
    expect(plain).toEqual(payloadSnapshotOf(req([message])))
    expect(mediaBytes(message, PLAIN)).toBe(300_000)
    const thumbnail = payloadSnapshotOf(req([message]), null, THUMBNAIL)
    const estimate = Math.ceil(768 * Math.round((1088 * 768) / 1470) * 0.37)
    expect(thumbnail.bytes - plain.bytes).toBe(b64(estimate) - data.length)
    expect(payloadSnapshotOf(req([message]), null, THUMBNAIL)).toEqual(thumbnail)
  })

  test('inlineBytesExceed 计入缩略图的估算字节，不再跳过缩略图', () => {
    const message = imageMessage(1_000_000, { width: 1470, height: 1088 }, true)
    const estimated = b64(165_000)
    expect(inlineBytesExceed([message], THUMBNAIL, estimated - 1)).toBe(true)
    expect(inlineBytesExceed([message], THUMBNAIL, estimated)).toBe(false)
  })

  test('shrinkImages 的 saved 与预算判断使用同一缩略图估算', () => {
    const messages: WireMessage[] = [
      imageMessage(1_000_000, { width: 1470, height: 1088 }),
      imageMessage(1_000_000, { width: 1470, height: 1088 }),
      imageMessage(1_000_000, { width: 1470, height: 1088 }),
      { role: 'assistant', content: '完成' },
    ]
    const plan = shrinkImages(messages, THUMBNAIL, 1_000_000)
    expect(plan.levels.size).toBe(3)
    // 每张按重新压缩估算 600,000 字节缩小为缩略图 165,000 字节。
    expect(plan.saved).toBe(3 * (600_000 - 165_000))
    const saved = [...plan.levels.keys()].reduce(
      (n, i) => n + mediaBytes(messages[i]!, THUMBNAIL) - thumbnailBytes(messages[i]!, THUMBNAIL),
      0,
    )
    expect(plan.saved).toBe(saved)
  })

  test('重新压缩按原图比例与原尺寸像素的较大值估算，以原图为上限，未知尺寸取原图', () => {
    // 1470×1088：原图比例项 600,000，像素项 537,385。
    const large = imageMessage(1_000_000, { width: 1470, height: 1088 })
    expect(mediaBytes(large, RECOMPRESS)).toBe(600_000)
    // 100×100：原图比例项 30,000，像素项 3,360。
    expect(mediaBytes(imageMessage(50_000, { width: 100, height: 100 }), RECOMPRESS)).toBe(30_000)
    // 像素项超过原图时以原图为上限。
    expect(mediaBytes(imageMessage(184_873, { width: 2560, height: 1400 }), RECOMPRESS)).toBe(
      184_873,
    )
    // 尺寸未知时取原图，不低于重新压缩后的发送字节。
    expect(mediaBytes(imageMessage(300_000, null), RECOMPRESS)).toBe(300_000)
    // 同一输入多次估算与指纹相同。
    const first = payloadSnapshotOf(req([large]), null, RECOMPRESS)
    expect(payloadSnapshotOf(req([large]), null, RECOMPRESS)).toEqual(first)
    // 未设置恢复级别时普通请求的字节数与指纹不变。
    expect(mediaBytes(large, PLAIN)).toBe(1_000_000)
    expect(payloadSnapshotOf(req([large]), null, PLAIN)).toEqual(payloadSnapshotOf(req([large])))
    expect(mediaBytes(large, PLAIN)).toBe(
      mediaBytes(imageMessage(1_000_000, { width: 1470, height: 1088 }), PLAIN),
    )
  })

  test('inlineBytesExceed 与 base64 指纹计入重新压缩估算', () => {
    const large = imageMessage(1_000_000, { width: 1470, height: 1088 })
    const estimated = b64(600_000)
    expect(inlineBytesExceed([large], RECOMPRESS, estimated - 1)).toBe(true)
    expect(inlineBytesExceed([large], RECOMPRESS, estimated)).toBe(false)
    const data = pngBase64(1470, 1088, 1_000_000)
    const block: ContentBlock = {
      type: 'image',
      mimeType: 'image/png',
      source: { kind: 'base64', data },
    }
    const message: WireMessage = { role: 'tool', toolCallId: 'c1', content: [block] }
    const plain = payloadSnapshotOf(req([message]), null, PLAIN)
    const recompress = payloadSnapshotOf(req([message]), null, RECOMPRESS)
    const original = Math.floor((data.length * 3) / 4)
    const estimate = Math.max(Math.ceil(original * 0.6), Math.ceil(1470 * 1088 * 0.336))
    expect(recompress.bytes - plain.bytes).toBe(b64(Math.min(original, estimate)) - data.length)
  })
})
