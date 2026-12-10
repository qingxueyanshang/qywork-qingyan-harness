import { isAbsolute, relative } from 'node:path'
import { isOutsideRelative } from '@qywork/agent'
import { listWorkspaces } from '@qywork/store'
import { resolveInWorkspace } from '@qywork/tools'
import { type ApiRequestDeps, json } from './types.ts'

/** 预览按文件所属项目读取；相对路径只属于当前项目，绝对路径取已登记的最内层项目。 */
export async function resolvePreviewFile(d: ApiRequestDeps, path: string) {
  const root = isAbsolute(path)
    ? listWorkspaces(d.store)
        .map((w) => w.rootPath)
        .filter((dir) => !isOutsideRelative(relative(dir, path)))
        .sort((a, b) => b.length - a.length)[0]
    : d.workspaceRoot
  if (!root) return json({ error: 'invalid', message: '文件不在已登记的工作区中' }, 422)
  try {
    const abs = await resolveInWorkspace(root, path, { mustExist: true, literal: true })
    return { root, abs }
  } catch (e) {
    if (e instanceof Error && e.name === 'PathNotFoundError')
      return json({ error: 'not_found', message: '文件不存在' }, 404)
    if (e instanceof Error && e.name === 'PathEscapeError')
      return json({ error: 'invalid', message: '文件不在所属工作区中' }, 422)
    throw e
  }
}
