import { afterAll, beforeAll, expect, test } from 'bun:test'
import { installPage, requests, uninstallPage } from '../../lib/devices/page.test-helper.ts'

beforeAll(() =>
  installPage('https://qywork.io/cloud/workspace/', {
    globals: { __QYWORK_CLOUD__: true, __QYWORK_CLOUD_DEVICES__: [] },
  }),
)
afterAll(uninstallPage)

test('网页工作区尚未选择设备时只使用浏览器偏好，不请求设备配置或环境', async () => {
  const { render } = await import('solid-js/web')
  const { GeneralSettings } = await import('./GeneralSettings.tsx')
  const { settingsAvailable } = await import('./pages.ts')
  const root = document.createElement('div')
  const dispose = render(() => <GeneralSettings />, root)
  try {
    expect(root.textContent).toContain('主题')
    expect(root.textContent).not.toMatch(/运行环境|默认权限|配置文件|个性化|宠物皮肤|重试/)
    expect(settingsAvailable('general')).toBe(true)
    expect(settingsAvailable('models')).toBe(false)
    expect(settingsAvailable('usage')).toBe(false)
    expect(requests.map((r) => r.path)).toEqual([])
  } finally {
    dispose()
  }
})
