/**
 * 公告：云端已发布的公告（服务端 `/api/cloud/announcements`），与官网顶栏的铃铛同一份数据、同一套规则。
 *
 * - 有公告时账号窗口头部显示铃铛；有未读公告时铃铛与侧栏的账号入口带圆点。
 *   没有公告、未配置云端或读取失败时铃铛不显示。
 * - 已读位置是一条公告的 id，保存在云端账号上（账号状态的 `announcementSeen`）：官网、本机界面与远程打开的界面读写同一个值。
 *   不要另存在 localStorage：三处各存一份时互不可见。列表中已读位置之前的各条为未读。
 * - 打开公告窗口时最新一条记为已读；更新后弹出的本版说明关闭时，该版本公告未读则记为已读。
 * - 有未读的要求弹窗（`popup`）的公告时，自动打开只列出这些公告的窗口，已读位置记到其中最新的一条（`popupUnreadAnnouncements`）。
 * - 每次与服务端的连接可用、窗口重新获得焦点时读取一次（`App.tsx`）。
 */

import type { Announcement } from '@qywork/core'
import { createEffect, createSignal, untrack } from 'solid-js'
import { client } from './client.ts'
import { cloudState, markAnnouncementSeen } from './cloud.ts'

const [list, setList] = createSignal<Announcement[]>([])
/** 公告窗口的内容：`all` 为全部公告（铃铛打开），数组为弹出的公告；窗口关闭时为 null。 */
const [open, setOpen] = createSignal<'all' | Announcement[] | null>(null)

export const announcements = list

export function announcementsOpen(): boolean {
  return open() !== null
}

/** 公告窗口列出的公告。 */
export function announcementsShown(): Announcement[] {
  const shown = open()
  return shown === 'all' ? list() : (shown ?? [])
}

/**
 * 未读的公告：列表（新者在前）中已读位置之前的各条；已读位置为 null 或不在列表中时全部未读。
 * 云端返回的已读位置总是已发布的公告：所读公告撤回或删除后为此前最新的一条，因此「不在列表中」只出现在从未读过或所读公告早于整个列表时。
 * 未登录或已读位置未取得（账号状态中缺省）时为空。不要把缺省与 null 同等对待：缺省表示服务端从未取得云端的值，
 * 同等对待时云端读取失败即显示圆点。
 */
function unread(): Announcement[] {
  const account = cloudState()
  if (account?.state !== 'signed_in' || account.announcementSeen === undefined) return []
  const items = list()
  const at = items.findIndex((a) => a.id === account.announcementSeen)
  return at < 0 ? items : items.slice(0, at)
}

export function announcementsUnread(): boolean {
  return unread().length > 0
}

/** 读取公告列表。失败时保留上一次的结果：铃铛的有无不随一次网络失败变化。 */
export async function loadAnnouncements(): Promise<void> {
  try {
    setList(await client.api<Announcement[]>('/api/cloud/announcements'))
  } catch {
    // 读取失败的终态是保留原列表（启动时为空，铃铛不显示），下次连接可用时再读取。
  }
}

/**
 * 已读位置记到该条：该条未读，或已读位置未取得时写入。已读的公告不写入：写入较早的一条会使其后已读的公告重新显示为未读
 * （云端同样拒绝后退，此处不写入使本地状态不先后退）。
 */
function markSeen(a: Announcement | undefined): void {
  const account = cloudState()
  if (!a || account?.state !== 'signed_in') return
  if (account.announcementSeen === undefined || unread().includes(a))
    void markAnnouncementSeen(a.id).catch(() => {})
}

/** 打开公告窗口，列出全部公告，最新一条记为已读。 */
export function openAnnouncements(): void {
  setOpen('all')
  markSeen(list()[0])
}

/** 本版说明弹窗关闭时调用：本版说明即该版本的版本公告，它未读时记为已读。 */
export function markReleaseNotesSeen(version: string): void {
  markSeen(list().find((a) => a.kind === 'release' && a.version === version))
}

export function closeAnnouncements(): void {
  setOpen(null)
}

/**
 * 有未读的要求弹窗的公告时，打开只列出这些公告的窗口，已读位置记到其中最新的一条：同一批不再弹出，其后未读的普通公告仍为未读。
 * 公告列表与账号状态分别读取、先后不定，因此以响应式计算判定，不要改为在 `loadAnnouncements` 之后判定一次：
 * 账号状态晚于列表取得时不会弹出。在组件中调用一次（`App.tsx`）：计算须创建在响应式根内。
 */
export function popupUnreadAnnouncements(): void {
  createEffect(() => {
    const urgent = unread().filter((a) => a.popup)
    if (urgent.length === 0) return
    untrack(() => {
      setOpen(urgent)
      markSeen(urgent[0])
    })
  })
}
