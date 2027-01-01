/** 以临时 Git 仓库核对只读工具、索引差异、原件授权与链接边界。 */
import { expect, test } from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { openBatchBudget } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { treeFs } from '../files/tree-fs.ts'
import { gitReadTool } from './read.ts'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'read-git-'))
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(['git', ...args], {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'no-global'), GIT_CONFIG_NOSYSTEM: '1' },
    })
    if (proc.exitCode) throw new Error(proc.stderr.toString())
    return proc.stdout.toString()
  }
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  await mkdir(join(root, '目录'))
  await writeFile(join(root, '目录', '文档.txt'), '开头\n原件\n末尾\n')
  await writeFile(join(root, 'old.txt'), 'delete')
  await writeFile(join(root, 'keep.txt'), 'keep')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
  git('branch', 'feature/中文')
  await writeFile(join(root, '目录', '文档.txt'), '开头\n修订\n末尾\n')
  await unlink(join(root, 'old.txt'))
  return { root, git }
}

function read(
  workspaceRoot: string,
  action: string,
  path?: string,
  signal = new AbortController().signal,
) {
  return gitReadTool.fn(
    { action, path },
    {
      ...baseCtx('git'),
      workspaceRoot,
      signal,
      state: openBatchBudget(new Map(), Infinity, 0),
      emit: () => {},
      stepId: 'read_git',
    },
  )
}

test('只读本地分支、逐文件文本差异与删除状态和真实 Git 一致，索引与文件不变', async () => {
  const { root, git } = await fixture()
  const expected = git('-c', 'core.quotepath=false', 'diff', '--name-status').trim()
  expect(expected).toContain('D\told.txt')
  expect(expected).toContain('M\t目录/文档.txt')
  const index = await readFile(join(root, '.git', 'index'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const refs = await read(root, 'branches')
    expect(refs.message).toContain('* main')
    expect(refs.message).toContain('feature/中文')
    expect((await read(root, 'diff')).message).toBe('删除 old.txt\n修改 目录/文档.txt')
    expect((await read(root, 'diff', '目录/文档.txt')).message).toContain('-原件\n+修订')
    expect((await read(root, 'diff', 'keep.txt')).message).toContain('一致')
    expect((await read(root, 'diff', 'old.txt')).message).toContain('-delete')
    expect((await read(root, 'diff', '../outside.txt')).status).toBe('failure')
    expect((await read(root, 'switch')).status).toBe('failure')
    expect((await read(root, 'diff', undefined, AbortSignal.abort())).message).toContain('取消')
    expect(await readFile(join(root, '.git', 'index'))).toEqual(index)
    expect(await readFile(join(root, '目录', '文档.txt'), 'utf8')).toContain('修订')
    await writeFile(join(root, '.git', 'index'), index.subarray(0, 20))
    expect((await read(root, 'diff')).status).toBe('failure')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓应用数据目录存在系统别名时，在真实项目根下比较 Git 路径', async () => {
  const { root } = await fixture()
  const parent = await mkdtemp(join(tmpdir(), 'android-alias-'))
  const alias = join(parent, 'files')
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await read(alias, 'branches')).message).toContain('* main')
    expect((await read(alias, 'diff', '目录/文档.txt')).message).toContain('-原件\n+修订')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('只读历史、暂存差异与工作树差异对应不同版本，不能读取项目配置或触发钩子', async () => {
  const { root, git } = await fixture()
  const file = '目录/文档.txt'
  await writeFile(join(root, file), '开头\n暂存\n末尾\n')
  await mkdir(join(root, '.agents'))
  await writeFile(join(root, '.agents', 'mcp.json'), 'private')
  await writeFile(join(root, 'added.txt'), '暂存新增\n')
  git('add', '.')
  const head = git('rev-parse', 'HEAD').trim()
  await writeFile(join(root, file), '开头\n工作树\n末尾\n')
  const index = await readFile(join(root, '.git', 'index'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const log = await read(root, 'log')
    expect(log.status).toBe('success')
    expect(log.message).toContain(head)
    expect(log.message).toContain('fixture')
    const staged = await read(root, 'staged', file)
    expect(staged.message).toContain('-原件\n+暂存')
    expect(staged.message).not.toContain('工作树')
    expect((await read(root, 'staged', 'old.txt')).message).toContain('删除 old.txt')
    expect((await read(root, 'staged', 'old.txt')).message).toContain('-delete')
    expect((await read(root, 'staged', 'added.txt')).message).toContain('+暂存新增')
    expect((await read(root, 'staged', '.agents/mcp.json')).status).toBe('failure')
    expect((await read(root, 'diff', file)).message).toContain('-暂存\n+工作树')
    expect(await readFile(join(root, '.git', 'index'))).toEqual(index)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('对象打包后按索引读取原文与历史，校验失败不能生成差异', async () => {
  const { root, git } = await fixture()
  git('gc', '--prune=now', '--quiet')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const result = await read(root, 'diff', '目录/文档.txt')
    expect(result.status).toBe('success')
    expect(result.message).toContain('修改 目录/文档.txt')
    expect(result.message).toContain('-原件\n+修订')
    expect((await read(root, 'log')).message).toContain('fixture')
    const folder = join(root, '.git', 'objects', 'pack')
    const name = (await readdir(folder)).find((n) => n.endsWith('.pack'))!
    const packed = await readFile(join(folder, name))
    await chmod(join(folder, name), 0o600)
    await writeFile(join(folder, name), packed.subarray(0, 20))
    expect((await read(root, 'diff', '目录/文档.txt')).status).toBe('failure')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('紧凑对象包中的增量文本可恢复，日志按第一父提交读取', async () => {
  const { root, git } = await fixture()
  const body = '同一段落'.repeat(1024)
  for (const n of [1, 2, 3]) {
    await writeFile(join(root, 'keep.txt'), `${body}\n版本${n}\n`)
    git('add', 'keep.txt')
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', `记录${n}`)
  }
  git('gc', '--aggressive', '--prune=now', '--quiet')
  git('restore', '--staged', '--source=HEAD~2', 'keep.txt')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const diff = await read(root, 'staged', 'keep.txt')
    expect(diff.message).toContain('-版本3\n+版本1')
    expect((await read(root, 'log')).message.split('\n').map((line) => line.slice(41))).toEqual([
      '记录3',
      '记录2',
      '记录1',
      'fixture',
    ])
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('Git 授权树读取分支和差异不使用占位路径，撤权后拒绝读取', async () => {
  const { root } = await fixture()
  const id = 'e'.repeat(64)
  const project = treeFs.root(id)
  const transfer = join(process.env.QYWORK_HOME!, 'tree-transfer')
  await mkdir(join(project, '.git'), { recursive: true })
  await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/wrong')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const socket = process.env.QYWORK_HOST_SOCKET
  const fetch = globalThis.fetch
  let revoked = false
  let missingTransfer = false
  async function info(path: string) {
    const entry = await stat(path)
    return {
      name: basename(path),
      kind: entry.isFile() ? 'file' : 'dir',
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    }
  }
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOST_SOCKET = 'fixture'
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://host/tree')
      const req = JSON.parse(String(init?.body))
      expect(req.id).toBe(id)
      expect(req.path).not.toContain('..')
      if (revoked) return Response.json({ code: 'EACCES' }, { status: 403 })
      const path = join(root, req.path)
      try {
        if (req.op === 'stat') return Response.json(await info(path))
        if (req.op === 'list')
          return Response.json(
            await Promise.all((await readdir(path)).map((name) => info(join(path, name)))),
          )
        if (req.op !== 'read') throw new Error('只允许读取')
        if (missingTransfer && req.path === '目录/文档.txt') return Response.json({})
        await writeFile(join(transfer, req.file), await readFile(path), { flag: 'wx' })
        return Response.json({})
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return Response.json({ code: 'ENOENT' }, { status: 404 })
      }
    }) as typeof fetch
    expect((await read(project, 'branches')).message).toContain('* main')
    expect((await read(project, 'log')).message).toContain('fixture')
    expect((await read(project, 'staged')).message).toContain('暂存区与当前提交一致')
    expect((await read(project, 'diff', '目录/文档.txt')).message).toContain('+修订')
    expect((await read(project, 'diff', 'old.txt')).message).toBe(
      '删除 old.txt\n@@ -1,1 +0,0 @@\n-delete',
    )
    missingTransfer = true
    const failure = await read(project, 'diff', '目录/文档.txt')
    expect(failure.status).toBe('failure')
    expect(failure.message).not.toContain('删除')
    expect(await readFile(join(root, '目录', '文档.txt'), 'utf8')).toContain('修订')
    revoked = true
    for (const action of ['branches', 'diff'])
      expect((await read(project, action)).status).toBe('failure')
    expect(await readdir(transfer)).toEqual([])
  } finally {
    globalThis.fetch = fetch
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
    Object.defineProperty(process, 'platform', platform)
  }
})

test('拒绝通过 .git 目录联接读取其他项目', async () => {
  const { root } = await fixture()
  const outside = await mkdtemp(join(tmpdir(), 'git-link-'))
  await symlink(
    join(root, '.git'),
    join(outside, '.git'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await read(outside, 'branches')).status).toBe('failure')
    expect((await read(outside, 'diff')).status).toBe('failure')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
