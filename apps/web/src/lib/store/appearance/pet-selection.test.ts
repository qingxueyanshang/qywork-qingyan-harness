/** 覆盖本机宠物选择迁移、重新连接与内置宠物切换；独立于账号的界面偏好。 */
import { afterAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from '../../devices/page.test-helper.ts'

afterAll(uninstallPage)

test('桌面端首次连接迁入原选项，重连不覆盖设备选择，开关只保存在查看端', async () => {
  installPage('http://tauri.localhost/', {
    globals: {
      __QYWORK__: { token: 'test', base: HOME },
      __TAURI_INTERNALS__: {
        metadata: { currentWebview: { label: 'main' } },
        invoke: async () => undefined,
        transformCallback: () => 1,
      },
    },
  })
  const path = '/api/personalization/pet'
  localStorage.setItem('qywork.pet', JSON.stringify({ place: 'desktop', pack: 'whale' }))
  let current: string | null = null
  respond((r) => {
    if (r.path !== path) return
    if (r.method === 'PUT') current = (r.body as { id: string | null }).id
    return json(current === null ? null : { id: current, pack: { name: current }, updatedAt: 10 })
  })
  const store = await import('../index.ts')
  const dispose = store.observePet()
  try {
    store.setState('connection', 'ready')
    await until(() => store.petPack()?.id === 'whale', '迁入桌面选项')
    const calls = () => requests.filter((r) => r.path === path)
    expect(calls()).toMatchObject([
      { method: 'PUT', origin: HOME, body: { id: 'whale', initialize: true } },
    ])
    expect(JSON.parse(localStorage.getItem('qywork.pet')!)).toEqual({ place: 'desktop' })
    store.setState('connection', 'reconnecting')
    current = 'cat'
    store.setState('connection', 'ready')
    await until(() => store.petPack()?.id === 'cat', '读取重连后的选项')
    store.setPetPrefs({ place: 'hidden' })
    expect(JSON.parse(localStorage.getItem('qywork.pet')!)).toEqual({ place: 'hidden' })
    expect(calls().map((r) => r.method)).toEqual(['PUT', 'GET'])
    store.setPetPrefs({ pack: null })
    await until(() => store.petPack() === null, '切回内置宠物')
    expect(current).toBeNull()
    expect(calls().at(-1)?.body).toEqual({ id: null, initialize: false })
  } finally {
    dispose()
  }
})
