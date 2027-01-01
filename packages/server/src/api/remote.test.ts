/** 覆盖 api/index.ts 的监听器权限、项目归属、安卓宿主边界，以及工作区文件与浏览器预览。 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Workspace } from '@qywork/core'
import { configDir, savePet } from '@qywork/runtime'
import {
  createConversation,
  listWorkspaces,
  removeWorkspace,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { EventBus } from '../bus.ts'
import { remoteBrowserUrl } from '../cloud/remote-browser.ts'
import { type ApiDeps, handleApi } from './index.ts'

let store: Store
let a: Workspace
let b: Workspace
let deps: ApiDeps

beforeEach(async () => {
  store = new Store({ path: ':memory:' })
  a = upsertWorkspace(store, await mkdtemp(join(tmpdir(), 'target-a-')), '同名项目')
  b = upsertWorkspace(store, await mkdtemp(join(tmpdir(), 'target-b-')), '同名项目')
  deps = {
    store,
    remoteClient: true,
    config: { providers: {} },
    watchGit() {},
    bus: { currentSeq: 0 },
    remote: { snapshot: () => ({ enabled: true }) },
  } as unknown as ApiDeps
})

afterEach(() => store.close())

async function call(path: string, method = 'GET', payload?: unknown) {
  const url = new URL(path, 'http://localhost')
  const req = new Request(url.href, {
    method,
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  })
  const response = await handleApi(url, req, deps)
  if (!response) throw new Error(`未处理：${path}`)
  return response
}

test('远程页面可列出名称和切换设备宠物，只能读取当前宠物的引用帧，不能迁入或管理宠物包', async () => {
  const previous = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = await mkdtemp(join(tmpdir(), 'pet-device-'))
  const path = '/api/personalization/pet'
  const anim = { frames: ['a.png'], fps: 1 }
  const pack = {
    name: '蓝鲸',
    size: 100,
    states: { idle: anim, working: anim, done: anim, desktop: anim, failed: anim },
  }
  const image = { name: 'a.png', bytes: new Uint8Array([2, 7]) }
  try {
    const first = await savePet(null, pack, [image])
    const second = await savePet(null, { ...pack, name: '小猫' }, [image])
    if (!first.ok || !second.ok) throw new Error('无法保存测试宠物')
    const id = first.entry.id
    const cat = second.entry.id
    deps.bus = new EventBus()
    const events: unknown[] = []
    deps.bus.subscribe({
      id: 'desktop',
      origin: 'desktop',
      conversations: new Set(),
      send: (frame) => events.push(frame.event),
    })
    const options = (await (await call(`${path}/options`)).json()) as {
      pets: { id: string; name: string }[]
    }
    expect(options.pets).toHaveLength(2)
    expect(options.pets).toContainEqual({ id, name: '蓝鲸' })
    expect(options.pets).toContainEqual({ id: cat, name: '小猫' })
    expect(await (await call(path)).json()).toBeNull()
    expect((await call(path, 'PUT', { id, initialize: true })).status).toBe(403)
    expect((await call(`${path}/options`, 'PUT', { id })).status).toBe(405)
    expect((await call(path, 'DELETE')).status).toBe(405)
    expect(events).toEqual([])
    deps.remoteClient = false
    expect((await call(path, 'PUT', { id: 'missing' })).status).toBe(404)
    expect(await (await call(path, 'PUT', { id, initialize: true })).json()).toMatchObject({ id })
    expect(
      await (await call(path, 'PUT', { id: second.entry.id, initialize: true })).json(),
    ).toMatchObject({ id })
    deps.remoteClient = true
    expect(await (await call(path)).json()).toMatchObject({ id, pack })
    expect((await call('/api/pets')).status).toBe(403)
    expect((await call(`/api/pets/${id}`, 'DELETE')).status).toBe(403)
    expect((await call(`/api/pets/${id}`, 'PUT', pack)).status).toBe(403)
    expect((await call(`/api/pets/${cat}`)).status).toBe(403)
    expect((await call(`/api/pets/${cat}/files/a.png`)).status).toBe(403)
    expect((await call(`${path}/${cat}/files/a.png`)).status).toBe(404)
    await writeFile(join(configDir(), 'pets', id, 'other.png'), image.bytes)
    expect((await call(`${path}/${id}/files/other.png`)).status).toBe(404)
    expect((await call(`${path}/${id}/files/..%2Fa.png`)).status).toBe(404)
    expect((await call(path, 'PUT', { id: 45 })).status).toBe(422)
    for (const invalid of ['missing', `../${id}`, `..\\${id}`]) {
      expect((await call(path, 'PUT', { id: invalid })).status).toBe(404)
    }
    expect(await (await call(path)).json()).toMatchObject({ id })
    expect(new Uint8Array(await (await call(`${path}/${id}/files/a.png`)).arrayBuffer())).toEqual(
      image.bytes,
    )
    expect(await (await call(path, 'PUT', { id: cat })).json()).toMatchObject({ id: cat })
    expect((await call(`${path}/${id}/files/a.png`)).status).toBe(404)
    expect((await call(`${path}/${cat}/files/a.png`)).status).toBe(200)
    deps.remoteClient = false
    expect(await (await call(path)).json()).toMatchObject({ id: cat })
    deps.remoteClient = true
    expect(await (await call(path, 'PUT', { id: null })).json()).toBeNull()
    expect((await call(`${path}/${cat}/files/a.png`)).status).toBe(404)
    expect(events).toEqual([
      { type: 'pets.changed', id, removed: false },
      { type: 'pets.changed', id: cat, removed: false },
      { type: 'pets.changed', id: cat, removed: false },
    ])
    deps.remoteClient = false
    expect(await (await call(path)).json()).toBeNull()
    expect(await (await call(path, 'PUT', { id, initialize: true })).json()).toBeNull()
    expect((await call(`${path}/${id}/files/a.png`)).status).toBe(404)
  } finally {
    if (previous === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previous
  }
})

describe('执行端项目边界', () => {
  test('本机尚无项目且当前窗口携带远程项目号时仍能管理本机', async () => {
    deps.remoteClient = false
    removeWorkspace(store, a.id)
    removeWorkspace(store, b.id)
    expect(await (await call('/api/cloud/state?ws=away')).json()).toEqual({ state: 'unavailable' })
    expect(await (await call('/api/pairing?ws=away')).json()).toEqual({ enabled: true })
    expect((await call('/api/workspace?ws=away')).status).toBe(404)
  })

  test('首次打开可读取项目摘要，缺少项目号不能读写项目内容', async () => {
    const first = listWorkspaces(store, 'recent')[0]!
    expect(await (await call('/api/workspace')).json()).toEqual({
      id: first.id,
      name: first.name,
      root: '',
    })
    for (const path of [
      '/api/workspace?ws=',
      '/api/workspace?ws=missing',
      '/api/conversations',
      '/api/config',
    ]) {
      expect((await call(path)).status).toBe(404)
    }
    expect((await call('/api/workspace', 'POST')).status).toBe(404)
  })

  test('目录不发送根路径；远程只按编号激活或按名称在私有目录新建', async () => {
    const list = (await (await call('/api/workspaces')).json()) as { workspaces: Workspace[] }
    expect(list.workspaces).toHaveLength(2)
    expect(Object.keys(list.workspaces[0]!).sort()).toEqual([
      'createdAt',
      'id',
      'name',
      'unavailable',
    ])
    const post = (body: unknown) => call('/api/workspaces', 'POST', body)
    expect((await post({ path: tmpdir() })).status).toBe(403)
    expect((await post({ id: a.id, path: b.rootPath })).status).toBe(403)
    expect((await post({ name: '../x' })).status).toBe(422)
    expect((await post({ id: 'missing' })).status).toBe(404)
    expect((await post({ id: '', name: '新建' })).status).toBe(422)
    expect(listWorkspaces(store)).toHaveLength(2)
    expect(await (await post({ id: a.id })).json()).toMatchObject({ workspace: { id: a.id } })
    expect(await (await post({ name: '新建' })).json()).toMatchObject({
      workspace: { rootPath: join(configDir(), 'workspaces', '新建') },
    })
    removeWorkspace(store, a.id)
    expect((await post({ id: a.id })).status).toBe(404)
    expect((await call(`/api/files/tree?ws=${a.id}`)).status).toBe(404)
  })

  test('跨项目任务只能定位已列出的主会话项目，不能代替项目内授权', async () => {
    const input = { workspaceId: b.id, provider: 'test', model: 'test', mode: 'auto' as const }
    const main = createConversation(store, input)
    const child = createConversation(store, {
      ...input,
      source: 'temp',
      parentConversationId: main.id,
    })
    const resolve = async (id: string) =>
      (await call(`/api/workspaces?conversation=${id}&ws=${a.id}`)).json()
    expect(await resolve(main.id)).toEqual({ workspaceId: b.id })
    expect(await resolve(child.id)).toEqual({ workspaceId: null })
    expect(await resolve('missing')).toEqual({ workspaceId: null })
    expect((await call(`/api/conversations/${main.id}/history?ws=${a.id}`)).status).toBe(404)
    removeWorkspace(store, b.id)
    expect(await resolve(main.id)).toEqual({ workspaceId: null })
  })

  test('不同项目不能交叉读取或修改会话，文件读写不回退最近项目', async () => {
    const cv = createConversation(store, {
      workspaceId: b.id,
      provider: 'test',
      model: 'test',
      mode: 'auto',
    })
    for (const path of [
      `/api/conversations/${cv.id}`,
      `/api/conversations/${cv.id}/history`,
      `/api/workspaces/${b.id}`,
    ]) {
      expect((await call(`${path}?ws=${a.id}`)).status).toBe(404)
      expect(
        (await call(`${path}?ws=${a.id}`, 'PATCH', { title: '不修改', pinned: true })).status,
      ).toBe(404)
    }
    expect((await call(`/api/conversations/${cv.id}?ws=${b.id}`)).status).toBe(200)
    await writeFile(join(a.rootPath, 'owner.txt'), 'A')
    await writeFile(join(b.rootPath, 'owner.txt'), 'B')
    for (const query of ['', '&ws=', `&ws=${a.id}&ws=${b.id}`, '&ws=missing']) {
      expect((await call(`/api/files/raw?path=owner.txt${query}`)).status).toBe(404)
      expect(
        (await call(`/api/files/delete?x=1${query}`, 'POST', { path: 'owner.txt' })).status,
      ).toBe(404)
    }
    expect(await (await call(`/api/files/raw?path=owner.txt&ws=${a.id}`)).text()).toBe('A')
    const pathB = join(b.rootPath, 'owner.txt')
    expect(await remoteBrowserUrl(a.rootPath, pathToFileURL(pathB).href)).toBe(false)
    expect(await remoteBrowserUrl(b.rootPath, pathToFileURL(pathB).href)).toBe(true)
    for (const path of ['preview', 'raw']) {
      expect(
        (await call(`/api/files/${path}?path=${encodeURIComponent(pathB)}&ws=${a.id}`)).status,
      ).toBe(422)
    }
    expect((await call(`/api/files/delete?ws=${a.id}`, 'POST', { path: pathB })).status).toBe(422)
    expect(await readFile(pathB, 'utf8')).toBe('B')
    expect(
      (await call(`/api/files/create?ws=${a.id}`, 'POST', { path: 'new.txt', kind: 'file' }))
        .status,
    ).toBe(200)
    expect(
      (await call(`/api/files/rename?ws=${a.id}`, 'POST', { path: 'new.txt', name: 'renamed.txt' }))
        .status,
    ).toBe(200)
    expect(
      (await call(`/api/files/delete?ws=${a.id}`, 'POST', { path: 'renamed.txt' })).status,
    ).toBe(200)
    deps.remoteClient = false
    expect(await (await call('/api/files/raw?path=owner.txt')).text()).toBe('B')
    expect(
      await (await call(`/api/files/raw?path=${encodeURIComponent(pathB)}&ws=${a.id}`)).text(),
    ).toBe('B')
  })

  test('工作区内的凭证、指向其他项目的目录联接均不能通过远程预览访问', async () => {
    await mkdir(join(a.rootPath, '.agents'))
    const secret = join(a.rootPath, '.agents', 'mcp.json')
    await writeFile(secret, 'fixture')
    await writeFile(join(b.rootPath, 'outside.txt'), 'B')
    await symlink(
      b.rootPath,
      join(a.rootPath, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    for (const path of ['preview', 'raw']) {
      expect((await call(`/api/files/${path}?ws=${a.id}&path=.agents/mcp.json`)).status).toBe(403)
      expect((await call(`/api/files/${path}?ws=${a.id}&path=linked/outside.txt`)).status).toBe(422)
    }
    expect(await remoteBrowserUrl(a.rootPath, pathToFileURL(secret).href)).toBe(false)
    expect(
      (
        await call(`/api/files/rename?ws=${a.id}`, 'POST', {
          path: '.agents/mcp.json',
          name: 'exposed.txt',
        })
      ).status,
    ).toBe(403)
    expect(
      (await call(`/api/files/rename?ws=${a.id}`, 'POST', { path: '.agents', name: 'visible' }))
        .status,
    ).toBe(403)
    expect(await readFile(secret, 'utf8')).toBe('fixture')
  })
})

test('安卓本机直连拒绝宿主操作和路径导入，允许项目选择和私有目录新建', async () => {
  const platform = process.platform
  deps.remoteClient = false
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    for (const [path, method] of [
      ['/api/host/install', 'POST'],
      ['/api/plugins/install', 'POST'],
      ['/api/plugins/a', 'DELETE'],
      ['/api/plugins/a/call', 'POST'],
      ['/api/mcp/import', 'POST'],
      ['/api/git/branches', 'POST'],
      ['/api/skills/import', 'POST'],
      ['/api/canvas/import', 'POST'],
    ] as const)
      expect((await call(`${path}?ws=missing`, method)).status).toBe(403)
    expect((await call('/api/workspaces', 'POST', { path: a.rootPath })).status).toBe(403)
    expect((await call('/api/workspaces', 'POST', { id: a.id })).status).toBe(200)
    expect((await call('/api/workspaces', 'POST', { name: '安卓项目' })).status).toBe(200)
    expect((await call(`/api/files/tree?ws=${a.id}`)).status).toBe(200)
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
  }
})

test('已授权的网页可管理电脑上的扩展，但不能代本机打开插件工作台；安卓本机也不可打开', async () => {
  const platform = process.platform
  const cv = createConversation(store, { workspaceId: a.id, provider: 'test', model: 'm' })
  const path = `/api/panel/tabs?ws=${a.id}&conversationId=${cv.id}`
  const tab = { kind: 'plugin', workbench: 'demo/board', title: '工作台' }
  try {
    expect((await call(`/api/plugins?ws=${a.id}`)).status).toBe(200)
    expect((await call(path, 'POST', tab)).status).toBe(403)
    deps.remoteClient = false
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await call(path, 'POST', tab)).status).toBe(403)
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
  }
})

test('安卓 Python 总路由和工具目录拒绝远程、未自检及渲染入口', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const path = `/api/python/terminal?ws=${a.id}`
  const catalog = async () =>
    (
      (await (await call(`/api/tools?ws=${a.id}`)).json()) as { tools: { name: string }[] }
    ).tools.map((t) => t.name)
  let starts = 0
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    deps.remoteClient = false
    expect((await call(path, 'POST')).status).toBe(403)
    expect(await catalog()).not.toContain('run_python')
    deps.pythonTerminal = async (_url, _req, d) => {
      expect(d.workspaceId).toBe(a.id)
      starts++
      return Response.json({ ok: true })
    }
    deps.remoteClient = true
    expect(await catalog()).not.toContain('run_python')
    expect((await call(path, 'POST')).status).toBe(403)
    expect((await call(`/api/python/terminal/input?ws=${a.id}`, 'POST')).status).toBe(403)
    deps.remoteClient = false
    deps.renderRequest = true
    expect((await call(path, 'POST')).status).toBe(403)
    deps.renderRequest = false
    expect(await catalog()).toContain('run_python')
    expect((await call(path, 'POST')).status).toBe(200)
    expect(starts).toBe(1)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓执行端允许本机和远程浏览广场、读取角色和模型，拒绝原生操作', async () => {
  const platform = process.platform
  const card = { kind: 'plugin', id: 'sq_demo', title: '示例插件', installName: 'demo' }
  deps.cloud = {
    call: async (path: string) => {
      if (path === '/v1/square/items?kind=plugin') return { items: [card], next: null }
      if (path === '/v1/square/items/sq_demo') return card
      if (path === '/v1/square/mine') return []
      throw new Error(path)
    },
  } as unknown as ApiDeps['cloud']
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await call(`/api/git/branches?ws=${a.id}`)).status).toBe(422)
    await mkdir(join(a.rootPath, '.git', 'refs', 'heads'), { recursive: true })
    await writeFile(join(a.rootPath, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    for (const remote of [false, true]) {
      deps.remoteClient = remote
      const ws = `?ws=${a.id}`
      const list = await call(`/api/square/items${ws}&kind=plugin`)
      expect(await list.json()).toEqual({ items: [{ ...card, installed: false }], next: null })
      expect(await (await call(`/api/square/items/sq_demo${ws}`)).json()).toMatchObject(card)
      expect(await (await call(`/api/square/mine${ws}`)).json()).toEqual([])
      expect(await (await call(`/api/git/branches${ws}`)).json()).toEqual({
        branches: [{ name: 'main', current: true }],
      })
      for (const path of ['team', 'team/raw', 'models', 'memory', 'mcp']) {
        expect((await call(`/api/${path}${ws}`)).status).toBe(200)
      }
      const catalog = (await (await call(`/api/tools${ws}`)).json()) as {
        tools: { name: string }[]
      }
      const names = catalog.tools.map((tool) => tool.name)
      for (const name of ['read_file', 'read_skill', 'read_canvas', 'generate_image', 'web_search'])
        expect(names).toContain(name)
      for (const name of [
        'read_git',
        'square',
        'write_mcp_server',
        'read_office_guide',
        'read_office',
        'write_office',
      ])
        expect(names).toContain(name)
      for (const name of [
        'run_command',
        'install_plugin',
        'pet',
        'export_timeline',
        'browser_tabs',
        'desktop_windows',
        'view_office',
        'export_office_pdf',
      ])
        expect(names).not.toContain(name)
      for (const [path, method] of [
        ['host/environment', 'GET'],
        ['host/install', 'POST'],
        ['plugins', 'GET'],
        ['plugins/demo/call', 'POST'],
        ['mcp/import', 'POST'],
        ['git/branches', 'POST'],
        ['git/switch', 'POST'],
        ['team/cli', 'GET'],
        ['browser/pages', 'POST'],
        ['render/next', 'GET'],
        ['pets', 'GET'],
        ['canvas/export/start', 'POST'],
        ['canvas/export/write', 'POST'],
        ['canvas/export/finish', 'POST'],
        ['canvas/export/abort', 'POST'],
      ] as const) {
        const res = await call(`/api/${path}${ws}`, method)
        expect([path, res.status]).toEqual([path, 403])
      }
      expect((await call(`/api/canvas/frame${ws}`, 'POST')).status).toBe(422)
      expect((await call(`/api/square/items?ws=missing`)).status).toBe(404)
    }
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
  }
})
