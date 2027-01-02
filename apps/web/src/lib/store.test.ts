/**
 * 前端状态中纯逻辑部分的回归测试。
 *
 * 只测试不需要连接与 DOM 的部分。组件级行为（面板是否实际展开、密钥是否
 * 出现在响应中）不在此测试：它们或已由端到端实测覆盖，或应由服务端测试锁定，
 * 移入单测只会变成对测试桩的测试。
 *
 * 先补全浏览器全局对象的原因：`store/client.ts` 顶层执行 `new QyClient(...)`，而 `QyClient` 有字段初始化器
 * `private readonly endpoint = resolveEndpoint()`：构造函数体为空，但字段在实例化时即执行，
 * 需要读取 `location` / `sessionStorage` / `matchMedia`。因此此处先补全这些对象再动态 import，
 * 而不是在产品代码中添加 `typeof location === 'undefined'` 判断：该判断只为测试存在，生产路径上
 * 永远不会执行，属于 CLAUDE.md B5 所述的空壳分支。
 *
 * `localStorage` 同理：面板宽度需要落盘，缺少它时整个写入路径进入 catch。面板的页签记录存在 IndexedDB 中（`store/panel-record.ts`），
 * 由 fake-indexeddb 提供。
 *
 * 覆盖范围（B6：一个 test 覆盖多个源文件时须在此列明）：`store/ui.ts` 的面板宽度、
 * 页签与刷新及应用重启后的恢复、`store/browser.ts` 的内置浏览器归属、`store/connection.ts` 的 `applyEvent`
 * 归属过滤、`store/events/` 的事件处理器（含能力投影替换）、`store/views/` 的会话投影与变更分页、
 * `store/actions.ts` 切换会话时的队列重置与手动压缩的发出条件、`store/settings.ts` 的 API 错误解释与模型目录的重新读取。
 *
 * 不要在此断言模块加载时读取的宽度：`bun test` 一次执行多个文件时共用一份
 * 模块表，`client.test.ts` 先行 import 了 `client.ts`，`store/ui.ts` 在此处
 * 补全全局对象之前已完成求值。断言该结果时，单独执行本文件通过，执行全量时失败。
 */

import 'fake-indexeddb/auto'
import { describe, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'

const g = globalThis as Record<string, unknown>
g.location = {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  hostname: '127.0.0.1',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
// 刷新恢复的用例读取 sessionStorage 中的记录；应用重启的用例清空它。
const session = new Map<string, string>()
g.sessionStorage = {
  getItem: (k: string) => session.get(k) ?? null,
  setItem: (k: string, v: string) => {
    session.set(k, v)
  },
  removeItem: (k: string) => {
    session.delete(k)
  },
}
g.matchMedia = () => ({ matches: false })
// 面板宽度记录在 localStorage 中。
const stored = new Map<string, string>()
g.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => {
    stored.set(k, v)
  },
  removeItem: (k: string) => {
    stored.delete(k)
  },
}

const {
  activePanelTab,
  loadConversations,
  toggleSidebar,
  setFoldOpen,
  openFile,
  setOpenFile,
  openFileInPanel,
  closeSettings,
  openSettings,
  activateWorkspace,
  applyEvent,
  extensionsRevision,
  applyRejected,
  discardPace,
  client,
  compactContext,
  dropView,
  modelCatalog,
  observeModelCatalog,
  closePanel,
  closePanelTab,
  explainApiError,
  holdConversationView,
  holdPanelTab,
  interrupt,
  isRunning,
  ledgerRevision,
  loadOlderConversation,
  loadConversationChanges,
  loadConversationView,
  loadServerConfig,
  loadOlderConversationChanges,
  openPreviewTab,
  openCanvasTab,
  openCliTab,
  openConversationTab,
  openFileTab,
  openView,
  openPanel,
  openPanelTab,
  openWorkbenchTab,
  PANEL_MIN,
  panelMaximized,
  panelTabs,
  panelWidth,
  reloadActiveConversation,
  reloadModelCatalog,
  runClosed,
  resizePanel,
  restoreTerminalTabs,
  saveServerConfig,
  selectConversation,
  sendMessage,
  setPanelTabUrl,
  setSidePanel,
  setWorkspace,
  syncBrowserTabs,
  setState,
  sidePanel,
  state,
  syncViews,
  togglePanel,
  togglePanelMax,
  transcript,
  view,
  viewOf,
  workspace,
} = await import('./store/index.ts')
const { flushSession } = await import('./session.ts')

/** 历史页附带的运行状态快照：没有运行中的轮次。历史接口总是携带它。 */
const NO_LIVE = { runId: null, seq: 0, request: null }

test('刷新恢复压缩后继续更新同一进度条，旧快照不覆盖新进度', async () => {
  const id = 'cv_compaction_refresh'
  const runId = 'rn_compaction_refresh'
  const failure = {
    summarized: false,
    reasonCode: 'summary_error',
    message: 'HTTP 403 禁止访问：Insufficient account balance',
  }
  let saved = false
  const beforeApi = client.api
  let duringLoad: (() => void) | undefined
  const send = (phase: 'started' | 'done', stage?: 'summarizing' | 'saving') =>
    applyEvent({
      seq: 20,
      at: Date.now(),
      conversationId: id as never,
      event: {
        type: 'compaction',
        runId: runId as never,
        stepSeq: 1,
        phase,
        ...(phase === 'done' ? failure : {}),
        ...(stage ? { stage } : {}),
      },
    })
  ;(client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path.includes('/history')) {
      duringLoad?.()
      return {
        messages: [],
        runs: [
          { id: runId, userMessageId: null, createdAt: 1, status: 'running', finishedAt: null },
        ],
        steps: [
          {
            id: 'st_compact',
            runId,
            seq: 1,
            kind: 'compaction',
            status: 'running',
            payload: {
              kind: 'compaction',
              ...(saved
                ? { phase: 'done', ...failure }
                : { phase: 'started', stage: 'summarizing' }),
              manifestRevision: saved ? 1 : 0,
              compactedMessages: 0,
            },
          },
        ],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: NO_LIVE,
      }
    }
    if (path.includes('/context')) return { context: null }
    if (path.includes('/queue')) return { commands: [], goal: null, queue: [] }
    throw new Error(`未预期请求：${path}`)
  }
  try {
    setState({ activeConversation: id })
    dropView(id)
    openView(id)
    await reloadActiveConversation()
    expect(viewOf(id).transcript).toHaveLength(1)
    expect(viewOf(id).transcript[0]?.compaction).toMatchObject({
      phase: 'started',
      stage: 'summarizing',
    })
    duringLoad = () => send('started', 'saving')
    await reloadActiveConversation()
    expect(viewOf(id).transcript).toHaveLength(1)
    expect(viewOf(id).transcript[0]?.compaction?.stage).toBe('saving')
    duringLoad = () => send('done')
    await reloadActiveConversation()
    expect(viewOf(id).transcript).toHaveLength(1)
    expect(viewOf(id).transcript[0]?.compaction?.phase).toBe('done')
    send('started', 'summarizing')
    expect(viewOf(id).transcript[0]?.compaction).toMatchObject({ phase: 'done', ...failure })
    saved = true
    duringLoad = undefined
    dropView(id)
    openView(id)
    await reloadActiveConversation()
    expect(viewOf(id).transcript[0]?.compaction).toMatchObject({ phase: 'done', ...failure })
  } finally {
    client.api = beforeApi
    dropView(id)
  }
})

describe('激活项目复用服务端返回的会话列表', () => {
  test('激活项目一次更新工作区与会话，不追加列表请求与第二次创建请求', async () => {
    const { createEffect, createRoot } = await import('solid-js')
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    setState({
      activeConversation: 'cv_before',
      conversations: [{ id: 'cv_before', workspaceId: 'ws_before' }] as never,
    })
    const selections: unknown[] = []
    const dispose = createRoot((dispose) => {
      createEffect(() => {
        selections.push({
          workspace: workspace()?.id,
          conversation: state.activeConversation,
          conversations: state.conversations.map((c) => c.id),
        })
      })
      return dispose
    })
    const calls: string[] = []
    const invokes: string[] = []
    const apiBefore = client.api
    ;(
      client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      if (path === '/api/workspaces') {
        return {
          workspace: {
            id: 'ws_created',
            name: '空项目',
            rootPath: 'C:/ws/empty',
            lastOpenedAt: 1,
            conversations: 1,
          },
          conversations: [
            {
              id: 'cv_created',
              workspaceId: 'ws_created',
              title: '',
              provider: 'p',
              model: 'm',
              cacheGeneration: 0,
              source: null,
              sourceRef: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }
      }
      if (path.includes('/history')) {
        return {
          messages: [],
          runs: [],
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      throw new Error(`投影不可用：${path}`)
    }

    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: async (cmd: string) => {
        invokes.push(cmd)
      },
      transformCallback: () => 0,
    }
    try {
      await activateWorkspace({ name: '空项目' })
    } finally {
      dispose()
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
      delete g.__TAURI_INTERNALS__
    }

    expect(state.activeConversation).toBe('cv_created')
    expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_created'])
    expect(calls).not.toContain('GET /api/conversations')
    expect(calls).not.toContain('POST /api/conversations')
    expect(invokes).toEqual([])
    expect(selections).toEqual([
      { workspace: 'ws_before', conversation: 'cv_before', conversations: ['cv_before'] },
      { workspace: 'ws_created', conversation: 'cv_created', conversations: ['cv_created'] },
    ])
  })
})

/**
 * 切换到列表中已知的项目。原始失败形状：先等 `POST /api/workspaces` 响应再读取历史，经远程隧道是两次串行往返，
 * 第一次往返期间界面没有任何变化。
 */
describe('切换到已知项目：立即切换，历史与 upsert 并行', () => {
  const KNOWN = { id: 'ws_known', rootPath: 'C:/ws/known', name: '已知项目' }
  const conv = (id: string, workspaceId: string) =>
    ({ id, workspaceId, title: '', provider: 'p', model: 'm', createdAt: 1, updatedAt: 1 }) as never
  const HISTORY = {
    messages: [],
    runs: [],
    steps: [],
    todos: [],
    workflowStarts: [],
    earlierTurns: [],
    nextCursor: null,
    live: NO_LIVE,
  }

  /** 每个 `POST /api/workspaces` 由用例按顺序结束；其余读取立即应答。 */
  const stub = () => {
    const calls: string[] = []
    const upserts: { body: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] =
      []
    const before = client.api
    ;(client as unknown as { api: (p: string, i?: RequestInit) => Promise<unknown> }).api = (
      path,
      init,
    ) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      if (path === '/api/workspaces') {
        return new Promise((resolve, reject) => {
          upserts.push({ body: String(init?.body), resolve, reject })
        })
      }
      if (path.includes('/history')) return Promise.resolve(HISTORY)
      if (path.includes('/queue')) return Promise.resolve({ commands: [], goal: null, queue: [] })
      return Promise.reject(new Error(`投影不可用：${path}`))
    }
    return {
      calls,
      upserts,
      restore: () => {
        ;(client as unknown as { api: typeof client.api }).api = before
      },
    }
  }

  const reply = (id: string, conversations: unknown[]) => ({
    workspace: { id, rootPath: `C:/ws/${id}`, name: id, lastOpenedAt: 1, conversations: 1 },
    conversations,
  })

  test('有最后查看的会话时，upsert 响应之前已切换项目并读取该会话的历史；响应后换上服务端的列表', async () => {
    const { writeSession } = await import('./session.ts')
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    setState({ activeConversation: 'cv_before', conversations: [conv('cv_before', 'ws_before')] })
    writeSession(`qywork.conversation:${KNOWN.id}`, 'cv_saved')
    const api = stub()
    try {
      const done = activateWorkspace(KNOWN)
      expect(workspace()?.id).toBe(KNOWN.id)
      expect(state.activeConversation).toBe('cv_saved')
      expect(api.calls).toContain('GET /api/conversations/cv_saved/history?limit=10')
      expect(api.upserts).toHaveLength(1)
      expect(JSON.parse(api.upserts[0]!.body)).toEqual({ id: KNOWN.id })

      api.upserts[0]!.resolve(
        reply(KNOWN.id, [conv('cv_first', KNOWN.id), conv('cv_saved', KNOWN.id)]),
      )
      await done
      expect(state.activeConversation).toBe('cv_saved')
      expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_first', 'cv_saved'])
      expect(api.calls.filter((c) => c.includes('/history'))).toHaveLength(1)
    } finally {
      api.restore()
      writeSession(`qywork.conversation:${KNOWN.id}`, undefined)
    }
  })

  test('没有记录时先移除上一项目的会话，响应后打开第一条', async () => {
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    setState({ activeConversation: 'cv_before', conversations: [conv('cv_before', 'ws_before')] })
    const api = stub()
    try {
      const done = activateWorkspace(KNOWN)
      expect(workspace()?.id).toBe(KNOWN.id)
      expect(state.activeConversation).toBeNull()
      expect(state.conversations).toEqual([])
      api.upserts[0]!.resolve(reply(KNOWN.id, [conv('cv_first', KNOWN.id)]))
      await done
      expect(state.activeConversation).toBe('cv_first')
    } finally {
      api.restore()
    }
  })

  test('等待期间又切换到其他项目时，较早的响应不覆盖较晚的选择', async () => {
    const OTHER = { id: 'ws_other', rootPath: 'C:/ws/other', name: '另一项目' }
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    const api = stub()
    try {
      const first = activateWorkspace(KNOWN)
      const second = activateWorkspace(OTHER)
      api.upserts[1]!.resolve(reply(OTHER.id, [conv('cv_other', OTHER.id)]))
      await second
      api.upserts[0]!.resolve(reply(KNOWN.id, [conv('cv_known', KNOWN.id)]))
      await first
      expect(workspace()?.id).toBe(OTHER.id)
      expect(state.activeConversation).toBe('cv_other')
      expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_other'])
    } finally {
      api.restore()
    }
  })

  test('指定的会话已不在目标项目时，保留原项目列表且不打开其他会话', async () => {
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    setState({ activeConversation: 'cv_before', conversations: [conv('cv_before', 'ws_before')] })
    const api = stub()
    try {
      const done = activateWorkspace(KNOWN, 'cv_gone')
      api.upserts[0]!.resolve(reply(KNOWN.id, [conv('cv_neighbor', KNOWN.id)]))
      await expect(done).rejects.toThrow('会话已不在该项目中')
      expect(workspace()?.id).toBe('ws_before')
      expect(state.activeConversation).toBe('cv_before')
      expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_before'])
      expect(api.calls.some((path) => path.includes('cv_neighbor'))).toBe(false)
    } finally {
      api.restore()
    }
  })

  test('upsert 失败时回到切换前的项目与会话，并把错误交给调用方', async () => {
    setWorkspace({ id: 'ws_before', name: '原项目', root: 'C:/ws/before' })
    setState({ activeConversation: 'cv_before', conversations: [conv('cv_before', 'ws_before')] })
    const api = stub()
    try {
      const done = activateWorkspace(KNOWN)
      expect(workspace()?.id).toBe(KNOWN.id)
      api.upserts[0]!.reject(new Error('未收到服务响应'))
      await expect(done).rejects.toThrow('未收到服务响应')
      expect(workspace()?.id).toBe('ws_before')
      expect(state.activeConversation).toBe('cv_before')
      expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_before'])
    } finally {
      api.restore()
    }
  })
})

/** 为该会话新建一份空表：前一条用例写入过条目，下一条用例须从空表开始。 */
const freshView = (id: string) => {
  dropView(id)
  openView(id)
}

/** 页签与当前页按项目分别记录，因此涉及二者的用例都须先切换到一个具体项目。 */
const WS_A = { id: 'ws_tab_a', root: 'C:/a', name: 'A' }
const WS_B = { id: 'ws_tab_b', root: 'C:/b', name: 'B' }

describe('右侧面板：同一按钮控制展开与收起，并记住上次显示的视图', () => {
  test('收起状态下点击时展开为默认的文件视图', () => {
    setSidePanel(null)
    togglePanel()
    expect(sidePanel()).toBe('files')
  })

  test('展开状态下点击时收起', () => {
    openPanel('changes')
    togglePanel()
    expect(sidePanel()).toBe(null)
  })

  test('收起后再展开时回到上次的视图，而不是一律回到文件视图', () => {
    openPanel('changes')
    togglePanel()
    togglePanel()
    expect(sidePanel()).toBe('changes')
  })

  test('多次切换视图后记住最后一个', () => {
    openPanel('files')
    openPanel('changes')
    openPanel('todos')
    togglePanel()
    togglePanel()
    expect(sidePanel()).toBe('todos')
  })

  test('反复切换时视图不变：切换偶数次后为展开，奇数次后为收起', () => {
    openPanel('todos')
    for (let i = 0; i < 6; i++) togglePanel()
    expect(sidePanel()).toBe('todos')
    togglePanel()
    expect(sidePanel()).toBe(null)
    togglePanel()
    expect(sidePanel()).toBe('todos')
  })

  test('面板标题栏的 × 同样记住当前视图：它与顶栏开关使用同一收起路径', () => {
    openPanel('changes')
    closePanel()
    togglePanel()
    expect(sidePanel()).toBe('changes')
  })
})

describe('面板放大状态随面板复位，不单独保留', () => {
  test('收起面板时一并复位，下次展开不直接进入放大态', () => {
    openPanel('files')
    togglePanelMax()
    expect(panelMaximized()).toBe(true)
    togglePanel()
    expect(panelMaximized()).toBe(false)
    togglePanel()
    expect(panelMaximized()).toBe(false)
  })

  test('切换视图不影响放大：放大的对象是面板，不是某个视图', () => {
    openPanel('files')
    togglePanelMax()
    setSidePanel('changes')
    expect(panelMaximized()).toBe(true)
    closePanel()
    expect(panelMaximized()).toBe(false)
  })
})

/**
 * 可多开的页（终端、浏览器）。
 *
 * 测试关闭一页后切换到哪一页、释放了哪些资源：这两项出错的结果分别是面板意外收起、
 * PTY 留在后台并占用工作区中的文件句柄，且均无报错。
 */
/*
 * 面板宽度一节只锁定期望宽度。
 *
 * 实际宽度由 `.app.with-panel` 的 `minmax(var(--chat-floor), 1fr)` 决定，
 * 属于网格布局；此处没有 DOM 与窗口，无法测量，因此下面不包含
 * 「窗口 1280、保存值 1632，因此应为 800」之类的断言。此类断言在此处不成立：
 * 它只能证明本文件重复实现了一遍 CSS 的算法。原始失败形状（保存值 1632、窗口 1280）
 * 由浏览器中的实测覆盖。
 */
describe('面板宽度：按拖动结果原样保存', () => {
  test('小于下限时限制为下限：更窄时面板内容无法显示', () => {
    resizePanel(100)
    expect(panelWidth()).toBe(PANEL_MIN)
    // 负数必须拦截：`minmax(0, -50px)` 会使整条 grid-template-columns 失效，
    // 网格回退为隐式 auto 列，即要防止的布局失效。
    resizePanel(-50)
    expect(panelWidth()).toBe(PANEL_MIN)
  })

  test('窗口空间不足时也不缩小该值：网格自行收缩，设置保持不变', () => {
    // 在 2560 宽的窗口中拖到 1632，再在 1280 宽的窗口中打开：该值仍为 1632，
    // 窗口变宽后恢复。在窗口变窄时缩小该值，等于以一次临时的窗口尺寸覆盖用户的设置。
    resizePanel(1632)
    expect(panelWidth()).toBe(1632)
    expect(stored.get('qywork.panelWidth')).toBe('1632')
  })
})

describe('可多开的页：+ 新建，× 关闭', () => {
  const reset = () => {
    setState('activeConversation', null)
    for (const ws of [WS_A, WS_B]) {
      setWorkspace(ws)
      for (const t of panelTabs()) closePanelTab(t.id)
      setSidePanel(null)
    }
    setWorkspace(WS_A)
    setSidePanel('files')
  }

  test('新建一页后切换到该页', () => {
    reset()
    openPanelTab('terminal')
    expect(panelTabs().length).toBe(1)
    expect(activePanelTab()).toBe(panelTabs()[0]!.id)
  })

  test('正文中的链接打开网页预览页，再次点击同一地址时切换到已有页', () => {
    reset()
    openPreviewTab('http://localhost:8000')
    expect(panelTabs()).toMatchObject([{ kind: 'preview', url: 'http://localhost:8000' }])
    const [tab] = panelTabs()

    setSidePanel('files')
    openPreviewTab('http://localhost:8000')
    expect(panelTabs().length).toBe(1)
    expect(activePanelTab()).toBe(tab!.id)

    // 地址栏导航后记录新地址，按地址查找已有页时也以新地址为准。
    setPanelTabUrl(tab!.id, 'http://localhost:8000/about')
    openPreviewTab('http://localhost:8000')
    expect(panelTabs().length).toBe(2)
  })

  /**
   * 内置浏览器的页签是宿主存活页的投影：整页刷新后清单由宿主重建，
   * 宿主侧关闭的页在此移除，且不对已不存在的 tabId 再次执行关闭。
   */
  test('内置浏览器页签与宿主的存活页同步', () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'bt_2', title: '浏览器 2', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 2 },
    ])
    expect(panelTabs().map((t) => [t.id, t.kind, t.title])).toEqual([
      ['bt_1', 'browser', '浏览器 1'],
      ['bt_2', 'browser', '浏览器 2'],
    ])

    // 页签 id 即宿主的 tabId，前端不另行生成。
    setSidePanel({ tab: 'bt_2' })
    let closed = 0
    holdPanelTab('bt_2', () => {
      closed += 1
    })

    // 宿主侧关闭 bt_2：页签随之移除，切换到左侧相邻页，且不再执行收尾。
    syncBrowserTabs([
      { id: 'bt_1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
    ])
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_1'])
    expect(activePanelTab()).toBe('bt_1')
    expect(closed).toBe(0)
  })

  test('两个工作区各有一页时只显示各自的页', () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_a1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'bt_b1', title: '浏览器 2', url: 'about:blank', workspaceId: WS_B.id, createdSeq: 2 },
    ])
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_a1'])
    setWorkspace(WS_B)
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_b1'])
  })

  /**
   * 最后一页关闭后，该工作区不再出现在宿主清单中，同步范围仍须覆盖它：
   * 只按清单中的工作区同步时，B 的页签会留在页签条上，而宿主侧已没有该页。
   */
  test('后台工作区的最后一页关闭后，该条目的页签清空，当前页随之修正', () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_a1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'bt_b1', title: '浏览器 2', url: 'about:blank', workspaceId: WS_B.id, createdSeq: 2 },
    ])
    setWorkspace(WS_B)
    setSidePanel({ tab: 'bt_b1' })
    setWorkspace(WS_A)

    syncBrowserTabs([
      { id: 'bt_a1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
    ])
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_a1'])
    setWorkspace(WS_B)
    expect(panelTabs()).toEqual([])
    expect(sidePanel()).toBe('files')
  })

  test('没有活动项目时，宿主投影仍按每页自带的工作区记录', () => {
    reset()
    setWorkspace(null)
    syncBrowserTabs([
      { id: 'bt_a1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'bt_b1', title: '浏览器 2', url: 'about:blank', workspaceId: WS_B.id, createdSeq: 2 },
    ])
    setWorkspace(WS_A)
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_a1'])
    setWorkspace(WS_B)
    expect(panelTabs().map((t) => t.id)).toEqual(['bt_b1'])
  })

  test('关闭当前页时切换到右侧相邻页，不收起面板', () => {
    reset()
    openPanelTab('terminal')
    openPanelTab('preview')
    const [first, second] = panelTabs()
    setSidePanel({ tab: first!.id })
    closePanelTab(first!.id)
    expect(activePanelTab()).toBe(second!.id)
  })

  test('关闭最右侧的页时切换到左侧相邻页', () => {
    reset()
    openPanelTab('terminal')
    openPanelTab('preview')
    const [first, second] = panelTabs()
    setSidePanel({ tab: second!.id })
    closePanelTab(second!.id)
    expect(activePanelTab()).toBe(first!.id)
  })

  test('关闭最后一页时回到文件视图，不收起面板', () => {
    reset()
    openPanelTab('preview')
    closePanelTab(panelTabs()[0]!.id)
    expect(panelTabs().length).toBe(0)
    expect(sidePanel()).toBe('files')
  })

  test('关闭非当前页时当前页保持不变', () => {
    reset()
    openPanelTab('terminal')
    openPanelTab('preview')
    const [first, second] = panelTabs()
    setSidePanel({ tab: second!.id })
    closePanelTab(first!.id)
    expect(activePanelTab()).toBe(second!.id)
  })

  test('关闭一页时释放一次该页登记的资源，不影响其他页', () => {
    reset()
    openPanelTab('terminal')
    openPanelTab('terminal')
    const [first, second] = panelTabs()
    let closed = ''
    holdPanelTab(first!.id, () => {
      closed += 'a'
    })
    holdPanelTab(second!.id, () => {
      closed += 'b'
    })
    closePanelTab(first!.id)
    expect(closed).toBe('a')
    // 重复关闭已关闭的页不得再次释放：释放操作会结束进程。
    closePanelTab(first!.id)
    expect(closed).toBe('a')
  })

  test('切换项目只切换页签集合：切到 B 只显示 B，切回后 A 保持原样，不执行任何 disposer', () => {
    reset()
    openPanelTab('terminal')
    openPanelTab('preview')
    const opened = panelTabs().map((t) => t.id)
    const page = sidePanel()
    let closed = 0
    for (const id of opened) {
      holdPanelTab(id, () => {
        closed += 1
      })
    }

    setWorkspace(WS_B)
    expect(panelTabs()).toEqual([])
    expect(sidePanel()).toBe(null)
    openPanelTab('terminal')
    const onlyB = panelTabs().map((t) => t.id)
    expect(onlyB).toHaveLength(1)
    expect(opened).not.toContain(onlyB[0])

    setWorkspace(WS_A)
    expect(panelTabs().map((t) => t.id)).toEqual(opened)
    expect(sidePanel()).toEqual(page)
    expect(closed).toBe(0)
  })

  test('写入 A 的条目不改变 B 的页签与当前页', () => {
    reset()
    openPanelTab('terminal')
    setWorkspace(WS_B)
    openPanelTab('terminal')
    const bTabs = panelTabs().map((t) => t.id)
    const bPage = sidePanel()

    setWorkspace(WS_A)
    openPreviewTab('http://localhost:9100')
    syncBrowserTabs([
      { id: 'bt_a1', title: '浏览器 1', url: 'about:blank', workspaceId: WS_A.id, createdSeq: 1 },
    ])

    setWorkspace(WS_B)
    expect(panelTabs().map((t) => t.id)).toEqual(bTabs)
    expect(sidePanel()).toEqual(bPage)
  })

  test('没有活动项目时不创建任何页', () => {
    reset()
    setWorkspace(null)
    openPanelTab('terminal')
    openPreviewTab('http://localhost:9200')
    openConversationTab('cv_no_ws', '子 agent')
    expect(panelTabs()).toEqual([])
    expect(sidePanel()).toBe(null)

    setWorkspace(WS_A)
    expect(panelTabs()).toEqual([])
  })

  test('收起后再展开时回到原页，与固定视图使用同一路径', () => {
    reset()
    openPanelTab('terminal')
    const id = panelTabs()[0]!.id
    togglePanel()
    expect(sidePanel()).toBe(null)
    togglePanel()
    expect(activePanelTab()).toBe(id)
  })

  test('记录的页在收起期间被关闭时，展开后回到文件视图，而不是无法关闭的空白', () => {
    reset()
    openPanelTab('terminal')
    const id = panelTabs()[0]!.id
    togglePanel()
    closePanelTab(id)
    togglePanel()
    expect(sidePanel()).toBe('files')
  })
})

/**
 * 外壳侧仍在运行的 PTY 按记录的归属恢复为页签。
 *
 * 锁定两种失败形状：整份清单按当前项目写入时，其他项目的 PTY 不再有任何界面
 * 可以访问；序号只按当前项目的条目递增时，下一次新建的 id 会与已有 id 冲突。
 */
describe('外壳中仍在运行的终端按项目恢复页签', () => {
  const reset = () => {
    setState('activeConversation', null)
    for (const ws of [WS_A, WS_B]) {
      setWorkspace(ws)
      for (const t of panelTabs()) closePanelTab(t.id)
    }
    setWorkspace(WS_A)
    setSidePanel('files')
  }

  test('两个项目的记录均建立，当前项目只显示自己的条目', () => {
    reset()
    restoreTerminalTabs([
      { id: 'terminal-41', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'terminal-42', workspaceId: WS_B.id, createdSeq: 2 },
    ])
    expect(panelTabs().map((t) => t.id)).toEqual(['terminal-41'])
    setWorkspace(WS_B)
    expect(panelTabs().map((t) => t.id)).toEqual(['terminal-42'])
  })

  test('没有活动项目时仍按记录恢复，切换进入后即可看到', () => {
    reset()
    setWorkspace(null)
    restoreTerminalTabs([{ id: 'terminal-51', workspaceId: WS_B.id, createdSeq: 3 }])
    setWorkspace(WS_B)
    expect(panelTabs().map((t) => t.id)).toEqual(['terminal-51'])
  })

  test('新建页的序号高于整份清单的最大值，包括其他项目的条目', () => {
    reset()
    restoreTerminalTabs([
      { id: 'terminal-70', workspaceId: WS_A.id, createdSeq: 4 },
      { id: 'terminal-99', workspaceId: WS_B.id, createdSeq: 5 },
    ])
    openPanelTab('terminal')
    expect(panelTabs().map((t) => t.id)).toEqual(['terminal-70', 'terminal-100'])
  })

  /**
   * 原始失败形状：整页刷新后终端清单与浏览器清单分别异步返回，先到达的清单整体排在
   * 前面，页签顺序与刷新前不同。判据是两种到达顺序得到相同的页签条。
   */
  test('两份清单以相反顺序返回时，页签仍按创建顺序排列', () => {
    // 外壳中的创建顺序：终端、浏览器、终端、浏览器，序号由外壳进程统一分配。
    const terminals = [
      { id: 'terminal-201', workspaceId: WS_A.id, createdSeq: 201 },
      { id: 'terminal-203', workspaceId: WS_A.id, createdSeq: 203 },
    ]
    const browsers = [
      {
        id: 'bt_202',
        title: '浏览器 202',
        url: 'about:blank',
        workspaceId: WS_A.id,
        createdSeq: 202,
      },
      {
        id: 'bt_204',
        title: '浏览器 204',
        url: 'about:blank',
        workspaceId: WS_A.id,
        createdSeq: 204,
      },
    ]
    const created = ['terminal-201', 'bt_202', 'terminal-203', 'bt_204']

    reset()
    restoreTerminalTabs(terminals)
    syncBrowserTabs(browsers)
    expect(panelTabs().map((t) => t.id)).toEqual(created)

    reset()
    syncBrowserTabs(browsers)
    restoreTerminalTabs(terminals)
    expect(panelTabs().map((t) => t.id)).toEqual(created)
  })
})

/**
 * 原始失败形状：整页刷新后右侧面板收起，打开的画布页消失。
 *
 * 刷新以「`flushSession`（即 `pagehide`）+ 以带查询串的路径重新导入 `store/ui.ts`」模拟：
 * Bun 为不同的查询串建立新的模块实例，其中的信号按记录重新建立初值，与刷新后模块重新求值相同。
 */
let refreshes = 0
async function refresh(): Promise<typeof import('./store/ui.ts')> {
  flushSession()
  refreshes += 1
  return import(`./store/ui.ts?refresh=${refreshes}`)
}

describe('整页刷新后恢复页面状态', () => {
  const reset = () => {
    setState('activeConversation', null)
    for (const ws of [WS_A, WS_B]) {
      setWorkspace(ws)
      for (const t of panelTabs()) closePanelTab(t.id)
      setSidePanel(null)
    }
    setWorkspace(WS_A)
  }

  test('工作区、画布页、当前页与放大态按刷新前恢复', async () => {
    reset()
    openCanvasTab('分镜.canvas.json', '分镜')
    togglePanelMax()
    const ui = await refresh()
    expect(ui.workspace()?.id).toBe(WS_A.id)
    expect(ui.panelTabs()).toMatchObject([{ kind: 'canvas', path: '分镜.canvas.json' }])
    expect(ui.activePanelTab()).toBe('canvas-分镜.canvas.json')
    expect(ui.panelMaximized()).toBe(true)
    closePanel()
  })

  test('当前页是终端页时按原样恢复，终端仍存在时保留', async () => {
    reset()
    openCanvasTab('a.canvas.json', 'a')
    openPanelTab('terminal')
    const id = activePanelTab()!
    const ui = await refresh()
    ui.restoreTerminalTabs([{ id, workspaceId: WS_A.id, createdSeq: 1 }])
    expect(ui.panelTabs().map((t) => t.kind)).toEqual(['canvas', 'terminal'])
    expect(ui.activePanelTab()).toBe(id)
  })

  test('刷新期间结束的终端在对账时移除，当前页改为相邻页', async () => {
    reset()
    openCanvasTab('a.canvas.json', 'a')
    openPanelTab('terminal')
    const ui = await refresh()
    ui.restoreTerminalTabs([])
    expect(ui.panelTabs().map((t) => t.kind)).toEqual(['canvas'])
    expect(ui.activePanelTab()).toBe('canvas-a.canvas.json')
  })

  test('刷新后新建的页 id 不与恢复的页重复，且排在末尾', async () => {
    reset()
    openPanelTab('preview')
    openCanvasTab('b.canvas.json', 'b')
    const ui = await refresh()
    const before = ui.panelTabs().map((t) => t.id)
    expect(before).toHaveLength(2)
    ui.openPanelTab('preview')
    const after = ui.panelTabs().map((t) => t.id)
    expect(after.slice(0, -1)).toEqual(before)
    expect(before).not.toContain(after.at(-1))
  })

  test('上次显示的页、左栏收起、设置类目、打开的文件与折叠状态', async () => {
    reset()
    openFileInPanel('src/a.ts')
    openPanel('changes')
    closePanel()
    toggleSidebar()
    openSettings('usage')
    setFoldOpen('fold-1', true)
    const ui = await refresh()
    expect(ui.sidePanel()).toBe(null)
    expect(ui.sidebarCollapsed()).toBe(true)
    expect(ui.settingsPage()).toBe('usage')
    expect(ui.openFile()).toBe('src/a.ts')
    expect(ui.foldOpen('fold-1')).toBe(true)
    ui.togglePanel()
    expect(ui.sidePanel()).toBe('changes')
    toggleSidebar()
    closeSettings()
    setOpenFile(null)
  })

  test('整页刷新时浏览器页保持宿主的 id，宿主中已关闭的页在对账时移除', async () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_31', title: '甲', url: 'http://a.test/', workspaceId: WS_A.id, createdSeq: 31 },
      { id: 'bt_32', title: '乙', url: 'http://b.test/', workspaceId: WS_A.id, createdSeq: 32 },
    ])
    setSidePanel({ tab: 'bt_31' })
    const ui = await refresh()
    expect(ui.panelTabs()).toMatchObject([
      { id: 'bt_31', live: true },
      { id: 'bt_32', live: true },
    ])
    ui.syncBrowserTabs([
      { id: 'bt_32', title: '乙', url: 'http://b.test/', workspaceId: WS_A.id, createdSeq: 32 },
    ])
    expect(ui.panelTabs().map((t) => t.id)).toEqual(['bt_32'])
    expect(ui.activePanelTab()).toBe('bt_32')
  })
})

/**
 * 原始失败形状：应用重启后右侧面板的页签全部消失。
 *
 * 重启以「清空 sessionStorage + 以带查询串的路径重新导入 `store/ui.ts`」模拟：页签记录在 IndexedDB 中，
 * 随应用重启保留；sessionStorage 属于主窗口的 WebView，重启后为空。新模块实例中没有活动工作区，
 * 用例先设置工作区再读取页签。
 */
/**
 * 模拟应用重启：清空会话存储后重新加载 `ui.ts`。`shell` 为真时按桌面外壳加载：内置浏览器页只在桌面外壳中改为恢复记录。
 */
async function restart(opts: { shell?: boolean } = {}): Promise<typeof import('./store/ui.ts')> {
  flushSession()
  session.clear()
  refreshes += 1
  const g = globalThis as Record<string, unknown>
  const previous = g.__TAURI_INTERNALS__
  if (opts.shell) {
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      invoke: async () => [],
      transformCallback: () => 0,
    }
  }
  try {
    const ui = await import(`./store/ui.ts?refresh=${refreshes}`)
    ui.setWorkspace(WS_A)
    return ui
  } finally {
    g.__TAURI_INTERNALS__ = previous
  }
}

describe('应用重启后恢复面板的页签', () => {
  const reset = () => {
    setState('activeConversation', null)
    for (const ws of [WS_A, WS_B]) {
      setWorkspace(ws)
      for (const t of panelTabs()) closePanelTab(t.id)
      setSidePanel(null)
    }
    setWorkspace(WS_A)
  }

  test('画布、文件、网页预览、工作台与子会话页按原顺序恢复，终端与外部 CLI 页移除', async () => {
    reset()
    openCanvasTab('a.canvas.json', 'a')
    openPanelTab('terminal')
    openFileTab('docs/b.docx')
    openPreviewTab('http://localhost:7100')
    openCliTab('st_1', 'node', 'CLI')
    openWorkbenchTab('p/w', '工作台')
    openConversationTab('cv_sub', '子 agent')
    setSidePanel({ tab: 'canvas-a.canvas.json' })
    const preview = panelTabs().find((t) => t.kind === 'preview')!
    const ui = await restart()
    expect(ui.panelTabs()).toMatchObject([
      { kind: 'canvas', title: 'a', path: 'a.canvas.json' },
      { kind: 'file', title: 'b.docx', path: 'docs/b.docx' },
      { kind: 'preview', title: preview.title, url: 'http://localhost:7100' },
      { kind: 'plugin', title: '工作台', workbench: 'p/w' },
      { kind: 'conversation', title: '子 agent', id: 'conversation-cv_sub' },
    ])
    expect(ui.panelTabs()).toHaveLength(5)
    expect(ui.activePanelTab()).toBe('canvas-a.canvas.json')
  })

  test('当前页是终端页时改为右侧相邻页', async () => {
    reset()
    openCanvasTab('a.canvas.json', 'a')
    openPanelTab('terminal')
    openFileTab('c.xlsx')
    setSidePanel({ tab: panelTabs()[1]!.id })
    const ui = await restart()
    expect(ui.activePanelTab()).toBe('file-c.xlsx')
  })

  /**
   * 原始失败形状之二：宿主的 tabId 随新进程从 `bt_1` 重新计数，恢复的页沿用旧 id 时与新建的页重复；
   * 恢复的页沿用上次运行的创建序号时，新建的页按序号插入到它们之间。
   */
  test('内置浏览器页改为未加载的记录，保留标题、地址与位置，新建的页排在末尾', async () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_1', title: '甲', url: 'http://a.test/', workspaceId: WS_A.id, createdSeq: 5 },
    ])
    openCanvasTab('d.canvas.json', 'd')
    // 外壳的序号与本地序号共用一个顺序：新建的外壳页序号大于此前的全部页。
    const later = panelTabs().at(-1)!.createdSeq + 1
    syncBrowserTabs([
      { id: 'bt_1', title: '甲', url: 'http://a.test/x', workspaceId: WS_A.id, createdSeq: 5 },
      { id: 'bt_2', title: '乙', url: 'http://b.test/', workspaceId: WS_A.id, createdSeq: later },
    ])
    setSidePanel({ tab: 'bt_1' })
    const ui = await restart({ shell: true })
    const [first, canvas, second] = ui.panelTabs()
    expect([first, canvas, second]).toMatchObject([
      { kind: 'browser', title: '甲', url: 'http://a.test/x', live: false },
      { kind: 'canvas' },
      { kind: 'browser', title: '乙', url: 'http://b.test/', live: false },
    ])
    expect(first!.id.startsWith('bt_')).toBe(false)
    expect(second!.id).not.toBe(first!.id)
    expect(ui.activePanelTab()).toBe(first!.id)

    ui.syncBrowserTabs([
      { id: 'bt_1', title: '新页', url: 'http://c.test/', workspaceId: WS_A.id, createdSeq: 1 },
    ])
    ui.openPanelTab('preview')
    const tabs = ui.panelTabs()
    expect(tabs.slice(0, 4).map((t) => t.id)).toEqual([first!.id, canvas!.id, second!.id, 'bt_1'])
    expect(tabs).toHaveLength(5)
    expect(tabs[4]).toMatchObject({ kind: 'preview' })
    expect(ui.activePanelTab()).toBe(tabs[4]!.id)
  })

  test('与宿主清单对账时保留未加载的页；本次运行中打开的页在宿主中关闭后移除，地址随宿主更新', async () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_1', title: '甲', url: 'http://a.test/', workspaceId: WS_A.id, createdSeq: 1 },
    ])
    const ui = await restart({ shell: true })
    const restored = ui.panelTabs()[0]!.id
    const host = (url: string) => ({
      id: 'bt_1',
      title: '新页',
      url,
      workspaceId: WS_A.id,
      createdSeq: 1,
    })
    ui.syncBrowserTabs([host('http://c.test/')])
    ui.syncBrowserTabs([host('http://c.test/next')])
    expect(ui.panelTabs()).toMatchObject([
      { id: restored, live: false, url: 'http://a.test/' },
      { id: 'bt_1', live: true, url: 'http://c.test/next' },
    ])
    ui.setSidePanel({ tab: 'bt_1' })
    ui.syncBrowserTabs([])
    expect(ui.panelTabs().map((t) => t.id)).toEqual([restored])
    expect(ui.activePanelTab()).toBe(restored)
  })

  /**
   * 原始失败形状：桌面外壳以外的客户端每次加载都按应用启动处理，浏览器页改为恢复记录，显示时在电脑上按记录新建页面，
   * 电脑上的页面随加载次数成倍增加。这些客户端的页面在电脑上，不随本页面加载重启，保留原 id，由服务端的清单对账。
   */
  test('桌面外壳以外的客户端重新加载时浏览器页原样保留，由服务端的清单对账', async () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_1', title: '甲', url: 'http://a.test/', workspaceId: WS_A.id, createdSeq: 1 },
      { id: 'bt_2', title: '乙', url: 'http://b.test/', workspaceId: WS_A.id, createdSeq: 2 },
    ])
    const ui = await restart()
    expect(ui.panelTabs()).toMatchObject([
      { id: 'bt_1', kind: 'browser', live: true },
      { id: 'bt_2', kind: 'browser', live: true },
    ])
    ui.syncBrowserTabs([
      { id: 'bt_2', title: '乙', url: 'http://b.test/', workspaceId: WS_A.id, createdSeq: 2 },
    ])
    expect(ui.panelTabs().map((t) => t.id)).toEqual(['bt_2'])
  })

  test('整页刷新不改写恢复的记录，再次重启时恢复的页仍为未加载', async () => {
    reset()
    syncBrowserTabs([
      { id: 'bt_1', title: '甲', url: 'http://a.test/', workspaceId: WS_A.id, createdSeq: 1 },
    ])
    const started = await restart({ shell: true })
    const restored = started.panelTabs()[0]!.id
    const refreshed = await refresh()
    refreshed.setWorkspace(WS_A)
    expect(refreshed.panelTabs()).toMatchObject([{ id: restored, live: false }])
    const again = await restart({ shell: true })
    expect(again.panelTabs()).toMatchObject([
      { kind: 'browser', title: '甲', url: 'http://a.test/', live: false },
    ])
  })
})

describe('整页刷新后回到刷新前的会话', () => {
  const conv = (id: string) => ({
    id,
    workspaceId: WS_A.id,
    title: '',
    provider: 'p',
    model: 'm',
    cacheGeneration: 0,
    source: null,
    sourceRef: null,
    createdAt: 1,
    updatedAt: 1,
  })

  test('列表读取期间收到创建与改名时不倒退，也不重新选中会话', async () => {
    const first = conv('cv_current')
    const added = conv('cv_elsewhere')
    const before = client.api
    const page = Promise.withResolvers<{ conversations: (typeof first)[]; seq: number }>()
    ;(client as unknown as { api: () => Promise<unknown> }).api = () => page.promise
    try {
      setWorkspace(WS_A)
      setState({ conversations: [], activeConversation: first.id })
      const loading = loadConversations()
      applyEvent({
        seq: 11,
        at: 0,
        event: { type: 'conversation.created', conversation: added },
      } as never)
      for (const [seq, c] of [
        [12, first],
        [13, added],
      ] as const) {
        applyEvent({
          seq,
          at: 0,
          event: {
            ...c,
            type: 'conversation.updated',
            conversationId: c.id,
            title: c.id,
            updatedAt: 2,
          },
        } as never)
      }
      page.resolve({ conversations: [first], seq: 10 })
      await loading
      expect(state.conversations.map((c) => [c.id, c.title])).toEqual([
        [added.id, added.id],
        [first.id, first.id],
      ])
      expect(state.activeConversation).toBe(first.id)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
    }
  })

  test('其他页面归档后台会话后，旧快照不会将它放回列表或切换当前会话', async () => {
    const current = conv('cv_current')
    const archived = conv('cv_archived')
    const before = client.api
    const page = Promise.withResolvers<{ conversations: (typeof current)[]; seq: number }>()
    ;(client as unknown as { api: () => Promise<unknown> }).api = () => page.promise
    try {
      setWorkspace(WS_A)
      setState({ conversations: [current, archived] as never, activeConversation: current.id })
      const loading = loadConversations()
      const notify = (workspaceId: string, seq: number) =>
        applyEvent({
          seq,
          at: 0,
          event: { type: 'conversation.archived', workspaceId, conversationIds: [archived.id] },
        } as never)
      notify(WS_B.id, 11)
      expect(state.conversations).toHaveLength(2)
      notify(WS_A.id, 12)
      expect(state.conversations.map((c) => String(c.id))).toEqual([current.id])
      page.resolve({ conversations: [current, archived], seq: 10 })
      await loading
      expect(state.conversations.map((c) => String(c.id))).toEqual([current.id])
      expect(state.activeConversation).toBe(current.id)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
      setState({ activeConversation: null, conversations: [] })
    }
  })

  test('其他页面归档当前会话后，无需刷新即可转到剩余会话', async () => {
    const current = conv('cv_active_old')
    const keep = conv('cv_keep')
    const before = client.api
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p) => {
      if (p === '/api/conversations') return { conversations: [keep], seq: 11 }
      if (p.includes('/queue')) return { commands: [], goal: null, queue: [] }
      return {
        messages: [],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
      }
    }
    try {
      setWorkspace(WS_A)
      setState({ conversations: [current, keep] as never, activeConversation: current.id })
      applyEvent({
        seq: 11,
        at: 0,
        event: {
          type: 'conversation.archived',
          workspaceId: WS_A.id,
          conversationIds: [current.id],
        },
      } as never)
      await until(() => state.activeConversation === keep.id, '已切换到未归档的会话')
      expect(state.conversations.map((c) => String(c.id))).toEqual([keep.id])
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
      setState({ activeConversation: null, conversations: [] })
    }
  })

  test.each(['补建', '手动新建'])('%s响应迟于归档通知时不恢复已归档会话', async (mode) => {
    const { newConversation } = await import('./store/actions.ts')
    const archived = conv('cv_late')
    const keep = conv('cv_remaining')
    const before = client.api
    const page = Promise.withResolvers<{ conversation: typeof archived }>()
    const started = Promise.withResolvers<string>()
    let reads = 0
    ;(client as unknown as { api: (p: string, o?: RequestInit) => Promise<unknown> }).api = async (
      p,
      o,
    ) => {
      if (p === '/api/conversations') {
        if (o?.method === 'POST') {
          started.resolve(String(o.body))
          return page.promise
        }
        return ++reads === 1 ? { conversations: [], seq: 10 } : { conversations: [keep], seq: 13 }
      }
      if (p.includes('/queue')) return { commands: [], goal: null, queue: [] }
      return { messages: [], runs: [], steps: [], todos: [], workflowStarts: [], earlierTurns: [] }
    }
    try {
      setWorkspace(WS_A)
      const auto = mode === '补建'
      setState({
        conversations: (auto ? [] : [keep]) as never,
        activeConversation: auto ? null : keep.id,
      })
      const creating = auto ? loadConversations() : newConversation()
      expect(JSON.parse(await started.promise)).toEqual(auto ? { ifEmpty: true } : {})
      applyEvent({
        seq: 11,
        at: 0,
        event: { type: 'conversation.created', conversation: archived },
      } as never)
      applyEvent({
        seq: 12,
        at: 0,
        event: {
          type: 'conversation.archived',
          workspaceId: WS_A.id,
          conversationIds: [archived.id],
        },
      } as never)
      page.resolve({ conversation: archived })
      await creating
      expect(state.conversations.map((c) => String(c.id))).toEqual([keep.id])
      expect(state.activeConversation).toBe(keep.id)
      expect(reads).toBe(auto ? 2 : 0)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
      setState({ activeConversation: null, conversations: [] })
    }
  })

  test('新建会话响应不能写入已切换的项目', async () => {
    const { newConversation } = await import('./store/actions.ts')
    const before = client.api
    const page = Promise.withResolvers<{ conversation: ReturnType<typeof conv> }>()
    ;(client as unknown as { api: () => Promise<unknown> }).api = () => page.promise
    try {
      setWorkspace(WS_A)
      const creating = newConversation()
      setWorkspace(WS_B)
      setState({ conversations: [], activeConversation: 'cv_other_project' })
      page.resolve({ conversation: conv('cv_created_in_a') })
      await creating
      expect(state.activeConversation).toBe('cv_other_project')
      expect(state.conversations).toHaveLength(0)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
      setWorkspace(WS_A)
    }
  })

  test('记录中的会话仍在列表中时选中它，否则选第一条', async () => {
    let list = [conv('cv_r1'), conv('cv_r2')]
    const before = client.api
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p) => {
      if (p.startsWith('/api/conversations?') || p === '/api/conversations') {
        return { conversations: list }
      }
      if (p.includes('/queue')) return { commands: [], goal: null, queue: [] }
      return {
        messages: [],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
      }
    }
    try {
      setWorkspace(WS_A)
      await selectConversation('cv_r2')
      flushSession()
      // 刷新后内存中没有当前会话。
      setState({ activeConversation: null })
      await loadConversations()
      expect(state.activeConversation).toBe('cv_r2')

      list = [conv('cv_r1')]
      setState({ activeConversation: null })
      await loadConversations()
      expect(state.activeConversation).toBe('cv_r1')
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
      setState({ activeConversation: null })
    }
  })
})

/**
 * `ApiError` 的消息是界面直接显示的原因。原始失败形状：消息写成「状态码 路径: 响应体」，
 * 新建项目与拉取模型等处显示「409 /api/workspaces: {"error":…}」整段原文。
 */
describe('接口错误的消息是服务端说明的原因', () => {
  const err = async (body: unknown) => {
    const { ApiError } = await import('./client.ts')
    return new ApiError(422, '/api/config', typeof body === 'string' ? body : JSON.stringify(body))
  }

  test('提取 problems 数组，逐条列出不合格项', async () => {
    const e = await err({ error: 'invalid', problems: ['缺 model', '缺 baseUrl'] })
    expect(e.message).toBe('缺 model；缺 baseUrl')
    expect(e.status).toBe(422)
  })

  test('没有 problems 时使用 message，再其次使用 error', async () => {
    expect((await err({ error: 'not found', message: '档案不存在' })).message).toBe('档案不存在')
    expect((await err({ error: '已存在同名项目：probe' })).message).toBe('已存在同名项目：probe')
  })

  test('problems 优先于 message', async () => {
    expect((await err({ problems: ['甲'], message: '乙' })).message).toBe('甲')
  })

  test('空的 problems 数组视为不存在，继续读取 message', async () => {
    expect((await err({ problems: [], message: '乙' })).message).toBe('乙')
  })

  test('正文不是 JSON 时取正文，不带状态码与路径；正文为空时写明状态码', async () => {
    expect((await err('服务暂不可用')).message).toBe('服务暂不可用')
    expect((await err('{"problems":["缺 mod')).message).toBe('{"problems":["缺 mod')
    expect((await err('')).message).toBe('请求失败（422）')
  })

  test('非 JSON 的错误原样返回', () => {
    expect(explainApiError(new Error('fetch failed'), '保存失败')).toBe('fetch failed')
  })

  test('抛出值不是 Error 时也能正常处理', () => {
    expect(explainApiError('炸了', '保存失败')).toBe('炸了')
  })

  test('仅在消息为空时使用默认文案', () => {
    expect(explainApiError(new Error(''), '保存失败')).toBe('保存失败')
  })

  test('没有收到响应时转为状态 0 的接口错误，不显示浏览器原文；中止请求原样抛出', async () => {
    const { ApiError } = await import('./client.ts')
    const original = globalThis.fetch
    try {
      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch')
      }) as unknown as typeof fetch
      const e = await client.api('/api/personalization').catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ApiError)
      expect((e as InstanceType<typeof ApiError>).status).toBe(0)
      expect((e as Error).message).toBe('未收到服务响应')
      expect(explainApiError(e, '保存失败')).toBe('保存失败')
      const raw = await client.raw('/api/files/raw').catch((x: unknown) => x)
      expect((raw as Error).message).toBe('未收到服务响应')

      globalThis.fetch = (async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as unknown as typeof fetch
      const aborted = await client.api('/api/personalization').catch((x: unknown) => x)
      expect((aborted as Error).name).toBe('AbortError')
    } finally {
      globalThis.fetch = original
    }
  })
})

/**
 * 事件的会话归属校验（`store/connection.ts` 的 `applyEvent`）。
 *
 * 本组锁定的症状：切换会话后显示的正文属于上一条会话，偶尔还会无响应。
 * 根因不在切换逻辑中：服务端的订阅过滤无法覆盖 `subscribe` 指令的往返时间窗口，
 * 该窗口必然存在，因此接收端必须自行判定一次。
 *
 * 断言采用原始失败形状：输入一条其他会话的事件，检查当前会话的投影是否被污染。
 */
describe('事件按会话归属过滤', () => {
  const reset = (activeConversation: string | null) => {
    setWorkspace(WS_A)
    setState({ activeConversation, conversations: [], busyConversations: [], todos: [] })
    if (activeConversation) freshView(activeConversation)
  }

  const deltaFrame = (conversationId: string | undefined, delta: string) =>
    ({
      seq: 1,
      at: 0,
      ...(conversationId ? { conversationId } : {}),
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_1', delta },
    }) as never

  test('其他会话的正文不写入当前 transcript：对应症状「切了还是上一条」', () => {
    reset('cv_now')
    applyEvent(deltaFrame('cv_other', '别人的话'))
    expect(transcript()).toHaveLength(0)
  })

  test('其他会话的回执和清空快照不替换当前输入框的跟进队列', () => {
    reset('cv_now')
    const queue = [{ id: 'q_current', content: '当前会话的跟进', steer: false }]
    const snapshot = (conversationId: string, items: typeof queue) =>
      applyEvent({
        seq: 1,
        at: 0,
        conversationId,
        event: { type: 'queue.changed', conversationId, queue: items },
      } as never)

    snapshot('cv_now', queue)
    expect(state.followUps).toEqual(queue)
    openConversationTab('cv_child_queue', '子 agent')
    syncViews()
    try {
      for (const id of ['cv_other', 'cv_child_queue']) {
        snapshot(id, [{ id: 'q_other', content: '[workflow 回执] 已返回', steer: true }])
        snapshot(id, [])
        expect(state.followUps).toEqual(queue)
      }
      setState({ activeConversation: null, followUps: [] })
      syncViews()
      snapshot('cv_child_queue', queue)
      expect(state.followUps).toEqual([])
    } finally {
      closePanelTab('conversation-cv_child_queue')
      syncViews()
    }
  })

  test('切换会话立即移除旧回执，历史加载期间新输入框不保留旧队列', async () => {
    reset('cv_queue_a')
    const receipt = {
      id: 'q_receipt',
      content: '[workflow 回执] 检查点 校对结果汇总 的上游已经全部返回',
      steer: true,
      origin: 'workflow' as const,
    }
    setState('followUps', [receipt])
    const apiBefore = client.api
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    ;(client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
      await pending
      if (path.includes('/history')) {
        return {
          messages: [],
          runs: [],
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      if (path.includes('/context')) return { context: null }
      if (path.includes('/queue'))
        return { commands: [], goal: null, queue: path.includes('/cv_queue_a/') ? [receipt] : [] }
      throw new Error(`未预期请求：${path}`)
    }
    const loading = selectConversation('cv_queue_b')
    try {
      expect(state.activeConversation).toBe('cv_queue_b')
      expect(state.followUps).toEqual([])
      release()
      await loading
      expect(state.followUps).toEqual([])
      await selectConversation('cv_queue_a')
      expect(state.followUps).toEqual([receipt])
    } finally {
      release()
      await loading
      client.api = apiBefore
      setState('followUps', [])
    }
  })

  /**
   * 右侧打开的子会话页同时接收事件。
   *
   * 原始失败形状：子 agent 运行时该页没有任何内容，其帧因不属于当前会话被整帧丢弃。
   * 该页打开时，帧必须写入该页自己的投影，且不得写入当前会话的投影。
   *
   * 使用真实路径：打开页 → `syncViews` 建表并上报订阅。直接用 `openView` 建的表会在
   * 下一次 `syncViews` 时被撤销，因为没有任何页打开它。
   */
  test('子会话页打开时，其帧写入该页自己的投影', () => {
    reset('cv_now')
    openConversationTab('cv_child', '子 agent')
    syncViews()
    applyEvent(deltaFrame('cv_child', '子 agent 在写的话'))
    applyEvent({
      seq: 3,
      at: 0,
      conversationId: 'cv_child',
      event: {
        type: 'todos',
        runId: 'run_1',
        todos: [{ id: 'todo_1', content: '子任务自己的清单', status: 'in_progress' }],
      },
    } as never)
    applyEvent({
      seq: 4,
      at: 0,
      conversationId: 'cv_child',
      event: {
        type: 'usage',
        runId: 'run_1',
        usage: {
          inputTokens: 12,
          outputTokens: 3,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          cost: 0,
          currency: 'USD',
          turns: [],
        },
      },
    } as never)
    applyEvent({
      seq: 5,
      at: 0,
      conversationId: 'cv_child',
      event: {
        type: 'run.retrying',
        runId: 'run_1',
        requestId: 'pr_child',
        attempt: 2,
        max: 5,
        backoffMs: 2000,
        at: 1000,
      },
    } as never)

    expect(
      viewOf('cv_child')
        .transcript.map((t) => t.text)
        .join(''),
    ).toContain('子 agent 在写的话')
    // 当前会话的投影不得增加任何内容。
    expect(transcript()).toHaveLength(0)
    expect(state.todos).toHaveLength(0)
    expect(viewOf('cv_child').usage?.inputTokens).toBe(12)
    expect(viewOf('cv_child').request).toMatchObject({ attempt: 2, max: 5, phase: 'backoff' })
    expect(view().usage).toBe(null)
    expect(view().request).toBe(null)
    closePanelTab('conversation-cv_child')
    syncViews()
  })

  test('新派发的单个子 agent 只在卡片的规范字段中保存子会话 id', () => {
    reset('cv_parent')
    applyEvent({
      seq: 1,
      at: 0,
      conversationId: 'cv_parent',
      event: {
        type: 'tool.started',
        runId: 'run_parent',
        stepId: 'st_delegate',
        toolName: 'subagent',
        args: { agent: 'glm-racer', task: '复验' },
        action: {
          kind: 'run',
          head: '任务派发',
          verb: '运行',
          object: 'glm-racer',
          target: 'glm-racer',
        },
      },
    } as never)
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_parent',
      event: {
        type: 'team.member',
        runId: 'run_parent',
        stepId: 'st_delegate',
        nodeId: 'child',
        state: { phase: 'working', label: 'GLM 赛车开发者', subagentId: 'cv_child_live' },
      },
    } as never)

    const card = transcript().find((item) => item.id === 'st_delegate')
    expect(card?.nodes?.child).toEqual({
      phase: 'working',
      label: 'GLM 赛车开发者',
      subagentId: 'cv_child_live' as never,
    })
  })

  test('子会话历史中的待办不另建顶部投影，也不写入父会话清单', async () => {
    reset('cv_now')
    openConversationTab('cv_child_done', '已完成的子 agent')
    syncViews()
    const apiBefore = client.api
    ;(client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
      if (!path.includes('/cv_child_done/history')) throw new Error(`未预期请求：${path}`)
      return {
        messages: [],
        runs: [],
        steps: [],
        todos: [{ id: 'todo_1', content: '已经做完', status: 'completed' }],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: NO_LIVE,
      }
    }

    try {
      await loadConversationView('cv_child_done')
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }

    expect('todos' in viewOf('cv_child_done')).toBe(false)
    expect(state.todos).toHaveLength(0)
    closePanelTab('conversation-cv_child_done')
    syncViews()
  })

  /** 子会话页只在显示期间订阅。原始失败形状：看过的子会话页切走后仍逐事件写入投影，主会话卡顿。 */
  test('子会话页切到别的页后不再接收事件，正文仍挂载时保持订阅，切回时重新建表', () => {
    reset('cv_now')
    openConversationTab('cv_child', '子 agent')
    syncViews()
    try {
      expect(state.views.cv_child).toBeDefined()
      setSidePanel('files')
      syncViews()
      expect(state.views.cv_child).toBeUndefined()
      applyEvent(deltaFrame('cv_child', '隐藏期间的话'))
      expect(viewOf('cv_child').transcript).toHaveLength(0)
      expect(transcript()).toHaveLength(0)

      // 切到固定页时新页就绪之前仍显示原页：正文挂载期间不撤表。
      const release = holdConversationView('cv_child')
      syncViews()
      expect(state.views.cv_child).toBeDefined()
      release()
      syncViews()
      expect(state.views.cv_child).toBeUndefined()

      openConversationTab('cv_child', '子 agent')
      syncViews()
      expect(state.views.cv_child).toBeDefined()
    } finally {
      closePanelTab('conversation-cv_child')
      syncViews()
    }
  })

  /** 子会话页关闭后到达的帧没有写入目标，整帧丢弃，不得写入当前会话。 */
  test('子会话页关闭后，其帧不再写入任何投影', () => {
    reset('cv_now')
    openConversationTab('cv_child', '子 agent')
    syncViews()
    closePanelTab('conversation-cv_child')
    syncViews()
    applyEvent(deltaFrame('cv_child', '关掉之后又来的话'))
    applyEvent({
      seq: 3,
      at: 0,
      conversationId: 'cv_child',
      event: { type: 'todos', runId: 'run_1', todos: [] },
    } as never)
    expect(transcript()).toHaveLength(0)
    expect(viewOf('cv_child').transcript).toHaveLength(0)
  })

  test('当前会话的正文正常写入', () => {
    reset('cv_now')
    applyEvent(deltaFrame('cv_now', '我的话'))
    // 正文经由匀速呈现，断言前先清空一次缓冲：flush 由下一条非 delta 事件触发。
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'todos', runId: 'run_1', todos: [] },
    } as never)
    expect(
      transcript()
        .map((t) => t.text)
        .join(''),
    ).toContain('我的话')
  })

  /**
   * `git.state` 由服务端在握手、切换项目、`.git/HEAD` 变化时广播。它不写入 transcript，
   * 无需清空正文缓冲；清空的结果是正文匀速输出一段后，在该事件到达时把积压的数十个字
   * 一次性输出。
   */
  test('git 轮询不清空正文缓冲', () => {
    reset('cv_now')
    applyEvent(deltaFrame('cv_now', '正在写的一段话'))
    applyEvent({
      seq: 2,
      at: 0,
      event: { type: 'git.state', workspaceId: 'ws_1', branch: 'master' },
    } as never)
    expect(transcript()).toHaveLength(0)

    // 需要写入 transcript 的事件仍须先清空缓冲，否则读数条会插在正文中间。
    applyEvent({
      seq: 3,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'todos', runId: 'run_1', todos: [] },
    } as never)
    expect(
      transcript()
        .map((t) => t.text)
        .join(''),
    ).toContain('正在写的一段话')
  })

  /**
   * 外部 CLI 节点的输出经合帧器写入所属图卡的节点上，不改动 transcript 末项。正文输出期间到达时，
   * 清空缓冲会把积压的正文一次性输出，并使 CLI 输出的合帧失效。
   */
  test('CLI 节点输出不清空正文缓冲', () => {
    reset('cv_now')
    applyEvent(deltaFrame('cv_now', '正在写的一段话'))
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'team.output', runId: 'run_1', stepId: 'st_team', nodeId: 'n1', delta: 'x' },
    } as never)
    expect(transcript()).toHaveLength(0)
  })

  /**
   * 处理器收到的会话没有视图时整条不写入。按路径写入（`setState('views', cid, 键, 值)`）在中间键不存在时
   * 抛出 TypeError，该事件的处理随之中断；`events/` 下处理器的约定是先读取视图，视图不存在时整条不写入。
   */
  test('会话没有视图时，用量与工具开始事件的处理器不写入也不抛出', async () => {
    const { EVENT_HANDLERS } = await import('./store/events/table.ts')
    const usage = EVENT_HANDLERS.usage
    const started = EVENT_HANDLERS['tool.started']
    if (!('conversation' in usage) || !('conversation' in started))
      throw new Error('处理器形状不符')
    expect(state.views.cv_viewless).toBeUndefined()
    expect(() =>
      usage.conversation?.(
        { type: 'usage', runId: 'run_1', usage: {} } as never,
        'cv_viewless',
        5,
        0,
      ),
    ).not.toThrow()
    expect(() =>
      started.conversation?.(
        {
          type: 'tool.started',
          runId: 'run_1',
          stepId: 'st_tool',
          toolName: 'read_file',
          action: 'read',
          args: {},
        } as never,
        'cv_viewless',
        6,
        0,
      ),
    ).not.toThrow()
    expect(state.views.cv_viewless).toBeUndefined()
  })

  test('没有归属的事件属于工作区级事件，正常处理', () => {
    reset('cv_now')
    applyEvent({
      seq: 3,
      at: 0,
      event: {
        type: 'run.error',
        runId: 'run_1',
        code: 'internal_error',
        message: '工作区级错误',
      },
    } as never)
    expect(view().error?.message).toBe('工作区级错误')
  })

  test('其他会话的 run.started 不写入当前会话的 run 投影', () => {
    reset('cv_now')
    setState({ lastRunId: null })
    applyEvent({
      seq: 4,
      at: 0,
      conversationId: 'cv_other',
      event: {
        type: 'run.started',
        runId: 'run_x',
        conversationId: 'cv_other',
        model: 'm',
        userMessageId: null,
        startedAt: 0,
      },
    } as never)
    expect(state.lastRunId).toBe(null)
    // 运行时刻与账本重新获取标识必须保持会话归属。
    expect(view().runStartedAt).toBe(null)
  })

  /*
   * 服务端自行发起的轮次（目标自动继续、定时触发、跟进消息自动发送）没有客户端的
   * 乐观插入，用户消息只能取自 `run.started` 携带的正文。
   *
   * 真机上的失败形状：排队的消息执行完毕后自动开始下一轮，账本中有该消息，
   * 也有模型的回答，唯独用户消息不在界面上，刷新一次后才出现。
   */
  const runStarted = (
    conversationId: string,
    userMessageId: string | null,
    userMessage: { content: string } | null,
    clientRequestId?: string,
  ) =>
    ({
      seq: 9,
      at: 0,
      conversationId,
      event: {
        type: 'run.started',
        runId: 'run_f',
        conversationId,
        clientRequestId,
        model: 'm',
        userMessageId,
        startedAt: 0,
        userMessage,
      },
    }) as never

  test('服务端自行发起的轮次，用户消息由 run.started 补充', () => {
    reset('cv_now')
    applyEvent(runStarted('cv_now', 'ms_1', { content: '排着的那一句' }))
    expect(transcript().map((i) => [i.kind, i.text, i.id])).toEqual([
      ['user', '排着的那一句', 'ms_1'],
    ])
  })

  test('按回车发送的消息不因此重复，且 id 替换为账本中的实际值', () => {
    reset('cv_now')
    setState('views', 'cv_now', 'transcript', [{ id: 'local_1', kind: 'user', text: '我打的那句' }])
    applyEvent(runStarted('cv_now', 'ms_2', { content: '我打的那句' }, '1'))
    expect(transcript()).toHaveLength(1)
    // id 对齐后，实时投影的条目与刷新后从账本投影的条目使用同一个键。
    expect(transcript()[0]?.id).toBe('ms_2')
  })

  /*
   * 原始失败形状：定时任务每次发送同一句 prompt，第二轮的 `run.started` 认领了上一轮
   * 已落库的气泡，界面上缺少本轮的用户消息。只与 `local_` 前缀的条目对齐即可避免。
   */
  /*
   * 原始失败形状：一轮结束时排队消息被发出，卡片随 `queue.changed` 消失，而气泡要等
   * `run.started` 才出现；两者之间隔着服务端的准备阶段，输入框变矮使正文先下移，气泡出现后再上移，
   * 这段时间内该消息在界面上不存在。
   */
  test('排队消息发出时，卡片与会话流条目在同一次处理中交接，run.started 只对齐 id', () => {
    reset('cv_now')
    const user = { id: 'req_q', content: '跑完再说这句', steer: false }
    const receipt = {
      id: 'req_r',
      content: '[workflow 回执] 已返回',
      steer: false,
      origin: 'workflow' as const,
    }
    setState('followUps', [user, receipt])
    const queueChanged = (queue: unknown[], started?: unknown) =>
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: 'cv_now',
        event: {
          type: 'queue.changed',
          conversationId: 'cv_now',
          queue,
          ...(started ? { started } : {}),
        },
      } as never)

    queueChanged([receipt], user)
    expect(state.followUps).toEqual([receipt])
    expect(transcript().map((i) => [i.kind, i.text, i.id])).toEqual([
      ['user', '跑完再说这句', 'local_req_q'],
    ])
    expect(view().runStartedAt).not.toBeNull()
    applyEvent(runStarted('cv_now', 'ms_q', { content: '跑完再说这句' }, user.id))
    expect(transcript().map((i) => [i.kind, i.id])).toEqual([['user', 'ms_q']])

    // 回执发起的一轮同样交接，形态为回执条目。
    queueChanged([], receipt)
    expect(state.followUps).toEqual([])
    applyEvent(
      runStarted(
        'cv_now',
        'ms_r',
        { content: receipt.content, origin: 'workflow' } as never,
        receipt.id,
      ),
    )
    expect(transcript().map((i) => [i.kind, i.id, i.origin])).toEqual([
      ['user', 'ms_q', undefined],
      ['receipt', 'ms_r', 'workflow'],
    ])
  })

  /*
   * 发出前收到停止时，服务端把该条放回队首；按下发送时服务端已排入队列。两种情况下快照中都有该 id，
   * 它只显示为卡片，会话流中乐观插入的同一条移除。
   */
  test('快照中仍在队列的消息移出会话流，只显示为卡片', () => {
    reset('cv_now')
    const item = { id: 'req_back', content: '放回队首的一句', steer: false }
    setState('views', 'cv_now', 'transcript', [
      { id: 'ms_0', kind: 'user', text: '上一句' },
      { id: 'local_req_back', kind: 'user', text: '放回队首的一句' },
    ])
    applyEvent({
      seq: 1,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'queue.changed', conversationId: 'cv_now', queue: [item] },
    } as never)
    expect(state.followUps).toEqual([item])
    expect(transcript().map((i) => i.id)).toEqual(['ms_0'])
    setState('followUps', [])
  })

  test('同一会话连续两次相同正文的 run.started 生成两条用户气泡', () => {
    reset('cv_now')
    applyEvent(runStarted('cv_now', 'ms_1', { content: '检查一次群消息' }))
    applyEvent(runStarted('cv_now', 'ms_2', { content: '检查一次群消息' }))
    expect(transcript().map((i) => [i.kind, i.text, i.id])).toEqual([
      ['user', '检查一次群消息', 'ms_1'],
      ['user', '检查一次群消息', 'ms_2'],
    ])
  })

  /**
   * 忙闲状态相反：它是工作区级事件，其他会话的忙闲必须接收，左栏需要为列表中
   * 每一条会话显示状态。原始失败形状：只有打开的会话显示执行中，其他会话执行时左栏没有显示。
   */
  test('其他会话的忙闲状态正常接收，左栏据此标记对应行', () => {
    reset('cv_now')
    applyEvent({
      seq: 5,
      at: 0,
      event: { type: 'conversation.busy', conversationId: 'cv_other', busy: true },
    } as never)
    expect(state.busyConversations).toEqual(['cv_other'])
    // 当前会话未在运行，输入框不得变为停止按钮。
    expect(isRunning()).toBe(false)

    applyEvent({
      seq: 6,
      at: 0,
      event: { type: 'conversation.busy', conversationId: 'cv_other', busy: false },
    } as never)
    expect(state.busyConversations).toEqual([])
  })

  /**
   * 开始前被拒绝的一轮如何结束。服务端在 run 建立之前拒绝时不发送 `run.finished`
   * （约定写在 `RunErrorEvent` 上），终态只有 `conversation.busy: false`。
   *
   * 原始失败形状：按下回车时客户端乐观置为忙，若只依据 `run.finished` 清除，
   * 忙状态永远不会清除，输入框停留在停止按钮。
   */
  test('未配置 key 被拒绝时，run.error 不清除忙状态，由随后的忙闲事件清除', () => {
    reset('cv_now')
    // 按下回车时的乐观置忙（与 `sendMessage` 使用同一张表）。
    setState('busyConversations', ['cv_now'])
    applyEvent({
      seq: 7,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'run.error', runId: '', code: 'no_api_key', message: '未配置 API Key' },
    } as never)
    expect(view().error?.message).toBe('未配置 API Key')
    expect(isRunning()).toBe(true)

    applyEvent({
      seq: 8,
      at: 0,
      event: { type: 'conversation.busy', conversationId: 'cv_now', busy: false },
    } as never)
    expect(isRunning()).toBe(false)
  })

  /**
   * 被拒绝的指令如何结束。服务端从未将其置为忙，因此不会有任何 `conversation.busy`
   * 清除按回车时乐观设置的忙状态，冲销只能依据「该指令被拒绝」这一事实。
   *
   * 原始失败形状：应用更新期间按回车，指令被拒绝，输入框停留在停止按钮，
   * 直到重连后由握手快照重置。
   */
  const captureSend = () => {
    const sent: { type: string; clientRequestId?: string }[] = []
    const before = client.send
    client.send = (cmd) => {
      sent.push(cmd)
      return true
    }
    return {
      requestId: () => sent.find((c) => c.type === 'message.send')?.clientRequestId ?? '',
      types: () => sent.map((c) => c.type),
      restore: () => {
        ;(client as unknown as { send: typeof before }).send = before
      },
    }
  }

  const rejection = (clientRequestId?: string) =>
    ({
      type: 'command.rejected',
      command: 'message.send',
      reason: 'conflict',
      message: '应用正在更新，请稍后重试',
      ...(clientRequestId ? { clientRequestId } : {}),
    }) as never

  test('指令被拒绝时，其预先设置的忙状态恢复为闲', () => {
    reset('cv_now')
    const sent = captureSend()
    try {
      sendMessage('更新完再说')
    } finally {
      sent.restore()
    }
    expect(isRunning()).toBe(true)

    applyRejected(rejection(sent.requestId()))
    expect(isRunning()).toBe(false)
    expect(state.notice?.message).toBe('应用正在更新，请稍后重试')
  })

  /**
   * 原始失败形状：手机经 `http://192.168.x.x` 打开页面，非安全来源中没有 `crypto.randomUUID`，
   * 按回车即抛出异常，指令没有发出。
   */
  test('非安全来源中没有 crypto.randomUUID 时消息照常发出', () => {
    reset('cv_now')
    const own = Object.getOwnPropertyDescriptor(crypto, 'randomUUID')
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true })
    const sent = captureSend()
    try {
      sendMessage('在吗')
    } finally {
      sent.restore()
      if (own) Object.defineProperty(crypto, 'randomUUID', own)
      else Reflect.deleteProperty(crypto, 'randomUUID')
    }
    expect(typeof crypto.randomUUID).toBe('function')
    expect(sent.requestId()).toMatch(/^[0-9a-f]{32}$/)
  })

  /**
   * 原始失败形状：主会话的一轮已结束，只有派发的子 agent 在运行（忙态为真），
   * 输入 `/compact` 后没有发出指令，也没有任何提示。服务端此时允许压缩。
   */
  test('只有子 agent 在运行时手动压缩照常发出', () => {
    reset('cv_now')
    setState('busyConversations', ['cv_now'])
    const sent = captureSend()
    try {
      compactContext()
    } finally {
      sent.restore()
    }
    expect(sent.types()).toEqual(['conversation.compact'])
  })

  test('会话已在运行时后发的指令被拒绝，状态仍为忙', () => {
    reset('cv_now')
    // 服务端先置为忙：该忙状态不是客户端预先设置的，指令被拒绝时不得修改。
    setState('busyConversations', ['cv_now'])
    const sent = captureSend()
    try {
      sendMessage('顺带看看日志')
    } finally {
      sent.restore()
    }

    applyRejected(rejection(sent.requestId()))
    expect(isRunning()).toBe(true)
    // 不带幂等键的指令（如 `followup.steer`）被拒绝时同样不修改忙闲状态。
    applyRejected(rejection())
    expect(isRunning()).toBe(true)
  })

  /** 断线时客户端自行合成的回执使用同一冲销路径，且携带同一个幂等键。 */
  test('连接断开时按回车：消息未发出，界面不保留忙状态', () => {
    reset('cv_now')
    sendMessage('在吗')
    expect(state.notice?.reason).toBe('not_ready')
    expect(isRunning()).toBe(false)
  })

  /*
   * ── 当前请求投影：阶段、次数、退避截止点与最后内容时刻 ──
   *
   * 服务端不发送配对的「重发结束」事件（理由在 `RunRetryingEvent` 上），
   * 结束依据下一条 `run.request`。本组锁定阶段推进：不推进时，
   * 整轮执行完毕后阶段字段仍停留在「正在重连 3 / 5」。
   */
  let projectionSeq = 0
  const retryFrame = (attempt: number, backoffMs = 60_000, at = 1_000) =>
    ({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.retrying',
        runId: 'run_1',
        requestId: 'pr_fail_' + attempt,
        attempt,
        max: 5,
        reason: '连接被断开',
        backoffMs,
        at,
      },
    }) as never

  const requestFrame = (phase: 'sent' | 'headers', attempt: number, at = 2_000) =>
    ({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.request',
        runId: 'run_1',
        requestId: 'pr_send_' + attempt,
        phase,
        attempt,
        max: 5,
        at,
      },
    }) as never

  const contentFrame = (at: number, conversationId = 'cv_now') =>
    ({
      seq: ++projectionSeq,
      at: 0,
      conversationId,
      event: { type: 'tool.generating', runId: 'run_1', at },
    }) as never

  test('退避事件写入阶段、次数与截止点', () => {
    reset('cv_now')
    applyEvent(retryFrame(3))
    expect(viewOf('cv_now').request).toMatchObject({
      requestId: 'pr_fail_3',
      attempt: 3,
      max: 5,
      phase: 'backoff',
      backoffUntil: 61_000,
      retryReason: '连接被断开',
    })
  })

  test('按 AgentLoop 给出的 step id 把失败尝试的思考标注为已中断，已完成的思考不受影响', () => {
    reset('cv_now')
    applyEvent({
      seq: 1,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'thinking.delta',
        runId: 'run_1',
        stepId: 'st_done',
        delta: '前一轮思考',
        at: 1,
      },
    } as never)
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'thinking.delta',
        runId: 'run_1',
        stepId: 'st_failed',
        delta: '失败尝试的部分思考',
        at: 2,
      },
    } as never)
    applyEvent({
      seq: 3,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'thinking.interrupted', runId: 'run_1', stepIds: ['st_failed'] },
    } as never)

    expect(
      viewOf('cv_now')
        .transcript.filter((item) => item.kind === 'thinking')
        .map((item) => [item.id, item.text, item.interrupted ?? false]),
    ).toEqual([
      ['st_done', '前一轮思考', false],
      ['st_failed', '失败尝试的部分思考', true],
    ])
  })

  /** 请求发出只结束等待：清除截止点、保留次数，界面因此从「等待重试」变为「正在重连 N / M」。 */
  test('下一次请求发出时结束退避，次数保留到该次请求', () => {
    reset('cv_now')
    applyEvent(retryFrame(2))
    applyEvent(requestFrame('sent', 2))
    expect(viewOf('cv_now').request).toMatchObject({
      phase: 'sent',
      attempt: 2,
      max: 5,
      backoffUntil: null,
      sentAt: 2_000,
      retryReason: '连接被断开',
    })
    applyEvent(requestFrame('headers', 2, 2_400))
    expect(viewOf('cv_now').request).toMatchObject({
      phase: 'headers',
      headersAt: 2_400,
      retryReason: '连接被断开',
    })
    applyEvent(requestFrame('sent', 0, 4_000))
    expect(viewOf('cv_now').request?.retryReason).toBeNull()
  })

  test('工具参数进度推进内容时刻，不提前创建工具步骤', () => {
    discardPace()
    reset('cv_now')
    applyEvent(requestFrame('sent', 0))
    applyEvent(contentFrame(3_000))
    expect(viewOf('cv_now').generatingToolCall).toBe(true)
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'content', lastContentAt: 3_000 })
    expect(viewOf('cv_now').transcript).toHaveLength(0)

    applyEvent(retryFrame(2))
    expect(viewOf('cv_now').generatingToolCall).toBe(false)
    applyEvent(contentFrame(4_000))
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'run.finished', runId: 'run_1', stopReason: 'user_interrupt', usage: null },
    } as never)
    expect(viewOf('cv_now').generatingToolCall).toBe(false)
    expect(viewOf('cv_now').request).toBe(null)
  })

  test('子会话参数进度不改变主会话的阶段或内容时刻', () => {
    reset('cv_now')
    openConversationTab('cv_child_progress', '子会话')
    syncViews()
    applyEvent(requestFrame('sent', 0))
    applyEvent(contentFrame(5_000, 'cv_child_progress'))
    expect(viewOf('cv_child_progress').generatingToolCall).toBe(true)
    expect(viewOf('cv_now').generatingToolCall).toBe(false)
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'sent', lastContentAt: null })
    closePanelTab('conversation-cv_child_progress')
    syncViews()
  })

  /** 服务端不为心跳与空增量发送内容事件，因此界面不修改任何字段。 */
  test('工作区级事件不推进阶段：后台的文件改动不得清除当前阶段文字', () => {
    reset('cv_now')
    applyEvent(retryFrame(2))
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      event: { type: 'git.state', workspaceId: 'ws_1', branch: 'master' },
    } as never)
    expect(viewOf('cv_now').request).toMatchObject({ attempt: 2, phase: 'backoff' })
  })

  test('额度用尽导致整轮报错时清空投影', () => {
    reset('cv_now')
    applyEvent(retryFrame(5))
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.error',
        runId: 'run_1',
        code: 'network_error',
        message: '连接被断开，已重发 5 次',
      },
    } as never)
    expect(viewOf('cv_now').request).toBe(null)
  })

  /**
   * 旧请求迟到的内容事件不得使新请求的阶段回退。序号小于投影上的序号时丢弃，
   * 该规则同时拦截「旧快照晚于新事件返回」的情况。
   */
  test('序号更小的迟到事件不能使已推进的阶段回退', () => {
    reset('cv_now')
    const late = contentFrame(6_000)
    applyEvent(requestFrame('sent', 1))
    applyEvent(late)
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'sent', lastContentAt: null })
  })

  /**
   * 一轮结束后到达的工作区级事件与 `goal` 不属于任何一次请求，不得凭空生成阶段。
   * `run.started` 同样不生成：阶段只由 `run.request` 写入，它表示请求已实际发出。
   */
  test('结束后到达的工作区级事件、goal 与 run.started 均不生成请求阶段', () => {
    reset('cv_now')
    applyEvent(requestFrame('sent', 0))
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'run.finished', runId: 'run_1', stopReason: 'end_turn', usage: null },
    } as never)
    expect(viewOf('cv_now').request).toBe(null)
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      event: { type: 'git.state', workspaceId: 'ws_1', branch: 'master' },
    } as never)
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'goal', goal: null },
    } as never)
    applyEvent({
      seq: ++projectionSeq,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.started',
        runId: 'run_2',
        conversationId: 'cv_now',
        model: 'm',
        userMessageId: null,
        startedAt: 0,
      },
    } as never)
    expect(viewOf('cv_now').request).toBe(null)
    applyEvent(requestFrame('sent', 0, 7_000))
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'sent', sentAt: 7_000 })
  })

  /**
   * 另一方面：`conversation.updated` 修改的是左栏列表，不是 transcript，
   * 对后台会话同样有意义。一律按当前会话丢弃时，后台会话的标题会一直停留在「新对话」。
   */
  test('当前会话快速切换接口或型号，只写入最后一条路线的面板且不覆盖实时读数', async () => {
    reset('cv_now')
    setState('conversations', [{ id: 'cv_now', provider: 'a', model: 'm' } as never])
    const original = client.api
    const reads: ((total: number) => void)[] = []
    client.api = <T>(path: string) =>
      new Promise<T>((resolve) => {
        expect(path).toBe('/api/conversations/cv_now/context')
        reads.push((total) =>
          resolve({
            context: {
              total,
              limit: 200_000,
              percent: 1,
              source: 'estimated',
              compactAt: 160_000,
              breakdown: {},
              omitted: {},
            },
          } as T),
        )
      })
    const change = (provider: string, model: string, seq: number) =>
      applyEvent({
        seq,
        at: 0,
        conversationId: 'cv_now',
        event: {
          type: 'conversation.updated',
          conversationId: 'cv_now',
          provider,
          model,
          title: '标题',
        },
      } as never)
    try {
      change('a', 'm', 1)
      expect(reads).toHaveLength(0)
      change('b', 'm', 2)
      change('a', 'm', 3)
      expect(reads).toHaveLength(2)
      reads[0]!(999)
      await Promise.resolve()
      expect(state.context).toBeNull()
      reads[1]!(4000)
      await Promise.resolve()
      expect(state.context?.tokens).toBe(4000)
      change('a', 'n', 4)
      setState('context', { tokens: 8000, source: 'actual' } as never)
      reads[2]!(5000)
      await Promise.resolve()
      expect(state.context?.tokens).toBe(8000)
      change('b', 'n', 5)
      setState('activeConversation', 'cv_other')
      reads[3]!(6000)
      await Promise.resolve()
      expect(state.context).toBeNull()
    } finally {
      client.api = original
    }
  })

  test('后台会话的属性变更仍写入列表', () => {
    reset('cv_now')
    setState('conversations', [
      { id: 'cv_now', title: '当前', model: 'a', effort: null } as never,
      { id: 'cv_other', title: '新对话', model: 'a', effort: null } as never,
    ])
    applyEvent({
      seq: 5,
      at: 0,
      conversationId: 'cv_other',
      event: {
        type: 'conversation.updated',
        conversationId: 'cv_other',
        model: 'b',
        effort: null,
        title: '改过的标题',
      },
    } as never)
    expect(state.conversations.find((c) => c.id === 'cv_other')?.title).toBe('改过的标题')
    expect(state.conversations.find((c) => c.id === 'cv_now')?.title).toBe('当前')
  })

  /*
   * 服务端自行创建的会话（定时任务认领）须立即出现在左栏。它是工作区级事件：
   * 信封不带归属，按归属路由会被整帧丢弃，而列表中原本没有该会话。
   */
  const created = (id: string, workspaceId: string) =>
    ({
      seq: 7,
      at: 0,
      event: {
        type: 'conversation.created',
        conversation: {
          id,
          workspaceId,
          title: '定时任务',
          provider: 'p',
          model: 'm',
          cacheGeneration: 0,
          source: null,
          sourceRef: null,
          externalSession: null,
          parentConversationId: null,
          createdAt: 1,
          updatedAt: 1,
        },
      },
    }) as never

  test('本项目新建的会话插入列表顶部', () => {
    reset('cv_now')
    setState('conversations', [{ id: 'cv_now', title: '当前', model: 'a' } as never])
    applyEvent(created('cv_made', WS_A.id))
    expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_made', 'cv_now'])
  })

  test('其他项目新建的会话不进入本列表', () => {
    reset('cv_now')
    setState('conversations', [{ id: 'cv_now', title: '当前', model: 'a' } as never])
    applyEvent(created('cv_elsewhere', WS_B.id))
    expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_now'])
  })

  test('同一会话重复到达时不重复插入', () => {
    reset('cv_now')
    setState('conversations', [])
    applyEvent(created('cv_made', WS_A.id))
    applyEvent(created('cv_made', WS_A.id))
    expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_made'])
  })
})

/**
 * 运行面板的重新获取判据（`store/state.ts` 的 `ledgerRevision`）。
 *
 * 原始失败形状：一轮运行了十分钟，运行面板上的步数、金额、逐请求表停留在开始执行时：
 * 判据只包含会话与忙闲，而账本每写入一步、每次 usage 回报都在变化。
 * 因此断言的是「账本变化时修订号随之变化」，不是「重新获取了几次」。
 */
describe('账本修订号随落库更新', () => {
  const startRun = () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    applyEvent({
      seq: 1,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'run.started',
        runId: 'run_1',
        conversationId: 'cv_1',
        model: 'm',
        userMessageId: null,
        startedAt: 0,
      },
    } as never)
  }

  test('每写入一步更新一次修订号', () => {
    startRun()
    const before = ledgerRevision()
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'tool.started',
        stepId: 'st_1',
        toolName: 'read_file',
        action: { kind: 'read', target: 'a.ts' },
        args: {},
        batchId: 'b_1',
        waveIndex: 0,
      },
    } as never)
    expect(ledgerRevision()).not.toBe(before)
  })

  test('provider 每回报一次用量更新一次修订号', () => {
    startRun()
    const before = ledgerRevision()
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'usage',
        runId: 'run_1',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          cost: 0.001,
          currency: 'USD',
          turns: [{ turnIndex: 0 }],
        },
      },
    } as never)
    expect(ledgerRevision()).not.toBe(before)
  })

  /** 只有活动、没有落库的事件不得更新修订号，否则重新获取的频率会升至 token 频率。 */
  test('当前请求的内容时刻变化时不更新修订号', () => {
    startRun()
    const before = ledgerRevision()
    setState('views', 'cv_1', 'request', {
      requestId: 'pr_rev',
      attempt: 0,
      max: 5,
      phase: 'content',
      backoffUntil: null,
      sentAt: 1,
      headersAt: 2,
      lastContentAt: 123456,
    })
    expect(ledgerRevision()).toBe(before)
  })
})

/** 文件快照统一失效；它与展示给用户的逐路径变更摘要不是同一份状态。 */
describe('文件快照失效序号', () => {
  const changed = (seq: number, path: string, additions: number, deletions: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'file.changed',
        runId: 'run_1',
        changes: [{ path, additions, deletions, changeType: 'modified' }],
      },
    } as never)

  test('每条事件推进一次，同一文件的连续修改也不遗漏', () => {
    setState({ activeConversation: 'cv_1', fileChanges: [], fileVersion: 0, lastRunId: 'run_1' })
    changed(1, 'src/main.ts', 3, 1)
    expect(state.fileVersion).toBe(1)
    changed(2, 'src/main.ts', 2, 0)
    expect(state.fileChanges.length).toBe(2)
    expect(state.fileVersion).toBe(2)
  })

  test('其他轮次的写入（后台命令结束时追加）推进序号，不进入「本轮改动」', () => {
    setState({ activeConversation: 'cv_1', fileChanges: [], fileVersion: 0, lastRunId: 'run_2' })
    changed(4, 'late/a.txt', 2, 0)
    expect(state.fileVersion).toBe(1)
    expect(state.fileChanges.length).toBe(0)
  })

  test('画布服务写入磁盘时的空 changes 只推进序号，不进入「本轮改动」', () => {
    setState({ activeConversation: 'cv_1', fileChanges: [], fileVersion: 0 })
    applyEvent({
      seq: 3,
      at: 0,
      event: { type: 'file.changed', runId: null, changes: [] },
    } as never)
    expect(state.fileVersion).toBe(1)
    expect(state.fileChanges.length).toBe(0)
  })
})

describe('画布运行事件', () => {
  const run = (seq: number, workspaceId: string) =>
    applyEvent({
      seq,
      at: 0,
      event: {
        type: 'canvas.run',
        workspaceId,
        path: 'a.canvas.json',
        nodeId: 'n1',
        state: 'done',
      },
    } as never)

  test('保留本项目的画布路径和卡片，其他项目的事件丢弃', () => {
    setWorkspace(WS_A)
    setState({ canvasEvent: null })
    run(1, WS_A.id)
    expect(state.canvasEvent).toMatchObject({
      workspaceId: WS_A.id,
      path: 'a.canvas.json',
      nodeId: 'n1',
    })
    const first = state.canvasEvent
    run(2, WS_B.id)
    expect(state.canvasEvent).toBe(first)
  })
})

/**
 * 刷新或重连后的会话投影（`store/views/history.ts` 的 `reloadActiveConversation`）。
 *
 * 本组锁定「账本中有、界面上缺失」的一类问题。它们只出现在重新获取路径上，
 * 实时路径正常，因此刷新之前无法察觉。
 *
 * 用模拟的 `client.api` 提供账本响应体，执行真实的折叠逻辑。
 */
describe('重新获取会话：账本中的内容必须出现在界面上', () => {
  const stub = (
    steps: unknown[],
    runs: unknown[],
    workflowStarts: unknown[] = [],
    live: unknown = NO_LIVE,
  ) => {
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        return {
          messages: [
            {
              id: 'ms_1',
              conversationId: 'cv_1',
              role: 'user',
              content: '为什么动不了',
              attachments: [],
              createdAt: 1,
            },
          ],
          runs,
          steps: steps.map((step) => ({
            ...(step as Record<string, unknown>),
            runId: (runs[0] as { id?: string } | undefined)?.id ?? 'rn_1',
          })),
          todos: [],
          workflowStarts,
          earlierTurns: [],
          nextCursor: null,
          live,
        }
      }
      throw new Error('没有上下文面板')
    }
  }

  const toolStep = () => ({
    id: 'st_1',
    seq: 1,
    kind: 'tool_action',
    toolName: 'run_command',
    content: null,
    payload: {
      kind: 'tool_result',
      args: { command: 'nvidia-smi -L' },
      action: {
        kind: 'run',
        head: '命令执行',
        verb: '运行',
        object: 'nvidia-smi -L',
        target: 'nvidia-smi -L',
      },
    },
    status: 'success',
    createdAt: 2,
  })

  const interruptedRun = {
    id: 'rn_1',
    userMessageId: 'ms_1',
    createdAt: 1,
    finishedAt: 9,
    stopReason: 'user_interrupt',
    status: 'interrupted',
    usage: null,
  }

  test('切回会话只打开离开期间最新的成功目标，手动收起后不因重载或补发再次展开', async () => {
    const id = 'cv_panel_return'
    const other = 'cv_panel_foreground'
    const beforeApi = client.api
    const step = (n: number, path: string, status = 'success') => ({
      ...toolStep(),
      id: `st_panel_${n}`,
      seq: n,
      toolName: 'open_in_panel',
      status,
      payload: { kind: 'tool_result', args: { path }, outcome: { status, data: { path } } },
    })
    const steps = [step(1, '历史.png')]
    try {
      setWorkspace(WS_A)
      stub(steps, [interruptedRun])
      const api = client.api
      client.api = (async (path: string) => {
        if (path.includes('/history')) {
          const page = await api<{ steps: unknown[] }>(path)
          return path.includes(`/${id}/`) ? page : { ...page, steps: [] }
        }
        if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
        return { context: null }
      }) as typeof client.api
      await selectConversation(id)
      expect(sidePanel()).toBeNull()
      openFileInPanel('头部.jpg')
      await selectConversation(other)
      openFileInPanel('另一会话.md')
      steps.push(step(2, '中间.png'), step(3, '全身.jpg'), step(4, '失败.jpg', 'failure'))
      expect(openFile()).toBe('另一会话.md')
      await selectConversation(id)
      expect(viewOf(id).history.error).toBeNull()
      expect(openFile()).toBe('全身.jpg')
      expect(sidePanel()).toBe('files')
      closePanel()
      await selectConversation(other)
      expect(openFile()).toBe('另一会话.md')
      await selectConversation(id)
      await reloadActiveConversation()
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: id,
        event: {
          type: 'tool.finished',
          stepId: steps[2]!.id,
          status: 'success',
          outcome: steps[2]!.payload.outcome,
        },
      } as never)
      expect(sidePanel()).toBeNull()
      steps.push(step(5, '全身.jpg'))
      await reloadActiveConversation()
      expect(sidePanel()).toBe('files')
      expect(openFile()).toBe('全身.jpg')

      // 本端尚未查看的会话也可能在页面启动后收到面板请求。
      const first = 'cv_panel_first_visit'
      stub([{ ...step(6, '地图.jpg'), createdAt: Date.now() }], [interruptedRun])
      await selectConversation(first)
      expect(openFile()).toBe('地图.jpg')
      expect(sidePanel()).toBe('files')
    } finally {
      client.api = beforeApi
    }
  })

  test('切回时首次面板调用的结束事件先于工具卡到达，合并后打开画布且重载不覆盖手动选择', async () => {
    const id = 'cv_panel_loading'
    const before = client.api
    const steps: unknown[] = []
    const path = '作品/分镜.canvas.json'
    const outcome = { status: 'success', data: { path } }
    try {
      setWorkspace(WS_A)
      stub(steps, [interruptedRun])
      const api = client.api
      client.api = (async (url: string) => {
        if (url.includes('/history')) return api(url)
        if (url.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
        return { context: null }
      }) as typeof client.api
      await selectConversation(id)
      await selectConversation('cv_panel_away')
      steps.push({
        ...toolStep(),
        toolName: 'open_in_panel',
        status: 'running',
        payload: { kind: 'tool_call', args: { path } },
      })
      const opening = selectConversation(id)
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: id,
        event: { type: 'tool.finished', stepId: 'st_1', status: 'success', outcome },
      } as never)
      await opening
      expect(activePanelTab()).toBe(`canvas-${path}`)
      expect(panelTabs()).toHaveLength(1)
      steps[0] = {
        ...toolStep(),
        toolName: 'open_in_panel',
        payload: { kind: 'tool_result', args: { path }, outcome },
      }
      openFileInPanel('手动选择.md')
      await reloadActiveConversation()
      expect(sidePanel()).toBe('files')
      expect(openFile()).toBe('手动选择.md')
    } finally {
      client.api = before
    }
  })

  /** 刷新之后由 step payload 还原：实时事件只存在于连接期间。 */
  test('图片未送达的工具 step 刷新后仍带标记', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    const step = toolStep()
    const warning = {
      ...step,
      id: 'warn',
      seq: 2,
      kind: 'user',
      content: '本轮图片未发送',
      payload: { kind: 'user', notice: true, imagesRejected: { provider: 'relay', model: 'm' } },
    }
    stub(
      [
        { ...step, payload: { ...step.payload, imagesUndelivered: true } },
        warning,
        {
          ...warning,
          id: 'bad',
          seq: 3,
          content: '图片无法读取，未发送：a.png',
          payload: { kind: 'user', notice: true, imageWarning: true },
        },
        {
          ...warning,
          id: 'hidden',
          seq: 4,
          content: '其他内部通知',
          payload: { kind: 'user', notice: true },
        },
      ],
      [interruptedRun],
    )
    await reloadActiveConversation()
    expect(transcript().find((item) => item.id === 'st_1')?.imagesUndelivered).toBe(true)
    expect(
      transcript()
        .filter((item) => item.kind === 'imageWarning')
        .map((item) => item.text),
    ).toEqual(['本轮图片未发送', '图片无法读取，未发送：a.png'])
    expect(transcript().some((item) => item.id === 'hidden')).toBe(false)
  })

  /**
   * 原始失败形状：本轮运行期间切换到另一条会话后再返回，状态条只统计返回之后的写入。
   * 账本中本轮修改了两个文件，状态条显示「1 个文件 +39 -2」，切换期间修改的文件未计入。
   */
  test('重新打开运行中的会话：本轮文件读数包含切换期间写入账本的改动', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'], fileChanges: [] })
    freshView('cv_1')
    const edit = (id: string, seq: number, path: string, additions: number, deletions: number) => ({
      ...toolStep(),
      id,
      seq,
      toolName: 'edit_file',
      payload: {
        kind: 'tool_result',
        args: { path },
        outcome: {
          status: 'success',
          executed: true,
          message: '已修改',
          fileChanges: [{ path, changeType: 'modified', additions, deletions }],
        },
      },
    })
    stub(
      [
        edit('st_a', 1, 'http.ts', 5, 0),
        edit('st_b', 2, 'requests.ts', 36, 0),
        {
          ...toolStep(),
          id: 'st_c',
          seq: 3,
          payload: {
            ...toolStep().payload,
            outcome: { status: 'success', executed: true, message: '' },
          },
        },
      ],
      [{ ...interruptedRun, finishedAt: null, stopReason: null, status: 'running' }],
      [],
      { runId: 'rn_1', seq: 100, request: null },
    )
    await reloadActiveConversation()

    expect(state.fileChanges).toEqual([
      { path: 'http.ts', changeType: 'modified', additions: 5, deletions: 0 },
      { path: 'requests.ts', changeType: 'modified', additions: 36, deletions: 0 },
    ])
  })

  test('独立的思考 step 折叠回会话流，位于工具卡之前', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    stub(
      [
        {
          id: 'st_thinking',
          seq: 0,
          kind: 'thinking',
          content: '先看看这台机器的显卡',
          payload: null,
          status: 'done',
          createdAt: 1,
        },
        toolStep(),
      ],
      [interruptedRun],
    )
    await reloadActiveConversation()

    expect(transcript().map((t) => t.kind)).toEqual(['user', 'thinking', 'tool', 'run'])
    expect(transcript()[1]?.text).toBe('先看看这台机器的显卡')
  })

  test('历史回放只保留段首思考，连续短思考和工具后的思考按原序归组', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    const thought = (seq: number, content: string) => ({
      id: `thought_${seq}`,
      seq,
      kind: 'thinking',
      content,
      payload: null,
      status: 'done',
      createdAt: seq + 1,
    })
    stub(
      [thought(0, '分析'), thought(1, '核对'), { ...toolStep(), seq: 2 }, thought(3, '总结')],
      [interruptedRun],
    )
    await reloadActiveConversation()
    const { buildRenderItems } = await import('./render-items.ts')
    const rows = buildRenderItems(transcript())
    expect(rows.map((row) => row.kind)).toEqual(['user', 'thinking', 'group', 'run'])
    expect(rows[1]?.id).toBe('thought_0')
    if (rows[2]?.kind !== 'group') throw new Error('缺少历史记录分组')
    expect(rows[2].members.map((m) => m.id)).toEqual(['thought_1', 'st_1', 'thought_3'])
  })

  test('失败重发留下的部分思考刷新后照常显示，并标注已中断', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    stub(
      [
        {
          id: 'st_failed_thinking',
          seq: 0,
          kind: 'thinking',
          content: 'Note: index.html references vendor but the response stopped h',
          payload: null,
          status: 'failure',
          createdAt: 1,
        },
        {
          id: 'st_done_thinking',
          seq: 1,
          kind: 'thinking',
          content: '重发后完整的思考',
          payload: null,
          status: 'done',
          createdAt: 2,
        },
      ],
      [interruptedRun],
    )
    await reloadActiveConversation()

    expect(
      transcript()
        .filter((item) => item.kind === 'thinking')
        .map((item) => [item.text, item.interrupted ?? false]),
    ).toEqual([
      ['Note: index.html references vendor but the response stopped h', true],
      ['重发后完整的思考', false],
    ])
  })

  test('没有思考的工具 step 不生成空的折叠条目', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    stub([toolStep()], [interruptedRun])
    await reloadActiveConversation()

    expect(transcript().map((t) => t.kind)).toEqual(['user', 'tool', 'run'])
  })

  test('运行中的子 agent 入口随 step 回放，不依赖已经错过的进度事件', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    stub(
      [
        {
          ...toolStep(),
          toolName: 'subagent',
          payload: {
            kind: 'tool_call',
            args: { task: '并行排查' },
            action: {
              kind: 'run',
              head: '任务派发',
              verb: '派发',
              object: '子 agent',
              target: null,
            },
            nodes: { child: { phase: 'working', label: '子', subagentId: 'cv_child_replayed' } },
          },
          status: 'running',
        },
      ],
      [{ ...interruptedRun, finishedAt: null, stopReason: null, status: 'running' }],
    )
    await reloadActiveConversation()

    const card = transcript().find((item) => item.id === 'st_1')
    expect(card?.nodes?.child?.subagentId).toBe('cv_child_replayed' as never)
  })

  /**
   * 原始失败形状：图运行时刷新页面，正在运行的节点回到「等待执行」且无法打开，直到整批结束。
   * 运行期的 `team.member` 事件已经错过，该 step 的 `$.nodes` 是每个节点状态的唯一来源。
   */
  test('运行中的 workflow 节点入口按节点随 step 回放', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    stub(
      [
        {
          ...toolStep(),
          toolName: 'workflow',
          payload: {
            kind: 'tool_call',
            args: {
              goal: '四个候选',
              nodes: [
                { id: 'build-glm', task: '做 glm 版' },
                { id: 'build-qwen', task: '做 qwen 版' },
                {
                  id: 'audit',
                  kind: 'checkpoint',
                  label: '验收',
                  needs: ['build-glm', 'build-qwen'],
                },
              ],
            },
            action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
            nodes: {
              'build-glm': { phase: 'working', label: 'glm', subagentId: 'cv_glm' },
              'build-qwen': { phase: 'queued', label: 'qwen' },
            },
          },
          status: 'running',
        },
      ],
      [{ ...interruptedRun, finishedAt: null, stopReason: null, status: 'running' }],
    )
    await reloadActiveConversation()

    const card = transcript().find((item) => item.id === 'st_1')
    expect(
      Object.entries(card?.nodes ?? {}).map(([id, node]) => [id, node.subagentId, node.phase]),
    ).toEqual([
      ['build-glm', 'cv_glm', 'working'],
      ['build-qwen', undefined, 'queued'],
    ])
  })

  test('跨页审查按首次派发和中间修订重建节点与批准，不在当前页重复审查行', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    const start = {
      ...toolStep(),
      id: 'st_wf',
      runId: 'rn_0',
      toolName: 'workflow',
      payload: {
        kind: 'tool_result',
        args: {
          goal: '目标',
          nodes: [
            { id: 'a', kind: 'temp', name: 'a', task: '做' },
            { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
          ],
        },
        action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
        nodes: {
          a: { phase: 'done', label: 'a', subagentId: 'cv_a', durationMs: 3, output: '稿' },
        },
        outcome: {
          status: 'success',
          executed: true,
          message: '已起跑',
          data: { workflowId: 'st_wf', dispatched: ['a'] },
        },
      },
      status: 'success',
    }
    const review = { checkpointId: 'cp', decision: 'revise', note: '重审' }
    const revision = {
      ...start,
      id: 'st_rev',
      payload: {
        ...start.payload,
        args: {
          workflowId: start.id,
          ...review,
          revisions: [{ nodeId: 'a', instruction: '更新正文' }],
        },
        outcome: { ...start.payload.outcome, data: { ...start.payload.outcome.data, review } },
        nodes: { a: { ...start.payload.nodes.a, durationMs: 7, output: '修订结果' } },
      },
    }
    stub(
      [
        {
          ...toolStep(),
          toolName: 'workflow',
          payload: {
            kind: 'tool_result',
            args: { workflowId: 'st_wf', checkpointId: 'cp', decision: 'approve', note: '好' },
            action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
            outcome: {
              status: 'success',
              executed: true,
              message: '完成',
              data: {
                workflowId: 'st_wf',
                dispatched: [],
                review: { checkpointId: 'cp', decision: 'approve', note: '好' },
              },
            },
          },
          status: 'success',
        },
      ],
      [interruptedRun],
      [start, revision],
    )
    await reloadActiveConversation()

    expect(transcript().map((item) => item.kind)).toEqual(['tool', 'tool', 'user', 'tool', 'run'])
    expect(transcript()[0]?.id).toBe('st_wf')
    const { buildRenderItems } = await import('./render-items.ts')
    const cards = buildRenderItems(transcript()).filter((row) => row.kind === 'tool')
    expect(cards.map((row) => row.id)).toEqual(['st_wf', 'st_1'])
    const card = cards[0]
    if (card?.kind !== 'tool') throw new Error('没有卡')
    expect(card.item.id).toBe('st_wf')
    expect(card.item.workflow?.phase).toBe('completed')
    expect(card.item.workflow?.states.a).toMatchObject({
      phase: 'done',
      subagentId: 'cv_a',
      durationMs: 7,
    })
    expect(card.item.workflow?.approvals.cp).toContain('修订结果')
    expect((card.item.args?.nodes as unknown[]).length).toBe(2)
  })

  /** 进入终态后，每个节点的状态仍从 step 回放：耗时与子会话入口都在 `nodes` 中。 */
  test('已结束的 workflow step 的节点状态随 step 回放', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    stub(
      [
        {
          ...toolStep(),
          toolName: 'workflow',
          payload: {
            kind: 'tool_result',
            args: { goal: '目标', nodes: [{ id: 'a', task: '做' }] },
            action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
            nodes: { a: { phase: 'done', label: 'a', subagentId: 'cv_a', durationMs: 5 } },
            outcome: { status: 'success', executed: true, message: '完成' },
          },
          status: 'success',
        },
      ],
      [interruptedRun],
    )
    await reloadActiveConversation()

    expect(transcript().find((item) => item.id === 'st_1')?.nodes?.a).toEqual({
      phase: 'done',
      label: 'a',
      subagentId: 'cv_a' as never,
      durationMs: 5,
    })
  })

  /** 被中断的 step 没有 transition，nodes 必须随条目一并输出，折叠时才能得到节点状态。 */
  test('被中断的 workflow step 将 nodes 写入条目', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    stub(
      [
        {
          ...toolStep(),
          toolName: 'workflow',
          payload: {
            kind: 'tool_result',
            args: {
              goal: '目标',
              nodes: [
                { id: 'a', task: '做' },
                { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
              ],
            },
            action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
            nodes: {
              a: { phase: 'interrupted', label: 'a', subagentId: 'cv_a', error: '调用中断' },
            },
            outcome: { status: 'failure', executed: true, message: '执行期间被中断，结果未知' },
          },
          status: 'failure',
        },
      ],
      [interruptedRun],
    )
    await reloadActiveConversation()

    const card = transcript().find((item) => item.id === 'st_1')
    expect(card?.nodes?.a).toMatchObject({ phase: 'interrupted', subagentId: 'cv_a' })
  })

  /**
   * 后台进程被终止后，账本中该轮已是 `interrupted`，界面须据此渲染该轮的收尾条目。
   * 「是否在运行」不从账本读取：进程崩溃后账本中的该行可能仍是
   * `running`，按其写入会使界面永久停留在执行中，而新进程的 `RunManager` 中
   * 没有该 run。清除运行状态的是握手上报的忙闲快照。
   */
  test('账本中该轮为中断状态时，重新获取后显示收尾条目，运行状态不由账本决定', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    stub([toolStep()], [interruptedRun])
    await reloadActiveConversation()

    expect(isRunning()).toBe(false)
    expect(transcript().at(-1)?.run?.stopReason).toBe('user_interrupt')
  })

  /** 另一方面：账本中该行仍为 `running` 时，重新获取也不得将界面恢复为执行中。 */
  test('账本中仍记为运行中、忙闲快照显示未运行时，以快照为准', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    stub(
      [toolStep()],
      [{ ...interruptedRun, finishedAt: null, stopReason: null, status: 'running' }],
    )
    await reloadActiveConversation()

    expect(isRunning()).toBe(false)
  })

  /**
   * 原始失败形状：一轮执行过程中重连，读数条上的 `↓入 ↑出 / 命中 / 金额` 整组消失，
   * 下一次模型调用回报 usage 后才重新出现。它不是易失值：`runs` 行有对应列，
   * 每收到一次 provider 的 usage 即写入一次。
   */
  test('运行中的一轮，用量随重新获取一并恢复，不被清空', async () => {
    const liveRun = {
      ...interruptedRun,
      finishedAt: null,
      stopReason: null,
      status: 'running',
      usage: {
        inputTokens: 30_000,
        outputTokens: 27_000,
        cachedTokens: 900_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        cost: 0.02,
        currency: 'USD',
        turns: [],
      },
    }
    setState({
      activeConversation: 'cv_1',
      busyConversations: ['cv_1'],
    })
    freshView('cv_1')
    // 运行中的轮次由快照指明（服务端 `RunManager` 的当前轮次），用量从该轮的 runs 行恢复。
    stub([toolStep()], [liveRun], [], { runId: liveRun.id, seq: 1, request: null })
    await reloadActiveConversation()

    // 重新获取不得清除忙闲表：它由握手快照与 `conversation.busy` 维护。
    expect(isRunning()).toBe(true)
    expect(viewOf('cv_1').usage?.inputTokens).toBe(30_000)
    expect(viewOf('cv_1').usage?.cost).toBe(0.02)
  })

  test('首屏与更早的页各只发送一个历史请求，前插后顺序正确', async () => {
    const id = 'cv_paged'
    setState({ activeConversation: id, todos: [], todosSeq: 0 })
    freshView(id)
    const calls: string[] = []
    const apiBefore = client.api
    ;(
      client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string) => {
      calls.push(path)
      if (path.includes('/history')) {
        const older = path.includes('before=ms_3')
        const suffix = older ? '1' : '3'
        return {
          messages: [
            {
              id: `ms_${suffix}`,
              conversationId: id,
              role: 'user',
              content: older ? '更早的问题' : '最新的问题',
              attachments: [],
              createdAt: Number(suffix),
            },
          ],
          runs: [
            {
              id: `rn_${suffix}`,
              userMessageId: `ms_${suffix}`,
              createdAt: Number(suffix),
              finishedAt: Number(suffix) + 1,
              stopReason: 'completed',
              status: 'done',
              usage: null,
              errorMessage: null,
            },
          ],
          steps: [
            {
              id: `st_${suffix}`,
              runId: `rn_${suffix}`,
              seq: 1,
              kind: 'text',
              toolName: null,
              content: older ? '更早的回答' : '最新的回答',
              payload: null,
              status: 'done',
              createdAt: Number(suffix),
              durationMs: null,
            },
          ],
          todos: [{ id: 'todo-old', content: '跨页待办', status: 'pending' }],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: older ? null : 'ms_3',
          live: NO_LIVE,
        }
      }
      if (path.includes('/context')) return { context: null }
      if (path.includes('/queue')) return { commands: [], goal: null, queue: [] }
      throw new Error(`未预期请求：${path}`)
    }

    try {
      await reloadActiveConversation()
      expect(viewOf(id).history.nextCursor).toBe('ms_3')
      expect(state.todos.map((todo) => todo.content)).toEqual(['跨页待办'])
      expect(await loadOlderConversation(id)).toBe(true)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }

    expect(calls.filter((path) => path.includes('/history'))).toHaveLength(2)
    expect(calls.some((path) => path.includes('/api/runs/'))).toBe(false)
    expect(
      transcript()
        .filter((item) => item.kind === 'user')
        .map((item) => item.text),
    ).toEqual(['更早的问题', '最新的问题'])
    expect(viewOf(id).history.nextCursor).toBeNull()
  })

  test('从 A 快速切换到 B 时撤销 A 的请求，A 的迟到结果不得覆盖 B', async () => {
    const apiBefore = client.api
    let releaseStarted!: () => void
    const started = new Promise<void>((resolve) => {
      releaseStarted = resolve
    })
    let aAborted = false
    ;(
      client as unknown as {
        api: (path: string, init?: RequestInit) => Promise<unknown>
      }
    ).api = async (path: string, init?: RequestInit) => {
      if (path.includes('/cv_a/history')) {
        releaseStarted()
        return await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aAborted = true
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      }
      if (path.includes('/cv_b/history')) {
        return {
          messages: [
            {
              id: 'ms_b',
              conversationId: 'cv_b',
              role: 'user',
              content: '这是 B',
              attachments: [],
              createdAt: 2,
            },
          ],
          runs: [],
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      if (path.includes('/context')) return { context: null }
      if (path.includes('/queue')) return { commands: [], goal: null, queue: [] }
      throw new Error(`未预期请求：${path}`)
    }

    try {
      const loadingA = selectConversation('cv_a')
      await started
      const loadingB = selectConversation('cv_b')
      await Promise.all([loadingA, loadingB])
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }

    expect(aAborted).toBe(true)
    expect(state.activeConversation).toBe('cv_b')
    expect(transcript().map((item) => item.text)).toEqual(['这是 B'])
    expect(viewOf('cv_b').history.error).toBeNull()
  })

  test.each([false, true])('历史页不覆盖工具结果或成员进度（卡片已加载：%s）', async (loaded) => {
    const id = 'cv_card_progress'
    setState('activeConversation', id)
    freshView(id)
    const action = { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null }
    const step = {
      ...toolStep(),
      toolName: 'workflow',
      status: 'running',
      payload: {
        kind: 'tool_call',
        action,
        args: {},
        nodes: {
          worker: { label: '执行', phase: 'working' },
          review: { label: '复核', phase: 'queued' },
        },
      },
    }
    const beforeApi = client.api
    try {
      stub(
        [step],
        [{ ...interruptedRun, finishedAt: null, status: 'running', stopReason: null }],
        [],
        { runId: 'rn_1', seq: 10, request: null },
      )
      const api = client.api
      ;(client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
        if (path.includes('/history')) return api(path)
        if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
        return { context: null }
      }
      if (loaded) await reloadActiveConversation()
      const opening = reloadActiveConversation()
      // 此事件已包含在快照中，不得覆盖同一节点在快照中的后续状态。
      applyEvent({
        seq: 9,
        at: 0,
        conversationId: id,
        event: {
          type: 'team.member',
          runId: 'rn_1',
          stepId: step.id,
          nodeId: 'review',
          state: { label: '复核', phase: 'waiting' },
        },
      } as never)
      const state = { label: '执行', phase: 'done', output: '已核对' }
      applyEvent({
        seq: 11,
        at: 0,
        conversationId: id,
        event: { type: 'team.member', runId: 'rn_1', stepId: step.id, nodeId: 'worker', state },
      } as never)
      const outcome = { status: 'success', executed: true, message: '已完成' }
      applyEvent({
        seq: 12,
        at: 0,
        conversationId: id,
        event: {
          type: 'tool.finished',
          runId: 'rn_1',
          stepId: step.id,
          status: 'success',
          outcome,
          durationMs: 80,
        },
      } as never)
      await opening
      expect(viewOf(id).history.error).toBeNull()
      expect(transcript().find((item) => item.id === step.id)).toMatchObject({
        status: 'success',
        durationMs: 80,
        outcome,
        nodes: { worker: state, review: step.payload.nodes.review },
      })
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = beforeApi
    }
  })

  test.each(['tool.started', 'team.member'])('历史页已显示后才收到旧事件：%s', async (type) => {
    const id = 'cv_card_replay'
    setState('activeConversation', id)
    freshView(id)
    const action = { kind: 'run', head: '任务派发', verb: '派发', object: '复核', target: null }
    const done = { label: '复核', phase: 'done', output: '已完成' } as const
    const step = {
      ...toolStep(),
      toolName: 'workflow',
      payload: { kind: 'tool_call', args: {}, action, nodes: { review: done } },
    }
    const before = client.api
    try {
      stub([step], [interruptedRun], [], { runId: null, seq: 10, request: null })
      await loadConversationView(id)
      expect(viewOf(id).history.error).toBeNull()
      const send = (seq: number, event: Record<string, unknown>) =>
        applyEvent({
          seq,
          at: 0,
          conversationId: id,
          event: { runId: 'rn_1', stepId: step.id, ...event },
        } as never)
      if (type === 'tool.started') send(8, { type, toolName: 'workflow', args: {}, action })
      else send(9, { type, nodeId: 'review', state: { label: '复核', phase: 'working' } })
      const cards = () => transcript().filter((card) => card.id === step.id)
      expect(cards()).toHaveLength(1)
      expect(cards()[0]?.nodes?.review).toEqual(done)
      const next = { label: '新成员', phase: 'working' } as const
      send(11, { type: 'team.member', nodeId: 'next', state: next })
      expect(cards()[0]?.nodes?.next).toEqual(next)
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = before
    }
  })

  test('选择会话时，迟到的历史页不覆盖同会话已更新的待办', async () => {
    const id = 'cv_todo_progress'
    const pending = [{ id: 't1', content: '核对记录', status: 'in_progress' as const }]
    const done = [{ ...pending[0]!, status: 'completed' as const }]
    const page = {
      messages: [],
      runs: [],
      steps: [],
      todos: pending,
      workflowStarts: [],
      earlierTurns: [],
      nextCursor: null,
      live: NO_LIVE,
    }
    const history = Promise.withResolvers<typeof page>()
    const apiBefore = client.api
    ;(client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
      if (path.includes('/history')) return history.promise
      if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
      return { context: null }
    }
    try {
      const opening = selectConversation(id)
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: id,
        event: { type: 'todos', runId: 'rn_1', todos: done },
      } as never)
      expect(state.todos).toEqual(done)
      history.resolve(page)
      await opening
      expect(viewOf(id).history.error).toBeNull()
      expect(state.todos).toEqual(done)
      // 快照已包含的待办事件不能覆盖快照，不论它在响应之前还是之后到达。
      page.live = { ...NO_LIVE, seq: 3 }
      const reloading = reloadActiveConversation()
      const earlier = {
        seq: 2,
        at: 0,
        conversationId: id,
        event: { type: 'todos', runId: 'rn_1', todos: done },
      } as never
      applyEvent(earlier)
      await reloading
      expect(state.todos).toEqual(pending)
      applyEvent(earlier)
      expect(state.todos).toEqual(pending)
    } finally {
      history.resolve(page)
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }
  })

  test('辅助请求未返回时正文已可见，切换后的迟到快照不得覆盖当前会话', async () => {
    const apiBefore = client.api
    let finishQueue!: (value: { queue: unknown[] }) => void
    let queueSignal: AbortSignal | null | undefined
    const queue = new Promise<{ queue: unknown[] }>((resolve) => {
      finishQueue = resolve
    })
    ;(client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }).api =
      async (path, init) => {
        if (path.includes('/history'))
          return {
            messages: [
              {
                id: path,
                role: 'user',
                content: path.includes('cv_fast_a') ? 'A 的正文' : 'B 的正文',
                attachments: [],
                createdAt: 1,
              },
            ],
            runs: [],
            steps: [],
            todos: [],
            workflowStarts: [],
            earlierTurns: [],
            nextCursor: path.includes('before=') ? null : 'ms_older',
            live: NO_LIVE,
          }
        if (path.includes('/cv_fast_a/queue')) {
          queueSignal = init?.signal
          return queue
        }
        if (path.endsWith('/queue')) return { commands: [], goal: null, queue: [] }
        return { context: null }
      }
    try {
      const first = selectConversation('cv_fast_a')
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(transcript().map((item) => item.text)).toEqual(['A 的正文'])
      expect(viewOf('cv_fast_a').history.loading).toBeNull()
      await loadOlderConversation('cv_fast_a')
      expect(queueSignal?.aborted).toBe(false)
      await selectConversation('cv_fast_b')
      finishQueue({ queue: [{ id: 'stale', content: '旧队列' }] })
      await first
      expect(transcript().map((item) => item.text)).toEqual(['B 的正文'])
      expect(state.followUps).toEqual([])
    } finally {
      finishQueue({ queue: [] })
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }
  })
})

/**
 * 当前目标（`store/events/session.ts` 中的 `goal` 事件与重新获取时的读取）。
 *
 * 两条路径都须锁定，因为二者互补：事件路径只在目标变更时
 * 发送一次，读取路径只在打开会话时执行一次。缺少读取路径时，进程重启后账本中的目标
 * 在界面上消失，而自动继续标记不落盘，该目标不会自动再次执行，
 * 只能等待用户点击继续。自动循环不可见时，用户无法判断它是否仍在运行。
 */
describe('当前目标：由事件推送，刷新后仍须存在', () => {
  const goal = {
    id: 'gl_1',
    conversationId: 'cv_1',
    objective: '把门禁跑绿',
    status: 'active',
    revision: 4,
    blockedCode: null,
    blockedReason: null,
    createdAt: 1,
    updatedAt: 2,
  }

  test('目标变更实时写入 state', () => {
    setState({ activeConversation: 'cv_1', goal: null })
    applyEvent({ seq: 1, at: 0, conversationId: 'cv_1', event: { type: 'goal', goal } } as never)
    expect(state.goal?.objective).toBe('把门禁跑绿')
  })

  test('其他会话的目标不写入当前会话', () => {
    setState({ activeConversation: 'cv_now', goal: null })
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_other',
      event: { type: 'goal', goal },
    } as never)
    expect(state.goal).toBeNull()
  })

  /**
   * 原始失败形状：目标因受阻而停止，用户刷新一次页面后，目标内容与停止原因
   * 在界面上都不存在，只剩一条看似正常结束的会话。
   */
  test('重新获取会话时从账本读取目标，受阻理由一并恢复', async () => {
    setState({ activeConversation: 'cv_1', goal: null })
    freshView('cv_1')
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        return {
          messages: [],
          runs: [],
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      if (p.includes('/queue')) {
        return {
          queue: [],
          commands: [{ id: 'cmd_saved', command: 'bun run test' }],
          goal: {
            ...goal,
            status: 'blocked',
            blockedCode: 'no_progress',
            blockedReason: '上一轮因连续无进展而终止：同样的调用、同样的结果。',
          },
        }
      }
      throw new Error('没有上下文面板')
    }
    await reloadActiveConversation()

    expect(state.goal?.status).toBe('blocked')
    expect(state.backgroundCommands).toEqual([{ id: 'cmd_saved', command: 'bun run test' }])
    expect(state.goal?.blockedReason).toContain('连续无进展')
  })
})

/**
 * 报错正文的显示位置。覆盖 `store/events/run.ts` 的 `run.error` / `run.finished` 两个条目。
 *
 * 原始失败形状：一轮因无法连接接口而停止，读数条上只有「模型服务出错」
 * 五个字，说明处理方法的那句（「网络不可达：检查接口地址与代理」）
 * 显示在另一张卡片上：同一件事在两处说明，且那张卡片刷新一次即消失。
 */
describe('报错正文并入本轮的读数条', () => {
  const errorFrame = (message: string) =>
    ({
      seq: 1,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'run.error', runId: 'run_1', code: 'network_error', message },
    }) as never

  const finishedFrame = () =>
    ({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.finished',
        runId: 'run_1',
        status: 'failed',
        stopReason: 'provider_error',
        usage: null,
        stepCount: 0,
        durationMs: 1,
        fileChanges: [],
      },
    }) as never

  test('结束时正文写入条目并清除全局错误，不在两处显示', () => {
    setState({
      activeConversation: 'cv_now',
      busyConversations: ['cv_now'],
    })
    freshView('cv_now')
    applyEvent(errorFrame('网络不可达：检查接口地址与代理'))
    applyEvent(finishedFrame())

    const item = transcript().find((t) => t.kind === 'run')
    expect(item?.run?.errorMessage).toBe('网络不可达：检查接口地址与代理')
    expect(item?.run?.errorCode).toBe('network_error')
    expect(view().error).toBe(null)
  })

  test('刷新后错误分类和原文与实时收尾一致', async () => {
    setState({ activeConversation: 'cv_now', busyConversations: [] })
    freshView('cv_now')
    const message = 'HTTP 402 需要付费：积分不足，请充值'
    const original = client.api
    const stub = client as unknown as { api: (p: string) => Promise<unknown> }
    stub.api = async (path) => {
      if (!path.includes('/history')) throw new Error('该接口不在本组范围内')
      return {
        messages: [{ id: 'ms_failure', role: 'user', content: '继续', createdAt: 0 }],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: { runId: null, seq: 3, request: null },
        runs: [
          {
            id: 'rn_failure',
            userMessageId: 'ms_failure',
            createdAt: 1,
            finishedAt: 2,
            usage: null,
            stopReason: 'provider_error',
            errorCode: 'insufficient_quota',
            errorMessage: message,
          },
        ],
      }
    }
    try {
      await reloadActiveConversation()
      expect(transcript().find((t) => t.kind === 'run')?.run).toMatchObject({
        errorCode: 'insufficient_quota',
        errorMessage: message,
      })
    } finally {
      client.api = original
    }
  })

  /** 正常结束时没有报错正文，读数条使用停止原因的通用文字。 */
  test('未出错的一轮 errorMessage 为 null', () => {
    setState({
      activeConversation: 'cv_now',
      busyConversations: ['cv_now'],
    })
    freshView('cv_now')
    applyEvent(finishedFrame())
    expect(transcript().find((t) => t.kind === 'run')?.run?.errorMessage).toBe(null)
  })

  /**
   * 另一方面：`run.error` 之后没有 `run.finished`（未配置 key、档案解析失败）。
   * 此时没有 run 行可以写入，全局错误必须保留，否则界面上不显示任何报错。
   */
  test('没有结束事件时保留全局错误', () => {
    setState({
      activeConversation: 'cv_now',
      busyConversations: ['cv_now'],
    })
    freshView('cv_now')
    applyEvent(errorFrame('未配置 API Key'))
    expect(view().error?.message).toBe('未配置 API Key')
    expect(transcript().some((t) => t.kind === 'run')).toBe(false)
  })
})

/**
 * 静默时长：距最后一段实际内容到达的时间。
 *
 * 起因是一次实际的流中断：服务端 262 秒未收到任何字节，而界面上只有一个持续增长的
 * 总耗时与一句「正在思考…」，二者都未反映实际状态，直到最终报错时界面才显示连接已断开。
 *
 * 静默时长按当前请求的最后内容时刻计算，该时刻由适配器观察、随内容事件传入，
 * 与落库的 `provider_requests.last_content_at` 是同一个值。本组锁定
 * 「只有实际内容推进该时刻」：按任意一帧计时时，仅有心跳的无内容流永远不会报告静默。
 */
describe('内容时刻只由实际内容推进', () => {
  const sent = (seq: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.request',
        runId: 'run_1',
        requestId: 'pr_silence',
        phase: 'sent',
        attempt: 0,
        max: 5,
        at: 1_000,
      },
    } as never)

  test('非内容事件不推进内容时刻：仅有心跳的流才能报告静默', () => {
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    sent(1)
    applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'todos', runId: 'run_1', todos: [] },
    } as never)
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'sent', lastContentAt: null })
    applyEvent({
      seq: 3,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_x', delta: '喂', at: 9_000 },
    } as never)
    expect(viewOf('cv_now').request).toMatchObject({ phase: 'content', lastContentAt: 9_000 })
  })

  /**
   * 不属于本会话的帧不得修改该时刻：否则后台会话每到达一帧，
   * 前台会话就被判定为刚有活动，静默永远不会显示。
   */
  test('其他会话的帧不修改内容时刻', () => {
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    sent(4)
    applyEvent({
      seq: 5,
      at: 0,
      conversationId: 'cv_other',
      event: { type: 'text.delta', runId: 'run_1', stepId: 'st_y', delta: '别人', at: 9_000 },
    } as never)
    expect(viewOf('cv_now').request).toMatchObject({ lastContentAt: null })
  })

  /** 结束后清除：保留时，下一轮开始时按上一轮的时刻计算，起始即显示错误的静默时长。 */
  test('run 结束后清空', () => {
    setState({
      activeConversation: 'cv_now',
      busyConversations: ['cv_now'],
    })
    freshView('cv_now')
    sent(6)
    applyEvent({
      seq: 7,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'run.finished',
        runId: 'run_1',
        status: 'done',
        stopReason: 'completed',
        usage: null,
        stepCount: 1,
        durationMs: 1,
        fileChanges: [],
      },
    } as never)
    expect(viewOf('cv_now').request).toBe(null)
  })
})

/**
 * 刷新后当前请求的阶段、次数与截止点原样恢复。
 *
 * 事件环有界（`server/bus.ts` 按帧数与字节数淘汰），断线时间较长时无法补齐，因此刷新
 * 不能依赖重放实时事件。服务端从 `RunManager` 与同一份请求账实时读取该状态，随历史页
 * 一并返回，客户端按同一规则折叠进同一投影：两条路径恢复出的状态必须相同。
 *
 * 四组分别对应四个阶段；另两条用例锁定竞态与请求数。
 */
describe('刷新按同一份请求账恢复当前请求', () => {
  let historyCalls = 0
  let otherCalls = 0

  const stubHistory = (live: unknown, runs: unknown[] = []) => {
    historyCalls = 0
    otherCalls = 0
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        historyCalls++
        return {
          messages: [],
          runs,
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live,
        }
      }
      otherCalls++
      throw new Error('该接口不在本组范围内')
    }
  }

  const snapshot = (request: Record<string, unknown> | null, seq = 100) => ({
    runId: 'rn_live',
    seq,
    request,
  })

  const baseRequest = {
    requestId: 'pr_live',
    attempt: 2,
    max: 5,
    retryReason: '连接被断开',
    status: 'in_flight',
    sentAt: 1_000,
    headersAt: null,
    waitingSince: null,
    contentWaitMs: 0,
    toolArgumentMs: 0,
    firstContentAt: null,
    lastContentAt: null,
    lastContentKind: null,
    lastVisibleAt: null,
    backoffUntil: null,
  }

  const reload = async (live: unknown) => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    stubHistory(live)
    await reloadActiveConversation()
  }

  test('中途打开首笔请求时不显示初始化的零用量，收到实报后刷新保留明确零命中', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    const run = { id: 'rn_live', createdAt: 1000, finishedAt: null, userMessageId: 'ms_live' }
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      cachedTokens: null,
      cacheWriteTokens: null,
      turns: [],
    }
    const request = {
      ...baseRequest,
      firstContentAt: 2000,
      lastContentAt: 3000,
      lastContentKind: 'text',
    }
    freshView('cv_live')
    stubHistory(snapshot(request), [{ ...run, usage }])
    await reloadActiveConversation()
    expect(viewOf('cv_live').usage).toBeNull()
    const reported = {
      ...usage,
      inputTokens: 241,
      outputTokens: 32,
      cachedTokens: 0,
      turns: [{ turnIndex: 0, cached: 0 }],
    }
    stubHistory(snapshot(request, 101), [{ ...run, usage: reported }])
    await reloadActiveConversation()
    const restored = viewOf('cv_live').usage
    expect(restored?.inputTokens).toBe(241)
    expect(restored?.outputTokens).toBe(32)
    expect(restored?.cachedTokens).toBe(0)
    expect(restored?.cost).toBe(0)
    expect(restored?.turns).toHaveLength(1)
    expect(restored?.turns[0]?.turnIndex).toBe(0)
    expect(restored?.turns[0]?.cached).toBe(0)
    expect(historyCalls).toBe(1)
    // 辅助读取仅含上下文和队列，不另外查询用量。
    expect(otherCalls).toBe(2)
  })

  test('刷新恢复云端读数，过期请求号和过期序号不改变进度', async () => {
    const transfer = { stage: 'upload', waitingSince: null } as const
    await reload(snapshot({ ...baseRequest, transfer }))
    const current = () => viewOf('cv_live').request?.transfer
    expect(current()).toEqual(transfer)
    const push = (seq: number, requestId: string, reading: unknown) =>
      applyEvent({
        conversationId: 'cv_live',
        seq,
        at: 2000,
        event: { type: 'run.transfer', runId: 'rn_live', requestId, transfer: reading },
      } as never)
    push(99, 'pr_live', null)
    push(101, 'pr_old', null)
    expect(current()).toEqual(transfer)
    push(102, 'pr_live', { stage: 'forwarding', waitingSince: 1600 })
    expect(current()).toEqual({ stage: 'forwarding', waitingSince: 1600 })
    push(103, 'pr_live', null)
    expect(current()).toBeNull()
  })

  test('退避中：阶段、N / M 与截止点均恢复', async () => {
    await reload(
      snapshot({ ...baseRequest, status: 'rejected', sentAt: 500, backoffUntil: 61_000 }),
    )
    expect(viewOf('cv_live').request).toMatchObject({
      requestId: 'pr_live',
      attempt: 2,
      max: 5,
      retryReason: '连接被断开',
      phase: 'backoff',
      backoffUntil: 61_000,
    })
  })

  test('已发送未响应：阶段停留在已发出，等待时长按 sent_at 计算', async () => {
    await reload(snapshot(baseRequest))
    expect(viewOf('cv_live').request).toMatchObject({
      phase: 'sent',
      attempt: 2,
      sentAt: 1_000,
      retryReason: '连接被断开',
      headersAt: null,
      lastContentAt: null,
    })
  })

  test('已响应无内容：阶段为等待响应，内容时刻仍为空', async () => {
    await reload(snapshot({ ...baseRequest, headersAt: 1_400 }))
    expect(viewOf('cv_live').request).toMatchObject({
      phase: 'headers',
      headersAt: 1_400,
      lastContentAt: null,
    })
  })

  test('刷新时最近一次请求已经结束，不再恢复其思考与工具参数状态', async () => {
    for (const lastContentKind of ['thinking', 'tool_arguments']) {
      await reload(
        snapshot({ ...baseRequest, status: 'received', lastContentAt: 2000, lastContentKind }),
      )
      expect(viewOf('cv_live').request).toBeNull()
      expect(viewOf('cv_live').generatingToolCall).toBe(false)
    }
  })

  test('工具参数流刷新后仍保留类型与上次可见时刻', async () => {
    await reload(
      snapshot({
        ...baseRequest,
        headersAt: 1_400,
        firstContentAt: 1_500,
        lastContentAt: 61_500,
        lastContentKind: 'tool_arguments',
        lastVisibleAt: 1_500,
      }),
    )
    expect(viewOf('cv_live').request).toMatchObject({
      phase: 'content',
      lastContentAt: 61_500,
      lastContentKind: 'tool_arguments',
      lastVisibleAt: 1_500,
    })
    expect(viewOf('cv_live').generatingToolCall).toBe(true)
  })

  /**
   * 持续输出后刷新：恢复的是最后一段内容的时刻，不是重新获取的时刻。
   * 以重新获取时刻代替时，每次刷新都会使静默时长归零，已停滞的流被显示为刚有过活动。
   */
  test('有内容：恢复最后一段内容的时刻，而不是重新获取的时刻', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    applyEvent({
      seq: 8,
      at: 0,
      conversationId: 'cv_live',
      event: {
        type: 'run.request',
        runId: 'rn_live',
        requestId: 'pr_live',
        phase: 'sent',
        attempt: 2,
        max: 5,
        at: 1_000,
      },
    } as never)
    applyEvent({
      seq: 9,
      at: 0,
      conversationId: 'cv_live',
      event: { type: 'text.delta', runId: 'rn_live', stepId: 'st_1', delta: '首段', at: 1_500 },
    } as never)
    applyEvent({
      seq: 10,
      at: 0,
      conversationId: 'cv_live',
      event: { type: 'text.delta', runId: 'rn_live', stepId: 'st_1', delta: '末段', at: 61_500 },
    } as never)
    const before = viewOf('cv_live').request
    expect(before).toMatchObject({
      phase: 'content',
      firstContentAt: 1_500,
      lastContentAt: 61_500,
      contentWaitMs: 60_000,
    })

    stubHistory(
      snapshot({
        ...baseRequest,
        headersAt: 1_200,
        firstContentAt: 1_500,
        lastContentAt: 61_500,
        contentWaitMs: 60_000,
        lastContentKind: 'text',
        lastVisibleAt: 61_500,
      }),
    )
    await reloadActiveConversation()
    expect(viewOf('cv_live').request).toMatchObject({
      phase: 'content',
      attempt: 2,
      max: 5,
      firstContentAt: 1_500,
      lastContentAt: 61_500,
      contentWaitMs: 60_000,
      lastVisibleAt: 61_500,
    })
    // 刷新只调用一次历史接口，运行中快照随其一并返回，没有第二个接口。
    expect(historyCalls).toBe(1)
    expect(otherCalls).toBeGreaterThan(0)
  })

  /** 加载期间先到达的事件比快照新，快照不得覆盖它。 */
  test('序号更旧的快照不覆盖已经到达的新事件', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    applyEvent({
      seq: 200,
      at: 0,
      conversationId: 'cv_live',
      event: {
        type: 'run.request',
        runId: 'rn_live',
        requestId: 'pr_new',
        phase: 'headers',
        attempt: 3,
        max: 5,
        at: 9_000,
      },
    } as never)
    stubHistory(
      snapshot(
        {
          ...baseRequest,
          requestId: 'pr_old',
          lastContentAt: 5_000,
          lastContentKind: 'tool_arguments',
        },
        100,
      ),
    )
    await reloadActiveConversation()
    expect(viewOf('cv_live').request).toMatchObject({
      requestId: 'pr_new',
      attempt: 3,
      phase: 'headers',
    })
    expect(viewOf('cv_live').generatingToolCall).toBe(false)
  })

  /** 没有运行中的 run 时快照的 runId 为 null，投影随之清空，界面不会将其显示为执行中。 */
  test('没有运行中的 run 时投影清空', async () => {
    await reload({ runId: null, seq: 100, request: null })
    expect(viewOf('cv_live').request).toBe(null)
    expect(viewOf('cv_live').runId).toBe(null)
  })

  const started = (runId: string, seq: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_live',
      event: { type: 'run.started', runId, userMessageId: null, startedAt: 500 },
    } as never)

  const requested = (runId: string, requestId: string, seq: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_live',
      event: { type: 'run.request', runId, requestId, phase: 'sent', attempt: 0, max: 5, at: 1 },
    } as never)

  const failed = (runId: string, message: string, seq: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_live',
      event: { type: 'run.error', runId, code: 'network_error', message },
    } as never)

  const finished = (runId: string, seq: number) =>
    applyEvent({
      seq,
      at: 0,
      conversationId: 'cv_live',
      event: {
        type: 'run.finished',
        runId,
        status: 'done',
        stopReason: 'completed',
        usage: null,
        stepCount: 1,
        durationMs: 1,
        fileChanges: [],
      },
    } as never)

  const rowOf = (runId: string) =>
    viewOf('cv_live').transcript.find((t) => t.id === `run_${runId}`)?.run

  /**
   * 原始失败形状：打开会话的历史请求在途期间新一轮开始，返回的快照报告「没有运行中的轮次」，
   * 计时、用量与请求阶段被清空，本轮剩余时间计时为空。
   */
  test('历史加载期间新一轮开始：没有运行中轮次的旧快照不清空本轮计时与请求阶段', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: [] })
    freshView('cv_live')
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (!p.includes('/history')) throw new Error('该接口不在本组范围内')
      started('rn_new', 150)
      requested('rn_new', 'pr_new', 151)
      return {
        messages: [],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: { runId: null, seq: 100, request: null },
      }
    }
    await reloadActiveConversation()

    expect(viewOf('cv_live').runId).toBe('rn_new')
    expect(viewOf('cv_live').runStartedAt).not.toBe(null)
    expect(viewOf('cv_live').request).toMatchObject({ requestId: 'pr_new', phase: 'sent' })
    expect(state.lastRunId).toBe('rn_new')
  })

  /**
   * 原始失败形状：本轮运行中途刷新页面，历史请求在途期间先到达一条请求进度事件，快照整体作废，
   * 开始事件不会再次发送，本轮剩余时间不显示耗时，而用量照常更新。
   */
  test('中途打开运行中的会话：先到达的进度事件不使快照中的轮次身份作废', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (!p.includes('/history')) throw new Error('该接口不在本组范围内')
      requested('rn_mid', 'pr_mid', 151)
      return {
        messages: [],
        runs: [
          {
            id: 'rn_mid',
            userMessageId: 'ms_mid',
            createdAt: 1_000,
            finishedAt: null,
            usage: { inputTokens: 1, outputTokens: 1 },
            stopReason: null,
            errorMessage: null,
          },
        ],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: { runId: 'rn_mid', seq: 150, request: null },
      }
    }
    await reloadActiveConversation()

    expect(viewOf('cv_live').runId).toBe('rn_mid')
    expect(viewOf('cv_live').runStartedAt).toBe(1_000)
    expect(viewOf('cv_live').runUserMessageId).toBe('ms_mid')
    expect(state.lastRunId).toBe('rn_mid')
    // 请求进度取先到达的实时事件，快照中较旧的进度不覆盖它。
    expect(viewOf('cv_live').request).toMatchObject({ requestId: 'pr_mid', phase: 'sent' })
  })

  /**
   * 原始失败形状：本轮输出正文期间刷新页面，历史请求在途期间先到达一段正文增量。该事件没有投影可更新，
   * 却推进了序号，快照中的请求阶段被丢弃，正文仍在输出而状态显示「正在请求…」。
   */
  test('中途打开运行中的会话：未折叠的正文增量不使快照中的请求阶段作废', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (!p.includes('/history')) throw new Error('该接口不在本组范围内')
      applyEvent({
        seq: 151,
        at: 0,
        conversationId: 'cv_live',
        event: { type: 'text.delta', runId: 'rn_mid', stepId: 'st_mid', delta: '正文', at: 9_000 },
      } as never)
      return {
        messages: [],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: snapshot(
          {
            ...baseRequest,
            attempt: 0,
            retryReason: null,
            status: 'in_flight',
            headersAt: 2_000,
            firstContentAt: 3_000,
            lastContentAt: 8_000,
            lastContentKind: 'text',
            lastVisibleAt: 8_000,
          },
          150,
        ),
      }
    }
    await reloadActiveConversation()

    expect(viewOf('cv_live').request).toMatchObject({
      requestId: 'pr_live',
      phase: 'content',
      lastContentKind: 'text',
    })
  })

  /** 原始失败形状：较早一轮的结束事件迟到，移除了当前一轮的运行栏，报错写入了当前一轮的收尾条。 */
  test('较早一轮迟到的收尾不移除当前一轮的运行栏，收尾条照常写入会话流', () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    started('rn_b', 10)
    requested('rn_b', 'pr_b', 11)
    failed('rn_a', '较早一轮的报错', 12)
    finished('rn_a', 13)

    expect(viewOf('cv_live').runId).toBe('rn_b')
    expect(viewOf('cv_live').runStartedAt).not.toBe(null)
    expect(viewOf('cv_live').request).toMatchObject({ requestId: 'pr_b' })
    expect(rowOf('rn_a')).toMatchObject({ runId: 'rn_a', errorMessage: null })

    finished('rn_b', 14)
    expect(rowOf('rn_b')?.errorMessage).toBe(null)
    expect(viewOf('cv_live').runStartedAt).toBe(null)
    expect(viewOf('cv_live').request).toBe(null)
  })

  test('不属于任何轮次的报错不写入运行中一轮的收尾条', () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    started('rn_c', 20)
    failed('', '该会话已有任务在执行', 21)
    expect(viewOf('cv_live').error).toBe(null)

    finished('rn_c', 22)
    expect(rowOf('rn_c')?.errorMessage).toBe(null)
  })

  /** 服务端重启后事件流更换、序号从头开始；不归零时新事件与新快照都会被当作旧数据丢弃。 */
  test('事件流重同步后序号归零，新事件流的快照与事件照常写入', async () => {
    setState({ activeConversation: 'cv_live', busyConversations: ['cv_live'] })
    freshView('cv_live')
    requested('rn_old', 'pr_old', 500)
    stubHistory({ runId: 'rn_after', seq: 3, request: null })
    ;(client as unknown as { opts: { onResync: () => void } }).opts.onResync()
    for (let i = 0; i < 100 && viewOf('cv_live').runId !== 'rn_after'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    expect(viewOf('cv_live').runId).toBe('rn_after')
    requested('rn_after', 'pr_after', 4)
    expect(viewOf('cv_live').request).toMatchObject({ requestId: 'pr_after' })
  })
})

/**
 * 模型目录是配置的派生状态，读取最新配置后同步重新计算。
 *
 * 各组件各自缓存一份时的实测后果：设置页校准思考后写回了配置，
 * 输入区的目录仍是启动时获取的，档位需整页重新加载后才出现。
 */
describe('读取配置后模型目录随之重新计算', () => {
  test('外部配置增删模型后，设置与画布使用同一份最新模型列表', async () => {
    const originalApi = client.api
    let diskIds = ['video-a', 'video-b']
    let adoptedIds = [...diskIds]
    client.api = async <T>(path: string): Promise<T> => {
      if (path === '/api/config') {
        adoptedIds = [...diskIds]
        return {
          config: {
            providers: {
              relay: {
                kind: 'openai_chat_completions',
                hasApiKey: true,
                models: {},
                media: Object.fromEntries(diskIds.map((id) => [id, { kind: 'openai_videos' }])),
              },
            },
          },
          path: '',
          notices: [],
          problems: [],
        } as T
      }
      if (path === '/api/models') {
        return {
          providers: [],
          media: adoptedIds.map((id) => ({ provider: 'relay', id, output: 'video' })),
          mediaLibrary: [],
          library: [],
        } as T
      }
      throw new Error(`unexpected ${path}`)
    }
    try {
      await reloadModelCatalog()
      expect(modelCatalog()?.media.map((m) => m.id)).toEqual(diskIds)
      diskIds = ['video-c', 'video-d', 'video-e', 'video-f']
      const fresh = await loadServerConfig()
      expect(Object.keys(fresh.config.providers.relay!.media!)).toEqual(diskIds)
      expect(modelCatalog()?.media.map((m) => m.id)).toEqual(diskIds)
    } finally {
      client.api = originalApi
    }
  })

  test('保存后获取的目录是保存后的版本', async () => {
    const calls: string[] = []
    let levels = ['low']
    // 与前几组相同，直接替换 `client.api`：本用例测试重新计算的触发方与时机，
    // 不测试 HTTP 层。
    ;(client as unknown as { api: (p: string, init?: RequestInit) => Promise<unknown> }).api =
      async (p: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${p}`)
        if (p.startsWith('/api/models')) {
          return {
            providers: [{ name: 'p', models: [{ id: 'm', label: 'm', effortLevels: levels }] }],
            active: { provider: 'p', model: 'm' },
            library: [],
          }
        }
        if (p.startsWith('/api/config')) {
          return {
            config: { active: { provider: 'p', model: 'm' }, providers: {} },
            path: '',
            notices: [],
            problems: [],
          }
        }
        throw new Error(`未替换的接口：${p}`)
      }

    levels = ['low', 'high']
    await saveServerConfig({ active: { provider: 'p', model: 'm' }, providers: {} } as never)

    expect(modelCatalog()?.providers[0]?.models[0]?.effortLevels).toEqual(['low', 'high'])
    // 目录在保存之后获取：顺序相反时取得的是落盘前的版本，界面如同保存未生效。
    expect(calls.indexOf('GET /api/models')).toBeGreaterThan(calls.indexOf('PUT /api/config'))
  })

  test.each([true, false])(
    '首次握手与目录请求并行，重连重新读取，首个请求成功：%s',
    async (success) => {
      const original = client.api
      const connection = state.connection
      const first = Promise.withResolvers<void>()
      let reads = 0
      client.api = (async (path: string) => {
        if (path !== '/api/models') throw new Error(path)
        if (++reads === 1) {
          await first.promise
          if (!success) throw new Error('尚未就绪')
        }
        return { providers: [], media: [{ id: String(reads) }], library: [] }
      }) as typeof original
      setState('connection', 'connecting')
      const stop = observeModelCatalog()
      try {
        const response = reloadModelCatalog()
        setState('connection', 'ready')
        expect(reads).toBe(1)
        first.resolve()
        await response
        await new Promise((r) => setTimeout(r, 0))
        const initial = success ? 1 : 2
        expect(reads).toBe(initial)
        expect(modelCatalog()?.media[0]?.id).toBe(String(initial))
        setState('connection', 'reconnecting')
        setState('connection', 'ready')
        await new Promise((r) => setTimeout(r, 0))
        expect(modelCatalog()?.media[0]?.id).toBe(String(initial + 1))
      } finally {
        stop()
        client.api = original
        setState('connection', connection)
      }
    },
  )

  /** 原始失败形状：服务端同步云端型号清单后写入配置，界面的目录保持为首次读取的内容，重新加载页面才更新。 */
  test('收到 config.changed 后重新读取目录', async () => {
    const originalApi = client.api
    let ids = ['a']
    client.api = async <T>(path: string): Promise<T> => {
      if (path === '/api/models') {
        return {
          providers: [],
          media: ids.map((id) => ({ provider: 'p', id, output: 'video' })),
          mediaLibrary: [],
          library: [],
        } as T
      }
      throw new Error(`unexpected ${path}`)
    }
    const stop = observeModelCatalog()
    try {
      await reloadModelCatalog()
      ids = ['a', 'b']
      applyEvent({ seq: 9001, at: 0, event: { type: 'config.changed' } } as never)
      await new Promise((r) => setTimeout(r, 0))
      expect(modelCatalog()?.media.map((m) => m.id)).toEqual(['a', 'b'])
    } finally {
      stop()
      client.api = originalApi
    }
  })
})

/**
 * 工具卡的实时输出（`store/events/tools.ts` 的 `tool.delta`）。
 *
 * 断言采用原始失败形状：`tool.delta` 的 stepId 为空串时（服务端装配执行上下文
 * 时尚无 step），此处 `find` 无法匹配任何条目，`if (!item) return` 将整条通道
 * 静默丢弃：命令运行期间卡片始终为空，而事件持续发送。
 */
describe('工具卡按 stepId 认领实时输出', () => {
  const started = (stepId: string) =>
    ({
      seq: 1,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'tool.started',
        runId: 'run_1',
        stepId,
        toolCallId: 'call_1',
        toolName: 'run_command',
        batchId: 'b_1',
        callIndex: 0,
        waveIndex: 0,
        args: { command: 'npm test' },
        action: {
          kind: 'run',
          head: '命令执行',
          verb: '运行',
          object: 'npm test',
          target: 'npm test',
        },
      },
    }) as never

  const delta = (stepId: string, text: string) =>
    ({
      seq: 2,
      at: 0,
      conversationId: 'cv_now',
      event: { type: 'tool.delta', runId: 'run_1', stepId, channel: 'stdout', delta: text },
    }) as never

  const finished = (stepId: string) =>
    ({
      seq: 3,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'tool.finished',
        runId: 'run_1',
        stepId,
        toolCallId: 'call_1',
        status: 'success',
        outcome: { kind: 'run', status: 'success' },
        durationMs: 1,
      },
    }) as never

  /**
   * 中途输出合帧后写入（同一档内的若干段合并为一次），因此此处用一个会清空缓冲的
   * 事件断言，而不是等待定时器：任何需要读取 transcript 的事件之前都会先写入。
   */
  test('写入 tool.started 创建的卡片', () => {
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    applyEvent(started('st_tool_1'))
    applyEvent(delta('st_tool_1', '第一行\n'))
    applyEvent(delta('st_tool_1', '第二行\n'))
    applyEvent(finished('st_tool_1'))
    expect(transcript().find((t) => t.id === 'st_tool_1')?.stdout).toBe('第一行\n第二行\n')
  })

  /**
   * 原始失败形状：用户要求「打开画布」，工具层没有能打开面板的工具，模型操作 qywork 自身的窗口，共执行 14 次桌面调用。
   * 界面在当前会话的 open_in_panel 成功时打开该文件；其他会话的与失败的不打开。
   */
  /** 原始失败形状：模型启用 MCP 服务或创建角色之后，打开着的 MCP 设置页与智能体设置页显示旧状态。 */
  test('修改扩展的工具执行完毕后设置页重新读取：含启用 MCP 服务与创建角色', () => {
    setState({ activeConversation: 'cv_ext' })
    freshView('cv_ext')
    for (const [i, toolName] of ['enable_mcp_server', 'define_role'].entries()) {
      const before = extensionsRevision()
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: 'cv_ext',
        event: {
          type: 'tool.started',
          runId: 'run_1',
          stepId: `st_ext_${i}`,
          toolCallId: `st_ext_${i}`,
          toolName,
          batchId: 'b_1',
          callIndex: 0,
          waveIndex: 0,
          args: {},
          action: { kind: 'edit', head: 'MCP 管理', verb: '启用', object: 'x', target: 'x' },
        },
      } as never)
      applyEvent({
        seq: 2,
        at: 0,
        conversationId: 'cv_ext',
        event: {
          type: 'tool.finished',
          runId: 'run_1',
          stepId: `st_ext_${i}`,
          toolCallId: `st_ext_${i}`,
          status: 'success',
          outcome: { status: 'success', executed: true, message: 'ok' },
          durationMs: 1,
        },
      } as never)
      expect(extensionsRevision()).toBe(before + 1)
    }
  })

  test('当前会话的 open_in_panel 成功时在右侧面板打开该文件', () => {
    setWorkspace(WS_A)
    setOpenFile(null)
    const open = (cid: string, stepId: string, status: 'success' | 'failure', path: string) => {
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: cid,
        event: {
          type: 'tool.started',
          runId: 'run_1',
          stepId,
          toolCallId: stepId,
          toolName: 'open_in_panel',
          batchId: 'b_1',
          callIndex: 0,
          waveIndex: 0,
          args: { path },
          action: { kind: 'read', head: '文件读写', verb: '读取', object: path, target: path },
        },
      } as never)
      applyEvent({
        seq: 2,
        at: 0,
        conversationId: cid,
        event: {
          type: 'tool.finished',
          runId: 'run_1',
          stepId,
          toolCallId: stepId,
          status,
          outcome: { kind: 'read', status, data: { path } },
          durationMs: 1,
        },
      } as never)
    }
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    freshView('cv_other')
    open('cv_other', 'st_o', 'success', '作品/别处.png')
    open('cv_now', 'st_f', 'failure', '作品/失败.png')
    expect(openFile()).toBe(null)
    open('cv_now', 'st_1', 'success', '作品/签收/封面.png')
    expect(openFile()).toBe('作品/签收/封面.png')
    expect(sidePanel()).toBe('files')
    // 窄屏与宽屏相同：成功后直接打开。
    const originalMatch = globalThis.matchMedia
    globalThis.matchMedia = ((query: string) =>
      ({ matches: query === '(max-width: 820px)', media: query }) as MediaQueryList) as never
    try {
      open('cv_now', 'st_2', 'success', '作品/窄屏.png')
    } finally {
      globalThis.matchMedia = originalMatch
    }
    expect(openFile()).toBe('作品/窄屏.png')
  })

  /**
   * 对话中切换宠物：当前会话的 `pet` 工具 apply 成功时交给宠物模块切换（`petApply`）；
   * 其他会话的、失败的、以及不带 `applied` 的 save 结果都不触发切换。
   */
  test('当前会话的 pet apply 成功时请求切换宠物', async () => {
    const { petApply } = await import('./store/appearance/pet.ts')
    const call = (
      cid: string,
      stepId: string,
      status: 'success' | 'failure',
      data: Record<string, unknown>,
    ) => {
      applyEvent({
        seq: 1,
        at: 0,
        conversationId: cid,
        event: {
          type: 'tool.started',
          runId: 'run_1',
          stepId,
          toolCallId: stepId,
          toolName: 'pet',
          batchId: 'b_1',
          callIndex: 0,
          waveIndex: 0,
          args: { action: 'apply' },
          action: { kind: 'call', head: '文件读写', verb: '调用', object: null, target: null },
        },
      } as never)
      applyEvent({
        seq: 2,
        at: 0,
        conversationId: cid,
        event: {
          type: 'tool.finished',
          runId: 'run_1',
          stepId,
          toolCallId: stepId,
          status,
          outcome: { kind: 'call', status, data },
          durationMs: 1,
        },
      } as never)
    }
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    freshView('cv_other')
    const before = petApply()
    call('cv_other', 'pt_o', 'success', { applied: 'cat' })
    call('cv_now', 'pt_f', 'failure', { applied: 'cat' })
    call('cv_now', 'pt_save', 'success', { id: 'cat' })
    expect(petApply()).toBe(before)
    call('cv_now', 'pt_a', 'success', { applied: 'cat' })
    expect(petApply()?.id).toBe('cat')
    call('cv_now', 'pt_n', 'success', { applied: null })
    expect(petApply()?.id).toBeNull()
  })

  /** 接口拒绝了包含图片的请求：事件只标记它列出的卡片，标记显示在对应的「读取文件」行上。 */
  test('图片未送达的事件标记对应的卡片', () => {
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    applyEvent(started('st_tool_1'))
    applyEvent(finished('st_tool_1'))
    applyEvent(started('st_tool_2'))
    applyEvent(finished('st_tool_2'))
    applyEvent({
      seq: 4,
      at: 0,
      conversationId: 'cv_now',
      event: {
        type: 'tool.images_undelivered',
        runId: 'run_1',
        stepIds: ['st_tool_1'],
        noticeId: 'warn',
        message: '图片未发送',
      },
    } as never)
    expect(transcript().find((t) => t.id === 'st_tool_1')?.imagesUndelivered).toBe(true)
    expect(transcript().at(-1)).toEqual({ id: 'warn', kind: 'imageWarning', text: '图片未发送' })
    expect(transcript().find((t) => t.id === 'st_tool_2')).not.toHaveProperty('imagesUndelivered')
  })

  /**
   * 无法识别归属时丢弃，不要改为写入最后一张正在运行的卡片：
   * 一批中可以有多个工具同时运行，写错卡片的输出比没有输出更难排查。
   */
  test('无法识别 stepId 的输出一律不写入卡片', () => {
    setState({ activeConversation: 'cv_now' })
    freshView('cv_now')
    applyEvent(started('st_tool_1'))
    applyEvent(delta('', '认不出归属的一行\n'))
    applyEvent(finished('st_tool_1'))
    expect(transcript().find((t) => t.id === 'st_tool_1')?.stdout).toBeUndefined()
  })
})

/**
 * 结束分两帧：`run.finished` 写入收尾条并交接读数，`conversation.busy` 随后才置为闲。
 * 中间一帧若按忙闲判定，会话流末尾的同一位置会上下显示两条读数条。
 */
describe('收尾条写入即视为本轮结束，不等待忙闲', () => {
  // 事件流的序号只增不减：固定序号会使后到的开始事件被判为已折叠的旧事件。
  let seq = 0
  const started = (runId: string) =>
    ({
      seq: ++seq,
      at: 0,
      conversationId: 'cv_tail',
      event: {
        type: 'run.started',
        runId,
        conversationId: 'cv_tail',
        model: 'm',
        userMessageId: null,
        startedAt: 0,
      },
    }) as never

  const finished = (runId: string) =>
    ({
      seq: ++seq,
      at: 0,
      conversationId: 'cv_tail',
      event: {
        type: 'run.finished',
        runId,
        status: 'done',
        stopReason: 'completed',
        usage: null,
        stepCount: 1,
        durationMs: 5,
        fileChanges: [],
      },
    }) as never

  const fresh = () => {
    setState({
      activeConversation: 'cv_tail',
      busyConversations: ['cv_tail'],
      lastRunId: null,
    })
    freshView('cv_tail')
  }

  test('运行期间不视为结束', () => {
    fresh()
    applyEvent(started('run_a'))
    expect(runClosed()).toBe(false)
  })

  test('收尾条写入即视为结束，此时忙状态尚未清除', () => {
    fresh()
    applyEvent(started('run_a'))
    applyEvent(finished('run_a'))
    expect(isRunning()).toBe(true)
    expect(runClosed()).toBe(true)
  })

  test('下一轮开始后不再视为结束', () => {
    fresh()
    applyEvent(started('run_a'))
    applyEvent(finished('run_a'))
    applyEvent(started('run_b'))
    expect(runClosed()).toBe(false)
  })

  /**
   * 另一端不能一并清除：按下回车到 `run.started` 之间，读数条必须存在
   * （它显示「正在请求…」，这是用户唯一的反馈）。
   */
  test('按下回车后、run.started 之前，实时读数条保持显示', () => {
    fresh()
    applyEvent(started('run_a'))
    applyEvent(finished('run_a'))
    setState('busyConversations', [])
    // 指令必须实际发出：不替换 `client.send` 时此处没有连接，它会立即返回
    // `not_ready` 并冲销乐观置忙，那属于断线场景，不是本用例测试的阶段。
    const before = client.send
    client.send = () => true
    try {
      sendMessage('接着干')
    } finally {
      ;(client as unknown as { send: typeof before }).send = before
    }
    expect(isRunning()).toBe(true)
    expect(runClosed()).toBe(false)
  })

  /**
   * 服务端自行发起的轮次（目标自动继续、定时触发、跟进消息自动发送）没有客户端乐观插入，
   * 会话流末尾仍是上一轮的收尾条，而新的一轮确实在运行。按末条的 kind 判定会遗漏它。
   */
  test('流尾是上一轮的收尾条时，新的一轮仍算作运行中', () => {
    fresh()
    applyEvent(started('run_a'))
    applyEvent(finished('run_a'))
    applyEvent(started('run_b'))
    expect(transcript()[transcript().length - 1]?.kind).toBe('run')
    expect(runClosed()).toBe(false)
  })
})

describe('停止按会话寻址', () => {
  const capture = () => {
    const sent: { type: string; conversationId?: string }[] = []
    const before = client.send
    client.send = (cmd) => {
      sent.push(cmd)
      return true
    }
    return {
      // 切换会话的订阅指令与中断指令都经由 `client.send`，此处只检查中断指令。
      interrupts: () => sent.filter((c) => c.type === 'conversation.interrupt'),
      restore: () => {
        ;(client as unknown as { send: typeof before }).send = before
      },
    }
  }

  test('发送的是当前会话的中断指令', () => {
    const { interrupts, restore } = capture()
    try {
      setState({ activeConversation: 'cv_stop' })
      interrupt()
    } finally {
      restore()
    }
    expect(interrupts()).toEqual([{ type: 'conversation.interrupt', conversationId: 'cv_stop' }])
  })

  /** 没有打开任何会话时无法点击停止按钮，也不应发出指令。 */
  test('没有活动会话时不发送', () => {
    const { interrupts, restore } = capture()
    try {
      setState({ activeConversation: null })
      interrupt()
    } finally {
      restore()
    }
    expect(interrupts()).toEqual([])
  })
})

/**
 * 回执与用户输入在 wire 上都是 user 角色，只能通过 `origin` 区分。两条投影路径各锁定一次：
 * 开始一轮的回执写入 `messages.origin`，run 内注入的回执写入 step 的 `payload.origin`。
 */
describe('带 origin 的用户消息折叠为回执条目', () => {
  const CV = 'cv_receipt'
  const run = {
    id: 'rn_1',
    userMessageId: 'ms_1',
    createdAt: 1,
    finishedAt: 9,
    stopReason: 'completed',
    status: 'done',
    usage: null,
    errorMessage: null,
  }

  const message = (id: string, content: string, origin: string | null) => ({
    id,
    conversationId: CV,
    role: 'user',
    content,
    attachments: [],
    origin,
    createdAt: 1,
  })

  const userStep = (id: string, content: string, payload: Record<string, unknown>) => ({
    id,
    runId: 'rn_1',
    seq: 1,
    kind: 'user',
    toolName: null,
    content,
    payload,
    status: 'done',
    createdAt: 2,
    durationMs: null,
  })

  const stub = (messages: unknown[], steps: unknown[]) => {
    const before = client.api
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        return {
          messages,
          runs: [run],
          steps,
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      throw new Error('没有上下文面板')
    }
    return () => {
      ;(client as unknown as { api: typeof before }).api = before
    }
  }

  const load = async (messages: unknown[], steps: unknown[]) => {
    setState({ activeConversation: CV, busyConversations: [] })
    freshView(CV)
    const restore = stub(messages, steps)
    try {
      await reloadActiveConversation()
    } finally {
      restore()
    }
  }

  test('开始一轮的回执不渲染为气泡，用户输入仍为气泡', async () => {
    await load(
      [
        message('ms_1', '为什么动不了', null),
        message('ms_2', '[子 agent 回执] 外部 CLI claude 已返回', 'subagent'),
      ],
      [],
    )
    expect(transcript().map((t) => t.kind)).toEqual(['user', 'run', 'receipt'])
    expect(transcript().at(-1)).toMatchObject({
      kind: 'receipt',
      origin: 'subagent',
      text: '[子 agent 回执] 外部 CLI claude 已返回',
    })
  })

  test('run 内注入的消息按 payload.origin 区分，同一轮中两种消息并存', async () => {
    await load(
      [message('ms_1', '为什么动不了', null)],
      [
        userStep('st_receipt', '[workflow 回执] 检查点 主会话审查 的上游已经全部返回', {
          kind: 'user',
          origin: 'workflow',
        }),
        { ...userStep('st_human', '接着干', { kind: 'user' }), seq: 2 },
      ],
    )
    expect(transcript().map((t) => t.kind)).toEqual(['user', 'receipt', 'user', 'run'])
    expect(transcript()[1]).toMatchObject({ kind: 'receipt', origin: 'workflow' })
  })
})

/**
 * 服务端判定是否排队的依据是「是否存在 run」（`runs.hasRun`），而忙状态包含正在运行的子 agent。
 * 按忙状态判定时，只有子 agent 在运行时用户发送的消息在界面上进入队列卡片，
 * 服务端却立即开始了一轮。
 */
describe('轮次交接时发送消息的队列状态', () => {
  const CV = 'cv_send'
  const runItem = {
    id: 'run_rn_1',
    kind: 'run',
    text: '',
    run: {
      runId: 'rn_1',
      stopReason: 'completed',
      usage: null,
      startedAt: 1,
      endedAt: 2,
      errorMessage: null,
    },
  }

  const seed = (tail: unknown[]) => {
    setState({ activeConversation: CV, busyConversations: [CV], lastRunId: 'rn_1', followUps: [] })
    freshView(CV)
    setState('views', CV, 'transcript', tail as never)
    const before = client.send
    client.send = () => true
    return () => {
      ;(client as unknown as { send: typeof before }).send = before
    }
  }

  test('收尾条位于会话流末尾时，消息进入会话流，不显示乐观队列卡片', () => {
    const restore = seed([runItem])
    try {
      sendMessage('再看一眼那个文件')
    } finally {
      restore()
    }
    expect(state.followUps).toEqual([])
    expect(transcript().at(-1)).toMatchObject({ kind: 'user', text: '再看一眼那个文件' })
  })

  test('末段正文时按发送，服务端已直接开始下一轮，只移除对应的乐观卡片', () => {
    const restore = seed([{ id: 'st_text', kind: 'text', text: '即将完成' }])
    try {
      sendMessage('继续', undefined, true)
      sendMessage('继续', undefined, true)
    } finally {
      restore()
    }
    const [first, second] = state.followUps
    expect(state.followUps).toHaveLength(2)
    applyEvent({
      seq: 1,
      at: 1,
      conversationId: CV,
      event: { type: 'run.finished', runId: 'rn_1', status: 'done', stopReason: 'completed' },
    } as never)
    applyEvent({
      seq: 2,
      at: 2,
      conversationId: CV,
      event: {
        type: 'run.started',
        conversationId: CV,
        runId: 'rn_2',
        startedAt: 2,
        model: 'm',
        clientRequestId: first!.id,
        userMessageId: 'ms_2',
        userMessage: { content: '继续' },
      },
    } as never)
    expect(state.followUps.map((f) => f.id)).toEqual([second!.id])
    expect(
      transcript()
        .filter((t) => t.kind === 'user')
        .map((t) => t.id),
    ).toEqual(['ms_2'])
  })

  test('run 仍在运行时正常排队', () => {
    const restore = seed([{ id: 'st_text', kind: 'text', text: '在查了' }])
    try {
      sendMessage('顺带看看日志')
    } finally {
      restore()
    }
    expect(state.followUps.map((f) => f.content)).toEqual(['顺带看看日志'])
    expect(transcript().at(-1)).toMatchObject({ kind: 'text' })
  })
})

/**
 * 实时到达的帧与刷新后折叠出的条目必须 id 相同、形态相同。
 * 只在一处区分时，回执在页面打开期间显示为用户气泡，刷新一次后才变为回执行。
 */
describe('实时到达的回执同样建为回执条目', () => {
  const CV = 'cv_receipt_live'
  const RECEIPT = '[子 agent 回执] 临时 查资料 已返回'

  const frame = (event: Record<string, unknown>) =>
    ({ seq: 1, at: 0, conversationId: CV, event }) as never

  const open = () => {
    setState({ activeConversation: CV, busyConversations: [CV], lastRunId: null, followUps: [] })
    freshView(CV)
  }

  const injected = (stepId: string, content: string, origin?: string) =>
    frame({
      type: 'message.injected',
      runId: 'rn_1',
      stepId,
      followUpId: `q_${stepId}`,
      content,
      ...(origin ? { origin } : {}),
    })

  const started = (userMessageId: string, content: string, origin?: string) =>
    frame({
      type: 'run.started',
      runId: 'rn_1',
      conversationId: CV,
      model: 'm',
      userMessageId,
      startedAt: 0,
      userMessage: { content, ...(origin ? { origin } : {}) },
    })

  test('run 内注入的回执为回执行，用户输入仍为气泡', () => {
    open()
    applyEvent(injected('st_receipt', RECEIPT, 'subagent'))
    applyEvent(injected('st_human', '接着干'))
    expect(transcript().map((t) => t.kind)).toEqual(['receipt', 'user'])
    expect(transcript()[0]).toMatchObject({ id: 'st_receipt', origin: 'subagent' })
  })

  test('由回执开始的一轮不经过气泡对齐，直接建为回执行', () => {
    open()
    applyEvent(started('ms_1', '[workflow 回执] 检查点 主会话审查 的上游已经全部返回', 'workflow'))
    expect(transcript().map((t) => t.kind)).toEqual(['receipt'])
    expect(transcript()[0]).toMatchObject({ id: 'ms_1', origin: 'workflow' })
  })

  test('刷新后从账本折叠出的是同一条目，不产生第二条', async () => {
    open()
    applyEvent(started('ms_1', RECEIPT, 'subagent'))
    applyEvent(injected('st_receipt', RECEIPT, 'subagent'))
    setState('busyConversations', [])

    const before = client.api
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        return {
          messages: [
            {
              id: 'ms_1',
              conversationId: CV,
              role: 'user',
              content: RECEIPT,
              attachments: [],
              origin: 'subagent',
              createdAt: 1,
            },
          ],
          runs: [
            {
              id: 'rn_1',
              userMessageId: 'ms_1',
              createdAt: 1,
              finishedAt: 9,
              stopReason: 'completed',
              status: 'done',
              usage: null,
              errorMessage: null,
            },
          ],
          steps: [
            {
              id: 'st_receipt',
              runId: 'rn_1',
              seq: 1,
              kind: 'user',
              toolName: null,
              content: RECEIPT,
              payload: { kind: 'user', origin: 'subagent' },
              status: 'done',
              createdAt: 2,
              durationMs: null,
            },
          ],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      throw new Error('没有上下文面板')
    }
    try {
      await reloadActiveConversation()
    } finally {
      ;(client as unknown as { api: typeof before }).api = before
    }

    expect(transcript().map((t) => t.id)).toEqual(['ms_1', 'st_receipt', 'run_rn_1'])
    expect(transcript().map((t) => t.kind)).toEqual(['receipt', 'receipt', 'run'])
  })
})

/**
 * 思考流经由合帧器（`store/events/run.ts` 的 `thinking.delta`）：每帧合并写入一次，不逐 token 写入。
 * 正文到达时先写入积压的思考，否则同一次回复中思考会排在正文之后。
 */
describe('思考流合帧', () => {
  const think = (stepId: string, delta: string) =>
    ({
      seq: 1,
      at: 0,
      conversationId: 'cv_think',
      event: { type: 'thinking.delta', runId: 'run_1', stepId, delta },
    }) as never
  const text = (stepId: string, delta: string) =>
    ({
      seq: 2,
      at: 0,
      conversationId: 'cv_think',
      event: { type: 'text.delta', runId: 'run_1', stepId, delta },
    }) as never

  test('多段思考合并为一条，正文到达时先写入', () => {
    setState({ activeConversation: 'cv_think' })
    freshView('cv_think')
    applyEvent(think('st_think', '先想'))
    applyEvent(think('st_think', '再想'))
    // 仍在缓冲中，尚未写入 transcript。
    expect(viewOf('cv_think').transcript.find((t) => t.id === 'st_think')).toBeUndefined()
    applyEvent(text('st_text', '完成'))
    const items = viewOf('cv_think').transcript
    const thinking = items.findIndex((t) => t.id === 'st_think')
    expect(items[thinking]?.text).toBe('先想再想')
    // 正文仍在节拍器中或已写在思考之后，思考不得排在正文之后。
    const textAt = items.findIndex((t) => t.id === 'st_text')
    expect(textAt === -1 || textAt > thinking).toBe(true)
    // 正文仍积压在节拍器中，不丢弃时其定时器会阻止进程退出。
    discardPace()
  })
})

/**
 * 变更面板的数据：账本页（`/changes`）与实时回执（`tool.finished`）必须合并为同一份。
 *
 * 锁定三项：首页请求进行中到达的写入不丢失也不重复；未获取过面板数据时实时回执不追加；
 * 只在有游标时请求下一页。
 */
describe('变更面板：账本页与实时回执合并为同一份', () => {
  const change = (path: string, additions: number, deletions: number) => ({
    path,
    changeType: 'modified',
    additions,
    deletions,
  })
  const wireStep = (id: string, path: string, additions: number, deletions: number) => ({
    id,
    toolName: 'edit_file',
    args: { path },
    fileChanges: [change(path, additions, deletions)],
    via: null,
  })
  const finished = (stepId: string, path: string, additions: number, deletions: number) =>
    ({
      seq: 1,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'tool.finished',
        runId: 'rn_1',
        stepId,
        toolCallId: 'c',
        status: 'success',
        outcome: {
          status: 'success',
          executed: true,
          message: '',
          fileChanges: [change(path, additions, deletions)],
        },
        durationMs: 1,
      },
    }) as never
  /** 一次实时回执，变更类型可任选：折叠规则按变更类型分档。 */
  const changed = (stepId: string, path: string, changeType: 'created' | 'deleted') =>
    ({
      seq: 1,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'tool.finished',
        runId: 'rn_1',
        stepId,
        toolCallId: 'c',
        status: 'success',
        outcome: {
          status: 'success',
          executed: true,
          message: '',
          fileChanges: [{ path, changeType }],
        },
        durationMs: 1,
      },
    }) as never
  const runFinished = (runId: string) =>
    ({
      seq: 2,
      at: 0,
      conversationId: 'cv_1',
      event: {
        type: 'run.finished',
        runId,
        status: 'done',
        stopReason: 'completed',
        usage: null,
        stepCount: 1,
        durationMs: 5,
        fileChanges: [],
      },
    }) as never
  const toolItem = (id: string, path: string) => ({
    id,
    kind: 'tool' as const,
    text: '',
    toolName: 'edit_file',
    args: { path },
    status: 'running' as const,
  })
  const stubApi = (handler: (path: string) => Promise<unknown>) => {
    const before = client.api
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = handler
    return () => {
      ;(client as unknown as { api: typeof client.api }).api = before
    }
  }

  test('首页请求进行中到达的写入：页中已有的去重，页中没有的并入，合计只累加页中没有的部分', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    setState('views', 'cv_1', 'transcript', [
      { id: 'ms_1', kind: 'user', text: '改 a' },
      toolItem('st_1', 'a.ts'),
      toolItem('st_2', 'b.ts'),
    ])
    setState('views', 'cv_1', 'runUserMessageId', 'ms_1')
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const restore = stubApi(async (p) => {
      if (!p.includes('/changes')) throw new Error('意外请求 ' + p)
      await gate
      return {
        turns: [
          {
            userMessageId: 'ms_1',
            text: '改 a',
            origin: null,
            createdAt: 1,
            steps: [wireStep('st_1', 'a.ts', 3, 1)],
          },
        ],
        totals: { paths: ['a.ts'], additions: 3, deletions: 1 },
        nextCursor: null,
        live: NO_LIVE,
      }
    })
    try {
      const loading = loadConversationChanges('cv_1')
      expect(viewOf('cv_1').changes?.loading).toBe('initial')
      applyEvent(finished('st_1', 'a.ts', 3, 1))
      applyEvent(finished('st_2', 'b.ts', 2, 0))
      release()
      await loading
      const changes = viewOf('cv_1').changes
      expect(changes?.loading).toBeNull()
      expect(changes?.error).toBeNull()
      expect(changes?.turns.map((t) => [t.text, t.steps.map((s) => s.id)])).toEqual([
        ['改 a', ['st_1', 'st_2']],
      ])
      expect(changes?.totals).toEqual({ paths: ['a.ts', 'b.ts'], additions: 5, deletions: 1 })
      // 再次到达同一条回执：不重复计入
      applyEvent(finished('st_2', 'b.ts', 2, 0))
      expect(viewOf('cv_1').changes?.totals.additions).toBe(5)
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('未获取过面板数据时回执不追加；获取后，新一轮的写入按 run.started 的用户消息新建一节并置于最前', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    setState('views', 'cv_1', 'transcript', [
      { id: 'ms_1', kind: 'user', text: '改 a' },
      toolItem('st_1', 'a.ts'),
    ])
    setState('views', 'cv_1', 'runUserMessageId', 'ms_1')
    applyEvent(finished('st_1', 'a.ts', 1, 0))
    expect(viewOf('cv_1').changes).toBeNull()

    const restore = stubApi(async () => ({
      turns: [
        {
          userMessageId: 'ms_1',
          text: '改 a',
          origin: null,
          createdAt: 1,
          steps: [wireStep('st_1', 'a.ts', 1, 0)],
        },
      ],
      totals: { paths: ['a.ts'], additions: 1, deletions: 0 },
      nextCursor: null,
      live: NO_LIVE,
    }))
    try {
      await loadConversationChanges('cv_1')
      applyEvent({
        seq: 2,
        at: 0,
        conversationId: 'cv_1',
        event: {
          type: 'run.started',
          runId: 'rn_2',
          conversationId: 'cv_1',
          model: 'm',
          userMessageId: 'ms_2',
          startedAt: 0,
          userMessage: { content: '再改' },
        },
      } as never)
      setState('views', 'cv_1', 'transcript', (items) => [...items, toolItem('st_2', 'a.ts')])
      applyEvent(finished('st_2', 'a.ts', 4, 2))
      const changes = viewOf('cv_1').changes
      expect(changes?.turns.map((t) => [t.userMessageId, t.text, t.steps.length])).toEqual([
        ['ms_2', '再改', 1],
        ['ms_1', '改 a', 1],
      ])
      expect(changes?.totals).toEqual({ paths: ['a.ts'], additions: 5, deletions: 2 })
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('翻页：有游标时才发送请求，新页追加在末尾；到达末页后不再发送', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    const requested: string[] = []
    const restore = stubApi(async (p) => {
      requested.push(p)
      if (p.includes('before=ms_1')) {
        return {
          turns: [{ userMessageId: 'ms_0', text: '最早', origin: null, createdAt: 0, steps: [] }],
          totals: { paths: ['a.ts'], additions: 2, deletions: 0 },
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      return {
        turns: [{ userMessageId: 'ms_1', text: '后来', origin: null, createdAt: 1, steps: [] }],
        totals: { paths: ['a.ts'], additions: 2, deletions: 0 },
        nextCursor: 'ms_1',
        live: NO_LIVE,
      }
    })
    try {
      await loadConversationChanges('cv_1')
      expect(viewOf('cv_1').changes?.nextCursor).toBe('ms_1')
      expect(await loadOlderConversationChanges('cv_1')).toBe(true)
      expect(viewOf('cv_1').changes?.turns.map((t) => t.text)).toEqual(['后来', '最早'])
      expect(viewOf('cv_1').changes?.nextCursor).toBeNull()
      expect(await loadOlderConversationChanges('cv_1')).toBe(false)
      expect(requested).toHaveLength(2)
      // 已获取过时不再获取
      await loadConversationChanges('cv_1')
      expect(requested).toHaveLength(2)
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('派发任务的节点进入终态时，重新获取最新一轮并替换，合计以账本为准', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    const requested: string[] = []
    let phase = 0
    const restore = stubApi(async (p) => {
      requested.push(p)
      if (phase === 0) {
        return {
          turns: [
            {
              userMessageId: 'ms_1',
              text: '派活',
              origin: null,
              createdAt: 1,
              steps: [wireStep('st_1', 'a.ts', 1, 0)],
            },
          ],
          totals: { paths: ['a.ts'], additions: 1, deletions: 0 },
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      return {
        turns: [
          {
            userMessageId: 'ms_1',
            text: '派活',
            origin: null,
            createdAt: 1,
            steps: [
              wireStep('st_1', 'a.ts', 1, 0),
              { ...wireStep('st_c', 'c.ts', 4, 4), via: { name: '写手' } },
            ],
          },
        ],
        totals: { paths: ['a.ts', 'c.ts'], additions: 5, deletions: 4 },
        nextCursor: null,
        live: NO_LIVE,
      }
    })
    try {
      await loadConversationChanges('cv_1')
      phase = 1
      applyEvent({
        seq: 3,
        at: 0,
        conversationId: 'cv_1',
        event: {
          type: 'team.member',
          runId: 'rn_1',
          stepId: 'st_w',
          nodeId: 'n1',
          state: { phase: 'done', label: '写手', subagentId: 'cv_child' },
        },
      } as never)
      for (let i = 0; i < 50 && requested.length < 2; i += 1) await Bun.sleep(5)
      expect(requested[1]).toContain('limit=1')
      await until(
        () => viewOf('cv_1').changes?.totals.additions === 5,
        '最新一轮的重新读取结果写入变更面板',
      )
      const changes = viewOf('cv_1').changes
      expect(changes?.turns.map((t) => t.steps.map((s) => [s.id, s.via?.name ?? null]))).toEqual([
        [
          ['st_1', null],
          ['st_c', '写手'],
        ],
      ])
      expect(changes?.totals).toEqual({ paths: ['a.ts', 'c.ts'], additions: 5, deletions: 4 })
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('本轮执行完毕：重新获取该节，创建后又删除的路径从行与合计中一并消失', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: ['cv_1'] })
    freshView('cv_1')
    const requested: string[] = []
    // 账本数据的行与合计均已折叠：该路径在本轮没有净效果，行与合计均不包含它。
    const restore = stubApi(async (p) => {
      requested.push(p)
      return {
        turns: [
          {
            userMessageId: 'ms_1',
            text: '跑一轮脚本',
            origin: null,
            createdAt: 1,
            steps: [wireStep('st_keep', 'keep.ts', 2, 0)],
          },
        ],
        totals: { paths: ['keep.ts'], additions: 2, deletions: 0 },
        nextCursor: null,
        live: NO_LIVE,
      }
    })
    try {
      await loadConversationChanges('cv_1')
      setState('views', 'cv_1', 'transcript', [
        { id: 'ms_1', kind: 'user', text: '跑一轮脚本' },
        toolItem('st_1', 'cache/a.bin'),
        toolItem('st_2', 'cache/a.bin'),
      ])
      setState('views', 'cv_1', 'runUserMessageId', 'ms_1')
      applyEvent(changed('st_1', 'cache/a.bin', 'created'))
      applyEvent(changed('st_2', 'cache/a.bin', 'deleted'))
      // 实时追加只加入到达的那一条：此时该路径仍在行中，也计入合计。
      expect(viewOf('cv_1').changes?.totals.paths).toContain('cache/a.bin')

      applyEvent(runFinished('rn_1'))
      for (let i = 0; i < 50 && requested.length < 2; i += 1) await Bun.sleep(5)
      await until(
        () => !viewOf('cv_1').changes?.totals.paths.includes('cache/a.bin'),
        '本轮的重新读取结果写入变更面板',
      )
      const changes = viewOf('cv_1').changes
      expect(requested[1]).toContain('limit=1')
      expect(changes?.turns.flatMap((t) => t.steps.map((s) => s.id))).toEqual(['st_keep'])
      expect(changes?.totals).toEqual({ paths: ['keep.ts'], additions: 2, deletions: 0 })
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('其他轮次的写入（后台命令结束时追加到更早一轮）：从首页重新读取，更早的分页随之替换；运行中一轮的写入不触发读取', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    const requested: string[] = []
    let phase = 0
    const turn = (id: string, text: string, steps: unknown[]) => ({
      userMessageId: id,
      text,
      origin: null,
      createdAt: 1,
      steps,
    })
    const restore = stubApi(async (p) => {
      requested.push(p)
      if (phase === 0 && p.includes('before=ms_2')) {
        return {
          turns: [turn('ms_1', '后台构建', [wireStep('st_1', 'a.ts', 1, 0)])],
          totals: { paths: ['a.ts', 'b.ts'], additions: 3, deletions: 0 },
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      if (phase === 0) {
        return {
          turns: [turn('ms_2', '再改', [wireStep('st_2', 'b.ts', 2, 0)])],
          totals: { paths: ['a.ts', 'b.ts'], additions: 3, deletions: 0 },
          nextCursor: 'ms_2',
          live: NO_LIVE,
        }
      }
      return {
        turns: [
          turn('ms_2', '再改', [wireStep('st_2', 'b.ts', 2, 0)]),
          turn('ms_1', '后台构建', [
            {
              ...wireStep('st_1', 'a.ts', 1, 0),
              fileChanges: [change('a.ts', 1, 0), { path: 'late.txt', changeType: 'created' }],
            },
          ]),
        ],
        totals: { paths: ['a.ts', 'b.ts', 'late.txt'], additions: 3, deletions: 0 },
        nextCursor: null,
        live: NO_LIVE,
      }
    })
    const fileChanged = (runId: string) =>
      applyEvent({
        seq: 5,
        at: 0,
        conversationId: 'cv_1',
        event: {
          type: 'file.changed',
          runId,
          changes: [{ path: 'late.txt', changeType: 'created' }],
        },
      } as never)
    try {
      await loadConversationChanges('cv_1')
      expect(await loadOlderConversationChanges('cv_1')).toBe(true)
      setState('views', 'cv_1', 'runId', 'rn_live')
      fileChanged('rn_live')
      expect(requested).toHaveLength(2)

      phase = 1
      fileChanged('rn_1')
      for (let i = 0; i < 50 && viewOf('cv_1').changes?.loading !== null; i += 1) await Bun.sleep(5)
      expect(requested).toHaveLength(3)
      expect(requested[2]).not.toContain('before=')
      const changes = viewOf('cv_1').changes
      expect(changes?.turns.map((t) => [t.userMessageId, t.steps.map((s) => s.id)])).toEqual([
        ['ms_2', ['st_2']],
        ['ms_1', ['st_1']],
      ])
      expect(changes?.turns[1]?.steps[0]?.fileChanges.map((c) => c.path)).toEqual([
        'a.ts',
        'late.txt',
      ])
      expect(changes?.totals.paths).toEqual(['a.ts', 'b.ts', 'late.txt'])
      expect(changes?.nextCursor).toBeNull()
    } finally {
      restore()
      dropView('cv_1')
    }
  })

  test('首页请求失败时有终态，再次调用即重试', async () => {
    setState({ activeConversation: 'cv_1', busyConversations: [] })
    freshView('cv_1')
    let fail = true
    const restore = stubApi(async () => {
      if (fail) throw new Error('网络断开')
      return {
        turns: [],
        totals: { paths: [], additions: 0, deletions: 0 },
        nextCursor: null,
        live: NO_LIVE,
      }
    })
    try {
      await loadConversationChanges('cv_1')
      expect(viewOf('cv_1').changes?.error).toBe('网络断开')
      expect(viewOf('cv_1').changes?.loading).toBeNull()
      fail = false
      await loadConversationChanges('cv_1')
      expect(viewOf('cv_1').changes?.error).toBeNull()
    } finally {
      restore()
      dropView('cv_1')
    }
  })
})

/**
 * 内置浏览器能力投影（`store/events/global.ts` 对 `browser.state` 的处理）。
 *
 * 原生宿主在应用启动之后才连接，握手时的能力中尚不包含它；`browser.state`
 * 是进程级事件，整份替换 `capabilities.browser`，界面据此决定是否显示浏览器入口。
 */
describe('内置浏览器能力投影', () => {
  const caps = (connected: boolean) =>
    ({
      sandbox: { backend: 'none', active: false, reason: '' },
      browser: { connected, runtimeSupported: connected },
    }) as never

  test('browser.state 整份替换能力投影，不是第二份状态', () => {
    setState('capabilities', caps(false))
    expect(state.capabilities?.browser.connected).toBe(false)
    applyEvent({
      seq: 2,
      at: 0,
      event: {
        type: 'browser.state',
        browser: { connected: true, runtimeSupported: true },
      },
    } as never)
    expect(state.capabilities?.browser.connected).toBe(true)
    expect(state.capabilities?.browser.runtimeSupported).toBe(true)
    // 同一投影中的其他字段不受影响。
    expect(state.capabilities?.sandbox.backend).toBe('none')
  })
})

describe('会话的辅助读取失败时显示原因', () => {
  const reset = (id: string) => {
    setWorkspace(WS_A)
    setState({ activeConversation: id, conversations: [], busyConversations: [], todos: [] })
    freshView(id)
  }
  const stubWith = async (fail: 'context' | 'queue') => {
    const { ApiError } = await import('./client.ts')
    ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p: string) => {
      if (p.includes('/history')) {
        return {
          messages: [],
          runs: [],
          steps: [],
          todos: [],
          workflowStarts: [],
          earlierTurns: [],
          nextCursor: null,
          live: NO_LIVE,
        }
      }
      if (p.includes('/context')) {
        if (fail === 'context') {
          throw new ApiError(409, p, '{"error":"会话绑定的接口或模型已不在配置中"}')
        }
        return { context: null }
      }
      if (p.includes('/queue')) {
        if (fail === 'queue') throw new ApiError(500, p, '{"error":"队列读取失败"}')
        return { queue: [], commands: [], goal: null }
      }
      throw new Error(`未预期请求：${p}`)
    }
  }

  /** 原始失败形状：会话绑定的接口已从配置中删除，上下文读数整体消失，没有任何说明。 */
  test('上下文占用读取失败时记录服务端原因，历史记录照常加载', async () => {
    reset('cv_ctx_fail')
    const apiBefore = client.api
    await stubWith('context')
    try {
      await reloadActiveConversation()
      expect(state.context).toBeNull()
      expect(explainApiError(state.contextError, '')).toBe('会话绑定的接口或模型已不在配置中')
      expect(viewOf('cv_ctx_fail').history.error).toBeNull()
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
      setState('contextError', null)
    }
  })

  /** 原始失败形状：队列读取失败按空队列处理，排队中的消息从界面上消失，没有任何提示。 */
  test('队列读取失败时整次加载显示报错，正文取服务端说明', async () => {
    reset('cv_queue_fail')
    const apiBefore = client.api
    await stubWith('queue')
    try {
      await reloadActiveConversation()
      expect(viewOf('cv_queue_fail').history.error?.message).toBe('队列读取失败')
    } finally {
      ;(client as unknown as { api: typeof client.api }).api = apiBefore
    }
  })
})
