/**
 * 本页的宿主与执行目标，页面加载时确定，此后不变。
 *
 * 切换到另一台设备时写入新目标并重新加载本页：旧页面的请求、定时器与回调随页面终止，迟到的响应没有写入新设备
 * 状态的途径。不要改为在同一页面中替换连接：各模块中按项目或会话 id 缓存的状态需要逐个清除，遗漏一处即混入另一台设备的内容。
 *
 * 加载的始终是本页自身的地址，不打开设备返回的页面：桌面外壳向本页提供系统能力，设备上的脚本不得在其中执行。
 *
 * 本模块只引用同目录的 `directory.ts`，不引用 `store/`：`session.ts` 与 `client.ts` 都依赖它。
 */

import { type Device, pickInitial } from './directory.ts'

/**
 * - `local`：由本机的 `qy serve` 提供（桌面外壳、安卓外壳、本机回环地址）。
 * - `cloud`：主站的网页工作区，没有本机。
 * - `direct`：从云端直接打开的设备页面，只操作该设备。
 */
export type Host = 'local' | 'cloud' | 'direct'

export interface DeviceTarget {
  deviceId: string
  name: string
  platform: string
}

/** 远程令牌与取得时刻。令牌由目标设备签发，期限固定，不随重连延长。 */
export interface RemoteGrant {
  base: string
  token: string
  issuedAt: number
}

export interface TargetProject {
  id: string
  root: string
  name: string
}

const TARGET_KEY = 'qywork.target'
const GRANT_KEY = 'qywork.target.grant'
const LAST_KEY = 'qywork.cloud.last'
const WORKSPACE_KEY = 'qywork.workspace'

interface PageGlobals {
  __QYWORK__?: { token?: string }
  __QYWORK_ANDROID__?: boolean
  __QYWORK_CLOUD__?: boolean
  __QYWORK_CLOUD_DEVICES__?: Device[]
}

const page = globalThis as PageGlobals

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * 嵌入在其他页面中，或来自回环地址以外的页面一律不是本机：设备页面经云端打开时使用同一份界面代码，
 * 按本机处理会把目标设备的账号接口当作本机的账号接口。
 */
function detectHost(): Host {
  if (typeof location === 'undefined') return 'local'
  if (page.__QYWORK_CLOUD__ === true || location.pathname?.startsWith('/cloud/workspace'))
    return 'cloud'
  if (page.__QYWORK__?.token) return 'local'
  const framed = typeof window !== 'undefined' && window.parent !== window
  return !framed && LOOPBACK.has(location.hostname) ? 'local' : 'direct'
}

export const host: Host = detectHost()

/** 安卓外壳中的本机页面。地址参数只在本机页面上有效，设备页面的地址由他人给出。 */
export const androidHost: boolean =
  host === 'local' &&
  (page.__QYWORK_ANDROID__ === true ||
    (typeof location !== 'undefined' &&
      new URLSearchParams(location.search ?? '').get('android') === '1'))

function read<T>(storage: () => Storage, key: string): T | null {
  try {
    const raw = storage().getItem(key)
    return raw === null ? null : (JSON.parse(raw) as T)
  } catch {
    // 隐私模式下存储不可用：按没有记录处理，页面回到本机。
    return null
  }
}

const scopeOf = (deviceId: string) => `@${deviceId}/`

/** 目标最后写入：之前任何一步失败时，刷新后仍为原目标。 */
function storeTarget(target: DeviceTarget, project: TargetProject, grant?: RemoteGrant): void {
  sessionStorage.setItem(scopeOf(target.deviceId) + WORKSPACE_KEY, JSON.stringify(project))
  if (grant)
    sessionStorage.setItem(GRANT_KEY, JSON.stringify({ ...grant, deviceId: target.deviceId }))
  sessionStorage.setItem(TARGET_KEY, JSON.stringify(target))
}

/** 网页登录失效：转到登录页，登录后回到工作区入口。 */
export function signInAgain(): void {
  location.assign('/login?next=%2Fcloud')
}

/**
 * 网页工作区首次打开时没有目标，在其余模块加载之前按目录选定，不需要再次加载页面。
 * 目录留在全局变量中，由设备目录首次读取时取用。
 */
async function chooseCloudTarget(): Promise<DeviceTarget | null> {
  if (!page.__QYWORK_CLOUD_DEVICES__) {
    const res = await fetch('/api/devices?projects=1').catch(() => null)
    if (res?.status === 401) signInAgain()
    if (!res?.ok) return null
    page.__QYWORK_CLOUD_DEVICES__ = (await res.json()) as Device[]
  }
  const picked = pickInitial(
    page.__QYWORK_CLOUD_DEVICES__,
    read(() => localStorage, LAST_KEY),
  )
  if (!picked) return null
  const { id: deviceId, name, platform } = picked.device
  const target = { deviceId, name, platform }
  try {
    storeTarget(target, { id: picked.project.id, root: '', name: picked.project.name })
  } catch {
    return null
  }
  return target
}

async function resolveTarget(): Promise<DeviceTarget | null> {
  if (host === 'direct' || typeof sessionStorage === 'undefined') return null
  const saved = read<DeviceTarget>(() => sessionStorage, TARGET_KEY)
  if (saved?.deviceId) return saved
  return host === 'cloud' ? chooseCloudTarget() : null
}

/** 本页操作的另一台设备；操作本机，或网页工作区尚无可用设备时为 null。 */
export const remoteTarget: DeviceTarget | null = await resolveTarget()

/** 页面记录的键。远程目标带设备前缀，本机沿用原键。 */
export function scopedKey(key: string): string {
  return remoteTarget ? scopeOf(remoteTarget.deviceId) + key : key
}

/** 首次读取目录时取用入口页或 `chooseCloudTarget` 已取得的目录，只能取一次。 */
export function takeInitialDevices(): Device[] | null {
  const list = page.__QYWORK_CLOUD_DEVICES__ ?? null
  delete page.__QYWORK_CLOUD_DEVICES__
  return list
}

/** 取出切换时交接的令牌。取出即删除：此后刷新页面须重新验证本人的控制权限。 */
export function takeGrant(): RemoteGrant | null {
  const grant = read<RemoteGrant & { deviceId: string }>(() => sessionStorage, GRANT_KEY)
  try {
    sessionStorage.removeItem(GRANT_KEY)
  } catch {}
  return grant && grant.deviceId === remoteTarget?.deviceId ? grant : null
}

/** 测试以替身记录重新加载，生产环境为整页重新加载。 */
export const navigation = { reload: (): void => location.reload() }

/**
 * 提交切换：写入目标与项目后重新加载本页。`target` 为 null 时回到本机。
 * 写入失败时抛出，页面保持原目标。
 */
export function commitTarget(
  target: DeviceTarget | null,
  project: TargetProject,
  grant?: RemoteGrant,
): void {
  if (target) storeTarget(target, project, grant)
  else {
    sessionStorage.setItem(WORKSPACE_KEY, JSON.stringify(project))
    sessionStorage.removeItem(TARGET_KEY)
  }
  navigation.reload()
}

/** 目标已撤销：清除目标记录，刷新后不再返回该设备。 */
export function forgetTarget(): void {
  try {
    sessionStorage.removeItem(TARGET_KEY)
    sessionStorage.removeItem(GRANT_KEY)
  } catch {}
}

/** 网页工作区记录最近使用的项目，供下次首次打开时选择。只含标识。 */
export function rememberCloudProject(projectId: string): void {
  if (host !== 'cloud' || !remoteTarget) return
  try {
    const last = { deviceId: remoteTarget.deviceId, projectId }
    localStorage.setItem(LAST_KEY, JSON.stringify(last))
  } catch {}
}

/** 清除不在 `keep` 中的设备留下的页面记录（草稿、打开的文件、会话位置）。 */
export function purgeDeviceRecords(keep: ReadonlySet<string>): void {
  try {
    for (const key of Object.keys(sessionStorage)) {
      const id = /^@([^/]+)\//.exec(key)?.[1]
      if (id && !keep.has(id)) sessionStorage.removeItem(key)
    }
  } catch {}
}
