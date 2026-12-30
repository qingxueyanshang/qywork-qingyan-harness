/** 新建项目时在本机选择源文件夹。桌面与安卓的系统选择器给出的内容不同，由本文件统一为项目输入。 */

import { homeClient } from '../store/client.ts'
import { report } from '../store/client-log.ts'
import { pickWorkspace, type WorkspaceInput } from '../store/settings.ts'
import { isDesktopShell } from '../store/shell.ts'
import { androidHost } from './target.ts'

export interface SourceFolder {
  /** 界面显示的文字：桌面为完整路径；安卓只有目录名，系统不提供路径。 */
  label: string
  /** 目录名。 */
  name: string
  /** 登记项目时提交的字段。含 `name` 时弹窗将其填入名称输入框。 */
  input: WorkspaceInput
}

interface PickerPage {
  /** 由安卓外壳提供：取消时为 null，失败时以 Error 拒绝。`id` 是本机系统授权的标识。 */
  __QYWORK_PICK_TREE__?: () => Promise<{ id: string; name: string } | null>
}

/** 只在安卓外壳的本机页面中使用：授权标识对其他设备没有意义，也不得发给其他设备。 */
const treePicker = () => (androidHost ? (globalThis as PickerPage).__QYWORK_PICK_TREE__ : undefined)

/** 能否打开本机的系统目录选择器。浏览器中不能。 */
export const canPickFolder = (): boolean => isDesktopShell() || treePicker() !== undefined

/*
 * 安卓在用户选择文件夹时即持久保存授权，未登记为项目的授权由本页释放。
 *
 * 选择或登记进行中时不释放：选择的结果可能是同一个文件夹，登记也依赖该授权。
 * 已登记的文件夹由服务端保持原状，因此登记结果未知时也可以请求释放。
 */

/** 本页取得、尚未确认登记的授权。 */
const grants = new Set<string>()
/** 弹窗中当前所选文件夹的授权。 */
let selected: string | undefined
/** 进行中的选择与登记的数量。 */
let running = 0
/** 尚未完成的释放请求。 */
const releasing = new Set<Promise<void>>()

function releaseUnused(): void {
  if (running > 0) return
  for (const treeId of grants) {
    if (treeId === selected) continue
    grants.delete(treeId)
    const request = homeClient
      .api('/api/workspaces', { method: 'DELETE', body: JSON.stringify({ treeId }) })
      .then(
        () => {},
        (e: unknown) => {
          // 留待下一次选择或关闭弹窗时再次释放。
          grants.add(treeId)
          report('warn', '未能释放文件夹授权', {
            error: e instanceof Error ? e.message : String(e),
          })
        },
      )
      .finally(() => releasing.delete(request))
    releasing.add(request)
  }
}

/** 选择或登记文件夹期间保留全部授权，结束后释放不再使用的授权。 */
export async function holdGrants(run: () => Promise<void>): Promise<void> {
  running++
  try {
    await run()
  } finally {
    running--
    releaseUnused()
  }
}

/** 更换弹窗中所选的文件夹，null 表示不使用文件夹。 */
export function selectFolder(folder: SourceFolder | null): void {
  selected = folder?.input.treeId
  releaseUnused()
}

/** 项目已登记，授权归项目使用，不再由本页释放。 */
export function grantRegistered(input: WorkspaceInput): void {
  if (input.treeId !== undefined) grants.delete(input.treeId)
}

/** 打开本机的系统目录选择器。用户取消时返回 null：取消不是错误。 */
export async function pickFolder(): Promise<SourceFolder | null> {
  const pickTree = treePicker()
  if (pickTree) {
    // 释放完成后才能再次选择：用户重新选择同一文件夹时，较晚处理的释放会收回新取得的授权。
    if (releasing.size > 0) await Promise.all(releasing)
    const tree = await pickTree()
    if (!tree) return null
    const { id: treeId, name } = tree
    grants.add(treeId)
    return { label: name, name, input: { treeId, name } }
  }
  const path = await pickWorkspace()
  if (!path) return null
  return { label: path, name: path.split(/[/\\]/).pop() ?? '', input: { path } }
}
