/** 覆盖 HtmlSandbox 在安卓操作远程电脑项目时的隐藏页、查看连接和普通预览。 */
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
} from '../../lib/devices/page.test-helper.ts'

const computer = 'https://device.example.org'
installPage(`${HOME}/?android=1`, {
  globals: { __QYWORK__: { base: HOME, token: 'local' }, __QYWORK_ANDROID__: true },
  session: { 'qywork.target': { deviceId: 'pc', platform: 'win32', name: '电脑' } },
})
afterAll(uninstallPage)
const { render } = await import('solid-js/web')
const { client, setWorkspace, setState } = await import('../../lib/store/index.ts')
const { default: HtmlFilePreview } = await import('./HtmlSandbox.tsx')
const art = await import('../canvas/art.ts')
client.bind({ base: computer, token: 'remote', origin: 'mobile' })
setWorkspace({ id: 'ws_pc', root: '/project', name: '电脑项目' })
setState('activeConversation', 'cv_pc')
respond(() => json({ tabId: 'bt_pc' }))

for (const [mode, connected, content, remote] of [
  ['相邻文件由电脑浏览器打开', true, '<script src="./local.js"></script>', true],
  ['自包含页面保留普通沙箱预览', true, '<p>独立页面</p>', false],
  ['浏览器未连接时保留普通沙箱预览', false, '<script src="./local.js"></script>', false],
] as const) {
  test(`安卓查看电脑项目：${mode}`, async () => {
    const caps = capabilitiesFor('win32')
    setState('capabilities', {
      ...caps,
      browser: { connected, runtimeSupported: connected, presentation: 'embedded' },
    })
    const mount = spyOn(art, 'mountSandboxPage').mockImplementation((_frame, _page, ready) => {
      ready()
      return () => {}
    })
    requests.length = 0
    FakeSocket.all.length = 0
    const host = document.createElement('div')
    const dispose = render(
      () => <HtmlFilePreview path="page.html" mtime={1} content={content} />,
      host,
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      const pages = requests.filter((r) => r.path.startsWith('/api/browser/'))
      const views = FakeSocket.all.filter((s) => s.url.includes('/browser/view'))
      if (remote) {
        expect(pages).toHaveLength(1)
        expect(pages[0]).toMatchObject({
          origin: computer,
          ws: 'ws_pc',
          method: 'POST',
          path: '/api/browser/pages',
          body: { hidden: true, url: 'file:///project/page.html', conversationId: 'cv_pc' },
        })
        expect(views).toHaveLength(1)
        expect(new URL(views[0]!.url).searchParams.get('tabId')).toBe('bt_pc')
        expect(host.querySelector('.remote-view')).not.toBeNull()
        expect(mount).not.toHaveBeenCalled()
      } else {
        expect(pages).toEqual([])
        expect(views).toEqual([])
        expect(host.querySelector('iframe.html-file-frame')?.getAttribute('sandbox')).toBe(
          'allow-scripts',
        )
        expect(mount).toHaveBeenCalledTimes(1)
      }
    } finally {
      dispose()
      mount.mockRestore()
    }
  })
}
