/** 覆盖 PdfPages、HtmlPreview 与 RemoteHtmlPreview 的首次读取、加载与错误终态。 */
import { afterAll, afterEach, beforeAll, expect, jest, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createSignal, type JSX } from 'solid-js'

let PdfPages: typeof import('./PdfPages.tsx').default
beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  mock.module('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '/worker.mjs' }))
  PdfPages = (await import('./PdfPages.tsx')).default
}, 30_000)
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  jest.useRealTimers()
  mock.restore()
})
afterAll(() => GlobalRegistrator.unregister())

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

async function switchTo(view: () => JSX.Element) {
  const { render } = await import('solid-js/web')
  const { HoldSwitch } = await import('../HoldSwitch.tsx')
  const [next, setNext] = createSignal(false)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <HoldSwitch key={next()} fallback={<div role="progressbar" />}>
        {(opened) => (opened ? view() : <p>上一个文件</p>)}
      </HoldSwitch>
    ),
    host,
  )
  await flush()
  setNext(true)
  await flush()
  return host
}

test('PDF 首段读取超过 200 毫秒仍保留旧正文；读取失败后显示错误', async () => {
  const { client } = await import('../../lib/store/index.ts')
  const { SLOW_MS } = await import('../../lib/resource.ts')
  const read = Promise.withResolvers<Response>()
  spyOn(client, 'raw').mockImplementation(() => read.promise)
  jest.useFakeTimers()
  const host = await switchTo(() => <PdfPages path="test.pdf" mtime={1} />)
  expect(host.textContent).toBe('上一个文件')
  jest.advanceTimersByTime(SLOW_MS)
  await flush()
  expect(host.querySelector('[role="progressbar"]')).not.toBeNull()
  expect(host.textContent).toBe('上一个文件')
  read.resolve(new Response('', { status: 404 }))
  await flush()
  expect(host.querySelector('.preview-note')?.textContent).toBe('无法读取文件')
  expect(host.querySelector('.preview-loading')).toBeNull()
})

test('远程 HTML 以文件路径打开隐藏页；等待超过 200 毫秒仍保留旧正文，打开失败后显示错误', async () => {
  const { default: RemoteHtmlPreview } = await import('../remote-browser/RemoteHtmlPreview.tsx')
  const { client, setState, setWorkspace } = await import('../../lib/store/index.ts')
  setState('activeConversation', 'cv_remote')
  const { SLOW_MS } = await import('../../lib/resource.ts')
  const opening = Promise.withResolvers<never>()
  setWorkspace({ id: 'ws', name: 'ws', root: '/sample#3' })
  const api = spyOn(client, 'api').mockImplementation(() => opening.promise)
  jest.useFakeTimers()
  const host = await switchTo(() => <RemoteHtmlPreview path="a%23.html" mtime={1} />)
  expect(JSON.parse(String(api.mock.calls[0]?.[1]?.body))).toMatchObject({
    url: 'file:///sample%233/a%2523.html',
    conversationId: 'cv_remote',
    hidden: true,
  })
  expect(host.textContent).toBe('上一个文件')
  jest.advanceTimersByTime(SLOW_MS + 1)
  await flush()
  expect(host.querySelector('[role="progressbar"]')).not.toBeNull()
  expect(host.textContent).toBe('上一个文件')
  opening.reject(new Error('无法打开页面'))
  await flush()
  expect(host.querySelector('.preview-note')?.textContent).toBe('无法打开页面')
  expect(host.querySelector('.preview-loading')).toBeNull()
})

test('HTML 宿主首次连接前显示已报告的原因；连接后在同一预览中打开文件', async () => {
  const { default: HtmlPreview } = await import('./HtmlPreview.tsx')
  const { setState, setWorkspace } = await import('../../lib/store/index.ts')
  const { SLOW_MS } = await import('../../lib/resource.ts')
  const bridge = await import('../../lib/browser.ts')
  const opening = Promise.withResolvers<never>()
  const open = spyOn(bridge, 'openBrowserPage').mockImplementation(() => opening.promise)
  setState('activeConversation', 'cv_desktop')
  setWorkspace({ id: 'ws', name: 'ws', root: '/sample#3' })
  setState('capabilities', { browser: { connected: false, unavailable: 'not_found' } } as never)
  jest.useFakeTimers()
  const host = await switchTo(() => <HtmlPreview path="a.html" mtime={1} />)
  expect(host.querySelector('.preview-note')?.textContent).toBe('未找到 Chrome、Edge 或 Chromium')
  setState('capabilities', { browser: { connected: true, presentation: 'embedded' } } as never)
  jest.advanceTimersByTime(SLOW_MS)
  await flush()
  expect(open).toHaveBeenCalledWith('file:///sample%233/a.html', 'ws', 'cv_desktop', true)
  expect(host.querySelector('.preview-loading')).not.toBeNull()
  opening.reject(new Error('无法打开页面'))
  await flush()
  expect(host.querySelector('.preview-note')?.textContent).toBe('无法打开页面')
  expect(host.querySelector('.preview-loading')).toBeNull()
})
