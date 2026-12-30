/** 覆盖 appearance/preferences.ts：iOS 主站页面没有可连接设备时，偏好仍由本人的网页会话读写。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { DEFAULT_UI_PREFERENCES } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { installPage, json, uninstallPage } from '../../../devices/page.test-helper.ts'

const site = 'https://app.example.org'
const endpoint = `${site}/api/me/ui-preferences`
let store: typeof import('../../index.ts')
const calls: {
  url: string
  method: string
  credentials: RequestCredentials | undefined
  headers: Headers
  body: unknown
}[] = []
let status = 200
beforeAll(async () => {
  installPage(`${site}/cloud/workspace/`, { globals: { __QYWORK_CLOUD_DEVICES__: [] } })
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
  })
  localStorage.setItem('qywork.theme', 'dark')
  localStorage.setItem('qywork.hideChatCredits', 'true')
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({
      url,
      method: init.method ?? 'GET',
      credentials: init.credentials,
      headers: new Headers(init.headers),
      body,
    })
    if (status !== 200) return json({}, status)
    return json({ preferences: { ...DEFAULT_UI_PREFERENCES, ...body }, updatedAt: body ? 1 : 0 })
  }) as unknown as typeof fetch
  store = await import('../../index.ts')
})
afterAll(uninstallPage)

test('网页未选择设备也使用同源 Cookie，不将浏览器历史作为新账号初值', async () => {
  const stop = store.observePreferences()
  try {
    await until(() => store.theme() === 'system', '显示空账号的默认值')
    expect(store.hideChatCredits()).toBe(false)
    expect(calls).toHaveLength(1)
    store.editPreferences({ theme: 'light' })
    window.dispatchEvent(new Event('pagehide'))
    await until(() => calls.length === 2, '以网页登录态提交')
    expect(calls.map((c) => [c.url, c.method, c.credentials, c.body])).toEqual([
      [endpoint, 'GET', 'same-origin', undefined],
      [endpoint, 'PUT', 'same-origin', { theme: 'light' }],
    ])
    for (const { headers } of calls) {
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('X-QyWork-Device-Id')).toBe(false)
      expect(headers.has('If-None-Match')).toBe(false)
    }
    expect(localStorage.getItem('qywork.theme')).toBe('dark')
    expect(localStorage.getItem('qywork.hideChatCredits')).toBe('true')
  } finally {
    stop()
  }
})

test('网页会话失效不向设备重试，也不将待提交修改交给后续登录的账号', async () => {
  status = 401
  calls.length = 0
  const stop = store.observePreferences()
  try {
    store.editPreferences({ fontScale: 1.1 })
    await until(() => store.preferencesError() !== null, '请求未授权')
    status = 200
    window.dispatchEvent(new Event('pagehide'))
    expect(calls.map((c) => c.method)).toEqual(['GET'])
    expect(localStorage.getItem('qywork.fontScale')).toBeNull()
  } finally {
    stop()
  }
})

test('主站未支持账号偏好且没有可用设备时保留浏览器本地记录', async () => {
  status = 404
  calls.length = 0
  const stop = store.observePreferences()
  try {
    await until(() => store.hideChatCredits() === true, '恢复浏览器偏好')
    expect(store.theme()).toBe('dark')
    expect(store.preferencesError()).toBeNull()
    store.editPreferences({ hideChatCredits: false, theme: 'light' })
    window.dispatchEvent(new Event('pagehide'))
    expect(localStorage.getItem('qywork.theme')).toBe('light')
    expect(localStorage.getItem('qywork.hideChatCredits')).toBe('false')
    expect(calls.map((c) => c.url)).toEqual([endpoint])
  } finally {
    stop()
  }
})
