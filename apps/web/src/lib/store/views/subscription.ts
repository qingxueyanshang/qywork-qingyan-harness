/**
 * 正在接收事件的会话：当前会话，以及右侧面板中正在显示的子会话页。
 *
 * 已打开但未显示的子会话页（切到了别的页、面板已收起）不接收事件、不保留视图表，再次显示时重新读取
 * 最新一页历史，与切换离开的主会话相同。不要改回「打开即订阅」：每看过一个子会话页，其后该子会话的
 * 每个事件都要写入一份没人看的投影；一次派出多个子 agent 并逐个点开查看后，这些写入与重算占满主线程，
 * 主会话卡顿、滚动无响应。
 *
 * 视图表（`state.views`）的键与报告给服务端的订阅集是同一份派生值，不在两处分别记录：已报告但未建表的
 * 会话，事件到达时会被整帧丢弃（`applyEvent` 的归属判定）；已建表但未报告的会话，
 * 不会收到任何事件。两者都由此处生成。
 */

import { createEffect, createRoot, createSignal } from 'solid-js'
import { client } from '../client.ts'
import { dropView, openView, state } from '../state.ts'
import { activePanelTab, panelTabs, tabConversationId, workspace } from '../ui.ts'
import { abortHistoryLoad } from './history.ts'

let reported = ''

/**
 * 正文已挂载的子会话页，按会话 id 计数。由 `ConversationPanel` 经 `holdConversationView` 登记。
 *
 * 订阅不能只看 `activePanelTab()`：切到固定页时 `HoldSwitch` 在新页就绪之前继续显示上一个子会话页，
 * 只按当前页撤表会使这段时间里原页的正文变空。正文挂载期间保持订阅，卸载后才撤表。
 */
const [mounted, setMounted] = createSignal<ReadonlyMap<string, number>>(new Map())

/** 登记一份已挂载的子会话正文，返回注销函数。调用方卸载时必须调用注销函数，否则该会话一直保持订阅。 */
export function holdConversationView(id: string): () => void {
  const bump = (delta: number) =>
    setMounted((cur) => {
      const next = new Map(cur)
      const n = (next.get(id) ?? 0) + delta
      if (n > 0) next.set(id, n)
      else next.delete(id)
      return next
    })
  bump(1)
  return () => bump(-1)
}

/**
 * 先建表后撤表：中间状态下两条会话都在表中，优于先撤后建时两条都不在表中的状态，
 * 后者在该时刻到达的帧会被丢弃。
 */
export function syncViews(): void {
  const want = new Set<string>()
  if (state.activeConversation) want.add(state.activeConversation)
  const shown = activePanelTab()
  const held = mounted()
  const tabs = panelTabs()
  const tab = tabs.find((t) => t.id === shown)
  const ws = workspace()
  const canvas = tab?.kind === 'canvas' && ws ? { workspaceId: ws.id, path: tab.path } : null
  for (const t of tabs) {
    if (t.kind !== 'conversation') continue
    const id = tabConversationId(t.id)
    if (t.id === shown || held.has(id)) want.add(id)
  }
  for (const id of want) openView(id)
  for (const id of Object.keys(state.views)) {
    if (want.has(id)) continue
    abortHistoryLoad(id)
    dropView(id)
  }
  // 未变化时不报告：本函数既由下方的 effect 触发，也在切换会话的路径上被显式调用一次，
  // 同一组会话报告两次只会产生两条无效指令。
  const line = JSON.stringify([[...want].sort(), canvas])
  if (line === reported) return
  reported = line
  client.subscribe([...want], canvas)
}

/*
 * 打开的页面由 `ui.ts` 中的信号描述，因此订阅集在此处跟随该信号更新。
 * 不能反过来由 `ui.ts` 调用此处：本模块已引用它（`panelTabs`），两个模块会互相 import。
 * 切换会话的路径另有一次显式调用，原因见 `selectConversation`。
 */
createRoot(() => createEffect(syncViews))
