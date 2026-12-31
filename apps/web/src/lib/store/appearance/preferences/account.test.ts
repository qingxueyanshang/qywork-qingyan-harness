/** 覆盖 appearance/preferences.ts：原生端本人授权、首次导入、登录切换、设备回退及并发提交。 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from 'bun:test'
import {
  accountPreferencesEntry,
  DEFAULT_PERSONALIZATION,
  DEFAULT_UI_PREFERENCES as defaults,
  type UiPreferencesEntry,
} from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { HOME, installPage, json, uninstallPage } from '../../../devices/page.test-helper.ts'

const CLOUD = '/api/cloud/ui-preferences'
const LOCAL = '/api/preferences'
const original = { ...defaults, theme: 'light' as const, fontScale: 1.1 }
const saved = {
  ...defaults,
  theme: 'dark' as const,
  followUpMode: 'steer' as const,
  hideChatCredits: true,
}
const calls: { path: string; id: string | null; condition: string | null; patch: unknown }[] = []
let store: typeof import('../../index.ts')
let cloud: typeof import('../../cloud.ts')
let account: object
let local: UiPreferencesEntry
let config: Record<string, unknown>
let configStatus = 200
let stateRequest: Promise<Response> | undefined
let writes: Record<string, unknown>[]
let remote: UiPreferencesEntry
let reply: (init: RequestInit) => Response | Promise<Response> | undefined
let stop = () => {}
const signed = (id: string) => ({
  state: 'signed_in',
  deviceId: id,
  email: `${id}@example.org`,
  verifyDevice: false,
})
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const puts = () => calls.filter((r) => r.patch)

beforeAll(async () => {
  installPage('http://tauri.localhost/', {
    globals: { __QYWORK__: { token: 'local', base: HOME } },
  })
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname
    if (path === '/api/cloud/state' && stateRequest) return stateRequest
    if (path === '/api/cloud/state' || path === '/api/cloud/login' || path === '/api/cloud/logout')
      return json(account)
    if (path === '/api/config') {
      if (configStatus !== 200) return json({ message: '配置暂不可用' }, configStatus)
      if (init.method === 'PUT') {
        expect(new Headers(init.headers).get('X-QyWork-Device-Id')).toBe(
          (account as { deviceId: string }).deviceId,
        )
        const body = JSON.parse(String(init.body))
        expect(body.baseVersion).toBe('pc')
        config = body.config
        writes.push(config)
      }
      return json({ config, version: 'pc' })
    }
    if (path === '/api/personalization')
      return json({ personalization: DEFAULT_PERSONALIZATION, updatedAt: 0 })
    if (path === '/api/personalization/pet') return json(null)
    if (path !== LOCAL && path !== CLOUD) return json({}, 404)
    const headers = new Headers(init.headers)
    const patch = init.method === 'PUT' ? JSON.parse(String(init.body)) : null
    calls.push({
      path,
      id: headers.get('X-QyWork-Device-Id'),
      condition: headers.get('If-None-Match'),
      patch,
    })
    if (path === CLOUD) {
      const custom = reply(init)
      if (custom) return custom
      if (patch)
        remote = {
          preferences: { ...remote.preferences, ...patch },
          updatedAt: remote.updatedAt + 1,
        }
      return json(remote)
    }
    if (patch)
      local = { preferences: { ...local.preferences, ...patch }, updatedAt: local.updatedAt + 1 }
    return json(local)
  }) as unknown as typeof fetch
  store = await import('../../index.ts')
  cloud = await import('../../cloud.ts')
})
afterAll(uninstallPage)
beforeEach(async () => {
  calls.length = 0
  config = { providers: {} }
  configStatus = 200
  stateRequest = undefined
  writes = []
  localStorage.clear()
  localStorage.setItem('qywork.theme', 'light')
  localStorage.setItem('qywork.fontScale', '1.1')
  local = { preferences: original, updatedAt: 3 }
  remote = { preferences: saved, updatedAt: 7 }
  reply = () => undefined
  store.setState('connection', 'ready')
  account = signed('a')
  await cloud.refreshCloudState()
})
afterEach(() => {
  stop()
  jest.useRealTimers()
})

test('本人登录后只读账号，退出恢复设备记录；切换账号不继承上一账号的修改或设备历史', async () => {
  account = { state: 'signed_out' }
  await cloud.refreshCloudState()
  stop = store.observePreferences()
  await until(() => store.theme() === 'light', '显示设备主题')
  expect(calls.map((c) => c.path)).toEqual([LOCAL])
  account = signed('a')
  await cloud.cloudSignIn('login', 'a@example.org', 'password')
  await until(() => store.theme() === 'dark', '显示账号主题')
  expect(store.hideChatCredits()).toBe(true)
  expect(calls[1]).toMatchObject({ path: CLOUD, id: 'a' })
  store.editPreferences({ fontScale: 1.3 })
  expect(localStorage.getItem('qywork.theme')).toBe('light')
  expect(localStorage.getItem('qywork.fontScale')).toBe('1.1')
  expect(localStorage.getItem('qywork.followUpMode')).toBeNull()
  account = { state: 'signed_out' }
  await cloud.cloudLogout()
  await until(() => store.hideChatCredits() === false, '恢复设备读数')
  expect([store.theme(), store.fontScale(), store.followUpMode()]).toEqual(['light', 1.1, 'queue'])
  account = signed('b')
  remote = { preferences: defaults, updatedAt: 0 }
  await cloud.cloudSignIn('login', 'b@example.org', 'password')
  await until(() => store.theme() === 'system', '新账号保留默认值')
  expect(calls.map((c) => [c.path, c.id])).toEqual([
    [LOCAL, null],
    [CLOUD, 'a'],
    [LOCAL, null],
    [CLOUD, 'b'],
  ])
  expect(puts()).toEqual([])
  expect(local.preferences).toEqual(original)
})

test('电脑只要已登录就将调整方向导入空账号，手机改为加入队列后重新打开通用设置即更新', async () => {
  jest.useFakeTimers()
  account = { ...signed('a'), verifyDevice: true }
  await cloud.refreshCloudState()
  local = { preferences: saved, updatedAt: 3 }
  remote = { preferences: defaults, updatedAt: 0 }
  stop = store.observePreferences()
  await settle()
  expect(store.followUpMode()).toBe('steer')
  expect(calls.map((c) => c.path)).toEqual([CLOUD, LOCAL, CLOUD])
  expect(puts()).toEqual([{ path: CLOUD, id: 'a', patch: saved, condition: '*' }])
  expect(remote.preferences.followUpMode).toBe('steer')
  remote = { preferences: { ...saved, followUpMode: 'queue' }, updatedAt: 2 }
  jest.advanceTimersByTime(1200)
  store.openSettings('general')
  try {
    await settle()
    expect(store.followUpMode()).toBe('queue')
    expect(local.preferences.followUpMode).toBe('steer')
    expect(puts()).toHaveLength(1)
  } finally {
    store.closeSettings()
  }
})

test('手机先改主题，电脑补齐未改过的字段，下一次变更应用到运行配置而不重复提交', async () => {
  jest.useFakeTimers()
  account = { ...signed('a'), verifyDevice: true }
  await cloud.refreshCloudState()
  config = {
    providers: {},
    idleCompaction: false,
    compactPercent: { small: 65 },
    additionalDirectories: ['private'],
  }
  local = { preferences: saved, updatedAt: 1 }
  remote = accountPreferencesEntry({ theme: 'light' }, 3, false)
  reply = (init) =>
    init.method === 'PUT'
      ? json(
          accountPreferencesEntry(
            { ...saved, theme: 'light', idleCompaction: false, compactSmall: 65 },
            4,
            true,
          ),
        )
      : undefined
  stop = store.observePreferences()
  await settle()
  expect(puts()).toEqual([
    {
      path: CLOUD,
      id: 'a',
      patch: { ...saved, idleCompaction: false, compactSmall: 65 },
      condition: '*',
    },
  ])
  expect(store.theme()).toBe('light')
  expect(store.followUpMode()).toBe('steer')
  expect(writes).toEqual([])
  remote = accountPreferencesEntry(
    { ...saved, idleCompaction: true, compactSmall: 70, petVisible: false, accent: '#ffee11' },
    5,
    true,
  )
  window.dispatchEvent(new Event('focus'))
  jest.advanceTimersByTime(1200)
  await settle()
  expect(writes).toHaveLength(1)
  expect(config).toMatchObject({
    compactPercent: { small: 70 },
    additionalDirectories: ['private'],
  })
  expect(config.idleCompaction).not.toBe(false)
  expect(store.petPrefs().place).toBe('hidden')
  expect(store.currentPersonalization().accent).toBe('#ffee11')
  expect(puts()).toHaveLength(1)
  jest.advanceTimersByTime(30000)
  await settle()
  expect(writes).toHaveLength(1)
})

test('换到空账号后清除前一账号已写入的压缩、更新和模块选项，保留本机授权目录', async () => {
  config = { providers: {}, additionalDirectories: ['local'] }
  remote = accountPreferencesEntry(
    { compactSmall: 65, idleCompaction: false, autoDownload: false, mediaEnabled: false },
    5,
    true,
  )
  stop = store.observePreferences()
  await settle()
  expect(config).toMatchObject({
    compactPercent: { small: 65 },
    idleCompaction: false,
    updates: { autoDownload: false },
    mediaEnabled: false,
  })
  account = signed('b')
  remote = accountPreferencesEntry({}, 0, false)
  await cloud.refreshCloudState()
  await settle()
  expect(config).toMatchObject({
    compactPercent: { small: 80 },
    idleCompaction: true,
    updates: { autoDownload: true },
    mediaEnabled: true,
    additionalDirectories: ['local'],
  })
  expect(puts()).toEqual([])
  expect(writes).toHaveLength(2)
})

test('换账号清除上一账号的宠物开关与个性化，不改变原电脑历史', async () => {
  remote = accountPreferencesEntry({ petVisible: false, accent: '#123abc' }, 3, true)
  stop = store.observePreferences()
  await settle()
  expect(store.petPrefs().place).toBe('hidden')
  expect(store.currentPersonalization().accent).toBe('#123abc')
  account = signed('b')
  remote = accountPreferencesEntry({}, 0, false)
  await cloud.refreshCloudState()
  await settle()
  expect(store.petPrefs().place).toBe('desktop')
  expect(store.currentPersonalization().accent).toBe(DEFAULT_PERSONALIZATION.accent)
  expect(puts()).toEqual([])
  expect(localStorage.getItem('qywork.pet')).toBeNull()
})

test('首次填充仅提交真实设备历史；并发初始化时采用先保存的一端', async () => {
  remote = { preferences: defaults, updatedAt: 0 }
  reply = (init) =>
    init.method === 'PUT' ? json({ preferences: saved, updatedAt: 42 }) : undefined
  stop = store.observePreferences()
  await settle()
  expect(calls).toEqual([
    { path: CLOUD, id: 'a', condition: null, patch: null },
    { path: LOCAL, id: null, condition: null, patch: null },
    { path: CLOUD, id: 'a', condition: '*', patch: original },
  ])
  expect(store.theme()).toBe('dark')
  expect(store.hideChatCredits()).toBe(true)
})

test('新安装和仅有默认值的设备都不初始化云端，不使用页面上残留的主题', async () => {
  localStorage.clear()
  remote = { preferences: defaults, updatedAt: 0 }
  for (const updatedAt of [0, 1]) {
    local = { preferences: defaults, updatedAt }
    stop = store.observePreferences()
    await settle()
    expect(store.theme()).toBe('system')
    expect(puts()).toEqual([])
    stop()
  }
})

test('未启用设备控制时仍访问本人账号，云端尚未提供接口时沿用本机', async () => {
  account = { ...signed('a'), verifyDevice: true }
  await cloud.refreshCloudState()
  reply = () => json({ message: '接口不存在' }, 404)
  stop = store.observePreferences()
  await settle()
  expect(calls.map((r) => r.path)).toEqual([CLOUD, LOCAL])
  expect(store.preferencesError()).toBeNull()
  store.editPreferences({ fontScale: 1.25 })
  await until(() => local.preferences.fontScale === 1.25, '设备保存字号')
  expect(puts()).toEqual([{ path: LOCAL, id: null, condition: null, patch: { fontScale: 1.25 } }])
  store.applyEvent({
    seq: 1,
    at: 0,
    event: { type: 'preferences.changed', preferences: saved },
  } as never)
  expect(store.theme()).toBe('dark')
})

test('本人设备暂时失去连接保留已取得的值；恢复时合并窗口、网络与前台事件，后台停止刷新', async () => {
  jest.useFakeTimers()
  stop = store.observePreferences()
  await settle()
  expect(store.theme()).toBe('dark')
  account = { state: 'signed_in', email: 'a@example.org', credits: null }
  await cloud.refreshCloudState()
  store.setState('connection', 'reconnecting')
  reply = () => {
    throw new TypeError('连接中断')
  }
  jest.advanceTimersByTime(2_000)
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(store.theme()).toBe('dark')
  expect(store.preferencesError()).not.toBeNull()
  expect(calls.map((r) => r.path)).toEqual([CLOUD, CLOUD])
  account = signed('a')
  await cloud.refreshCloudState()
  reply = () => undefined
  remote = { preferences: original, updatedAt: 8 }
  for (let i = 0; i < 4; i++) {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  }
  jest.advanceTimersByTime(1_100)
  await settle()
  expect(calls.map((r) => r.id)).toEqual(['a', 'a', 'a'])
  expect(store.theme()).toBe('light')
  expect(store.preferencesError()).toBeNull()
  remote = { preferences: defaults, updatedAt: 9 }
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'qywork.preferences.changed', newValue: '9' }),
  )
  jest.advanceTimersByTime(1_100)
  await settle()
  expect(store.theme()).toBe('system')
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  try {
    jest.advanceTimersByTime(60_000)
    await settle()
    expect(calls).toHaveLength(4)
  } finally {
    Reflect.deleteProperty(document, 'visibilityState')
  }
  remote = { preferences: saved, updatedAt: 10 }
  jest.advanceTimersByTime(30_000)
  await settle()
  expect(store.theme()).toBe('dark')
  expect(calls).toHaveLength(5)
  stop()
  window.dispatchEvent(new Event('focus'))
  jest.advanceTimersByTime(60_000)
  expect(calls).toHaveLength(5)
})

test('滑块连续修改与在途提交串行合并，不回退新值，保留另一端刚修改的字段', async () => {
  jest.useFakeTimers()
  stop = store.observePreferences()
  await settle()
  const delayed = Promise.withResolvers<Response>()
  reply = () => delayed.promise
  store.editPreferences({ fontScale: 1.2 })
  store.editPreferences({ fontScale: 1.25, theme: 'light' })
  jest.advanceTimersByTime(300)
  store.editPreferences({ fontScale: 1.3 })
  jest.advanceTimersByTime(300)
  expect(puts()).toEqual([
    { path: CLOUD, id: 'a', condition: null, patch: { fontScale: 1.25, theme: 'light' } },
  ])
  store.applyEvent({
    seq: 1,
    at: 0,
    event: { type: 'preferences.changed', preferences: defaults },
  } as never)
  expect(store.fontScale()).toBe(1.3)
  const observed: number[] = []
  const { createEffect, createRoot } = await import('solid-js')
  const dispose = createRoot((end) => {
    createEffect(() => {
      observed.push(store.fontScale())
    })
    return end
  })
  reply = () => undefined
  remote = { preferences: { ...original, fontScale: 1.25 }, updatedAt: 9 }
  delayed.resolve(json(remote))
  await settle()
  dispose()
  expect(observed).toEqual([1.3])
  expect(puts()[1]).toEqual({ path: CLOUD, id: 'a', condition: null, patch: { fontScale: 1.3 } })
  expect([store.theme(), store.fontScale(), store.hideChatCredits()]).toEqual(['light', 1.3, false])
  expect(local.preferences).toEqual(original)
  expect(localStorage.getItem('qywork.fontScale')).toBe('1.1')
})

test('切换账号后丢弃上个账号的在途响应与待提交字段，不将其错误显示在新账号', async () => {
  jest.useFakeTimers()
  stop = store.observePreferences()
  await settle()
  const delayed = Promise.withResolvers<Response>()
  reply = () => delayed.promise
  store.editPreferences({ fontScale: 1.2 })
  jest.advanceTimersByTime(300)
  store.editPreferences({ followUpMode: 'queue' })
  account = signed('b')
  reply = () => undefined
  remote = { preferences: original, updatedAt: 2 }
  await cloud.refreshCloudState()
  await settle()
  delayed.resolve(json({ message: '账号已变更' }, 401))
  jest.advanceTimersByTime(300)
  await settle()
  expect(store.preferencesError()).toBeNull()
  expect([store.theme(), store.fontScale()]).toEqual(['light', 1.1])
  expect(puts()).toEqual([{ path: CLOUD, id: 'a', condition: null, patch: { fontScale: 1.2 } }])
  store.editPreferences({ hideChatCredits: true })
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(puts()[1]).toEqual({
    path: CLOUD,
    id: 'b',
    condition: null,
    patch: { hideChatCredits: true },
  })
})

test('旧账号迟到的空记录不触发初始化，不支持控制会话的设备仍读取新账号设置', async () => {
  const delayed = Promise.withResolvers<Response>()
  reply = () => delayed.promise
  stop = store.observePreferences()
  expect(calls[0]?.id).toBe('a')
  reply = () => undefined
  account = { state: 'signed_in', email: 'b@example.org', deviceId: 'b' }
  await cloud.refreshCloudState()
  await settle()
  delayed.resolve(json({ preferences: defaults, updatedAt: 0 }))
  await settle()
  expect(calls.map((r) => [r.path, r.id])).toEqual([
    [CLOUD, 'a'],
    [CLOUD, 'b'],
  ])
  expect(store.theme()).toBe('dark')
  expect(puts()).toEqual([])
})

test('刷新期间退出账号，迟到的登录状态不得重新载入原账号的偏好', async () => {
  stop = store.observePreferences()
  await settle()
  const delayed = Promise.withResolvers<Response>()
  stateRequest = delayed.promise
  const query = cloud.refreshCloudState()
  account = { state: 'signed_out' }
  await cloud.cloudLogout()
  delayed.resolve(json(signed('a')))
  await query
  await settle()
  expect(cloud.cloudState()?.state).toBe('signed_out')
  expect(store.fontScale()).toBe(original.fontScale)
  expect(localStorage.getItem('qywork.preferences.account')).toBeNull()
  expect(calls.map((r) => r.path)).toEqual([CLOUD, LOCAL])
})

test('首次导入无法读取本机配置时仍采用手机已保存的字号，重试只补充电脑历史', async () => {
  jest.useFakeTimers()
  remote = accountPreferencesEntry({ fontScale: 1.25 }, 1, false)
  configStatus = 503
  stop = store.observePreferences()
  await settle()
  expect(store.fontScale()).toBe(1.25)
  expect(store.preferencesError()).toBe('配置暂不可用')
  expect(writes).toEqual([])
  expect(puts()).toEqual([])
  configStatus = 200
  reply = (init) =>
    init.method === 'PUT'
      ? json(accountPreferencesEntry({ ...original, fontScale: 1.25 }, 2, true))
      : undefined
  window.dispatchEvent(new Event('online'))
  jest.advanceTimersByTime(1100)
  await settle()
  expect(puts()).toEqual([{ path: CLOUD, id: 'a', condition: '*', patch: original }])
  expect([store.fontScale(), store.theme(), store.preferencesError()]).toEqual([
    1.25,
    'light',
    null,
  ])
})

test('断网未送达的偏好在恢复后只提交改动字段，保留其他设备的最新值', async () => {
  jest.useFakeTimers()
  stop = store.observePreferences()
  await settle()
  reply = () => {
    throw new TypeError('连接中断')
  }
  store.editPreferences({ fontScale: 1.2 })
  jest.advanceTimersByTime(300)
  await settle()
  expect(store.preferencesError()).not.toBeNull()
  expect(store.fontScale()).toBe(1.2)
  expect(puts()).toHaveLength(1)
  reply = () => undefined
  remote = { preferences: original, updatedAt: 9 }
  window.dispatchEvent(new Event('online'))
  jest.advanceTimersByTime(1100)
  await settle()
  expect(puts()[1]).toEqual({ path: CLOUD, id: 'a', condition: null, patch: { fontScale: 1.2 } })
  expect(remote.preferences).toEqual({ ...original, fontScale: 1.2 })
  expect([store.theme(), store.fontScale(), store.preferencesError()]).toEqual(['light', 1.2, null])
  expect(localStorage.getItem('qywork.fontScale')).toBe('1.1')
})

test('设备被移除后取消此前的草稿，再次登录时读取账号偏好', async () => {
  const deferred = Promise.withResolvers<Response>()
  reply = () => deferred.promise
  stop = store.observePreferences()
  store.editPreferences({ theme: 'dark' })
  account = { state: 'signed_out', reason: 'revoked' }
  deferred.resolve(json({}, 401))
  await settle()
  expect(calls.map((r) => r.path)).toEqual([CLOUD, LOCAL])
  expect(store.theme()).toBe('light')
  expect(store.preferencesError()).toBeNull()
  reply = () => undefined
  account = signed('a')
  await cloud.refreshCloudState()
  await settle()
  expect(store.theme()).toBe('dark')
  expect(puts()).toEqual([])
})
