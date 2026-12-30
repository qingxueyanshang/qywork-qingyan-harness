/** 覆盖图片输入的像素解码与文件截断检查。 */
import { expect, test } from 'bun:test'
import { imageDecodable } from './image-input.ts'

// 调色板也含 0x3b，不能当作文件结束符。
const gif = Buffer.from(
  '474946383961010001008000003b0000ffffff2c00000000010001000002024401003b',
  'hex',
)

test('PNG、JPEG、GIF 和 WebP 均能解码，缺少结束字节时不发送', async () => {
  const pictures = [
    gif,
    await new Bun.Image(gif).png().bytes(),
    await new Bun.Image(gif).jpeg().bytes(),
    await new Bun.Image(gif).webp().bytes(),
  ]
  for (const bytes of pictures) {
    expect(await imageDecodable(bytes)).toBe(true)
    expect(await imageDecodable(bytes.subarray(0, -1))).toBe(false)
    expect(await imageDecodable(bytes.subarray(0, Math.floor(bytes.length / 2)))).toBe(false)
  }
})

test('保留 PNG 头尾但缺少图像数据时不能仅凭尺寸判为成功', async () => {
  const png = await new Bun.Image(gif).png().bytes()
  const damaged = Buffer.concat([png.subarray(0, 33), png.subarray(-12)])
  expect(await imageDecodable(damaged)).toBe(false)
  expect(await imageDecodable(new Uint8Array())).toBe(false)
})
