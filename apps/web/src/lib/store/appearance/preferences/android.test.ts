/** 覆盖 appearance/preferences.ts：安卓本机打开电脑项目，项目在线与断线均不改变偏好的请求地址与身份。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { DEFAULT_UI_PREFERENCES } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import {
  HOME,
  installPage,
  json,
  PHONE as PC,
  requests,
  respond,
  uninstallPage,
} from '../../../devices/page.test-helper.ts'

const accountPath = '/api/cloud/ui-preferences'
const localPath = '/api/preferences'
const ids: (string | null)[] = []
let legacy = false
let empty = false
let store: typeof import('../../index.ts')
beforeAll(async () => {
  installPage(`${HOME}/?android=1#t=android-token`, {
    session: {
      'qywork.target': { deviceId: 'pc', name: '电脑', platform: 'win32' },
      '@pc/qywork.workspace': { id: 'ws_pc', root: '', name: '电脑项目' },
    },
  })
  const send = globalThis.fetch
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes(accountPath)) ids.push(new Headers(init?.headers).get('X-QyWork-Device-Id'))
    return send(url, init)
  }) as unknown as typeof fetch
  respond((r) => {
    if (r.path === '/api/cloud/state')
      return json({
        state: 'signed_in',
        deviceId: 'phone',
        email: 'owner@example.org',
        verifyDevice: true,
      })
    if (r.path === accountPath && legacy) return json({}, 404)
    if (r.path === accountPath && empty)
      return json({ preferences: DEFAULT_UI_PREFERENCES, updatedAt: 0, desktopImported: false })
    if (r.path !== accountPath && r.path !== localPath) return undefined
    return json({
      preferences: {
        ...DEFAULT_UI_PREFERENCES,
        theme: r.path === localPath ? 'light' : 'dark',
        ...(r.body as object),
      },
      updatedAt: 1,
    })
  })
  store = await import('../../index.ts')
  store.client.bind({ base: PC, origin: 'mobile', token: 'pc-token' })
  const { refreshCloudState } = await import('../../cloud.ts')
  await refreshCloudState()
  expect((await import('../../../devices/target.ts')).androidHost).toBe(true)
})
afterAll(uninstallPage)

test('电脑离线时安卓按本人账号读取；电脑重连、推送与切换项目均不覆盖账号偏好', async () => {
  store.setState('connection', 'offline')
  const stop = store.observePreferences()
  try {
    await until(() => store.theme() === 'dark', '取得本人主题')
    store.setState('connection', 'ready')
    store.applyEvent({
      seq: 1,
      at: 0,
      event: { type: 'preferences.changed', preferences: DEFAULT_UI_PREFERENCES },
    } as never)
    expect(store.theme()).toBe('dark')
    store.editPreferences({ followUpMode: 'steer' })
    window.dispatchEvent(new Event('pagehide'))
    await until(() => requests.some((r) => r.method === 'PUT'), '提交修改')
    const sent = requests.filter((r) => r.path.endsWith('preferences'))
    expect(sent.map((r) => [r.method, r.path, r.origin, r.ws, r.auth])).toEqual([
      ['GET', accountPath, HOME, null, 'Bearer android-token'],
      ['PUT', accountPath, HOME, null, 'Bearer android-token'],
    ])
    expect(ids).toEqual(['phone', 'phone'])
    expect(sent[1]?.body).toEqual({ followUpMode: 'steer' })
  } finally {
    stop()
  }
})

test('安卓先登录空账号时使用默认值，不将手机历史或电脑项目写成账号初值', async () => {
  empty = true
  requests.length = 0
  localStorage.setItem('qywork.theme', 'light')
  const stop = store.observePreferences()
  try {
    await until(() => store.theme() === 'system', '采用默认主题')
    expect(requests.map((r) => [r.method, r.path])).toEqual([['GET', accountPath]])
  } finally {
    empty = false
    stop()
  }
})

test('云端未提供接口时仅探测一次，安卓改用本机偏好而非电脑同名项目的偏好', async () => {
  legacy = true
  requests.length = 0
  const stop = store.observePreferences()
  try {
    await until(() => store.theme() === 'light', '取得设备主题')
    store.editPreferences({ fontScale: 1.2 })
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('focus'))
    await until(() => requests.some((r) => r.method === 'PUT'), '保存到本机')
    expect(requests.map((r) => [r.path, r.origin, r.method])).toEqual([
      [accountPath, HOME, 'GET'],
      [localPath, HOME, 'GET'],
      [localPath, HOME, 'PUT'],
    ])
    expect(store.preferencesError()).toBeNull()
  } finally {
    stop()
  }
})
