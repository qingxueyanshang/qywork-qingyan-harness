/**
 * 覆盖 `SidePanel.tsx` 与 `side-panel/` 下的全部文件（`FileBrowser.tsx`、`FileTree.tsx`、`TreeMenu.tsx`、
 * `ChangeRecord.tsx`），以及 `FileView.tsx`。
 *
 * 文件页根目录行的刷新按钮。
 *
 * 该按钮位于文件树与已打开文件共用的文件页中，点击后刷新整页，不只重新读取左侧文件树。
 * 原始失败形状：文件树请求已发出，右侧已打开的文件仍显示旧正文，按钮看起来没有响应。
 * 另覆盖右键菜单与预览切换时的树宽规则；实际尺寸由浏览器复测验证。
 * 覆盖资源管理器菜单的文件定位、目录打开参数与失败提示。
 * 另覆盖文件预览中 Markdown 的渲染与源码切换、ZIP 归档的成员列表。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  // 此处检查隔离页的地址、沙箱权限和卸载，不向本机发起页面导航。
  GlobalRegistrator.register({
    url: 'http://localhost/',
    settings: { disableIframePageLoading: true },
  })
  // 组件可能已由其他用例导入；每个新 document 均需注册 JSX 的委托事件。
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined
function observeVideoCreation() {
  const create = jest.spyOn(document, 'createElement')
  const videos = () =>
    create.mock.results
      .map((r) => r.value)
      .filter((el): el is HTMLVideoElement => el instanceof HTMLVideoElement)
  return {
    get video() {
      return videos()[0]
    },
    videos,
    [Symbol.dispose]: () => create.mockRestore(),
  }
}

let restoreShell: (() => void) | undefined

beforeEach(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ connection: 'ready', fileVersion: 0 })
})

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  restoreApi?.()
  restoreApi = undefined
  restoreShell?.()
  restoreShell = undefined

  const store = await import('../lib/store/index.ts')
  store.setOpenFile(null)
  store.setSidePanel(null)
  store.setWorkspace(null)
  // 文件树的展开与选中在挂载之间保留（刷新恢复），每条用例从未记录的状态开始。
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  sessionStorage.clear()
  store.setState({
    activeConversation: null,
    connection: 'connecting',
    fileVersion: 0,
    fileChanges: [],
    views: {},
  })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('右键菜单不改变文件树的伸展规则，只有文件预览参与分栏', async () => {
  const store = await import('../lib/store/index.ts')
  const originalApi = store.client.api
  store.client.api = async <T,>(path: string): Promise<T> => {
    if (path.startsWith('/api/files/tree'))
      return { nodes: [{ name: 'a.bin', path: 'a.bin', kind: 'file', size: 1, mtime: 1 }] } as T
    if (path.startsWith('/api/files/preview'))
      return { path: 'a.bin', kind: 'binary', note: '测试预览', truncated: false } as T
    throw new Error(`未预期请求：${path}`)
  }
  restoreApi = () => {
    store.client.api = originalApi
  }
  store.setWorkspace({ id: 'ws_tree_menu', root: 'C:/work', name: 'work' })
  store.setOpenFile(null)
  store.setSidePanel('files')
  const { render } = await import('solid-js/web')
  const { default: SidePanel } = await import('./SidePanel.tsx')
  const host = document.createElement('div')
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/panel.css', import.meta.url), 'utf8')
  document.head.append(style)
  document.body.append(host)
  dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
  try {
    await waitFor(
      () => !!host.querySelector('.tree-top .tree-item'),
      () => host.innerHTML,
    )
    const tree = host.querySelector<HTMLElement>('.file-tree-col')!
    expect(window.getComputedStyle(tree).flexGrow).toBe('1')
    for (let i = 0; i < 3; i++) {
      const row = host.querySelector('.tree-top .tree-item')!
      row.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 300,
          clientY: 120,
        }),
      )
      const menu = host.querySelector<HTMLElement>('.tree-menu')!
      expect(menu).not.toBeNull()
      expect(window.getComputedStyle(tree).flexGrow).toBe('1')
      expect(window.getComputedStyle(menu).position).toBe('fixed')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(host.querySelector('.tree-menu')).toBeNull()
      expect(window.getComputedStyle(tree).flexGrow).toBe('1')
    }
    store.setOpenFile('a.bin')
    await waitFor(
      () => !!host.querySelector('.preview'),
      () => host.innerHTML,
    )
    expect(window.getComputedStyle(tree).width).toBe('208px')
    store.setOpenFile(null)
    expect(window.getComputedStyle(tree).flexGrow).toBe('1')
  } finally {
    style.remove()
  }
})

test('连续文件失效合并为一次读取，并显示最后的文件树', async () => {
  const store = await import('../lib/store/index.ts')
  const originalApi = store.client.api
  let calls = 0
  store.client.api = async <T,>(path: string): Promise<T> => {
    if (!path.startsWith('/api/files/tree')) return {} as T
    calls += 1
    return {
      nodes: [
        {
          name: `版本-${store.state.fileVersion}.txt`,
          path: 'final.txt',
          kind: 'file',
          size: 1,
          mtime: store.state.fileVersion,
        },
      ],
    } as T
  }
  restoreApi = () => {
    store.client.api = originalApi
  }
  store.setWorkspace({ id: 'ws_batch_files', root: 'C:/work', name: 'work' })
  store.setSidePanel('files')
  const { render } = await import('solid-js/web')
  const { default: SidePanel } = await import('./SidePanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(SidePanel, host)
  await waitFor(
    () => host.textContent?.includes('版本-0.txt') === true,
    () => host.textContent ?? '',
  )
  for (let i = 1; i <= 10; i++) store.setState('fileVersion', i)
  expect(calls).toBe(1)
  await waitFor(
    () => host.textContent?.includes('版本-10.txt') === true,
    () => host.textContent ?? '',
  )
  expect(calls).toBe(2)
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 100; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

describe('文件树取消选中', () => {
  async function mount() {
    const store = await import('../lib/store/index.ts')
    const original = store.client.api
    const created: string[] = []
    store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (path.startsWith('/api/files/tree?path=')) return { nodes: [] } as T
      if (path.startsWith('/api/files/tree'))
        return {
          nodes: [
            {
              name: '素材',
              path: '素材',
              kind: 'dir',
              children: [{ name: '参考.bin', path: '素材/参考.bin', kind: 'file' }],
            },
          ],
        } as T
      if (path.startsWith('/api/files/preview'))
        return { path: '素材/参考.bin', kind: 'binary', note: '测试预览', truncated: false } as T
      if (path.startsWith('/api/files/create')) {
        const body = JSON.parse(String(init?.body))
        created.push(body.path)
        return { node: { name: body.path.split('/').at(-1), ...body } } as T
      }
      throw new Error(`未预期请求：${path}`)
    }
    restoreApi = () => {
      store.client.api = original
    }
    store.setWorkspace({ id: 'ws_tree_selection', root: 'C:/work', name: 'work' })
    store.setSidePanel('files')
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host)
    await waitFor(
      () => !!host.querySelector('[data-path="素材"]'),
      () => host.innerHTML,
    )
    return { host, store, created }
  }

  const click = (el: HTMLElement) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    el.click()
  }

  test.each(['空白', '预览', '面板外'])(
    '点击%s取消选中，保留已打开的文件和展开的目录',
    async (where) => {
      const { host, store } = await mount()
      click(host.querySelector<HTMLElement>('[data-path="素材"]')!)
      click(host.querySelector<HTMLElement>('[data-path="素材/参考.bin"]')!)
      await waitFor(
        () => !!host.querySelector('.preview'),
        () => host.innerHTML,
      )
      const preview = host.querySelector<HTMLElement>('.preview')!
      expect(host.querySelector('.tree-item.selected')?.getAttribute('data-path')).toBe(
        '素材/参考.bin',
      )
      click(
        where === '面板外'
          ? document.body
          : where === '预览'
            ? preview
            : host.querySelector<HTMLElement>('.file-tree-col')!,
      )
      expect(host.querySelectorAll('.tree-item.selected').length).toBe(0)
      expect(host.querySelector('[aria-current="true"]')).toBeNull()
      expect(store.openFile()).toBe('素材/参考.bin')
      expect(host.querySelector('.preview') === preview).toBe(true)
      expect(host.querySelector('[data-path="素材/参考.bin"]')).not.toBeNull()
    },
  )

  test.each([false, true])('新建使用当前选择；点击空白后改为根目录：%s', async (clear) => {
    const { host, created } = await mount()
    click(host.querySelector<HTMLElement>('[data-path="素材"]')!)
    click(host.querySelector<HTMLElement>('.tree-search')!)
    expect(host.querySelector('.tree-item.selected')?.getAttribute('data-path')).toBe('素材')
    if (clear) click(host.querySelector<HTMLElement>('.file-tree-col')!)
    click(host.querySelector<HTMLElement>('[aria-label="新建文件夹"]')!)
    const input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    click(input)
    input.value = '新目录'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => created.length === 1,
      () => JSON.stringify(created),
    )
    expect(created).toEqual([clear ? '新目录' : '素材/新目录'])
  })

  test('名称输入框按 Esc 取消后的失焦不提交；失焦即提交', async () => {
    const { host, created } = await mount()
    click(host.querySelector<HTMLElement>('[aria-label="新建文件夹"]')!)
    let input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    input.value = '取消的目录'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(created).toEqual([])

    click(host.querySelector<HTMLElement>('[aria-label="新建文件夹"]')!)
    input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    input.value = '失焦目录'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => created.length === 1,
      () => JSON.stringify(created),
    )
    expect(created).toEqual(['失焦目录'])
  })

  test('点击右键菜单与重命名输入框保留选中，点击其他区域仍能清除', async () => {
    const { host } = await mount()
    const row = host.querySelector<HTMLElement>('[data-path="素材"]')!
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const rename = [...host.querySelectorAll<HTMLElement>('.tree-menu-item')].find(
      (b) => b.textContent === '重命名',
    )!
    click(rename)
    const input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    expect(input.value).toBe('素材')
    click(input)
    expect(host.querySelector('.tree-edit-input') === input).toBe(true)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(host.querySelector('.tree-item.selected')?.getAttribute('data-path')).toBe('素材')
    click(document.body)
    expect(host.querySelector('.tree-item.selected') === null).toBe(true)
  })
})

describe('在资源管理器中显示', () => {
  async function mount(root: string, reveal: (path: string, command: string) => Promise<void>) {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    store.client.api = async <T,>(path: string): Promise<T> => {
      if (path.startsWith('/api/files/tree')) {
        return {
          nodes: [
            { name: '根目录.txt', path: '根目录.txt', kind: 'file', size: 1, mtime: 1 },
            {
              name: '素材 文件',
              path: '素材 文件',
              kind: 'dir',
              size: 0,
              mtime: 1,
              children: [
                {
                  name: '视频 1.mp4',
                  path: '素材 文件/视频 1.mp4',
                  kind: 'file',
                  size: 1,
                  mtime: 1,
                },
              ],
            },
          ],
        } as T
      }
      throw new Error(`未预期请求：${path}`)
    }
    restoreApi = () => {
      store.client.api = originalApi
    }
    const g = globalThis as Record<string, unknown>
    const previousShell = g.__TAURI_INTERNALS__
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: (cmd: string, args: { path: string }) => {
        if (cmd === 'browser_layout') return Promise.resolve()
        if (cmd !== 'reveal_workspace' && cmd !== 'reveal_file')
          throw new Error(`未预期命令：${cmd}`)
        return reveal(args.path, cmd)
      },
    }
    restoreShell = () => {
      g.__TAURI_INTERNALS__ = previousShell
    }
    store.setWorkspace({ id: 'ws_reveal', root, name: '项目' })
    store.setSidePanel('files')
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    await waitFor(
      () => !!host.querySelector('.tree-top .tree-item'),
      () => host.innerHTML,
    )
    const row = (name: string) => {
      const item = Array.from(
        host.querySelectorAll<HTMLButtonElement>('.tree-top .tree-item'),
      ).find((item) => item.textContent?.includes(name))
      expect(item).toBeDefined()
      return item!
    }
    return {
      host,
      row,
      clickReveal: (name: string) => {
        row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        const button = Array.from(host.querySelectorAll<HTMLButtonElement>('.tree-menu-item')).find(
          (item) => item.textContent === '在资源管理器中显示',
        )
        expect(button).toBeDefined()
        button!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        button!.click()
      },
    }
  }

  test.each([
    [
      'C:\\项目 工作',
      'C:\\项目 工作\\根目录.txt',
      'C:\\项目 工作\\素材 文件',
      'C:\\项目 工作\\素材 文件\\视频 1.mp4',
    ],
    [
      '\\\\server\\share\\项目 工作',
      '\\\\server\\share\\项目 工作\\根目录.txt',
      '\\\\server\\share\\项目 工作\\素材 文件',
      '\\\\server\\share\\项目 工作\\素材 文件\\视频 1.mp4',
    ],
    [
      '/tmp/项目 工作',
      '/tmp/项目 工作/根目录.txt',
      '/tmp/项目 工作/素材 文件',
      '/tmp/项目 工作/素材 文件/视频 1.mp4',
    ],
  ])('%s：文件定位选中，目录打开自身', async (root, expectedFile, expectedDir, expectedNested) => {
    const calls: { command: string; path: string }[] = []
    const page = await mount(root, async (path, command) => {
      calls.push({ command, path })
    })
    page.clickReveal('根目录.txt')
    expect(calls).toEqual([{ command: 'reveal_file', path: expectedFile }])
    expect(page.host.querySelector('.tree-menu')).toBeNull()
    page.clickReveal('素材 文件')
    expect(calls.at(-1)).toEqual({ command: 'reveal_workspace', path: expectedDir })
    page.row('素材 文件').click()
    await waitFor(
      () => page.host.textContent?.includes('视频 1.mp4') ?? false,
      () => page.host.innerHTML,
    )
    page.clickReveal('视频 1.mp4')
    expect(calls).toEqual([
      { command: 'reveal_file', path: expectedFile },
      { command: 'reveal_workspace', path: expectedDir },
      { command: 'reveal_file', path: expectedNested },
    ])
    expect(page.host.querySelector('[role="alert"]')).toBeNull()
  })

  /** 原始失败形状：整页刷新后文件树收起、选中行丢失。刷新以 `flushSession` 后重新挂载模拟。 */
  test('刷新后恢复展开的目录与选中的行', async () => {
    const { flushSession } = await import('../lib/session.ts')
    const first = await mount('C:\\项目 工作', async () => {})
    first.row('素材 文件').click()
    await waitFor(
      () => first.host.textContent?.includes('视频 1.mp4') ?? false,
      () => first.host.innerHTML,
    )
    dispose?.()
    dispose = undefined
    document.body.replaceChildren()
    restoreApi?.()
    restoreShell?.()
    flushSession()
    const second = await mount('C:\\项目 工作', async () => {})
    await waitFor(
      () => second.host.textContent?.includes('视频 1.mp4') ?? false,
      () => second.host.innerHTML,
    )
    expect(second.row('素材 文件').classList.contains('selected')).toBe(true)
  })

  test('文件树右键菜单避开后加载的原生网页；切换到网页焦点后关闭', async () => {
    const { placeBrowserView, parkBrowserView } = await import('../lib/browser.ts')
    const page = await mount('C:/ws', async () => {})
    const rect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function () {
      return this.classList.contains('tree-menu') ? new DOMRect(0, 0, 176, 185) : rect.call(this)
    }
    try {
      page
        .row('根目录.txt')
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 647, clientY: 142 }))
      const menu = page.host.querySelector<HTMLElement>('.tree-menu')!
      expect(menu.style.left).toBe('643px')
      const place = (x: number) => placeBrowserView('html', { x, y: 105, width: 328, height: 715 })
      place(752)
      expect(menu.style.left).toBe('568px')
      expect(menu.style.top).toBe('138px')
      place(700)
      expect(menu.style.left).toBe('516px')
      parkBrowserView('other')
      expect(menu.style.left).toBe('516px')
      parkBrowserView('html')
      expect(menu.style.left).toBe('643px')
      place(752)
      window.dispatchEvent(new Event('blur'))
      expect(page.host.querySelector('.tree-menu')).toBeNull()
    } finally {
      parkBrowserView('html')
      HTMLElement.prototype.getBoundingClientRect = rect
    }
  })

  test('桌面命令失败后显示原因，再次操作清除旧错误', async () => {
    let fail = true
    const page = await mount('C:\\项目 工作', async () => {
      if (fail) throw '文件不存在：C:\\项目 工作\\根目录.txt'
    })
    page.clickReveal('根目录.txt')
    await waitFor(
      () => !!page.host.querySelector('[role="alert"]'),
      () => page.host.innerHTML,
    )
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain(
      '文件不存在：C:\\项目 工作\\根目录.txt',
    )
    expect(page.host.querySelector('.tree-menu')).toBeNull()
    fail = false
    page.clickReveal('根目录.txt')
    expect(page.host.querySelector('[role="alert"]')).toBeNull()
  })
})

/**
 * 原始失败形状：子目录获取失败后节点保持展开、内容为空、没有任何提示；
 * 删除失败时确认框关闭，文件树没有变化，也没有提示。
 */
describe('文件树操作失败的终态', () => {
  async function mount(api: (path: string) => unknown) {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    store.client.api = async <T,>(path: string): Promise<T> => api(path) as T
    restoreApi = () => {
      store.client.api = originalApi
    }
    store.setWorkspace({ id: 'ws_tree_fail', root: 'C:\\w', name: '项目' })
    store.setSidePanel('files')
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    await waitFor(
      () => !!host.querySelector('.tree-top .tree-item'),
      () => host.innerHTML,
    )
    const row = (name: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('.tree-top .tree-item')).find((item) =>
        item.textContent?.includes(name),
      )!
    return { host, row }
  }

  // 子层不随根请求返回（`children` 缺失），展开时按需获取。
  const ROOT = {
    nodes: [
      { name: '深层', path: '深层', kind: 'dir', size: 0, mtime: 1 },
      { name: 'a.txt', path: 'a.txt', kind: 'file', size: 1, mtime: 1 },
    ],
  }

  test('展开子目录失败：节点收起并显示原因，再次展开时重新请求', async () => {
    let fail = true
    const page = await mount((path) => {
      if (path.startsWith('/api/files/tree?path=')) {
        if (fail) throw new Error('无法读取目录')
        return { nodes: [{ name: 'b.txt', path: '深层/b.txt', kind: 'file', size: 1, mtime: 1 }] }
      }
      if (path.startsWith('/api/files/tree')) return ROOT
      throw new Error(`未预期请求：${path}`)
    })
    page.row('深层').click()
    await waitFor(
      () => !!page.host.querySelector('[role="alert"]'),
      () => page.host.innerHTML,
    )
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain('无法展开 深层')
    expect(page.row('深层').getAttribute('aria-expanded')).not.toBe('true')

    fail = false
    page.row('深层').click()
    await waitFor(
      () => page.host.textContent?.includes('b.txt') ?? false,
      () => page.host.innerHTML,
    )
  })

  test('删除失败：确认框关闭后显示原因', async () => {
    const page = await mount((path) => {
      if (path === '/api/files/delete') throw new Error('文件被占用')
      if (path.startsWith('/api/files/tree')) return ROOT
      throw new Error(`未预期请求：${path}`)
    })
    page
      .row('a.txt')
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const item = Array.from(page.host.querySelectorAll<HTMLButtonElement>('.tree-menu-item')).find(
      (b) => b.textContent === '删除',
    )!
    item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    item.click()
    await waitFor(
      () => !!document.querySelector('.confirm-dialog'),
      () => document.body.innerHTML,
    )
    document.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')!.click()
    await waitFor(
      () => !!page.host.querySelector('[role="alert"]'),
      () => page.host.innerHTML,
    )
    expect(page.host.querySelector('[role="alert"]')?.textContent).toContain('无法删除 a.txt')
    expect(document.querySelector('.confirm-dialog')).toBeNull()
  })
})

describe('文件页刷新', () => {
  test('点击一次同时重新获取文件树与当前预览', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let treeCalls = 0
    let previewCalls = 0

    ;(
      store.client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      if (path.startsWith('/api/files/tree')) {
        treeCalls += 1
        return {
          nodes: [{ name: 'a.md', path: 'a.md', kind: 'file', size: 1, mtime: treeCalls }],
        }
      }
      if (path.startsWith('/api/files/preview')) {
        previewCalls += 1
        return {
          path: 'a.md',
          kind: 'text',
          mime: 'text/markdown',
          size: 1,
          content: `第 ${previewCalls} 版`,
          truncated: false,
        }
      }
      throw new Error(`未预期请求：${path}`)
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setWorkspace({ id: 'ws_file_refresh', root: 'C:\\work', name: 'work' })
    store.setOpenFile('a.md')
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    await waitFor(
      () => treeCalls >= 1 && previewCalls >= 1,
      () => `tree=${treeCalls}, preview=${previewCalls}`,
    )
    const refresh = host.querySelector<HTMLButtonElement>('.tree-root-acts [aria-label="刷新"]')
    expect(refresh).not.toBeNull()
    refresh?.click()

    // 即使磁盘内容没有变化，点击后图标也必须有动画反馈。动画不依赖
    // 请求时长：本机请求可能在浏览器首次绘制之前就已结束。
    expect(refresh?.getAttribute('aria-busy')).toBe('true')
    expect(refresh?.querySelector<SVGElement>('svg')?.style.transform).toBe('rotate(360deg)')

    await waitFor(
      () => treeCalls >= 2 && previewCalls >= 2,
      () => `tree=${treeCalls}, preview=${previewCalls}`,
    )
  })

  test('文件页执行选中请求：Markdown 切换到源码，编辑器装配前到达的在装配后执行，已打开时立即执行，执行后清除', async () => {
    const store = await import('../lib/store/index.ts')
    const { EditorView } = await import('@codemirror/view')
    const originalApi = store.client.api
    const content = '## 1-1\n推门。\n## 1-2\n握手。\n'
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async () => ({
      path: '脚本.md',
      kind: 'text',
      mime: 'text/plain',
      size: content.length,
      content,
      language: 'markdown',
      truncated: false,
    })
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    const at = (text: string) => ({
      from: content.indexOf(text),
      to: content.indexOf(text) + text.length,
    })
    store.setFileSelectRequest({ path: '脚本.md', ...at('握手。') })

    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <FileView path="脚本.md" />, host as unknown as HTMLElement)
    const editor = () => {
      const el = host.querySelector<HTMLElement>('.cm-editor')
      return el ? EditorView.findFromDOM(el) : null
    }
    const selected = () => {
      const s = editor()?.state.selection.main
      return s ? { from: s.from, to: s.to } : null
    }
    await waitFor(
      () => store.fileSelectRequest() === null && selected()?.from === at('握手。').from,
      () =>
        `request=${JSON.stringify(store.fileSelectRequest())}, selected=${JSON.stringify(selected())}`,
    )
    expect(selected()).toEqual(at('握手。'))

    store.setFileSelectRequest({ path: '其他.md', ...at('推门。') })
    expect(store.fileSelectRequest()).not.toBeNull()
    store.setFileSelectRequest({ path: '脚本.md', ...at('推门。') })
    expect(store.fileSelectRequest()).toBeNull()
    expect(selected()).toEqual(at('推门。'))
  })

  test('开始新一轮时不重新获取未变化的文件，文件实际更新时保留阅读位置', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let previewCalls = 0

    ;(
      store.client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      if (!path.startsWith('/api/files/preview')) throw new Error(`未预期请求：${path}`)
      previewCalls += 1
      return {
        path: 'long.txt',
        kind: 'text',
        mime: 'text/plain',
        size: 100,
        content: previewCalls === 1 ? '第一版\n'.repeat(80) : '第二版\n'.repeat(80),
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setState({
      activeConversation: 'cv_file_scroll',
      views: {
        cv_file_scroll: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [],
        },
      },
      fileChanges: [{ path: 'long.txt', additions: 4, deletions: 1, changeType: 'modified' }],
    })

    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path="long.txt" refresh={store.state.fileVersion} />,
      host as unknown as HTMLElement,
    )

    await waitFor(
      () => previewCalls === 1 && host.querySelector('.cm-scroller') !== null,
      () => `preview=${previewCalls}, editor=${host.querySelector('.cm-scroller') !== null}`,
    )
    const scroller = host.querySelector<HTMLElement>('.cm-scroller')!
    scroller.scrollTop = 160

    // run.started 清空的是本轮改动摘要，磁盘内容没有变化，不应视为文件刷新。
    // 重新获取在资源判据变化时同步发起，其后的渲染只经过微任务：让出一轮事件循环后即可判定。
    store.setState('fileChanges', [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(previewCalls).toBe(1)
    expect(host.querySelector('.cm-scroller')).toBe(scroller)
    expect(scroller.scrollTop).toBe(160)

    // 下一轮再次修改同一个文件时，即使 +x/-y 与上一轮相同也必须重新获取；正文原位更新，
    // 阅读位置与编辑器 DOM 均保留。
    store.applyEvent({
      seq: 1,
      at: Date.now(),
      conversationId: 'cv_file_scroll',
      event: {
        type: 'file.changed',
        runId: 'rn_file_scroll',
        changes: [{ path: 'long.txt', additions: 4, deletions: 1, changeType: 'modified' }],
      },
    } as never)
    await waitFor(
      () =>
        previewCalls === 2 &&
        host.querySelector('.cm-content')?.textContent?.includes('第二版') === true,
      () =>
        `preview=${previewCalls}, text=${host.querySelector('.cm-content')?.textContent?.slice(0, 12)}`,
    )
    expect(host.querySelector('.cm-scroller')).toBe(scroller)
    expect(scroller.scrollTop).toBe(160)
  })

  test('连接恢复后自动重新获取文件树，不保留失败时的空快照', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let treeCalls = 0

    ;(
      store.client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      if (!path.startsWith('/api/files/tree')) throw new Error(`未预期请求：${path}`)
      treeCalls += 1
      return {
        nodes: [
          {
            name: treeCalls === 1 ? 'before.txt' : 'after.png',
            path: treeCalls === 1 ? 'before.txt' : 'after.png',
            kind: 'file',
            size: 1,
            mtime: treeCalls,
          },
        ],
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setWorkspace({ id: 'ws_reconnect_tree', root: 'C:\\work', name: 'work' })
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    await waitFor(
      () => treeCalls === 1 && host.textContent?.includes('before.txt') === true,
      () => `tree=${treeCalls}, text=${host.textContent}`,
    )
    store.setState('connection', 'reconnecting')
    await Promise.resolve()
    store.setState('connection', 'ready')

    await waitFor(
      () => treeCalls === 2 && host.textContent?.includes('after.png') === true,
      () => `tree=${treeCalls}, text=${host.textContent}`,
    )
  })
})

describe('文件树层级', () => {
  test('目录与文件共用单个主图标位，每层递进 10px', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(
      store.client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      if (path.startsWith('/api/files/tree')) {
        return {
          nodes: [
            {
              name: '目录',
              path: '目录',
              kind: 'dir',
              size: 0,
              mtime: 1,
              children: [
                {
                  name: '子文件.md',
                  path: '目录/子文件.md',
                  kind: 'file',
                  size: 1,
                  mtime: 1,
                },
                {
                  name: '子目录',
                  path: '目录/子目录',
                  kind: 'dir',
                  size: 0,
                  mtime: 1,
                  children: [],
                },
              ],
            },
            { name: '同层文件.md', path: '同层文件.md', kind: 'file', size: 1, mtime: 1 },
          ],
        }
      }
      throw new Error(`未预期请求：${path}`)
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setWorkspace({ id: 'ws_tree_indent', root: 'C:\\work', name: 'work' })
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.tree-top > li > .tree-item').length === 2,
      () => `rows=${host.querySelectorAll('.tree-top > li > .tree-item').length}`,
    )
    const rows = Array.from(host.querySelectorAll<HTMLButtonElement>('.tree-top > li > .tree-item'))
    const root = host.querySelector<HTMLElement>('.tree-root')
    const dir = rows.find((row) => row.textContent?.includes('目录'))
    const file = rows.find((row) => row.textContent?.includes('同层文件.md'))
    expect(dir?.style.paddingLeft).toBe('12px')
    expect(file?.style.paddingLeft).toBe('12px')
    expect(dir?.querySelector('.tree-chevron-slot')).not.toBeNull()
    expect(file?.querySelector('.tree-chevron-slot')).toBeNull()
    expect(dir?.children.length).toBe(2)
    expect(file?.children.length).toBe(2)
    expect(file?.querySelector('.file-type-icon')?.getAttribute('data-file-kind')).toBe('markdown')
    expect(root?.classList.contains('selected')).toBe(false)
    // 辅助功能树中目录行写明展开状态，电脑控制据此判断点击后是展开还是收起；文件行没有这一状态。
    expect(dir?.getAttribute('aria-expanded')).toBe('false')
    expect(file?.hasAttribute('aria-expanded')).toBe(false)

    dir?.click()
    await waitFor(
      () => host.textContent?.includes('子文件.md') ?? false,
      () => host.textContent ?? '',
    )
    expect(dir?.getAttribute('aria-expanded')).toBe('true')
    const childFile = Array.from(host.querySelectorAll<HTMLButtonElement>('.tree-item')).find(
      (row) => row.textContent?.includes('子文件.md'),
    )
    const childDir = Array.from(host.querySelectorAll<HTMLButtonElement>('.tree-item')).find(
      (row) => row.textContent?.includes('子目录'),
    )
    expect(childFile?.style.paddingLeft).toBe('22px')
    expect(childFile?.querySelector('.tree-chevron-slot')).toBeNull()
    expect(childFile?.querySelector('.file-type-icon')?.getAttribute('data-file-kind')).toBe(
      'markdown',
    )
    expect(childDir?.style.paddingLeft).toBe('22px')
    expect(childDir?.querySelector('.tree-chevron-slot')).not.toBeNull()
    expect(childDir?.children.length).toBe(2)
    const childTree = host.querySelector<HTMLElement>('.tree:not(.tree-top)')
    expect(childTree?.style.getPropertyValue('--tree-guide-left')).toBe('19px')
    expect(childTree?.classList.contains('tree-terminal')).toBe(false)

    childDir?.click()
    await waitFor(
      () => host.querySelectorAll('.tree:not(.tree-top)').length === 2,
      () => `trees=${host.querySelectorAll('.tree:not(.tree-top)').length}`,
    )
    const grandchildTree = host.querySelectorAll<HTMLElement>('.tree:not(.tree-top)')[1]
    expect(grandchildTree?.style.getPropertyValue('--tree-guide-left')).toBe('29px')
    expect(grandchildTree?.classList.contains('tree-terminal')).toBe(true)
    expect(childDir?.classList.contains('selected')).toBe(true)
    expect(root?.classList.contains('selected')).toBe(false)
  })
})

describe('页签栏横向滚轮', () => {
  async function renderTabs() {
    const store = await import('../lib/store/index.ts')
    // 面板当前页签按项目记录，因此先设置当前项目再切换页签。
    store.setWorkspace({ id: 'ws_tabs_wheel', root: 'C:work', name: 'work' })
    store.setSidePanel('todos')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    const tabs = host.querySelector<HTMLDivElement>('.side-tabs')
    if (!tabs) throw new Error('未渲染页签栏')
    return tabs
  }

  function setScrollBox(
    tabs: HTMLDivElement,
    opts: { width: number; content: number; left: number },
  ) {
    Object.defineProperties(tabs, {
      clientWidth: { configurable: true, value: opts.width },
      scrollWidth: { configurable: true, value: opts.content },
      scrollLeft: { configurable: true, value: opts.left, writable: true },
    })
  }

  test('宽度不足时，普通鼠标的纵向滚轮平滑移动到横向目标', async () => {
    const tabs = await renderTabs()
    setScrollBox(tabs, { width: 200, content: 500, left: 40 })

    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 })
    tabs.dispatchEvent(wheel)

    // 滚轮事件本身不直接改变滚动位置；随后由唯一的 rAF 循环逐步移动到目标。
    expect(tabs.scrollLeft).toBe(40)
    expect(wheel.defaultPrevented).toBe(true)
    await waitFor(
      () => tabs.scrollLeft === 100,
      () => `scrollLeft=${tabs.scrollLeft}`,
    )
  })

  test('连续同向滚轮累加到同一个目标，不生成多段动画', async () => {
    const tabs = await renderTabs()
    setScrollBox(tabs, { width: 200, content: 500, left: 40 })

    tabs.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30 }))
    tabs.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30 }))

    expect(tabs.scrollLeft).toBe(40)
    await waitFor(
      () => tabs.scrollLeft === 100,
      () => `scrollLeft=${tabs.scrollLeft}`,
    )
  })

  test('没有溢出或已经抵达边界时，不拦截页面滚轮', async () => {
    const tabs = await renderTabs()
    setScrollBox(tabs, { width: 200, content: 200, left: 0 })

    const noOverflow = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: 60,
    })
    tabs.dispatchEvent(noOverflow)
    expect(tabs.scrollLeft).toBe(0)
    expect(noOverflow.defaultPrevented).toBe(false)

    setScrollBox(tabs, { width: 200, content: 500, left: 300 })
    const atEnd = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 })
    tabs.dispatchEvent(atEnd)
    expect(tabs.scrollLeft).toBe(300)
    expect(atEnd.defaultPrevented).toBe(false)
  })

  test('触控板原生横向手势不重复叠加位移', async () => {
    const tabs = await renderTabs()
    setScrollBox(tabs, { width: 200, content: 500, left: 40 })

    const wheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaX: 60,
      deltaY: 5,
    })
    tabs.dispatchEvent(wheel)

    // happy-dom 不执行浏览器的原生滚动；此处验证处理器没有重复叠加位移。
    expect(tabs.scrollLeft).toBe(40)
    expect(wheel.defaultPrevented).toBe(false)
  })

  test('触控板接管时停止尚未完成的鼠标滚轮动画', async () => {
    const tabs = await renderTabs()
    setScrollBox(tabs, { width: 200, content: 500, left: 40 })
    // 动画帧由测试登记并执行，帧时刻取一秒之后：旧动画未取消时，执行一帧即向 100 移动。
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 1
    const { requestAnimationFrame: raf, cancelAnimationFrame: caf } = globalThis
    globalThis.requestAnimationFrame = (callback) => {
      frames.set(nextFrame, callback)
      return nextFrame++
    }
    globalThis.cancelAnimationFrame = (id) => {
      frames.delete(id)
    }
    try {
      tabs.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 }))
      tabs.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 20, deltaY: 5 }),
      )

      for (const callback of [...frames.values()]) callback(performance.now() + 1_000)
      // happy-dom 不执行原生横向滚动；若旧动画未取消，此时 scrollLeft 已向 100 移动。
      expect(tabs.scrollLeft).toBe(40)
    } finally {
      globalThis.requestAnimationFrame = raf
      globalThis.cancelAnimationFrame = caf
    }
  })
})

/**
 * 变更页按轮次分组：最新一轮默认展开、更早的轮次收起；表头是整个会话的合计；清单末尾的哨兵进入视口时加载下一页。
 * happy-dom 没有 IntersectionObserver，此处使用只记录回调的替身，由测试自行触发相交。
 */
describe('变更页按轮次分组', () => {
  // 面板当前页签按项目记录，因此每条用例切换页签之前须先设置项目。
  beforeEach(async () => {
    const store = await import('../lib/store/index.ts')
    store.setWorkspace({ id: 'ws_changes', root: 'C:work', name: 'work' })
  })

  class FakeObserver {
    static instances: FakeObserver[] = []
    /** 为真时观察的元素位于视口中：`observe` 随即给出相交的初始通知，与真实观察器相同。 */
    static visible = false
    observed: Element[] = []
    constructor(readonly callback: IntersectionObserverCallback) {
      FakeObserver.instances.push(this)
    }
    observe(el: Element) {
      this.observed.push(el)
      if (FakeObserver.visible) queueMicrotask(() => this.intersect())
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
    intersect() {
      this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
    }
  }

  const step = (id: string, path: string, additions: number, deletions: number) => ({
    id,
    toolName: 'edit_file',
    args: { path },
    fileChanges: [{ path, changeType: 'modified' as const, additions, deletions }],
    via: null,
  })
  /** 账本分页中的写入与 store 中的 `ChangeStep` 结构相同。 */
  const wireStep = step
  const turn = (userMessageId: string, text: string, steps: unknown[]) => ({
    userMessageId,
    text,
    origin: null,
    createdAt: 1,
    steps,
  })
  const viewWith = (changes: unknown) => ({
    transcript: [],
    history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
    changes: changes as never,
    runUserMessageId: null,
    runStartedAt: null,
    runId: null,
    liveSeq: 0,
    runSeq: 0,
    usage: null,
    generatingToolCall: false,
    request: null,
    error: null,
  })

  const mount = async () => {
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver
    FakeObserver.instances = []
    FakeObserver.visible = false
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    return host
  }

  test('最新一轮展开、更早的轮次收起；表头是整个会话的合计，不是已加载分页之和', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (p) => {
      throw new Error(`未预期请求：${p}`)
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState({
      activeConversation: 'cv_changes',
      views: {
        cv_changes: viewWith({
          turns: [
            turn('ms_2', '再改一次', [
              step('st_2', 'a.ts', 2, 0),
              step('st_3', 'a.ts', 1, 1),
              // 子 agent 的写入带来源；外部 CLI 的写入由观察器判定，没有行数
              { ...step('st_5', 'b.ts', 1, 0), via: { name: '写手' } },
              {
                id: 'st_4',
                toolName: 'cli',
                fileChanges: [{ path: 'notes.md', changeType: 'modified' as const }],
                via: { name: 'codex' },
              },
              // 同一轮中先新建后修改：行上显示净效果「新建」
              {
                id: 'st_6',
                toolName: 'run_command',
                args: { command: 'python shoot.py' },
                fileChanges: [{ path: 'shots/a.png', changeType: 'created' as const }],
                via: { name: '写手' },
              },
              {
                id: 'st_7',
                toolName: 'run_command',
                args: { command: 'python shoot.py' },
                fileChanges: [{ path: 'shots/a.png', changeType: 'modified' as const }],
                via: { name: '写手' },
              },
            ]),
            turn('ms_1', '先改 a 和 b', [step('st_1', 'a.ts', 3, 1), step('st_0', 'b.ts', 5, 0)]),
          ],
          totals: { paths: ['a.ts', 'b.ts', 'c.ts'], additions: 20, deletions: 4 },
          nextCursor: null,
          loading: null,
          error: null,
        }),
      },
    })
    store.setSidePanel('changes')
    const host = await mount()

    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 2,
      () => host.innerHTML,
    )
    expect(host.querySelector('.change-head')?.textContent).toBe('变更 3 个文件+20−4')
    const turns = [...host.querySelectorAll<HTMLButtonElement>('.change-turn')]
    expect(turns.map((t) => t.querySelector('.truncate')?.textContent)).toEqual([
      '再改一次',
      '先改 a 和 b',
    ])
    expect(turns.map((t) => t.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    // 最新一轮中同一个文件修改了两次：显示为一行、「2 次」；该轮合计只累加已知的行数
    const rows = [...host.querySelectorAll<HTMLButtonElement>('.change-files .change-row')]
    expect(rows.map((r) => r.querySelector('.truncate')?.textContent)).toEqual([
      'a.ts',
      'b.ts',
      'notes.md',
      'shots/a.png',
    ])
    expect(rows[0]?.querySelector('.change-times')?.textContent).toBe('2 次')
    expect(turns[0]?.querySelector('.change-delta')?.textContent).toBe('+4−1')
    // 没有行数的行显示变更类型，不显示 +0 −0
    expect(rows[2]?.querySelector('.change-delta')).toBeNull()
    expect(rows[2]?.querySelector('.change-kind')?.textContent).toBe('已修改')
    expect(rows[3]?.querySelector('.change-times')?.textContent).toBe('2 次')
    expect(rows[3]?.querySelector('.change-kind')?.textContent).toBe('新建')
    // 展开：逐次的来源标签
    rows[1]?.click()
    rows[2]?.click()
    await waitFor(
      () => host.querySelectorAll('.edit-head').length === 2,
      () => host.innerHTML,
    )
    expect(
      [...host.querySelectorAll('.edit-head')].map((e) => e.textContent?.replace(/\s+/g, '')),
    ).toEqual(['#1写手·编辑+1−0', '#1codex·CLI已修改'])

    turns[1]?.click()
    await waitFor(
      () => host.querySelectorAll('.change-files .change-row').length === 6,
      () => host.innerHTML,
    )
  })

  test('同一轮中新建后又删除的文件不显示，修改后再删除的显示已删除', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (p) => {
      throw new Error(`未预期请求：${p}`)
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    const ran = (id: string, command: string, changes: unknown[]) => ({
      id,
      toolName: 'run_command',
      args: { command },
      fileChanges: changes,
      via: null,
    })
    store.setState({
      activeConversation: 'cv_changes',
      views: {
        cv_changes: viewWith({
          turns: [
            turn('ms_2', '跑一轮脚本', [
              ran('st_1', 'python snap.py', [
                { path: 'cache/profile/a.bin', changeType: 'created' as const },
                { path: 'notes.md', changeType: 'modified' as const, additions: 2, deletions: 1 },
              ]),
              ran('st_2', 'rm -rf cache notes.md', [
                { path: 'cache/profile/a.bin', changeType: 'deleted' as const },
                { path: 'notes.md', changeType: 'deleted' as const },
              ]),
            ]),
            // 该轮的写入在折叠后全部丢弃：不显示节标题。
            turn('ms_1', '建了又删', [
              ran('st_0', 'python warm.py', [
                { path: 'cache/profile/b.bin', changeType: 'created' as const },
              ]),
              ran('st_00', 'rm -rf cache', [
                { path: 'cache/profile/b.bin', changeType: 'deleted' as const },
              ]),
            ]),
          ],
          // 服务端以同一个 `foldFileChanges` 折叠后返回：新建后又删除的路径不在其中。
          totals: { paths: ['notes.md'], additions: 2, deletions: 1 },
          nextCursor: null,
          loading: null,
          error: null,
        }),
      },
    })
    store.setSidePanel('changes')
    const host = await mount()

    await waitFor(
      () => host.querySelectorAll('.change-row').length === 1,
      () => host.innerHTML,
    )
    expect(host.querySelectorAll('.change-turn')).toHaveLength(1)
    const row = host.querySelector<HTMLButtonElement>('.change-files .change-row')
    expect(row?.querySelector('.truncate')?.textContent).toBe('notes.md')
    expect(row?.querySelector('.change-kind')?.textContent).toBe('已删除')
    // 表头与行使用同一份数据：新建后又删除的文件既不在行中，也不计入表头。
    expect(host.querySelector('.change-head')?.textContent).toBe('变更 1 个文件+2−1')
    expect(host.innerHTML).not.toContain('cache/profile')
  })

  test('清单末尾的哨兵进入视口时获取更早的轮次，追加到末尾', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const requested: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (p) => {
      requested.push(p)
      return {
        turns: [turn('ms_0', '最早那次', [wireStep('st_x', 'z.ts', 1, 0)])],
        totals: { paths: ['a.ts', 'z.ts'], additions: 3, deletions: 0 },
        nextCursor: null,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState({
      activeConversation: 'cv_changes',
      views: {
        cv_changes: viewWith({
          turns: [turn('ms_1', '后来', [step('st_1', 'a.ts', 2, 0)])],
          totals: { paths: ['a.ts', 'z.ts'], additions: 3, deletions: 0 },
          nextCursor: 'ms_1',
          loading: null,
          error: null,
        }),
      },
    })
    store.setSidePanel('changes')
    const host = await mount()
    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 1,
      () => host.innerHTML,
    )
    const observer = FakeObserver.instances.at(-1)
    expect(observer?.observed[0]?.classList.contains('change-more')).toBe(true)
    observer?.intersect()
    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 2,
      () => `requested=${requested.join(',')} html=${host.innerHTML}`,
    )
    expect(requested).toHaveLength(1)
    expect(requested[0]).toContain('/api/conversations/cv_changes/changes?')
    expect(requested[0]).toContain('before=ms_1')
    const turns = [...host.querySelectorAll<HTMLButtonElement>('.change-turn')]
    expect(turns.map((t) => t.querySelector('.truncate')?.textContent)).toEqual([
      '后来',
      '最早那次',
    ])
    expect(turns.map((t) => t.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    expect(turns[1]?.querySelector('.change-count')?.textContent).toBe('1 个文件')
  })

  test('更早的轮次加载失败后重试：读取一页后哨兵仍在视口中时继续读取下一页', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const pages: Record<string, unknown> = {
      ms_1: {
        turns: [turn('ms_0', '最早那次', [wireStep('st_0', 'z.ts', 1, 0)])],
        totals: { paths: ['a.ts', 'b.ts', 'z.ts'], additions: 3, deletions: 0 },
        nextCursor: null,
      },
      ms_2: {
        turns: [turn('ms_1', '中间那次', [wireStep('st_1', 'b.ts', 1, 0)])],
        totals: { paths: ['a.ts', 'b.ts', 'z.ts'], additions: 3, deletions: 0 },
        nextCursor: 'ms_1',
      },
    }
    let failed = false
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (p) => {
      if (!failed) {
        failed = true
        throw new Error('网络断开')
      }
      return pages[new URLSearchParams(p.split('?')[1]).get('before') ?? '']
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState({
      activeConversation: 'cv_changes',
      views: {
        cv_changes: viewWith({
          turns: [turn('ms_2', '后来', [step('st_2', 'a.ts', 1, 0)])],
          totals: { paths: ['a.ts', 'b.ts', 'z.ts'], additions: 3, deletions: 0 },
          nextCursor: 'ms_2',
          loading: null,
          error: null,
        }),
      },
    })
    store.setSidePanel('changes')
    const host = await mount()
    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 1,
      () => host.innerHTML,
    )
    FakeObserver.instances.at(-1)?.intersect()
    await waitFor(
      () => host.querySelector('.change-more [role="alert"]') !== null,
      () => host.innerHTML,
    )
    // 清单较短，哨兵始终在视口中：重试读取一页后，下一页由重新观察取得的初始通知读取。
    FakeObserver.visible = true
    host.querySelector<HTMLButtonElement>('.change-more .btn-ghost')?.click()
    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 3,
      () => host.innerHTML,
    )
    const turns = [...host.querySelectorAll('.change-turn .truncate')].map((t) => t.textContent)
    expect(turns).toEqual(['后来', '中间那次', '最早那次'])
  })

  test('首页加载失败有终态：显示错误与重试按钮', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let calls = 0
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async () => {
      calls += 1
      if (calls === 1) throw new Error('网络断开')
      return {
        turns: [turn('ms_1', '后来', [wireStep('st_1', 'a.ts', 2, 0)])],
        totals: { paths: ['a.ts'], additions: 2, deletions: 0 },
        nextCursor: null,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState({
      activeConversation: 'cv_changes',
      views: { cv_changes: viewWith(null) },
    })
    store.setSidePanel('changes')
    const host = await mount()
    await waitFor(
      () =>
        host
          .querySelector('[role="alert"]')
          ?.textContent?.includes('历史记录加载失败：网络断开') === true,
      () => host.innerHTML,
    )
    host.querySelector<HTMLButtonElement>('.change-more .btn-ghost')?.click()
    await waitFor(
      () => host.querySelectorAll('.change-turn').length === 1,
      () => `calls=${calls} html=${host.innerHTML}`,
    )
    expect(calls).toBe(2)
  })
})

/**
 * 新开预览看板上各行对应的页面类型。
 *
 * 内置浏览器由桌面外壳的宿主承载；其他端在服务端报告宿主已连接时经远程查看使用它，此时不提供网页预览：
 * 网页预览的 iframe 中 localhost 指向手机自身，打开电脑上的本机服务必然失败。宿主未连接时其他端提供网页预览。
 */
describe('看板按当前端实际具备的能力列出各行', () => {
  test('非桌面外壳且宿主未连接时提供网页预览，不提供内置浏览器与终端', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async () => ({
      nodes: [],
    })
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState('capabilities', {
      sandbox: { backend: 'none', active: false, reason: '' },
      browser: { connected: false, runtimeSupported: true },
    })
    store.setWorkspace({ id: 'ws_board', root: 'C:work', name: 'work' })
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    host.querySelector<HTMLButtonElement>('[aria-label="新开预览"]')?.click()
    await waitFor(
      () => host.querySelectorAll('.board-item').length > 0,
      () => host.innerHTML,
    )
    const labels = [...host.querySelectorAll('.board-label')].map((el) => el.textContent)
    expect(labels).toContain('网页预览')
    expect(labels).not.toContain('浏览器')
    expect(labels).not.toContain('终端')
  })

  test('非桌面外壳且服务端报告宿主已连接时提供内置浏览器，不提供网页预览', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async () => ({
      nodes: [],
    })
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    store.setState('capabilities', {
      sandbox: { backend: 'none', active: false, reason: '' },
      browser: {
        connected: true,
        runtimeSupported: true,
      },
    })
    store.setWorkspace({ id: 'ws_board', root: 'C:work', name: 'work' })
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

    host.querySelector<HTMLButtonElement>('[aria-label="新开预览"]')?.click()
    await waitFor(
      () => host.querySelectorAll('.board-item').length > 0,
      () => host.innerHTML,
    )
    const labels = [...host.querySelectorAll('.board-label')].map((el) => el.textContent)
    expect(labels).toContain('浏览器')
    expect(labels).not.toContain('网页预览')
    // 终端：PTY 在外壳的 Rust 侧，网页端没有。
    expect(labels).not.toContain('终端')
  })
})

/**
 * 原始失败形状：网页标题变化时页签对象被替换，按对象渲染的正文随之重建，远程画面重新连接，重连期间的轻点丢失。
 */
test('浏览器页的标题与地址变化时正文不重建', async () => {
  const { mock } = await import('bun:test')
  let mounts = 0
  mock.module('./remote-browser/RemoteBrowserPanel.tsx', () => ({
    default: (props: { id: string }) => {
      mounts += 1
      const el = document.createElement('div')
      el.className = 'remote-stub'
      el.dataset.id = props.id
      return el
    },
  }))
  const store = await import('../lib/store/index.ts')
  const ui = await import('../lib/store/ui.ts')
  store.setWorkspace({ id: 'ws_title', root: 'C:work', name: 'work' })
  const tab = (title: string, url: string) => ({
    id: 'bt_title',
    title,
    url,
    workspaceId: 'ws_title',
    createdSeq: 1,
  })
  ui.syncBrowserTabs([tab('测试页', 'http://a.test/')])
  store.setSidePanel({ tab: 'bt_title' })

  const { render } = await import('solid-js/web')
  const { default: SidePanel } = await import('./SidePanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
  await waitFor(
    () => host.querySelector('.remote-stub') !== null,
    () => host.innerHTML.slice(0, 300),
  )
  const first = host.querySelector('.remote-stub')
  ui.syncBrowserTabs([tab('clicked', 'http://a.test/#x')])
  await new Promise((r) => setTimeout(r, 0))
  expect(host.querySelector('.remote-stub')).toBe(first)
  expect(mounts).toBe(1)
  expect(host.querySelector('.side-tab .tab-name')?.textContent).toBe('clicked')
  // 先卸载面板，避免清空页签后切回文件页并请求文件树。
  dispose()
  dispose = undefined
  ui.syncBrowserTabs([])
})

describe('从可多开的页切换到固定页签', () => {
  /**
   * 原始失败形状：从内置浏览器页切换到「文件」「变更」「运行」「待办」时，可多开的页立即隐藏（网页随之移走），
   * 固定页签的首次读取完成之前面板正文为空（真实外壳中逐帧实测 20 次中 6 次空白，持续 5 至 90 毫秒）。
   * 用文件页代替浏览器页：两者显示与隐藏经同一个 `.tab-pane.active`，网页是否摆放由占位容器的矩形决定。
   */
  test('可多开的页保持显示到固定页签首次读取完成，两者在同一次更新中替换', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let releaseTree: (() => void) | undefined
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.startsWith('/api/files/tree')) {
        await new Promise<void>((resolve) => {
          releaseTree = resolve
        })
        return { nodes: [] }
      }
      if (!path.startsWith('/api/files/preview')) throw new Error(`未预期请求：${path}`)
      return {
        path: 'x.txt',
        kind: 'text',
        mime: 'text/plain',
        size: 1,
        mtime: 1,
        content: '页中的正文',
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setWorkspace({ id: 'ws_tab_hold', root: 'C:\\work', name: 'work' })
    store.openFileTab('x.txt')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    const pane = () => host.querySelector('.tab-pane.active')?.textContent ?? ''
    const browser = () => host.querySelector('.file-browser') !== null
    await waitFor(
      () => pane().includes('页中的正文'),
      () => host.innerHTML.slice(0, 400),
    )

    const states: string[] = []
    const observer = new MutationObserver(() =>
      states.push(`${pane().includes('页中的正文')}|${browser()}`),
    )
    observer.observe(host, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    })
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    jest.useFakeTimers()
    try {
      store.setSidePanel('files')
      await flush()
      jest.advanceTimersByTime(100)
      await flush()
      expect(releaseTree).toBeDefined()
      expect(pane()).toContain('页中的正文')
      expect(browser()).toBe(false)

      releaseTree?.()
      await flush()
      expect(pane()).toBe('')
      expect(browser()).toBe(true)
      expect(states.length).toBeGreaterThan(0)
      expect(states.every((st) => st === 'true|false' || st === 'false|true')).toBe(true)
    } finally {
      jest.useRealTimers()
      observer.disconnect()
    }
  })
})

describe('文件预览的切换与 PDF', () => {
  test('慢文件在原预览上方显示加载条，预览就绪后一次替换路径和正文', async () => {
    const store = await import('../lib/store/index.ts')
    const { SLOW_MS } = await import('../lib/resource.ts')
    const originalApi = store.client.api
    let releaseB: (() => void) | undefined
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.startsWith('/api/files/tree')) return { nodes: [] }
      if (!path.startsWith('/api/files/preview')) throw new Error(`未预期请求：${path}`)
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      if (file === 'b.md') {
        await new Promise<void>((resolve) => {
          releaseB = resolve
        })
      }
      return {
        path: file,
        kind: 'text',
        mime: 'text/markdown',
        size: 1,
        mtime: 1,
        content: file === 'b.md' ? '乙文件正文' : '甲文件正文',
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    store.setWorkspace({ id: 'ws_switch', root: 'C:\\work', name: 'work' })
    store.setOpenFile('a.md')
    store.setSidePanel('files')

    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    const body = () => host.querySelector('.cm-content')?.textContent ?? ''
    const head = () => host.querySelector('.preview-head')?.textContent ?? ''
    const loading = () => host.querySelector('.file-preview-pane > [role="progressbar"]') !== null
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }

    await waitFor(
      () => body().includes('甲文件正文'),
      () => host.innerHTML.slice(0, 400),
    )

    jest.useFakeTimers()
    try {
      store.setOpenFile('b.md')
      await flush()
      expect(releaseB).toBeDefined()
      expect(head()).toContain('a.md')
      expect(body()).toContain('甲文件正文')
      expect(loading()).toBe(true)

      jest.advanceTimersByTime(SLOW_MS * 2)
      await flush()
      expect(head()).toContain('a.md')
      expect(loading()).toBe(true)
      expect(body()).toContain('甲文件正文')
    } finally {
      jest.useRealTimers()
    }
    releaseB?.()
    await waitFor(
      () => body().includes('乙文件正文'),
      () => host.innerHTML.slice(0, 400),
    )

    expect(loading()).toBe(false)
    // 快速切换时也不显示空正文，不将旧路径与新正文组合。
    const states: string[] = []
    const observer = new MutationObserver(() =>
      states.push(`${head().includes('a.md') ? 'a' : 'b'}|${loading()}|${body()}`),
    )
    observer.observe(host, { childList: true, subtree: true, characterData: true })
    try {
      store.setOpenFile('a.md')
      await waitFor(
        () => body().includes('甲文件正文'),
        () => host.innerHTML.slice(0, 400),
      )
      expect(states.length).toBeGreaterThan(0)
      expect(
        states.every(
          (st) => /^b\|(true|false)\|乙文件正文$/.test(st) || st === 'a|false|甲文件正文',
        ),
      ).toBe(true)
    } finally {
      observer.disconnect()
    }
  })

  /**
   * 所有客户端（包括桌面外壳）以页面视图（`PdfPages`，pdf.js 按页绘制）显示 PDF，不交给 iframe。
   * 原始失败形状：手机浏览器不在页面中完整显示嵌入的 PDF（iOS Safari 只显示第一页，Android Chrome 不显示），
   * Linux 的系统网页组件没有 PDF 阅读器。本例在桌面外壳中运行：外壳与其他客户端走同一条路径。
   * 页面视图本身依赖 pdf.js 与画布，以替身代替；其分段读取由 `preview/pdf-source.test.ts` 锁定，绘制由浏览器复测验证。
   */
  test('桌面外壳同样以页面视图显示 PDF，不使用 iframe', async () => {
    const { mock } = await import('bun:test')
    mock.module('./preview/PdfPages.tsx', () => ({
      default: (props: { path: string; mtime: number }) => {
        const el = document.createElement('div')
        el.className = 'pdf-pages-stub'
        el.dataset.source = `${props.path}@${props.mtime}`
        return el
      },
    }))
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const originalRaw = store.client.raw
    const rawCalls: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async () => ({
      path: 'r.pdf',
      kind: 'pdf',
      mime: 'application/pdf',
      size: 9,
      mtime: 3,
      truncated: false,
    })
    ;(store.client as unknown as { raw: (path: string) => Promise<Response> }).raw = async (
      path: string,
    ) => {
      rawCalls.push(path)
      return new Response('%PDF-1.4')
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
      ;(store.client as unknown as { raw: typeof originalRaw }).raw = originalRaw
    }
    const g = globalThis as Record<string, unknown>
    const previousShell = g.__TAURI_INTERNALS__
    g.__TAURI_INTERNALS__ = { metadata: { currentWebview: { label: 'main' } } }
    restoreShell = () => {
      g.__TAURI_INTERNALS__ = previousShell
    }

    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path="r.pdf" refresh={store.state.fileVersion} />,
      host as unknown as HTMLElement,
    )
    await waitFor(
      () => host.querySelector('.pdf-pages-stub') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector<HTMLElement>('.pdf-pages-stub')?.dataset.source).toBe('r.pdf@3')
    expect(host.querySelector('iframe')).toBeNull()
    expect(rawCalls).toEqual([])
  })

  /**
   * 图片与音视频使用直链：元素自行按 Range 请求，视频边播放边加载、支持拖动进度，内存占用不随文件大小增长。
   * 令牌放在查询串中（元素无法携带请求头），修改时间写入地址，文件修改后地址随之变化。
   */
  test('图片与视频的 src 是带令牌的直链，地址包含修改时间，不整份获取字节', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const originalRaw = store.client.raw
    const rawCalls: string[] = []
    let mtime = 1
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      const video = file.endsWith('.mp4')
      return {
        path: file,
        kind: video ? 'video' : 'image',
        mime: video ? 'video/mp4' : 'image/png',
        size: 20 * 1024 * 1024,
        mtime,
        truncated: false,
      }
    }
    ;(store.client as unknown as { raw: (path: string) => Promise<Response> }).raw = async (
      path: string,
    ) => {
      rawCalls.push(path)
      return new Response('bytes')
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
      ;(store.client as unknown as { raw: typeof originalRaw }).raw = originalRaw
    }

    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const [path, setPath] = createSignal('generated/a.png')
    const [refresh, setRefresh] = createSignal(0)
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path={path()} refresh={refresh()} />,
      host as unknown as HTMLElement,
    )

    const src = (selector: string) => host.querySelector(selector)?.getAttribute('src') ?? ''
    await waitFor(
      () => src('img.preview-media').includes(`path=${encodeURIComponent('generated/a.png')}`),
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(src('img.preview-media')).toContain('/api/files/raw?')
    expect(src('img.preview-media')).toContain('&v=1')
    expect(src('img.preview-media')).toContain('token=')

    mtime = 2
    setRefresh(1)
    await waitFor(
      () => src('img.preview-media').includes('&v=2'),
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )

    using created = observeVideoCreation()
    setPath('generated/b.mp4')
    await waitFor(
      () => created.video?.src.includes(encodeURIComponent('generated/b.mp4')) ?? false,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('video')).toBeNull()
    expect(host.querySelector('.preview-loading')).not.toBeNull()
    created.video!.dispatchEvent(new Event('loadeddata'))
    const player = host.querySelector('video.preview-media')
    expect(player).toBe(created.video!)
    expect(src('video.preview-media')).toContain('/api/files/raw?')
    expect(src('video.preview-media')).toContain('&v=2')
    expect(src('video.preview-media')).toContain('token=')
    expect(rawCalls).toEqual([])
  })

  /**
   * 原始失败形状：预览视频期间窗口获得焦点或工作区其他文件发生改动时，文件失效序号递增，
   * 文件页重新获取预览；结果对象是新的，但文件未变、地址相同。此时播放器被重建，视频回到加载状态。
   */
  test('文件未变时重新获取预览不重建视频播放器，修改时间变化后重建', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let mtime = 1
    let previews = 0
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      previews += 1
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      return {
        path: file,
        kind: 'video',
        mime: 'video/mp4',
        size: 20 * 1024 * 1024,
        mtime,
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const [refresh, setRefresh] = createSignal(0)
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path="generated/clip.mp4" refresh={refresh()} />,
      host as unknown as HTMLElement,
    )
    using created = observeVideoCreation()
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    await waitFor(
      () => created.video?.src.includes(encodeURIComponent('generated/clip.mp4')) ?? false,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    created.video!.dispatchEvent(new Event('loadeddata'))
    await flush()
    const player = created.video!
    expect(host.querySelector('video.preview-media')).toBe(player)

    // 文件未变：重新获取预览后仍是同一个播放器，不出现加载状态。
    setRefresh(1)
    await waitFor(
      () => previews === 2,
      () => `previews=${previews}`,
    )
    await flush()
    expect(host.querySelector('video.preview-media')).toBe(player)
    expect(host.querySelector('.preview-loading')).toBeNull()
    expect(created.videos()).toHaveLength(1)

    // 文件已改写：地址中的修改时间变化，重建播放器读取新文件。
    mtime = 2
    setRefresh(2)
    await waitFor(
      () => previews === 3,
      () => `previews=${previews}`,
    )
    await waitFor(
      () => created.videos().length === 2,
      () => `videos=${created.videos().length}`,
    )
    const next = created.videos()[1]!
    expect(next.src).toContain('&v=2')
    expect(host.querySelector('video')).toBeNull()
    expect(host.querySelector('.preview-loading')).not.toBeNull()
    next.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(host.querySelector('video.preview-media')).toBe(next)
  })
})

describe('文件预览的 Markdown 与归档', () => {
  async function mount(result: Record<string, unknown>, refresh = () => 0) {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    store.client.api = async <T,>(path: string) => {
      if (path === '/api/browser/pages') throw new Error('打开远程浏览器')
      return { ...result } as T
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }
    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path={result.path as string} refresh={refresh()} />,
      host as unknown as HTMLElement,
    )
    return host
  }

  /** 原始失败形状：Markdown 只按源码显示。 */
  test('Markdown 默认渲染，相对链接与图片按文件所在目录解析；切换后显示源码', async () => {
    const content = '# 标题\n\n[下一篇](next.md)\n\n![图](img/a.png)\n'
    const host = await mount({
      path: 'docs/说明.md',
      kind: 'text',
      mime: 'text/plain',
      size: content.length,
      mtime: 7,
      content,
      language: 'markdown',
      truncated: false,
    })
    await waitFor(
      () => host.querySelector('.markdown-file h1') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('.markdown-file h1')?.textContent).toBe('标题')
    expect(host.querySelector('.markdown-file a')?.getAttribute('href')).toBe(
      `${encodeURIComponent('docs')}/next.md`,
    )
    const img = host.querySelector('.markdown-file img')?.getAttribute('src') ?? ''
    expect(img).toContain(`/api/files/raw?path=${encodeURIComponent('docs/img/a.png')}`)
    expect(img).toContain('&v=7')

    const button = (name: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('.preview-tools button')].find(
        (b) => b.textContent === name || b.getAttribute('aria-label') === name,
      )
    // 渲染结果与源码共用一个字号比例。
    button('放大')?.click()
    expect(host.querySelector('.preview-tools output')?.textContent).toBe('125%')
    expect(host.querySelector<HTMLElement>('.preview')?.style.getPropertyValue('--text-zoom')).toBe(
      '1.25',
    )
    button('源码')?.click()
    await waitFor(
      () => host.querySelector('.cm-editor') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('.markdown-file')).toBeNull()
    expect(host.querySelector('.preview-tools output')?.textContent).toBe('125%')
    button('预览')?.click()
    await waitFor(
      () => host.querySelector('.markdown-file h1') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
  })

  /**
   * 原始失败形状：文件失效序号只表示「上一份预览可能已过期」，不是文件版本。把它拼进图片地址时，
   * 窗口获得焦点或无关文件改动也会换图片地址，整段 Markdown 重写、内嵌图片重新加载。
   */
  test('Markdown 内嵌图片以自身修改时间作地址版本：文件未变时刷新不重建，图片改写后更新', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    let previews = 0
    let imageMtime = 21
    const imageRequests: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      if (file === 'docs/img/a.png') {
        imageRequests.push(file)
        return {
          path: file,
          kind: 'image',
          mime: 'image/png',
          size: 10,
          mtime: imageMtime,
          truncated: false,
        }
      }
      previews += 1
      return {
        path: 'docs/说明.md',
        kind: 'text',
        mime: 'text/markdown',
        size: 20,
        mtime: 7,
        content: '# 标题\n\n![图](img/a.png)\n',
        language: 'markdown',
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const [refresh, setRefresh] = createSignal(0)
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path="docs/说明.md" refresh={refresh()} />,
      host as unknown as HTMLElement,
    )
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    const img = () => host.querySelector('.markdown-file img')
    await waitFor(
      () => (img()?.getAttribute('src') ?? '').includes('&v=21'),
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(imageRequests).toEqual(['docs/img/a.png'])
    const first = img()!
    expect(first.getAttribute('src')).toContain(`path=${encodeURIComponent('docs/img/a.png')}`)

    // 文件没有变化（如窗口重新获得焦点）：重新获取预览与图片修改时间，但地址与 DOM 保持不变。
    setRefresh(1)
    await waitFor(
      () => previews === 2 && imageRequests.length === 2,
      () => `previews=${previews} images=${imageRequests.length}`,
    )
    await flush()
    expect(host.querySelector('.markdown-file img')).toBe(first)
    expect(first.getAttribute('src')).toContain('&v=21')

    // 图片被改写：地址版本换成新的修改时间，渲染结果随之重建。
    imageMtime = 22
    setRefresh(2)
    await waitFor(
      () => (host.querySelector('.markdown-file img')?.getAttribute('src') ?? '').includes('&v=22'),
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('.markdown-file img')).not.toBe(first)
  })

  test('内嵌图片的修改时间读取失败时仍显示正文，图片地址用空版本', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      if (file === 'docs/img/a.png') throw new Error('图片不存在')
      return {
        path: 'docs/说明.md',
        kind: 'text',
        mime: 'text/markdown',
        size: 20,
        mtime: 7,
        content: '# 标题\n\n![图](img/a.png)\n',
        language: 'markdown',
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <FileView path="docs/说明.md" />, host as unknown as HTMLElement)
    await waitFor(
      () => host.querySelector('.markdown-file h1') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    const src = host.querySelector('.markdown-file img')?.getAttribute('src') ?? ''
    expect(src).toContain(`path=${encodeURIComponent('docs/img/a.png')}`)
    expect(src).toContain('&v=&')
  })

  test('带工作区根的绝对路径 Markdown 预览按同一路径取得图片修改时间', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const imageRequests: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      const file = decodeURIComponent(path.split('path=')[1] ?? '')
      if (file === 'D:/其他项目/img/a.png') {
        imageRequests.push(file)
        return {
          path: file,
          kind: 'image',
          mime: 'image/png',
          size: 10,
          mtime: 31,
          truncated: false,
        }
      }
      return {
        path: 'D:/其他项目/docs/说明.md',
        root: 'D:/其他项目',
        kind: 'text',
        mime: 'text/markdown',
        size: 20,
        mtime: 7,
        content: '# 标题\n\n![图](../img/a.png)\n',
        language: 'markdown',
        truncated: false,
      }
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    }

    const { render } = await import('solid-js/web')
    const { default: FileView } = await import('./FileView.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => <FileView path="D:/其他项目/docs/说明.md" />,
      host as unknown as HTMLElement,
    )
    const src = () => host.querySelector('.markdown-file img')?.getAttribute('src') ?? ''
    await waitFor(
      () => src().includes('&v=31'),
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(imageRequests).toEqual(['D:/其他项目/img/a.png'])
    expect(src()).toContain(`path=${encodeURIComponent('D:/其他项目/img/a.png')}`)
  })

  test('非 Markdown 的文本不显示预览与源码切换，只有缩放', async () => {
    const host = await mount({
      path: 'a.txt',
      kind: 'text',
      mime: 'text/plain',
      size: 1,
      mtime: 1,
      content: 'x',
      truncated: false,
    })
    await waitFor(
      () => host.querySelector('.cm-editor') !== null,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    const labels = [...host.querySelectorAll('.preview-tools button')].map(
      (b) => b.getAttribute('aria-label') ?? b.textContent,
    )
    expect(labels).toEqual(['缩小', '放大'])
  })

  test.each([false, true])('独立 HTML 在当前设备预览，宿主连接：%s', async (connected) => {
    const store = await import('../lib/store/index.ts')
    const previous = store.state.capabilities
    store.setState('capabilities', {
      sandbox: { backend: 'none', active: false, reason: '' },
      browser: { connected, runtimeSupported: connected },
    })
    try {
      const host = await mount({
        path: '演示.html',
        kind: 'text',
        language: 'html',
        mtime: 1,
        content:
          '<style>g {fill:url(#色板)}</style><svg><use href="#图形"/></svg><script>requestAnimationFrame(draw)</script>',
        truncated: false,
      })
      const frame = () => host.querySelector<HTMLIFrameElement>('.preview-body iframe')
      const button = (label: string) =>
        [...host.querySelectorAll<HTMLButtonElement>('.preview-tools button')].find(
          (b) => b.textContent === label,
        )!
      await waitFor(
        () => !!frame()?.src,
        () => host.innerHTML,
      )
      expect(frame()!.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame()!.src).toBe(`${store.client.base}/art/host`)
      expect(button('预览').getAttribute('aria-pressed')).toBe('true')
      expect(host.querySelector('.cm-editor')).toBeNull()
      button('源码').click()
      await waitFor(
        () => !!host.querySelector('.cm-editor'),
        () => host.innerHTML,
      )
      expect(frame()).toBeNull()
      button('预览').click()
      await waitFor(
        () => !!frame()?.src,
        () => host.innerHTML,
      )
    } finally {
      store.setState('capabilities', previous)
    }
  })

  test.each(['<script src="./main.js"></script>', '<style>@import "./theme.css";</style>'])(
    '引用其他项目文件的 HTML 仍由已连接的浏览器打开：%s',
    async (content) => {
      const store = await import('../lib/store/index.ts')
      const previous = store.state.capabilities
      store.setState('capabilities', {
        sandbox: { backend: 'none', active: false, reason: '' },
        browser: { connected: true, runtimeSupported: true },
      })
      try {
        const host = await mount({
          path: '演示.html',
          language: 'html',
          kind: 'text',
          content,
          mtime: 1,
        })
        await waitFor(
          () => !!host.querySelector('.preview-note'),
          () => host.innerHTML,
        )
        expect(host.querySelector('.preview-note')?.textContent).toBe('打开远程浏览器')
        expect(host.querySelector('iframe')).toBeNull()
      } finally {
        store.setState('capabilities', previous)
      }
    },
  )

  /** 原始失败形状：点击 HTML 文件后跳转到内置浏览器，文件页中没有与 Markdown 相同的预览与源码切换。 */
  test('HTML 在文件页中预览：打开隐藏页并摆放在预览区域，切换到源码时关闭该页', async () => {
    const store = await import('../lib/store/index.ts')
    const g = globalThis as Record<string, unknown>
    const previousTauri = g.__TAURI_INTERNALS__
    const previousCapabilities = store.state.capabilities
    const previousWorkspace = store.workspace()
    const invokes: { cmd: string; args: Record<string, unknown> | undefined }[] = []
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: async (cmd: string, args: Record<string, unknown> | undefined) => {
        invokes.push({ cmd, args })
        if (cmd === 'browser_open')
          return {
            tabId: 'bt_html',
            url: args?.url,
            title: '',
            workspaceId: args?.workspaceId,
            createdSeq: 1,
            zoom: 1,
            canGoBack: false,
            canGoForward: false,
            openerTabId: null,
            hidden: true,
          }
        if (cmd === 'browser_tabs') return []
      },
      transformCallback: () => 1,
    }
    store.setState('capabilities', {
      sandbox: { backend: 'none', active: false, reason: '' },
      browser: { connected: true, runtimeSupported: true, presentation: 'embedded' },
    } as never)
    store.setWorkspace({ id: 'ws_html', root: 'C:/ws', name: 'ws' })
    const rect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = () =>
      ({ left: 10, top: 64, width: 400, height: 300 }) as DOMRect
    try {
      const { createSignal } = await import('solid-js')
      const [revision, setRevision] = createSignal(0)
      const file = {
        path: 'page.html',
        kind: 'text',
        mime: 'text/html',
        size: 20,
        mtime: 5,
        content: '<h1>页</h1>',
        language: 'html',
        truncated: false,
      }
      const host = await mount(file, revision)
      await waitFor(
        () => invokes.some((i) => i.cmd === 'browser_layout' && i.args?.tabId === 'bt_html'),
        () => JSON.stringify(invokes),
      )
      expect(invokes.find((i) => i.cmd === 'browser_open')?.args).toEqual({
        workspaceId: 'ws_html',
        url: 'file:///C:/ws/page.html',
        hidden: true,
      })
      const button = (name: string) =>
        [...host.querySelectorAll<HTMLButtonElement>('.preview-tools button')].find(
          (b) => b.textContent === name,
        )
      expect(button('预览')?.getAttribute('aria-pressed')).toBe('true')
      expect(host.querySelector('.cm-editor')).toBeNull()

      // 从网页返回文件树时主窗口获得焦点并重新读取文件信息，只有修改时间变化才重载网页。
      const reloads = () => invokes.filter((i) => i.args?.action === 'reload')
      setRevision(1)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(reloads()).toHaveLength(0)
      file.mtime++
      setRevision(2)
      await waitFor(
        () => reloads().length > 0,
        () => JSON.stringify(invokes),
      )
      expect(reloads()).toHaveLength(1)
      expect(invokes.filter((i) => i.cmd === 'browser_open')).toHaveLength(1)

      button('源码')?.click()
      await waitFor(
        () => host.querySelector('.cm-editor') !== null,
        () => `html=${host.innerHTML.slice(0, 300)}`,
      )
      // 源码先上屏，其后第二帧才移走并关闭页面。
      await waitFor(
        () => invokes.some((i) => i.cmd === 'browser_close' && i.args?.tabId === 'bt_html'),
        () => JSON.stringify(invokes.map((i) => i.cmd)),
      )
    } finally {
      HTMLElement.prototype.getBoundingClientRect = rect
      store.setWorkspace(previousWorkspace)
      store.setState('capabilities', previousCapabilities)
      g.__TAURI_INTERNALS__ = previousTauri
    }
  })

  /** 原始失败形状：宽表格的每条记录折成多行，单元格从中间断开。 */
  test('表格文本不自动换行，普通文本自动换行', async () => {
    const table = await mount({
      path: 'wide.csv',
      kind: 'tabular',
      mime: 'text/csv',
      size: 3,
      mtime: 1,
      content: 'a,b',
      truncated: false,
    })
    await waitFor(
      () => table.querySelector('.cm-content') !== null,
      () => `html=${table.innerHTML.slice(0, 300)}`,
    )
    expect(table.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(false)
    dispose?.()
    document.body.replaceChildren()

    const text = await mount({
      path: 'b.txt',
      kind: 'text',
      mime: 'text/plain',
      size: 1,
      mtime: 1,
      content: 'x',
      truncated: false,
    })
    await waitFor(
      () => text.querySelector('.cm-content') !== null,
      () => `html=${text.innerHTML.slice(0, 300)}`,
    )
    expect(text.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(true)
  })

  /** 原始失败形状：SVG 与 Markdown 同样有渲染结果与源码两种视图，但只能查看渲染结果。 */
  test('SVG 在同一行工具栏中提供预览与源码切换，源码另行读取原始字节', async () => {
    const store = await import('../lib/store/index.ts')
    const originalRaw = store.client.raw
    ;(store.client as unknown as { raw: () => Promise<Response> }).raw = async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"/>')
    try {
      const host = await mount({
        path: 'logo.svg',
        kind: 'image',
        mime: 'image/svg+xml',
        size: 40,
        mtime: 3,
        truncated: false,
      })
      await waitFor(
        () => host.querySelector('.image-preview') !== null,
        () => `html=${host.innerHTML.slice(0, 300)}`,
      )
      const button = (name: string) =>
        [...host.querySelectorAll<HTMLButtonElement>('.preview-tools button')].find(
          (b) => b.textContent === name,
        )
      expect(button('适应窗口')).toBeDefined()
      button('源码')?.click()
      await waitFor(
        () => host.querySelector('.cm-editor') !== null,
        () => `html=${host.innerHTML.slice(0, 300)}`,
      )
      expect(host.querySelector('.cm-content')?.textContent).toContain('<svg')
      expect(host.querySelector('.image-preview')).toBeNull()
    } finally {
      ;(store.client as unknown as { raw: typeof originalRaw }).raw = originalRaw
    }
  })

  /** 原始失败形状：无法解码的视频只留下一个空的播放器，没有任何说明。 */
  test('视频无法解码时显示说明', async () => {
    using created = observeVideoCreation()
    const host = await mount({
      path: 'bad.mp4',
      kind: 'video',
      mime: 'video/mp4',
      size: 10,
      mtime: 1,
      truncated: false,
    })
    await waitFor(
      () => created.video?.src.includes('bad.mp4') ?? false,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('video')).toBeNull()
    Object.defineProperty(created.video!, 'error', { value: { code: 3 } })
    created.video!.dispatchEvent(new Event('error'))
    await waitFor(
      () => host.querySelector('.preview-note')?.textContent === '媒体解码失败',
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect(host.querySelector('video, .preview-loading')).toBeNull()
  })

  test('ZIP 归档列出成员', async () => {
    const host = await mount({
      path: 'pack.zip',
      kind: 'archive',
      mime: 'application/octet-stream',
      size: 100,
      mtime: 1,
      entries: ['docs/', 'docs/说明.md'],
      truncated: false,
    })
    await waitFor(
      () => host.querySelectorAll('.archive-list li').length === 2,
      () => `html=${host.innerHTML.slice(0, 300)}`,
    )
    expect([...host.querySelectorAll('.archive-list li')].map((li) => li.textContent)).toEqual([
      'docs/',
      'docs/说明.md',
    ])
  })
})

describe('面板中的回执', () => {
  /** 原始失败形状：手机上面板覆盖全屏，面板中的操作失败时回执显示在被遮住的会话流末尾，轻点看起来没有反应。 */
  test('回执显示在页签栏下方，关闭后移除', async () => {
    const store = await import('../lib/store/index.ts')
    store.setWorkspace({ id: 'ws_panel_notice', root: 'C:work', name: 'work' })
    store.setSidePanel('todos')
    const { render } = await import('solid-js/web')
    const { default: SidePanel } = await import('./SidePanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
    try {
      store.setState('notice', {
        reason: 'browser_open_failed',
        message: '无法打开浏览器页面：请求失败',
      })
      const notice = host.querySelector<HTMLElement>('.panel-notice')
      expect(notice?.textContent).toContain('无法打开浏览器页面')
      expect(notice?.previousElementSibling?.classList.contains('side-head')).toBe(true)
      notice?.querySelector<HTMLButtonElement>('button')?.click()
      expect(host.querySelector('.panel-notice')).toBeNull()
    } finally {
      store.setState('notice', null)
    }
  })
})

test('窄屏面板顶栏的收起按钮使用面板收起图标与文案，点击后收起侧面板', async () => {
  const store = await import('../lib/store/index.ts')
  store.setWorkspace({ id: 'ws_panel_collapse', root: 'C:work', name: 'work' })
  store.setSidePanel('todos')
  const { render } = await import('solid-js/web')
  const { default: SidePanel } = await import('./SidePanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <SidePanel />, host as unknown as HTMLElement)

  const collapse = host.querySelector<HTMLButtonElement>('.panel-close-btn')
  expect(collapse?.getAttribute('aria-label')).toBe('收起侧面板')
  expect(collapse?.querySelector('rect')).not.toBeNull()
  collapse?.click()
  expect(store.sidePanel()).toBeNull()
})
