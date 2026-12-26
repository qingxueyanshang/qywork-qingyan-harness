/**
 * 独立桌宠窗口。气泡与列表由任务框窗口显示，展开与收起不改变宠物窗口的位置与尺寸。
 * 从输入框拖出时指针仍在主窗口，松手与直接拖动桌宠共用同一个定位和落点回传过程。
 */
import { createEffect, createMemo, createSignal, onMount, Show } from 'solid-js'
import {
  PET_ACTION_EVENT,
  PET_BOX_LABEL,
  PET_BOX_TOGGLE_EVENT,
  PET_DRAG_EVENT,
  PET_MOVED_EVENT,
  PET_PAD,
  PET_WINDOW_LABEL,
  PET_WINDOW_MOVED_EVENT,
  type PetAnchor,
  type PetDrag,
  type PetDrop,
  type PetPoint,
  type PetWindowAction,
} from '../../lib/pet-protocol.ts'
import { tauriEmitTo, tauriInvoke, tauriListen } from '../../lib/store/shell.ts'
import { PetFigure } from './PetFigure.tsx'
import { petBadgeLayout } from './pet-badge.ts'
import { MAIN_WINDOW, petView } from './pet-view.ts'

export function PetWindow() {
  const [carry, setCarry] = createSignal<PetDrag | null>(null)
  onMount(() => {
    void tauriListen<PetDrag>(PET_DRAG_EVENT, setCarry).catch(() => undefined)
  })
  const view = petView(PET_WINDOW_LABEL)
  const { placeBadge, trim } = petBadgeLayout(view, () => false)
  const side = createMemo(() => {
    const v = view()
    return v ? v.pack.size + PET_PAD * 2 : 0
  })
  const height = () => side() - trim()
  const move = async (point: PetPoint, release: boolean) => {
    const offset = trim()
    const drop = await tauriInvoke<PetDrop | null>('pet_window_resize', {
      width: side(),
      height: height(),
      placement: { kind: 'drag', x: point.x, y: point.y + offset, release },
    }).catch(() => null)
    if (!release) return
    if (drop?.relative) drop.relative.y -= Math.round(offset * drop.scale)
    const action: PetWindowAction = { type: 'drop', drop }
    void tauriEmitTo(MAIN_WINDOW, PET_ACTION_EVENT, action).catch(() => undefined)
  }
  // 图片固定在窗口底部。轮廓改变只收放顶部透明区域，保留保存的左下角。
  createEffect(() => {
    if (!side()) return
    const at = carry()
    if (at?.release) {
      setCarry(null)
      void move(at.screen, true)
      return
    }
    const placement = at
      ? {
          kind: 'perch',
          x: at.relative.x,
          y: at.relative.y + Math.round(trim() * window.devicePixelRatio),
        }
      : undefined
    void tauriInvoke('pet_window_resize', { width: side(), height: height(), placement }).catch(
      () => undefined,
    )
  })
  onMount(() => {
    void tauriListen<PetPoint>(PET_WINDOW_MOVED_EVENT, (at) => {
      if (!side()) return
      const anchor: PetAnchor = { left: at.x, bottom: at.y + height() }
      void tauriEmitTo(MAIN_WINDOW, PET_MOVED_EVENT, anchor).catch(() => undefined)
    }).catch(() => undefined)
  })

  return (
    <Show when={view()}>
      {(v) => (
        <PetFigure
          view={v()}
          perched={false}
          placeBadge={placeBadge}
          toggle={() =>
            void tauriEmitTo(PET_BOX_LABEL, PET_BOX_TOGGLE_EVENT, null).catch(() => undefined)
          }
          systemDrag={!v().pinned && !v().pack.states.perch}
          drag={(e, grab, release) =>
            void move({ x: e.screenX - grab.x, y: e.screenY - grab.y }, release)
          }
        />
      )}
    </Show>
  )
}
