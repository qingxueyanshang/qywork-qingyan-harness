/** 只解析项目内的字面文件名，不允许索引或引用通过链接指定其他文件。 */
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { mentionsCredentialFile } from '@qywork/agent'
import { treeFs } from '../files/tree-fs.ts'
import { resolveInWorkspace } from '../paths.ts'

export function checkPath(path: string) {
  if (
    mentionsCredentialFile(path) ||
    /(?:^|\/)\.agents\/mcp\.json$/i.test(path) ||
    path
      .split('/')
      .some((p) => !p || p === '.' || p === '..' || /^\.git$/i.test(p) || /[:\\\0]/.test(p))
  )
    throw new Error('Git 文件不在允许读取的范围内')
}

export async function projectPath(root: string, path: string) {
  if (path.split('/').some((p) => !p || p === '.' || p === '..' || /[:\\\0]/.test(p)))
    throw new Error('Git 路径无效')
  // 只解析项目根的系统别名，根内的目录和文件仍须与索引中的字面路径一致。
  const base = treeFs.owns(root) ? root : await realpath(root)
  const abs = await resolveInWorkspace(base, path, { literal: true })
  if (
    relative(join(base, path), abs) ||
    mentionsCredentialFile(abs) ||
    /(?:^|\/)\.agents\/mcp\.json$/i.test(path)
  )
    throw new Error('Git 文件不在允许读取的范围内')
  return abs
}

export async function withGitFile<T>(
  root: string,
  path: string,
  read: (file: string) => Promise<T>,
): Promise<T | null> {
  const abs = await projectPath(root, path)
  // 只有查询原件时确认不存在才表示删除，交接和比较失败不能作为删除依据。
  const info = await (treeFs.owns(abs) ? treeFs.stat(abs) : lstat(abs)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    },
  )
  if (!info) return null
  if ('kind' in info) {
    if (info.kind !== 'file') throw new Error('Git 路径不是普通文件')
    return treeFs.withFile(abs, read, 0, undefined, info)
  }
  if (!info.isFile()) throw new Error('Git 路径不是普通文件')
  return read(abs)
}

export function gitFile(root: string, path: string): Promise<Buffer | null> {
  return withGitFile(root, path, (file) => readFile(file))
}
