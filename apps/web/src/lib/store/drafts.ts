/**
 * 输入框的草稿，按会话保存，刷新后恢复。操作另一台设备时与本机的草稿分开存放（`session.ts`）。
 *
 * 发出的消息在服务端接受之前保留一份：服务端拒绝时（会话已移除、附件不属于该会话等）内容放回原会话的草稿，
 * 并撤去会话流或队列中预先显示的那一条。输入框在指令发出时已清空，不放回时用户输入的内容只能重新输入。
 */

import type { Attachment } from '@qywork/core'
import { createSignal } from 'solid-js'
import { produce } from 'solid-js/store'
import { readSession, writeSession } from '../session.ts'
import { LOCAL_ID_PREFIX, setState } from './state.ts'

export interface ComposerDraft {
  text: string
  attachments: Attachment[]
}

const EMPTY: ComposerDraft = { text: '', attachments: [] }

const DRAFTS_KEY = 'qywork.drafts'

const [drafts, setDrafts] = createSignal<Record<string, ComposerDraft>>({})

/** 从记录恢复，由输入区挂载时调用。 */
export function restoreDrafts(): void {
  setDrafts(readSession<Record<string, ComposerDraft>>(DRAFTS_KEY) ?? {})
}

export function draftOf(conversationId: string | null): ComposerDraft {
  return drafts()[conversationId ?? ''] ?? EMPTY
}

export function updateDraft(
  conversationId: string | null,
  change: (draft: ComposerDraft) => ComposerDraft,
): void {
  if (!conversationId) return
  const all = drafts()
  const next = { ...all, [conversationId]: change(all[conversationId] ?? EMPTY) }
  setDrafts(next)
  writeSession(DRAFTS_KEY, next)
}

/** 保留的条数。拒绝回执紧随指令到达，较早的消息已被接受。 */
const SENT_MAX = 20

const sent = new Map<string, ComposerDraft & { conversationId: string }>()

/** 记录一条已发出的消息。 */
export function noteSent(requestId: string, conversationId: string, draft: ComposerDraft): void {
  sent.set(requestId, { ...draft, conversationId })
  if (sent.size > SENT_MAX) sent.delete(sent.keys().next().value!)
}

/** 消息被拒绝：放回草稿，排在此后输入的内容之前。 */
export function restoreRejected(requestId: string | undefined): void {
  const message = requestId === undefined ? undefined : sent.get(requestId)
  if (requestId === undefined || !message) return
  sent.delete(requestId)
  const { conversationId, text, attachments } = message
  updateDraft(conversationId, (draft) => ({
    text: [text, draft.text].filter(Boolean).join('\n\n'),
    attachments: [...attachments, ...draft.attachments],
  }))
  setState(
    produce((s) => {
      s.followUps = s.followUps.filter((f) => f.id !== requestId)
      const view = s.views[conversationId]
      const at = view?.transcript.findIndex((t) => t.id === LOCAL_ID_PREFIX + requestId) ?? -1
      if (!view || at < 0) return
      view.transcript.splice(at, 1)
      // 计时由这条消息开始。已有轮次在运行时消息进入队列，不会执行到此处。
      view.runStartedAt = null
    }),
  )
}
