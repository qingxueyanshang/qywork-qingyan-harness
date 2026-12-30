import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 组件模块可能已在其他测试的 document 上初始化。
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test.each([true, false])(
  '首次握手复用在途项目清单，失败才补读，首个请求成功：%s',
  async (success) => {
    const store = await import('../lib/store/index.ts')
    const { render } = await import('solid-js/web')
    const { Sidebar } = await import('./Sidebar.tsx')
    const original = store.client.api
    const connection = store.state.connection
    const first = Promise.withResolvers<void>()
    let reads = 0
    store.client.api = (async (path: string) => {
      if (path !== '/api/workspaces') throw new Error(path)
      if (++reads === 1) {
        await first.promise
        if (!success) throw new Error('尚未就绪')
      }
      return {
        workspaces: [
          { id: 'ws_test', rootPath: 'C:/w', name: '已加载', conversations: 0, lastOpenedAt: 1 },
        ],
      }
    }) as typeof original
    store.setState('connection', 'connecting')
    const host = document.createElement('div')
    const dispose = render(() => <Sidebar />, host)
    try {
      store.setState('connection', 'ready')
      expect(reads).toBe(1)
      first.resolve()
      await until(
        () => host.querySelector('.project-name')?.textContent === '已加载',
        '加载项目清单',
      )
      expect(reads).toBe(success ? 1 : 2)
    } finally {
      dispose()
      store.client.api = original
      store.setState('connection', connection)
    }
  },
)

/**
 * 原始失败形状：切换项目后重新获取的项目清单是新对象，全部项目行重建，光标下的行先失去悬停底色，
 * 再按过渡重新淡入。
 */
test('重新获取项目清单后项目行不重建，名称变化与移除照常显示', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  let lists = [
    [
      { id: 'ws_a', rootPath: 'C:/work/a', name: 'a', lastOpenedAt: 1, conversations: 1 },
      { id: 'ws_b', rootPath: 'C:/work/b', name: 'b', lastOpenedAt: 1, conversations: 1 },
      { id: 'ws_c', rootPath: 'C:/work/c', name: 'c', lastOpenedAt: 1, conversations: 1 },
    ],
    [
      { id: 'ws_a', rootPath: 'C:/work/a', name: 'a', lastOpenedAt: 2, conversations: 1 },
      { id: 'ws_b', rootPath: 'C:/work/b', name: 'b2', lastOpenedAt: 1, conversations: 1 },
    ],
  ]
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') {
      const [next, ...rest] = lists
      lists = rest.length ? rest : lists
      return { workspaces: next }
    }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: 'ws_a', root: 'C:/work/a', name: 'a' })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_a', title: '会话', updatedAt: Date.now() } as never],
    activeConversation: 'cv_a',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  const names = () => [...host.querySelectorAll('.project-name')].map((el) => el.textContent)
  try {
    for (let i = 0; i < 100 && names().length < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(names()).toEqual(['a', 'b', 'c'])
    const [rowA, rowB] = host.querySelectorAll('.project-head')

    // 连接恢复时重新获取清单。
    store.setState('connection', 'connecting')
    store.setState('connection', 'ready')
    for (let i = 0; i < 100 && names().length !== 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(names()).toEqual(['a', 'b2'])
    const rows = host.querySelectorAll('.project-head')
    expect(rows[0]).toBe(rowA!)
    expect(rows[1]).toBe(rowB!)
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
  }
})

test('侧栏重命名只修改指定的同名项目，当前项目与文件树标题同步，刷新后保留会话', async () => {
  const store = await import('../lib/store/index.ts')
  const { flushSession } = await import('../lib/session.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const { FileBrowser } = await import('./side-panel/FileBrowser.tsx')
  const api = store.client.api
  const before = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
  }
  const current = { id: 'ws_main', name: '设计', root: 'C:/work/main' }
  const peer = { id: 'ws_peer', name: '设计', root: 'D:/work/peer' }
  const conversation = { id: 'cv_main', workspaceId: current.id, title: '原会话', updatedAt: 1 }
  const writes: unknown[] = []
  let reads = 0
  store.client.api = (async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body))
      writes.push({ path, body })
      const target = path.includes(peer.id) ? peer : current
      target.name = body.name
      return { ok: true, name: target.name }
    }
    if (path === '/api/workspaces' && !init?.method)
      return {
        workspaces: [current, peer].map(({ id, name, root }) => ({ id, name, rootPath: root })),
      }
    if (path === '/api/workspace') return { ...current }
    if (path === '/api/files/tree?depth=2') return { nodes: [] }
    if (path === '/api/conversations') {
      reads++
      return { conversations: [conversation], seq: 1 }
    }
    throw new Error(`意外请求：${path}`)
  }) as typeof api
  store.setWorkspace({ ...current })
  store.setState({
    connection: 'ready',
    activeConversation: conversation.id,
    conversations: [conversation] as never,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <>
        <Sidebar />
        <FileBrowser />
      </>
    ),
    host,
  )
  const names = () => [...host.querySelectorAll('.project-name')].map((el) => el.textContent)
  const title = () => host.querySelector('.tree-root-name')?.textContent
  const rename = (row: number, value: string) => {
    host.querySelectorAll<HTMLButtonElement>('.project-more')[row]!.click()
    const items = host.querySelectorAll<HTMLButtonElement>('.project-menu button')
    ;[...items].find((item) => item.textContent?.trim() === '重命名项目')!.click()
    const input = host.querySelector<HTMLInputElement>('.project-rename')!
    expect(document.activeElement).toBe(input)
    input.value = value
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
  }
  try {
    await until(() => names().length === 2, '读取同名项目')
    rename(1, '手稿')
    await until(() => names()[1] === '手稿', '更新非当前项目')
    expect(title()).toBe('设计')
    expect(store.workspace()).toEqual(current)
    rename(0, '  设计 / 定稿  ')
    await until(() => names()[0] === '设计 / 定稿', '更新当前项目')
    expect(title()).toBe('设计 / 定稿')
    expect(writes).toEqual([
      { path: '/api/workspaces/ws_peer?ws=ws_peer', body: { name: '手稿' } },
      { path: '/api/workspaces/ws_main?ws=ws_main', body: { name: '设计 / 定稿' } },
    ])
    expect(store.workspace()).toEqual({ ...current, root: 'C:/work/main' })
    expect(store.state.activeConversation).toBe(conversation.id)
    expect(host.querySelector('.conv-open')?.textContent).toBe('原会话')
    expect(reads).toBe(0)
    flushSession()
    expect(JSON.parse(sessionStorage.getItem('qywork.workspace')!)).toEqual(current)
    store.setWorkspace({ ...current, name: '旧记录' })
    await store.restoreWorkspaceSession()
    expect(title()).toBe('设计 / 定稿')
    expect(store.state.activeConversation).toBe(conversation.id)
  } finally {
    dispose()
    host.remove()
    store.client.api = api
    store.setWorkspace(before)
    store.setState(previous)
    flushSession()
  }
})

test('侧栏移除当前项目：取消、拒绝、重复确认与成功切换均保持工作区和会话一致', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const api = store.client.api
  const before = store.workspace()
  const previous = {
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
  }
  const first = { id: 'ws_default', name: '默认工作区', rootPath: 'C:/默认工作区' }
  const gone = { id: 'ws_gone', name: '竞赛', rootPath: 'C:/竞赛', unavailable: true }
  const next = { id: 'ws_next', name: '设计项目', rootPath: 'D:/设计项目' }
  const conversation = {
    id: 'cv_next',
    workspaceId: next.id,
    title: '设计项目的会话',
    updatedAt: 1,
  }
  let projects = [gone, first, next]
  let attempts = 0
  const commit = Promise.withResolvers<void>()
  const requests: string[] = []
  store.client.api = (async (path: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/workspaces' && !init?.method) return { workspaces: projects }
    if (path === `/api/workspaces/${first.id}` && init?.method === 'DELETE') {
      attempts++
      if (attempts === 1) throw new Error('项目有运行中的任务')
      await commit.promise
      projects = [gone, next]
      return { ok: true, next: { workspace: next, conversations: [conversation], seq: 1 } }
    }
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
    throw new Error(`意外请求：${path}`)
  }) as typeof store.client.api
  store.setWorkspace({ id: first.id, name: first.name, root: first.rootPath })
  store.setState({
    activeConversation: 'cv_default',
    conversations: [
      { id: 'cv_default', workspaceId: first.id, title: '原会话', updatedAt: 1 },
    ] as never,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host)
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!
  const arm = () => {
    button('[aria-label="默认工作区 的更多操作"]').click()
    button('.project-menu .danger').click()
  }
  try {
    await until(() => host.querySelectorAll('.project-head').length === 3, '取得项目列表')
    expect(host.querySelector('.project-unavailable')?.textContent).toBe('目录不可用')
    arm()
    button('.confirm-actions .btn-ghost').click()
    expect(attempts).toBe(0)
    arm()
    button('.confirm-actions .btn-primary').click()
    await until(() => !!host.querySelector('.side-error'), '显示拒绝原因')
    expect(store.workspace()?.id).toBe(first.id)
    expect(store.state.activeConversation).toBe('cv_default')
    arm()
    const confirm = button('.confirm-actions .btn-primary')
    confirm.click()
    expect(confirm.disabled).toBe(true)
    confirm.click()
    expect(attempts).toBe(2)
    commit.resolve()
    await until(() => host.querySelectorAll('.project-head').length === 2, '更新项目列表')
    expect(store.workspace()?.root).toBe(next.rootPath)
    expect(store.state.activeConversation).toBe(conversation.id)
    expect(host.querySelector('.conv-row')?.textContent).toContain(conversation.title)
    expect(host.querySelector('.side-error')).toBeNull()
    expect(requests).not.toContain('POST /api/workspaces')
    expect(requests).not.toContain('GET /api/conversations')
  } finally {
    commit.resolve()
    dispose()
    host.remove()
    store.client.api = api
    store.setWorkspace(before)
    store.setState(previous)
  }
})

test('当前项目行可以收起并重新展开会话，不切换当前会话', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  const root = 'C:/work/ces1'
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          { id: 'ws_ces1', rootPath: root, name: 'ces1', lastOpenedAt: 1, conversations: 1 },
        ],
      }
    }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: 'ws_ces1', root, name: 'ces1' })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_ces1', title: '飞鸟骑行', updatedAt: Date.now() } as never],
    activeConversation: 'cv_ces1',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  try {
    for (let i = 0; i < 100 && !host.querySelector('.project-open'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const button = host.querySelector<HTMLButtonElement>('.project-open')
    expect(button).not.toBeNull()
    expect(button?.disabled).toBe(false)
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-row')?.textContent).toContain('飞鸟骑行')

    button?.click()
    expect(button?.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.conv-row')).toBeNull()
    expect(store.state.activeConversation).toBe('cv_ces1')

    button?.click()
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-row')?.textContent).toContain('飞鸟骑行')
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
  }
})

/** 原始失败形状：手机上远程访问时，左栏没有「无限画布」入口，主指针不是鼠标的客户端不渲染该行。 */
test('主指针不是鼠标时左栏仍有「无限画布」入口，点击后打开画布检索面板', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const originalMatchMedia = window.matchMedia
  // 触屏客户端：没有精确指针，也没有悬停。
  window.matchMedia = ((query: string) => ({
    matches: query.includes('coarse') || query.includes('hover: none'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') return { workspaces: [] }
    throw new Error(`意外请求：${path}`)
  }

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  try {
    const entry = [...host.querySelectorAll<HTMLButtonElement>('.sidebar-foot .nav-item')].find(
      (el) => el.textContent?.includes('无限画布'),
    )
    expect(entry).toBeDefined()
    entry?.click()
    expect(store.canvasPickerOpen()).toBe(true)
  } finally {
    store.setCanvasPickerOpen(false)
    dispose()
    host.remove()
    window.matchMedia = originalMatchMedia
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
  }
})
