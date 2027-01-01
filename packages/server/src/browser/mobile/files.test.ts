/** 覆盖 mobile/files.ts 在授权树上的整批撤权、独占写入和等长错误内容核对。仅替换宿主套接字。 */
import { expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { treeFs } from '@qywork/tools'
import { androidFiles } from './files.ts'

test('应用目录允许系统别名，交接子目录不能链接到其他位置', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'browser-alias-')))
  const home = join(base, 'home')
  const alias = join(base, 'alias')
  await mkdir(home)
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(home, alias, type)
  const source = join(base, 'input')
  await writeFile(source, 'test')
  const signal = new AbortController().signal
  const staged = await androidFiles(alias).stage([source], signal)
  expect(staged.files[0]?.bytes).toBe(4)
  await staged.dispose()
  const other = join(base, 'other')
  await mkdir(other)
  await symlink(home, join(other, 'browser-transfer'), type)
  await expect(androidFiles(other).stage([source], signal)).rejects.toMatchObject({
    errorKind: 'invalid_argument',
  })
})

test('授权目录在交付前失权时整批作废；下载核对原件字节而非同名私有文件', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mobile-tree-')))
  const source = join(dir, 'source')
  await mkdir(source)
  await writeFile(join(source, 'a'), 'abc')
  await writeFile(join(source, 'b'), 'def')
  const oldFetch = globalThis.fetch
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const home = process.env.QYWORK_HOME
  const socket = process.env.QYWORK_HOST_SOCKET
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOME = dir
    process.env.QYWORK_HOST_SOCKET = 'test'
    const root = treeFs.root('a'.repeat(64))
    const files = androidFiles(dir)
    let revoked = false
    globalThis.fetch = (async (url, init) => {
      expect(url).toBe('http://host/tree')
      const req = JSON.parse(String(init?.body))
      const path = join(source, req.path)
      const transfer = join(dir, 'tree-transfer', req.file ?? '')
      if (revoked) return Response.json({ code: 'EACCES' }, { status: 403 })
      if (req.op === 'read') {
        await writeFile(transfer, await readFile(path), { flag: 'wx' })
        if (req.path === 'b') revoked = true
      } else if (req.op === 'stat') {
        const info = await stat(path).catch(() => null)
        if (!info) return Response.json({ code: 'ENOENT' }, { status: 404 })
        return Response.json({ kind: info.isFile() ? 'file' : 'dir', size: info.size })
      } else if (req.op === 'write') {
        await writeFile(path, req.path === 'corrupt' ? 'xyz' : await readFile(transfer), {
          flag: 'wx',
        })
      } else throw new Error('操作无效')
      return Response.json({})
    }) as typeof fetch
    const signal = new AbortController().signal
    await expect(files.stage([join(root, 'a'), join(root, 'b')], signal)).rejects.toMatchObject({
      code: 'EACCES',
    })
    expect(await readdir(join(dir, 'browser-transfer'))).toEqual([])
    revoked = false
    const id = crypto.randomUUID()
    await writeFile(join(dir, 'browser-transfer', id), 'abc')
    await expect(files.save(id, join(root, 'corrupt'), 3, signal)).rejects.toMatchObject({
      errorKind: 'download_blocked',
    })
    expect(await files.save(id, join(root, 'out'), 3, signal)).toBe(3)
    expect(await readFile(join(source, 'out'), 'utf8')).toBe('abc')
    expect(await Bun.file(join(root, 'out')).exists()).toBe(false)
    await files.discard(id)
  } finally {
    globalThis.fetch = oldFetch
    Object.defineProperty(process, 'platform', platform)
    if (home === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = home
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
  }
})
