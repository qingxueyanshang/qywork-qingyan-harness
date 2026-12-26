/** 停靠的宠物与任务列表属于输入框，继承同一层的显隐、过渡和指针范围。 */
import { createMemo, onCleanup, onMount, Show } from 'solid-js'
import { PET_PAD, type PetPoint, perchOffset } from '../../lib/pet-protocol.ts'
import { type observePetWindow, openPetEntry, stopPetEntry } from '../../lib/store/index.ts'
import { BOX_W, PetBoxContent, petMenu } from './PetBox.tsx'
import { PetFigure } from './PetFigure.tsx'
import { petBadgeLayout } from './pet-badge.ts'

/** 只在右侧空间不足时向内收，避免宠物或任务框撑出主窗口的横向滚动条。 */
function fitDock(dock: HTMLElement) {
  onMount(() => {
    const body = dock.parentElement!
    const main = body.closest('main')
    const fit = () => {
      const right = body.getBoundingClientRect().right
      const width = dock.offsetWidth
      const left = right - perchOffset(width - PET_PAD * 2).x
      const shift = Math.min(0, Math.floor(window.innerWidth - left - width))
      const mainRight = main?.getBoundingClientRect().right ?? window.innerWidth
      dock.style.marginLeft = `${shift}px`
      dock.classList.toggle('align-end', left + shift + 8 + BOX_W > mainRight)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(dock)
    observer.observe(main ?? body)
    observer.observe(document.documentElement)
    onCleanup(() => observer.disconnect())
  })
}

export function ComposerPet(props: { pet: ReturnType<typeof observePetWindow> }) {
  const pet = props.pet
  const view = pet.view
  const menu = petMenu(view, (id) => {
    if (id) void openPetEntry(id)
  })
  const { placeBadge, trim } = petBadgeLayout(view, () => !pet.drag())
  const size = createMemo(() => view()?.pack.size ?? 0)
  const offset = () => perchOffset(size())
  let start: DOMRect
  const drag = (e: PointerEvent, grab: PetPoint, release: boolean) => {
    if (!pet.drag()) {
      menu.close()
      start = (e.currentTarget as HTMLElement).getBoundingClientRect()
    }
    pet.setDrag({
      relative: {
        x: Math.round((e.clientX - grab.x) * window.devicePixelRatio),
        y: Math.round((e.clientY - grab.y) * window.devicePixelRatio),
      },
      screen: { x: e.screenX - grab.x, y: e.screenY - grab.y },
      release,
    })
  }
  // 独立窗口加载期间仍由原节点随指针移动。
  const preview = () => {
    const at = pet.drag()
    if (!at || pet.ready()) return ''
    const x = at.relative.x / window.devicePixelRatio - start.left
    const y = at.relative.y / window.devicePixelRatio - start.top
    return `translate(${x}px, ${y}px)`
  }
  const cancel = () => pet.setDrag(null)
  onCleanup(cancel)

  return (
    <Show when={view()}>
      {(v) => (
        <div
          class="petw-dock"
          ref={fitDock}
          style={{
            left: `calc(100% + 1px - ${offset().x}px)`,
            top: `${-1 - offset().y}px`,
            width: `${size() + PET_PAD * 2}px`,
            '--pet-height': `${size() + PET_PAD + (pet.drag() ? PET_PAD : 0)}px`,
            '--pet-trim': `${trim()}px`,
          }}
        >
          <div
            class="petw-grab"
            style={{ opacity: pet.drag() && pet.ready() ? 0 : 1, transform: preview() }}
          >
            <PetFigure
              view={v()}
              perched={!pet.drag()}
              placeBadge={placeBadge}
              toggle={menu.toggle}
              drag={drag}
              cancel={cancel}
            />
          </div>
          <Show when={!pet.drag() && menu.wanted()}>
            {(box) => (
              <div
                class="petw-inline-box"
                style={{ width: `${BOX_W}px`, height: `${box().height}px` }}
              >
                <PetBoxContent view={v()} box={box()} open={menu.open} stop={stopPetEntry} />
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
