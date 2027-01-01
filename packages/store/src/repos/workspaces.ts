import { resolve } from 'node:path'

export {
  getWorkspace,
  getWorkspaceByPath,
  listWorkspaces,
  mostRecentWorkspace,
  removeWorkspace,
  renameWorkspace,
  setWorkspacePinned,
  upsertWorkspace,
  workspaceOf,
} from './projects.ts'

/**
 * 工作区根路径的落盘形式：绝对路径 + 本平台分隔符。
 *
 * `root_path` 有 UNIQUE 约束，但按字符串比较。Windows 上同一目录写成 `C:/x/ws` 与
 * `C:\x\ws` 会各建一行，该目录下的会话因此分属两个项目。写入与按根目录查找
 * 都必须先经过本函数，`schedules.ts` 的 `workspace_root` 使用同一函数。
 *
 * 边界：不访问文件系统。符号链接、盘符大小写、8.3 短名不在规范化范围内。
 */
export function normalizeWorkspaceRoot(rootPath: string): string {
  return resolve(rootPath)
}
