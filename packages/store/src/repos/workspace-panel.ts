/**
 * 右侧面板中各客户端共享的页签与最近查看的文件（`conversations.panel_tabs` / `conversations.viewing`），按会话记录。
 *
 * - 页签清单整列读写：页签数通常为个位数；bun:sqlite 同步执行，同一进程内的读改写不会交错。
 * - 同一 id 只有一页（id 由类型与对象确定，见 `sharedPanelTabId`），再次打开同一对象不新增。
 * - 关闭画布或文件页签时，该文件若是最近查看的文件则一并清空：页签已关闭，「这个画布」不再指它。
 */

import type { SharedPanelTab } from '@qywork/core'
import type { Store } from '../db.ts'

/** 落盘的页签：`SharedPanelTab` 去掉归属，工作区与会话由所在的行确定。 */
export type StoredPanelTab = { id: string; title: string } & (
  | { kind: 'canvas' | 'file'; path: string }
  | { kind: 'plugin'; workbench: string }
)

function parseTabs(raw: string | null | undefined): StoredPanelTab[] {
  if (!raw) return []
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? (value as StoredPanelTab[]) : []
  } catch {
    // 该列只由本模块写入；无法解析时没有可恢复的页签。
    return []
  }
}

function readTabs(store: Store, conversationId: string): StoredPanelTab[] {
  const row = store.db
    .query<{ panel_tabs: string }, [string]>('SELECT panel_tabs FROM conversations WHERE id = ?')
    .get(conversationId)
  return parseTabs(row?.panel_tabs)
}

function writeTabs(store: Store, conversationId: string, tabs: readonly StoredPanelTab[]): void {
  store.db
    .query('UPDATE conversations SET panel_tabs = ? WHERE id = ?')
    .run(JSON.stringify(tabs), conversationId)
}

/** 全部未移除工作区的共享页签，按会话内的打开顺序排列。 */
export function listPanelTabs(store: Store): SharedPanelTab[] {
  const rows = store.db
    .query<{ id: string; workspace_id: string; panel_tabs: string }, []>(
      `SELECT c.id, c.workspace_id, c.panel_tabs FROM conversations c
       JOIN workspaces w ON w.id = c.workspace_id WHERE w.removed_at IS NULL AND c.panel_tabs <> '[]'`,
    )
    .all()
  return rows.flatMap((row) =>
    parseTabs(row.panel_tabs).map(
      (tab) =>
        ({ ...tab, workspaceId: row.workspace_id, conversationId: row.id }) as SharedPanelTab,
    ),
  )
}

/** 打开一页，追加到末尾。同一 id 已打开时不变。返回清单是否变化。 */
export function openPanelTab(store: Store, conversationId: string, tab: StoredPanelTab): boolean {
  const tabs = readTabs(store, conversationId)
  if (tabs.some((t) => t.id === tab.id)) return false
  writeTabs(store, conversationId, [...tabs, tab])
  return true
}

/** 关闭一页；它是最近查看的文件时一并清空。返回清单是否变化。 */
export function closePanelTab(store: Store, conversationId: string, id: string): boolean {
  const tabs = readTabs(store, conversationId)
  const gone = tabs.find((t) => t.id === id)
  if (!gone) return false
  writeTabs(
    store,
    conversationId,
    tabs.filter((t) => t !== gone),
  )
  if (gone.kind !== 'plugin') clearViewing(store, conversationId, gone.path)
  return true
}

/** 记录最近查看的文件（工作区相对路径）。 */
export function setViewing(store: Store, conversationId: string, path: string): void {
  store.db.query('UPDATE conversations SET viewing = ? WHERE id = ?').run(path, conversationId)
}

/** 最近查看的是 `path` 时清空；已是其他文件时不变。 */
export function clearViewing(store: Store, conversationId: string, path: string): void {
  store.db
    .query('UPDATE conversations SET viewing = NULL WHERE id = ? AND viewing = ?')
    .run(conversationId, path)
}

/** 最近查看的文件；没有时为 `null`。 */
export function viewingOf(store: Store, conversationId: string): string | null {
  const row = store.db
    .query<{ viewing: string | null }, [string]>('SELECT viewing FROM conversations WHERE id = ?')
    .get(conversationId)
  return row?.viewing ?? null
}
