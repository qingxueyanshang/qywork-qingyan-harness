/** 覆盖 appearance/preferences.ts：原生端本人授权、首次导入、登录切换、设备回退及并发提交。 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from 'bun:test'
import { DEFAULT_UI_PREFERENCES as defaults, type UiPreferencesEntry } from '@qywork/core'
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
    if (path === '/api/cloud/state' || path === '/api/cloud/login' || path === '/api/cloud/logout')
      return json(account)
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

test('电脑补验证后将调整方向导入空账号，手机改为加入队列后重新打开通用设置即更新', async () => {
  jest.useFakeTimers()
  account = { ...signed('a'), verifyDevice: true }
  await cloud.refreshCloudState()
  local = { preferences: saved, updatedAt: 3 }
  remote = { preferences: defaults, updatedAt: 0 }
  stop = store.observePreferences()
  await settle()
  expect(store.followUpMode()).toBe('steer')
  expect(calls.map((c) => c.path)).toEqual([LOCAL])
  account = signed('a')
  await cloud.refreshCloudState()
  await settle()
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

test('未验证时沿用本机；验证后云端尚未提供接口时仍可保存、接收设备推送', async () => {
  account = { ...signed('a'), verifyDevice: true }
  await cloud.refreshCloudState()
  stop = store.observePreferences()
  await settle()
  expect(calls.map((r) => r.path)).toEqual([LOCAL])
  reply = () => json({ message: '接口不存在' }, 404)
  account = signed('a')
  await cloud.refreshCloudState()
  await settle()
  expect(calls.map((r) => r.path)).toEqual([LOCAL, CLOUD, LOCAL])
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

test('旧账号迟到的空记录不触发初始化，旧设备不支持控制会话时不请求账号偏好', async () => {
  const delayed = Promise.withResolvers<Response>()
  reply = () => delayed.promise
  stop = store.observePreferences()
  expect(calls[0]?.id).toBe('a')
  account = { state: 'signed_in', email: 'b@example.org', deviceId: 'b' }
  await cloud.refreshCloudState()
  await settle()
  delayed.resolve(json({ preferences: defaults, updatedAt: 0 }))
  await settle()
  expect(calls.map((r) => [r.path, r.id])).toEqual([
    [CLOUD, 'a'],
    [LOCAL, null],
  ])
  expect(store.theme()).toBe('light')
  expect(puts()).toEqual([])
})

test('控制会话失效后核对本人授权，取消此前的草稿，重新验证时立即读取账号偏好', async () => {
  const deferred = Promise.withResolvers<Response>()
  reply = () => deferred.promise
  stop = store.observePreferences()
  store.editPreferences({ theme: 'dark' })
  account = { ...signed('a'), verifyDevice: true }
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
