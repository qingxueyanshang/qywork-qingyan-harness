/** 输入框与独立窗口共用宠物的帧、角标和指针手势。按下点以未裁切的完整画布为准。 */
import { onCleanup, Show } from 'solid-js'
import { PET_PAD, type PetPoint, type PetWindowState } from '../../lib/pet-protocol.ts'
import { tauriInvoke } from '../../lib/store/shell.ts'
import { PetSprite } from './PetSprite.tsx'

const DRAG_THRESHOLD = 4

export function PetFigure(props: {
  view: PetWindowState
  perched: boolean
  placeBadge: (el: HTMLSpanElement) => void
  systemDrag?: boolean
  inline?: boolean
  toggle: () => void
  drag: (e: PointerEvent, grab: PetPoint, release: boolean) => void
  cancel?: () => void
}) {
  let down: { id: number; start: PetPoint; grab: PetPoint; dragging: boolean } | null = null
  // 移动 WebKit 的屏幕坐标可能恒为零。独立窗口移动时则必须按屏幕坐标比较。
  const point = (e: PointerEvent) =>
    props.inline ? { x: e.clientX, y: e.clientY } : { x: e.screenX, y: e.screenY }
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || down) return
    // 单击已停靠的宠物时保留输入焦点，避免触发悬浮输入框的失焦收起。
    if (props.inline || props.perched) e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const rect = el.getBoundingClientRect()
    down = {
      id: e.pointerId,
      start: point(e),
      grab: { x: e.clientX - rect.left, y: e.clientY - rect.top },
      dragging: false,
    }
  }
  const moved = (e: PointerEvent, start: PetPoint) => {
    const { x, y } = point(e)
    return Math.hypot(x - start.x, y - start.y) > DRAG_THRESHOLD
  }
  const onMove = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return
    if (!down.dragging) {
      if (!moved(e, down.start)) return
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
    const { dragging, grab, start } = down
    down = null
    if (dragging || (props.inline && moved(e, start))) props.drag(e, grab, true)
    else props.toggle()
  }
  const reset = () => {
    if (!down) return
    down = null
    props.cancel?.()
  }
  const cancel = (e: PointerEvent) => {
    if (down?.id === e.pointerId) reset()
  }
  // 切出页面时触摸可能没有结束事件。按下记录和拖动预览必须同时释放。
  if (props.inline) {
    window.addEventListener('blur', reset)
    document.addEventListener('visibilitychange', reset)
    onCleanup(() => {
      window.removeEventListener('blur', reset)
      document.removeEventListener('visibilitychange', reset)
    })
  }

  return (
    <div
      class="petw-pet"
      style={{
        padding: `${PET_PAD}px`,
        'padding-bottom': props.inline || props.perched ? '0' : `${PET_PAD}px`,
      }}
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
