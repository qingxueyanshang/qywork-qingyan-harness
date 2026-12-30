/**
 * 宠物：由运行状态派生的心情、未查看的结果、气泡与本机偏好。
 *
 * 不另记运行状态。「工作中」取 `busyConversations`，「操作电脑」取 `desktopTargets`；
 * 会话转为空闲时，按账本中最新一轮的状态与停止原因判定结果。不要改为监听 `run.finished`：
 * 客户端只订阅当前会话的 run 事件，其他会话的终态不会到达。
 *
 * 「未查看结果」只记录用户是否查看过，与运行状态不重叠：用户正在查看该会话时不记录，
 * 打开该会话、在宠物列表中点击它或归档该会话时移除。
 *
 * 桌面端共用一份宠物状态。停靠时由输入框直接显示，独立窗口只显示主窗口推送的结果，
 * 不建立第二条事件连接，否则两处各有一份未查看结果，在一处打开会话后另一处无从得知。
 */

import {
  type AccountSettings,
  type ConversationHistoryPageResponse,
  type ConversationRunsResponse,
  type ConversationSummary,
  deriveConversationTitle,
  type PetEntry as PetPackEntry,
  type PetState,
  todoProgress,
} from '@qywork/core'
import { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup } from 'solid-js'
import { androidHost, host, remoteTarget } from '../../devices/target.ts'
import { activateWorkspace, selectConversation } from '../actions.ts'
import { client } from '../client.ts'
import { homeClient, isLocalExecution } from '../devices.ts'
import { isDesktopShell } from '../shell.ts'
import { setState, state, transcript } from '../state.ts'
import { settingsPage, workspace } from '../ui.ts'
import { saveAccountSettings } from './preferences/changes.ts'

/** 最近一次宠物库变更（`pets.changed`），`observePet` 监听它重新读取。 */
export const [petsChange, setPetsChange] = createSignal<{
  id: string
  removed: boolean
  seq: number
} | null>(null)

/**
 * 当前会话中 `pet` 工具最近一次成功的 `apply`：`id` 为 null 表示切回内置宠物。
 * `observePet` 监听它执行切换；`seq` 逐次加一，使连续两次切换到同一只宠物都生效。
 */
export const [petApply, setPetApply] = createSignal<{ id: string | null; seq: number } | null>(null)

/** 显示位置取决于查看端，不随项目所在设备改变。 */
export const inAppPet = !isDesktopShell() && (androidHost || host !== 'local')
export type PetPlace = 'desktop' | 'app' | 'hidden'

export interface PetResult {
  conversationId: string
  /** 显示的文字：该会话最近一条由用户本人发送的消息（`textOf`），不是会话标题。 */
  title: string
  outcome: 'done' | 'awaiting_user' | 'failed'
  at: number
}

/** 宠物列表中的一行：运行中的会话或未查看的结果。 */
export interface PetEntry {
  conversationId: string
  /** 同 `PetResult.title`。 */
  title: string
  status: 'running' | PetResult['outcome']
}

interface ConversationMeta {
  title: string
  parent: boolean
  workspace: { id: string; rootPath: string; name: string } | null
}

const PREFS_KEY = 'qywork.pet'

/** 气泡的显示时长，到时收起。 */
export const PET_BUBBLE_MS = 6000

/**
 * 判定「自变忙以来的新轮次」时容许的时钟偏差。变忙时刻取自本机时钟，轮次的创建时刻取自服务端时钟，
 * 使用握手时的时钟差换算为查看端时刻，该值覆盖事件到达的延迟。
 */
const CLOCK_SLACK_MS = 10_000

interface PetPrefs {
  place: PetPlace
  /** 设备当前选择的宠物包 id。null 表示内置的默认宠物。 */
  pack: string | null
}

function readPrefs(): PetPrefs {
  const visible = inAppPet ? 'app' : 'desktop'
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as Partial<PetPrefs> | null
    const place = v?.place === 'hidden' ? 'hidden' : visible
    return { place, pack: typeof v?.pack === 'string' ? v.pack : null }
  } catch {
    return { place: visible, pack: null }
  }
}

/** 首次导入和退出时只使用设备保存的开关，不读取上一账号的显示状态。 */
export function devicePetVisible() {
  return readPrefs().place !== 'hidden'
}

const petClient = inAppPet ? client : homeClient
// 远程查看时保留尚未迁入本机的选择，但不向另一台设备发送。
const localPet = host === 'local' && petClient === homeClient
const stored = readPrefs()
let initialPack = localPet ? stored.pack : null
const [prefs, setPrefsSignal] = createSignal<PetPrefs>({ place: stored.place, pack: initialPack })
const CURRENT = '/api/personalization/pet'
const [results, setResults] = createSignal<readonly PetResult[]>([])
const [bubble, setBubble] = createSignal<PetResult | null>(null)
const [metas, setMetas] = createSignal<ReadonlyMap<string, ConversationMeta>>(new Map())

export const petPrefs = prefs
export const petResults = results
export const petBubble = bubble

/** undefined 表示尚未取得设备选择，只有 null 表示使用内置宠物。 */
const [pack, setPack] = createSignal<PetPackEntry | null | undefined>(undefined)
export const petPack = pack

const [selectionError, setPetSelectionError] = createSignal<string | null>(null)
export const petSelectionError = selectionError

/** 用户宠物包某一帧的直链。`v` 取修改时间，理由同 `skinImageUrl`。 */
export function petFrameUrl(entry: PetPackEntry, name: string): string {
  const prefix = inAppPet ? CURRENT : '/api/pets'
  const path = `${prefix}/${encodeURIComponent(entry.id)}/files/${encodeURIComponent(name)}`
  return petClient.assetUrl(`${path}?v=${Math.round(entry.updatedAt)}`)
}

export async function readPetOptions() {
  const { pets } = await petClient.api<{ pets: { id: string; name: string }[] }>(
    `${CURRENT}/options`,
    { cache: 'no-store' },
  )
  return pets
}

export async function removePet(id: string): Promise<void> {
  if (inAppPet) throw new Error('请在电脑端删除宠物')
  await petClient.api(`/api/pets/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

function savePlace(): void {
  try {
    const place = saveAccountSettings ? readPrefs().place : prefs().place
    const pack = localPet ? initialPack : readPrefs().pack
    localStorage.setItem(PREFS_KEY, JSON.stringify(pack ? { place, pack } : { place }))
  } catch {
    // 保存失败只影响下次启动时恢复，本次修改已生效。
  }
}

/** 选择按提交顺序写入。广播可能早于写入回执，刷新须等写入完成，且不能清除该次失败提示。 */
let revision = 0
let saving: Promise<void> | null = null
async function loadPack(pick?: string | null): Promise<void> {
  const current = ++revision
  const pending = saving
  if (pending) await pending
  if (pick === undefined && current !== revision) return
  const id = pick === undefined ? (initialPack ?? undefined) : pick
  const initialize = pick === undefined
  try {
    const entry = await petClient.api<PetPackEntry | null>(
      CURRENT,
      id === undefined
        ? { cache: 'no-store' }
        : { method: 'PUT', body: JSON.stringify({ id, initialize }) },
    )
    if (pick === undefined && current !== revision) return
    if (initialPack) {
      initialPack = null
      savePlace()
    }
    batch(() => {
      if (!pending || pick !== undefined) setPetSelectionError(null)
      setPack(entry)
      if (pick !== undefined && prefs().pack !== pick) return
      const selected = entry?.id ?? null
      setPrefsSignal((p) => (p.pack === selected ? p : { ...p, pack: selected }))
    })
  } catch (e) {
    if (pick === undefined ? current !== revision : prefs().pack !== pick) return
    const message = e instanceof Error ? e.message : '无法读取或选择宠物'
    setPetSelectionError(message)
    if (id !== undefined) {
      setPrefsSignal((p) => ({ ...p, pack: pack()?.id ?? initialPack }))
      if (settingsPage() !== 'general') setState('notice', { reason: 'restore_failed', message })
    }
  }
}

function choosePack(id: string | null) {
  setPetSelectionError(null)
  setPrefsSignal((p) => ({ ...p, pack: id }))
  const request = loadPack(id)
  saving = request
  return request.finally(() => {
    if (saving === request) saving = null
  })
}

/** 只同步选择，不将另一台设备不存在的宠物写成默认形象。 */
export async function applyAccountPet(settings: AccountSettings, current: () => boolean) {
  const { petVisible, petId } = settings
  if (petVisible !== undefined) {
    const place = petVisible ? (inAppPet ? 'app' : 'desktop') : 'hidden'
    if (prefs().place !== place) setPrefsSignal((p) => ({ ...p, place }))
  }
  if (!localPet || petId === undefined || saving) return
  if (pack() === undefined) await loadPack()
  if (!current() || saving || pack() === undefined || petId === prefs().pack) return
  if (petId && !(await readPetOptions()).some((item) => item.id === petId)) return
  if (current() && !saving) await choosePack(petId)
}

export function setPetPrefs({ place, pack }: Partial<PetPrefs>): void {
  const save = saveAccountSettings
  if (place) {
    setPrefsSignal((p) => ({ ...p, place }))
    if (save) save({ petVisible: place !== 'hidden' })
    else savePlace()
  }
  if (pack !== undefined) {
    void choosePack(pack).then(() => {
      if (prefs().pack === pack && !selectionError()) save?.({ petId: pack })
    })
  }
}

/** 会话标题与归属。当前项目的会话取自列表，其他项目的会话按需读取并缓存。 */
function metaOf(id: string): ConversationMeta | null {
  const local = state.conversations.find((c) => c.id === id)
  if (local) {
    const ws = workspace()
    return {
      title: local.title,
      parent: !!local.parentConversationId || !!local.source,
      workspace: ws ? { id: ws.id, rootPath: ws.root, name: ws.name } : null,
    }
  }
  return metas().get(id) ?? null
}

async function loadMeta(id: string): Promise<ConversationMeta | null> {
  const known = metaOf(id)
  if (known) {
    // 切换项目后，原项目中仍在执行的会话不再位于侧栏列表中。
    if (known.workspace && metas().get(id) !== known) setMetas((m) => new Map(m).set(id, known))
    return known
  }
  try {
    const key = encodeURIComponent(id)
    let scope = ''
    if (!isLocalExecution()) {
      const { workspaceId } = await client.api<{ workspaceId: string | null }>(
        `/api/workspaces?conversation=${key}`,
      )
      if (!workspaceId) return null
      scope = `?ws=${encodeURIComponent(workspaceId)}`
    }
    const r = await client.api<{
      conversation: ConversationSummary
      workspace: ConversationMeta['workspace']
    }>(`/api/conversations/${key}${scope}`)
    const meta = {
      title: r.conversation.title,
      parent: r.conversation.parentConversationId !== null || !!r.conversation.source,
      workspace: r.workspace,
    }
    setMetas((m) => new Map(m).set(id, meta))
    return meta
  } catch {
    return null
  }
}

const titleOf = (id: string) => metaOf(id)?.title || '新对话'

/**
 * 会话 id → 最近一条由用户本人发送的消息，按会话标题的规则取首行并截断。列表与气泡显示它：
 * 会话标题只来自第一条消息，同一会话中后续的提问与标题不同。会话开始运行时读取；当前会话另在会话流中
 * 出现新的用户消息时更新（`observePet`）：运行中发送的消息进入跟进队列，会话保持运行，不会再次开始运行。
 */
const [prompts, setPrompts] = createSignal<ReadonlyMap<string, string>>(new Map())

function scopedPath(id: string, meta: ConversationMeta, action: 'history' | 'runs') {
  const query = new URLSearchParams()
  if (meta.workspace) query.set('ws', meta.workspace.id)
  if (action === 'history') query.set('limit', '1')
  return `/api/conversations/${encodeURIComponent(id)}/${action}?${query}`
}

async function loadPrompt(id: string): Promise<void> {
  const meta = await loadMeta(id)
  if (!meta || meta.parent) return
  let page: ConversationHistoryPageResponse
  try {
    page = await client.api<ConversationHistoryPageResponse>(scopedPath(id, meta, 'history'))
  } catch {
    return
  }
  const m = page.messages.at(-1)
  // 子 agent 与 workflow 的回执不是用户的提问，保留上一次读取到的消息。
  if (!m || m.origin !== null) return
  const text = deriveConversationTitle(m.content)
  if (text) setPrompts((all) => new Map(all).set(id, text))
}

/** 列表与气泡中一行的文字。最近的消息尚未读取到或读取失败时为会话标题。 */
const textOf = (id: string) => prompts().get(id) || titleOf(id)

/** 运行中的顶层会话。子会话的运行属于派发它的会话，不单独列出。 */
function runningIds(): string[] {
  return state.busyConversations.filter((id) => metaOf(id)?.parent === false)
}

/** 当前状态，优先级与 `PET_STATES` 的顺序一致。 */
export function petMood(): PetState {
  if (state.desktopTargets.some((t) => t.foreground)) return 'desktop'
  if (results().some((r) => r.outcome === 'failed')) return 'failed'
  if (runningIds().length > 0) return 'working'
  if (results().some((r) => r.outcome === 'done')) return 'done'
  return 'idle'
}

/** 显示运行中的会话数。只有当前会话在运行且有待办时，改为显示它的进度。 */
export function petBadge(): string | null {
  const running = runningIds()
  if (!running.length) return null
  if (running.length === 1 && running[0] === state.activeConversation && state.todos.length) {
    const p = todoProgress(state.todos)
    return `${p.done}/${p.total}`
  }
  return String(running.length)
}

/** 列表：运行中的在前，其后是未查看的结果（新的在前）。 */
export function petEntries(): PetEntry[] {
  const running = runningIds()
  const rows: PetEntry[] = running.map((id) => ({
    conversationId: id,
    title: textOf(id),
    status: 'running',
  }))
  for (const r of [...results()].sort((a, b) => b.at - a.at)) {
    if (!running.includes(r.conversationId)) {
      rows.push({ conversationId: r.conversationId, title: r.title, status: r.outcome })
    }
  }
  return rows
}

/** 移除一条会话的未查看结果与气泡。 */
export function dropResult(id: string): void {
  setResults((list) => list.filter((r) => r.conversationId !== id))
  if (bubble()?.conversationId === id) setBubble(null)
}

/** 打开列表中的一条会话：其他项目的会话先切换项目。随即移除它的结果。 */
export async function openPetEntry(id: string): Promise<void> {
  dropResult(id)
  const meta = await loadMeta(id)
  const target = meta?.workspace
  if (!target) return
  try {
    if (target.id !== workspace()?.id) await activateWorkspace(target)
    if (target.id === workspace()?.id) await selectConversation(id)
  } catch (e) {
    setState('notice', {
      reason: 'restore_failed',
      message: e instanceof Error ? e.message : String(e),
    })
  }
}

/** 停止列表中运行中的会话，与输入框旁的停止按钮发送同一条指令。 */
export function stopPetEntry(id: string): void {
  client.send({ type: 'conversation.interrupt', conversationId: id as never })
}

/** 用户此刻是否正在查看该会话：它是当前会话，且窗口可见并处于前台。 */
function watching(id: string): boolean {
  return id === state.activeConversation && !document.hidden && document.hasFocus()
}

/**
 * 会话转为空闲：读取它最新一轮的状态并记录结果。
 *
 * `since` 是观察到它变忙的时刻。本轮指此后创建或此后结束的最新一轮：连接时已在运行的会话，
 * 其轮次创建于观察之前，但结束于观察之后。两个条件都不满足说明本轮在启动前即被拒绝
 * （未配置 key 等），记为出错。被中断的轮次由用户停止，不记录，并清除该会话之前的结果。
 */
async function settle(id: string, since: number): Promise<void> {
  const meta = await loadMeta(id)
  if (!meta || meta.parent) return
  let runs: ConversationRunsResponse
  try {
    runs = await client.api<ConversationRunsResponse>(scopedPath(id, meta, 'runs'))
  } catch {
    return
  }
  if (state.busyConversations.includes(id)) return
  const from = since - CLOCK_SLACK_MS
  const latest = runs.runs
    .filter(
      (r) =>
        client.localTime(r.createdAt) >= from ||
        (r.finishedAt !== null && client.localTime(r.finishedAt) >= from),
    )
    .reduce<(typeof runs.runs)[number] | null>(
      (a, r) => (!a || r.createdAt > a.createdAt ? r : a),
      null,
    )
  let outcome: PetResult['outcome'] | null = null
  if (!latest || latest.status === 'failed') outcome = 'failed'
  else if (latest.status === 'done') {
    outcome = latest.stopReason === 'awaiting_user' ? 'awaiting_user' : 'done'
  }
  if (!outcome || watching(id)) {
    dropResult(id)
    return
  }
  const result: PetResult = {
    conversationId: id,
    title: textOf(id),
    outcome,
    at: Date.now(),
  }
  setResults((list) => [...list.filter((r) => r.conversationId !== id), result])
  setBubble(result)
}

/**
 * 开始推导。由入口在挂载后调用，理由同 `observeSkins`：顶层 effect 会随 import 在单测中运行。
 */
export function observePet(): () => void {
  return createRoot((dispose) => {
    const since = new Map<string, number>()
    // 当前会话的会话流中最后一条用户消息：包括运行中加入队列、随后开始新一轮的消息。
    createEffect(
      on(
        () => {
          const id = state.activeConversation
          const last = transcript().findLast((item) => item.kind === 'user')
          return id && last ? { id, text: deriveConversationTitle(last.text) } : null
        },
        (latest) => {
          if (latest?.text) setPrompts((all) => new Map(all).set(latest.id, latest.text))
        },
      ),
    )
    createEffect(
      on(
        () => (inAppPet && prefs().place === 'hidden' ? null : [...state.busyConversations]),
        (ids) => {
          if (!ids) {
            since.clear()
            return
          }
          const now = Date.now()
          for (const id of ids) {
            if (!since.has(id)) {
              since.set(id, now)
              void loadPrompt(id)
            }
          }
          for (const [id, at] of [...since]) {
            if (ids.includes(id)) continue
            since.delete(id)
            void settle(id, at)
          }
        },
      ),
    )

    // 关闭应用内显示时，通用设置仍需显示设备的当前选择。
    const needsPack = createMemo(
      () => !inAppPet || prefs().place === 'app' || settingsPage() === 'general',
    )
    createEffect(
      on(
        () => state.connection === 'ready' && needsPack(),
        (ready) => {
          if (ready) void loadPack()
        },
      ),
    )
    createEffect(
      on(
        petsChange,
        (change) => {
          if (!change || !needsPack()) return
          if (!change.removed || saving) void loadPack()
          else if (change.id === prefs().pack) {
            revision++
            setPack(null)
            setPrefsSignal((p) => ({ ...p, pack: null }))
          }
        },
        { defer: true },
      ),
    )
    // 远程项目的工具结果不能更换桌面端的本机宠物。
    if (!inAppPet && !remoteTarget) {
      createEffect(
        on(
          petApply,
          (req) => {
            if (req) setPetPrefs({ pack: req.id })
          },
          { defer: true },
        ),
      )
    }

    // 用户回到窗口并正在查看某条会话时，它的结果视为已查看。
    const [attending, setAttending] = createSignal(!document.hidden && document.hasFocus())
    const sync = () => setAttending(!document.hidden && document.hasFocus())
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    document.addEventListener('visibilitychange', sync)
    onCleanup(() => {
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
      document.removeEventListener('visibilitychange', sync)
    })
    createEffect(() => {
      const id = state.activeConversation
      if (id && attending()) dropResult(id)
    })

    // 气泡到时收起。新结果到达时重新计时。
    createEffect(
      on(bubble, (b) => {
        if (!b) return
        const timer = setTimeout(() => {
          if (bubble() === b) setBubble(null)
        }, PET_BUBBLE_MS)
        onCleanup(() => clearTimeout(timer))
      }),
    )
    return dispose
  })
}
