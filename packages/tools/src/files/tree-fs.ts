/** 安卓系统授权的项目目录。项目根是账本中的稳定标识；外部文件只由持有系统授权的宿主读写。 */
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { globalScopeRoot } from '@qywork/agent'

export interface TreeEntry {
  name: string
  kind: 'file' | 'dir'
  size: number
  mtimeMs: number
}

const TREE_ID = /^[0-9a-f]{64}$/
const base = () => resolve(globalScopeRoot(), 'trees')

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

function root(id: string): string {
  if (!TREE_ID.test(id)) throw failure('EINVAL', '文件夹授权标识无效')
  return join(base(), id)
}

function location(abs: string) {
  if (process.platform !== 'android' || !isAbsolute(abs)) return null
  const [id, ...parts] = relative(base(), abs).split(sep)
  if (!id || !TREE_ID.test(id)) return null
  return { id, path: parts.join('/') }
}

function target(abs: string) {
  const entry = location(abs)
  if (!entry || /[\\\0]/.test(entry.path)) throw failure('EINVAL', '授权文件夹内的路径无效')
  return entry
}

/** 不向宿主传入本机路径。每次请求按仍有效的系统授权解析相对名称。 */
async function request<T = void>(abs: string, op: string, options?: object): Promise<T> {
  const { id, path } = target(abs)
  const socket = process.env.QYWORK_HOST_SOCKET
  if (!socket) throw failure('EACCES', '无法连接文件夹授权服务')
  const response = await fetch('http://host/tree', {
    unix: socket,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, path, op, ...options }),
    redirect: 'error',
  })
  if (!response.ok) {
    const error = (await response.json().catch(() => null)) as {
      code?: string
      message?: string
    } | null
    throw failure(error?.code || 'EIO', error?.message || '无法访问授权文件夹')
  }
  return (await response.json()) as T
}

/** 按次交接字节，文件名只取随机值。无论宿主或使用者是否成功均释放本次临时文件。 */
async function transfer(files: AsyncDisposableStack) {
  const directory = join(globalScopeRoot(), 'tree-transfer')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = crypto.randomUUID()
  const local = join(directory, file)
  files.defer(async () => {
    await unlink(local).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
  })
  return { file, local }
}

/** 音视频适配器可延迟至流式请求中读取文件，临时文件由本次请求持有。 */
async function stage(
  abs: string,
  files: AsyncDisposableStack,
  offset = 0,
  length?: number,
  expected?: Pick<TreeEntry, 'size' | 'mtimeMs'>,
) {
  const { file, local } = await transfer(files)
  await request(abs, 'read', { file, offset, length })
  // 交接期间可能撤权或更换原件。文件提供方未报告长度时，不能把零当作实际长度。
  const staged = await lstat(local)
  const source = await request<TreeEntry>(abs, 'stat')
  const remaining = Math.max(0, source.size - offset)
  if (
    !staged.isFile() ||
    source.kind !== 'file' ||
    (expected && (source.size !== expected.size || source.mtimeMs !== expected.mtimeMs)) ||
    (source.size > 0 && staged.size !== Math.min(remaining, length ?? remaining))
  ) {
    throw failure('ESTALE', '原文件已发生变化或读取不完整')
  }
  return local
}

async function withFile<T>(
  abs: string,
  use: (file: string) => Promise<T>,
  offset?: number,
  length?: number,
  expected?: Pick<TreeEntry, 'size' | 'mtimeMs'>,
): Promise<T> {
  await using files = new AsyncDisposableStack()
  return await use(await stage(abs, files, offset, length, expected))
}

async function makeDirectory(abs: string, recursive = false) {
  if (!recursive) return request(abs, 'mkdir')
  const { id, path } = target(abs)
  if (!path) {
    await request(abs, 'stat')
    return
  }
  let dir = root(id)
  for (const name of path.split('/')) {
    dir = join(dir, name)
    try {
      await request(dir, 'mkdir')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if ((await request<TreeEntry>(dir, 'stat')).kind !== 'dir') {
        throw failure('ENOTDIR', '目标文件的上级不是文件夹')
      }
    }
  }
}

export const treeFs = {
  root,
  owns: (abs: string) => location(abs) !== null,
  stat: (abs: string) => request<TreeEntry>(abs, 'stat'),
  list: (abs: string) => request<TreeEntry[]>(abs, 'list'),
  withFile,
  stage,
  read: (
    abs: string,
    offset?: number,
    length?: number,
    expected?: Pick<TreeEntry, 'size' | 'mtimeMs'>,
  ) => withFile(abs, (local) => readFile(local), offset, length, expected),
  async write(
    abs: string,
    content: string | Uint8Array | AsyncIterable<Uint8Array>,
    expected?: string,
    signal?: AbortSignal,
  ) {
    await using files = new AsyncDisposableStack()
    const { file, local } = await transfer(files)
    await writeFile(local, content, { flag: 'wx', mode: 0o600, signal })
    // 提交之后必须等待原宿主的实际结果，不能用中止网络请求代替撤回写入。
    signal?.throwIfAborted()
    await request(abs, 'write', { file, expected })
  },
  mkdir: makeDirectory,
  async rename(abs: string, to: string) {
    const dest = target(to)
    if (dest.id !== target(abs).id) throw failure('EXDEV', '不能移入其他项目')
    await request(abs, 'rename', { to: dest.path })
  },
  remove: (abs: string) => request(abs, 'delete'),
  release: (abs: string) => request(abs, 'release'),
}
