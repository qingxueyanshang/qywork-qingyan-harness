import type { Announcement } from '@qywork/core'
import { For, onCleanup, onMount } from 'solid-js'
import { closeOnBack } from '../lib/back-stack.ts'
import { renderMarkdown } from '../lib/markdown.ts'
import { announcementsShown, closeAnnouncements } from '../lib/store/announcements.ts'
import { holdOverlay } from '../lib/store/index.ts'

const KIND_NAME: Record<Announcement['kind'], string> = { release: '版本更新', notice: '通知' }

/**
 * 发布日期 `YYYY-MM-DD`，按北京时间，与云端后台的发布时间、官网公告取同一日期。
 * 不要截取 `publishedAt` 的前 10 位：它是 UTC 时刻，北京时间 0 点到 8 点发布的公告会显示为前一天。
 */
export function publishedDate(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 10)
}

/**
 * 公告窗口（`lib/store/announcements.ts`），内容与官网顶栏的公告相同：铃铛打开时列出全部公告，自动弹出时只列出本次开启后尚未展示的弹窗公告。
 * 尺寸固定（CLAUDE.md B9），列表在框内滚动。
 * 正文按 Markdown 子集渲染，单个换行显示为换行；其中的链接由根节点的 `openLink` 在右侧面板打开。
 */
export default function AnnouncementsDialog() {
  holdOverlay(() => true)
  closeOnBack(
    () => true,
    () => closeAnnouncements(),
  )
  let dialog!: HTMLDialogElement

  // 打开后焦点放在窗口本身：`showModal` 把焦点交给第一个可聚焦的子元素，Chromium 中可滚动的列表可聚焦，
  // 列表随即显示浏览器默认的焦点框。
  onMount(() => {
    dialog.showModal()
    dialog.focus()
  })
  onCleanup(() => dialog.close())

  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      class="announcements-dialog"
      aria-label="公告"
      onCancel={(e) => {
        e.preventDefault()
        closeAnnouncements()
      }}
      onKeyDown={(e) => {
        // Escape 只关闭本窗口，不关闭下层的窗口。
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <h2 class="confirm-title">公告</h2>
      <div class="announcements-list">
        <For each={announcementsShown()}>
          {(a) => (
            <article class="announcements-item">
              <div class="announcements-meta">
                {KIND_NAME[a.kind]} · {publishedDate(a.publishedAt)}
              </div>
              <h3 class="announcements-title">{a.title}</h3>
              <div class="markdown" innerHTML={renderMarkdown(a.body, undefined, true)} />
            </article>
          )}
        </For>
      </div>
      <div class="confirm-actions">
        <button class="btn-primary" type="button" onClick={closeAnnouncements}>
          关闭
        </button>
      </div>
    </dialog>
  )
}
