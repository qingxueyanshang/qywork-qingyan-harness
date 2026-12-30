/** 安卓应用操作电脑项目时，核对权限、模型请求和宿主设置的实际目标。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  FakeSocket,
  HOME,
  installPage,
  json,
  PHONE as PC,
  pairing,
  requests,
  respond,
  uninstallPage,
} from '../devices/page.test-helper.ts'

beforeAll(() => {
  installPage(`${HOME}/`, {
    globals: { __QYWORK__: { token: 'home', base: HOME }, __QYWORK_ANDROID__: true },
    session: {
      'qywork.target': { deviceId: 'dev_pc', name: '电脑', platform: 'win32' },
      '@dev_pc/qywork.workspace': { id: 'ws_pc', root: 'C:/example', name: '电脑项目' },
    },
  })
})
afterAll(uninstallPage)

test('安卓连接电脑：可切换完全访问、管理扩展、配置模型，不能调用手机上的原生选择器', async () => {
  const { delegateEvents, render } = await import('solid-js/web')
  delegateEvents(['click'])
  const store = await import('./index.ts')
  await import('./connection.ts')
  const devices = await import('./devices.ts')
  const { SettingsDialog } = await import('../../components/settings/SettingsDialog.tsx')
  const { ModeChip } = await import('../../components/ModeChip.tsx')
  const { nativeProject } = await import('../devices/native.ts')
  const config = {
    mode: 'auto',
    providers: { demo: { kind: 'openai_responses', models: { m: {} }, hasApiKey: true } },
  }
  respond((r) => {
    if (r.path === '/api/cloud/devices/dev_pc/open') return json(pairing('pc-token'))
    if (r.path === '/api/config') {
      if (r.method === 'PUT') Object.assign(config, (r.body as { config: object }).config)
      return json({
        path: 'config.json',
        version: 'pc-version',
        config,
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      })
    }
    if (r.path === '/api/models') return json({ providers: [], library: [] })
    if (r.path === '/api/host/environment') return json({ environment: [] })
    if (r.path === '/api/plugins') return json({ dir: 'plugins', plugins: [], failures: [] })
    if (r.path === '/api/models/pull' || r.path === '/api/probe') return json({})
    return undefined
  })
  devices.connectWorkspace()
  await until(() => FakeSocket.all.length === 1, '连接项目所在的电脑')
  const socket = FakeSocket.all[0]!
  socket.start()
  socket.deliver({
    type: 'hello.ok',
    streamId: 'pc-stream',
    currentSeq: 0,
    serverTime: Date.now(),
    capabilities: capabilitiesFor('win32'),
    busyConversations: [],
    resync: false,
    panelTabs: [],
  })
  expect(nativeProject()).toBe(false)
  store.setState('activeConversation', 'cv_pc')
  store.openSettings('general')
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <>
        <ModeChip />
        <SettingsDialog />
      </>
    ),
    root,
  )
  const button = (label: string) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  try {
    await until(() => !!button('完全访问'), '显示电脑权限')
    expect(root.textContent).toContain('运行环境')
    expect(button('权限') && button('MCP') && button('插件')).toBeDefined()
    root.querySelector<HTMLButtonElement>('.mode-chip.access')!.click()
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'conversation.setMode',
      conversationId: 'cv_pc',
      mode: 'full',
    })
    button('完全访问')!.click()
    await until(() => config.mode === 'full', '保存电脑的默认权限')
    expect(requests.find((r) => r.method === 'PUT')?.body).toMatchObject({
      baseVersion: 'pc-version',
      config: { mode: 'full' },
    })
    button('插件')!.click()
    await until(() => requests.some((r) => r.path === '/api/plugins'), '读取电脑插件')
    expect(button('导入')).toBeUndefined()
    await store.pullModels('demo')
    await store.probeModel('demo', 'm')
    await store.setEffort('demo', 'm', 'high')
    expect(config.providers.demo.models.m).toMatchObject({ effort: 'high' })
    const target = requests.filter((r) =>
      [
        '/api/config',
        '/api/models',
        '/api/models/pull',
        '/api/probe',
        '/api/plugins',
        '/api/host/environment',
      ].includes(r.path),
    )
    expect(new Set(target.map((r) => r.path)).size).toBe(6)
    for (const request of target)
      expect(request).toMatchObject({ origin: PC, ws: 'ws_pc', auth: 'Bearer pc-token' })
  } finally {
    dispose()
    root.remove()
    store.closeSettings()
    store.client.close()
  }
})
