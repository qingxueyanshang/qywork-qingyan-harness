/**
 * 本机页面操作本机项目：合并其他设备的项目、切换到其他设备、操作其他设备上的项目菜单。
 * 覆盖 `store/devices.ts`、`store/projects.ts`、`components/Sidebar.tsx`、`components/ProjectRow.tsx`。
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  HOME,
  installPage,
  json,
  PHONE,
  pairing,
  requests,
  respond,
  type Sent,
  uninstallPage,
} from '../devices/page.test-helper.ts'

const LOCAL = {
  id: 'ws_same',
  name: '共同项目',
  rootPath: 'C:/work/same',
  createdAt: 10,
  lastOpenedAt: 1,
  conversations: 1,
}
/** 与本机项目的 id 和名称都相同。 */
const REMOTE = { id: 'ws_same', name: '共同项目', createdAt: 20, unavailable: false }
const phone = (extra: object = {}) => ({
  id: 'dev_phone',
  name: 'Pocket',
  platform: 'android',
  online: true,
  projects: [REMOTE],
  ...extra,
})

let store: typeof import('./index.ts')
let devices: typeof import('./devices.ts')
let target: typeof import('../devices/target.ts')
let reloads = 0
let directory: () => Response | Promise<Response>
let open: () => Response | Promise<Response>
let activate: (request: Sent) => Response | Promise<Response>
let host: HTMLElement
let dispose = () => {}

beforeAll(async () => {
  installPage(`${HOME}/`, { globals: { __QYWORK__: { token: 'home', base: HOME } } })
  store = await import('./index.ts')
  devices = await import('./devices.ts')
  target = await import('../devices/target.ts')
  target.navigation.reload = () => {
    reloads++
  }
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})
afterAll(uninstallPage)

beforeEach(async () => {
  requests.length = reloads = 0
  directory = () =>
    json({ deviceId: 'dev_pc', devices: [phone(), { ...phone(), id: 'dev_pc', name: '本机' }] })
  open = () => json(pairing('phone-token'))
  activate = (r) =>
    json({
      workspace: { ...REMOTE, id: (r.body as { id?: string }).id ?? 'ws_new', rootPath: '/phone' },
      conversations: [],
      seq: 1,
    })
  respond((r) => {
    if (r.path === '/api/cloud/devices') return directory()
    if (r.path === '/api/cloud/devices/dev_phone/open') return open()
    if (r.path === '/api/workspaces' && r.method === 'GET') return json({ workspaces: [LOCAL] })
    if (r.path === '/api/workspaces' && r.origin === PHONE) return activate(r)
    if (r.path.startsWith('/api/workspaces/')) return json({ ok: true, archived: 1, next: null })
    return undefined
  })
  store.setWorkspace({ id: LOCAL.id, root: LOCAL.rootPath, name: LOCAL.name })
  store.setState({ connection: 'ready', activeConversation: 'cv_1', conversations: [] })
  await devices.refreshDevices()
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('../../components/Sidebar.tsx')
  host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Sidebar />, host)
  await until(() => rows().length === 2, '合并两台设备的项目')
})
afterEach(() => {
  dispose()
  devices.cancelSwitch()
  host.remove()
  sessionStorage.clear()
})

const rows = () => [...host.querySelectorAll<HTMLElement>('.project-head')]
const openButton = (i: number) => rows()[i]!.querySelector<HTMLElement>('.project-open')!
const toPhone = () => requests.filter((r) => r.origin === PHONE)

async function menu(i: number): Promise<HTMLButtonElement[]> {
  rows()[i]!.querySelector<HTMLElement>('.project-more')!.click()
  await until(() => document.querySelector('.project-menu') !== null, '打开菜单')
  return [...document.querySelectorAll<HTMLButtonElement>('.project-menu > button')]
}

test('同名同 id 的项目分别显示，只有其他设备的一行带设备标识，本机设备不重复列出', () => {
  expect(rows().map((r) => r.querySelector('.project-name')?.textContent)).toEqual([
    '共同项目',
    '共同项目',
  ])
  expect(rows().map((r) => r.querySelectorAll('.project-device').length)).toEqual([0, 1])
  expect(openButton(0).getAttribute('aria-label')).toBe('共同项目，收起会话')
  expect(openButton(1).getAttribute('aria-label')).toBe('共同项目，Pocket，切换项目')
})

test('切换到其他设备：目标确认之前不重新加载、不发出指令，提交后只写入目标设备的记录', async () => {
  const gate = Promise.withResolvers<Response>()
  open = () => gate.promise
  const { updateDraft, draftOf } = await import('./drafts.ts')
  updateDraft('cv_1', () => ({ text: '本机草稿', attachments: [] }))
  openButton(1).click()

  expect(devices.switchingDevice()).toBe(true)
  expect(openButton(1).getAttribute('aria-busy')).toBe('true')
  expect(store.sendMessage('不应发出')).toBe(false)
  expect(store.state.notice?.message).toBe('正在切换项目')
  expect(reloads).toBe(0)

  gate.resolve(json(pairing('phone-token')))
  await until(() => reloads === 1, '提交切换')
  expect(toPhone()).toEqual([
    {
      origin: PHONE,
      method: 'POST',
      path: '/api/workspaces',
      ws: null,
      auth: 'Bearer phone-token',
      body: { id: 'ws_same' },
    },
  ])
  const opened = requests.find((r) => r.path.endsWith('/open'))
  expect([opened?.origin, opened?.auth]).toEqual([HOME, 'Bearer home'])
  expect(JSON.parse(sessionStorage.getItem('qywork.target')!).deviceId).toBe('dev_phone')
  expect(JSON.parse(sessionStorage.getItem('@dev_phone/qywork.workspace')!)).toEqual({
    id: 'ws_same',
    root: '/phone',
    name: '共同项目',
  })

  const { flushSession } = await import('../session.ts')
  flushSession()
  expect(JSON.parse(sessionStorage.getItem('qywork.drafts')!).cv_1.text).toBe('本机草稿')
  expect(sessionStorage.getItem('@dev_phone/qywork.drafts')).toBeNull()
  expect(JSON.parse(sessionStorage.getItem('qywork.workspace')!).root).toBe(LOCAL.rootPath)
  expect(draftOf('cv_1').text).toBe('本机草稿')
})

test('目标确认前撤销访问，随后到达的成功响应不能恢复目标或触发重载', async () => {
  const delayed = Promise.withResolvers<Response>()
  const reply = activate
  activate = () => delayed.promise
  openButton(1).click()
  await until(() => toPhone().length === 1, '已发出项目确认请求')
  const sent = toPhone()[0]!
  directory = () => json({ deviceId: 'dev_pc', devices: [phone({ remote: false })] })
  await devices.refreshDevices()
  delayed.resolve(await reply(sent))
  await Bun.sleep(0)
  expect(reloads).toBe(0)
  expect(sessionStorage.getItem('qywork.target')).toBeNull()
  expect(sessionStorage.getItem('@dev_phone/qywork.workspace')).toBeNull()
  expect(store.workspace()?.root).toBe(LOCAL.rootPath)
  expect(store.client.frozen).toBe(false)
})

test('同机切换时旧项目行不能在尚未确认的新项目下创建对话', async () => {
  const gate = Promise.withResolvers<Response>()
  const next = { ...LOCAL, id: 'ws_next', rootPath: 'C:/next' }
  respond((r) => {
    if (r.path === '/api/workspaces' && r.method === 'POST') return gate.promise
    if (r.path === '/api/workspaces') return json({ workspaces: [LOCAL, next] })
    return undefined
  })
  store.setState('conversations', [{ id: 'cv_1', title: '甲', workspaceId: LOCAL.id }] as never)
  const changing = store.activateWorkspace(next)
  try {
    const old = rows()[0]!.querySelector<HTMLButtonElement>('.project-new')!
    old.click()
    expect(requests.filter((r) => r.path === '/api/conversations' && r.method === 'POST')).toEqual(
      [],
    )
  } finally {
    gate.resolve(
      json({ workspace: next, conversations: [{ id: 'cv_next', workspaceId: next.id }], seq: 1 }),
    )
    await changing
  }
})

test('设备离线时切换失败：显示原因，保留原项目与发送能力', async () => {
  open = () => json({ error: 'cloud', message: '设备已离线' }, 409)
  openButton(1).click()
  await until(() => host.querySelector('.side-error') !== null, '显示失败原因')
  expect(host.querySelector('.side-error')?.textContent).toBe('设备离线')
  expect([reloads, devices.switchingDevice(), store.client.frozen]).toEqual([0, false, false])
  expect(store.workspace()?.root).toBe(LOCAL.rootPath)
  expect(sessionStorage.getItem('qywork.target')).toBeNull()
})

test('目标设备返回了其他项目：不提交', async () => {
  activate = () =>
    json({ workspace: { id: 'ws_other', name: '其他', rootPath: '/x' }, conversations: [], seq: 1 })
  openButton(1).click()
  await until(() => host.querySelector('.side-error') !== null, '显示失败原因')
  expect(host.querySelector('.side-error')?.textContent).toBe('项目不存在')
  expect([reloads, toPhone().length]).toEqual([0, 1])
})

test('打开设备期间点击当前项目：留在本机，迟到的响应不再提交', async () => {
  const gate = Promise.withResolvers<Response>()
  open = () => gate.promise
  openButton(1).click()
  openButton(0).click()
  expect([devices.switchingDevice(), store.client.frozen]).toEqual([false, false])
  // 点击表示留下，不收起会话列表。
  expect(openButton(0).getAttribute('aria-expanded')).toBe('true')
  gate.resolve(json(pairing('phone-token')))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect([reloads, toPhone().length]).toEqual([0, 0])
  expect(sessionStorage.getItem('qywork.target')).toBeNull()
})

test('离线设备保留最近一次的项目，不能打开，菜单操作不可用', async () => {
  directory = () =>
    json({ deviceId: 'dev_pc', devices: [phone({ online: false, projects: undefined })] })
  await devices.refreshDevices()
  expect(rows()).toHaveLength(2)
  expect(rows()[1]!.textContent).toContain('离线')
  expect(openButton(1).getAttribute('aria-disabled')).toBe('true')
  requests.length = 0
  openButton(1).click()
  expect(requests).toEqual([])
  const items = await menu(1)
  expect(items.map((b) => b.textContent?.trim())).toContain('重命名项目')
  expect(items.every((b) => b.disabled)).toBe(true)
  expect(document.querySelector('.project-menu-device')?.textContent).toBe('Pocket')
})

test('目录读取失败时项目仍显示但不能打开；退出登录后移除其他设备的项目', async () => {
  directory = () => json({ message: '无法连接' }, 502)
  await devices.refreshDevices()
  expect(openButton(1).getAttribute('aria-disabled')).toBe('true')
  directory = () => json({ deviceId: null, devices: [] })
  await devices.refreshDevices()
  expect(rows()).toHaveLength(1)
  expect(rows()[0]!.querySelector('.project-device')).toBeNull()
})

test('关闭远程访问的设备不再显示项目，并清除它留在本页的记录', async () => {
  sessionStorage.setItem('@dev_phone/qywork.drafts', '{}')
  sessionStorage.setItem('qywork.drafts', '{}')
  directory = () => json({ deviceId: 'dev_pc', devices: [phone({ remote: false })] })
  await devices.refreshDevices()
  expect(rows()).toHaveLength(1)
  expect(sessionStorage.getItem('@dev_phone/qywork.drafts')).toBeNull()
  expect(sessionStorage.getItem('qywork.drafts')).toBe('{}')
})

test('较早的目录响应晚到时不覆盖较晚的结果', async () => {
  const slow = Promise.withResolvers<Response>()
  directory = () => slow.promise
  const first = devices.refreshDevices()
  directory = () => json({ deviceId: 'dev_pc', devices: [] })
  await devices.refreshDevices()
  slow.resolve(json({ deviceId: 'dev_pc', devices: [phone()] }))
  await first
  expect(rows()).toHaveLength(1)
})

async function editName(row: number) {
  const items = await menu(row)
  items.find((b) => b.textContent?.trim() === '重命名项目')!.click()
  const input = rows()[row]!.querySelector<HTMLInputElement>('.project-rename')!
  expect(input.value).toBe(REMOTE.name)
  return input
}

async function editPhoneName() {
  const input = await editName(1)
  input.value = '手机项目'
  input.blur()
}

test('项目名称为空、未变化或按 Esc 时取消，输入法选词不提交', async () => {
  requests.length = 0
  for (const value of ['', '  ', LOCAL.name]) {
    const input = await editName(0)
    input.value = value
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(host.querySelector('.project-rename')).toBeNull()
  }
  const input = await editName(1)
  input.value = '未确认'
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
  )
  expect(document.activeElement).toBe(input)
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  input.dispatchEvent(new FocusEvent('blur'))
  await Bun.sleep(0)
  expect(host.querySelector('.project-rename')).toBeNull()
  expect(requests).toEqual([])
  expect(openButton(1).textContent).toBe(REMOTE.name)
})

test('重命名其他设备上的同名同 id 项目，失焦只向所属设备提交名称，不切换项目', async () => {
  requests.length = 0
  const before = store.workspace()
  let project = REMOTE
  respond((r) => {
    if (r.path === '/api/cloud/devices/dev_phone/open') return open()
    if (r.path === '/api/cloud/devices')
      return json({ deviceId: 'dev_pc', devices: [phone({ projects: [project] })] })
    if (r.path === '/api/workspaces') return json({ workspaces: [LOCAL] })
    if (r.method === 'PATCH') {
      project = { ...REMOTE, name: (r.body as { name: string }).name }
      return json({ ok: true, name: project.name })
    }
    return undefined
  })
  await editPhoneName()
  await until(() => openButton(1).textContent === '手机项目', '更新手机上的项目名')
  expect(requests.filter((r) => r.method === 'PATCH')).toEqual([
    {
      origin: PHONE,
      path: '/api/workspaces/ws_same',
      method: 'PATCH',
      ws: REMOTE.id,
      body: { name: '手机项目' },
      auth: 'Bearer phone-token',
    },
  ])
  expect(openButton(0).textContent).toBe(LOCAL.name)
  expect(openButton(1).getAttribute('aria-label')).toBe('手机项目，Pocket，切换项目')
  expect(store.workspace()).toBe(before)
  expect([store.state.activeConversation, reloads]).toEqual(['cv_1', 0])
})

test.each([
  [422, { error: '缺少 pinned（布尔）' }, '不支持重命名项目'],
  [200, { ok: true }, '不支持重命名项目'],
  [422, { error: '项目名称包含控制字符' }, '项目名称包含控制字符'],
  [404, { error: '项目不存在' }, '项目不存在'],
] as const)('重命名失败时明确提示旧设备或保留服务端原因：%s %j', async (status, body, reason) => {
  respond((r) => {
    if (r.path === '/api/cloud/devices/dev_phone/open') return open()
    if (r.path === '/api/cloud/devices') return directory()
    if (r.path === '/api/workspaces') return json({ workspaces: [LOCAL] })
    if (r.method === 'PATCH') return json(body, status)
    return undefined
  })
  await editPhoneName()
  await until(() => !!host.querySelector('.side-error'), '显示重命名失败原因')
  expect(host.querySelector('.side-error')?.textContent).toContain(reason)
  expect(openButton(1).textContent).toBe(REMOTE.name)
  expect(toPhone()).toHaveLength(1)
})

test('其他设备上的项目菜单发往该设备并带该项目的 ws，本机同 id 项目不受影响', async () => {
  requests.length = 0
  const [pin] = await menu(1)
  pin!.click()
  await until(() => toPhone().length === 1, '置顶请求')
  expect(toPhone()[0]).toEqual({
    origin: PHONE,
    method: 'PATCH',
    path: '/api/workspaces/ws_same',
    ws: 'ws_same',
    auth: 'Bearer phone-token',
    body: { pinned: true },
  })
  expect(requests.some((r) => r.origin === HOME && r.method === 'PATCH')).toBe(false)
})
