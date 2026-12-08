/** Seedream 5.5 单图生成的方舟按量价：参考图按次计数，输出图分别按像素分档。 */
import type { MediaPrice } from './catalog.ts'

export function imagePixels(size: unknown): number | undefined {
  const match = typeof size === 'string' && /^(\d+)x(\d+)$/.exec(size)
  if (!match) return undefined
  const pixels = Number(match[1]) * Number(match[2])
  return Number.isSafeInteger(pixels) && pixels > 0 ? pixels : undefined
}

const tierCents = (px: number) =>
  px <= 0
    ? undefined
    : px <= 2_610_000
      ? 13
      : px <= 4_630_000
        ? 23
        : px <= 8_300_000
          ? 52
          : undefined

/** 未返回尺寸时，单张输出的 token 只能确定一个像素区间；跨越价档时不推断金额。 */
const tokenCents = (tokens: number) => {
  const pixels = tokens * 256
  const cents = tierCents(pixels)
  return cents === tierCents(pixels + 255) ? cents : undefined
}

const tierPixels: Readonly<Record<string, number>> = {
  '1K': 1024 ** 2,
  '1.5K': 1536 ** 2,
  '2K': 2048 ** 2,
}

export const seedream55Price: MediaPrice = {
  currency: 'CNY',
  schedule: {
    unit: 'image',
    items: [
      { label: '1K/1.5K', rate: 0.13 },
      { label: '2K', rate: 0.23 },
      { label: '4K', rate: 0.52 },
      { label: '参考图', rate: 0.05 },
    ],
  },
  usageCap: (_, inputs) => ({ images: 1, inputImages: inputs.images, outputPixels: [8_294_400] }),
  cost(u) {
    if (!u.images || u.inputImages === undefined) return null
    const rates =
      u.outputPixels?.length === u.images
        ? u.outputPixels.map(tierCents)
        : u.images === 1 && u.outputTokens !== undefined
          ? [tokenCents(u.outputTokens)]
          : []
    if (!rates.length) return null
    let cents = u.inputImages * 5
    for (const rate of rates) {
      if (rate === undefined) return null
      cents += rate
    }
    return cents / 100
  },
  usageOf(params, inputs) {
    const pixels = imagePixels(params.size) ?? tierPixels[String(params.size)]
    return pixels ? { images: 1, inputImages: inputs.images, outputPixels: [pixels] } : null
  },
}
