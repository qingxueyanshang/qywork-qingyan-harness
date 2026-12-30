/**
 * 公告与官网共用云端账号的已读位置。铃铛按发布时间显示圆点，自动弹窗按本次开启时间判断。
 * 两个时间都取自云端，不依赖已展示的公告是否仍在列表中。
 */

import type { Announcement } from '@qywork/core'
import { createEffect, createSignal, untrack } from 'solid-js'
import { cloudState, markAnnouncementSeen } from './cloud.ts'
import { awaitingDevice, interfaceClient as client } from './devices.ts'

const [list, setList] = createSignal<Announcement[]>([])
/** 铃铛打开时列出全部公告，自动弹出时只列出对应的弹窗。 */
const [open, setOpen] = createSignal<'all' | Announcement[] | null>(null)

export const announcements = list

export function announcementsOpen(): boolean {
  return open() !== null
}

export function announcementsShown(): Announcement[] {
  const shown = open()
  return shown === 'all' ? list() : (shown ?? [])
}

/** 未登录或尚未取得已读位置时不判定未读；null 表示确实没有已读记录。 */
function readPosition() {
  const account = cloudState()
  return account?.state === 'signed_in' ? account.announcementRead : undefined
}

export function announcementsUnread(): boolean {
  const read = readPosition()
  const latest = list()[0]
  return read !== undefined && !!latest && latest.publishedAt > (read?.publishedAt ?? '')
}

/** 读取失败时保留上一次的结果；较早发出的请求不能覆盖后续变更。 */
let request = 0
export async function loadAnnouncements(): Promise<void> {
  if (awaitingDevice()) return
  const current = ++request
  try {
    const items = await client.api<Announcement[]>('/api/cloud/announcements')
    if (current === request) setList(items)
  } catch {
    // 下次连接可用或收到公告变化时重新读取。
  }
}

/** 列表按发布时间倒序排列，最后开启弹窗的公告不一定排在首位。 */
function markSeen(items: Announcement[]): void {
  const latest = items[0]
  if (!latest) return
  let popupAt: string | null = null
  for (const a of items) {
    if (a.popupAt && (!popupAt || a.popupAt > popupAt)) popupAt = a.popupAt
  }
  void markAnnouncementSeen(latest, popupAt).catch(() => {})
}

export function openAnnouncements(): void {
  setOpen('all')
  markSeen(list())
}

/** 本版说明只确认阅读了该版本，不代替后台开启的弹窗。 */
export function markReleaseNotesSeen(version: string): void {
  const release = list().find((a) => a.kind === 'release' && a.version === version)
  if (release) void markAnnouncementSeen(release, null).catch(() => {})
}

export function closeAnnouncements(): void {
  setOpen(null)
}

/** 账号状态与公告列表分别读取，任一到达时都要判断是否有未展示的弹窗。 */
export function popupUnreadAnnouncements(): void {
  createEffect(() => {
    const read = readPosition()
    const items = list()
    const urgent = items.filter(
      (a) => read !== undefined && a.popupAt && a.popupAt > (read?.popupAt ?? ''),
    )
    untrack(() => {
      const shown = open()
      if (urgent.length) {
        setOpen(urgent)
        markSeen(urgent)
      } else if (Array.isArray(shown)) {
        const active = items.filter(
          (a) => a.popupAt && shown.some((s) => s.id === a.id && s.popupAt === a.popupAt),
        )
        setOpen(read !== undefined && active.length ? active : null)
      }
    })
  })
}
