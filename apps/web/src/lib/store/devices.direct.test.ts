/** 从云端直接打开的设备页面（旧入口）：只操作该设备，不视为本机。覆盖 `devices/target.ts` 与默认项目的选择。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  installPage,
  json,
  PHONE,
  requests,
  respond,
  uninstallPage,
} from '../devices/page.test-helper.ts'

beforeAll(() => {
  // 地址参数与残留的目标记录都不能使设备页面被当作安卓本机或转向其他设备。
  installPage(`${PHONE}/?android=1#t=direct-token&n=Pocket`, {
    session: { 'qywork.target': { deviceId: 'dev_other', name: 'x', platform: 'win32' } },
  })
  respond((r) => {
    if (r.path === '/api/workspaces')
      return json({
        workspaces: [
          { id: 'ws_gone', name: '不可用', createdAt: 1, unavailable: true },
          { id: 'ws_a', name: '甲', createdAt: 2, unavailable: false },
        ],
      })
    if (r.path === '/api/conversations')
      return json({ conversations: [{ id: 'cv_a', title: '会话' }], seq: 1 })
    return undefined
  })
})
afterAll(uninstallPage)

test('不是本机、不是远程目标，不请求账号与设备目录', async () => {
  const devices = await import('./devices.ts')
  const { androidHost, remoteTarget } = await import('../devices/target.ts')
  expect([devices.hasLocalHost(), devices.isRemoteWorkspace(), androidHost]).toEqual([
    false,
    false,
    false,
  ])
  expect([remoteTarget, devices.homeClient === (await import('./client.ts')).client]).toEqual([
    null,
    true,
  ])
  await devices.refreshDevices()
  expect(requests).toEqual([])
})

test('设备页面不使用安卓宿主的更新入口', async () => {
  const called: string[] = []
  Object.assign(globalThis, {
    __QYWORK_ANDROID__: true,
    __QYWORK_APP_UPDATE__: async (action: string) => called.push(action),
  })
  const { actOnUpdate, appUpdate, observeAppUpdate } = await import('./app-update.ts')
  observeAppUpdate()()
  await actOnUpdate('check')
  expect([called, appUpdate()]).toEqual([[], null])
})

test('设备页面不使用安卓的目录选择器：授权标识只在手机本机有效', async () => {
  const { canPickFolder } = await import('../devices/folder.ts')
  Object.assign(globalThis, { __QYWORK_PICK_TREE__: async () => null })
  expect(canPickFolder()).toBe(false)
})

test('没有项目记录时打开设备上第一个可用的项目，不发送缺少 ws 的请求', async () => {
  const store = await import('./index.ts')
  await store.restoreWorkspaceSession()
  expect(store.workspace()?.id).toBe('ws_a')
  expect(requests.some((r) => r.path === '/api/workspace' && r.ws === null)).toBe(false)
  expect(requests.find((r) => r.path === '/api/conversations')).toMatchObject({
    origin: PHONE,
    ws: 'ws_a',
    auth: 'Bearer direct-token',
  })
})
