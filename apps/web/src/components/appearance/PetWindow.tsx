/**
 * 桌面宠物窗口的页面（`pet.html`）。外壳以透明、无边框、置顶的窗口加载它。
 *
 * 只显示主窗口推送的状态（`pet-window.ts`），不连接服务：未查看结果只在主窗口记录一份。
 * 不 import store：store 在导入时即创建服务连接对象，宠物窗口不需要它。
 *
 * 窗口只容纳宠物，停靠时去除底部留白。气泡与列表在任务框窗口中（`PetBox.tsx`）：
 * 窗口位置改变的那一帧 WebView 仍按左上角显示上一帧画面，放在同一个窗口中展开时宠物会跳动一次。
 */

import { createEffect, createMemo, createSignal, onMount, Show } from 'solid-js'
import {
  PET_ACTION_EVENT,
  PET_BOX_LABEL,
  PET_BOX_TOGGLE_EVENT,
  PET_MOVED_EVENT,
  PET_PAD,
  PET_PERCH_EVENT,
  PET_WINDOW_MOVED_EVENT,
  type PetAnchor,
  type PetDrop,
  type PetPoint,
  type PetWindowAction,
} from '../../lib/pet-protocol.ts'
import { tauriEmitTo, tauriInvoke, tauriListen } from '../../lib/store/shell.ts'
import { PetSprite } from './PetSprite.tsx'
import { petBadgeLayout } from './pet-badge.ts'
import { MAIN_WINDOW, petView } from './pet-view.ts'

/** 指针移动超过该距离即视为拖动，否则视为点击。 */
const DRAG_THRESHOLD = 4

export function PetWindow() {
  const view = petView()
  const [perch, setPerch] = createSignal<PetPoint | null>(null)
  const perched = () => !!perch()
  const { placeBadge, trim } = petBadgeLayout(view, perched)
  const needsDrop = () => view()?.pinned || !!view()?.pack.states.perch
  let down: { id: number; start: PetPoint; grab: PetPoint; dragging: boolean } | null = null

  // 图片固定在窗口底部。仅收放顶部透明区域，外壳据此放置任务框，不改变停靠点与保存的左下角。
  const side = createMemo(() => {
    const v = view()
    return v ? v.pack.size + PET_PAD * 2 : 0
  })
  const height = () => side() - trim() - (perched() ? PET_PAD : 0)
  const stand = () => setPerch(null)
  createEffect(() => {
    if (side()) stand()
  })
  createEffect(() => {
    if (!side()) return
    const at = perch()
    const placement = at
      ? { kind: 'perch', x: at.x, y: at.y + Math.round(trim() * window.devicePixelRatio) }
      : undefined
    void tauriInvoke('pet_window_resize', { width: side(), height: height(), placement }).catch(
      stand,
    )
  })

  onMount(() => {
    void tauriListen<PetPoint | null>(PET_PERCH_EVENT, (at) => {
      if (down || !side()) return
      setPerch(view()?.pack.states.perch ? at : null)
    }).catch(() => undefined)
    void tauriListen<PetPoint>(PET_WINDOW_MOVED_EVENT, (at) => {
      if (!side()) return
      const anchor: PetAnchor = { left: at.x, bottom: at.y + height() }
      void tauriEmitTo(MAIN_WINDOW, PET_MOVED_EVENT, anchor).catch(() => undefined)
    }).catch(() => undefined)
  })

  const report = (drop: PetDrop | null) => {
    const action: PetWindowAction = { type: 'drop', drop }
    void tauriEmitTo(MAIN_WINDOW, PET_ACTION_EVENT, action).catch(() => undefined)
  }
  const drag = async (e: PointerEvent, grab: PetPoint, release: boolean) => {
    // 按下点与主窗口的吸附判定均相对完整画布，拖动途中动作与角标尺寸可能改变。
    const offset = trim()
    const drop = await tauriInvoke<PetDrop | null>('pet_window_resize', {
      width: side(),
      height: side() - offset,
      placement: { kind: 'drag', x: e.screenX - grab.x, y: e.screenY - grab.y + offset, release },
    }).catch(() => null)
    if (drop?.relative) drop.relative.y -= Math.round(offset * drop.scale)
    return drop
  }

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    // 必须捕获指针：窗口只比宠物大一圈留白，快速拖动时超过阈值的那次移动已在窗口之外，不捕获时它和之后的松开
    // 都不派发给本元素：这次不移动窗口，`down` 也不清除，下一次按下时才按旧的起点开始拖动（Linux 实测）。
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    down = {
      id: e.pointerId,
      start: { x: e.screenX, y: e.screenY },
      grab: { x: e.clientX, y: e.clientY + trim() },
      dragging: false,
    }
  }
  const onMove = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return
    if (!down.dragging) {
      if (Math.hypot(e.screenX - down.start.x, e.screenY - down.start.y) <= DRAG_THRESHOLD) return
      // 系统拖动接管指针后不保证页面收到 pointerup。可停靠的宠物须保持捕获直到松手。
      if (!needsDrop()) {
        down = null
        void tauriInvoke('plugin:window|start_dragging').catch(() => undefined)
        return
      }
      down.dragging = true
      stand()
    }
    void drag(e, down.grab, false)
  }
  const onUp = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return
    const { dragging, grab } = down
    down = null
    if (dragging) void drag(e, grab, true).then(report)
    else {
      if (needsDrop()) report(null)
      void tauriEmitTo(PET_BOX_LABEL, PET_BOX_TOGGLE_EVENT, null).catch(() => undefined)
    }
  }
  const cancel = (e: PointerEvent) => {
    if (down?.id !== e.pointerId) return
    down = null
    if (needsDrop()) report(null)
  }

  return (
    <Show when={view()}>
      {(v) => (
        <div
          class="petw-pet"
          style={{ padding: `${PET_PAD}px`, 'padding-bottom': perched() ? '0' : `${PET_PAD}px` }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={cancel}
          onLostPointerCapture={cancel}
        >
          <PetSprite
            pack={v().pack}
            state={v().mood}
            perched={perched()}
            frameUrl={(n) => v().frames[n] ?? ''}
          />
          <Show when={v().badge}>
            {(t) => (
              <span ref={placeBadge} class="petw-badge">
                {t()}
              </span>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
