import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { PET_PAD, type PetWindowState } from '../../lib/pet-protocol.ts'

/** 每列取整个动作的最高点。横向以可见像素的重心为基准，避免长尾改变主体位置。 */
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
  let bottom = 0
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
        const y = Math.floor(i / size)
        top[x] = Math.min(top[x] ?? Infinity, y)
        bottom = Math.max(bottom, y)
        left = Math.min(left, x)
        right = Math.max(right, x)
        sum += x
        count++
      }
    }),
  )
  if (!count) return null
  const width = right - left + 1
  const height = bottom - Math.min(...top) + 1
  const centroid = sum / count
  const wide = width > height
  // 以主体高度估算右耳外侧的位置，横卧时不追随长尾，瘦高时不越过右缘。
  const reach = Math.min(height * (wide ? 0.26 : 0.28), (right - centroid) * 0.6)
  return { top, center: centroid + reach, span: Math.max(width, height), wide }
}

type Outline = NonNullable<Awaited<ReturnType<typeof outline>>>

/** 以左侧圆端定位，进度文字向右延伸，整个角标都要与轮廓留距。 */
export function petLayout(shape: Outline, width: number, height: number, motion: number) {
  const { top, center, span } = shape
  const gap = Math.max(10, Math.min(12, Math.round(span * 0.085)))
  const peak = PET_PAD + Math.min(...top) - motion
  let badge = null
  if (width && height) {
    const half = width / 2
    const radius = height / 2
    // 重心可能位于两段轮廓之间，取最近的可见列。
    let anchor = Infinity
    top.forEach((edge, column) => {
      if (Number.isFinite(edge) && Math.abs(column - center) < Math.abs(anchor - center))
        anchor = column
    })
    const left = Math.max(
      0,
      Math.min(Math.round(PET_PAD + anchor - radius), top.length + PET_PAD * 2 - width),
    )
    // 横卧时不落入头尾间的凹口；直立时可沿头部侧面下移，但顶部不低于发梢。
    let y = peak - (shape.wide ? height : Math.round(height * 0.4))
    top.forEach((edge, column) => {
      const dx = Math.max(0, Math.abs(column + PET_PAD - left - half) - (half - radius))
      if (dx <= radius + gap)
        y = Math.min(y, edge + PET_PAD - motion - radius - Math.sqrt((radius + gap) ** 2 - dx ** 2))
    })
    badge = { left, top: Math.floor(y) }
  }
  // 外壳在窗口上方保留 8px。再留 3px 给抗锯齿边缘，负值表示须向上扩展。
  const trim = Math.min((badge?.top ?? peak) - 3, top.length + PET_PAD - 40)
  return { badge, trim }
}

/** 单帧动作的上移范围，与 pet-window.css 中的跳动、拉伸及旋转一致。 */
function motionMargin(v: PetWindowState, perched: boolean) {
  if (perched || v.pack.states[v.mood].frames.length !== 1) return 0
  if (v.mood === 'done') return 8 + Math.ceil(v.pack.size * 0.9 * 0.03)
  if (v.mood === 'working') return 4
  if (v.mood === 'failed') return Math.ceil(v.pack.size * 0.04)
  return 0
}

export function petBadgeLayout(view: Accessor<PetWindowState | null>, perched: Accessor<boolean>) {
  // 状态推送每次都换对象，只有帧地址（含版本）或尺寸改变才需要重新取轮廓。
  const source = createMemo(
    () => {
      const v = view()
      if (!v) return null
      const anim = (perched() && v.pack.states.perch) || v.pack.states[v.mood]
      const urls = [...new Set(anim.frames.map((name) => v.frames[name] ?? '').filter(Boolean))]
      return urls.length ? { size: v.pack.size, urls } : null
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
  const [shape, setShape] = createSignal<Outline | null>(null)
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
        // 帧无法解码或不允许读取像素时，保留完整窗口。
      })
  })
  const [element, setElement] = createSignal<HTMLSpanElement>()
  const [trim, setTrim] = createSignal(0)
  const badge = createMemo(() => view()?.badge)
  const motion = createMemo(() => {
    const v = view()
    return v ? motionMargin(v, perched()) : 0
  })
  createEffect(() => {
    const s = shape()
    const el = badge() ? element() : null
    const layout = s && petLayout(s, el?.offsetWidth ?? 0, el?.offsetHeight ?? 0, motion())
    if (el) {
      const pos = layout?.badge
      el.style.left = pos ? `${pos.left}px` : ''
      el.style.top = pos ? `${pos.top}px` : ''
      el.style.right = pos ? 'auto' : ''
    }
    setTrim(layout?.trim ?? 0)
  })
  return { trim, placeBadge: setElement }
}
