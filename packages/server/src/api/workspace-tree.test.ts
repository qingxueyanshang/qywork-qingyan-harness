/** 目录授权仅能在安卓本机登记。用原项目账本复验重启、撤权、取消与移除后重新选择。 */
import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Workspace } from '@qywork/core'
import { listWorkspaces, Store, upsertWorkspace } from '@qywork/store'
import { treeFs } from '@qywork/tools'
import { type ApiDeps, handleApi } from './index.ts'

test('已有文件夹由安卓系统授权，不以内部路径或远程请求取得授权', async () => {
  const home = await mkdtemp(join(tmpdir(), 'directory-'))
  const db = join(home, 'store.sqlite3')
  let store = new Store({ path: db })
  upsertWorkspace(store, home, '同名目录')
  const treeId = 'a'.repeat(64)
  const root = treeFs.root(treeId)
  let granted = true
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const read = spyOn(treeFs, 'stat').mockImplementation(async (path) => {
    if (!granted || path !== root) throw Object.assign(new Error('已撤权'), { code: 'EACCES' })
    return { name: '同名目录', kind: 'dir', size: 0, mtimeMs: 0 }
  })
  const release = spyOn(treeFs, 'release').mockImplementation(async (path) => {
    if (path === root) granted = false
  })
  let busy: string[] = []
  const call = async (path: string, method: string, body?: object, remoteClient = false) => {
    const url = new URL(path, 'http://localhost')
    const req = new Request(url.href, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
    const deps = {
      store,
      remoteClient,
      config: { providers: {} },
      watchGit() {},
      bus: { currentSeq: 0 },
      runs: { busyConversations: () => busy },
      commands: { busyConversations: () => [] },
      canvas: { runs: { busyIn: () => false }, exports: { busyIn: () => false } },
    } as unknown as ApiDeps
    return (await handleApi(url, req, deps))!
  }
  const add = (input: object, remote = false) => call('/api/workspaces', 'POST', input, remote)
  try {
    expect((await add({ treeId })).status).toBe(403)
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await add({ treeId }, true)).status).toBe(403)
    expect((await add({ treeId, id: 'other' })).status).toBe(422)
    expect((await add({ treeId, path: home })).status).toBe(422)
    expect((await add({ treeId: '../foo' })).status).toBe(422)
    expect((await add({ treeId: 'b'.repeat(64) })).status).toBe(403)
    expect(listWorkspaces(store)).toHaveLength(1)
    const cancel = () => call('/api/workspaces', 'DELETE', { treeId })
    // 登记尚在等待系统查询时关闭弹窗。迟到的取消不能收回已登记项目的授权。
    const probing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    read.mockImplementationOnce(async () => {
      probing.resolve()
      await resume.promise
      return { name: '同名目录', kind: 'dir', size: 0, mtimeMs: 0 }
    })
    const opening = add({ treeId })
    await probing.promise
    const closing = cancel()
    await Bun.sleep(0)
    resume.resolve()
    const first = (await (await opening).json()) as {
      workspace: Workspace
      conversations: { id: string }[]
    }
    const id = first.workspace.id
    expect(first.workspace).toMatchObject({ name: '同名目录', rootPath: '' })
    expect(first.conversations).toHaveLength(1)
    expect(await readdir(root)).toEqual([])
    expect((await closing).status).toBe(200)
    expect(granted).toBeTrue()
    store.close()
    store = new Store({ path: db })
    expect((await add({ id }, true)).status).toBe(200)
    expect(await (await call(`/api/workspace?ws=${id}`, 'GET')).json()).toEqual({
      id,
      root: '',
      name: '同名目录',
    })
    expect(await (await call('/api/workspaces', 'GET')).text()).not.toContain(treeId)
    expect((await call('/api/workspaces', 'DELETE', { treeId }, true)).status).toBe(403)
    granted = false
    expect((await add({ id })).status).toBe(422)
    expect((await call(`/api/workspace?ws=${id}`, 'GET')).status).toBe(404)
    const entries = (await (await call('/api/workspaces', 'GET')).json()) as {
      workspaces: { id: string; unavailable: boolean }[]
    }
    expect(entries.workspaces.find((w) => w.id === id)?.unavailable).toBeTrue()
    granted = true
    expect(await (await add({ treeId })).json()).toEqual({
      ...first,
      workspace: { ...first.workspace, lastOpenedAt: expect.any(Number) },
    })
    const remove = () => call(`/api/workspaces/${id}?ws=${id}`, 'DELETE')
    busy = [first.conversations[0]!.id]
    expect((await remove()).status).toBe(409)
    expect(granted).toBeTrue()
    busy = []
    expect((await remove()).status).toBe(200)
    expect(granted).toBeFalse()
    expect(listWorkspaces(store)).toHaveLength(1)
    granted = true
    expect((await cancel()).status).toBe(200)
    expect(granted).toBeFalse()
    granted = true
    expect(await (await add({ treeId, name: '新名称' })).json()).toMatchObject({
      workspace: { id, name: '新名称' },
      conversations: first.conversations,
    })
    expect(listWorkspaces(store)).toHaveLength(2)
    expect(
      (await call(`/api/workspaces/${id}?ws=${id}`, 'PATCH', { name: '旅行笔记' })).status,
    ).toBe(200)
    granted = false
    expect((await add({ id })).status).toBe(422)
    granted = true
    expect(await (await add({ treeId, name: '同名目录' })).json()).toMatchObject({
      workspace: { id, name: '旅行笔记' },
      conversations: first.conversations,
    })
  } finally {
    Object.defineProperty(process, 'platform', platform)
    read.mockRestore()
    release.mockRestore()
    store.close()
  }
})
