import { type Accessor, createSignal, onCleanup, onMount } from 'solid-js'
import { PET_PAD, type PetPoint } from '../../lib/pet-protocol.ts'

/** 浮动时保存可用区域中的相对位置，缺省为停靠。桌面窗口使用独立的屏幕坐标。 */
const KEY = 'qywork.pet.inline'
export function readPetPoint(): PetPoint | null {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? 'null') as PetPoint | null
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p
  } catch {
    // 存储不可用时按停靠位置显示。
  }
  return null
}

export function savePetPoint(p: PetPoint | null) {
  try {
    if (p) localStorage.setItem(KEY, JSON.stringify(p))
    else localStorage.removeItem(KEY)
  } catch {
    // 存储不可用时保留本页的位置。
  }
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

/** 坐标相对会话区。软键盘仅改变可见区域，不改写用户保存的位置。 */
export function appPetLayout(
  layer: Accessor<HTMLElement>,
  width: Accessor<number>,
  trim: Accessor<number>,
) {
  const height = () => width() - PET_PAD
  const [bounds, setBounds] = createSignal({
    left: 0,
    top: 0,
    w: 0,
    h: 0,
    right: 0,
    edge: 0,
    mobile: false,
  })
  onMount(() => {
    const el = layer()
    const form = el.parentElement!.querySelector<HTMLElement>('#conversation-composer')!
    const viewport = window.visualViewport
    const measure = () => {
      const area = el.getBoundingClientRect()
      const input = form.getBoundingClientRect()
      const top = Math.max(area.top, viewport?.offsetTop ?? 0)
      const bottom = Math.min(
        area.bottom,
        viewport ? viewport.offsetTop + viewport.height : window.innerHeight,
      )
      setBounds({
        left: area.left,
        top,
        w: area.width,
        h: Math.max(0, bottom - top),
        right: input.right - area.left,
        edge: Math.min(bottom, input.top) - top,
        mobile: window.matchMedia('(max-width: 820px), (pointer: coarse)').matches,
      })
      el.style.setProperty('--pet-inset', `${top - area.top}px`)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    observer.observe(form)
    observer.observe(form.parentElement!)
    viewport?.addEventListener('resize', measure)
    viewport?.addEventListener('scroll', measure)
    measure()
    onCleanup(() => {
      observer.disconnect()
      viewport?.removeEventListener('resize', measure)
      viewport?.removeEventListener('scroll', measure)
    })
  })
  const maxX = () => Math.max(0, bounds().w - width())
  const maxY = () => Math.max(0, bounds().edge - height())
  const minY = () => Math.max(0, 4 - trim())
  const fit = (x: number, y: number) => ({ x: clamp(x, 0, maxX()), y: clamp(y, minY(), maxY()) })
  const dock = () => fit(bounds().right - width() * 0.8, maxY())
  return {
    mobile: () => bounds().mobile,
    locate: (p: PetPoint | null) => (p ? fit(p.x * maxX(), p.y * maxY()) : dock()),
    move: (x: number, y: number) => fit(x - bounds().left, y - bounds().top),
    drop: (p: PetPoint) => {
      const anchor = dock()
      // 仅在输入框边角附近停靠，短距离拖动不随宠物包的尺寸扩大吸附范围。
      if (Math.hypot(anchor.x - p.x, anchor.y - p.y) <= PET_PAD) return null
      return { x: p.x / Math.max(1, maxX()), y: p.y / Math.max(1, maxY()) }
    },
    popup: (p: PetPoint, preferred: number, wanted: number) => {
      const gap = 8
      const { w, h, mobile } = bounds()
      const inset = mobile ? 12 : gap
      const target = mobile ? Math.min(420, Math.round(w * 0.86)) : preferred
      const widthOfBox = Math.max(0, Math.min(target, w - 2 * inset))
      const above = p.y + trim() - gap * 2
      const below = h - p.y - height() - gap * 2
      const up = above >= wanted || above >= below
      const boxHeight = clamp(wanted, 0, up ? above : below)
      return {
        x: clamp(p.x + width() / 2 - widthOfBox / 2, inset, w - widthOfBox - inset),
        y: up ? p.y + trim() - gap - boxHeight : p.y + height() + gap,
        width: widthOfBox,
        height: boxHeight,
      }
    },
  }
}
