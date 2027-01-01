/** 覆盖 appearance/preferences.ts：安卓本机打开电脑项目，项目在线与断线均不改变偏好的请求地址与身份。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { accountPreferencesEntry, DEFAULT_UI_PREFERENCES } from '@qywork/core'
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
let offline = false
let scale = 1
let reading: Promise<Response> | undefined
let saving: Promise<Response> | undefined
const baseConfig = { providers: {}, additionalDirectories: ['/private'], officeEnabled: true }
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
      return json(
        offline
          ? { state: 'signed_in', email: '', credits: null }
          : {
              state: 'signed_in',
              deviceId: 'phone',
              email: 'owner@example.org',
              verifyDevice: true,
            },
      )
    if (r.path === '/api/config') return json({ config: baseConfig, version: 'phone-config' })
    if (r.path === '/api/workspaces')
      return json({ workspace: { id: 'ws_phone', name: '手机', rootPath: '/local' } })
    if (r.path === accountPath && reading) return r.method === 'PUT' ? saving : reading
    if (r.path === accountPath && scale !== 1)
      return json(
        accountPreferencesEntry(
          {
            fontScale: scale,
            theme: 'dark',
            followUpMode: 'steer',
            hideChatCredits: true,
            idleCompaction: false,
            compactSmall: 65,
            autoDownload: false,
            accent: '#112233',
            officeEnabled: false,
            desktopEnabled: true,
            mode: 'full',
          },
          42,
          true,
        ),
      )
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
  expect((await import('../../../devices/target.ts')).androidHost).toBe(true)
})
afterAll(uninstallPage)

test('电脑离线时安卓按本人账号读取；电脑重连、推送与切换项目均不覆盖账号偏好', async () => {
  store.setState('connection', 'offline')
  const stop = store.observePreferences()
  try {
    expect(requests).toHaveLength(0)
    const { refreshCloudState } = await import('../../cloud.ts')
    await Promise.all([refreshCloudState(), refreshCloudState()])
    expect(requests.filter((r) => r.path === '/api/cloud/state')).toHaveLength(1)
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

test('安卓冷启动沿用本人首屏，身份恢复后读取最新字号，只回填本机支持的设置', async () => {
  const { refreshCloudState } = await import('../../cloud.ts')
  const { applyFontScale } = await import('../font-scale.ts')
  const { applyTheme } = await import('../../theme.ts')
  localStorage.setItem('qywork.fontScale', '0.95')
  scale = 1.1
  requests.length = 0
  let stop = store.observePreferences()
  try {
    await until(() => requests.some((r) => r.method === 'PUT'), '应用本机配置')
    expect(store.fontScale()).toBe(1.1)
    expect(store.currentPersonalization().accent).toBe('#112233')
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([
      {
        path: '/api/config',
        method: 'PUT',
        origin: HOME,
        ws: null,
        auth: 'Bearer android-token',
        body: {
          baseVersion: 'phone-config',
          config: {
            ...baseConfig,
            officeEnabled: false,
            idleCompaction: false,
            compactPercent: { small: 65 },
            updates: { autoCheck: true, autoDownload: false },
          },
        },
      },
    ])
    stop()
    applyFontScale(0.95, false)
    applyTheme('light', false)
    offline = true
    await refreshCloudState()
    requests.length = 0
    stop = store.observePreferences()
    expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.1')
    expect(store.theme()).toBe('dark')
    expect(store.currentPersonalization().accent).toBe('#112233')
    expect(requests).toHaveLength(0)
    offline = false
    scale = 1.15
    window.dispatchEvent(new Event('online'))
    await until(() => store.fontScale() === 1.15, '恢复账号字号')
    expect(requests.slice(0, 2).map((r) => [r.path, r.origin])).toEqual([
      ['/api/cloud/state', HOME],
      [accountPath, HOME],
    ])
    expect(localStorage.getItem('qywork.fontScale')).toBe('0.95')
    expect([store.followUpMode(), store.hideChatCredits()]).toEqual(['steer', true])
  } finally {
    scale = 1
    offline = false
    stop()
  }
})

test('读取账号期间修改字号并切回手机，保存新值后才重载，首屏不回到旧字号', async () => {
  const { navigation } = await import('../../../devices/target.ts')
  const { switchDevice, cancelSwitch } = await import('../../devices.ts')
  const { readAccountScreen } = await import('./screen.ts')
  const get = Promise.withResolvers<Response>()
  const put = Promise.withResolvers<Response>()
  reading = get.promise
  saving = put.promise
  const reload = navigation.reload
  const scales: (number | undefined)[] = []
  navigation.reload = () => {
    scales.push(readAccountScreen()?.preferences.fontScale)
  }
  requests.length = 0
  const stop = store.observePreferences()
  try {
    store.editPreferences({ fontScale: 1.2 })
    const switching = switchDevice(null, { id: 'ws_phone' })
    await until(() => requests.some((r) => r.path === '/api/workspaces'), '目标确认')
    await Bun.sleep(0)
    expect(scales).toEqual([])
    get.resolve(json({ preferences: { ...DEFAULT_UI_PREFERENCES, fontScale: 1.1 }, updatedAt: 7 }))
    await until(
      () => requests.some((r) => r.path === accountPath && r.method === 'PUT'),
      '提交字号',
    )
    expect(store.fontScale()).toBe(1.2)
    expect(scales).toEqual([])
    put.resolve(json({ preferences: { ...DEFAULT_UI_PREFERENCES, fontScale: 1.2 }, updatedAt: 8 }))
    await switching
    expect(scales).toEqual([1.2])
    expect(
      requests
        .filter((r) => r.path === accountPath && r.method === 'PUT')
        .map((r) => [r.origin, r.body]),
    ).toEqual([[HOME, { fontScale: 1.2 }]])
  } finally {
    navigation.reload = reload
    cancelSwitch()
    reading = saving = undefined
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
