/**
 * 创作广场全局轻量通知（右下角）：挂载于根视图，关闭广场弹窗或后台上传/安装完成后仍可送达。
 */

import { For, Show } from 'solid-js'
import { browserViewBounds } from '../../lib/browser.ts'
import { dismissSquareNotice, squareNotices } from '../../lib/store/square.ts'
import { holdOverlay, panelMaximized, sidebarCollapsed } from '../../lib/store/ui.ts'
import { IconX } from '../Icons.tsx'

export function SquareNotices() {
  const visible = () => squareNotices().length > 0
  // 放大面板且侧栏收起时，网页可占满窗口宽度。
  holdOverlay(() => visible() && panelMaximized() && sidebarCollapsed())
  const available = () => {
    const view = browserViewBounds()
    return view ? `${view.left}px` : undefined
  }
  return (
    <Show when={visible()}>
      <output
        class="square-toast-stack"
        style={{ '--notice-space': available() }}
        aria-live="polite"
      >
        <For each={squareNotices()}>
          {(notice) => (
            <div class={`square-toast ${notice.tone}`}>
              <span class="square-toast-dot" aria-hidden="true" />
              <div class="square-toast-body">
                <span class="square-toast-title">{notice.title}</span>
                <Show when={notice.detail}>
                  {(d) => <span class="square-toast-detail">{d()}</span>}
                </Show>
                <Show when={notice.actionLabel && notice.onAction}>
                  <div class="square-toast-actions">
                    <button
                      type="button"
                      class="square-toast-action"
                      onClick={() => {
                        dismissSquareNotice(notice.id)
                        notice.onAction?.()
                      }}
                    >
                      {notice.actionLabel}
                    </button>
                  </div>
                </Show>
              </div>
              <button
                type="button"
                class="icon-btn square-toast-close"
                aria-label="关闭通知"
                onClick={() => dismissSquareNotice(notice.id)}
              >
                <IconX size={13} />
              </button>
            </div>
          )}
        </For>
      </output>
    </Show>
  )
}
