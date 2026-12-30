/**
 * 覆盖 `App.tsx` 注册在根节点上的两个事件委托：`openLink`（正文中的链接在右侧面板打开）
 * 与 `copyCode`（代码块右上角的复制按钮）。两者的触发元素全部由 markdown 渲染产出，
 * 根节点是它们唯一的处理位置。
 * 另覆盖会话切换时的输入区布局与运行位置、重复选择、延迟返回的请求与失败重试。
 *
 * 普通客户端验证网页预览；桌面端用原生命令桩验证文件地址、工作区归属与页签选择。
 * 真实 WebView2 的加载与布局需另做桌面验收。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `components/RunStatus.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 应用组件的首次编译使用独立的准备时限，避免超时的点击操作影响下一项测试。
  await import('./App.tsx')
}, 30_000)
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** 创建与 `.app` 结构相同的容器，放入一条渲染完成的链接并点击。 */
async function clickLink(html: string) {
  const { openLink } = await import('./App.tsx')
  const root = document.createElement('div')
  root.innerHTML = html
  root.addEventListener('click', openLink as (e: Event) => void)
  const event = new MouseEvent('click', { bubbles: true, cancelable: true })
  root.querySelector('a')?.dispatchEvent(event)
  return event
}

describe('正文中的链接', () => {
  /** 页签按项目分别记录，因此本组测试需要先设置当前项目；结束后关闭全部页签并恢复状态。 */
  async function freshWorkspace() {
    const store = await import('./lib/store/index.ts')
    store.setWorkspace({ id: 'ws_link', root: 'C:/ws', name: 'ws' })
    for (const t of store.panelTabs()) store.closePanelTab(t.id)
    return store
  }

  test('在右侧面板的网页预览页打开，并阻止默认跳转', async () => {
    const store = await freshWorkspace()
    const event = await clickLink('<a href="http://localhost:8000">http://localhost:8000</a>')
    expect(event.defaultPrevented).toBe(true)
    expect(store.panelTabs()).toMatchObject([{ kind: 'preview', url: 'http://localhost:8000' }])
    for (const t of store.panelTabs()) store.closePanelTab(t.id)
    store.setWorkspace(null)
  })

  test('邮件协议不进入网页预览', async () => {
    const store = await freshWorkspace()
    const event = await clickLink('<a href="mailto:a@b.com">a@b.com</a>')
    expect(event.defaultPrevented).toBe(false)
    expect(store.panelTabs().length).toBe(0)
    store.setWorkspace(null)
  })

  /** HTML 与 Markdown 相同，在文件页中打开，由文件页提供预览与源码；工作区以外的 HTML 仍由内置浏览器打开。 */
  test('点击真实 Markdown 中的本地 HTML 链接：工作区中的在文件页打开，工作区以外的在内置浏览器中打开', async () => {
    const store = await freshWorkspace()
    const { renderMarkdown } = await import('./lib/markdown.ts')
    const g = globalThis as Record<string, unknown>
    const previousTauri = g.__TAURI_INTERNALS__
    const previousCapabilities = store.state.capabilities
    const opened: { url: string; workspaceId: string }[] = []
    let hostTabs: Record<string, unknown>[] = []
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: async (cmd: string, args: { url: string; workspaceId: string }) => {
        if (cmd === 'browser_open') {
          opened.push(args)
          const tab = {
            tabId: `bt_link_${opened.length}`,
            url: args.url,
            title: '预览',
            workspaceId: args.workspaceId,
            createdSeq: opened.length,
          }
          hostTabs = [...hostTabs, tab]
          return tab
        }
        if (cmd === 'browser_tabs') return hostTabs
      },
    }
    store.setState('capabilities', { browser: { connected: true } } as NonNullable<
      typeof previousCapabilities
    >)
    try {
      for (const href of [
        'flying-bird.html',
        './flying-bird.html',
        'file:///C:/ws/flying-bird.html',
        'C:/ws/flying-bird.html',
      ]) {
        const event = await clickLink(
          renderMarkdown(`已创建 [flying-bird.html](${href})，双击即可打开。`),
        )
        await new Promise((r) => setTimeout(r, 0))
        expect(event.defaultPrevented).toBe(true)
        expect(store.openFile()).toBe('flying-bird.html')
        expect(store.sidePanel()).toBe('files')
        store.setOpenFile(null)
      }
      expect(opened).toHaveLength(0)

      const outside = await clickLink(renderMarkdown('[页面](D:/other/flying-bird.html)'))
      await new Promise((r) => setTimeout(r, 0))
      expect(outside.defaultPrevented).toBe(true)
      expect(opened).toEqual([{ url: 'file:///D:/other/flying-bird.html', workspaceId: 'ws_link' }])
      expect(store.panelTabs().at(-1)?.kind).toBe('browser')
    } finally {
      store.setOpenFile(null)
      for (const t of store.panelTabs()) store.closePanelTab(t.id)
      store.setWorkspace(null)
      store.setState('capabilities', previousCapabilities)
      g.__TAURI_INTERNALS__ = previousTauri
    }
  })

  test('工作区中的其他文件在右侧文件预览中打开，图片同样如此', async () => {
    const store = await freshWorkspace()
    const { renderMarkdown } = await import('./lib/markdown.ts')
    try {
      for (const md of [
        '[查看原图](generated/a.png)',
        '![设计图](generated/a.png)',
        '[原图](C:/ws/generated/a.png)',
      ]) {
        store.setOpenFile(null)
        const event = await clickLink(renderMarkdown(md))
        expect(event.defaultPrevented).toBe(true)
        expect(store.openFile()).toBe('generated/a.png')
        expect(store.sidePanel()).toBe('files')
      }
    } finally {
      store.setOpenFile(null)
      store.setWorkspace(null)
    }
  })

  test('SVG、HTML 与其他文件链接继续按工作区文件入口打开，不改变右侧面板路由', async () => {
    const store = await freshWorkspace()
    const { renderMarkdown } = await import('./lib/markdown.ts')
    try {
      for (const [label, path] of [
        ['打开', '设计.svg'],
        ['网页', '作品.html'],
        ['原图', '生成图.png'],
        ['文档', '说明.docx'],
      ] as const) {
        const event = await clickLink(renderMarkdown(`[${label}](${path})`, 'reply'))
        expect(event.defaultPrevented).toBe(true)
        expect(store.openFile()).toBe(path)
        expect(store.sidePanel()).toBe('files')
        store.setOpenFile(null)
      }
    } finally {
      store.closePanel()
      store.setWorkspace(null)
    }
  })

  test('没有原生浏览器的客户端明确提示本地预览不可用，并阻止默认跳转', async () => {
    const store = await freshWorkspace()
    const { renderMarkdown } = await import('./lib/markdown.ts')
    const event = await clickLink(renderMarkdown('[预览](D:/other/flying-bird.html)'))
    expect(event.defaultPrevented).toBe(true)
    expect(store.panelTabs()).toHaveLength(0)
    expect(store.state.notice?.message).toBe('本地网页预览需要桌面端。')
    store.setState('notice', null)
    store.setWorkspace(null)
  })
})

describe('代码块的复制按钮', () => {
  /** 取得真实的渲染结果，点击其右上角的按钮。 */
  async function clickCopy(md: string) {
    const { copyCode } = await import('./App.tsx')
    const { renderMarkdown } = await import('./lib/markdown.ts')
    let written: string | null = null
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (t: string) => {
          written = t
          return Promise.resolve()
        },
      },
    })
    const root = document.createElement('div')
    root.innerHTML = renderMarkdown(md)
    root.addEventListener('click', copyCode as (e: Event) => void)
    const btn = root.querySelector('.code-copy')
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
    return { written: written as string | null, btn }
  }

  test('复制内容为代码正文，不受高亮生成的多个 span 影响', async () => {
    const { written } = await clickCopy('```js\nconst a = 1\n```')
    expect(written).toBe('const a = 1')
  })

  test('复制成功后按钮进入完成状态', async () => {
    const { btn } = await clickCopy('```js\nconst a = 1\n```')
    expect(btn?.classList.contains('done')).toBe(true)
  })

  test('点击代码正文不触发复制', async () => {
    const { copyCode } = await import('./App.tsx')
    const { renderMarkdown } = await import('./lib/markdown.ts')
    let called = false
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => {
          called = true
          return Promise.resolve()
        },
      },
    })
    const root = document.createElement('div')
    root.innerHTML = renderMarkdown('```js\nconst a = 1\n```')
    root.addEventListener('click', copyCode as (e: Event) => void)
    root.querySelector('code')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
    expect(called).toBe(false)
  })
})

describe('连接恢复', () => {
  test('首次连接前显示整页加载画面；重连等待期间显示重试时间，不切换为另一条连接提示', async () => {
    const { render } = await import('solid-js/web')
    const { App } = await import('./App.tsx')
    const { client, state, setState } = await import('./lib/store/index.ts')
    const { connection, connectionDetail } = state
    const connect = client.connect
    const api = client.api
    const idle = window.requestIdleCallback
    // 首次连接后的侧栏和登录页会读取项目与模型清单，测试不连接本机服务。
    client.api = (async (path: string) => {
      if (path === '/api/workspaces') return { workspaces: [] }
      if (path === '/api/models') return { providers: [], media: [], library: [] }
      throw new Error(path)
    }) as typeof client.api
    client.connect = () => {}
    window.requestIdleCallback = () => 0
    setState({ connection: 'reconnecting', connectionDetail: '3 秒后重试' })
    const host = document.createElement('div')
    const dispose = render(App, host)
    try {
      const boot = () => host.querySelector('.boot-screen')?.textContent
      expect(boot()).toContain('重新连接中 · 3 秒后重试')
      expect(host.querySelector('.conn-bar')).toBeNull()
      setState('connectionDetail', '')
      expect(boot()).toContain('重新连接中…')
    } finally {
      dispose()
      client.connect = connect
      client.api = api
      window.requestIdleCallback = idle
      setState({ connection, connectionDetail })
    }
  })

  const firstViews = [
    '正文',
    '空会话',
    '历史失败',
    '项目失败',
    '目录全部不可用',
    '独立页面',
    '独立页面空会话',
  ]
  test.each(firstViews)('首次展示等待会话首页，不等待辅助请求：%s', async (result) => {
    const { render } = await import('solid-js/web')
    const { App } = await import('./App.tsx')
    const store = await import('./lib/store/index.ts')
    const { client, state, setState } = store
    const { api, connect } = client
    const before = { connection: state.connection, notice: state.notice }
    const ws = store.workspace()
    const parent = Object.getOwnPropertyDescriptor(window, 'parent')
    const sent: unknown[] = []
    const standalone = result.startsWith('独立页面')
    const empty = result.endsWith('空会话')
    Object.defineProperty(window, 'parent', {
      configurable: true,
      value: standalone
        ? window
        : {
            postMessage: (message: { type: string }) => {
              if (message.type === 'qywork.connection') sent.push(message)
            },
          },
    })
    const project = Promise.withResolvers<unknown>()
    const list = Promise.withResolvers<unknown>()
    const history = Promise.withResolvers<unknown>()
    const context = Promise.withResolvers<unknown>()
    const id = 'cv_first'
    client.connect = () => {}
    client.api = (async (path: string) => {
      if (path === '/api/workspaces') return { workspaces: [] }
      if (path === '/api/models') return { providers: [], library: [] }
      if (path === '/api/workspace') return project.promise
      if (path === '/api/conversations') return list.promise
      if (path.includes('/history?')) return history.promise
      if (path.endsWith('/context')) return context.promise
      if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
      throw new Error(path)
    }) as typeof client.api
    store.setWorkspace(null)
    setState({
      connection: 'connecting',
      activeConversation: null,
      views: {},
      conversations: [],
      notice: null,
    })
    const host = document.createElement('div')
    const dispose = render(App, host)
    try {
      setState('connection', 'ready')
      const expectLoading = () => {
        expect(host.querySelector('.boot-screen')?.textContent).toContain('正在连接服务器')
        expect(host.querySelector('.title')?.textContent).not.toBe('新对话')
        expect(host.querySelector('.composer-input')).toBeNull()
        expect(sent).toEqual([])
      }
      expectLoading()
      if (result === '项目失败') project.reject(new Error('项目不可用'))
      else if (result === '目录全部不可用') project.resolve(null)
      else {
        project.resolve({ id: 'ws_first', name: '测试', root: '/test' })
        await until(() => store.workspace()?.id === 'ws_first', '等待会话列表')
        expectLoading()
        list.resolve({ conversations: [{ id, title: empty ? '' : '第一条' }], seq: 0 })
        await until(() => store.view().history.loading === 'initial', '开始读取会话历史')
        expectLoading()
        if (result === '历史失败') history.reject(new Error('历史不可用'))
        else
          history.resolve({
            messages: empty ? [] : [{ id: 'u', role: 'user', content: '第一条正文' }],
            runs: [],
            steps: [],
            todos: [],
            workflowStarts: [],
            earlierTurns: [],
            nextCursor: null,
            live: { runId: null, seq: 0, request: null },
          })
      }
      await until(() => !host.querySelector('.boot-screen'), '首次展示会话')
      expect(sent).toEqual(standalone ? [] : [{ type: 'qywork.connection', state: 'ready' }])
      if (standalone) {
        expect(host.querySelector('.title')?.textContent).toBe(empty ? '新对话' : '第一条')
        expect(host.querySelector<HTMLTextAreaElement>('.composer-input')?.disabled).toBe(false)
      }
      if (result === '正文' || result === '独立页面') {
        expect(host.textContent).toContain('第一条正文')
        setState('connection', 'reconnecting')
        expect(host.querySelector('.boot-screen')).toBeNull()
        expect(host.querySelector('.conn-bar')).not.toBeNull()
        expect(host.textContent).toContain('第一条正文')
      }
      if (result === '目录全部不可用') {
        expect(host.querySelector('.new-project')).not.toBeNull()
        expect(host.querySelector('.composer-input')).toBeNull()
        expect(host.querySelector('.title')?.textContent).toBe('未选择工作区')
        expect(store.workspace()).toBeNull()
      }
      if (empty) expect(host.querySelector('.main.empty')).not.toBeNull()
      if (result === '项目失败') expect(host.textContent).toContain('项目不可用')
      if (result === '历史失败') {
        expect(host.textContent).toContain('历史不可用')
        expect(host.querySelector<HTMLTextAreaElement>('.composer-input')?.disabled).toBe(true)
      }
    } finally {
      context.resolve({ context: null })
      dispose()
      client.api = api
      client.connect = connect
      if (parent) Object.defineProperty(window, 'parent', parent)
      else Reflect.deleteProperty(window, 'parent')
      store.setWorkspace(ws)
      setState({ ...before, activeConversation: null, views: {}, conversations: [] })
    }
  })

  test('已有会话的临时恢复提示按时收起，恢复成功立即清除，不误清其他回执', async () => {
    const { render } = await import('solid-js/web')
    const { App } = await import('./App.tsx')
    const { ApiError } = await import('./lib/client.ts')
    const { client, state, setState, workspace, setWorkspace } = await import(
      './lib/store/index.ts'
    )
    const { api, connect } = client
    const before = {
      connection: state.connection,
      notice: state.notice,
      activeConversation: state.activeConversation,
      conversations: state.conversations,
    }
    const ws = workspace()
    const project = { id: 'ws_reconnect', root: '/demo', name: '测试' }
    const id = 'cv_reconnect'
    const offline = () => new ApiError(0, '/api/conversations', '')
    let list = Promise.withResolvers<unknown>()
    client.connect = () => {}
    client.api = (async (path: string) => {
      if (path === '/api/workspace') return project
      if (path === '/api/workspaces') return { workspaces: [] }
      if (path === '/api/models') return { providers: [], library: [] }
      if (path === '/api/conversations') return list.promise
      throw new Error(path)
    }) as typeof client.api
    setWorkspace(project)
    setState({ connection: 'connecting', activeConversation: id, notice: null })
    const host = document.createElement('div')
    const dispose = render(App, host)
    const reconnect = async () => {
      setState('connection', 'reconnecting')
      list = Promise.withResolvers<unknown>()
      setState('connection', 'ready')
      await new Promise<void>((resolve) => setImmediate(resolve))
      return list
    }
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
    try {
      jest.useFakeTimers()
      const stale = await reconnect()
      ;(await reconnect()).reject(offline())
      await settle()
      expect(host.textContent).toContain('恢复项目与会话失败：未收到服务响应')
      ;(await reconnect()).resolve({ conversations: [{ id, title: '测试' }], seq: 0 })
      await settle()
      expect(state.notice).toBeNull()
      stale.reject(offline())
      await settle()
      expect(state.notice).toBeNull()
      ;(await reconnect()).reject(offline())
      await settle()
      jest.advanceTimersByTime(4999)
      expect(state.notice?.message).toContain('未收到服务响应')
      jest.advanceTimersByTime(1)
      expect(state.notice).toBeNull()
      ;(await reconnect()).reject(offline())
      await settle()
      const other = { reason: 'restore_failed', message: '无法继续访问设备' }
      setState('notice', other)
      jest.advanceTimersByTime(5000)
      expect(state.notice).toEqual(other)
      ;(await reconnect()).resolve({ conversations: [{ id, title: '测试' }], seq: 0 })
      await settle()
      expect(state.notice).toEqual(other)
    } finally {
      dispose()
      jest.useRealTimers()
      client.api = api
      client.connect = connect
      setWorkspace(ws)
      setState(before)
    }
  })

  test('重新连接时旧项目已移除：先清除旧会话，再从最近可用的项目恢复', async () => {
    const store = await import('./lib/store/index.ts')
    const { ApiError } = await import('./lib/client.ts')
    const original = store.client.api
    const before = store.workspace()
    const active = store.state.activeConversation
    const list = store.state.conversations
    const requests: (string | undefined)[] = []
    store.setWorkspace({ id: 'ws_removed', name: '已移除', root: '/removed' })
    store.setState({
      activeConversation: 'cv_removed',
      conversations: [{ id: 'cv_removed' }] as never,
    })
    store.client.api = (async (path: string) => {
      if (path === '/api/workspace') {
        requests.push(store.workspace()?.id)
        if (requests.length === 1) throw new ApiError(404, path, '项目不存在')
        expect(store.state.activeConversation).toBeNull()
        return { id: 'ws_survivor', root: '/survivor', name: '保留' }
      }
      if (path === '/api/conversations')
        return { conversations: [{ id: 'cv_survivor', workspaceId: 'ws_survivor' }], seq: 0 }
      if (path.includes('/history?'))
        return {
          messages: [],
          runs: [],
          steps: [],
          todos: [],
          nextCursor: null,
          live: { runId: null, seq: 0, request: null },
        }
      if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
      if (path.endsWith('/context')) return { context: null }
      throw new Error(path)
    }) as typeof store.client.api
    try {
      await store.restoreWorkspaceSession()
      expect(requests).toEqual(['ws_removed', undefined])
      expect(store.workspace()?.root).toBe('/survivor')
      expect(store.state.activeConversation).toBe('cv_survivor')
    } finally {
      store.client.api = original
      store.setWorkspace(before)
      store.setState({ activeConversation: active, conversations: list })
    }
  })

  test('先恢复项目，再按该项目重建活动会话', async () => {
    const store = await import('./lib/store/index.ts')
    const { restoreWorkspaceSession } = store
    const originalApi = store.client.api
    const calls: string[] = []
    const workspaceAtConversationLoads: (string | null)[] = []

    ;(
      store.client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      calls.push(path)
      if (path.startsWith('/api/workspace')) {
        return {
          id: 'ws_restore',
          root: 'C:\\work',
          rootPath: 'C:\\work',
          name: 'work',
        }
      }
      if (path.startsWith('/api/conversations/cv_restore/history')) {
        return { messages: [], runs: [], steps: [], todos: [], nextCursor: null }
      }
      if (path.startsWith('/api/conversations/cv_restore/context')) return { context: null }
      if (path.startsWith('/api/conversations/cv_restore/goal')) return { goal: null }
      if (path.startsWith('/api/conversations/cv_restore/queue')) return { queue: [] }
      if (path.startsWith('/api/conversations/cv_restore/commands')) return { commands: [] }
      if (path.startsWith('/api/conversations')) {
        workspaceAtConversationLoads.push(store.workspace()?.id ?? null)
        return {
          conversations: [
            {
              id: 'cv_restore',
              title: '绘画会话',
              provider: 'openai',
              model: 'gpt-5',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }
      }
      throw new Error(`未设置桩的请求：${path}`)
    }

    store.setWorkspace(null)
    store.setState({ activeConversation: null, conversations: [], views: {} })
    try {
      await restoreWorkspaceSession()
      expect(store.workspace()?.id).toBe('ws_restore')
      expect(store.state.activeConversation).toBe('cv_restore')
      expect(calls[0]).toBe('/api/workspace')
      expect(workspaceAtConversationLoads).toEqual(['ws_restore'])
    } finally {
      ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
      store.setWorkspace(null)
      store.setState({ activeConversation: null, conversations: [], views: {} })
    }
  })
})

test('快速切换会话时保持已确认的布局，重复选择不重新获取，延迟返回的请求与失败不显示为空会话', async () => {
  const { render } = await import('solid-js/web')
  const { App } = await import('./App.tsx')
  const store = await import('./lib/store/index.ts')
  const originalApi = store.client.api
  const originalConnect = store.client.connect
  const originalIdle = window.requestIdleCallback
  const originalConnection = store.state.connection
  const originalWorkspace = store.workspace()
  const pending = new Map<string, (page: unknown) => void>()
  const failures = new Map<string, (reason: Error) => void>()
  const signals = new Map<string, AbortSignal | null | undefined>()
  const requests: string[] = []
  const page = (id: string, content?: string) => ({
    messages: content
      ? [{ id: `msg_${id}`, conversationId: id, role: 'user', content, createdAt: 1 }]
      : [],
    runs: [],
    steps: [],
    todos: [],
    workflowStarts: [],
    earlierTurns: [],
    nextCursor: null,
    live: { runId: null, seq: 0, request: null },
  })
  store.client.connect = () => {}
  window.requestIdleCallback = () => 0
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/models') return { providers: [], library: [] } as T
    if (path === '/api/workspaces') return { workspaces: [] } as T
    if (path.includes('/history?')) {
      const id = path.split('/')[3]!
      requests.push(id)
      signals.set(id, init?.signal)
      return new Promise<T>((resolve, reject) => {
        pending.set(id, (value) => resolve(value as T))
        failures.set(id, reject)
      })
    }
    if (path.endsWith('/context')) return { context: null } as T
    if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] } as T
    throw new Error(`未预期请求：${path}`)
  }
  store.setWorkspace(null)
  store.setPanelMaximized(false)
  store.setState({ activeConversation: null, conversations: [], views: {}, connection: 'offline' })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(App, host)
  const main = host.querySelector('.main')!
  const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
  const expectLayout = (empty: boolean) => {
    expect(main.classList.contains('empty')).toBe(empty)
    expect(host.querySelector('.run-context') !== null).toBe(empty)
  }
  try {
    expectLayout(true)
    expect(input.disabled).toBe(true)
    store.setState(
      'conversations',
      ['a', 'b', 'content', 'next', 'last'].map((name) => ({
        id: `cv_layout_${name}`,
        title: name,
      })) as never,
    )
    store.setState('activeConversation', 'cv_layout_a')
    expect(store.view().history.loading).toBe('unloaded')
    const a = store.selectConversation('cv_layout_a')
    expect(host.querySelector('.history-note')?.textContent).toContain('正在加载会话')
    expectLayout(true)
    await store.selectConversation('cv_layout_a')
    expect(requests.filter((id) => id === 'cv_layout_a')).toHaveLength(1)
    expect(signals.get('cv_layout_a')?.aborted).toBe(false)

    const b = store.selectConversation('cv_layout_b')
    expect(input.disabled).toBe(true)
    expectLayout(true)
    pending.get('cv_layout_a')!(page('cv_layout_a', '迟到的 A'))
    await a
    expectLayout(true)
    expect(host.textContent).not.toContain('迟到的 A')
    expect(input.disabled).toBe(true)
    pending.get('cv_layout_b')!(page('cv_layout_b'))
    await b
    expectLayout(true)
    expect(host.querySelector('.composer-input')).toBe(input)
    expect(input.disabled).toBe(false)
    await store.selectConversation('cv_layout_b')
    expect(requests.filter((id) => id === 'cv_layout_b')).toHaveLength(1)
    expect(store.view().history.loading).toBeNull()

    const content = store.selectConversation('cv_layout_content')
    pending.get('cv_layout_content')!(page('cv_layout_content', '已有聊天内容'))
    await content
    expectLayout(false)
    expect(host.textContent).toContain('已有聊天内容')

    const { SLOW_MS } = await import('./lib/resource.ts')
    jest.useFakeTimers()
    const next = store.selectConversation('cv_layout_next')
    expectLayout(false)
    const last = store.selectConversation('cv_layout_last')
    try {
      expect(host.querySelector('.history-progress')).toBeNull()
      jest.advanceTimersByTime(SLOW_MS * 5)
      expect(host.textContent).toContain('已有聊天内容')
      expect(host.querySelector<HTMLElement>('.transcript')?.inert).toBe(true)
      expect(input.disabled).toBe(true)
      expect(host.querySelector('[role="progressbar"][aria-label="正在加载会话"]')).not.toBeNull()
    } finally {
      jest.useRealTimers()
    }
    expectLayout(false)
    pending.get('cv_layout_next')!(page('cv_layout_next'))
    await next
    expectLayout(false)
    pending.get('cv_layout_last')!(page('cv_layout_last', '另一会话正文'))
    await last
    expectLayout(false)
    expect(host.textContent).toContain('另一会话正文')
    expect(input.disabled).toBe(false)
    expect(host.textContent).not.toContain('已有聊天内容')
    expect(host.querySelector<HTMLElement>('.transcript')?.inert).toBe(false)
    expect(host.querySelector('[role="progressbar"][aria-label="正在加载会话"]')).toBeNull()
    await store.selectConversation('cv_layout_last')
    expect(requests.filter((id) => id === 'cv_layout_last')).toHaveLength(1)
    expect(store.view().history.loading).toBeNull()

    const refresh = store.reloadActiveConversation()
    expectLayout(false)
    pending.get('cv_layout_last')!(page('cv_layout_last', '另一会话正文'))
    await refresh
    expectLayout(false)

    store.setWorkspace({ id: 'ws_a', name: '甲', root: '/a' })
    const { batch } = await import('solid-js')
    jest.useFakeTimers()
    try {
      batch(() => {
        store.setWorkspace({ id: 'ws_b', name: '乙', root: '/b' })
        store.setState({ activeConversation: null, conversations: [] })
      })
      jest.advanceTimersByTime(SLOW_MS + 1)
      expect(host.textContent).not.toContain('另一会话正文')
      expect(host.querySelector('.transcript .skeleton')).not.toBeNull()
    } finally {
      jest.useRealTimers()
    }
    const placeholder = host.querySelector('.transcript .skeleton')
    const failed = store.selectConversation('cv_layout_failed')
    expect(host.querySelector('.transcript .skeleton')).toBe(placeholder)
    expectLayout(false)
    failures.get('cv_layout_failed')!(new Error('历史请求失败'))
    await failed
    expect(host.querySelector('.transcript .skeleton')).toBeNull()
    expectLayout(false)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('历史请求失败')
    const retry = store.retryConversationHistory('cv_layout_failed')
    expectLayout(false)
    pending.get('cv_layout_failed')!(page('cv_layout_failed'))
    await retry
    expectLayout(true)

    const emptyFailure = store.selectConversation('cv_layout_empty_failed')
    expectLayout(true)
    failures.get('cv_layout_empty_failed')!(new Error('空会话切换失败'))
    await emptyFailure
    expectLayout(true)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('空会话切换失败')
    expect(host.querySelector('.composer-input')).toBe(input)
  } finally {
    for (const resolve of pending.values()) resolve(page('cleanup'))
    dispose()
    host.remove()
    store.client.api = originalApi
    store.client.connect = originalConnect
    window.requestIdleCallback = originalIdle
    store.setWorkspace(originalWorkspace)
    store.setState({
      activeConversation: null,
      conversations: [],
      views: {},
      context: null,
      connection: originalConnection,
    })
  }
})
