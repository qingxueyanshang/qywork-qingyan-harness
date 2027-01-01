/** 网页与手机共用的会话区宠物。位置只在本页保存，不创建系统窗口。 */
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { closeOnBack } from '../../lib/back-stack.ts'
import { PET_PAD, type PetPoint } from '../../lib/pet-protocol.ts'
import { openPetEntry, petPack, petSnapshot, stopPetEntry } from '../../lib/store/index.ts'
import { appPetSource } from './active-pet.ts'
import { appPetLayout, readPetPoint, savePetPoint } from './app-pet-layout.ts'
import { BOX_W, PetBoxContent, petMenu } from './PetBox.tsx'
import { PetFigure } from './PetFigure.tsx'
import { petBadgeLayout } from './pet-badge.ts'

export function AppPet() {
  let layer!: HTMLDivElement
  const [point, setPoint] = createSignal(readPetPoint())
  const [dragging, setDragging] = createSignal<PetPoint | null>(null)
  const docked = () => !point() && !dragging()
  const perched = () => docked() && !!petPack()?.pack.states.perch
  const source = appPetSource(perched)
  const view = createMemo(() => {
    const pet = source()
    return pet && petSnapshot(pet, perched())
  })
  const width = () => (view()?.pack.size ?? 0) + 2 * PET_PAD
  // 停靠时宠物占据输入区右侧，让状态条按宠物宽度避让；隐藏或拖离后恢复。
  createEffect(() => {
    const host = layer?.parentElement
    if (!host) return
    host.style.setProperty('--pet-dock-width', docked() && view() ? `${width()}px` : '0px')
    onCleanup(() => host.style.removeProperty('--pet-dock-width'))
  })
  const { trim, placeBadge } = petBadgeLayout(view, perched)
  const layout = appPetLayout(
    () => layer,
    width,
    trim,
    () => !!view()?.pack.states.perch,
  )
  const menu = petMenu(
    view,
    (id) => {
      if (id) void openPetEntry(id)
    },
    layout.mobile,
  )
  const at = createMemo(() => dragging() ?? layout.locate(point()))
  const box = createMemo(() => {
    const wanted = menu.wanted()
    if (dragging() || !wanted) return null
    return { ...layout.popup(at(), BOX_W, wanted.height), wanted }
  })
  closeOnBack(() => menu.wanted()?.kind === 'menu', menu.close)
  createEffect(() => {
    if (menu.wanted()?.kind !== 'menu') return
    const outside = (e: PointerEvent) => {
      if (!layer.contains(e.target as Node)) menu.close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') menu.close()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', onKey)
    onCleanup(() => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', onKey)
    })
  })
  const cancel = () => setDragging(null)
  const drag = (e: PointerEvent, grab: PetPoint, release: boolean) => {
    if (!dragging()) menu.close()
    const pos = layout.move(e.clientX - grab.x, e.clientY - grab.y)
    if (!release) return setDragging(pos)
    const next = layout.drop(pos)
    setPoint(next)
    setDragging(null)
    savePetPoint(next)
  }
  return (
    <div class="petw-layer" ref={layer}>
      <Show when={view()}>
        {(v) => (
          <div
            class="petw-dock"
            classList={{ perched: perched(), dragging: !!dragging() }}
            style={{
              transform: `translate(${at().x}px, ${at().y}px)`,
              width: `${width()}px`,
              '--pet-height': `${width() - PET_PAD}px`,
              '--pet-trim': `${trim()}px`,
            }}
          >
            <div class="petw-grab">
              <PetFigure
                view={v()}
                inline
                perched={perched()}
                placeBadge={placeBadge}
                toggle={menu.toggle}
                drag={drag}
                cancel={cancel}
              />
            </div>
          </div>
        )}
      </Show>
      <Show when={box()}>
        {(b) => (
          <div
            class="petw-app-box"
            classList={{ mobile: layout.mobile() }}
            style={{
              left: `${b().x}px`,
              top: `${b().y}px`,
              width: `${b().width}px`,
              height: `${b().height}px`,
            }}
          >
            <PetBoxContent view={view()} box={b().wanted} open={menu.open} stop={stopPetEntry} />
          </div>
        )}
      </Show>
    </div>
  )
}
