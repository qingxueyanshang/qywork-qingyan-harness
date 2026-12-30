import { isAbsolute, relative, resolve } from 'node:path'
import { isOutsideRelative } from '@qywork/agent'
import { listWorkspaces } from '@qywork/store'
import { resolveInWorkspace, treeFs } from '@qywork/tools'
import { protectedRemoteFile } from './remote-file.ts'
import { type ApiRequestDeps, json } from './types.ts'

/** 授权目录不能通过相对路径切换授权，也不能以私有根的同名文件代替原件。 */
export async function resolvePanelPath(
  root: string,
  path: string,
  options: { mustExist?: boolean; followFinalSymlink?: boolean } = {},
) {
  if (treeFs.owns(root)) {
    const abs = resolve(root, path)
    const segments = path === '' || path === '.' ? [] : path.replace(/^\//, '').split('/')
    if (
      /[\\\0]/.test(path) ||
      segments.some((part) => !part || part === '.' || part === '..') ||
      !treeFs.owns(abs) ||
      isOutsideRelative(relative(root, abs))
    ) {
      throw Object.assign(new Error('路径不在授权目录内'), { code: 'EINVAL' })
    }
  }
  const abs = await resolveInWorkspace(root, path, { literal: true, ...options })
  if (treeFs.owns(root) !== treeFs.owns(abs))
    throw Object.assign(new Error('文件不属于当前项目'), { code: 'EINVAL' })
  return abs
}

/** 将宿主报告的读写错误转换为面板已有的错误状态，不用空列表表示撤权或读取失败。 */
export function treeFileError(error: unknown): Response {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EACCES' || code === 'EPERM')
    return json({ error: 'forbidden', message: '无法访问授权文件夹，请重新授权' }, 403)
  if (code === 'ENOENT' || (error instanceof Error && error.name === 'PathNotFoundError'))
    return json({ error: 'not_found', message: '文件不存在' }, 404)
  if (code === 'EEXIST') return json({ error: 'exists', message: '同名文件或目录已存在' }, 409)
  if (code === 'ESTALE') return json({ error: 'conflict', message: '原文件已发生变化' }, 409)
  if (
    code === 'EINVAL' ||
    code === 'ENOTDIR' ||
    code === 'EISDIR' ||
    code === 'EXDEV' ||
    (error instanceof Error && error.name === 'PathEscapeError')
  )
    return json({ error: 'invalid', message: '授权目录中的路径或文件类型无效' }, 422)
  return json({ error: 'io_error', message: '无法读写授权文件夹' }, 500)
}

/** 远程与安卓预览仅访问当前项目。桌面本机绝对路径取已登记的最内层项目。 */
export async function resolvePreviewFile(d: ApiRequestDeps, path: string) {
  const root =
    !d.remoteClient && process.platform !== 'android' && isAbsolute(path)
      ? listWorkspaces(d.store)
          .map((w) => w.rootPath)
          .filter((dir) => !isOutsideRelative(relative(dir, path)))
          .sort((a, b) => b.length - a.length)[0]
      : d.workspaceRoot
  if (!root) return json({ error: 'invalid', message: '文件不在已登记的工作区中' }, 422)
  try {
    const abs = await resolvePanelPath(root, path, { mustExist: true })
    if (d.remoteClient && (await protectedRemoteFile(abs, 'read')))
      return json({ error: 'forbidden', message: '文件不可远程访问' }, 403)
    return { root, abs }
  } catch (e) {
    if (treeFs.owns(root)) return treeFileError(e)
    if (e instanceof Error && e.name === 'PathNotFoundError')
      return json({ error: 'not_found', message: '文件不存在' }, 404)
    if (e instanceof Error && e.name === 'PathEscapeError')
      return json({ error: 'invalid', message: '文件不在所属工作区中' }, 422)
    throw e
  }
}
