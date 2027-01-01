/** 安卓使用原件或授权树交接文件。工作树内容流式核对，只有单文件差异保留文本。 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import type { ToolSpec } from '@qywork/agent'
import { deviceFeatures } from '@qywork/core'
import { treeFs } from '../files/tree-fs.ts'
import { deliverReadable } from '../sink.ts'
import { checkPath, gitFile, projectPath, withGitFile } from './files.ts'
import { type GitFiles, textLimit } from './objects.ts'
import { gitTool } from './portable.ts'
import { refs } from './refs.ts'

async function compare(file: string, id: string, details: boolean, signal: AbortSignal) {
  const info = await stat(file)
  const hash = createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${info.size}\0`)
  const chunks: Buffer[] | null = details && info.size <= textLimit ? [] : null
  let size = 0
  for await (const chunk of createReadStream(file, { signal })) {
    const data = chunk as Buffer
    size += data.byteLength
    if (size > info.size) throw new Error('比较期间文件已变化')
    hash.update(data)
    chunks?.push(data)
  }
  if (size !== info.size || (await stat(file)).mtimeMs !== info.mtimeMs)
    throw new Error('比较期间文件已变化')
  const changed = hash.digest('hex') !== id
  return { changed, content: changed && chunks ? Buffer.concat(chunks) : null }
}

function open(root: string, signal: AbortSignal): GitFiles {
  return {
    signal,
    hash: (data, width) =>
      createHash(width === 20 ? 'sha1' : 'sha256')
        .update(data)
        .digest('hex'),
    check: checkPath,
    read: (path) => gitFile(root, path),
    compare: (path, id, details) =>
      withGitFile(root, path, (file) => compare(file, id, details, signal)),
    async list(path) {
      const abs = await projectPath(root, path)
      try {
        if (treeFs.owns(abs)) return await treeFs.list(abs)
        const entries = await readdir(abs, { withFileTypes: true })
        return entries
          .filter((e) => e.isDirectory() || e.isFile())
          .map((e) => ({
            name: e.name,
            kind: e.isDirectory() ? ('dir' as const) : ('file' as const),
          }))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
    },
  }
}
export async function readGitBranches(
  workspaceRoot: string,
  signal = new AbortController().signal,
  headOnly = false,
) {
  signal.throwIfAborted()
  return (await refs(open(workspaceRoot, signal), headOnly ? 'head' : 'branches')).branches
}
const reader = gitTool(open)
export const gitReadTool: ToolSpec = {
  ...reader,
  deferred: { brief: reader.summary },
  async fn(args, ctx) {
    if (!deviceFeatures(process.platform).gitRead)
      return { status: 'failure', executed: false, message: '当前设备未提供内置 Git 读取' }
    const result = await reader.fn(args, ctx)
    if (result.status !== 'success') return result
    const body = result.message
    return deliverReadable(ctx, {
      toolName: 'read_git',
      sourceType: 'git',
      body,
      whole: { message: body },
      partial: (head, note) => ({ message: `${head}\n${note}` }),
    })
  },
}
