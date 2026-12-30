/**
 * 侧栏的项目：本机与其他设备上的项目合并为一个列表，每一项的操作发往它所属的设备。
 *
 * 项目 id 只在所属设备内唯一。判断当前项目与查找列表项一律使用设备与项目的组合，不使用名称或路径。
 */

import { createSignal } from 'solid-js'
import type { QyClient } from '../client.ts'
import { compareProjects, type Device, deviceLabel, projectKey } from '../devices/directory.ts'
import { grantRegistered } from '../devices/folder.ts'
import { remoteTarget } from '../devices/target.ts'
import { activateWorkspace, removeProject } from './actions.ts'
import { client } from './client.ts'
import {
  cancelSwitch,
  devices,
  homeClient,
  reachable,
  requestDevice,
  switchDevice,
} from './devices.ts'
import {
  archiveWorkspaceChats,
  type KnownWorkspace,
  pinKnownWorkspace,
  removeKnownWorkspace,
  renameKnownWorkspace,
  type WorkspaceInput,
} from './settings.ts'
import { setWorkspace, workspace } from './ui.ts'

export interface ProjectEntry {
  key: string
  id: string
  name: string
  /** 只有本机项目提供。 */
  rootPath?: string
  pinnedAt?: number | null
  createdAt?: number
  unavailable?: boolean
  deviceId: string | null
  /** 所属的其他设备；本机项目为 null，界面不加设备标识。 */
  device: { name: string; platform: string } | null
  /** 设备当前可以打开。本机项目始终为真。 */
  online: boolean
}

const currentDevice = remoteTarget?.deviceId ?? null

function homeEntry(w: KnownWorkspace): ProjectEntry {
  return { ...w, key: projectKey(null, w.id), deviceId: null, device: null, online: true }
}

function deviceEntries(device: Device): ProjectEntry[] {
  const owner = { name: deviceLabel(device, devices()), platform: device.platform }
  const online = reachable(device)
  return (device.projects ?? []).map((p) => ({
    ...p,
    key: projectKey(device.id, p.id),
    deviceId: device.id,
    device: owner,
    online,
  }))
}

/** 侧栏显示的全部项目。`home` 为本机的项目清单。 */
export function projectEntries(home: readonly KnownWorkspace[]): ProjectEntry[] {
  const list = [...home.map(homeEntry), ...devices().flatMap(deviceEntries)]
  const ws = workspace()
  // 目录晚于切换与新建到达，当前项目在此之前也须显示。
  if (remoteTarget && ws && !list.some(isCurrentProject)) {
    const { deviceId, name, platform } = remoteTarget
    list.push({
      key: projectKey(deviceId, ws.id),
      id: ws.id,
      name: ws.name,
      createdAt: Number.MAX_SAFE_INTEGER,
      deviceId,
      device: { name, platform },
      online: true,
    })
  }
  return list.sort(compareProjects)
}

/** 项目与当前项目在同一台设备上。 */
export const onCurrentDevice = (entry: ProjectEntry): boolean => entry.deviceId === currentDevice

export function isCurrentProject(entry: ProjectEntry): boolean {
  return onCurrentDevice(entry) && entry.id === workspace()?.id
}

/** 正在打开的其他设备上的项目，侧栏在该行显示进行中。 */
const [openingProject, setOpeningProject] = createSignal<string | null>(null)
export { openingProject }

async function switchTo(
  deviceId: string | null,
  input: { id: string } | WorkspaceInput,
  key: string,
): Promise<void> {
  setOpeningProject(key)
  try {
    await switchDevice(deviceId, input)
  } catch (e) {
    if (openingProject() === key) setOpeningProject(null)
    throw e
  }
}

/** 每次改选或新建项目时递增。 */
let choice = 0

/** 留在当前项目，放弃正在进行的设备切换。没有进行中的切换时返回假。 */
export function stayInProject(): boolean {
  choice++
  if (openingProject() === null) return false
  setOpeningProject(null)
  cancelSwitch()
  return true
}

export async function openProject(entry: ProjectEntry): Promise<void> {
  stayInProject()
  if (entry.deviceId !== currentDevice) return switchTo(entry.deviceId, { id: entry.id }, entry.key)
  const { id, name, rootPath = '', unavailable = false } = entry
  return activateWorkspace({ id, name, rootPath, unavailable })
}

/**
 * 在指定设备上新建项目，`deviceId` 为 null 时在本机，与当前项目所在的设备无关。
 * 其他设备只接受名称；本机的目录授权标识（`treeId`）不得发给其他设备。
 */
export async function createProject(deviceId: string | null, input: WorkspaceInput): Promise<void> {
  if (deviceId !== null && input.treeId !== undefined) throw new Error('只能在本机使用所选文件夹')
  stayInProject()
  const seq = choice
  if (deviceId === currentDevice) await activateWorkspace(input)
  else await switchTo(deviceId, input, projectKey(deviceId, ''))
  // 期间改选其他项目后，`switchDevice` 不再报告失败，不能据此认定已登记。
  if (seq === choice) grantRegistered(input)
}

/** 向项目所属的设备发请求。 */
async function ownerOf(entry: ProjectEntry): Promise<QyClient> {
  if (entry.deviceId === currentDevice) return client
  if (entry.deviceId === null) return homeClient
  return requestDevice(entry.deviceId, entry.id)
}

export async function pinProject(entry: ProjectEntry, pinned: boolean): Promise<void> {
  await pinKnownWorkspace(entry.id, pinned, await ownerOf(entry))
}

/** 请求期间可能已切换项目，按响应到达时的设备与项目更新当前名称。 */
export async function renameProject(entry: ProjectEntry, name: string): Promise<void> {
  const saved = await renameKnownWorkspace(entry.id, name, await ownerOf(entry))
  const current = workspace()
  if (current && isCurrentProject(entry)) setWorkspace({ ...current, name: saved })
}

export async function archiveProject(entry: ProjectEntry): Promise<void> {
  await archiveWorkspaceChats(entry.id, await ownerOf(entry))
}

/** 移除项目。移除当前项目时切换到所属设备指定的下一个项目并返回真。 */
export async function removeProjectEntry(entry: ProjectEntry): Promise<boolean> {
  if (entry.deviceId === currentDevice) return removeProject(entry.id)
  await removeKnownWorkspace(entry.id, await ownerOf(entry))
  return false
}
