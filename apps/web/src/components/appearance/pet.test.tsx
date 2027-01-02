/**
 * 覆盖 `lib/store/appearance/pet.ts`（心情推导、未查看结果、气泡、显示的消息与偏好）、`PetSprite.tsx`、
 * `lib/store/appearance/pet-window.ts`、`ComposerPet.tsx`、`PetFigure.tsx`、`PetWindow.tsx`、`PetBox.tsx`、
 * `pet-badge.ts`、`pet-view.ts` 与 `pet-default.ts`。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `settings/LoadState.test.tsx`。
 * 会话资料由 `fetch` 返回，用户输入摘要与终态经忙闲事件送达。
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function primary(...ids: string[]) {
  return ids.map(
    (id) =>
      ({
        id,
        title: id,
        parentConversationId: null,
        source: null,
      }) as import('@qywork/core').ConversationSummary,
  )
}

/** 会话 id → 会话行。未登记的会话返回 404。 */
const ledger = new Map<
  string,
  {
    title: string
    parent?: boolean
  }
>()

function running(
  store: typeof import('../../lib/store/index.ts'),
  conversationId: string,
  prompt?: string,
) {
  store.applyEvent({
    seq: 1,
    at: Date.now(),
    event: { type: 'conversation.busy', conversationId, busy: true, prompt },
  } as never)
}

function finish(
  store: typeof import('../../lib/store/index.ts'),
  conversationId: string,
  outcome?: import('@qywork/core').ConversationResult['outcome'],
  title = ledger.get(conversationId)?.title ?? '',
) {
  store.applyEvent({
    seq: 1,
    at: Date.now(),
    event: {
      type: 'conversation.busy',
      conversationId,
      busy: false,
      ...(outcome ? { result: { title, outcome } } : {}),
    },
  } as never)
}

function serveLedger(): void {
  globalThis.fetch = (async (input: string) => {
    const url = new URL(String(input), 'http://localhost')
    const m = /^\/api\/conversations\/([^/]+)$/.exec(url.pathname)
    const row = m ? ledger.get(decodeURIComponent(m[1] as string)) : undefined
    if (!m || !row) return new Response('{}', { status: 404 })
    return new Response(
      JSON.stringify({
        conversation: {
          id: m[1],
          title: row.title,
          parentConversationId: row.parent ? 'cv_p' : null,
        },
        workspace: { id: 'ws_x', rootPath: 'C:/x', name: 'x' },
      }),
    )
  }) as unknown as typeof fetch
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('宠物状态推导', () => {
  afterEach(async () => {
    const { dropResult, petResults } = await import('../../lib/store/appearance/pet.ts')
    for (const result of petResults()) dropResult(result.conversationId)
  })

  test('相邻会话完成时首条气泡按时展示，后续结果按顺序显示，已重新运行的会话不再提醒', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [] })
    jest.useFakeTimers()
    const stop = store.observePet()
    try {
      finish(store, 'cv_first', 'done', '报告')
      jest.advanceTimersByTime(48)
      finish(store, 'cv_repeat', 'awaiting_user', '等待确认')
      finish(store, 'cv_last', 'failed', '图表')
      running(store, 'cv_repeat')
      expect(store.petBubble()?.title).toBe('报告')
      jest.advanceTimersByTime(store.PET_BUBBLE_MS - 48)
      expect(store.petBubble()?.title).toBe('图表')
      expect(store.petBubble()?.outcome).toBe('failed')
      jest.advanceTimersByTime(store.PET_BUBBLE_MS)
      expect(store.petBubble()).toBeNull()
      expect(store.petResults().map((r) => r.title)).toEqual(['报告', '图表'])
    } finally {
      stop()
      store.setState('busyConversations', [])
      jest.useRealTimers()
    }
  })

  test('等待用户回复不显示完成动作；回复后完成时替换同一会话的结果', async () => {
    const store = await import('../../lib/store/index.ts')
    const { dropResult } = await import('../../lib/store/appearance/pet.ts')
    serveLedger()
    const id = 'cv_wait'
    ledger.set(id, { title: '整理报表' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [id] })
    const stop = store.observePet()
    try {
      await until(() => store.petEntries()[0]?.title === '整理报表')
      finish(store, id, 'awaiting_user')
      expect(store.petBubble()?.conversationId).toBe(id)
      expect(store.petBubble()?.outcome).toBe('awaiting_user')
      expect(store.petEntries()).toEqual([
        { conversationId: id, title: '整理报表', status: 'awaiting_user' },
      ])
      expect(store.petMood()).toBe('idle')
      expect(store.petBadge()).toBeNull()

      store.setState('busyConversations', [id])
      expect(store.petBubble()).toBeNull()
      finish(store, id, 'done')
      expect(store.petBubble()?.outcome).toBe('done')
      expect(store.petEntries().map((e) => e.status)).toEqual(['done'])
      expect(store.petMood()).toBe('done')
    } finally {
      stop()
      dropResult(id)
    }
  })

  test('忙闲广播直接记录完成与出错，被中断时不记录，启动前被拒绝时记为出错', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    ledger.set('cv_done', { title: '写报告' })
    ledger.set('cv_fail', { title: '生成视频' })
    ledger.set('cv_stop', { title: '整理' })
    ledger.set('cv_reject', { title: '未配置' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [] })
    const stop = store.observePet()
    try {
      expect(store.petMood()).toBe('idle')
      store.setState('busyConversations', ['cv_done', 'cv_fail', 'cv_stop', 'cv_reject'])
      await until(() => store.petEntries().filter((e) => e.status === 'running').length === 4)
      expect(store.petMood()).toBe('working')
      expect(store.petBadge()).toBe('4')

      finish(store, 'cv_done', 'done')
      finish(store, 'cv_fail', 'failed')
      finish(store, 'cv_stop')
      finish(store, 'cv_reject', 'failed')
      const outcomes = Object.fromEntries(
        store.petResults().map((r) => [r.conversationId, r.outcome]),
      )
      expect(outcomes).toEqual({ cv_done: 'done', cv_fail: 'failed', cv_reject: 'failed' })
      expect(store.petMood()).toBe('failed')
      expect(store.petBubble()).not.toBeNull()
      expect(store.petEntries().map((e) => e.status)).toContain('done')
    } finally {
      stop()
    }
  })

  test('单个会话运行时始终显示角标，仅在当前会话有待办时显示进度', async () => {
    const store = await import('../../lib/store/index.ts')
    store.setState({
      conversations: primary('cv_one', 'cv_other'),
      activeConversation: 'cv_one',
      busyConversations: ['cv_one'],
      todos: [],
    })
    expect(store.petBadge()).toBe('1')
    store.setState('todos', [
      { id: 'a', content: '读取', status: 'completed' },
      { id: 'b', content: '检查', status: 'in_progress' },
    ])
    expect(store.petBadge()).toBe('1/2')
    store.setState('activeConversation', 'cv_other')
    expect(store.petBadge()).toBe('1')
    store.setState('busyConversations', ['cv_one', 'cv_other'])
    expect(store.petBadge()).toBe('2')
    store.setState({ conversations: [], busyConversations: [], todos: [] })
    expect(store.petBadge()).toBeNull()
  })

  test('连接前已在运行、观察期间结束的轮次按其结果记录', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    ledger.set('cv_long', { title: '长任务' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: ['cv_long'] })
    const stop = store.observePet()
    try {
      await until(() =>
        store.petEntries().some((e) => e.conversationId === 'cv_long' && e.title === '长任务'),
      )
      finish(store, 'cv_long', 'done')
      expect(store.petResults().find((r) => r.conversationId === 'cv_long')?.outcome).toBe('done')
    } finally {
      stop()
    }
  })

  test('列表与气泡显示最近一条由用户本人发送的消息；回执不替换；没有消息时显示会话标题', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    ledger.set('cv_follow', { title: '第一次的提问' })
    ledger.set('cv_receipt', { title: '派发任务' })
    ledger.set('cv_plain', { title: '只有标题' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [] })
    const stop = store.observePet()
    try {
      running(store, 'cv_follow', '第二次的提问')
      running(store, 'cv_receipt', '核对结果')
      running(store, 'cv_receipt')
      running(store, 'cv_plain')
      const titles = () =>
        Object.fromEntries(store.petEntries().map((e) => [e.conversationId, e.title]))
      await until(() => titles().cv_plain === '只有标题')
      expect(titles()).toMatchObject({
        cv_follow: '第二次的提问',
        cv_receipt: '核对结果',
        cv_plain: '只有标题',
      })
      finish(store, 'cv_follow', 'done', '最后的补充')
      expect(store.petBubble()?.title).toBe('最后的补充')
      expect(titles().cv_follow).toBe('最后的补充')
      finish(store, 'cv_receipt', 'done', '核对结果')
      finish(store, 'cv_plain', 'done')
    } finally {
      stop()
    }
  })

  test('追加消息进入会话流后更新后台列表；切回时旧历史不能覆盖新消息', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    ledger.set('cv_queue', { title: '第一次的提问' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [] })
    store.openView('cv_queue')
    const stop = store.observePet()
    try {
      running(store, 'cv_queue', '那你直接帮我配置好')
      await until(() => store.petEntries()[0]?.title === '那你直接帮我配置好')
      running(store, 'cv_queue', '切换权限了')
      expect(store.petEntries()[0]?.title).toBe('切换权限了')
      store.setState('activeConversation', 'cv_queue')
      store.setState('views', 'cv_queue', 'transcript', [
        { id: 'm_previous', kind: 'user' as const, text: '那你直接帮我配置好' },
      ])
      expect(store.state.busyConversations).toEqual(['cv_queue'])
      expect(store.petEntries()[0]?.title).toBe('切换权限了')
    } finally {
      stop()
    }
  })

  test('无输入摘要的运行会话首次查询失败，重连快照和返回前台均可重新确认归属', async () => {
    const store = await import('../../lib/store/index.ts')
    const { syncBusy } = await import('../../lib/store/state.ts')
    const hidden = Object.getOwnPropertyDescriptor(document, 'hidden')
    const id = 'cv_title_only'
    const other = 'cv_title_resume'
    serveLedger()
    const stop = store.observePet()
    try {
      syncBusy([id])
      await Bun.sleep(0)
      expect(store.petBadge()).toBeNull()
      ledger.set(id, { title: '恢复连接' })
      syncBusy([id])
      await until(() => store.petBadge() === '1')
      syncBusy([id, other])
      await Bun.sleep(0)
      expect(store.petBadge()).toBe('1')
      ledger.set(other, { title: '恢复前台' })
      for (const value of [true, false]) {
        Object.defineProperty(document, 'hidden', { value, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
      }
      await until(() => store.petBadge() === '2')
      expect(store.petEntries().map((e) => e.title)).toEqual(['恢复连接', '恢复前台'])
    } finally {
      stop()
      syncBusy([])
      if (hidden) Object.defineProperty(document, 'hidden', hidden)
      else Reflect.deleteProperty(document, 'hidden')
    }
  })

  test('子会话不计入运行中，也不记录结果', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    ledger.set('cv_child', { title: '子任务', parent: true })
    ledger.set('cv_child_wait', { title: '等待中的子任务', parent: true })
    ledger.set('cv_top', { title: '顶层任务' })
    const children = ['cv_child', 'cv_child_wait']
    store.setState({ busyConversations: [...children, 'cv_top'] })
    const stop = store.observePet()
    try {
      expect(store.petBadge()).toBeNull()
      expect(store.petEntries().some((e) => children.includes(e.conversationId))).toBe(false)
      await until(() => store.petEntries().some((e) => e.conversationId === 'cv_top'))
      expect(store.petEntries().some((e) => children.includes(e.conversationId))).toBe(false)
      expect(store.petBadge()).toBe('1')
      for (const id of children) finish(store, id)
      finish(store, 'cv_top', 'done')
      expect(store.petResults().some((r) => r.conversationId === 'cv_top')).toBe(true)
      expect(store.petResults().some((r) => children.includes(r.conversationId))).toBe(false)
    } finally {
      stop()
    }
  })

  test('操作电脑优先于其他状态；打开会话即移除其结果', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    store.setState('desktopTargets', [{ conversationId: 'cv_x', app: '微信', foreground: true }])
    expect(store.petMood()).toBe('desktop')
    store.setState('desktopTargets', [])
    finish(store, 'cv_viewed', 'done')
    finish(store, 'cv_unread', 'done')
    const before = store.petResults().length
    expect(before).toBe(2)
    const id = store.petResults()[0]?.conversationId as string
    // 窗口可见且处于前台时，当前会话的结果视为已查看。
    const hasFocus = document.hasFocus.bind(document)
    document.hasFocus = () => true
    store.setState({ activeConversation: id, conversations: primary(id) })
    store.openView(id)
    store.setState('views', id, 'history', 'loading', null)
    const stop = store.observePet()
    try {
      expect(store.petResults().some((r) => r.conversationId === id)).toBe(false)
      expect(store.petResults().length).toBe(before - 1)
    } finally {
      stop()
      document.hasFocus = hasFocus
    }
  })

  /** 原始失败形状：闲时压缩完成的提示在会话归档之后仍留在列表中，点击后打开已归档的会话。 */
  test('归档会话即移除其结果与气泡，其他会话的结果不变；其他项目的会话同样处理', async () => {
    const store = await import('../../lib/store/index.ts')
    serveLedger()
    const now = Date.now()
    ledger.set('cv_kept', { title: '保留' })
    ledger.set('cv_archived', { title: '归档' })
    store.setState({ activeConversation: 'cv_elsewhere', busyConversations: [] })
    const stop = store.observePet()
    const has = (id: string) => store.petEntries().some((e) => e.conversationId === id)
    try {
      for (const id of ['cv_archived', 'cv_kept']) {
        store.setState('busyConversations', [id])
        await until(() => has(id))
        finish(store, id, 'done')
        expect(store.petResults().some((r) => r.conversationId === id)).toBe(true)
      }
      expect(store.petBubble()?.conversationId).toBe('cv_archived')
      store.applyEvent({
        seq: 1,
        at: now,
        event: {
          type: 'conversation.archived',
          workspaceId: 'ws_x',
          conversationIds: ['cv_archived'],
        },
      } as never)
      expect(has('cv_archived')).toBe(false)
      expect(store.petBubble()?.conversationId).toBe('cv_kept')
      expect(has('cv_kept')).toBe(true)
    } finally {
      stop()
    }
  })

  test('偏好保存在本机', async () => {
    const store = await import('../../lib/store/index.ts')
    store.setPetPrefs({ place: 'hidden' })
    expect(JSON.parse(localStorage.getItem('qywork.pet') ?? '{}')).toEqual({
      place: 'hidden',
    })
    store.setPetPrefs({ place: 'desktop' })
    expect(store.petPrefs().place).toBe('desktop')
  })

  test('对话中的 apply 切换宠物包并读取；宠物被删除时切回内置宠物', async () => {
    const store = await import('../../lib/store/index.ts')
    const { setPetApply, setPetsChange } = await import('../../lib/store/appearance/pet.ts')
    const one = { frames: ['a.png'], fps: 1 }
    const entry = {
      id: 'pet-cat',
      pack: {
        name: '猫',
        size: 64,
        states: { desktop: one, failed: one, working: one, done: one, idle: one },
      },
      updatedAt: 5,
    }
    globalThis.fetch = (async () => new Response(JSON.stringify(entry))) as unknown as typeof fetch
    store.setState('connection', 'ready')
    const stop = store.observePet()
    try {
      setPetApply({ id: 'pet-cat', seq: 1 })
      await until(() => store.petPack()?.pack.name === '猫')
      expect(store.petPrefs().pack).toBe('pet-cat')
      expect(store.petPack()?.pack.name).toBe('猫')
      expect(store.petFrameUrl(entry, 'a.png')).toContain(
        '/api/pets/pet-cat/files/a.png?v=5&token=',
      )
      setPetsChange({ id: 'pet-cat', removed: true, seq: 1 })
      await until(() => store.petPack() === null)
      expect(store.petPrefs().pack).toBeNull()
      expect(store.petPack()).toBeNull()
    } finally {
      stop()
    }
  })
})

describe('宠物组件', () => {
  test('默认宠物包通过校验；单帧状态加动作，多帧状态换帧', async () => {
    const { parsePetPack } = await import('@qywork/core')
    const { DEFAULT_PET, defaultPetFrame } = await import('./pet-default.ts')
    expect(parsePetPack(DEFAULT_PET).ok).toBe(true)
    expect(defaultPetFrame('done.svg')).toStartWith('data:image/svg+xml')

    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { PetSprite } = await import('./PetSprite.tsx')
    const [mood, setMood] = createSignal<'done' | 'working'>('done')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <PetSprite pack={DEFAULT_PET} state={mood()} frameUrl={(n) => `/f/${n}`} />,
      host,
    )
    try {
      const img = () => host.querySelector('img') as HTMLImageElement
      expect(img().getAttribute('src')).toBe('/f/done.svg')
      expect(img().classList.contains('pet-motion-done')).toBe(true)
      setMood('working')
      expect(img().getAttribute('src')).toBe('/f/working-1.svg')
      expect(img().classList.contains('pet-motion-working')).toBe(false)
      await until(() => img().getAttribute('src') === '/f/working-2.svg')
      expect(img().getAttribute('src')).toBe('/f/working-2.svg')
    } finally {
      dispose()
      host.remove()
    }
  })

  /**
   * 外壳以注入的 `__TAURI_INTERNALS__` 模拟，只在用例期间存在，理由同 `WindowControls.test.tsx`。
   * `emit` 向页面注册的监听派发事件；`calls` 记录页面发出的全部调用。
   */
  function mockShell(link?: { drop: import('../../lib/pet-protocol.ts').PetDrop }) {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = []
    const callbacks = new Map<number, (payload: unknown) => void>()
    const listeners = new Map<string, number>()
    let next = 1
    const g = globalThis as Record<string, unknown>
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      transformCallback: (cb: (payload: unknown) => void) => {
        callbacks.set(next, cb)
        return next++
      },
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, ...(args ? { args } : {}) })
        if (cmd === 'plugin:event|listen') listeners.set(String(args?.event), Number(args?.handler))
        if (link && cmd === 'plugin:event|emit_to' && args?.event !== 'pet://state') {
          emit(String(args?.event), args?.payload)
        }
        if (
          link &&
          cmd === 'pet_window_resize' &&
          (args?.placement as { release?: boolean })?.release
        )
          return structuredClone(link.drop)
        return null
      },
    }
    const emit = (event: string, payload: unknown) =>
      callbacks.get(listeners.get(event) as number)?.({ payload })
    const emitted = (event: string) =>
      calls
        .filter((c) => c.cmd === 'plugin:event|emit_to' && c.args?.event === event)
        .map((c) => c.args)
    const visible = () =>
      calls.findLast((c) => c.cmd === 'pet_window_show' || c.cmd === 'pet_window_hide')?.cmd ===
      'pet_window_show'
    return { calls, emit, emitted, visible, restore: () => delete g.__TAURI_INTERNALS__ }
  }

  async function petState(entries: unknown[], extra: Record<string, unknown> = {}) {
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const frames = Object.fromEntries(
      Object.values(DEFAULT_PET.states).flatMap((a) => a.frames.map((f) => [f, `/f/${f}`])),
    )
    return {
      mood: 'working',
      badge: '2',
      bubble: null,
      entries,
      pack: DEFAULT_PET,
      frames,
      dark: true,
      accent: null,
      ...extra,
    }
  }

  const running = [{ conversationId: 'cv_run', title: '运行中的任务', status: 'running' }]

  test('独立宠物与任务框在就绪时收到同一份跨项目清单，子会话不计数', async () => {
    const store = await import('../../lib/store/index.ts')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const { syncBusy } = await import('../../lib/store/state.ts')
    const { PET_WINDOW_LABEL, PET_BOX_LABEL } = await import('../../lib/pet-protocol.ts')
    const shell = mockShell()
    const titles = { cv_alpha: '甲', cv_beta: '乙', cv_gamma: '丙' }
    const fetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('null')) as unknown as typeof fetch
    store.setState({ conversations: [], activeConversation: null })
    store.setPetPrefs({ place: 'desktop', pack: null })
    const pet = store.observePetWindow(() => ({ pack: DEFAULT_PET, frameUrl: (n) => `/${n}` }))
    try {
      await until(shell.visible)
      syncBusy([...Object.keys(titles), 'cv_agent'], titles)
      const states = () => shell.emitted('pet://state').map((r) => r?.payload)
      const sent = states().length
      shell.emit('pet://ready', PET_WINDOW_LABEL)
      shell.emit('pet://ready', PET_BOX_LABEL)
      const snapshots = states().slice(sent)
      expect(snapshots).toHaveLength(2)
      const entries = Object.entries(titles).map(([conversationId, title]) => ({
        conversationId,
        title,
        status: 'running',
      }))
      for (const snapshot of snapshots) expect(snapshot).toMatchObject({ badge: '3', entries })
      finish(store, 'cv_beta')
      expect(states().at(-1)).toMatchObject({ badge: '2', entries: store.petEntries() })
    } finally {
      pet.dispose()
      syncBusy([])
      globalThis.fetch = fetch
      shell.restore()
    }
  })

  test('宠物窗口：按推送的状态显示（含个性化强调色），只按宠物包请求一次尺寸，单击交给任务框窗口，移动后上报宠物左下角', async () => {
    const { render } = await import('solid-js/web')
    const { PetWindow } = await import('./PetWindow.tsx')
    const shell = mockShell()
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <PetWindow />, host)
    try {
      await until(() => shell.emitted('pet://ready').length > 0)
      expect(shell.emitted('pet://ready')).toHaveLength(1)
      shell.emit('pet://state', await petState(running))
      await until(() => host.querySelector('.petw-badge')?.textContent === '2')
      const resizes = () => shell.calls.filter((c) => c.cmd === 'pet_window_resize')
      expect(resizes().map((c) => c.args)).toEqual([{ width: 92, height: 92 }])
      expect(host.querySelector('.petw-badge')?.textContent).toBe('2')
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

      // 个性化的强调色写在根元素上（角标取它）；为 null 时移除，恢复主题的强调色。
      shell.emit(
        'pet://state',
        await petState(running, { accent: { color: 'rgba(168, 85, 247, 1)', fg: '#ffffff' } }),
      )
      const rootStyle = document.documentElement.style
      await until(() => rootStyle.getPropertyValue('--accent') !== '')
      expect(rootStyle.getPropertyValue('--accent')).toBe('rgba(168, 85, 247, 1)')
      expect(rootStyle.getPropertyValue('--accent-fg')).toBe('#ffffff')
      shell.emit('pet://state', await petState(running))
      await until(() => rootStyle.getPropertyValue('--accent') === '')
      expect(rootStyle.getPropertyValue('--accent')).toBe('')

      // 单击只通知任务框窗口，宠物窗口不改变尺寸。
      const pet = host.querySelector('.petw-pet') as HTMLElement
      pet.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, screenX: 5, screenY: 5 }),
      )
      pet.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, button: 0, screenX: 5, screenY: 5 }),
      )
      await until(() => shell.emitted('pet://box-toggle').length > 0)
      expect(shell.emitted('pet://box-toggle')).toEqual([
        {
          target: { kind: 'WebviewWindow', label: 'pet-box' },
          event: 'pet://box-toggle',
          payload: null,
        },
      ])
      expect(resizes()).toHaveLength(1)

      // 按下时捕获指针：快速拖动时超过阈值的移动已在窗口之外，不捕获则不派发给宠物，窗口不移动。
      pet.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          screenX: 5,
          screenY: 5,
        }),
      )
      expect(pet.hasPointerCapture(1)).toBe(true)
      pet.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          button: -1,
          pointerId: 1,
          screenX: 40,
          screenY: 5,
        }),
      )
      await until(() => shell.calls.some((c) => c.cmd === 'plugin:window|start_dragging'))
      expect(shell.emitted('pet://box-toggle')).toHaveLength(1)
      shell.emit('pet://window-moved', { x: 640, y: 500 })
      expect(shell.emitted('pet://moved').at(-1)?.payload).toEqual({ left: 640, bottom: 592 })
    } finally {
      shell.restore()
      dispose()
      host.remove()
    }
  })

  test('窗口顶部随动作与角标收放，缩放后停靠点和松手坐标仍以完整画布为准', async () => {
    const { render } = await import('solid-js/web')
    const { PetWindow } = await import('./PetWindow.tsx')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const pack = {
      ...DEFAULT_PET,
      size: 144,
      states: { ...DEFAULT_PET.states, perch: { frames: ['p.png'], fps: 1 } },
    }
    const shell = mockShell({
      drop: { left: 80, bottom: 200, relative: { x: 100, y: 90 }, scale: 1.25 },
    })
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <PetWindow />, host)
    const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    const getContext = HTMLCanvasElement.prototype.getContext
    const ImageClass = globalThis.Image
    let src = ''
    try {
      Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true })
      globalThis.Image = class {
        async decode() {}
      } as unknown as typeof Image
      HTMLCanvasElement.prototype.getContext = (() => ({
        clearRect() {},
        drawImage(img: HTMLImageElement) {
          src = img.src
        },
        getImageData() {
          const data = new Uint8ClampedArray(144 * 144 * 4)
          data.fill(255, (src === '/p.png' ? 60 : 8) * 144 * 4)
          return { data }
        },
      })) as unknown as typeof getContext
      await until(() => shell.emitted('pet://ready').length > 0)
      const state = await petState(running, {
        pack,
        frames: { 'p.png': '/p.png', 'working-1.svg': '/w.png' },
      })
      shell.emit('pet://state', state)
      const badge = host.querySelector('.petw-badge') as HTMLElement
      Object.defineProperties(badge, { offsetWidth: { value: 18 }, offsetHeight: { value: 18 } })
      const resize = () => shell.calls.findLast((c) => c.cmd === 'pet_window_resize')?.args
      await until(() => badge.style.top === '-8px')
      expect(resize()?.height).toBe(183)
      shell.emit('pet://drag', {
        relative: { x: 100, y: 200 },
        screen: { x: 80, y: 160 },
        release: false,
      })
      expect(resize()).toEqual({
        width: 172,
        height: 183,
        placement: { kind: 'perch', x: 100, y: 186 },
      })
      shell.emit('pet://state', { ...state, badge: null })
      await until(() => resize()?.height === 153)
      expect(resize()?.placement).toEqual({ kind: 'perch', x: 100, y: 224 })
      shell.emit('pet://drag', {
        relative: { x: 100, y: 200 },
        screen: { x: 80, y: 160 },
        release: true,
      })
      await until(() => shell.emitted('pet://action').length > 0)
      expect(shell.emitted('pet://action').at(-1)?.payload).toMatchObject({
        drop: { relative: { x: 100, y: 66 } },
      })
      const { ComposerPet } = await import('./ComposerPet.tsx')
      const { observePetWindow, setState } = await import('../../lib/store/index.ts')
      localStorage.setItem(
        'qywork.pet.position',
        JSON.stringify({ left: 0, bottom: 0, perched: true }),
      )
      setState({
        conversations: primary('cv_first', 'cv_second'),
        busyConversations: ['cv_first', 'cv_second'],
      })
      const controller = observePetWindow(() => ({ pack, frameUrl: (n) => `/${n}` }))
      const body = document.createElement('div')
      const unmount = render(() => <ComposerPet pet={controller} />, body)
      try {
        const mark = body.querySelector('.petw-badge') as HTMLElement
        Object.defineProperties(mark, { offsetWidth: { value: 18 }, offsetHeight: { value: 18 } })
        await until(() => mark.style.top === '44px')
        expect(mark.style.left).toBe('98px')
        const dock = body.querySelector('.petw-dock') as HTMLElement
        expect(dock.style.getPropertyValue('--pet-trim')).toBe('41px')
        setState('busyConversations', [])
        expect(dock.style.getPropertyValue('--pet-trim')).toBe('71px')
      } finally {
        unmount()
        controller.dispose()
        setState({ conversations: [], busyConversations: [] })
        localStorage.removeItem('qywork.pet.position')
      }
    } finally {
      dispose()
      shell.restore()
      host.remove()
      globalThis.Image = ImageClass
      HTMLCanvasElement.prototype.getContext = getContext
      if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio)
      else Reflect.deleteProperty(window, 'devicePixelRatio')
    }
  })

  const positionKey = 'qywork.pet.position'
  const saved = () => JSON.parse(localStorage.getItem(positionKey) ?? 'null')
  function pointer(el: Element, type: string, x: number, y = 80) {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      button: 0,
      screenX: x + 100,
      screenY: y + 200,
      clientX: x,
      clientY: y,
    })
    el.dispatchEvent(event)
    return event
  }

  test('停靠点按两侧像素比比较，输入框不可见时松手不吸附，恢复后随边框定位', async () => {
    const { render } = await import('solid-js/web')
    const { observePetWindow } = await import('../../lib/store/appearance/pet-window.ts')
    const { ComposerPet } = await import('./ComposerPet.tsx')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const pack = {
      ...DEFAULT_PET,
      size: 144,
      states: { ...DEFAULT_PET.states, perch: { frames: ['p.png'], fps: 1 } },
    }
    const host = document.createElement('div')
    host.innerHTML =
      '<form id="conversation-composer"><div class="composer-body" style="visibility:hidden"></div></form>'
    const body = host.querySelector('.composer-body') as HTMLElement
    body.getBoundingClientRect = () => new DOMRect(360, 500, 720, 100)
    document.body.append(host)
    const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true })
    const drop = { left: 300, bottom: 600, relative: { x: 1232, y: 476 }, scale: 1 }
    const shell = mockShell({ drop })
    const controller = observePetWindow(() => ({ pack, frameUrl: (n) => `/${n}` }))
    const dispose = render(() => <ComposerPet pet={controller} />, body)
    try {
      await until(shell.visible)
      shell.emit('pet://action', { type: 'drop', drop })
      expect(saved()).toEqual({ left: 300, bottom: 600 })
      expect(body.querySelector('img')).toBeNull()
      body.style.visibility = 'visible'
      // 双手仍在边框上方 60 像素处，不应吸附。
      shell.emit('pet://action', { type: 'drop', drop: { ...drop, relative: { x: 1232, y: 416 } } })
      expect(saved().perched).toBeUndefined()
      expect(shell.visible()).toBe(true)
      shell.emit('pet://action', { type: 'drop', drop })
      await until(() => !shell.visible())
      const dock = body.querySelector('.petw-dock') as HTMLElement
      expect(dock.querySelector('img')?.getAttribute('src')).toBe('/p.png')
      expect(dock.style.top).toBe('-150.36px')
      expect(dock.style.left).toContain('100%')
      Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true })
      window.dispatchEvent(new Event('resize'))
      expect(body.querySelector('.petw-dock')).toBe(dock)
      expect(saved().perched).toBe(true)
      expect(shell.visible()).toBe(false)
    } finally {
      dispose()
      controller.dispose()
      shell.restore()
      host.remove()
      localStorage.removeItem(positionKey)
      if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio)
      else Reflect.deleteProperty(window, 'devicePixelRatio')
    }
  })

  test('停靠宠物和列表与输入框共用显隐和指针范围，切换窗口、收起与恢复不切换动作或重建桌宠', async () => {
    const { render } = await import('solid-js/web')
    const { Composer } = await import('../Composer.tsx')
    const store = await import('../../lib/store/index.ts')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const pack = {
      ...DEFAULT_PET,
      states: { ...DEFAULT_PET.states, perch: { frames: ['perch.png'], fps: 1 } },
    }
    const anchor = { left: 200, bottom: 400, perched: true }
    localStorage.setItem(positionKey, JSON.stringify(anchor))
    const shell = mockShell()
    store.setWorkspace({ id: 'ws_x', root: 'C:/x', name: 'x' })
    store.setState({
      conversations: primary('cv_first', 'cv_second', 'cv_third'),
      activeConversation: 'cv_here',
      busyConversations: ['cv_first', 'cv_second'],
    })
    store.openPanel('files')
    store.setPanelMaximized(true)
    const api = store.client.api
    store.client.api = async <T,>() => ({ providers: [], library: [] }) as T
    const pet = store.observePetWindow(() => ({ pack, frameUrl: (n) => `/${n}` }))
    const host = document.createElement('main')
    document.body.append(host)
    const dispose = render(() => <Composer pet={pet} empty={false} />, host)
    const hidden = Object.getOwnPropertyDescriptor(document, 'hidden')
    try {
      const wrap = host.querySelector('.composer-wrap') as HTMLElement
      const form = wrap.querySelector('#conversation-composer') as HTMLFormElement
      const figure = form.querySelector('.composer-body .petw-pet') as HTMLElement
      const img = figure.querySelector('img')
      expect(img?.getAttribute('src')).toBe('/perch.png')
      expect(figure.querySelector('.petw-badge')?.textContent).toBe('2')
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      wrap.dispatchEvent(new PointerEvent('pointerenter'))
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      const down = pointer(figure, 'pointerdown', 20)
      expect(down.defaultPrevented).toBe(true)
      pointer(figure, 'pointermove', 22)
      pointer(figure, 'pointerup', 22)
      const row = form.querySelector('.petw-row-main')
      expect(row).not.toBeNull()
      store.setState('busyConversations', ['cv_first', 'cv_second', 'cv_third'])
      expect(form.querySelector('.petw-row-main')).toBe(row)
      expect(form.querySelectorAll('.petw-row-main')).toHaveLength(store.petEntries().length)
      expect(form.querySelectorAll('.petw-stop')).toHaveLength(3)
      expect(figure.querySelector('.petw-badge')?.textContent).toBe('3')
      expect(shell.emitted('pet://box-toggle')).toHaveLength(0)
      wrap.dispatchEvent(new PointerEvent('pointerleave'))
      await until(() => !wrap.classList.contains('panel-dock-open'))
      for (const value of [true, false, true, false]) {
        Object.defineProperty(document, 'hidden', { value, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        shell.emit('pet://main-visible', !value)
        shell.emit('tauri://resize', { width: value ? 160 : 1280, height: value ? 28 : 800 })
        window.dispatchEvent(new Event('resize'))
        await Promise.resolve()
        expect(form.querySelector('img')).toBe(img)
        expect(img?.getAttribute('src')).toBe('/perch.png')
        expect(form.querySelector('.petw-row-main')).toBe(row)
      }
      wrap.dispatchEvent(new PointerEvent('pointerenter'))
      pointer(figure, 'pointerdown', 20)
      pointer(figure, 'pointerup', 20)
      expect(form.querySelector('.petw-menu')).toBeNull()
      form.remove()
      expect(host.querySelector('.petw-pet')).toBeNull()
      wrap.append(form)
      expect(host.querySelector('.petw-pet')).toBe(figure)
      expect(saved()).toEqual(anchor)
      expect(shell.calls.some((c) => c.cmd === 'pet_window_show')).toBe(false)
      store.setPetPrefs({ place: 'hidden' })
      expect(form.querySelector('.petw-pet')).toBeNull()
      store.setPetPrefs({ place: 'desktop' })
      expect(form.querySelector('img')?.getAttribute('src')).toBe('/perch.png')
    } finally {
      dispose()
      pet.dispose()
      host.remove()
      shell.restore()
      store.client.api = api
      store.setPanelMaximized(false)
      store.setPetPrefs({ place: 'desktop' })
      store.setState({ conversations: [], busyConversations: [] })
      if (hidden) Object.defineProperty(document, 'hidden', hidden)
      else Reflect.deleteProperty(document, 'hidden')
      localStorage.removeItem(positionKey)
    }
  })

  test('拖离时保留捕获，取消恢复趴姿，窗口就绪前已松手只按最终位置落下，拖回后恢复停靠', async () => {
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { observePetWindow } = await import('../../lib/store/appearance/pet-window.ts')
    const { ComposerPet } = await import('./ComposerPet.tsx')
    const { PetWindow } = await import('./PetWindow.tsx')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const pack = {
      ...DEFAULT_PET,
      size: 100,
      states: { ...DEFAULT_PET.states, perch: { frames: ['p.png'], fps: 1 } },
    }
    const [current, setCurrent] = createSignal(DEFAULT_PET)
    setCurrent(pack)
    const active = () => ({ pack: current(), frameUrl: (name: string) => `/f/${name}` })
    const host = document.createElement('div')
    host.innerHTML =
      '<form id="conversation-composer"><div class="composer-body" style="visibility:visible"></div></form>'
    const body = host.querySelector('.composer-body') as HTMLElement
    body.getBoundingClientRect = () => new DOMRect(200, 500, 800, 100)
    const native = document.createElement('div')
    document.body.append(host, native)
    const link = { drop: { left: 258, bottom: 650, relative: { x: 200, y: 410 }, scale: 1 } }
    const shell = mockShell(link)
    const anchor = { left: 1000, bottom: 650, perched: true }
    localStorage.setItem(positionKey, JSON.stringify(anchor))
    const pet = observePetWindow(active)
    const dispose = render(() => <ComposerPet pet={pet} />, body)
    const figure = body.querySelector('.petw-pet') as HTMLElement
    const src = () => body.querySelector('img')?.getAttribute('src')
    let close = () => {}
    try {
      expect(src()).toBe('/f/p.png')
      pointer(figure, 'pointerdown', 80)
      pointer(figure, 'pointermove', 30)
      expect(figure.hasPointerCapture(1)).toBe(true)
      expect(src()).not.toBe('/f/p.png')
      expect(saved()).toEqual(anchor)
      pointer(figure, 'pointercancel', 30)
      expect(src()).toBe('/f/p.png')
      expect(saved()).toEqual(anchor)
      pointer(figure, 'pointerdown', 80)
      pointer(figure, 'pointermove', 40)
      pointer(figure, 'pointerup', 20)
      await until(shell.visible)
      expect(shell.emitted('pet://drag')).toHaveLength(0)
      close = render(() => <PetWindow />, native)
      await until(() => shell.emitted('pet://drag').length > 0)
      expect(shell.emitted('pet://drag').map((e) => e?.payload)).toEqual([
        { relative: { x: -60, y: 0 }, screen: { x: 40, y: 200 }, release: true },
      ])
      shell.emit('pet://state', shell.emitted('pet://state').at(-1)?.payload)
      await until(() => !saved().perched)
      expect(saved()).toEqual({ left: 258, bottom: 650 })
      expect(src()).toBeUndefined()
      expect(native.querySelector('.petw-pet')).not.toBeNull()
      shell.emit('pet://main-visible', false)
      expect(shell.visible()).toBe(true)
      link.drop.relative.x = 880
      const floating = native.querySelector('.petw-pet') as HTMLElement
      pointer(floating, 'pointerdown', 20)
      pointer(floating, 'pointermove', 80)
      expect(src()).toBeUndefined()
      pointer(floating, 'pointerup', 80)
      await until(() => !shell.visible())
      expect(src()).toBe('/f/p.png')
      expect(saved().perched).toBe(true)
      setCurrent(DEFAULT_PET)
      await until(shell.visible)
      expect(src()).toBeUndefined()
      shell.emit('pet://moved', { left: 80, bottom: 180 })
      expect(saved().perched).toBe(true)
      setCurrent(pack)
      await until(() => !shell.visible())
      expect(src()).toBe('/f/p.png')
      setCurrent(DEFAULT_PET)
      await until(shell.visible)
      shell.emit('pet://action', { type: 'drop', drop: link.drop })
      expect(saved()).toEqual({ left: 258, bottom: 650 })
      setCurrent(pack)
      expect(src()).toBeUndefined()
      expect(shell.visible()).toBe(true)
    } finally {
      close()
      dispose()
      pet.dispose()
      shell.restore()
      host.remove()
      native.remove()
      localStorage.removeItem(positionKey)
    }
  })

  test('右侧有面板时，趴在会话区边缘的任务列表在主区内展开', async () => {
    const { render } = await import('solid-js/web')
    const { observePetWindow } = await import('../../lib/store/appearance/pet-window.ts')
    const { ComposerPet } = await import('./ComposerPet.tsx')
    const { DEFAULT_PET } = await import('./pet-default.ts')
    const store = await import('../../lib/store/index.ts')
    const previousWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const previousObserver = globalThis.ResizeObserver
    Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true })
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        queueMicrotask(() => this.callback([], this as unknown as ResizeObserver))
      }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver

    const pack = {
      ...DEFAULT_PET,
      size: 100,
      states: { ...DEFAULT_PET.states, perch: { frames: ['p.png'], fps: 1 } },
    }
    const shell = mockShell()
    const main = document.createElement('main')
    const body = document.createElement('div')
    body.className = 'composer-body'
    main.append(body)
    body.getBoundingClientRect = () => new DOMRect(200, 500, 800, 100)
    main.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 800)
    document.body.append(main)
    localStorage.setItem(positionKey, JSON.stringify({ left: 0, bottom: 0, perched: true }))
    store.setState({
      conversations: primary('cv_align'),
      activeConversation: 'cv_elsewhere',
      busyConversations: ['cv_align'],
    })
    const pet = observePetWindow(() => ({ pack, frameUrl: (n) => `/${n}` }))
    const dispose = render(() => <ComposerPet pet={pet} />, body)
    try {
      await until(() => body.querySelector('.petw-badge')?.textContent === '1')
      const figure = body.querySelector('.petw-pet') as HTMLElement
      pointer(figure, 'pointerdown', 20)
      pointer(figure, 'pointerup', 20)
      await until(() => body.querySelector('.petw-inline-box') !== null)
      expect(body.querySelector('.petw-dock')?.classList.contains('align-end')).toBe(true)
    } finally {
      dispose()
      pet.dispose()
      shell.restore()
      main.remove()
      store.setState({ conversations: [], busyConversations: [] })
      localStorage.removeItem(positionKey)
      if (previousWidth) Object.defineProperty(window, 'innerWidth', previousWidth)
      else Reflect.deleteProperty(window, 'innerWidth')
      if (previousObserver) globalThis.ResizeObserver = previousObserver
      else Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
  })

  test('任务框气泡和列表均标明等待用户回复，不显示完成、出错或停止按钮', async () => {
    const { render } = await import('solid-js/web')
    const { PetBox } = await import('./PetBox.tsx')
    const shell = mockShell()
    const host = document.createElement('div')
    const dispose = render(() => <PetBox />, host)
    try {
      await until(() => shell.emitted('pet://ready').length > 0)
      const item = { conversationId: 'cv_wait', title: '整理报表' }
      shell.emit(
        'pet://state',
        await petState([{ ...item, status: 'awaiting_user' }], {
          bubble: { ...item, outcome: 'awaiting_user' },
        }),
      )
      await until(() => !!host.querySelector('.petw-bubble'))
      expect(host.querySelector('.petw-bubble-state')?.textContent).toBe('等待用户回复')
      shell.emit('pet://box-toggle', null)
      await until(() => !!host.querySelector('.petw-menu'))
      const row = host.querySelector('.petw-row-main')
      expect(row?.getAttribute('aria-label')).toBe('整理报表，等待用户回复')
      expect(row?.querySelector('.petw-row-icon.awaiting_user')).not.toBeNull()
      expect(host.querySelector('.petw-stop, .done, .failed')).toBeNull()
    } finally {
      shell.restore()
      dispose()
    }
  })

  test('任务框窗口：展开时先设置尺寸再显示内容，收起时先清空并缩小，从气泡改为列表时先缩小、等待空白画面再展开；停止与打开会话交给主窗口与外壳', async () => {
    const { render } = await import('solid-js/web')
    const { PetBox } = await import('./PetBox.tsx')
    const shell = mockShell()
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <PetBox />, host)
    const placeAll = () => shell.calls.filter((c) => c.cmd === 'pet_box_place').map((c) => c.args)
    // 不含加载时的第一次收起。
    const placeCalls = () => placeAll().slice(1)
    try {
      // 加载后先收起一次：Windows 上新建的窗口显示时被系统放大为 136 × 39。
      expect(placeAll()).toEqual([{ width: 0, height: 0 }])
      await until(() => shell.emitted('pet://ready').length > 0)
      expect(shell.emitted('pet://ready')).toHaveLength(1)
      const bubble = { conversationId: 'cv_done', title: '写好的报告', outcome: 'done' }
      shell.emit('pet://state', await petState([...running], { bubble }))
      await until(() => !!host.querySelector('.petw-bubble'))
      expect(placeCalls()).toEqual([{ width: 244, height: 34 }])
      expect(host.querySelector('.petw-bubble')?.textContent).toContain('写好的报告')
      expect(host.querySelector('.petw-bubble-state')?.textContent).toBe('已完成')

      // 单击宠物：气泡改为列表。先清空并缩小，空白画面之后再按一行的高度展开。
      shell.emit('pet://box-toggle', null)
      await until(() => !host.querySelector('.petw-bubble'))
      expect(host.querySelector('.petw-bubble')).toBeNull()
      expect(placeCalls().at(-1)).toEqual({ width: 0, height: 0 })
      await until(() => !!host.querySelector('.petw-menu'))
      expect(placeCalls().slice(1)).toEqual([
        { width: 0, height: 0 },
        { width: 244, height: 40 },
      ])

      // 内容相同的推送不重建行：重建会使按下与抬起落在不同的节点上，点击丢失。
      // 主窗口每次推送的都是新对象（经 IPC 序列化），因此传副本。
      // 推送在监听回调中同步写入，行是否重建在推送返回时即可判定；推送若引起重新放置，
      // 会经同一队列排在下一次推送之前，由下文对放置调用序列的断言判定。
      const row = host.querySelector('.petw-row-main')
      shell.emit('pet://state', await petState(structuredClone(running), { bubble }))
      expect(host.querySelector('.petw-row-main')).toBe(row)

      // 打开期间新增条目时高度随之增加，不在框内滚动。
      const two = [
        ...running,
        { conversationId: 'cv_run2', title: '第二个任务', status: 'running' },
      ]
      shell.emit('pet://state', await petState(two, { bubble }))
      await until(() => placeCalls().length === 5 && !!host.querySelector('.petw-menu'))
      expect(host.querySelectorAll('.petw-row-main')).toHaveLength(2)
      expect(placeCalls().slice(3)).toEqual([
        { width: 0, height: 0 },
        { width: 244, height: 70 },
      ])

      ;(host.querySelector('.petw-stop') as HTMLButtonElement).click()
      ;(host.querySelector('.petw-row-main') as HTMLButtonElement).click()
      await until(() => shell.calls.some((c) => c.cmd === 'pet_open_main'))
      expect(shell.calls).toContainEqual({
        cmd: 'plugin:event|emit_to',
        args: {
          target: { kind: 'WebviewWindow', label: 'main' },
          event: 'pet://action',
          payload: { type: 'stop', id: 'cv_run' },
        },
      })
      expect(shell.calls).toContainEqual({
        cmd: 'pet_open_main',
        args: { conversationId: 'cv_run' },
      })
      // 打开会话后列表关闭，回到气泡：同样先缩小再展开。
      await until(() => !!host.querySelector('.petw-bubble'))
      expect(placeCalls().slice(5)).toEqual([
        { width: 0, height: 0 },
        { width: 244, height: 34 },
      ])

      // 没有气泡与条目时收起；没有条目时单击不展开，改为只唤起主窗口（不带会话）。
      shell.emit('pet://state', await petState([]))
      await until(() => !host.querySelector('.petw-bubble'))
      expect(placeCalls().at(-1)).toEqual({ width: 0, height: 0 })
      const count = placeCalls().length
      shell.emit('pet://box-toggle', null)
      expect(shell.calls.at(-1)).toEqual({ cmd: 'pet_open_main', args: {} })
      // 随后推送一个气泡作为后续事件：单击若引起放置，经同一队列排在气泡的放置之前。
      const clicked = shell.calls.length
      shell.emit('pet://state', await petState([], { bubble }))
      await until(() => !!host.querySelector('.petw-bubble'))
      expect(placeCalls()).toHaveLength(count + 1)
      expect(shell.calls.slice(clicked)).toEqual([
        { cmd: 'pet_box_place', args: { width: 244, height: 34 } },
      ])
      expect(host.querySelector('.petw-menu')).toBeNull()
    } finally {
      shell.restore()
      dispose()
      host.remove()
    }
  })
})
