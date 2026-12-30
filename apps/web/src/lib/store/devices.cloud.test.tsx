/**
 * 主站的网页工作区：没有本机，用网页登录态选择设备。
 * 覆盖 `devices/target.ts`、`devices/directory.ts` 的初始选择、`store/devices.ts` 与没有本机时的入口。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  FakeSocket,
  installPage,
  json,
  PHONE,
  pairing,
  requests,
  respond,
  uninstallPage,
} from '../devices/page.test-helper.ts'

const SITE = 'https://www.qywork.io'
const device = (id: string, extra: object = {}) => ({
  id,
  name: 'Pocket',
  platform: 'android',
  online: true,
  projects: [],
  ...extra,
})
const project = (id: string, extra: object = {}) => ({ id, name: id, createdAt: 5, ...extra })

const LIST = [
  device('dev_off', { online: false, projects: [project('ws_off', { createdAt: 1 })] }),
  device('dev_pc', {
    platform: 'win32',
    projects: [project('ws_gone', { createdAt: 1, unavailable: true }), project('ws_pc')],
  }),
  device('dev_phone', { projects: [project('ws_phone', { pinnedAt: 9 })] }),
]

let store: typeof import('./index.ts')
let devices: typeof import('./devices.ts')
let target: typeof import('../devices/target.ts')
let signedIn = true

beforeAll(async () => {
  installPage(`${SITE}/cloud/workspace/`, {
    globals: { __QYWORK_CLOUD__: true, __QYWORK_CLOUD_DEVICES__: LIST },
  })
  respond((r) => {
    if (!signedIn) return json({ error: { code: 'unauthorized', message: '未登录' } }, 401)
    if (r.path === '/api/devices') return json(LIST)
    if (r.path === '/api/devices/dev_phone/open') return json(pairing('phone-token'))
    if (r.path === '/api/config')
      return json({
        path: 'device/config.json',
        version: 'v1',
        config: { providers: {} },
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      })
    if (r.path === '/api/models') return json({ providers: [], library: [] })
    if (r.path === '/api/preferences')
      return json({
        updatedAt: 1,
        preferences: { theme: 'dark', fontScale: 1, followUpMode: 'queue', hideChatCredits: true },
      })
    if (r.path === '/api/cloud/state')
      return json({ state: 'signed_in', name: '本人', email: 'owner@example.com' })
    return undefined
  })
  store = await import('./index.ts')
  await import('./connection.ts')
  devices = await import('./devices.ts')
  target = await import('../devices/target.ts')
})
afterAll(uninstallPage)

test('选择侧栏中第一个可用项目：跳过离线设备与不可用的目录，不重复请求目录', async () => {
  expect(target.remoteTarget?.deviceId).toBe('dev_phone')
  expect(store.workspace()?.id).toBe('ws_phone')
  await devices.refreshDevices()
  expect(requests).toEqual([])
  expect(devices.devices().map((d) => d.id)).toEqual(['dev_off', 'dev_pc', 'dev_phone'])
  expect('__QYWORK_CLOUD_DEVICES__' in globalThis).toBe(false)
  await devices.refreshDevices()
  expect(requests.map((r) => [r.origin, r.path])).toEqual([[SITE, '/api/devices']])
})

test('打开设备使用网页登录态，不携带令牌；执行请求只发往设备', async () => {
  requests.length = 0
  devices.connectWorkspace()
  await until(() => FakeSocket.all.length === 1, '建立连接')
  FakeSocket.all[0]!.accept()
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    origin: SITE,
    method: 'POST',
    path: '/api/devices/dev_phone/open',
    auth: null,
  })
  await store.client.api('/api/conversations').catch(() => {})
  expect(requests[1]).toMatchObject({ origin: PHONE, ws: 'ws_phone', auth: 'Bearer phone-token' })
})

test('网页工作区同时保留账号、设备管理和目标设备支持的设置', async () => {
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('../../components/Sidebar.tsx')
  const { settingsAvailable } = await import('../../components/settings/pages.ts')
  const host = document.createElement('div')
  document.body.append(host)
  requests.length = 0
  const dispose = render(() => <Sidebar />, host)
  try {
    expect(host.querySelectorAll('.project-head')).toHaveLength(4)
    expect(host.querySelectorAll('.project-device')).toHaveLength(4)
    const { refreshCloudState } = await import('./cloud.ts')
    await refreshCloudState()
    expect(host.querySelector('.foot-account-name')?.textContent).toBe('本人')
    expect(host.querySelector('[aria-label="设备管理"]')).not.toBeNull()
    expect(requests.some((r) => r.path === '/api/workspaces')).toBe(false)
    expect(requests.find((r) => r.path === '/api/cloud/state')).toMatchObject({
      origin: PHONE,
      auth: 'Bearer phone-token',
    })
    expect([
      settingsAvailable('general'),
      settingsAvailable('models'),
      settingsAvailable('usage'),
      settingsAvailable('access'),
    ]).toEqual([true, true, true, true])
    store.setState('capabilities', 'hostTools', false)
    expect([
      settingsAvailable('models'),
      settingsAvailable('access'),
      settingsAvailable('mcp'),
      settingsAvailable('plugins'),
    ]).toEqual([true, false, false, false])
    expect([devices.hasLocalHost(), devices.isLocalExecution()]).toEqual([false, false])
  } finally {
    dispose()
    host.remove()
  }
})

test('网页连接安卓后向执行端读取配置、提交偏好，不请求电脑运行环境', async () => {
  const { render } = await import('solid-js/web')
  const { SettingsDialog } = await import('../../components/settings/SettingsDialog.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  requests.length = 0
  store.setState('capabilities', 'hostTools', false)
  store.openSettings('general')
  const dispose = render(() => <SettingsDialog />, host)
  try {
    await until(() => host.querySelector('.setting-rows') !== null, '显示通用设置')
    const button = (text: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent === text)
    button('深色')!.click()
    host.querySelector<HTMLInputElement>('[aria-label="隐藏对话中的消耗金额"]')!.click()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect([store.theme(), store.hideChatCredits()]).toEqual(['dark', true])
    await until(() => requests.some((r) => r.method === 'PUT'), '提交偏好')
    expect(requests.find((r) => r.method === 'PUT')).toMatchObject({
      path: '/api/preferences',
      body: { theme: 'dark', hideChatCredits: true },
    })
    expect(requests.some((r) => r.path === '/api/config')).toBe(true)
    expect(requests.some((r) => r.path === '/api/host/environment')).toBe(false)
    expect(
      requests.every(
        (r) => r.origin === PHONE && r.ws === 'ws_phone' && r.auth === 'Bearer phone-token',
      ),
    ).toBe(true)
    expect(host.textContent).toContain('上下文压缩')
    expect(host.querySelector('.settings-error')).toBeNull()
    expect(host.textContent).not.toContain('新对话默认权限')
  } finally {
    dispose()
    host.remove()
    store.closeSettings()
  }
})

test('没有本机时新建项目选择设备，不显示源文件夹', async () => {
  const { render } = await import('solid-js/web')
  const { NewProjectDialog } = await import('../../components/NewProjectDialog.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <NewProjectDialog
        open
        canPickFolder={false}
        devices={devices.devices()}
        onCreate={async () => {}}
        onClose={() => {}}
      />
    ),
    host,
  )
  try {
    expect([...host.querySelectorAll('.np-label')].map((e) => e.textContent)).toEqual([
      '项目名称',
      '设备',
    ])
  } finally {
    dispose()
    host.remove()
  }
})

test('登录失效：转到登录页，不清除项目', async () => {
  signedIn = false
  const visited: string[] = []
  location.assign = ((url: string) => visited.push(url)) as typeof location.assign
  await devices.refreshDevices()
  expect(visited).toEqual(['/login?next=%2Fcloud'])
  expect(devices.devices()).toHaveLength(3)
})
