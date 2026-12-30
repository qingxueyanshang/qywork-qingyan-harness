/** 从远程修改非当前项目的显示名，验证项目编号、文件夹、会话和最近打开顺序。 */
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createConversation,
  getWorkspace,
  listConversations,
  listWorkspaces,
  removeWorkspace,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { type ApiDeps, handleApi } from './index.ts'

test('工作区显示名不改变物理目录和同名项目；跨端刷新仍使用已保存名称', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rename-work-'))
  const db = join(root, 'data.sqlite3')
  let store = new Store({ path: db })
  try {
    const folder = await mkdtemp(join(root, 'source-'))
    const file = join(folder, '原件.txt')
    await writeFile(file, 'original')
    const a = upsertWorkspace(store, folder, '同名')
    const conversation = createConversation(store, {
      workspaceId: a.id,
      provider: 'p',
      model: 'm',
      mode: 'auto',
    })
    const b = upsertWorkspace(store, root, '同名')
    const before = listWorkspaces(store, 'recent').map((w) => w.id)
    const call = async (route: string, body?: object, remoteClient = true) => {
      const url = new URL(route, 'http://localhost')
      return (await handleApi(
        url,
        new Request(url.href, body ? { method: 'PATCH', body: JSON.stringify(body) } : {}),
        { store, remoteClient } as ApiDeps,
      ))!
    }
    const path = `/api/workspaces/${a.id}?ws=`
    expect((await call(path + b.id, { name: '拒绝' })).status).toBe(404)
    for (const body of [
      { name: ' ' },
      { name: 'a\nb' },
      { name: 1 },
      { name: '覆盖', pinned: true },
    ])
      expect((await call(path + a.id, body)).status).toBe(422)
    expect(await (await call(path + a.id, { name: '  手机资料  ' })).json()).toEqual({
      ok: true,
      name: '手机资料',
    })
    store.close()
    store = new Store({ path: db })
    expect(getWorkspace(store, a.id)).toEqual({ ...a, name: '手机资料' })
    expect(getWorkspace(store, b.id)).toEqual(b)
    expect(listWorkspaces(store, 'recent').map((w) => w.id)).toEqual(before)
    expect(listConversations(store, a.id).map((x) => x.id)).toEqual([conversation.id])
    for (const remote of [true, false])
      expect(
        await (await call(`/api/workspace?ws=${a.id}`, undefined, remote)).json(),
      ).toMatchObject({ id: a.id, name: '手机资料' })
    expect(await readFile(file, 'utf8')).toBe('original')
    removeWorkspace(store, a.id)
    expect((await call(path + a.id, { name: '禁止恢复' })).status).toBe(404)
  } finally {
    store.close()
  }
})
