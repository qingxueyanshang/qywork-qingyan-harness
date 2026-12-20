/**
 * 覆盖 `panel-share.ts` 与 `ui.ts` 的 `syncSharedTabs`：共享页签按电脑上的清单显示（其他客户端打开的页出现、关闭的页移除、
 * 当前页被移除时改为相邻页），本端打开与关闭立即显示并通知服务端，通知失败时显示回执。
 *
 * 原始失败形状：页签记在各客户端，电脑上打开的画布不在手机的页签中，手机上关闭的页在电脑上仍然打开。
 */

import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { SharedPanelTab } from '@qywork/core'

const g = globalThis as Record<string, unknown>
g.location ??= {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }
g.matchMedia ??= () => ({ matches: false })
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const {
  openFile,
  setOpenFile,
  viewingFile,
  closePanel,
  togglePanel,
  syncBrowserTabs,
  applySharedTab,
  panelTabs,
  setSidePanel,
  setWorkspace,
  sidePanel,
  syncSharedTabs,
} = await import('./ui.ts')
const { closePanelTab, openCanvasTab } = await import('./panel-share.ts')
const { client } = await import('./client.ts')
const { setState, state } = await import('./state.ts')

const WS = { id: 'ws_share', root: 'C:/w', name: 'W' }
const tab = (path: string): SharedPanelTab => ({
  id: `canvas-${path}`,
  workspaceId: WS.id,
  conversationId: 'cv_share',
  kind: 'canvas',
  path,
  title: path,
})

let calls: string[] = []
let fail = false
const originalApi = client.api

beforeEach(() => {
  calls = []
  fail = false
  ;(client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }).api =
    async (path, init) => {
      calls.push(`${init?.method ?? 'GET'} ${decodeURIComponent(path)}`)
      if (fail) throw new Error('连接已断开')
      return {}
    }
  setState('activeConversation', 'cv_share')
  setWorkspace(WS)
})

afterEach(() => {
  ;(client as unknown as { api: typeof originalApi }).api = originalApi
  syncSharedTabs([])
  setSidePanel(null)
  setState('activeConversation', null)
  setWorkspace(null)
  setState('notice', null)
})

test('按电脑上的清单显示：其他客户端打开的页出现，关闭的页移除，当前页被移除时改为相邻页', () => {
  syncSharedTabs([tab('a.canvas.json'), tab('b.canvas.json')])
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-a.canvas.json', 'canvas-b.canvas.json'])
  setSidePanel({ tab: 'canvas-a.canvas.json' })
  syncSharedTabs([tab('b.canvas.json')])
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-b.canvas.json'])
  expect(sidePanel()).toEqual({ tab: 'canvas-b.canvas.json' })
  // 清单中已没有该工作区时同样移除。
  syncSharedTabs([])
  expect(panelTabs()).toEqual([])
})

test('本端打开立即显示并通知服务端，电脑随后推送的同一页不重复；关闭同样通知服务端', () => {
  openCanvasTab('作品/甲.canvas.json', '甲')
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-作品/甲.canvas.json'])
  expect(sidePanel()).toEqual({ tab: 'canvas-作品/甲.canvas.json' })
  expect(calls).toEqual(['POST /api/panel/tabs?conversationId=cv_share'])
  syncSharedTabs([tab('作品/甲.canvas.json')])
  expect(panelTabs()).toHaveLength(1)

  closePanelTab('canvas-作品/甲.canvas.json')
  expect(panelTabs()).toEqual([])
  expect(calls[1]).toBe(
    'DELETE /api/panel/tabs?conversationId=cv_share&id=canvas-作品/甲.canvas.json',
  )
})

test('两会话同时首次打开同一画布：先到的异端回执和其他页的变化不移除当前页', () => {
  const local = tab('共同.canvas.json')
  const other = { ...local, conversationId: 'cv_other' }
  openCanvasTab('共同.canvas.json', '共同')
  const shown = panelTabs()[0]
  applySharedTab({ type: 'panel.tabs', opened: other })
  applySharedTab({ type: 'panel.tabs', opened: tab('乙.canvas.json') })
  expect(panelTabs()[0]).toBe(shown)
  expect(sidePanel()).toEqual({ tab: local.id })
  applySharedTab({ type: 'panel.tabs', opened: local })
  expect(panelTabs()).toHaveLength(2)
  applySharedTab({ type: 'panel.tabs', closed: local })
  expect(sidePanel()).toEqual({ tab: 'canvas-乙.canvas.json' })
  setState('activeConversation', 'cv_other')
  expect(panelTabs().map((t) => t.id)).toEqual([local.id])
  expect(calls).toHaveLength(1)
})

test('通知服务端失败时显示回执', async () => {
  fail = true
  openCanvasTab('b.canvas.json', 'b')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(state.notice?.message).toContain('页签未能同步到电脑')
})

test('同一工作区切换会话：各自恢复文件树、收起状态和页签，关闭同一画布不影响另一会话', () => {
  const a = 'cv_share',
    b = 'cv_other'
  setOpenFile('甲.md')
  openCanvasTab('共用.canvas.json', '共用')
  closePanel()
  setState('activeConversation', b)
  expect(panelTabs()).toEqual([])
  expect(openFile()).toBeNull()
  expect(sidePanel()).toBeNull()
  openCanvasTab('共用.canvas.json', '共用')
  openCanvasTab('乙.canvas.json', '乙')
  syncSharedTabs([
    tab('共用.canvas.json'),
    { ...tab('共用.canvas.json'), conversationId: b },
    { ...tab('乙.canvas.json'), conversationId: b },
  ])
  closePanelTab('canvas-共用.canvas.json')
  expect(calls.at(-1)).toContain('conversationId=cv_other')
  syncSharedTabs([tab('共用.canvas.json'), { ...tab('乙.canvas.json'), conversationId: b }])
  setState('activeConversation', a)
  expect(sidePanel()).toBeNull()
  togglePanel()
  expect(viewingFile()).toBe('共用.canvas.json')
  expect(openFile()).toBe('甲.md')
  const n = calls.length
  for (let i = 0; i < 200; i++) {
    setState('activeConversation', b)
    expect(viewingFile()).toBe('乙.canvas.json')
    setState('activeConversation', a)
    expect(viewingFile()).toBe('共用.canvas.json')
    expect(panelTabs()).toHaveLength(1)
  }
  expect(calls.length).toBe(n)
  setOpenFile(null)
})

test('同网址的网页按会话和页签编号显示，无归属的页不进入任何会话', () => {
  const page = { title: '网页', url: 'https://example.com', workspaceId: WS.id }
  syncBrowserTabs([
    { ...page, id: 'bt_a', createdSeq: 1, conversationId: 'cv_share' },
    { ...page, id: 'bt_b', createdSeq: 2, conversationId: 'cv_web' },
    { ...page, id: 'bt_manual', createdSeq: 3 },
  ])
  setSidePanel({ tab: 'bt_a' })
  expect(panelTabs().map((t) => t.id)).toEqual(['bt_a'])
  setState('activeConversation', 'cv_web')
  expect(panelTabs().map((t) => t.id)).toEqual(['bt_b'])
  setSidePanel({ tab: 'bt_b' })
  setState('activeConversation', 'cv_share')
  expect(sidePanel()).toEqual({ tab: 'bt_a' })
  setState('activeConversation', null)
  expect(panelTabs().map((t) => t.id)).toEqual(['bt_manual'])
  syncBrowserTabs([])
})

test('跨端关闭选中的文件预览，按所属会话的页签顺序显示相邻网页', () => {
  const file = { ...tab('图.png'), id: 'file-图.png', kind: 'file' as const, path: '图.png' }
  const page = { workspaceId: WS.id, title: '网页', url: 'https://example.com/' }
  syncBrowserTabs([
    { ...page, id: 'bt_owner', conversationId: 'cv_share', createdSeq: 1 },
    { ...page, id: 'bt_other', conversationId: 'cv_another', createdSeq: 2 },
  ])
  try {
    for (const mode of ['event', 'snapshot']) {
      syncSharedTabs([file])
      setSidePanel({ tab: file.id })
      expect(viewingFile()).toBe('图.png')
      if (mode === 'event') applySharedTab({ type: 'panel.tabs', closed: file })
      else syncSharedTabs([])
      expect(sidePanel()).toEqual({ tab: 'bt_owner' })
      expect(viewingFile()).toBeUndefined()
    }
  } finally {
    syncBrowserTabs([])
  }
})

test('发送时采集当前会话页面，切换后不携带上一会话的选中项', async () => {
  const { sendMessage } = await import('./actions.ts')
  const before = client.send
  const sent: unknown[] = []
  client.send = (cmd) => {
    if (cmd.type === 'message.send') sent.push(cmd)
    return true
  }
  try {
    openCanvasTab('甲.canvas.json', '甲')
    sendMessage('继续')
    setState('activeConversation', 'cv_other_send')
    sendMessage('继续')
    setSidePanel('changes')
    sendMessage('查看改动')
    expect(sent[0]).toMatchObject({
      content: '继续',
      viewing: { path: '甲.canvas.json', source: 'visible' },
      conversationId: 'cv_share',
    })
    expect(sent[1]).not.toHaveProperty('viewing')
    expect(sent[2]).toMatchObject({ viewing: null, conversationId: 'cv_other_send' })
    setState('activeConversation', 'cv_share')
    closePanel()
    sendMessage('这个画布')
    expect(sent[3]).toMatchObject({
      viewing: { path: '甲.canvas.json', source: 'recent' },
      conversationId: 'cv_share',
    })
    closePanelTab('canvas-甲.canvas.json')
    sendMessage('现在呢')
    expect(sent[4]).toMatchObject({ viewing: null })
  } finally {
    client.send = before
    setState('busyConversations', [])
  }
})
