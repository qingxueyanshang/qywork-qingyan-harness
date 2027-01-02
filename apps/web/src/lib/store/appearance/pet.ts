/**
 * 宠物：由运行状态派生的心情、未查看的结果、气泡与本机偏好。
 *
 * 不另记运行状态。「工作中」取 `busyConversations`，「操作电脑」取 `desktopTargets`；
 * 终态取自忙闲广播和重连快照。不要改为监听 `run.finished`：
 * 客户端只订阅当前会话的 run 事件，其他会话的终态不会到达。
 *
 * 「未查看结果」只记录用户是否查看过，与运行状态不重叠：用户正在查看该会话时不记录，
 * 查看或归档该会话时移除。
 *
 * 桌面端共用一份宠物状态。停靠时由输入框直接显示，独立窗口只显示主窗口推送的结果，
 * 不建立第二条事件连接，否则两处各有一份未查看结果，在一处打开会话后另一处无从得知。
 */

import {
  type AccountSettings,
  type ConversationResult,
  type ConversationSummary,
  type PetEntry as PetPackEntry,
  type PetState,
  todoProgress,
} from '@qywork/core'
import { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup } from 'solid-js'
import { androidHost, host, remoteTarget } from '../../devices/target.ts'
import { activateWorkspace, selectConversation } from '../actions.ts'
import { client } from '../client.ts'
import { cloudState } from '../cloud.ts'
import { homeClient, isLocalExecution } from '../devices.ts'
import { isDesktopShell } from '../shell.ts'
import { setState, state } from '../state.ts'
import { narrowScreen, panelMaximized, settingsPage, sidePanel, workspace } from '../ui.ts'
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
  /** 优先显示最近一条用户消息，消息尚未读取时显示会话标题。 */
  title: string
  outcome: ConversationResult['outcome']
  pendingBubble: boolean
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
let initialPack = localPet && !androidHost ? stored.pack : null
const [prefs, setPrefsSignal] = createSignal<PetPrefs>({ place: stored.place, pack: initialPack })
const CURRENT = '/api/personalization/pet'
const [results, setResults] = createSignal<readonly PetResult[]>([])
const [metas, setMetas] = createSignal<ReadonlyMap<string, ConversationMeta>>(new Map())

export const petPrefs = prefs
export const petResults = results
/** 气泡按到达顺序显示，收起后仍在未查看列表中保留。 */
export const petBubble = () => results().find((r) => r.pendingBubble) ?? null

/** undefined 表示尚未取得设备选择，只有 null 表示使用内置宠物。 */
const [pack, setPack] = createSignal<PetPackEntry | null | undefined>(undefined)
export const petPack = pack

const [selectionError, setPetSelectionError] = createSignal<string | null>(null)
export const petSelectionError = selectionError

/** 安卓查看电脑工作区时，选择仍来自电脑，同版本的动画优先使用手机已下载的原帧。 */
const onPhone = new WeakSet<PetPackEntry>()

/** 用户宠物包某一帧的直链。`v` 取修改时间，理由同 `skinImageUrl`。 */
export function petFrameUrl(entry: PetPackEntry, name: string): string {
  const prefix = inAppPet ? CURRENT : '/api/pets'
  const path = `${prefix}/${encodeURIComponent(entry.id)}/files/${encodeURIComponent(name)}`
  const source = onPhone.has(entry) ? homeClient : petClient
  return source.assetUrl(`${path}?v=${Math.round(entry.updatedAt)}`)
}

/** 安卓的宠物选择和可选列表都属于本次设备登记。 */
export function petLibraryIdentity() {
  if (!androidHost) return undefined
  const account = cloudState()
  return account?.state === 'signed_in' ? account.deviceId : account?.state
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
  const owner = petLibraryIdentity()
  const stale = () => owner !== petLibraryIdentity() || (pick === undefined && current !== revision)
  const pending = saving
  if (pending) await pending
  if (stale()) return
  const id = pick === undefined ? (initialPack ?? undefined) : pick
  const initialize = pick === undefined
  try {
    const entry = await petClient.api<PetPackEntry | null>(
      CURRENT,
      id === undefined
        ? { cache: 'no-store' }
        : { method: 'PUT', body: JSON.stringify({ id, initialize }) },
    )
    if (entry && androidHost && remoteTarget && cloudState()?.state === 'signed_in') {
      const cached = await homeClient
        .api<PetPackEntry | null>(CURRENT, { cache: 'no-store' })
        .catch(() => null)
      if (cached?.id === entry.id && cached.updatedAt === entry.updatedAt) onPhone.add(entry)
    }
    if (stale()) return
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
    if (stale() || (pick !== undefined && prefs().pack !== pick)) return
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

/** 手机服务在完整包落盘后广播选择；界面不以尚未下载的编号覆盖已有形象。 */
export async function applyAccountPet(settings: AccountSettings, current: () => boolean) {
  const { petVisible, petId } = settings
  if (petVisible !== undefined) {
    const place = petVisible ? (inAppPet ? 'app' : 'desktop') : 'hidden'
    if (prefs().place !== place) setPrefsSignal((p) => ({ ...p, place }))
  }
  if (androidHost || !localPet || petId === undefined || saving) return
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
    const owner = petLibraryIdentity()
    void choosePack(pack).then(() => {
      if (owner === petLibraryIdentity() && prefs().pack === pack && !selectionError())
        save?.({ petId: pack })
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

/** 运行中的顶层会话。子会话的运行属于派发它的会话，不单独列出。 */
function runningIds(): string[] {
  return state.busyConversations.filter((id) => {
    // 执行端只为主会话提供用户输入摘要。其他项目的摘要不依赖侧栏或项目查询。
    const meta = metaOf(id)
    return meta ? !meta.parent : !!state.busyPrompts[id]
  })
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
    title: state.busyPrompts[id] || titleOf(id),
    status: 'running',
  }))
  for (const r of [...results()].reverse()) {
    if (!running.includes(r.conversationId)) {
      rows.push({ conversationId: r.conversationId, title: r.title, status: r.outcome })
    }
  }
  return rows
}

/** 移除一条会话的未查看结果与气泡。 */
export function dropResult(id: string): void {
  setResults((list) => list.filter((r) => r.conversationId !== id))
}

/** 跨项目时直接选择目标会话，避免将临时选中的其他会话标为已读。 */
export async function openPetEntry(id: string): Promise<void> {
  const meta = await loadMeta(id)
  const target = meta?.workspace
  try {
    if (!target) throw new Error('无法读取会话所属项目')
    if (target.id !== workspace()?.id) await activateWorkspace(target, id)
    else await selectConversation(id)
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

function covered(narrow: boolean): boolean {
  return panelMaximized() || (narrow && sidePanel() !== null) || settingsPage() !== null
}

/** 项目切换期间先选中会话，列表和正文就绪后才视为已查看。 */
function readable(id: string): boolean {
  const history = state.views[id]?.history
  return (
    !!history &&
    (history.loading === null || history.loading === 'older') &&
    history.error?.phase !== 'initial' &&
    state.conversations.some((c) => c.id === id)
  )
}

/** 用执行端随终态确认的摘要，不受当前打开的会话和历史加载进度影响。 */
export function receivePetResult(id: string, settled: ConversationResult): void {
  if (inAppPet && prefs().place === 'hidden') return
  if (
    id === state.activeConversation &&
    !document.hidden &&
    document.hasFocus() &&
    !covered(narrowScreen()) &&
    readable(id)
  )
    return
  const result: PetResult = {
    conversationId: id,
    title: settled.title || titleOf(id),
    outcome: settled.outcome,
    pendingBubble: true,
  }
  setResults((list) => [...list.filter((r) => r.conversationId !== id), result])
}

/**
 * 开始推导。由入口在挂载后调用，理由同 `observeSkins`：顶层 effect 会随 import 在单测中运行。
 */
export function observePet(): () => void {
  return createRoot((dispose) => {
    // 关闭应用内显示时，通用设置仍需显示设备的当前选择。
    const needsPack = createMemo(
      () => !inAppPet || prefs().place === 'app' || settingsPage() === 'general',
    )
    if (androidHost) {
      createEffect(
        on(
          createMemo(petLibraryIdentity),
          () => {
            revision++
            setPack(undefined)
            setPetSelectionError(null)
            setPrefsSignal((p) => ({ ...p, pack: null }))
            if (state.connection === 'ready' && needsPack()) void loadPack()
          },
          { defer: true },
        ),
      )
    }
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

    const [narrow, setNarrow] = createSignal(narrowScreen())
    const resize = () => setNarrow(narrowScreen())
    const presence = () =>
      document.hidden ? 'hidden' : document.hasFocus() ? 'focused' : 'visible'
    const [page, setPage] = createSignal(presence())
    const sync = () => setPage(presence())
    window.addEventListener('resize', resize)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    document.addEventListener('visibilitychange', sync)
    onCleanup(() => {
      window.removeEventListener('resize', resize)
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
      document.removeEventListener('visibilitychange', sync)
    })
    const visible = createMemo(() => page() !== 'hidden' && !covered(narrow()))
    // 只有握手才整表替换摘要。单个任务开始或结束时，不重复查询其他任务的归属。
    createEffect(
      on(
        () => ({
          ids: new Set(inAppPet && prefs().place === 'hidden' ? [] : state.busyConversations),
          prompts: state.busyPrompts,
          hidden: page() === 'hidden',
        }),
        ({ ids, prompts, hidden }, previous) => {
          const refresh = prompts !== previous?.prompts || (previous.hidden && !hidden)
          for (const id of ids) {
            if (!refresh && previous?.ids.has(id)) continue
            if (results().some((r) => r.conversationId === id)) dropResult(id)
            if (prompts[id] || metas().has(id) || (inAppPet && hidden)) continue
            void loadMeta(id)
          }
        },
      ),
    )
    createEffect(() => {
      const id = state.activeConversation
      if (id && visible() && page() === 'focused' && readable(id)) dropResult(id)
    })

    // 独立桌宠在主窗口隐藏后仍可见。其他会话的结果变化不重置当前气泡的计时。
    const current = createMemo(() => (inAppPet && !visible() ? null : petBubble()))
    createEffect(() => {
      const item = current()
      if (!item) return
      const timer = setTimeout(() => {
        setResults((list) => list.map((r) => (r === item ? { ...r, pendingBubble: false } : r)))
      }, PET_BUBBLE_MS)
      onCleanup(() => clearTimeout(timer))
    })
    return dispose
  })
}
