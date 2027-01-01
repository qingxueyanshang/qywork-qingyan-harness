/** 覆盖本机安卓项目打开、接管和能力撤回，不使用远程查看连接。 */
import { afterAll, expect, spyOn, test } from 'bun:test'
import {
  capabilitiesFor,
  FakeSocket,
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from '../devices/page.test-helper.ts'

installPage(`${HOME}/?android=1`, {
  globals: { __QYWORK__: { token: 'testing' }, __QYWORK_ANDROID__: true },
})
afterAll(uninstallPage)
await import('./connection.ts')
const browser = await import('./browser.ts')
const { panelTabs, setWorkspace } = await import('./ui.ts')
const { setState } = await import('./state.ts')

test('本机浏览器就绪后在原生窗口打开与接管，不建立远程浏览器页', async () => {
  const caps = capabilitiesFor('android')
  const ws = { id: 'ws_mobile', root: '/project', name: '本机' }
  setWorkspace(ws)
  setState('activeConversation', 'cv_mobile')
  setState('capabilities', caps)
  expect(browser.browserReady()).toBe(false)
  setState('capabilities', {
    ...caps,
    features: { ...caps.features!, browser: true },
    browser: { connected: true, runtimeSupported: true },
  })
  respond(() => json({ ok: true }))
  const url = 'https://example.org/test'
  await browser.openBrowserTab(url)
  expect(requests.find((r) => r.path.startsWith('/api/browser/'))).toMatchObject({
    path: '/api/browser/show',
    method: 'POST',
    ws: ws.id,
    body: { url, conversationId: 'cv_mobile' },
  })
  await browser.showMobileBrowser('bt_mobile')
  expect(requests.at(-1)).toMatchObject({
    path: '/api/browser/show',
    body: { tabId: 'bt_mobile', conversationId: 'cv_mobile' },
  })
  setState('capabilities', capabilitiesFor('android'))
  expect(browser.browserReady()).toBe(false)
  await expect(browser.openBrowserTab(url)).rejects.toThrow('本机浏览器不可用')
  expect(requests.filter((r) => r.path.startsWith('/api/browser/'))).toHaveLength(2)
})

function localProject(connected: boolean) {
  const caps = capabilitiesFor('android')
  setWorkspace({ id: 'ws_html', root: '/project', name: '本机' })
  setState('activeConversation', 'cv_html')
  setState('capabilities', {
    ...caps,
    features: { ...caps.features!, browser: connected },
    browser: { connected, runtimeSupported: connected },
  })
  requests.length = 0
  respond(() => json({ tabId: 'bt_wrong' }))
}

test('本机浏览器已就绪时，带相邻资源的 HTML 文件仍挂载沙箱，不建立远程页或查看连接', async () => {
  localProject(true)
  const { createComponent } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { default: HtmlFilePreview } = await import('../../components/preview/HtmlSandbox.tsx')
  const art = await import('../../components/canvas/art.ts')
  const mount = spyOn(art, 'mountSandboxPage').mockImplementation((_frame, _page, ready) => {
    ready()
    return () => {}
  })
  const host = document.createElement('div')
  const dispose = render(
    () =>
      createComponent(HtmlFilePreview, {
        path: 'page.html',
        mtime: 1,
        content: '<script src="./local.js"></script>',
      }),
    host,
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(requests.filter((r) => r.path.startsWith('/api/browser/'))).toEqual([])
    expect(FakeSocket.all.some((s) => s.url.includes('/browser/view'))).toBe(false)
    expect(host.querySelector('iframe.html-file-frame')?.getAttribute('sandbox')).toBe(
      'allow-scripts',
    )
    expect(mount).toHaveBeenCalledTimes(1)
  } finally {
    dispose()
    mount.mockRestore()
  }
})

test('本机项目不采用远程页签，正文网址在宿主就绪时由原生打开，否则使用普通预览', async () => {
  localProject(true)
  const url = 'https://example.org/detail'
  browser.projectRemoteTabs([
    {
      tabId: 'bt_external',
      workspaceId: 'ws_html',
      conversationId: 'cv_html',
      url,
      title: '外部页',
    },
  ])
  browser.openLinkInPanel(url)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(requests.filter((r) => r.path.startsWith('/api/browser/')).map((r) => r.path)).toEqual([
    '/api/browser/show',
  ])
  expect(panelTabs().some((t) => t.kind === 'browser')).toBe(false)
  localProject(false)
  browser.openLinkInPanel(url)
  expect(panelTabs()).toContainEqual(expect.objectContaining({ kind: 'preview', url }))
  expect(requests.filter((r) => r.path.startsWith('/api/browser/'))).toEqual([])
})
