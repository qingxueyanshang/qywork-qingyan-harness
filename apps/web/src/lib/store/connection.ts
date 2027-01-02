/**
 * 连接层：为唯一的 `QyClient` 实例（`client.ts`）接入回调，并把收到的事件帧交给事件处理表
 * （`events/table.ts`）。
 */

import type { AgentEvent, CommandRejectedFrame, EventEnvelope } from '@qywork/core'
import { batch } from 'solid-js'
import { produce } from 'solid-js/store'
import { voiceEvent, voiceRejected } from '../../components/voice/events.ts'
import type { ConnectionState } from '../client.ts'
import { receivePetResult } from './appearance/pet.ts'
import { wireClient } from './client.ts'
import { flushReports, report, reportRequest } from './client-log.ts'
import { isRemoteWorkspace, recoverAccess } from './devices.ts'
import { restoreRejected } from './drafts.ts'
import type { Entry } from './events/handler.ts'
import { flushPace } from './events/pace.ts'
import { EVENT_HANDLERS } from './events/table.ts'
import { confirmedBusy, refundBusy, setState, state, syncBusy } from './state.ts'
import { syncSharedTabs } from './ui.ts'
import { loadConversationView, reloadActiveConversation } from './views/history.ts'

/**
 * 连接状态写入 `state`。嵌入云端网页时，入口页报告正在连接，`App` 在会话可展示时报告就绪。
 * 握手被拒与断线重连时由外层重新取得令牌或查询电脑是否在线。消息只含状态名，不含令牌。
 */
export function onConnectionState(s: ConnectionState, detail?: string): void {
  const previous = state.connection
  // 断线后无法确认动作仍在执行。重连时由握手后的目标快照恢复。
  setState({
    connection: s,
    connectionDetail: detail ?? '',
    ...(s !== 'ready' && { desktopTargets: [] }),
  })
  // 「设备离线」等说明只在断开期间成立，设备恢复后不再保留。
  if (s === 'ready' && isRemoteWorkspace() && state.notice?.reason === 'not_ready')
    setState('notice', null)
  if (window.parent !== window && (s === 'unauthorized' || s === 'reconnecting')) {
    window.parent.postMessage({ type: 'qywork.connection', state: s }, '*')
  }
  recordConnection(previous, s, detail)
}

/** 本页是否连通过，以及最近一次断开的时刻。 */
let everReady = false
let downSince: number | null = null

/**
 * 连接变化写入运行记录：首次连通距页面加载多久、断线多久后恢复、握手被拒与放弃重连。
 * 连通时上报累积的记录：断线期间与上次加载失败时产生的记录都在队列中。
 */
function recordConnection(previous: ConnectionState, s: ConnectionState, detail?: string): void {
  if (s === 'ready' && previous !== 'ready') {
    if (!everReady) report('info', '已连接', { sinceLoadMs: Math.round(performance.now()) })
    else if (downSince !== null) report('info', '已重新连接', { downMs: Date.now() - downSince })
    everReady = true
    downSince = null
    void flushReports()
    return
  }
  if (s === 'reconnecting' && everReady && downSince === null) downSince = Date.now()
  if ((s === 'unauthorized' || s === 'closed') && s !== previous) {
    report('warn', s === 'unauthorized' ? '握手被拒' : '连接已关闭', { detail: detail ?? '' })
  }
}

wireClient({
  onState: (s, detail) =>
    s === 'unauthorized' && recoverAccess()
      ? onConnectionState('reconnecting')
      : onConnectionState(s, detail),
  // 握手是完整快照，不能合并保留前次握手的可选能力字段。
  onCapabilities: (capabilities) => setState({ capabilities }),
  // 握手携带的忙闲快照直接整表替换：它是服务端当前的完整状态，不是增量。
  confirmedBusy,
  onBusy: (ids, settled, prompts) => {
    batch(() => {
      // 续期握手期间原连接仍可收到终态，已处理的结果不再提醒。
      for (const { conversationId, result } of settled ?? []) {
        if (state.busyConversations.includes(conversationId))
          receivePetResult(conversationId, result)
      }
      syncBusy(ids, prompts)
    })
  },
  onPanelTabs: syncSharedTabs,
  onResync: () => {
    // 无法补齐缺口时，主会话和仍订阅的子会话均从账本恢复。
    // 缺口两侧或新旧两段事件流的序号不可比较，实时读数的序号归零，由重新获取的快照重新确定；
    // 不归零时，服务端重启后序号从头开始，新事件与新快照都会被判为旧数据而丢弃。
    setState(
      produce((s) => {
        s.todosSeq = 0
        s.fileTouched = null
        s.canvasRevision = null
        s.fileVersion += 1
        for (const v of Object.values(s.views)) {
          v.liveSeq = 0
          v.runSeq = 0
          delete v.usageSeq
          for (const item of v.transcript) {
            if (item.toolSnapshotSeq !== undefined) delete item.toolSnapshotSeq
          }
        }
      }),
    )
    void reloadActiveConversation()
    for (const id of Object.keys(state.views)) {
      if (id !== state.activeConversation) void loadConversationView(id)
    }
  },
  onStreamChanged: () => {
    /*
     * 桌面源码开发时前后端整体同步更新：Vite 不先热替换页面，所有源码改动都先
     * 等待当前 run 执行完毕，再由 dev.ts 重启 sidecar。streamId 变更是后端重启完成的
     * 可靠信号，此时刷新整页，才会加载与后端同一版本源码的 UI。
     * 该标志由 dev.ts 设置，同时作用于 Vite 页面与 dev.ts 为远程访问构建的产物：
     * 开发实例的令牌在重启前后不变，远程页面不会经 `unauthorized` 重新打开，只能在此刷新。
     *
     * 不能在普通 reconnect 或 resync 时刷新：网络短暂中断也会触发这两条路径，
     * 手机端与打包版不应因此整页刷新。
     */
    if (import.meta.env.VITE_QYWORK_COORDINATED_RELOAD === '1') {
      location.reload()
    }
  },
  onEvent: (frame, replay) => {
    applyEvent(frame, replay)
    if (!replay) voiceEvent(frame)
  },
  onRejected: (frame) => applyRejected(frame),
  onRequest: (timing) => reportRequest(timing),
  unavailableMessage: () => {
    if (!isRemoteWorkspace()) return undefined
    return (state.connection === 'offline' && state.connectionDetail) || '重新连接中…'
  },
})

/**
 * 把一条拒绝回执折叠进 `state`。
 *
 * 执行三项操作：显示提示（`notice`），把被拒绝的消息放回草稿（`restoreRejected`），以及冲销该指令预先设置的忙状态。被拒绝的指令
 * 服务端从未置忙，因此不会发送 `conversation.busy: false` 来清除按回车时乐观设置的忙状态，
 * 界面会一直停留在生成中，直到重连时由握手快照重置。
 *
 * 冲销按 `clientRequestId` 定位对应的忙状态，不按收到拒绝的会话定位：该会话可能
 * 确实正在运行其他轮次（例如被拒绝的是 `followup.steer`）。
 */
export function applyRejected(frame: CommandRejectedFrame): void {
  setState('notice', { message: frame.message, reason: frame.reason })
  restoreRejected(frame.clientRequestId)
  refundBusy(frame.clientRequestId)
  voiceRejected(frame.clientRequestId)
}

/** 未知事件类型的条目：没有处理器，只经过归属判定与 flush。 */
const UNKNOWN_EVENT: Entry<AgentEvent> = {}

/**
 * 把一帧交给该事件类型的条目，折叠进 `state`。
 *
 * 归属只在此处判定一次。事件体不带 `conversationId`，归属记录在信封上。
 * 它决定该帧折叠进哪条会话（`state.views` 的一个键）；表中不存在的会话
 * （既不是当前会话，也不是右侧打开的子会话页）的帧整帧丢弃。不能假定「服务端只推送
 * 已订阅的会话」：`subscribe` 指令发出到服务端处理之间存在无法消除的时间窗口，
 * 该窗口内旧会话的事件仍会推送。
 *
 * 条目按形状分工（`events/handler.ts`）：
 *
 * - `process`：不属于任何会话的事件，在归属判定之前处理，不 flush 缓冲。
 * - `conversation`：折叠进归属会话的视图。每条接收事件的会话分别折叠，当前会话与它派发的
 *   子会话同时运行是常态。
 * - `active`：只有当前会话使用的外围状态，帧属于当前会话或没有归属时调用。
 *
 * 处理器中不要再判断归属：分散到各处理器后每一处都可能遗漏（B4）。分工只在此处判定。
 *
 * 写入 transcript 的事件都要求此刻的界面内容完整：读数条、错误卡与工具卡读取同一份
 * transcript，不能读取只输出了一部分的正文。因此折叠之前先 flush 全部缓冲，条目标注
 * `flush: false` 的除外。
 */
export function applyEvent(frame: EventEnvelope<AgentEvent>, replay = false): void {
  const ev = frame.event
  /*
   * 界面与服务端的版本可能不同步：远程访问时界面可能是按设备缓存的较早副本，应用更新后
   * 服务端会发送该界面无法识别的事件类型。未知事件按会话事件的规则判定归属并 flush 缓冲，
   * 随后忽略，不得抛出。
   */
  const entry =
    (EVENT_HANDLERS as Partial<Record<string, Entry<AgentEvent>>>)[ev.type] ?? UNKNOWN_EVENT
  if ('process' in entry) {
    entry.process(ev, frame.seq, replay)
    return
  }

  const from = frame.conversationId
  // 没有归属的是工作区级事件（如 git 状态），按当前会话处理。
  const mine = !from || from === state.activeConversation
  if (from && !state.views[from]) return

  if (entry.flush !== false) flushPace()

  const cid = from ?? state.activeConversation
  if (cid) entry.conversation?.(ev, cid, frame.seq, frame.at)
  if (mine) entry.active?.(ev, frame.seq)
}
