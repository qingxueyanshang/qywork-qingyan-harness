/**
 * 主站的网页工作区：没有本机，用网页登录态选择设备。
 * 覆盖 `devices/target.ts`、`devices/directory.ts` 的初始选择、`store/devices.ts` 与没有本机时的入口。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { deviceFeatures } from '@qywork/core'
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
    if (r.path === '/api/personalization/pet') return json(null)
    if (r.path === '/api/personalization/pet/options') return json({ pets: [] })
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
    if (r.path === '/api/team') return json({ roles: [{ id: 'writer', name: '写作' }] })
    if (r.path === '/api/team/raw') return json({ raw: '', path: '.qy/team.json' })
    if (r.path === '/api/tools')
      return json({
        tools: [
          'browser',
          'desktop',
          'code',
          'office',
          'mcp',
          'plugins',
          'canvas',
          'generate',
          'web',
        ].map((category) => ({
          category,
          name: `${category}_demo`,
          summary: category,
          permissionEffect: 'read',
          params: [],
        })),
      })
    if (r.path === '/api/square/items') return json({ items: [], next: null })
    if (r.path === '/api/me/ui-preferences')
      return json({
        updatedAt: 1,
        preferences: {
          theme: 'light',
          fontScale: 1,
          followUpMode: 'queue',
          hideChatCredits: false,
          ...(r.body as object),
        },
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
    const back = host.querySelector<HTMLButtonElement>('.sidebar-head .sidebar-back')
    expect(back?.textContent?.trim()).toBe('返回')
    expect(host.querySelector('.foot-row [aria-label="设备管理"]')).toBeNull()
    const assign = location.assign
    const visited: string[] = []
    try {
      location.assign = ((url: string) => visited.push(url)) as typeof location.assign
      back!.click()
      expect(visited).toEqual(['/cloud/devices'])
    } finally {
      location.assign = assign
    }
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

test('网页首屏等账号字号生效再显示，偏好读取失败也能结束加载', async () => {
  const { screenReady } = await import('./appearance/preferences.ts')
  const original = globalThis.fetch
  for (const ok of [true, false]) {
    const pending = Promise.withResolvers<Response>()
    globalThis.fetch = ((input, init) =>
      String(input).includes('/api/me/ui-preferences')
        ? pending.promise
        : original(input, init)) as typeof fetch
    const stop = store.observePreferences()
    try {
      expect(screenReady()).toBe(false)
      pending.resolve(
        ok
          ? json({
              preferences: { theme: 'light', fontScale: 1.1, followUpMode: 'queue' },
              updatedAt: 1,
            })
          : json({ message: '读取失败' }, 503),
      )
      await until(screenReady, '完成首次字号读取')
      if (ok) expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.1')
      else expect(store.preferencesError()).toBeTruthy()
    } finally {
      globalThis.fetch = original
      stop()
    }
  }
})

test('网页连接安卓后向执行端读取配置，向主站读写本人偏好，不请求电脑运行环境', async () => {
  const { render } = await import('solid-js/web')
  const { SettingsDialog } = await import('../../components/settings/SettingsDialog.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  requests.length = 0
  store.setState('capabilities', 'hostTools', false)
  const stop = store.observePreferences()
  const stopPet = store.observePet()
  store.openSettings('general')
  const dispose = render(() => <SettingsDialog />, host)
  try {
    await until(
      () => host.querySelector('.setting-rows') !== null && store.theme() === 'light',
      '显示通用设置与主站偏好',
    )
    const button = (text: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent === text)
    button('深色')!.click()
    host.querySelector<HTMLInputElement>('[aria-label="隐藏对话中的消耗金额"]')!.click()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect([store.theme(), store.hideChatCredits()]).toEqual(['dark', true])
    await until(() => requests.some((r) => r.method === 'PUT'), '提交偏好')
    expect(requests.find((r) => r.method === 'PUT')).toMatchObject({
      path: '/api/me/ui-preferences',
      body: { theme: 'dark', hideChatCredits: true },
    })
    expect(requests.some((r) => r.path === '/api/config')).toBe(true)
    expect(requests.some((r) => r.path === '/api/host/environment')).toBe(false)
    expect(
      requests.every((r) =>
        r.path === '/api/me/ui-preferences'
          ? r.origin === SITE && r.ws === null && r.auth === null
          : r.origin === PHONE && r.ws === 'ws_phone' && r.auth === 'Bearer phone-token',
      ),
    ).toBe(true)
    expect(host.textContent).toContain('上下文压缩')
    expect(requests.some((r) => r.path === '/api/personalization/pet')).toBe(true)
    expect(host.querySelector('[aria-label="宠物皮肤"]')?.textContent).toBe('团子')
    expect(requests.some((r) => r.path === '/api/personalization/pet/options')).toBe(true)
    expect(host.querySelector('.settings-error')).toBeNull()
    expect(host.textContent).not.toContain('新对话默认权限')
    expect(requests.some((r) => r.path === '/api/preferences')).toBe(false)
  } finally {
    stopPet()
    stop()
    dispose()
    host.remove()
    store.closeSettings()
  }
})

test('网页按握手分项显示安卓设置与广场；再次握手缺少分项时淘汰旧能力', async () => {
  const { render } = await import('solid-js/web')
  const { SettingsDialog } = await import('../../components/settings/SettingsDialog.tsx')
  const { SquareEntry } = await import('../../components/square/SquareEntry.tsx')
  const { listSquare, squareAvailable } = await import('./square.ts')
  const { settingsAvailable } = await import('../../components/settings/pages.ts')
  const renew = (fields: object, token: string) => {
    store.client.renew({ base: PHONE, token, origin: store.client.origin })
    const socket = FakeSocket.all.at(-1)!
    socket.start()
    socket.deliver({
      type: 'hello.ok',
      streamId: 'stream-1',
      currentSeq: 1,
      serverTime: Date.now(),
      busyConversations: [],
      panelTabs: [],
      resync: false,
      capabilities: { browser: { connected: false }, desktop: {}, ...fields },
    })
  }
  requests.length = 0
  renew({ features: deviceFeatures('android'), hostTools: false }, 'mobile')
  store.openSettings('plugins')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <>
        <SquareEntry />
        <SettingsDialog />
      </>
    ),
    host,
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  try {
    await until(() => !!button('模型') && !!button('创作广场'), '显示安卓设置和创作广场')
    expect(host.querySelector('.settings-nav .active')?.textContent).toBe('通用')
    expect(squareAvailable()).toBe(true)
    await listSquare('work', '', null)
    expect(requests.find((r) => r.path === '/api/square/items')).toMatchObject({
      origin: PHONE,
      ws: 'ws_phone',
      auth: 'Bearer mobile',
    })
    for (const label of ['记忆', '技能', '用量', '定时任务', 'Agent Team'])
      expect(button(label)).toBeDefined()
    expect(button('MCP')).toBeDefined()
    for (const label of ['权限', '插件']) expect(button(label)).toBeUndefined()
    button('模型')!.click()
    await until(() => !!button('添加接口') && !!button('模型库'), '显示模型设置')
    button('Agent Team')!.click()
    await until(() => host.textContent!.includes('写作'), '显示项目角色')
    expect(host.textContent).not.toContain('外部 CLI')
    button('模块')!.click()
    await until(() => host.textContent!.includes('canvas_demo'), '显示模块')
    expect(host.textContent).toContain('generate_demo')
    expect(host.textContent).toContain('web_demo')
    expect(host.textContent).not.toMatch(
      /desktop_demo|browser_demo|code_demo|plugins_demo|sandboxNetwork/,
    )
    expect(host.textContent).toContain('mcp_demo')
    expect(host.textContent).toContain('office_demo')
    expect(
      requests.some((r) =>
        ['/api/team/cli', '/api/plugins', '/api/host/environment'].includes(r.path),
      ),
    ).toBe(false)
    renew({ features: { ...deviceFeatures('android'), browser: true, square: false } }, 'mixed')
    expect(button('权限')).toBeDefined()
    expect(button('创作广场')).toBeUndefined()
    expect(host.textContent).toContain('browser_demo')
    button('权限')!.click()
    await until(() => host.textContent!.includes('浏览器控制'), '仅显示可用权限')
    expect(host.textContent).not.toMatch(/电脑控制|完全访问|环境变量白名单/)
    const { syncSharedTabs, applySharedTab } = await import('./ui.ts')
    const { panelTargetOf } = await import('./files.ts')
    const workspaceId = 'ws_phone'
    const conversationId = 'cv_workbench'
    store.setState('activeConversation', conversationId)
    const plugin = {
      kind: 'plugin' as const,
      workbench: 'demo/board',
      id: 'plugin-demo/board',
      title: '工作台',
      workspaceId,
      conversationId,
    }
    const file = {
      kind: 'file' as const,
      id: 'file-a.txt',
      title: 'a.txt',
      path: 'a.txt',
      workspaceId,
      conversationId,
    }
    syncSharedTabs([plugin, file])
    applySharedTab({ type: 'panel.tabs', opened: plugin })
    expect(store.panelTabs().map((tab) => tab.kind)).toEqual(['file'])
    expect(panelTargetOf({ workbench: plugin.workbench })).toBeNull()
    store.setState('activeConversation', null)
    renew({ hostTools: false }, 'legacy-mobile')
    expect(settingsAvailable('mcp')).toBe(false)
    expect(settingsAvailable('access')).toBe(false)
    expect(squareAvailable()).toBe(false)
    renew({}, 'legacy-desktop')
    expect(settingsAvailable('access') && settingsAvailable('plugins') && squareAvailable()).toBe(
      true,
    )
    await store.refreshWorkbenches()
    expect(requests.some((r) => r.path === '/api/plugins')).toBe(false)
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
