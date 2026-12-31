/**
 * 界面偏好按本人账号同步。原生端的账号请求固定经本机，主站使用网页登录态。
 * 本机确认登录状态后选择偏好来源。账号首屏记录与未登录时的设备历史隔离。
 */

import {
  type AccountPreferencePatch,
  DEFAULT_UI_PREFERENCES,
  parseAccountPreferencesEntry,
  type UiPreferences,
  type UiPreferencesEntry,
} from '@qywork/core'
import { createEffect, createRoot, createSignal, on } from 'solid-js'
import { ApiError } from '../../client.ts'
import { androidHost, host } from '../../devices/target.ts'
import { cloudState, refreshCloudState } from '../cloud.ts'
import { awaitingDevice, homeClient, interfaceClient, isRemoteWorkspace } from '../devices.ts'
import { explainApiError } from '../settings.ts'
import { state } from '../state.ts'
import { applyTheme, readTheme, theme } from '../theme.ts'
import { applyFollowUpMode, followUpMode, readFollowUpMode, settingsPage } from '../ui.ts'
import { applyFontScale, fontScale, readFontScale } from './font-scale.ts'
import { applyAccountAppearance } from './personalization.ts'
import { bindAccountSettings } from './preferences/changes.ts'
import {
  applyAccountSettings,
  clearAccountSettings,
  desktopSettings,
} from './preferences/linked.ts'
import { clearAccountScreen, readAccountScreen, saveAccountScreen } from './preferences/screen.ts'

export const [preferencesError, setPreferencesError] = createSignal<string | null>(null)

// 网页没有本机的账号首屏记录。首次读取与连接设备并行，失败时仍可进入工作区。
const [screenReady, setScreenReady] = createSignal(host !== 'cloud')
export { screenReady }

const CREDITS_KEY = 'qywork.hideChatCredits'
const MIGRATION_KEY = 'qywork.preferences.migrationDevice'
const DRAFT_SAVE_MS = 250
const CHANGED_KEY = 'qywork.preferences.changed'
const REFRESH_MS = 30_000
const THROTTLE_MS = 1_000

/** 首次取得偏好前不显示对话金额。 */
const [hideChatCredits, setHideChatCredits] = createSignal<boolean>()
export { hideChatCredits }

function stored(): UiPreferences {
  let hide = false
  try {
    hide = localStorage.getItem(CREDITS_KEY) === 'true'
  } catch {}
  return {
    theme: readTheme(),
    fontScale: readFontScale(),
    followUpMode: readFollowUpMode(),
    hideChatCredits: hide,
  }
}

function current(): UiPreferences {
  return {
    theme: theme(),
    fontScale: fontScale(),
    followUpMode: followUpMode(),
    hideChatCredits: hideChatCredits() ?? DEFAULT_UI_PREFERENCES.hideChatCredits,
  }
}

function apply(p: UiPreferences, persist: boolean): void {
  if (p.theme !== theme()) applyTheme(p.theme, persist)
  if (p.fontScale !== fontScale()) applyFontScale(p.fontScale, persist)
  applyFollowUpMode(p.followUpMode, persist)
  setHideChatCredits(p.hideChatCredits)
}

function isDefault(p: UiPreferences): boolean {
  return (Object.keys(DEFAULT_UI_PREFERENCES) as (keyof UiPreferences)[]).every(
    (key) => p[key] === DEFAULT_UI_PREFERENCES[key],
  )
}

/** 设备历史没有账号字段。仅首次登记的本人设备可导入，无法确认归属时不导入。 */
function claimHistory(deviceId: string): boolean {
  try {
    if (!localStorage.getItem(MIGRATION_KEY)) localStorage.setItem(MIGRATION_KEY, deviceId)
    return localStorage.getItem(MIGRATION_KEY) === deviceId
  } catch {
    return false
  }
}

type Source = 'identity' | 'account' | 'device' | 'browser'
type Patch = AccountPreferencePatch

/** 账号变更时整体替换。定时器、在途响应和设备推送均不得跨账号生效。 */
function session(deviceId: string | null, email: string | null, initialize = false) {
  return {
    deviceId,
    email,
    source: (host === 'cloud' || deviceId ? 'account' : 'device') as Source,
    initialize,
    refreshAfter: null as (() => void) | null,
    loaded: false,
    appliedAt: -1,
    nextRead: 0,
    busy: null as { kind: 'read' | 'write'; task: Promise<void> } | null,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    pending: null as Patch | null,
    revision: 0,
  }
}

type Session = ReturnType<typeof session>
let active = session(null, null)

/** 原生请求以本人设备标识约束登录态；主站不附带项目编号、设备令牌或执行端地址。 */
async function request(s: Session, patch?: Patch, initialize = false): Promise<UiPreferencesEntry> {
  const init: RequestInit = { signal: AbortSignal.timeout(25_000) }
  if (patch) {
    init.method = 'PUT'
    init.body = JSON.stringify(patch)
    init.keepalive = true
  }
  if (s.source === 'device') return interfaceClient.api('/api/preferences', init)
  init.headers = {
    ...(s.deviceId ? { 'X-QyWork-Device-Id': s.deviceId } : {}),
    ...(initialize ? { 'If-None-Match': '*' } : {}),
  }
  init.credentials = 'same-origin'
  init.cache = 'no-store'
  const path = host === 'cloud' ? '/api/me/ui-preferences' : '/api/cloud/ui-preferences'
  const entry = await homeClient.api<UiPreferencesEntry>(path, init).catch((e: unknown) => {
    if (s === active && e instanceof ApiError && e.status === 401) {
      // 登录失效或其他窗口已切换账号。旧草稿不得以新的登录态重发。
      clearTimeout(s.timer)
      s.timer = undefined
      s.pending = null
      if (s.deviceId) {
        clearAccountScreen()
        void refreshCloudState().catch(() => {})
      } else {
        clearAccountSettings()
        apply(DEFAULT_UI_PREFERENCES, false)
        setHideChatCredits(undefined)
      }
    }
    throw e
  })
  const parsed = parseAccountPreferencesEntry(entry)
  if (!parsed.ok) throw new Error('云端界面偏好无效')
  if (patch && s === active) {
    // 同源窗口仅广播变更，不传递偏好内容或账号标识。
    try {
      localStorage.setItem(CHANGED_KEY, String(entry.updatedAt))
    } catch {}
  }
  return parsed.value
}

async function read(s: Session): Promise<UiPreferencesEntry | null> {
  try {
    return await request(s)
  } catch (e) {
    // 只有明确不支持接口时才使用设备偏好。连接中断不改变已有偏好的归属。
    if (
      s !== active ||
      s.source !== 'account' ||
      s.loaded ||
      !(e instanceof ApiError) ||
      ![404, 405, 501].includes(e.status)
    )
      throw e
    bindAccountSettings(undefined)
    if (s.deviceId) {
      clearAccountScreen()
      clearAccountSettings()
    }
    s.source = awaitingDevice() ? 'browser' : 'device'
    if (s.source === 'browser') return { preferences: stored(), updatedAt: 0 }
    if (host === 'cloud' && state.connection !== 'ready') return null
    return request(s)
  }
}

/** 只有曾使用过的电脑可以导入历史。手机或网页先保存的字段由云端优先保留。 */
async function initial(s: Session, entry: UiPreferencesEntry): Promise<UiPreferencesEntry> {
  if (host !== 'local') return entry
  if (s.source === 'account') {
    if (!s.initialize || s.loaded || (entry.desktopImported ?? entry.updatedAt > 0)) return entry
    const [local, options] = await Promise.all([
      homeClient.api<UiPreferencesEntry>('/api/preferences', {
        signal: AbortSignal.timeout(25_000),
      }),
      desktopSettings(),
    ])
    if (s !== active) return entry
    const history = local.updatedAt ? local.preferences : stored()
    if (isDefault(history) && !Object.keys(options).length) return entry
    return request(s, { ...history, ...options }, true)
  }
  if (entry.updatedAt !== 0) return entry
  const history = stored()
  return isDefault(history) || s.pending ? entry : request(s, history)
}

function display(s: Session, entry: UiPreferencesEntry): void {
  if (s.source === 'account' && s.deviceId) saveAccountScreen(s.deviceId, entry)
  apply({ ...entry.preferences, ...s.pending }, s.source !== 'account')
}

async function accept(s: Session, entry: UiPreferencesEntry): Promise<void> {
  s.loaded = true
  setPreferencesError(null)
  display(s, entry)
  if (s.source !== 'account' || s.pending || !entry.settings || s.appliedAt === entry.updatedAt)
    return
  const current = () => active === s && !s.pending
  await applyAccountSettings(entry.settings, s.deviceId, current)
  if (current()) s.appliedAt = entry.updatedAt
}

/** 在途请求期间有新修改时优先提交；其他窗口的变更仅触发一次核对。 */
function release(s: Session, retryLater = false): void {
  s.busy = null
  if (s !== active || retryLater) return
  if (s.pending) return void flush(s)
  s.refreshAfter?.()
  s.refreshAfter = null
}

function load(s: Session): void {
  if (s.busy || s.source === 'browser') return
  if (s.loaded && s.pending) return void flush(s)
  s.busy = { kind: 'read', task: loadEntry(s) }
}

async function loadEntry(s: Session): Promise<void> {
  s.nextRead = Date.now() + THROTTLE_MS
  const revision = s.revision
  try {
    if (s.source === 'identity') return await refreshCloudState()
    let entry = await read(s)
    if (!entry || s !== active || revision !== s.revision) return
    try {
      entry = await initial(s, entry)
    } catch (e) {
      // 导入失败不应阻止已保存的账号偏好生效，也不应将默认配置写回尚未导入的电脑。
      if (s === active && s.source === 'account' && !(e instanceof ApiError && e.status === 401))
        display(s, entry)
      throw e
    }
    if (s !== active || revision !== s.revision) return
    await accept(s, entry)
  } catch (e) {
    if (s === active && revision === s.revision) setPreferencesError(explainApiError(e, '读取失败'))
  } finally {
    if (host === 'cloud' && s === active) setScreenReady(true)
    release(s)
  }
}

/** 同一账号串行提交。较早保存的答复只能更新后续编辑未涉及的字段。 */
function flush(s: Session): void {
  if (s !== active || s.busy || s.timer !== undefined || !s.pending || s.source === 'identity')
    return
  const patch = s.pending
  s.pending = null
  if (s.source === 'browser') {
    try {
      localStorage.setItem(CREDITS_KEY, String(hideChatCredits() === true))
    } catch {}
    return
  }
  s.busy = { kind: 'write', task: submit(s, patch) }
}

async function submit(s: Session, patch: Patch): Promise<void> {
  let retryLater = false
  let saved = false
  try {
    const entry = await request(s, patch)
    saved = true
    if (s !== active) return
    await accept(s, entry)
  } catch (e) {
    if (s !== active) return
    setPreferencesError(explainApiError(e, '保存失败'))
    // 只在本人设备上保留未送达的字段，等待下一次正常刷新。配置应用失败不重复提交。
    if (
      !saved &&
      s.source === 'account' &&
      s.deviceId &&
      ((e instanceof ApiError && (e.status === 0 || e.status >= 500)) ||
        (e instanceof DOMException && e.name === 'TimeoutError'))
    ) {
      s.pending = merge(patch, s.pending)
      retryLater = true
    }
    if (s.source === 'device' && !s.pending) {
      const entry = await request(s).catch(() => null)
      if (entry && s === active && !s.pending) apply(entry.preferences, true)
    }
  } finally {
    release(s, retryLater)
  }
}

function saveNow(s: Session) {
  clearTimeout(s.timer)
  s.timer = undefined
  flush(s)
}

/** 只在有编辑时等待。读取期间产生的编辑由 release 在读取结束后提交。 */
async function saveBeforeReload(s: Session) {
  if (!s.pending && s.busy?.kind !== 'write') return
  saveNow(s)
  while (s === active && s.busy && (s.pending || s.busy.kind === 'write')) await s.busy.task
}

/** 立即应用到本端，停顿后只提交改动的字段。 */
export function editPreferences(patch: Partial<UiPreferences>): void {
  apply({ ...current(), ...patch }, active.source === 'device' || active.source === 'browser')
  enqueue(active, patch)
}

function merge(earlier: Patch | null, later: Patch | null): Patch {
  const patch = { ...earlier, ...later }
  if (earlier?.modelEfforts && later?.modelEfforts)
    patch.modelEfforts = { ...earlier.modelEfforts, ...later.modelEfforts }
  return patch
}

function enqueue(s: Session, patch: Patch) {
  if (s !== active || !Object.keys(patch).length) return
  s.pending = merge(s.pending, patch)
  clearTimeout(s.timer)
  s.timer = setTimeout(() => {
    s.timer = undefined
    flush(s)
  }, DRAFT_SAVE_MS)
}

/** 仅设备偏好接收 `preferences.changed`，在途读取的版本早于推送。 */
export function receivePreferences(p: UiPreferences): void {
  if (active.source !== 'device' || active.busy?.kind === 'write' || active.pending) return
  active.revision++
  apply(p, true)
}

function selectAccount(account: ReturnType<typeof cloudState>): boolean {
  if (!account) return false
  const signed = account.state === 'signed_in' ? account : null
  // 暂时无法访问账号服务时会缺少设备标识，不等同于退出。
  const waiting = signed && !signed.deviceId && signed.credits === null
  if (
    waiting &&
    (active.source === 'identity' ||
      (active.deviceId && (!signed.email || signed.email === active.email)))
  )
    return false
  const deviceId = signed?.deviceId || null
  const email = signed?.email ?? null
  if (active.source !== 'identity' && deviceId === active.deviceId && email === active.email)
    return false
  const screen = readAccountScreen()
  const same = deviceId && screen?.deviceId === deviceId
  const pending = active.source === 'identity' && (same || !screen) ? active.pending : null
  clearTimeout(active.timer)
  if (active.source === 'account' || (screen && !same)) clearAccountSettings()
  if (same) {
    apply({ ...screen.preferences, ...pending }, false)
    applyAccountAppearance(screen.appearance)
  } else {
    clearAccountScreen()
    if (screen || active.source === 'account')
      apply({ ...(signed ? DEFAULT_UI_PREFERENCES : stored()), ...pending }, false)
    setHideChatCredits(undefined)
  }
  active = session(deviceId, email, !!deviceId && !androidHost && claimHistory(deviceId))
  if (waiting) active.source = 'identity'
  active.pending = pending
  setPreferencesError(null)
  return true
}

/** 前台与网络恢复共用一次读取。跨设备没有偏好推送，仅可见窗口定期核对。 */
export function observePreferences(): () => void {
  // 未确认身份时只恢复外观，不启用上次登录的提交权限、金额显示和跟进方式。
  if (host === 'local') {
    active.source = 'identity'
    const screen = readAccountScreen()
    if (screen) {
      applyTheme(screen.preferences.theme, false)
      applyFontScale(screen.preferences.fontScale, false)
      applyAccountAppearance(screen.appearance)
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const visible = () => document.visibilityState === 'visible' && navigator.onLine !== false
  const refresh = () => {
    const s = active
    if (s.source !== 'account' && s.source !== 'identity') return
    if (!visible() || timer !== undefined || s.busy) return
    const wait = s.nextRead - Date.now()
    if (wait <= 0) return load(s)
    timer = setTimeout(() => {
      timer = undefined
      if (s === active && visible()) load(s)
    }, wait)
  }
  const changed = (event: StorageEvent) => {
    if (event.key !== CHANGED_KEY || active.source !== 'account') return
    if (active.busy || active.pending) active.refreshAfter = refresh
    else refresh()
  }
  const save = () => saveNow(active)
  const visibility = () => (document.visibilityState === 'hidden' ? save() : refresh())
  window.addEventListener('focus', refresh)
  window.addEventListener('online', refresh)
  window.addEventListener('storage', changed)
  window.addEventListener('pagehide', save)
  document.addEventListener('visibilitychange', visibility)
  const interval = setInterval(refresh, REFRESH_MS)
  const dispose = createRoot((end) => {
    // 打开设置时读取其他设备最近的修改，不等待下一次定时刷新。
    createEffect(
      on(
        settingsPage,
        (page) => {
          if (page) refresh()
        },
        { defer: true },
      ),
    )
    createEffect(
      on(
        [() => state.connection === 'ready', () => (host === 'local' ? cloudState() : null)],
        ([ready, account], previous) => {
          const switched = selectAccount(account)
          if (switched) {
            clearTimeout(timer)
            timer = undefined
          }
          // 首次登录状态由宿主读取。未确认时不加载设备偏好，也不把本机历史写入账号。
          if (active.source === 'identity') {
            bindAccountSettings(undefined)
            return
          }
          if (!previous || switched) {
            const s = active
            if (s.source === 'account')
              bindAccountSettings(
                (patch) => enqueue(s, patch),
                () => saveBeforeReload(s),
              )
            else bindAccountSettings(undefined)
            if (ready || active.source === 'account' || (host === 'local' && isRemoteWorkspace()))
              load(active)
          } else if (
            ready &&
            !previous[0] &&
            (active.source === 'device' || !isRemoteWorkspace())
          ) {
            load(active)
          }
        },
      ),
    )
    return end
  })
  return () => {
    dispose()
    clearInterval(interval)
    clearTimeout(timer)
    clearTimeout(active.timer)
    if (active.source === 'account') clearAccountSettings()
    active = session(null, null)
    if (host === 'cloud') setScreenReady(false)
    bindAccountSettings(undefined)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', refresh)
    window.removeEventListener('storage', changed)
    window.removeEventListener('pagehide', save)
    document.removeEventListener('visibilitychange', visibility)
  }
}
