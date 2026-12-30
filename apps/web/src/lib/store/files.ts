/** 文件打开入口与文件树定位。定位请求只传递一次操作，选中状态仍由文件树持有。 */
import { sharedPanelTabId } from '@qywork/core'
import { createSignal } from 'solid-js'
import { hasWorkbench } from '../devices/features.ts'
import { forgetViewing, openCanvasTab, openWorkbenchTab } from './panel-share.ts'
import { state } from './state.ts'
import {
  closePanel,
  openFile,
  openPanel,
  setOpenFile,
  sidePanel,
  viewingFile,
  workspace,
} from './ui.ts'

/** 画布文件的后缀。文件树据此用画布页签打开文件。 */
export const CANVAS_SUFFIX = '.canvas.json'

/** 画布检索面板是否打开。左栏底部的「无限画布」与看板的「无限画布」行都打开它。 */
export const [canvasPickerOpen, setCanvasPickerOpen] = createSignal(false)

/** 页签名称：去掉 `.canvas.json` 后缀的文件名。 */
export function canvasTitle(path: string): string {
  const name = path.split('/').pop() ?? path
  return name.toLowerCase().endsWith(CANVAS_SUFFIX) ? name.slice(0, -CANVAS_SUFFIX.length) : name
}

export const [fileRevealRequest, setFileRevealRequest] = createSignal<{
  workspaceId: string
  conversationId: string | null
  kind: 'dir' | 'file'
  path: string
} | null>(null)

/** 打开文本文件后选中的一段（位置按 LF 计），如画布摘录卡的段落。文件页执行一次后清除。 */
export const [fileSelectRequest, setFileSelectRequest] = createSignal<{
  path: string
  from: number
  to: number
} | null>(null)

/**
 * `open_in_panel` 成功结果中的打开目标：插件工作台（`workbench`，可带 `title`）或工作区文件（`path`）；
 * 都没有时为 `null`。工具成功后的自动打开与工具行的双击共用。
 */
export function panelTargetOf(data: Record<string, unknown> | undefined): (() => void) | null {
  if (typeof data?.workbench === 'string') {
    if (!hasWorkbench()) return null
    const key = data.workbench
    const title = typeof data.title === 'string' ? data.title : key
    return () => openWorkbenchTab(key, title)
  }
  if (typeof data?.path === 'string') {
    const path = data.path
    return () => openFileInPanel(path)
  }
  return null
}

/**
 * `open_in_panel` 的工具行双击：面板正在显示该目标时收起面板，否则打开该目标。
 * 目标是文件时按 `viewingFile` 判定，画布页、文件预览页与文件页中打开的同一文件都算作正在显示。
 */
export function togglePanelTarget(data: Record<string, unknown> | undefined): void {
  const open = panelTargetOf(data)
  if (!open) return
  const page = sidePanel()
  const showing =
    typeof data?.workbench === 'string'
      ? typeof page === 'object' &&
        page?.tab === sharedPanelTabId({ kind: 'plugin', workbench: data.workbench })
      : viewingFile() === data?.path
  if (showing) closePanel()
  else open()
}

/**
 * 聊天链接、文件树与画布附件共用的入口。HTML 与 Markdown 相同，在文件页中打开，由文件页提供预览与源码。
 */
export function openFileInPanel(path: string, kind: 'dir' | 'file' = 'file'): void {
  const ws = workspace()
  if (!ws) return
  setFileRevealRequest({ workspaceId: ws.id, conversationId: state.activeConversation, path, kind })
  if (kind === 'dir') {
    const previous = openFile()
    setOpenFile(null)
    if (previous) forgetViewing(previous)
    openPanel('files')
  } else if (path.toLowerCase().endsWith(CANVAS_SUFFIX)) {
    setOpenFile(null)
    openCanvasTab(path, canvasTitle(path))
  } else {
    setOpenFile(path)
    openPanel('files')
  }
}
