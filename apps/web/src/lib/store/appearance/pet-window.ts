/**
 * 桌面宠物窗口的主窗口一侧：按偏好显示或关闭外壳的宠物窗口，把派生状态推送给宠物窗口与任务框窗口，
 * 处理它们回传的操作。
 *
 * 两个窗口都不连接服务、不推导状态，只显示这里推送的内容（理由见 `pet.ts` 文件头）。
 * 主窗口最小化或隐藏到托盘时，停靠的宠物随之隐藏，独立宠物继续显示。
 */

import type { PetPack } from '@qywork/core'
import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from 'solid-js'
import {
  PET_ACTION_EVENT,
  PET_BOX_LABEL,
  PET_MOVED_EVENT,
  PET_OPEN_EVENT,
  PET_PAD,
  PET_PERCH_EVENT,
  PET_READY_EVENT,
  PET_STATE_EVENT,
  PET_WINDOW_LABEL,
  type PetAnchor,
  type PetDrop,
  type PetPoint,
  type PetWindowAction,
  type PetWindowState,
} from '../../pet-protocol.ts'
import { isDesktopShell, tauriEmitTo, tauriInvoke, tauriListen } from '../shell.ts'
import { paintedPersonalization, personalAccent, theme } from '../theme.ts'
import {
  openPetEntry,
  petBadge,
  petBubble,
  petEntries,
  petMood,
  petPrefs,
  stopPetEntry,
} from './pet.ts'

const POSITION_KEY = 'qywork.pet.position'

/** 输入框边框在正文容器上，目标和队列所在的扩展层不参与定位。 */
function perchTarget(size: number, scale: number): PetPoint | null {
  const body = document.querySelector('#conversation-composer .composer-body')
  if (!body) return null
  const rect = body.getBoundingClientRect()
  if (!rect.width || !rect.height || getComputedStyle(body).visibility !== 'visible') return null
  const dpr = window.devicePixelRatio
  // 帧右侧约四分之一探出边角，手臂接触线距帧顶 94%。窗口留白不属于帧。
  return {
    x: Math.round(rect.right * dpr - (PET_PAD + size * 0.72) * scale),
    y: Math.round(rect.top * dpr - (PET_PAD + size * 0.94) * scale),
  }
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

/**
 * 开始同步。由入口在挂载后调用；不在桌面外壳中时不执行任何操作。
 * `active` 给出当前显示的宠物包与取图方式（`components/appearance/active-pet.ts`）。
 */
export function observePetWindow(
  active: () => { pack: PetPack; frameUrl: (name: string) => string },
): () => void {
  if (!isDesktopShell()) return () => {}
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
    const snapshot = (): PetWindowState => {
      const { pack, frameUrl } = active()
      const frames: Record<string, string> = {}
      for (const a of Object.values(pack.states)) for (const f of a.frames) frames[f] = frameUrl(f)
      const b = petBubble()
      const pref = theme()
      return {
        mood: petMood(),
        pinned: pinned(),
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
    // 最小化不一定触发页面的 visibilitychange，必须按主窗口的实际状态判断。
    const [hidden, setHidden] = createSignal(document.hidden)
    const [inTray, setInTray] = createSignal(false)
    const [minimized, setMinimized] = createSignal(false)
    const sync = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', sync)
    onCleanup(() => document.removeEventListener('visibilitychange', sync))
    void tauriListen<boolean>('pet://main-visible', (visible) => setInTray(!visible)).catch(
      () => undefined,
    )
    const syncMinimized = () => {
      if (!pinned()) return
      void tauriInvoke<boolean>('plugin:window|is_minimized')
        .then(setMinimized)
        .catch(() => undefined)
    }
    void tauriListen('tauri://resize', syncMinimized, 'main')
      .then(syncMinimized)
      .catch(() => undefined)
    const mainVisible = () => !hidden() && !inTray() && !minimized()
    const shown = createMemo(() => petPrefs().place === 'desktop' && (!pinned() || mainVisible()))
    const push = () => {
      if (!shown()) return
      const s = snapshot()
      for (const label of [PET_WINDOW_LABEL, PET_BOX_LABEL])
        void tauriEmitTo(label, PET_STATE_EVENT, s).catch(() => undefined)
    }

    // 主窗口刷新时宠物窗口可能已存在，恢复停靠时按该窗口的实际缩放比例定位。
    let petScale: number | null = null
    let last: PetPoint | null = null
    const display = async (visible: boolean) => {
      if (!visible) return tauriInvoke<void>('pet_window_hide')
      const at = position()
      await tauriInvoke('pet_window_show', at ? { left: at.left, bottom: at.bottom } : {})
      if (!at?.perched || !shown()) return
      const scale = await tauriInvoke<number>('plugin:window|scale_factor', {
        label: PET_WINDOW_LABEL,
      })
      if (petScale !== null || !shown()) return
      petScale = scale
      follow()
    }
    // 两个窗口异步创建，快速切换时须先完成创建再关闭。
    let pending = Promise.resolve()
    createEffect(
      on(shown, (visible) => {
        petScale = null
        last = null
        pending = pending.then(() => display(visible)).catch(() => undefined)
      }),
    )
    createEffect(() => {
      snapshot()
      push()
    })

    // 输入框按主窗口像素比换算，宠物尺寸与接触点按宠物所在屏幕换算。
    const drop = ({ left, bottom, relative, scale }: PetDrop) => {
      petScale = scale
      const { pack } = active()
      const at = mainVisible() && pack.states.perch && perchTarget(pack.size, scale)
      const radius = (pack.size / 2 + PET_PAD) * scale
      const near =
        relative &&
        at &&
        Math.abs(relative.x - at.x) <= radius &&
        Math.abs(relative.y - at.y) <= radius
      save(near ? { left, bottom, perched: true } : { left, bottom })
    }
    const follow = (force = false) => {
      if (!shown()) return
      const { pack } = active()
      const at =
        position()?.perched && pack.states.perch && petScale !== null
          ? perchTarget(pack.size, petScale)
          : null
      if (!force && at?.x === last?.x && at?.y === last?.y) return
      last = at
      void tauriEmitTo(PET_WINDOW_LABEL, PET_PERCH_EVENT, at).catch(() => undefined)
    }
    createEffect(() => {
      follow()
      if (!shown() || !position()?.perched || !active().pack.states.perch) return
      // 主区域始终存在，切换项目时只重建其下的输入区。只观察布局容器，不订阅会话内容。
      const main = document.querySelector('main.main')
      const layout = () => follow()
      const sizes = new ResizeObserver(layout)
      const classes = new MutationObserver(layout)
      const bind = () => {
        sizes.disconnect()
        classes.disconnect()
        for (const el of [
          main?.parentElement,
          main,
          main?.querySelector('.composer-wrap'),
          main?.querySelector('#conversation-composer .composer-body'),
        ]) {
          if (!el) continue
          sizes.observe(el)
          classes.observe(el, { attributeFilter: ['class', 'style'] })
        }
        layout()
      }
      const mounted = new MutationObserver(bind)
      if (main) mounted.observe(main, { childList: true })
      bind()
      const transition = (e: Event) => {
        if ((e.target as Element).id === 'conversation-composer') layout()
      }
      main?.addEventListener('transitionend', transition)
      window.addEventListener('resize', layout)
      onCleanup(() => {
        sizes.disconnect()
        classes.disconnect()
        mounted.disconnect()
        main?.removeEventListener('transitionend', transition)
        window.removeEventListener('resize', layout)
      })
    })
    // 只订阅主窗口，否则宠物和任务框的移动也会触发重新定位。
    void tauriListen(
      'tauri://move',
      () => {
        if (pinned()) follow(true)
      },
      'main',
    ).catch(() => undefined)

    void tauriListen<{ scaleFactor: number }>(
      'tauri://scale-change',
      ({ scaleFactor }) => {
        petScale = scaleFactor
        if (pinned()) follow()
      },
      PET_WINDOW_LABEL,
    ).catch(() => undefined)

    // 两个窗口加载完成时各请求一次完整状态：它们在主窗口首次推送之后才创建。
    void tauriListen(PET_READY_EVENT, () => {
      push()
      if (pinned()) follow(true)
    }).catch(() => undefined)
    void tauriListen<string>(PET_OPEN_EVENT, (id) => void openPetEntry(id)).catch(() => undefined)
    void tauriListen<PetWindowAction>(PET_ACTION_EVENT, (a) => {
      if (a.type === 'stop') return stopPetEntry(a.id)
      if (a.drop) {
        last = null
        drop(a.drop)
      } else follow(true)
    }).catch(() => undefined)
    void tauriListen<PetAnchor>(PET_MOVED_EVENT, (at) => {
      if (!pinned() && !active().pack.states.perch) save(at)
    }).catch(() => undefined)
    return dispose
  })
}
