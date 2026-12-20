/**
 * 覆盖范围：`App.tsx` 的 `openLink` 处理正文中的 Markdown 链接（`lib/markdown.ts` 生成），
 * `lib/store/files.ts` 的 `openFileInPanel` 与定位请求按文件类型进入画布页或文件页，`lib/store/ui.ts` 的画布页签复用，
 * `SidePanel.tsx`、`side-panel/FileBrowser.tsx` 与 `side-panel/FileTree.tsx` 的展开、选中、滚动与搜索清空，
 * `FileView.tsx` 的预览标题、`preview/view-state.ts` 的会话隔离，以及无鼠标端画布文件的文本入口。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})
afterAll(async () => GlobalRegistrator.unregister())

let dispose: (() => void) | undefined
const restore: (() => void)[] = []
afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  const store = await import('../lib/store/index.ts')
  store.setFileRevealRequest(null)
  for (const tab of store.panelTabs()) store.closePanelTab(tab.id)
  for (const reset of restore.splice(0).reverse()) reset()
  store.setOpenFile(null)
  store.setSidePanel(null)
  store.setWorkspace(null)
  store.setState({ activeConversation: null, connection: 'connecting', fileVersion: 0 })
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  sessionStorage.clear()
})

async function waitFor(done: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未更新：${document.body.innerHTML}`)
}

async function setup() {
  const store = await import('../lib/store/index.ts')
  store.setWorkspace({ id: 'ws_file_navigation', root: 'C:/项目 空格', name: '项目' })
  store.setState({ connection: 'ready', fileVersion: 0 })
  store.setFileRevealRequest(null)
  const originalApi = store.client.api
  const requests: string[] = []
  const node = (path: string, kind: 'file' | 'dir') => ({
    path,
    kind,
    name: path.split('/').pop(),
    size: 4,
    mtime: 1,
  })
  store.client.api = async <T,>(path: string): Promise<T> => {
    requests.push(path)
    const url = new URL(path, 'http://localhost')
    if (url.pathname === '/api/files/tree') {
      const dir = url.searchParams.get('path') ?? ''
      const nodes =
        dir === ''
          ? [node('output', 'dir'), node('other', 'dir')]
          : dir === 'output'
            ? [node('output/final', 'dir')]
            : dir === 'output/final'
              ? [
                  node('output/final/成品.pptx', 'file'),
                  node('output/final/分镜.canvas.json', 'file'),
                ]
              : []
      return { nodes } as T
    }
    if (url.pathname === '/api/panel/tabs' || url.pathname === '/api/panel/viewing') return {} as T
    if (url.pathname === '/api/files/preview') {
      return {
        path: url.searchParams.get('path'),
        kind: 'binary',
        size: 4,
        mtime: 1,
        truncated: false,
      } as T
    }
    if (url.pathname === '/api/files/find') return { matches: [], truncated: false } as T
    throw new Error(`未预期请求：${path}`)
  }
  restore.push(() => {
    store.client.api = originalApi
  })
  const host = document.createElement('div')
  document.body.append(host)
  const { openLink } = await import('../App.tsx')
  host.addEventListener('click', openLink)
  const { renderMarkdown } = await import('../lib/markdown.ts')
  const link = (href: string) => {
    const message = document.createElement('div')
    message.innerHTML = renderMarkdown(`[打开](<${href}>)`, 'reply')
    host.append(message)
    return message.querySelector('a')!
  }
  const click = (href: string) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    link(href).dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  const mount = async () => {
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const panel = document.createElement('div')
    host.append(panel)
    dispose = render(() => <SidePanel />, panel)
  }
  return { store, host, click, link, mount, requests }
}

test('关闭文件、收起面板或打开「新开预览」后，点击原链接均显示文件内容', async () => {
  const page = await setup()
  const link = page.link('output/final/成品.pptx')
  const preview = () => page.host.querySelector('.side-stack:not(.hidden) .preview-head')
  const close = () => page.host.querySelector<HTMLButtonElement>('.file-preview-close')!.click()
  link.click()
  await page.mount()
  await waitFor(() => !!preview())
  close()
  expect(preview()).toBeNull()
  link.click()
  await waitFor(() => !!preview())
  page.store.closePanel()
  expect(preview()).toBeNull()
  link.click()
  await waitFor(() => !!preview())
  close()
  const board = page.host.querySelector<HTMLButtonElement>('[aria-label="新开预览"]')!
  board.click()
  expect(board.getAttribute('aria-pressed')).toBe('true')
  link.click()
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  expect(board.getAttribute('aria-pressed')).toBe('false')
  expect(preview()?.textContent).toContain('成品.pptx')
  board.click()
  link.click()
  expect(preview()?.textContent).toContain('成品.pptx')
})

test('同项目切换会话时文件树搜索、预览选择页与阅读位置互不覆盖', async () => {
  const page = await setup()
  const { fileViews } = await import('./preview/view-state.ts')
  const { setState, setSidePanel } = page.store
  const search = () => page.host.querySelector<HTMLInputElement>('.tree-search')
  const board = () => page.host.querySelector<HTMLButtonElement>('[aria-label="新开预览"]')!
  const path = 'output/final/成品.pptx'
  setState('activeConversation', 'cv_b')
  setSidePanel('files')
  setState('activeConversation', 'cv_a')
  page.click(path)
  await page.mount()
  await waitFor(() => !!search() && !!page.host.querySelector('.preview-head'))
  const a = fileViews()
  a.writeView(path, { zoom: 2 })
  search()!.value = '成品'
  search()!.dispatchEvent(new Event('input', { bubbles: true }))
  board().click()
  expect(board().getAttribute('aria-pressed')).toBe('true')
  setState('activeConversation', 'cv_b')
  await waitFor(() => !!search())
  expect(board().getAttribute('aria-pressed')).toBe('false')
  expect(search()!.value).toBe('')
  expect(page.host.querySelector('.preview-head')).toBeNull()
  const b = fileViews()
  expect(b.readView(path)).toBeUndefined()
  b.writeView(path, { zoom: 1 })
  a.patchView(path, { top: 35 })
  expect(b.readView<{ zoom: number }>(path)).toEqual({ zoom: 1 })
  setState('activeConversation', 'cv_a')
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  expect(search()!.value).toBe('成品')
  expect(fileViews().readView<{ zoom: number; top: number }>(path)).toEqual({ zoom: 2, top: 35 })
  expect(page.store.openFile()).toBe(path)
})

test('回复中带虚拟目录的文件链接在关闭后仍能打开同一工作区文件', async () => {
  const page = await setup()
  const link = page.link('sandbox:/mnt/data/output/final/成品.pptx')
  expect(link.getAttribute('href')).toBeTruthy()
  link.click()
  await page.mount()
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  page.host.querySelector<HTMLButtonElement>('.file-preview-close')!.click()
  link.click()
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  expect(page.store.openFile()).toBe('output/final/成品.pptx')
  expect(page.requests.filter((p) => p.startsWith('/api/files/preview'))).toEqual(
    Array(2).fill(`/api/files/preview?path=${encodeURIComponent('output/final/成品.pptx')}`),
  )
})

test('点击目录链接只展开并定位目录，预览文件后可再次定位', async () => {
  const page = await setup()
  const link = page.link('output/final/')
  link.click()
  await page.mount()
  expect(page.store.openFile()).toBeNull()
  const folder = () => page.host.querySelector<HTMLButtonElement>('[data-path="output/final"]')
  const file = () =>
    page.host.querySelector<HTMLButtonElement>('[data-path="output/final/成品.pptx"]')
  await waitFor(() => !!file())
  expect(folder()?.getAttribute('aria-current')).toBe('true')
  file()!.click()
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  folder()!.click()
  expect(file()).toBeNull()
  link.click()
  await waitFor(() => !!file())
  expect(page.host.querySelector('.file-preview-pane')).toBeNull()
  expect(folder()?.getAttribute('aria-expanded')).toBe('true')
  expect(page.requests.filter((p) => p.startsWith('/api/files/preview'))).toHaveLength(1)
})

test('其他工作区的文件在独立页签预览，同名文件区分、同一目标复用，不切换项目或替换文件页', async () => {
  const page = await setup()
  const first = 'D:/其他项目/output/标签 修正.pptx'
  page.store.setOpenFile('output/标签 修正.pptx')
  page.click(first)
  page.click('file:///D:/其他项目/output/标签%20修正.pptx')
  page.click('D:/另一个项目/output/标签%20修正.pptx')
  expect(page.store.panelTabs().map((tab) => tab.id)).toEqual([
    `file-${first}`,
    'file-D:/另一个项目/output/标签 修正.pptx',
  ])
  page.click(first)
  await page.mount()
  await waitFor(
    () =>
      page.host.querySelector('.tab-pane.active .preview-head')?.textContent?.includes(first) ===
      true,
  )
  expect(page.requests).toContain(`/api/files/preview?path=${encodeURIComponent(first)}`)
  expect(page.store.workspace()?.id).toBe('ws_file_navigation')
  expect(page.store.fileRevealRequest()).toBeNull()
  expect(page.store.openFile()).toBe('output/标签 修正.pptx')
})

test('点击深层文件链接会展开、选中并滚动到文件；重复点击能恢复定位', async () => {
  const page = await setup()
  const scrolled: string[] = []
  const originalScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function () {
    scrolled.push(this.dataset.path ?? '')
  }
  restore.push(() => {
    HTMLElement.prototype.scrollIntoView = originalScroll
  })
  page.click('C:/项目%20空格/output/final/成品.pptx')
  await page.mount()
  const selected = () => page.host.querySelector<HTMLElement>('.tree-item.selected')
  await waitFor(() => selected()?.dataset.path === 'output/final/成品.pptx')
  expect(scrolled).toContain('output/final/成品.pptx')
  await waitFor(() => !!page.host.querySelector('.preview-head'))
  expect(page.host.querySelector('.preview-head')!.textContent).toContain('output/final/成品.pptx')
  page.host.querySelector<HTMLButtonElement>('[data-path="output"]')!.click()
  expect(selected()?.dataset.path).toBe('output')
  expect(page.store.openFile()).toBe('output/final/成品.pptx')
  const search = page.host.querySelector<HTMLInputElement>('.tree-search')!
  search.value = '不存在'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  page.click('output/./final/成品.pptx')
  await waitFor(() => selected()?.dataset.path === 'output/final/成品.pptx')
  expect(search.value).toBe('')
  expect(selected()?.getAttribute('aria-current')).toBe('true')
  expect(page.host.querySelectorAll('.tree-item.selected')).toHaveLength(1)
})

/** 原始失败形状：收起目录后再展开，其下已展开的子目录仍为展开，需要逐个收起。 */
test('收起目录时其下各级目录一并收起，再次展开只显示下一级', async () => {
  const page = await setup()
  page.store.setSidePanel('files')
  await page.mount()
  const row = (path: string) => page.host.querySelector<HTMLElement>(`[data-path="${path}"]`)
  await waitFor(() => !!row('output'))
  row('output')!.click()
  await waitFor(() => !!row('output/final'))
  row('output/final')!.click()
  await waitFor(() => !!row('output/final/成品.pptx'))

  row('output')!.click()
  await waitFor(() => !row('output/final'))
  row('output')!.click()
  await waitFor(() => !!row('output/final'))
  expect(row('output/final')!.getAttribute('aria-expanded')).toBe('false')
  expect(row('output/final/成品.pptx')).toBeNull()
})

test('画布链接进入画布页并复用页签，返回文件页后选中该画布', async () => {
  const page = await setup()
  page.store.setOpenFile('output/final/成品.pptx')
  page.click('output/final/分镜.canvas.json')
  page.click('file:///C:/项目%20空格/output/final/分镜.canvas.json')
  expect(page.store.panelTabs()).toHaveLength(1)
  expect(page.store.panelTabs()[0]?.kind).toBe('canvas')
  expect(page.store.activePanelTab()).toBe('canvas-output/final/分镜.canvas.json')
  expect(page.store.openFile()).toBeNull()
  expect(page.requests.some((path) => path.includes('/api/files/preview'))).toBe(false)
  page.store.closePanelTab(page.store.panelTabs()[0]!.id)
  page.store.openPanel('files')
  await page.mount()
  await waitFor(
    () =>
      page.host.querySelector<HTMLElement>('.tree-item.selected')?.dataset.path ===
      'output/final/分镜.canvas.json',
  )
  page.host.querySelector<HTMLButtonElement>('[data-path="output/final/分镜.canvas.json"]')!.click()
  expect(page.store.activePanelTab()).toBe('canvas-output/final/分镜.canvas.json')
  await waitFor(() => page.host.querySelector('.canvas-stage') !== null)
})

/** 原始失败形状：经云端远程访问时手机打开画布文件只显示 JSON 原文。 */
test('主指针不是鼠标的客户端同样以画布打开画布文件', async () => {
  const page = await setup()
  const original = globalThis.matchMedia
  globalThis.matchMedia = (() => ({ matches: false })) as unknown as typeof matchMedia
  restore.push(() => {
    globalThis.matchMedia = original
  })
  page.click('output/final/分镜.canvas.json')
  expect(page.store.panelTabs()).toHaveLength(1)
  expect(page.store.panelTabs()[0]?.kind).toBe('canvas')
  expect(page.store.openFile()).toBeNull()
})
