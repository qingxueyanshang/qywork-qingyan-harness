/**
 * 客服对话（服务端 `/api/cloud/support*`）。对话不在本地保存：「联系客服」弹窗打开时与收到 `support.changed` 时重新读取。
 *
 * - 未读数取自账号状态的 `supportUnread`（云端 `/v1/me`），侧栏账号入口与账号窗口的客服图标据此显示圆点。
 * - 弹窗打开期间取得的客服新回复即记为已读：用户正在查看这段对话。
 * - 云端推送经隧道到达本机服务，再以 `support.changed` 发给各屏幕（`events/global.ts`），不轮询。
 */

import type { SupportAttachment, SupportMessage } from '@qywork/core'
import { batch, createSignal } from 'solid-js'
import { ApiError } from '../client.ts'
import { cloudState, markSupportRead, refreshCloudState } from './cloud.ts'
import { interfaceClient as client } from './devices.ts'
import { isDesktopShell, tauriInvoke } from './shell.ts'

/** 每条消息的附件个数与合计大小上限，与云端相同；超出时云端拒绝并返回原因。 */
export const SUPPORT_FILES_MAX = 20
export const SUPPORT_BYTES_MAX = 200 * 1024 * 1024

/** `null` 表示尚未读取。 */
const [messages, setMessages] = createSignal<SupportMessage[] | null>(null)
const [open, setOpen] = createSignal(false)
const [sending, setSending] = createSignal<{ body: string; files: readonly File[] }>()
export const supportSending = sending

export const supportMessages = messages
export const supportOpen = open

/** 有未读的客服回复。 */
export function supportUnread(): boolean {
  const s = cloudState()
  return s?.state === 'signed_in' && s.supportUnread > 0
}

export function openSupport(): void {
  setOpen(true)
}

export function closeSupport(): void {
  setOpen(false)
}

/** 读取对话；弹窗打开且有未读的回复时记为已读。失败时抛出，列表保留上一次的结果。 */
export async function loadSupport(): Promise<void> {
  const before = messages()
  const list = await client.api<SupportMessage[]>('/api/cloud/support')
  // 推送可能先于发送回执到达，发送期间的快照在回执后重新读取。
  if (sending()) {
    refreshAfterSend = true
    return
  }
  if (messages() !== before) return
  setMessages(list)
  const last = list.at(-1)
  if (open() && last && supportUnread()) await markSupportRead(last.id).catch(() => {})
}

let refreshAfterSend = false

/** 发送中的消息在窗口重新打开时仍可见。回执与临时气泡在同一帧交替。 */
export async function sendSupport(body: string, files: readonly File[]): Promise<void> {
  setSending({ body, files })
  try {
    const sent = await postSupport(body, files)
    batch(() => {
      setMessages((list) => (list?.some((m) => m.id === sent.id) ? list : [...(list ?? []), sent]))
      setSending(undefined)
    })
  } finally {
    setSending(undefined)
    if (refreshAfterSend) {
      refreshAfterSend = false
      if (open()) void loadSupport().catch(() => {})
    }
  }
}

async function postSupport(body: string, files: readonly File[]): Promise<SupportMessage> {
  const form = new FormData()
  form.set('body', body)
  for (const f of files) form.append('files', f)
  const path = '/api/cloud/support'
  // 不经 `client.api`：它为带请求体的请求设置 JSON 类型，multipart 的分隔符随之丢失。
  const res = await client.raw(path, { method: 'POST', body: form })
  if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
  return res.json() as Promise<SupportMessage>
}

/** 桌面端先选择位置，再由外壳从本机服务接收附件。取消时不请求文件。 */
export async function downloadSupportFile(a: SupportAttachment): Promise<string | null> {
  if (isDesktopShell()) {
    const saved = await tauriInvoke<string | null>('save_support_file', {
      id: a.id,
      fileName: a.name,
      size: a.size,
    })
    return saved ? `已保存至 ${saved}` : null
  }

  // 浏览器的保存窗口必须在点击事件内打开，不能等到网络请求返回后再调用。
  const browser = window as Window & {
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
  }
  let handle: FileSystemFileHandle | undefined
  if (browser.showSaveFilePicker) {
    try {
      handle = await browser.showSaveFilePicker({ suggestedName: a.name })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return null
      throw error
    }
  }
  const path = `/api/cloud/support/files/${encodeURIComponent(a.id)}`
  const res = await client.raw(path)
  if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ''))
  const blob = await res.blob()
  if (blob.size !== a.size) throw new Error('附件大小与消息记录不符')
  if (handle) {
    await blob.stream().pipeTo(await handle.createWritable())
    return `已保存 ${handle.name}`
  }
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = a.name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return '已开始下载'
}

/** 地址含本机服务令牌，只用于本界面的图片预览，不用作下载链接。 */
export function supportFileUrl(id: string): string {
  return client.assetUrl(`/api/cloud/support/files/${encodeURIComponent(id)}`)
}

/**
 * 云端推送客服对话有变化：重新读取未读数；弹窗打开时再重新读取对话。须先取得未读数：
 * `loadSupport` 按它判断是否记为已读，并行读取时按旧的未读数判断，弹窗中已显示的回复仍带圆点。
 */
export async function supportChanged(): Promise<void> {
  await refreshCloudState().catch(() => {})
  if (open()) await loadSupport().catch(() => {})
}
