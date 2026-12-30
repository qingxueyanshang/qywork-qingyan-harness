/** 覆盖 client.ts 在 Android WebView 中向电脑上的会话发送消息与切换设备时的行为。 */
import { afterAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  FakeSocket,
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from './devices/page.test-helper.ts'

installPage(`${HOME}/?android=1#t=local`, {
  globals: { __QYWORK_ANDROID__: true },
  session: {
    'qywork.target': { deviceId: 'pc', name: '电脑', platform: 'win32' },
    '@pc/qywork.workspace': { id: 'ws_same', name: '项目', root: 'D:/project' },
  },
})
afterAll(uninstallPage)

test('手机在电脑项目发消息，切到本机时不向电脑发送待确认的消息', async () => {
  respond((r) => {
    if (r.path === '/api/cloud/devices/pc/open')
      return json({ url: 'https://pc.qywork.io/#t=remote&n=Computer' })
    if (r.path === '/api/workspaces')
      return json({ workspace: { id: 'ws_same', name: '项目', rootPath: '/private/project' } })
    return undefined
  })
  const store = await import('./store/index.ts')
  await import('./store/connection.ts')
  const devices = await import('./store/devices.ts')
  const { navigation } = await import('./devices/target.ts')
  let reloaded = false
  navigation.reload = () => {
    reloaded = true
  }
  devices.connectWorkspace()
  await until(() => FakeSocket.all.length === 1, '连接电脑')
  const remote = FakeSocket.all[0]!
  remote.accept()
  expect(remote.url).toStartWith('wss://pc.qywork.io/stream')
  store.setState({ activeConversation: 'cv_1', busyConversations: [], followUps: [] })
  expect(store.sendMessage('检查这个项目')).toBe(true)
  expect(remote.sent.at(-1)).toMatchObject({
    type: 'message.send',
    entry: 'android',
    conversationId: 'cv_1',
    content: '检查这个项目',
  })
  const switching = devices.switchDevice(null, { id: 'ws_same' })
  expect(store.sendMessage('不要转到另一台设备')).toBe(false)
  await switching
  expect(reloaded).toBe(true)
  expect(requests.find((r) => r.path === '/api/workspaces')).toMatchObject({
    origin: HOME,
    auth: 'Bearer local',
  })
  expect(remote.sent.filter((m) => m.type === 'message.send')).toHaveLength(1)
  store.client.close()
})
