/**
 * 不属于任何会话的事件：会话列表、进程级能力、本机数据与画布。
 *
 * 这些事件在归属判定之前处理：按信封归属会把后台会话与工作区级的事件整帧丢弃。
 */

import { batch } from 'solid-js'
import { produce } from 'solid-js/store'
import { androidHost } from '../../devices/target.ts'
import { dropConversations } from '../actions.ts'
import { loadAnnouncements } from '../announcements.ts'
import { setPersonalizationChange } from '../appearance/personalization.ts'
import { dropResult, inAppPet, receivePetResult, setPetsChange } from '../appearance/pet.ts'
import { receivePreferences } from '../appearance/preferences.ts'
import { projectRemoteTabs } from '../browser.ts'
import { readCanvas, setExportRequests } from '../canvas.ts'
import { client } from '../client.ts'
import { report } from '../client-log.ts'
import { applyListChange, noteListChange } from '../conversation-list.ts'
import { interfaceClient, isLocalExecution, isRemoteWorkspace, targetFeatures } from '../devices.ts'
import { openFileInPanel } from '../files.ts'
import { setConfigChange } from '../settings.ts'
import { isConversationRunning, setState, settleBusy, state } from '../state.ts'
import { supportChanged } from '../support.ts'
import { applySharedTab, workspace } from '../ui.ts'
import { type EventOf, handlers } from './handler.ts'
import { flushText } from './pace.ts'

let routeRevision = 0

type Panel = NonNullable<typeof state.context>

/** 换路线后只刷新当前面板；较早路线、已关闭视图或已有实时读数时不再写回。 */
async function refreshRoutePanel(id: string, provider: string | null, model: string) {
  const revision = ++routeRevision
  const view = state.views[id]
  const current = () =>
    revision === routeRevision &&
    state.activeConversation === id &&
    state.views[id] === view &&
    state.conversations.some((c) => c.id === id && c.model === model && c.provider === provider)
  setState({ context: null, contextError: null })
  try {
    const { context } = await client.api<{ context: Omit<Panel, 'tokens'> & { total: number } }>(
      `/api/conversations/${id}/context`,
    )
    if (!current() || state.context !== null) return
    const { total, source, limit, percent, compactAt, breakdown, omitted } = context
    setState('context', { tokens: total, source, limit, percent, compactAt, breakdown, omitted })
  } catch (e) {
    if (current() && state.context === null)
      setState('contextError', e instanceof Error ? e.message : String(e))
  }
}

function removeFromList(
  ev: EventOf<'conversation.archived' | 'conversation.deleted'>,
  seq: number,
) {
  noteListChange(seq, ev)
  // 宠物列表包含其他项目的会话，须在项目判定之前移除。
  for (const id of ev.conversationIds) dropResult(id)
  if (ev.workspaceId !== workspace()?.id) return
  void dropConversations(ev.conversationIds).catch((e: unknown) => {
    setState('notice', {
      reason: 'restore_failed',
      message: `无法读取会话列表：${e instanceof Error ? e.message : String(e)}`,
    })
  })
}

export const globalEvents = handlers({
  /*
   * 服务端创建的会话：列表中尚无该会话，按信封归属路由必然整帧丢弃，
   * 而该事件的作用正是让左栏显示这条会话。
   *
   * 丢弃其他项目的会话：插入后它在列表中外观正常，无法看出它属于另一个项目。
   */
  'conversation.created': {
    process(ev, seq) {
      noteListChange(seq, ev)
      setState(produce((s) => applyListChange(s.conversations, workspace()?.id, ev)))
    },
  },

  'conversation.archived': { process: removeFromList },
  'conversation.deleted': { process: removeFromList },

  /*
   * 会话属性变更与忙闲修改的是左栏的会话列表，不是某条会话的内容，对后台会话同样有意义
   * （标题、模型、忙闲）。按当前会话丢弃会使后台会话的标题始终停留在「新对话」。
   * 它们自身携带 `conversationId`，按 id 精确路由。
   */
  'conversation.updated': {
    process(ev, seq) {
      noteListChange(seq, ev)
      flushText()
      const before = state.conversations.find((c) => c.id === ev.conversationId)
      if (!before || before.updatedAt > ev.updatedAt) return
      const refresh =
        state.activeConversation === ev.conversationId &&
        (before.model !== ev.model || before.provider !== ev.provider)
      setState(produce((s) => applyListChange(s.conversations, workspace()?.id, ev)))
      if (refresh) void refreshRoutePanel(ev.conversationId, ev.provider, ev.model)
    },
  },
  'conversation.busy': {
    process(ev, _seq, replay) {
      batch(() => {
        // 补发帧早于握手快照，只恢复离线期间的结果，不回写运行状态和输入摘要。
        if (replay) {
          if (isConversationRunning(ev.conversationId)) return
          if (ev.busy) dropResult(ev.conversationId)
        } else settleBusy(ev.conversationId, ev.busy, ev.prompt)
        if (!ev.busy && ev.result) receivePetResult(ev.conversationId, ev.result)
      })
    },
  },

  /*
   * 内置浏览器能力：进程级事件，与握手中的 `capabilities.browser` 是同一份投影。
   *
   * 原生宿主在应用启动之后才连接，只依赖握手中的那一份时，界面要等到下一次重连
   * 才能显示浏览器入口。
   */
  'browser.state': {
    process(ev) {
      setState('capabilities', (caps) => {
        if (!caps) return caps
        const features = caps.features
        if (features && androidHost && isLocalExecution())
          return {
            ...caps,
            browser: ev.browser,
            features: { ...features, browser: ev.browser.connected },
          }
        return { ...caps, browser: ev.browser }
      })
    },
  },

  /* 内置浏览器的页签清单：只有桌面外壳以外的客户端采用，见 `projectRemoteTabs`。 */
  'browser.tabs': {
    process(ev) {
      projectRemoteTabs(ev.tabs)
    },
  },

  'panel.tabs': { process: applySharedTab },

  // 全局接收在途目标快照，状态条按会话选择，宠物读取全部会话的前台操作。
  'desktop.state': {
    process(ev) {
      setState('capabilities', (caps) => (caps ? { ...caps, desktop: ev.desktop } : caps))
    },
  },
  'desktop.target': {
    process(ev) {
      setState('desktopTargets', ev.targets)
    },
  },

  /*
   * 界面偏好、公告和客服只接收提供相应数据的设备事件。配置变更始终来自执行端。
   */
  'personalization.changed': {
    process(_ev, seq) {
      if (client === interfaceClient) setPersonalizationChange(seq)
    },
  },
  'preferences.changed': {
    process(ev) {
      if (client === interfaceClient) receivePreferences(ev.preferences)
    },
  },
  'config.changed': {
    process(_ev, seq) {
      setConfigChange(seq)
    },
  },
  // 云端经隧道推送的变化（本机服务转为全局事件）：公告列表与客服对话重新读取。
  'announcements.changed': {
    process() {
      if (client === interfaceClient) void loadAnnouncements()
    },
  },
  'support.changed': {
    process() {
      if (client === interfaceClient) void supportChanged()
    },
  },
  'pets.changed': {
    process(ev, seq) {
      if (inAppPet || !isRemoteWorkspace()) setPetsChange({ id: ev.id, removed: ev.removed, seq })
    },
  },

  // 画布卡片的运行状态：工作区级事件，与 `git.state` 相同，丢弃其他项目的事件。
  'canvas.run': {
    process(ev) {
      if (ev.workspaceId !== workspace()?.id) return
      setState({ canvasEvent: ev })
      if (ev.usageChanged) setState('canvasUsageVersion', (n) => n + 1)
    },
  },
  // 后台会话沿用同一编码和认领流程，但不抢占当前会话的面板。
  'canvas.export': {
    process(ev) {
      if (ev.workspaceId !== workspace()?.id) return
      if (!targetFeatures().mediaExport && !targetFeatures().timelineExport) return
      if (ev.ownerConversationId && ev.ownerConversationId !== state.activeConversation) {
        void Promise.all([readCanvas(ev.path), import('../../../components/canvas/input/clips.ts')])
          .then(([view, { exportTimeline }]) => {
            if (workspace()?.id === ev.workspaceId) return exportTimeline(view, ev.nodeId, true)
          })
          .catch((e) => report('warn', `后台导出失败：${String(e)}`))
        return
      }
      setExportRequests((all) => [...all, { path: ev.path, nodeId: ev.nodeId }])
      openFileInPanel(ev.path)
    },
  },
})
