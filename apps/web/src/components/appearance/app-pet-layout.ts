import { type Accessor, createEffect, createSignal, onCleanup, onMount } from 'solid-js'
import { PET_PAD, type PetPoint, perchOffset } from '../../lib/pet-protocol.ts'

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
  hasPerch: Accessor<boolean>,
  docked: Accessor<boolean>,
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
    tablet: false,
  })
  onMount(() => {
    const el = layer()
    const form = el.parentElement!.querySelector<HTMLElement>('#conversation-composer')!
    const body = form.querySelector<HTMLElement>('.composer-body')!
    const viewport = window.visualViewport
    let pageWidth = 0
    let tablet = false
    const measure = () => {
      // 内嵌页可能取得外层显示器的尺寸。只在页面宽度变化时重新分档，避免软键盘切换档位。
      if (pageWidth !== window.innerWidth) {
        pageWidth = window.innerWidth
        const short =
          window.parent === window
            ? Math.min(window.screen.width, window.screen.height)
            : Math.min(pageWidth, window.innerHeight)
        tablet = short >= 600
      }
      const area = el.getBoundingClientRect()
      const input = body.getBoundingClientRect()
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
        tablet,
      })
      el.style.setProperty('--pet-inset', `${top - area.top}px`)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    observer.observe(form)
    observer.observe(body)
    observer.observe(form.parentElement!)
    // 空会话与普通会话之间切换时，输入框可以只移动而不改变尺寸。
    const position = new MutationObserver(measure)
    position.observe(el.parentElement!, { attributeFilter: ['class'] })
    viewport?.addEventListener('resize', measure)
    viewport?.addEventListener('scroll', measure)
    measure()
    // 停靠点相对输入框边界，不受队列行数影响。只为裁切后可见的宠物和角标留出空间。
    createEffect(() => {
      if (!docked()) return
      const { x, y } = dock()
      form.style.setProperty('--perch-rise', `${Math.ceil(bounds().edge - y - trim())}px`)
      form.style.setProperty('--perch-inset', `${Math.ceil(bounds().right - x)}px`)
      onCleanup(() => {
        form.style.removeProperty('--perch-rise')
        form.style.removeProperty('--perch-inset')
      })
    })
    onCleanup(() => {
      observer.disconnect()
      position.disconnect()
      viewport?.removeEventListener('resize', measure)
      viewport?.removeEventListener('scroll', measure)
    })
  })
  const maxX = () => Math.max(0, bounds().w - width())
  const maxY = () => bounds().edge - height()
  const fit = (x: number, y: number) => ({
    x: clamp(x, 0, maxX()),
    // 高度不足时可将头顶已裁切的留白移出会话区，避免站姿截取输入框上沿的触摸。
    y: clamp(Math.max(0, y), 4 - trim(), maxY()),
  })
  const dock = (dropX?: number) => {
    const { right, edge, h } = bounds()
    if (!hasPerch()) return fit(right - width() * 0.8, maxY())
    // 与桌面端共用手臂接触点。只有停靠姿态可以越过输入框上沿。
    const offset = perchOffset(width() - 2 * PET_PAD)
    // 松手时允许站姿帧的右半部对准输入框右上角；停靠后按趴姿接触点定位。
    const reach =
      dropX === undefined ? offset.x : clamp(right - dropX, width() / 2, width() - PET_PAD)
    return {
      x: clamp(right - reach, 0, maxX()),
      y: Math.min(edge - offset.y, h - height()),
    }
  }
  return {
    mobile: () => bounds().mobile,
    locate: (p: PetPoint | null) => (p ? fit(p.x * maxX(), p.y * maxY()) : dock()),
    move: (x: number, y: number) => fit(x - bounds().left, y - bounds().top),
    drop: (p: PetPoint) => {
      const contact = dock(p.x)
      // 站姿不能越过上沿，须在同一可拖动区域内比较松手距离。
      const anchor = fit(contact.x, contact.y)
      if (Math.hypot(anchor.x - p.x, anchor.y - p.y) <= PET_PAD) return null
      return { x: p.x / Math.max(1, maxX()), y: clamp(p.y / Math.max(1, maxY()), 0, 1) }
    },
    popup: (p: PetPoint, preferred: number, wanted: number) => {
      const gap = 8
      const { w, h, mobile, tablet } = bounds()
      const inset = mobile ? 12 : gap
      const target = mobile ? (tablet ? 210 : 180) : preferred
      const widthOfBox = Math.max(0, Math.min(target, w - 2 * inset))
      const above = p.y + trim() - gap * 2
      const below = h - p.y - height() - gap * 2
      // 横屏上方不足时向侧面展开，避免列表覆盖输入框。
      if (mobile && above < wanted && p.y + height() >= bounds().edge) {
        const left = p.x - gap - widthOfBox
        const right = p.x + width() + gap
        if (left >= inset || right + widthOfBox <= w - inset) {
          const available = Math.max(0, bounds().edge - 2 * gap)
          const boxHeight = Math.min(wanted, available)
          return {
            x: left >= inset ? left : right,
            y: available + gap - boxHeight,
            width: widthOfBox,
            height: boxHeight,
          }
        }
      }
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
