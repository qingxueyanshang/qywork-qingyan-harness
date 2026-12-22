import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { PET_PAD, type PetWindowState } from '../../lib/pet-protocol.ts'

/** 每列取整段动画的最高点，横向以可见像素的重心为基准，避免被长尾拉到画布边缘。 */
async function outline(size: number, urls: string[]) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  const top = new Array<number>(size).fill(Infinity)
  let sum = 0
  let count = 0
  let left = size
  let right = 0
  await Promise.all(
    urls.map(async (url) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.src = url
      await img.decode()
      ctx.clearRect(0, 0, size, size)
      ctx.drawImage(img, 0, 0, size, size)
      const { data } = ctx.getImageData(0, 0, size, size)
      for (let i = 0; i < size * size; i++) {
        if ((data[i * 4 + 3] ?? 0) < 96) continue
        const x = i % size
        top[x] = Math.min(top[x] ?? Infinity, Math.floor(i / size))
        left = Math.min(left, x)
        right = Math.max(right, x)
        sum += x
        count++
      }
    }),
  )
  return count ? { top, center: sum / count + (right - left) * 0.1 } : null
}

/** 圆角角标沿上轮廓落下，给圆端及中间的进度文字都留出 6px。 */
export function badgePosition(top: number[], center: number, width: number, height: number) {
  const half = width / 2
  const radius = height / 2
  // 分离的翅膀或双主体可能让重心落在透明区域，取最近的可见列。
  let anchor = Infinity
  top.forEach((edge, column) => {
    if (Number.isFinite(edge) && Math.abs(column - center) < Math.abs(anchor - center))
      anchor = column
  })
  const x = Math.max(half, Math.min(PET_PAD + anchor, top.length + PET_PAD * 2 - half))
  let y = Infinity
  top.forEach((edge, column) => {
    const dx = Math.max(0, Math.abs(column + PET_PAD - x) - (half - radius))
    if (dx <= radius + 6) y = Math.min(y, edge + PET_PAD - Math.sqrt((radius + 6) ** 2 - dx ** 2))
  })
  if (!Number.isFinite(y)) return null
  return { left: Math.round(x - half), top: Math.max(0, Math.round(y - radius)) }
}

export function perchBadge(view: Accessor<PetWindowState | null>, perched: Accessor<boolean>) {
  // 状态推送每次都换对象，只有帧地址（含版本）或尺寸改变才需要重新取轮廓。
  const source = createMemo(
    () => {
      const v = view()
      const frames = v?.pack.states.perch?.frames
      if (!v || !frames) return null
      const urls = [...new Set(frames.map((name) => v.frames[name] ?? ''))]
      return { size: v.pack.size, urls }
    },
    null,
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.size === b.size &&
          a.urls.length === b.urls.length &&
          a.urls.every((url, i) => url === b.urls[i])),
    },
  )
  const [shape, setShape] = createSignal<Awaited<ReturnType<typeof outline>>>(null)
  createEffect(() => {
    const src = source()
    setShape(null)
    if (!src) return
    let current = true
    onCleanup(() => {
      current = false
    })
    void outline(src.size, src.urls)
      .then((result) => {
        if (current) setShape(result)
      })
      .catch(() => {
        // 帧无法解码或不允许读取像素时，保留原角标。
      })
  })
  const badge = createMemo(() => view()?.badge)
  return (el: HTMLSpanElement) => {
    createEffect(() => {
      const s = perched() && badge() && shape()
      const pos = s && badgePosition(s.top, s.center, el.offsetWidth, el.offsetHeight)
      el.style.left = pos ? `${pos.left}px` : ''
      el.style.top = pos ? `${pos.top}px` : ''
      el.style.right = pos ? 'auto' : ''
    })
  }
}
