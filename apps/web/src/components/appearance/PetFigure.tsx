/** 输入框与独立窗口共用宠物的帧、角标和指针手势。按下点以未裁切的完整画布为准。 */
import { Show } from 'solid-js'
import { PET_PAD, type PetPoint, type PetWindowState } from '../../lib/pet-protocol.ts'
import { tauriInvoke } from '../../lib/store/shell.ts'
import { PetSprite } from './PetSprite.tsx'

const DRAG_THRESHOLD = 4

export function PetFigure(props: {
  view: PetWindowState
  perched: boolean
  placeBadge: (el: HTMLSpanElement) => void
  systemDrag?: boolean
  toggle: () => void
  drag: (e: PointerEvent, grab: PetPoint, release: boolean) => void
  cancel?: () => void
}) {
  let down: { id: number; start: PetPoint; grab: PetPoint; dragging: boolean } | null = null
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || down) return
    // 单击已停靠的宠物时保留输入焦点，避免触发悬浮输入框的失焦收起。
    if (props.perched) e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const rect = el.getBoundingClientRect()
    down = {
      id: e.pointerId,
      start: { x: e.screenX, y: e.screenY },
      grab: { x: e.clientX - rect.left, y: e.clientY - rect.top },
      dragging: false,
    }
  }
  const onMove = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return
    if (!down.dragging) {
      if (Math.hypot(e.screenX - down.start.x, e.screenY - down.start.y) <= DRAG_THRESHOLD) return
      // 系统接管拖动后，页面不一定收到松手事件。
      if (props.systemDrag) {
        down = null
        void tauriInvoke('plugin:window|start_dragging').catch(() => undefined)
        return
      }
      down.dragging = true
    }
    props.drag(e, down.grab, false)
  }
  const onUp = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return
    const { dragging, grab } = down
    down = null
    if (dragging) props.drag(e, grab, true)
    else props.toggle()
  }
  const cancel = (e: PointerEvent) => {
    if (down?.id !== e.pointerId) return
    down = null
    props.cancel?.()
  }

  return (
    <div
      class="petw-pet"
      style={{ padding: `${PET_PAD}px`, 'padding-bottom': props.perched ? '0' : `${PET_PAD}px` }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    >
      <PetSprite
        pack={props.view.pack}
        state={props.view.mood}
        perched={props.perched}
        frameUrl={(n) => props.view.frames[n] ?? ''}
      />
      <Show when={props.view.badge}>
        {(t) => (
          <span ref={props.placeBadge} class="petw-badge">
            {t()}
          </span>
        )}
      </Show>
    </div>
  )
}
