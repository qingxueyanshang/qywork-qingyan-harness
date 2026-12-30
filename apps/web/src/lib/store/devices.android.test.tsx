/**
 * 安卓应用打开电脑上的项目时，以手机的文件夹新建项目：只在手机登记，授权标识不发往电脑。
 * 覆盖 `components/Sidebar.tsx` 的新建入口、`devices/folder.ts`、`store/projects.ts` 的 `createProject`。
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  HOME,
  installPage,
  json,
  PHONE as PC,
  requests,
  respond,
  type Sent,
  uninstallPage,
} from '../devices/page.test-helper.ts'

const TREE = { id: 'a'.repeat(64), name: '旅行照片' }
const ON_PC = { id: 'ws_pc', root: 'C:/work/pc', name: '电脑项目' }
const pc = {
  id: 'dev_pc',
  name: '办公室电脑',
  platform: 'win32',
  online: true,
  projects: [
    { id: ON_PC.id, name: ON_PC.name, createdAt: 1, unavailable: false },
    { id: 'ws_pc_other', name: '电脑上的另一项目', createdAt: 2, unavailable: false },
  ],
}

let store: typeof import('./index.ts')
let devices: typeof import('./devices.ts')
let reloads = 0
let register: (request: Sent) => Response | Promise<Response>
let host: HTMLElement
let dispose = () => {}

const session = () => ({
  target: JSON.parse(sessionStorage.getItem('qywork.target') ?? 'null')?.deviceId ?? null,
  home: JSON.parse(sessionStorage.getItem('qywork.workspace') ?? 'null'),
})
const button = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!
const nameInput = () => host.querySelector<HTMLInputElement>('.new-project input')!
const registrations = () =>
  requests.filter((r) => r.path === '/api/workspaces' && r.method === 'POST')
const releases = () => requests.filter((r) => r.path === '/api/workspaces' && r.method === 'DELETE')
/** 只发往手机本机的释放请求。 */
const RELEASE = {
  origin: HOME,
  method: 'DELETE',
  path: '/api/workspaces',
  ws: null,
  auth: 'Bearer home',
  body: { treeId: TREE.id },
}
const registered = () =>
  json({
    workspace: { id: 'ws_tree', name: TREE.name, rootPath: `/data/trees/${TREE.id}` },
    conversations: [],
    seq: 1,
  })

beforeAll(async () => {
  installPage(`${HOME}/`, {
    globals: {
      __QYWORK__: { token: 'home', base: HOME },
      __QYWORK_ANDROID__: true,
      __QYWORK_PICK_TREE__: async () => TREE,
    },
    session: {
      'qywork.target': { deviceId: pc.id, name: pc.name, platform: pc.platform },
      '@dev_pc/qywork.workspace': ON_PC,
    },
  })
  store = await import('./index.ts')
  devices = await import('./devices.ts')
  const { navigation } = await import('../devices/target.ts')
  navigation.reload = () => {
    reloads++
  }
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})
afterAll(uninstallPage)

beforeEach(async () => {
  sessionStorage.setItem(
    'qywork.target',
    JSON.stringify({ deviceId: pc.id, name: pc.name, platform: pc.platform }),
  )
  sessionStorage.removeItem('qywork.workspace')
  register = registered
  respond((r) => {
    if (r.path === '/api/cloud/devices') return json({ deviceId: 'dev_phone', devices: [pc] })
    if (r.path === '/api/workspaces' && r.method === 'GET') return json({ workspaces: [] })
    if (r.path === '/api/workspaces' && r.method === 'DELETE') return json({ ok: true })
    if (r.path === '/api/workspaces' && r.origin === HOME) return register(r)
    return undefined
  })
  // 电脑离线不影响在手机新建。
  store.setState({ connection: 'offline', connectionDetail: '设备离线' })
  await devices.refreshDevices()
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('../../components/Sidebar.tsx')
  host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Sidebar />, host)
  await until(() => host.querySelectorAll('.project-head').length === 2, '显示电脑上的项目')
  requests.length = reloads = 0
  button('新建 work').click()
  button('选择本机文件夹').click()
  await until(() => nameInput().value === TREE.name, '填入目录名')
})
afterEach(() => {
  dispose()
  devices.cancelSwitch()
  host.remove()
})

test('选择手机文件夹后只在手机登记并打开项目，不请求电脑', async () => {
  // 选择文件夹本身不登记项目。
  expect(requests).toEqual([])
  button('创建项目').click()
  await until(() => reloads === 1, '重新加载到手机项目')
  expect(registrations()).toEqual([
    {
      origin: HOME,
      method: 'POST',
      path: '/api/workspaces',
      ws: null,
      auth: 'Bearer home',
      body: { treeId: TREE.id, name: TREE.name },
    },
  ])
  expect(session()).toMatchObject({ target: null, home: { id: 'ws_tree', name: TREE.name } })
  expect(requests.some((r) => r.origin === PC || r.path.endsWith('/open'))).toBe(false)
  await until(() => host.querySelector('.new-project') === null, '创建后关闭')
  await Bun.sleep(0)
  expect(releases()).toEqual([])
})

test('打开电脑项目时取消弹窗：只向手机释放授权', async () => {
  button('取消').click()
  await Bun.sleep(0)
  expect(requests).toEqual([RELEASE])
  expect([reloads, session().target]).toEqual([0, pc.id])
})

test('登记失败：显示原因，留在电脑项目并保留所选文件夹，重试只登记所选文件夹', async () => {
  register = () => json({ error: '没有此文件夹的读写权限' }, 422)
  button('创建项目').click()
  const failure = () => host.querySelector('.np-error')?.textContent
  await until(() => failure() === '没有此文件夹的读写权限', '显示失败原因')
  expect([reloads, session().target, store.workspace()?.id]).toEqual([0, pc.id, ON_PC.id])
  expect(devices.switchingDevice()).toBe(false)
  expect(host.querySelector('.np-path')?.textContent).toBe(TREE.name)
  // 重试仍使用该授权。
  expect(releases()).toEqual([])

  register = registered
  button('创建项目').click()
  await until(() => reloads === 1, '重试成功')
  expect(registrations().map((r) => r.body)).toEqual([
    { treeId: TREE.id, name: TREE.name },
    { treeId: TREE.id, name: TREE.name },
  ])
})

test('登记期间改选电脑上的项目：迟到的响应不再打开手机上的项目', async () => {
  const gate = Promise.withResolvers<Response>()
  register = () => gate.promise
  button('创建项目').click()
  await until(() => registrations().length === 1, '发出登记请求')
  host.querySelectorAll<HTMLElement>('.project-open')[1]!.click()
  gate.resolve(registered())
  await until(() => host.querySelector('.new-project') === null, '登记请求结束')
  expect([reloads, session().target]).toEqual([0, pc.id])
  const toPc = requests.filter((r) => r.origin === PC)
  expect(JSON.stringify(toPc)).not.toContain(TREE.id)
})

test('登记期间改选其他项目后登记失败：登记结束后向手机释放授权', async () => {
  const gate = Promise.withResolvers<Response>()
  register = () => gate.promise
  button('创建项目').click()
  await until(() => registrations().length === 1, '发出登记请求')
  host.querySelectorAll<HTMLElement>('.project-open')[1]!.click()
  await Bun.sleep(0)
  expect(releases()).toEqual([])
  gate.resolve(json({ error: '没有此文件夹的读写权限' }, 403))
  await until(() => releases().length > 0, '释放授权')
  expect(releases()).toEqual([RELEASE])
})

test('授权标识指定给其他设备时拒绝，不发出请求', async () => {
  const { createProject } = await import('./projects.ts')
  await expect(createProject(pc.id, { treeId: TREE.id, name: TREE.name })).rejects.toThrow(
    '只能在本机使用所选文件夹',
  )
  expect(requests).toEqual([])
})
