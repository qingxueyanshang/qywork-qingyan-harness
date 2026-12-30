import { createEffect, onCleanup, Show } from 'solid-js'
import { browserViewBounds } from '../../lib/browser.ts'
import { canSaveHere, saveProduct } from '../../lib/files/save.ts'
import {
  absPath,
  explainApiError,
  revealFile,
  revealWorkspace,
  setState,
  workspace,
} from '../../lib/store/index.ts'
import type { FileNode } from './FileTree.tsx'

/**
 * 右键菜单。**独立的浮层，不复用项目行菜单的选择器**（B8）：
 * 两个浮层共用同一条样式规则时，删除其中一个会使另一个的定位、边框与投影一并丢失。
 *
 * 位置固定在指针处（`position: fixed`），并向内收缩，避免靠近窗口右下边缘时被裁切。
 *
 * 只列出**实际可用**的项，不提供剪切 / 复制 / 粘贴：文件级剪贴板
 * 需要一套待粘贴条目的状态，没有该状态时这三项点击后没有任何效果（B5）。
 * 本机桌面项目可在资源管理器中定位；其余入口将文件另存到控制端。
 */
export function TreeMenu(props: {
  node: FileNode
  x: number
  y: number
  onClose: () => void
  onError: (message: string) => void
  onRename: () => void
  onDelete: () => void
}) {
  createEffect(() => {
    /*
     * 只在点击菜单**外部**时关闭。
     *
     * 不能无条件关闭：`pointerdown` 先于 `click` 触发，菜单项的 click 尚未执行时，
     * 菜单就已从 DOM 中移除，导致所有菜单项都无法点击。
     */
    const onDown = (e: Event) => {
      if (!(e.target as HTMLElement | null)?.closest?.('.tree-menu')) props.onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose()
    }
    window.addEventListener('pointerdown', onDown)
    // 原生网页不向主界面派发指针事件，点击网页时主界面失去焦点。
    window.addEventListener('blur', props.onClose)
    window.addEventListener('keydown', onKey)
    onCleanup(() => {
      window.removeEventListener('blur', props.onClose)
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    })
  })

  const abs = () => absPath(props.node.path)
  const run = (fn: () => void) => {
    fn()
    props.onClose()
  }

  // 原生网页可能晚于菜单显示。按菜单实测尺寸与当前网页边界定位，不移动网页。
  let el!: HTMLDivElement
  createEffect(() => {
    const box = el.getBoundingClientRect()
    const view = browserViewBounds()
    const y = Math.max(8, Math.min(props.y - 4, window.innerHeight - box.height - 8))
    const right =
      view && y < view.bottom && y + box.height > view.top ? view.left : window.innerWidth
    el.style.left = `${Math.max(8, Math.min(props.x - 4, right - box.width - 8))}px`
    el.style.top = `${y}px`
  })

  return (
    <div class="tree-menu" role="menu" ref={el}>
      <Show when={canSaveHere() && props.node.kind === 'file'}>
        <button
          class="tree-menu-item"
          type="button"
          role="menuitem"
          onClick={() =>
            run(() => {
              const owner = workspace()?.id
              void saveProduct(props.node).catch((error) => {
                if (owner === workspace()?.id)
                  setState('notice', {
                    message: explainApiError(error, '保存失败'),
                    reason: 'file_save_failed',
                  })
              })
            })
          }
        >
          另存为
        </button>
      </Show>
      <Show when={!canSaveHere()}>
        <button
          class="tree-menu-item"
          type="button"
          role="menuitem"
          onClick={() =>
            run(() => {
              // 文件必须保留完整路径交给系统选中；目录则打开自身。
              const reveal = props.node.kind === 'dir' ? revealWorkspace : revealFile
              void reveal(abs()).catch((err) =>
                props.onError(err instanceof Error ? err.message : String(err)),
              )
            })
          }
        >
          在资源管理器中显示
        </button>
      </Show>
      <button
        class="tree-menu-item"
        type="button"
        role="menuitem"
        onClick={() => run(() => void navigator.clipboard?.writeText(abs()))}
      >
        复制路径
      </button>
      <button
        class="tree-menu-item"
        type="button"
        role="menuitem"
        onClick={() => run(() => void navigator.clipboard?.writeText(props.node.path))}
      >
        复制相对路径
      </button>
      <div class="tree-menu-sep" />
      <button
        class="tree-menu-item"
        type="button"
        role="menuitem"
        onClick={() => run(props.onRename)}
      >
        重命名
      </button>
      <button
        class="tree-menu-item danger"
        type="button"
        role="menuitem"
        onClick={() => run(props.onDelete)}
      >
        删除
      </button>
    </div>
  )
}
