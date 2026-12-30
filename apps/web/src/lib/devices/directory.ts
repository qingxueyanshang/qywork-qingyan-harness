/** 设备目录的类型与纯计算：合并、排序、初始选择与同名区分。不发请求，不读取页面状态。 */

/** 设备上一个项目的摘要，不含路径。 */
export interface DeviceProject {
  id: string
  name: string
  pinnedAt?: number | null
  createdAt: number
  unavailable?: boolean
}

export interface Device {
  id: string
  name: string
  platform: string
  online: boolean
  /** 只有明确关闭远程访问时为 false。 */
  remote?: boolean
  /** 缺省表示目录未知，空数组表示确实没有项目。 */
  projects?: DeviceProject[]
}

/** 设备图标的种类。未知平台使用中性图标，不按本机处理。 */
export function deviceKind(platform: string): 'computer' | 'phone' | 'unknown' {
  if (['win32', 'windows', 'darwin', 'macos', 'linux'].includes(platform)) return 'computer'
  if (['android', 'ios'].includes(platform)) return 'phone'
  return 'unknown'
}

/** 设备允许打开：在线、未关闭远程访问，且返回过项目目录。 */
export function deviceReachable(d: Device): boolean {
  return d.online && d.remote !== false && d.projects !== undefined
}

/**
 * 用新读取的目录替换旧目录。
 *
 * - 新目录中没有的设备即已移除，明确关闭远程访问的设备不再保留项目。
 * - 离线或未返回目录的设备沿用上一次的项目，并标记为不可打开：目录未知不等于项目已移除。
 */
export function mergeDirectory(previous: readonly Device[], next: readonly Device[]): Device[] {
  return next.map((d) => {
    if (d.remote === false) return { ...d, projects: [] }
    if (d.projects) return d
    const known = previous.find((p) => p.id === d.id && p.remote !== false)?.projects
    return known ? { ...d, online: false, projects: known } : d
  })
}

/** 目录读取失败时设备状态未知，全部按不可打开处理，项目仍然显示。 */
export function markUnknown(devices: readonly Device[]): Device[] {
  return devices.map((d) => ({ ...d, online: false }))
}

interface Placed {
  deviceId: string | null
  id: string
  pinnedAt?: number | null
  createdAt?: number
}

/**
 * 侧栏的排列：置顶在前（后置顶的在前），其余按添加时间。规则与服务端 `listWorkspaces` 相同。
 * 同一设备的项目取值相同时返回 0，由稳定排序保留服务端给出的顺序；不同设备按设备标识排列。
 */
export function compareProjects(a: Placed, b: Placed): number {
  const pinned = Number(b.pinnedAt != null) - Number(a.pinnedAt != null)
  if (pinned) return pinned
  if (a.pinnedAt != null && b.pinnedAt != null && a.pinnedAt !== b.pinnedAt)
    return b.pinnedAt - a.pinnedAt
  const created = (a.createdAt ?? 0) - (b.createdAt ?? 0)
  if (created) return created
  const x = a.deviceId ?? ''
  const y = b.deviceId ?? ''
  return x < y ? -1 : x > y ? 1 : 0
}

/** 项目的界面标识。不同设备上的项目 id 可能相同，不能单独使用项目 id。 */
export function projectKey(deviceId: string | null, projectId: string): string {
  return `${deviceId ?? ''}/${projectId}`
}

/** 设备在详情中的名称。同名设备附加标识末段。 */
export function deviceLabel(device: Pick<Device, 'id' | 'name'>, all: readonly Device[]): string {
  const same = all.some((d) => d.id !== device.id && d.name === device.name)
  return same ? `${device.name}（${device.id.slice(-4)}）` : device.name
}

/** 网页工作区首次打开时的项目：上次使用的项目可用时沿用，否则为侧栏中第一个可用项目。 */
export function pickInitial(
  devices: readonly Device[],
  last: { deviceId: string; projectId: string } | null,
): { device: Device; project: DeviceProject } | null {
  const rows = devices
    .filter(deviceReachable)
    .flatMap((device) => (device.projects ?? []).map((project) => ({ device, project })))
    .filter((r) => !r.project.unavailable)
  return (
    rows.find((r) => r.device.id === last?.deviceId && r.project.id === last.projectId) ??
    rows.sort((a, b) =>
      compareProjects(
        { ...a.project, deviceId: a.device.id },
        { ...b.project, deviceId: b.device.id },
      ),
    )[0] ??
    null
  )
}
