/** 安卓宿主与正在查看的远程项目不共享系统动作。 */
import { afterAll, expect, test } from 'bun:test'
import { HOME, installPage, json, respond, uninstallPage } from './page.test-helper.ts'

installPage(`${HOME}/?android=1`, {
  globals: {
    __QYWORK_ANDROID__: true,
    __QYWORK_ANDROID_ACTION__: async () => {
      throw new Error('不可调用')
    },
    __QYWORK_ANDROID_REVOKE__: async () => true,
  },
  session: { 'qywork.target': { deviceId: 'dev_other', platform: 'android', name: '同名手机' } },
})
afterAll(uninstallPage)

test('安卓原生宿主查看另一部安卓手机上的项目时无本机动作入口', async () => {
  const store = await import('../store/index.ts')
  const { androidActionTarget } = await import('./android-actions.ts')
  const { refreshCloudState } = await import('../store/cloud.ts')
  respond((r) =>
    r.path === '/api/cloud/state'
      ? json({
          state: 'signed_in',
          accountId: 'owner',
          email: 'phone@example.com',
          deviceId: 'dev_phone',
        })
      : undefined,
  )
  await refreshCloudState()
  store.setWorkspace({ id: 'ws_same', name: '同名项目', root: '/work' })
  store.setState({
    connection: 'ready',
    activeConversation: 'cv_same',
    conversations: [{ id: 'cv_same', workspaceId: 'ws_same' }] as never,
  })
  expect(androidActionTarget()).toBeNull()
})
