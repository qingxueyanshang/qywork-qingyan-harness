/**
 * 多设备工作区：设备目录、当前执行目标的连接与切换。
 *
 * - 设备目录与打开设备只经 `homeClient` 请求初始宿主，不经正在操作的设备。
 * - 打开设备取得的令牌期限为 15 分钟，到期前重新打开设备更换；每次打开都由云端重新验证本人权限，
 *   撤销后不能凭旧令牌继续。
 * - 切换到另一台设备以重新加载本页完成（`devices/target.ts`）。提交之前任何一步失败，页面保持原项目与草稿。
 *
 * 本模块不引用 `settings.ts` 与 `actions.ts`：两者都依赖它。需要两者的操作在 `projects.ts`。
 */

import { decodePairingUrl } from '@qywork/core'
import { createEffect, createRoot, createSignal } from 'solid-js'
import { ApiError, type Endpoint } from '../client.ts'
import { type Device, deviceReachable, markUnknown, mergeDirectory } from '../devices/directory.ts'
import { watchMedia } from '../devices/media.ts'
import {
  commitTarget,
  forgetTarget,
  host,
  navigation,
  purgeDeviceRecords,
  type RemoteGrant,
  remoteTarget,
  signInAgain,
  takeGrant,
  takeInitialDevices,
} from '../devices/target.ts'
import { discardSession, sessionSignal } from '../session.ts'
import { flushAccountSettings } from './appearance/preferences/changes.ts'
import { client, homeClient, requestClient } from './client.ts'
import { purgePanelRecords } from './panel-record.ts'
import { setState, state } from './state.ts'

export { homeClient }

/** 本页是否由本机宿主提供。设备目录与登录验证只由初始宿主处理。 */
export const hasLocalHost = (): boolean => host === 'local'

/** 本页的宿主自己有项目。网页工作区没有，新建项目须选择一台设备。 */
export const hasOwnProjects = (): boolean => host !== 'cloud'

/** 当前项目是否在另一台设备上。 */
export const isRemoteWorkspace = (): boolean => remoteTarget !== null

export { isLocalExecution, targetFeatures } from '../devices/features.ts'

/** 网页工作区还没有可以打开的项目：没有连接，只显示设备上的项目。 */
export const awaitingDevice = (): boolean => host === 'cloud' && remoteTarget === null

/** 原生客户端保留本机账号与显示偏好，网页使用已授权的设备。 */
export const interfaceClient = hasLocalHost() ? homeClient : client

/** 令牌使用达到该时长后更换，早于 15 分钟的期限。 */
const RENEW_MS = 12 * 60_000
/** 页面可见时刷新目录的间隔。 */
const REFRESH_MS = 15_000
/** 打开设备与核对项目的时限。 */
const REQUEST_MS = 20_000
/** 新令牌在该时长内即被拒绝时按失败处理，间隔后再打开，不立即重复请求。 */
const REJECTED_MS = 10_000
const RETRY_MS = [5_000, 10_000, 30_000, 60_000]

const NOTICE_KEY = 'qywork.devices.notice'

// ───────────────────────── 目录 ─────────────────────────

interface Directory {
  /** 云端确认的本机标识；未登录、未验证本人身份或没有本机时为 null。 */
  selfId: string | null
  devices: Device[]
}

const EMPTY: Directory = { selfId: null, devices: [] }

/** 切换设备会重新加载页面，记录使侧栏在目录返回之前保持原样。 */
const [directory, setDirectory] = sessionSignal<Directory>('qywork.devices', EMPTY)

/** 本机以外的设备。 */
export const devices = (): readonly Device[] => directory().devices

/** 当前是否可以打开该设备。正在操作的设备以连接状态为准：目录可能晚一个刷新周期。 */
export function reachable(device: Device): boolean {
  if (device.id === remoteTarget?.deviceId && state.connection === 'ready') return true
  return deviceReachable(device)
}

async function readDirectory(): Promise<Directory> {
  const signal = AbortSignal.timeout(REQUEST_MS)
  if (host === 'cloud') {
    const list =
      takeInitialDevices() ??
      (await homeClient.api<Device[]>('/api/devices?projects=1', { signal }))
    return { selfId: null, devices: list }
  }
  const { deviceId, devices: list } = await homeClient.api<{
    deviceId: string | null
    devices: Device[]
  }>('/api/cloud/devices', { signal })
  // 本机标识未确认时不合并远程项目：无法排除其中一台就是本机。
  if (!deviceId) return EMPTY
  return { selfId: deviceId, devices: list.filter((d) => d.id !== deviceId) }
}

let latest = 0
let reading = 0

/** 重新读取设备目录。登录、退出与修改远程访问之后调用。不抛出。 */
export async function refreshDevices(): Promise<void> {
  if (host === 'direct') return
  const request = ++latest
  reading++
  try {
    const next = await readDirectory()
    if (request === latest) applyDirectory(next)
  } catch (e) {
    if (request !== latest) return
    if (!(e instanceof ApiError && e.status === 401)) {
      setDirectory((d) => ({ ...d, devices: markUnknown(d.devices) }))
    } else if (host === 'cloud') signInAgain()
    else applyDirectory(EMPTY)
  } finally {
    reading--
  }
}

/** 应用目录，并清除已移除或关闭远程访问的设备留在本页的草稿与会话记录。 */
function applyDirectory(next: Directory): void {
  // 换了账号时不沿用上一个账号的项目。
  const previous = next.selfId === directory().selfId ? directory().devices : []
  setDirectory({ selfId: next.selfId, devices: mergeDirectory(previous, next.devices) })
  const allowed = new Set(next.devices.filter((d) => d.remote !== false).map((d) => d.id))
  const revoked = remoteTarget !== null && !allowed.has(remoteTarget.deviceId)
  if (revoked || (switchingTo && !allowed.has(switchingTo))) cancelSwitch()
  if (revoked) discardSession()
  purgeDeviceRecords(allowed)
  purgePanelRecords(allowed)
  if (remoteTarget && revoked) leaveTarget(remoteTarget.name)
}

// ───────────────────────── 当前目标的连接 ─────────────────────────

async function openDevice(deviceId: string): Promise<RemoteGrant> {
  const id = encodeURIComponent(deviceId)
  const path = host === 'cloud' ? `/api/devices/${id}/open` : `/api/cloud/devices/${id}/open`
  const { url } = await homeClient.api<{ url: string }>(path, {
    method: 'POST',
    signal: AbortSignal.timeout(REQUEST_MS),
  })
  const pairing = decodePairingUrl(url)
  if (!pairing) throw new Error('无法访问设备')
  return { base: pairing.url, token: pairing.token, issuedAt: Date.now() }
}

const endpointOf = (grant: RemoteGrant): Endpoint => ({
  base: grant.base,
  token: grant.token,
  origin: homeClient.origin,
})

/** 固定到一个项目的请求，用于非当前设备上的项目菜单。每次重新打开设备，不保留令牌。 */
export async function requestDevice(deviceId: string, workspaceId: string) {
  return requestClient(endpointOf(await openDevice(deviceId)), workspaceId)
}

let opening = false
let failures = 0
let boundAt = 0
let openTimer: ReturnType<typeof setTimeout> | undefined

function openLater(renewing: boolean, ms: number): void {
  clearTimeout(openTimer)
  openTimer = setTimeout(() => void openTarget(renewing), ms)
}

/** 打开设备的失败说明。主站与本机宿主的响应格式不同，按状态码给出同一说明。 */
const DEVICE_ERRORS: Record<number, string> = {
  0: '无法连接',
  401: '登录已失效，请重新登录 QyWork',
  404: '设备不存在',
  409: '设备离线',
  504: '设备未响应',
}

function deviceError(e: unknown): string {
  if (e instanceof ApiError) return DEVICE_ERRORS[e.status] ?? e.message
  if (e instanceof DOMException) return '设备未响应'
  return e instanceof Error ? e.message : String(e)
}

/**
 * 打开当前目标并连接。`renewing` 为到期前更换令牌，失败时原连接继续使用到令牌到期，由连接层报告状态。
 */
async function openTarget(renewing: boolean): Promise<void> {
  if (!remoteTarget || opening) return
  opening = true
  clearTimeout(openTimer)
  try {
    const handed = takeGrant()
    const fresh = handed !== null && Date.now() - handed.issuedAt < RENEW_MS
    const grant = fresh ? handed : await openDevice(remoteTarget.deviceId)
    if (renewing) client.renew(endpointOf(grant))
    else {
      client.bind(endpointOf(grant))
      client.connect()
    }
    boundAt = Date.now()
    openLater(true, RENEW_MS - (boundAt - grant.issuedAt))
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0
    if (status === 401 && host === 'cloud') return signInAgain()
    // 登录失效或设备已移除：以目录为准，确认后由 `applyDirectory` 离开该设备。
    if (status === 401 || status === 404) void refreshDevices()
    if (!renewing || client.terminated)
      setState({ connection: 'offline', connectionDetail: deviceError(e), desktopTargets: [] })
    openLater(renewing, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!)
  } finally {
    opening = false
  }
}

/** 建立本页的连接。由入口在挂载后调用一次。 */
export function connectWorkspace(): void {
  if (remoteTarget) void openTarget(false)
  else if (!awaitingDevice()) client.connect()
}

/**
 * 握手被拒：令牌到期、设备重启或访问已关闭，重新打开设备取得新令牌。返回假时不是远程目标，由连接层报告未配对。
 */
export function recoverAccess(): boolean {
  if (!remoteTarget) return false
  const rejected = Date.now() - boundAt < REJECTED_MS
  openLater(false, rejected ? RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]! : 0)
  return true
}

/** 访问已撤销：停止连接并重新加载，回到本机；网页工作区改选其他设备。 */
function leaveTarget(name: string): void {
  clearTimeout(openTimer)
  client.frozen = true
  client.close()
  forgetTarget()
  try {
    sessionStorage.setItem(NOTICE_KEY, `无法继续访问「${name}」，已离开该设备上的项目`)
  } catch {
    // 隐私模式下没有存储，只缺少这条说明。
  }
  navigation.reload()
}

/** 显示上一次加载留下的说明。 */
function showLeaveNotice(): void {
  try {
    const message = sessionStorage.getItem(NOTICE_KEY)
    if (!message) return
    sessionStorage.removeItem(NOTICE_KEY)
    setState('notice', { reason: 'restore_failed', message })
  } catch {}
}

/**
 * 页面可见时保持目录与连接最新：定时、回到前台、网络恢复与连接可用时刷新。
 * 没有登录的本机不定时请求，登录后由账号一侧调用 `refreshDevices`。
 */
export function watchDevices(): () => void {
  if (host === 'direct') return () => {}
  showLeaveNotice()
  const visible = () => document.visibilityState === 'visible'
  const refresh = () => {
    if (visible() && reading === 0) void refreshDevices()
  }
  const resume = () => {
    if (visible() && state.connection === 'offline') void openTarget(false)
    refresh()
  }
  const timer = setInterval(() => {
    if (host === 'cloud' || remoteTarget || directory().selfId) refresh()
  }, REFRESH_MS)
  window.addEventListener('focus', refresh)
  window.addEventListener('online', resume)
  document.addEventListener('visibilitychange', resume)
  const stopMedia = remoteTarget ? watchMedia() : () => {}
  const dispose = createRoot((end) => {
    createEffect(() => {
      if (state.connection !== 'ready') return
      failures = 0
      refresh()
    })
    return end
  })
  // 本机项目等连接可用后读取：桌面外壳先于服务启动，首个请求可能早于服务开始监听。
  if (host === 'cloud' || remoteTarget) refresh()
  return () => {
    clearInterval(timer)
    clearTimeout(openTimer)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', resume)
    document.removeEventListener('visibilitychange', resume)
    stopMedia()
    dispose()
  }
}

// ───────────────────────── 切换 ─────────────────────────

const [switching, setSwitching] = createSignal(false)

/** 正在切换到另一台设备：不得发送消息或开始上传。 */
export const switchingDevice = switching

/** 每次切换递增。响应到达时已变，说明用户改选了其他项目，该响应作废。 */
let switchSeq = 0
/** 目录撤权时一并作废尚在确认的远程目标，不能由迟到的回执恢复授权。 */
let switchingTo: string | null = null

/** 放弃进行中的切换，恢复原项目的发送。用户改选其他项目时调用。 */
export function cancelSwitch(): void {
  switchSeq++
  switchingTo = null
  client.frozen = false
  setSwitching(false)
}

/**
 * 切换到另一台设备上的项目，`deviceId` 为 null 时回到本机。
 *
 * 先由目标设备确认项目，再提交目标并重新加载本页；确认之前指令一律不发出（`client.frozen`）。
 * 失败时恢复原项目的发送并抛出，草稿不受影响。
 */
export async function switchDevice(
  deviceId: string | null,
  input: { id: string } | { name?: string; path?: string },
): Promise<void> {
  cancelSwitch()
  const seq = switchSeq
  switchingTo = deviceId
  client.frozen = true
  setSwitching(true)
  try {
    const grant =
      deviceId === null
        ? null
        : await openDevice(deviceId).catch((e: unknown) => {
            throw new Error(deviceError(e))
          })
    if (seq !== switchSeq) return
    const via = grant ? requestClient(endpointOf(grant)) : homeClient
    const { workspace: ws } = await via.api<{
      workspace: { id: string; name: string; rootPath: string }
    }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(REQUEST_MS),
    })
    if (seq !== switchSeq) return
    if ('id' in input && ws.id !== input.id) throw new Error('项目不存在')
    // 页面重载会中断尚未提交的偏好编辑。等待期间仍允许改选项目。
    await flushAccountSettings?.()
    if (seq !== switchSeq) return
    const project = { id: ws.id, root: ws.rootPath, name: ws.name }
    if (deviceId === null || !grant) return commitTarget(null, project)
    const device = devices().find((d) => d.id === deviceId)
    commitTarget(
      { deviceId, name: device?.name ?? '', platform: device?.platform ?? '' },
      project,
      grant,
    )
  } catch (e) {
    if (seq !== switchSeq) return
    cancelSwitch()
    void refreshDevices()
    throw e instanceof DOMException ? new Error(deviceError(e)) : e
  }
}
