/**
 * 主窗口持有宠物位置与状态。停靠时由输入框显示，独立或拖出时才交给桌面窗口。
 * 输入框的显隐、移动和缩放不改变保存的位置，也不控制桌面窗口的生命周期。
 */

import type { PetPack } from '@qywork/core'
import { batch, createEffect, createMemo, createRoot, createSignal, on } from 'solid-js'
import {
  PET_ACTION_EVENT,
  PET_BOX_LABEL,
  PET_DRAG_EVENT,
  PET_MOVED_EVENT,
  PET_OPEN_EVENT,
  PET_PAD,
  PET_READY_EVENT,
  PET_STATE_EVENT,
  PET_WINDOW_LABEL,
  type PetAnchor,
  type PetDrag,
  type PetDrop,
  type PetWindowAction,
  type PetWindowState,
  perchOffset,
} from '../../pet-protocol.ts'
import { tauriEmitTo, tauriInvoke, tauriListen } from '../shell.ts'
import { paintedPersonalization, personalAccent, theme } from '../theme.ts'
import {
  openPetEntry,
  petBadge,
  petBubble,
  petEntries,
  petMood,
  petPack,
  petPrefs,
  stopPetEntry,
} from './pet.ts'

const POSITION_KEY = 'qywork.pet.position'

/** 仅在松手时比较两侧的物理坐标。输入框边框不包括目标与队列。 */
function nearComposer(size: number, { relative, scale }: PetDrop): boolean {
  const body = document.querySelector('#conversation-composer .composer-body')
  if (!relative || !body || getComputedStyle(body).visibility !== 'visible') return false
  const rect = body.getBoundingClientRect()
  if (!rect.width || !rect.height) return false
  const offset = perchOffset(size)
  // 接触点不在画布中心。按右侧与下方的实际余量分别判断，不能把整个半身当作停靠距离。
  const side = size + 2 * PET_PAD
  const dx = relative.x + offset.x * scale - rect.right * window.devicePixelRatio
  const dy = relative.y + offset.y * scale - rect.top * window.devicePixelRatio
  return Math.abs(dx) <= (side - offset.x) * scale && Math.abs(dy) <= (side - offset.y) * scale
}

function savedPosition(): PetAnchor | null {
  try {
    const v = JSON.parse(localStorage.getItem(POSITION_KEY) ?? 'null') as {
      left?: unknown
      bottom?: unknown
      perched?: unknown
    } | null
    return typeof v?.left === 'number' && typeof v.bottom === 'number'
      ? { left: v.left, bottom: v.bottom, ...(v.perched === true ? { perched: true } : {}) }
      : null
  } catch {
    return null
  }
}

/** 应用内与桌面窗口从当前连接取得同一份任务状态。 */
export function petSnapshot(
  { pack, frameUrl }: { pack: PetPack; frameUrl: (name: string) => string },
  pinned: boolean,
): PetWindowState {
  const frames: Record<string, string> = {}
  for (const a of Object.values(pack.states)) for (const f of a.frames) frames[f] = frameUrl(f)
  const b = petBubble()
  const pref = theme()
  return {
    mood: petMood(),
    pinned,
    badge: petBadge(),
    bubble: b ? { conversationId: b.conversationId, title: b.title, outcome: b.outcome } : null,
    entries: petEntries(),
    pack,
    frames,
    dark:
      pref === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : pref === 'dark',
    accent: personalAccent(paintedPersonalization()?.personalization ?? null),
  }
}

/** 仅由桌面端主窗口创建。两个桌面窗口只接收快照，不建立服务连接。 */
export function observePetWindow(
  active: () => { pack: PetPack; frameUrl: (name: string) => string },
) {
  return createRoot((dispose) => {
    const [position, setPosition] = createSignal(savedPosition())
    const pinned = createMemo(() => position()?.perched === true)
    const save = (at: PetAnchor) => {
      setPosition(at)
      try {
        localStorage.setItem(POSITION_KEY, JSON.stringify(at))
      } catch {
        // 保存失败只影响下次显示的位置。
      }
    }
    const snapshot = createMemo(() => petSnapshot(active(), pinned()))
    const docked = createMemo(() => pinned() && !!active().pack.states.perch)
    // 无论浮动还是停靠，都等设备确认选择后再显示。
    const enabled = () => petPrefs().place === 'desktop' && petPack() !== undefined
    const [drag, setDrag] = createSignal<PetDrag | null>(null)
    const [ready, setReady] = createSignal(false)
    const floating = createMemo(() => enabled() && (!docked() || !!drag()))
    const push = (label: string) => {
      void tauriEmitTo(label, PET_STATE_EVENT, snapshot()).catch(() => undefined)
    }
    let pending = Promise.resolve()
    createEffect(
      on(floating, (show) => {
        setReady(false)
        pending = pending
          .then(() => {
            if (!show) return tauriInvoke<void>('pet_window_hide')
            const at = position()
            const pointer = drag()?.screen
            const anchor = pointer
              ? { left: pointer.x, bottom: pointer.y + active().pack.size + PET_PAD * 2 }
              : at
                ? { left: at.left, bottom: at.bottom }
                : {}
            return tauriInvoke<void>('pet_window_show', anchor)
          })
          .catch(() => {
            setDrag(null)
          })
      }),
    )
    createEffect(() => {
      if (!floating()) return
      push(PET_WINDOW_LABEL)
      push(PET_BOX_LABEL)
    })
    // 窗口异步创建期间只保留最后的指针位置，包括已松手的落点。
    createEffect(() => {
      const at = drag()
      if (ready() && at)
        void tauriEmitTo(PET_WINDOW_LABEL, PET_DRAG_EVENT, at).catch(() => setDrag(null))
    })
    void tauriListen<string>(PET_READY_EVENT, (label) => {
      if (!floating() || (label !== PET_WINDOW_LABEL && label !== PET_BOX_LABEL)) return
      push(label)
      if (label === PET_WINDOW_LABEL) setReady(true)
    }).catch(() => undefined)
    // 收到托盘隐藏通知时，未松手的拖动不应将宠物留在桌面。
    void tauriListen<boolean>('pet://main-visible', (visible) => {
      if (!visible) setDrag(null)
    }).catch(() => undefined)
    void tauriListen<string>(PET_OPEN_EVENT, (id) => void openPetEntry(id)).catch(() => undefined)
    void tauriListen<PetWindowAction>(PET_ACTION_EVENT, (a) => {
      if (a.type === 'stop') return stopPetEntry(a.id)
      const drop = a.drop
      batch(() => {
        setDrag(null)
        if (!drop) return
        const { left, bottom } = drop
        const { pack } = active()
        const near = pack.states.perch && nearComposer(pack.size, drop)
        save(near ? { left, bottom, perched: true } : { left, bottom })
      })
    }).catch(() => undefined)
    void tauriListen<PetAnchor>(PET_MOVED_EVENT, (at) => {
      if (!pinned() && !active().pack.states.perch) save(at)
    }).catch(() => undefined)
    return {
      dispose,
      view: () => (enabled() && docked() ? snapshot() : null),
      drag,
      setDrag,
      ready,
    }
  })
}
