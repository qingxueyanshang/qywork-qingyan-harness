/** 覆盖 AppPet、PetFigure、app-pet-layout 与安卓打开远程项目时的任务推导。 */
import { afterAll, beforeAll, expect, jest, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  FakeSocket,
  HOME,
  installPage,
  json,
  PHONE,
  requests,
  respond,
  uninstallPage,
} from '../../lib/devices/page.test-helper.ts'

let store: typeof import('../../lib/store/index.ts')
let selected: import('@qywork/core').PetEntry | null = null
let selectionWait: Promise<void> | undefined
let restFails = false
const id = 'cv_remote'
const remoteTime = Date.now() - 90_000
beforeAll(async () => {
  installPage(`${HOME}/?android=1#t=lab`, {
    session: { 'qywork.target': { deviceId: 'tablet', name: '平板', platform: 'android' } },
  })
  respond(({ path, ws, method }) => {
    if (path === '/api/workspaces' && method === 'POST')
      return json({
        workspace: { id: 'ws_other', name: '另一项目', rootPath: '' },
        conversations: ['cv_neighbor', id].map((key) => ({
          id: key,
          title: key,
          parentConversationId: null,
          source: null,
        })),
        seq: 10,
      })
    if (path === '/api/workspaces') return json({ workspaceId: 'ws_other' })
    if (path.startsWith(`/api/conversations/${id}`) && ws !== 'ws_other') return json({}, 404)
    if (path === '/api/personalization/pet')
      return Promise.resolve(selectionWait).then(() => json(selected))
    if (path.endsWith('/files/idle.png')) return new Response(new Uint8Array([1]))
    if (path.endsWith('/files/rest.png'))
      return new Response(new Uint8Array([2, 7]), { status: restFails ? 503 : 200 })
    if (path === `/api/conversations/${id}`)
      return json({
        conversation: { title: '报告', parentConversationId: null },
        workspace: { id: 'ws_other', name: '另一项目', rootPath: '' },
      })
    if (path.endsWith('/queue')) return json({ queue: [], goal: null, commands: [] })
    if (path.endsWith('/history'))
      return json({
        messages: [],
        steps: [],
        runs: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        todos: [],
        live: { runId: null, seq: 10 },
      })
    if (path.endsWith('/runs')) return json({}, 503)
  })
  store = await import('../../lib/store/index.ts')
  store.client.bind({ base: PHONE, origin: 'mobile', token: 'remote' })
  store.client.connect()
  const socket = FakeSocket.all[0]!
  socket.start()
  socket.deliver({
    type: 'hello.ok',
    streamId: 'mobile',
    serverTime: remoteTime,
    capabilities: capabilitiesFor('android'),
    busyConversations: [],
    currentSeq: 0,
    resync: false,
    panelTabs: [],
  })
})
afterAll(async () => {
  store.client.close()
  await uninstallPage()
})

function pointer(el: Element, type: string, x: number, y: number) {
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 2,
      button: 0,
      bubbles: true,
      cancelable: true,
      pointerType: 'touch',
      clientX: x,
      clientY: y,
    }),
  )
}

async function mount() {
  const { render } = await import('solid-js/web')
  const { AppPet } = await import('./AppPet.tsx')
  const main = document.createElement('main')
  document.body.append(main)
  const dispose = render(
    () => (
      <>
        <div>
          <form id="conversation-composer">
            <div class="composer-body" />
          </form>
        </div>
        <AppPet />
      </>
    ),
    main,
  )
  return {
    main,
    get pet() {
      return main.querySelector('.petw-pet')!
    },
    close: () => {
      dispose()
      main.remove()
    },
  }
}

test('安卓显示内置宠物，跨项目提醒直接使用忙闲广播，不访问宠物库或轮次列表', async () => {
  expect(store.inAppPet).toBe(true)
  expect(store.petPrefs().place).toBe('app')
  const wait = Promise.withResolvers<void>()
  selectionWait = wait.promise
  const stop = store.observePet()
  const ui = await mount()
  const { main, close } = ui
  try {
    expect(main.querySelector('img')).toBeNull()
    selectionWait = undefined
    wait.resolve()
    await until(() => !!ui.pet, '设备确认使用内置形象')
    const pet = ui.pet
    const { setPetApply } = await import('../../lib/store/appearance/pet.ts')
    setPetApply({ id: 'unavailable', seq: 1 })
    expect(store.petPrefs().pack).toBeNull()
    expect(main.querySelector('img')?.getAttribute('src')).toStartWith('data:image/svg+xml')
    store.setWorkspace({ id: 'ws_here', root: '', name: '当前项目' })
    store.setState({ busyConversations: [id, 'cv_unconfirmed'], busyPrompts: { [id]: '汇总数据' } })
    expect(store.petEntries()).toEqual([
      { conversationId: id, title: '汇总数据', status: 'running' },
    ])
    expect(store.petBadge()).toBe('1')
    expect(main.querySelector('.petw-badge')?.textContent).toBe('1')
    pointer(pet, 'pointerdown', 50, 50)
    pointer(pet, 'pointerup', 50, 50)
    expect(main.querySelector('.petw-row-main')?.textContent).toContain('汇总数据')
    main.querySelector<HTMLButtonElement>('.petw-stop')!.click()
    expect(FakeSocket.all[0]?.sent.at(-1)).toMatchObject({
      type: 'conversation.interrupt',
      conversationId: id,
    })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    const socket = FakeSocket.all[0]!
    socket.deliver({
      seq: 1,
      at: remoteTime,
      event: { type: 'conversation.busy', conversationId: 'cv_unconfirmed', busy: false },
    })
    socket.deliver({
      seq: 2,
      at: remoteTime,
      event: {
        type: 'conversation.busy',
        conversationId: id,
        busy: false,
        result: { title: '汇总数据', outcome: 'awaiting_user' },
      },
    })
    expect(main.querySelector('.petw-bubble-state.awaiting_user')?.textContent).toBe('等待用户回复')
    expect(main.querySelector('.petw-badge')).toBeNull()
    expect(main.querySelector('.petw-bubble')?.textContent).toContain('汇总数据')
    const resolved = requests.filter((r) => r.path.startsWith(`/api/conversations/${id}`))
    expect(resolved).toHaveLength(0)
    expect(requests.some((r) => r.path.endsWith('/history'))).toBe(false)
    expect(requests.some((r) => r.path.endsWith('/runs'))).toBe(false)
    expect(requests.some((r) => r.path.startsWith('/api/conversations/cv_unconfirmed/'))).toBe(
      false,
    )
    expect(requests.some((r) => r.path.startsWith('/api/pets'))).toBe(false)
    expect(
      requests
        .filter((r) => r.path.startsWith('/api/conversations/'))
        .every((r) => r.origin === PHONE),
    ).toBe(true)
    store.setPetPrefs({ place: 'hidden' })
    const n = requests.length
    store.setState('busyConversations', ['cv_hidden'])
    store.setState('busyConversations', [])
    expect(requests.length).toBe(n)
  } finally {
    stop()
    close()
    store.setPetPrefs({ place: 'app' })
    const { dropResult } = await import('../../lib/store/appearance/pet.ts')
    dropResult(id)
  }
})

test('展开列表时跨项目任务直接转为完成，未取得会话资料也能提醒，切回后清除', async () => {
  const stop = store.observePet()
  const ui = await mount()
  const { main } = ui
  const socket = FakeSocket.all[0]!
  const current = 'cv_download'
  const focus = document.hasFocus
  document.hasFocus = () => true
  const running = (conversationId: string, seq: number) =>
    socket.deliver({
      seq,
      at: remoteTime,
      event: {
        type: 'conversation.busy',
        conversationId,
        busy: true,
        prompt: conversationId === id ? '新的提问' : '下载',
      },
    })
  const finish = (conversationId: string, seq: number) =>
    socket.deliver({
      seq,
      at: remoteTime,
      event: {
        type: 'conversation.busy',
        conversationId,
        busy: false,
        result: { outcome: 'done', title: conversationId === id ? '新的提问' : '其他项目' },
      },
    })
  try {
    await until(() => !!ui.pet, '宠物已显示')
    store.setState({
      activeConversation: current,
      conversations: [
        { id: current, title: '下载', parentConversationId: null, source: null },
      ] as never,
      todos: ['completed', 'completed', 'in_progress', 'pending'].map((status, i) => ({
        id: String(i),
        content: '检查',
        status,
      })) as never,
    })
    running(current, 3)
    running(id, 4)
    await until(() => main.querySelector('.petw-badge')?.textContent === '2', '两个主会话')
    pointer(ui.pet, 'pointerdown', 50, 50)
    pointer(ui.pet, 'pointerup', 50, 50)
    expect(main.querySelectorAll('.petw-row')).toHaveLength(2)
    expect(main.querySelector('.petw-list')?.textContent).toContain('新的提问')
    const sent = requests.length
    finish(id, 5)
    expect(main.querySelector('.petw-badge')?.textContent).toBe('2/4')
    expect(main.querySelectorAll('.petw-row')).toHaveLength(2)
    expect(main.querySelector('.petw-row-icon.done')?.parentElement?.textContent).toContain(
      '新的提问',
    )
    expect(requests).toHaveLength(sent)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(main.querySelector('.petw-bubble-state')?.textContent).toBe('已完成')
    expect(main.querySelector('.petw-bubble')?.textContent).toContain('新的提问')
    window.dispatchEvent(new Event('focus'))
    const display = (key: string) => {
      store.setState('conversations', [
        { id: key, title: key, parentConversationId: null },
      ] as never)
      store.setState('activeConversation', key)
      store.openView(key)
      store.setState('views', key, 'history', 'loading', null)
    }
    display(id)
    expect(main.querySelector('.petw-bubble')).toBeNull()
    expect(store.petResults()).toHaveLength(0)
    running('cv_unknown', 6)
    finish('cv_unknown', 7)
    expect(main.querySelector('.petw-bubble')?.textContent).toContain('其他项目')
    display('cv_unknown')
    finish('cv_unknown', 8)
    expect(store.petBubble()).toBeNull()
    expect(requests.some((r) => r.path.endsWith('/runs'))).toBe(false)
  } finally {
    document.hasFocus = focus
    store.setState({
      activeConversation: null,
      conversations: [],
      busyConversations: [],
      todos: [],
    })
    stop()
    ui.close()
  }
})

test('重连无法补发事件时从握手快照恢复结果，不读取历史轮次', async () => {
  const stop = store.observePet()
  const ui = await mount()
  const socket = FakeSocket.all[0]!
  const result = { title: '离线期间完成', outcome: 'done' }
  try {
    await until(() => !!ui.pet, '宠物已显示')
    socket.deliver({
      type: 'hello.ok',
      streamId: 'mobile',
      serverTime: remoteTime,
      capabilities: capabilitiesFor('android'),
      busyConversations: [id],
      busyPrompts: { [id]: '重连前的追加消息' },
      currentSeq: 9,
      resync: true,
      panelTabs: [],
    })
    await until(() => store.petEntries()[0]?.title === '重连前的追加消息', '恢复运行中的任务摘要')
    socket.deliver({
      type: 'hello.ok',
      streamId: 'mobile',
      serverTime: remoteTime,
      capabilities: capabilitiesFor('android'),
      busyConversations: [],
      settledConversations: [{ conversationId: id, result }],
      currentSeq: 10,
      resync: true,
      panelTabs: [],
    })
    expect(store.state.busyConversations).toEqual([])
    expect(ui.main.querySelector('.petw-bubble-state')?.textContent).toBe('已完成')
    expect(ui.main.querySelector('.petw-bubble')?.textContent).toContain('离线期间完成')
    expect(requests.some((r) => r.path.endsWith('/runs'))).toBe(false)
  } finally {
    const { dropResult } = await import('../../lib/store/appearance/pet.ts')
    dropResult(id)
    stop()
    ui.close()
  }
})

test('恢复同批结束的两项任务时依次显示气泡，重复握手不重复提醒', async () => {
  const { dropResult } = await import('../../lib/store/appearance/pet.ts')
  const stop = store.observePet()
  const ui = await mount()
  const ids = ['cv_report', 'cv_chart']
  const snapshot = {
    type: 'hello.ok',
    streamId: 'mobile',
    serverTime: remoteTime,
    capabilities: capabilitiesFor('android'),
    busyConversations: [],
    currentSeq: 11,
    resync: true,
    panelTabs: [],
    settledConversations: ids.map((conversationId) => ({
      conversationId,
      result: { title: conversationId, outcome: 'done' },
    })),
  }
  try {
    await until(() => !!ui.pet, '宠物已显示')
    jest.useFakeTimers()
    store.setState('busyConversations', ids)
    const bubble = () => ui.main.querySelector('.petw-bubble')?.textContent
    FakeSocket.all[0]!.deliver(snapshot)
    expect(bubble()).toBe('cv_report已完成')
    jest.advanceTimersByTime(store.PET_BUBBLE_MS - 1)
    FakeSocket.all[0]!.deliver(snapshot)
    expect(bubble()).toBe('cv_report已完成')
    jest.advanceTimersByTime(1)
    expect(bubble()).toBe('cv_chart已完成')
    jest.advanceTimersByTime(store.PET_BUBBLE_MS)
    expect(bubble()).toBeUndefined()
    expect(store.petEntries().map((r) => r.conversationId)).toEqual(['cv_chart', 'cv_report'])
  } finally {
    stop()
    ui.close()
    jest.useRealTimers()
    for (const key of ids) dropResult(key)
  }
})

test('三个主会话与两个子任务并行时，未打开的跨项目任务不依赖项目查询，重连后仍可操作', async () => {
  const socket = FakeSocket.all[0]!
  const here = 'cv_here'
  const other = 'cv_elsewhere'
  const busy = [here, 'cv_member', id, other, 'cv_worker']
  const titles = { [here]: '当前任务', [id]: '整理数据', [other]: '生成报告' }
  const snapshot = {
    type: 'hello.ok',
    streamId: 'mobile',
    serverTime: remoteTime,
    capabilities: capabilitiesFor('android'),
    busyConversations: busy,
    busyPrompts: titles,
    currentSeq: 12,
    resync: true,
    panelTabs: [],
  }
  const stop = store.observePet()
  const ui = await mount()
  const { dropResult } = await import('../../lib/store/appearance/pet.ts')
  try {
    store.setState({
      conversations: [{ id: here, parentConversationId: null, title: '旧标题' }] as never,
    })
    await until(() => !!ui.pet, '宠物已显示')
    const start = requests.length
    socket.deliver(snapshot)
    const badge = () => ui.main.querySelector('.petw-badge')?.textContent
    const rows = () =>
      Array.from(ui.main.querySelectorAll('.petw-row-main'), (row) => row.textContent)
    expect(badge()).toBe('3')
    pointer(ui.pet, 'pointerdown', 50, 50)
    pointer(ui.pet, 'pointerup', 50, 50)
    expect(rows()).toEqual(Object.values(titles))
    store.setState('conversations', [])
    expect(badge()).toBe('3')
    socket.deliver({ ...snapshot, currentSeq: 13 })
    await Promise.resolve()
    expect(rows()).toEqual(Object.values(titles))
    expect(
      requests
        .slice(start)
        .some(({ path }) =>
          Object.keys(titles).some((key) => path.startsWith(`/api/conversations/${key}`)),
        ),
    ).toBe(false)
    const event = (seq: number, conversationId: string, fields: object) =>
      socket.deliver({
        seq,
        at: remoteTime,
        event: { type: 'conversation.busy', conversationId, ...fields },
      })
    event(14, other, { busy: true, prompt: '最新要求' })
    event(15, other, { busy: true })
    expect(rows()).toEqual(['当前任务', '整理数据', '最新要求'])
    ui.main.querySelectorAll<HTMLButtonElement>('.petw-stop')[1]!.click()
    expect(socket.sent.at(-1)).toMatchObject({ type: 'conversation.interrupt', conversationId: id })
    event(16, id, { busy: false })
    expect(badge()).toBe('2')
    expect(rows()).toEqual(['当前任务', '最新要求'])
    event(17, other, { busy: false, result: { outcome: 'done', title: '最新要求' } })
    expect(badge()).toBe('1')
    expect(rows()).toEqual(['当前任务', '最新要求'])
    expect(ui.main.querySelectorAll('.petw-stop')).toHaveLength(1)
    expect(store.petResults().map((r) => r.conversationId)).toEqual([other])
  } finally {
    stop()
    ui.close()
    dropResult(other)
    store.setState({ busyConversations: [], busyPrompts: {}, conversations: [] })
  }
})

test('断线补发不覆盖快照中的新一轮或恢复已停止的会话，离线完成仍提醒', async () => {
  const { dropResult } = await import('../../lib/store/appearance/pet.ts')
  const socket = FakeSocket.all[0]!
  const stop = store.observePet()
  const task = 'cv_restarted'
  const done = 'cv_done_offline'
  const stopped = 'cv_stop_offline'
  const snapshot = {
    type: 'hello.ok',
    streamId: 'mobile',
    serverTime: remoteTime,
    capabilities: capabilitiesFor('android'),
    busyConversations: [task],
    busyPrompts: { [task]: '继续执行' },
    panelTabs: [],
    resync: false,
  }
  const replay = (seq: number, conversationId: string, fields: object) =>
    socket.deliver({
      seq,
      at: remoteTime,
      event: { type: 'conversation.busy', conversationId, ...fields },
    })
  try {
    socket.deliver({ ...snapshot, currentSeq: 18, resync: true })
    socket.deliver({ ...snapshot, currentSeq: 24 })
    const result = { outcome: 'done', title: '旧消息' }
    replay(19, task, { busy: false, result })
    expect(store.petBadge()).toBe('1')
    expect(store.petBubble()).toBeNull()
    replay(20, task, { busy: true, prompt: '较早的追加消息' })
    expect(store.petEntries()[0]?.title).toBe('继续执行')
    replay(21, task, { busy: true, prompt: '继续执行' })
    replay(22, stopped, { busy: true, prompt: '已停止' })
    expect(store.petBadge()).toBe('1')
    replay(23, stopped, { busy: false })
    replay(24, done, { busy: false, result: { outcome: 'done', title: '离线完成' } })
    expect(store.petEntries().map((e) => e.title)).toEqual(['继续执行', '离线完成'])
    expect(store.petBubble()?.conversationId).toBe(done)
    replay(25, task, { busy: false })
    expect(store.petBadge()).toBeNull()
  } finally {
    stop()
    for (const key of [task, done, stopped]) dropResult(key)
    store.setState({ busyConversations: [], busyPrompts: {} })
  }
})

test('跨项目点开完成通知时只读取目标会话，不将列表首项标为已读', async () => {
  const { receivePetResult, dropResult } = await import('../../lib/store/appearance/pet.ts')
  const focus = document.hasFocus
  document.hasFocus = () => true
  const stop = store.observePet()
  const start = requests.length
  try {
    store.setWorkspace({ id: 'ws_here', name: '当前项目', root: '' })
    receivePetResult(id, { title: '报告', outcome: 'done' })
    receivePetResult('cv_neighbor', { title: '图表', outcome: 'done' })
    await store.openPetEntry(id)
    await until(() => store.state.views[id]?.history.loading === null, '读取目标会话')
    expect(store.state.views[id]?.history.error).toBeNull()
    expect(store.state.activeConversation).toBe(id)
    expect(
      requests
        .slice(start)
        .filter((r) => r.path.endsWith('/history'))
        .map((r) => r.path),
    ).toEqual([`/api/conversations/${id}/history`])
    expect(store.petEntries()).toEqual([
      { conversationId: 'cv_neighbor', title: '图表', status: 'done' },
    ])
  } finally {
    stop()
    document.hasFocus = focus
    dropResult(id)
    dropResult('cv_neighbor')
    store.setState({ activeConversation: null, conversations: [], views: {} })
    store.setWorkspace(null)
  }
})

test('未能定位通知所属项目时保留结果以便重新打开', async () => {
  const { receivePetResult, dropResult } = await import('../../lib/store/appearance/pet.ts')
  const key = 'cv_unreachable'
  const stop = store.observePet()
  try {
    receivePetResult(key, { title: '生成图表', outcome: 'done' })
    await store.openPetEntry(key)
    expect(store.petEntries().map((r) => r.conversationId)).toContain(key)
  } finally {
    dropResult(key)
    stop()
  }
})

test('面板覆盖、正文尚未载入或读取失败时，已选会话仍保留未读结果', async () => {
  const { receivePetResult, dropResult } = await import('../../lib/store/appearance/pet.ts')
  const key = 'cv_reading'
  const focus = document.hasFocus
  document.hasFocus = () => true
  const stop = store.observePet()
  try {
    store.setWorkspace({ id: 'ws_preview', name: '预览', root: '' })
    store.setState('conversations', [
      { id: key, title: '报告', parentConversationId: null },
    ] as never)
    store.setState('activeConversation', key)
    store.openView(key)
    store.setState('views', key, 'history', 'loading', null)
    store.setSidePanel('files')
    store.setPanelMaximized(true)
    receivePetResult(key, { title: '报告', outcome: 'done' })
    expect(store.petResults()).toHaveLength(1)
    store.setState('views', key, 'history', 'loading', 'initial')
    store.closePanel()
    expect(store.petResults()).toHaveLength(1)
    store.setState('views', key, 'history', {
      loading: null,
      error: { phase: 'initial', message: '读取超时' },
    })
    expect(store.petResults()).toHaveLength(1)
    const history = () => requests.filter((r) => r.path === `/api/conversations/${key}/history`)
    const count = history().length
    await store.openPetEntry(key)
    expect(history()).toHaveLength(count + 1)
    expect(store.state.views[key]?.history.error).toBeNull()
    expect(store.petResults()).toHaveLength(0)
    await store.openPetEntry(key)
    expect(history()).toHaveLength(count + 1)
  } finally {
    stop()
    dropResult(key)
    store.closePanel()
    store.setState({ activeConversation: null, conversations: [], views: {} })
    store.setWorkspace(null)
    document.hasFocus = focus
  }
})

test('应用内宠物在后台或面板覆盖期间不消耗气泡时长', async () => {
  const { receivePetResult, dropResult } = await import('../../lib/store/appearance/pet.ts')
  const key = 'cv_hidden_result'
  const stop = store.observePet()
  const ui = await mount()
  try {
    await until(() => !!ui.pet, '宠物已显示')
    jest.useFakeTimers()
    store.setWorkspace({ id: 'ws_hidden', name: '预览', root: '' })
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    receivePetResult(key, { title: '后台结果', outcome: 'done' })
    jest.advanceTimersByTime(store.PET_BUBBLE_MS * 2)
    store.setSidePanel('files')
    store.setPanelMaximized(true)
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    jest.advanceTimersByTime(store.PET_BUBBLE_MS * 2)
    store.closePanel()
    expect(ui.main.querySelector('.petw-bubble')?.textContent).toBe('后台结果已完成')
    jest.advanceTimersByTime(store.PET_BUBBLE_MS)
    expect(ui.main.querySelector('.petw-bubble')).toBeNull()
    expect(store.petEntries()).toHaveLength(1)
  } finally {
    Reflect.deleteProperty(document, 'hidden')
    store.closePanel()
    store.setWorkspace(null)
    dropResult(key)
    stop()
    ui.close()
    jest.useRealTimers()
  }
})

test('应用内显示执行设备选中的宠物和停靠帧，切回内置宠物不改写查看端的选择', async () => {
  const { setPetsChange } = await import('../../lib/store/appearance/pet.ts')
  const anim = { frames: ['idle.png'], fps: 1 }
  selected = {
    id: 'whale',
    updatedAt: 42,
    pack: {
      name: '蓝鲸',
      size: 108,
      states: {
        idle: anim,
        desktop: anim,
        working: anim,
        done: anim,
        failed: anim,
        perch: { frames: ['rest.png'], fps: 1 },
      },
    },
  }
  restFails = true
  const stop = store.observePet()
  const { main, close } = await mount()
  try {
    await until(() => store.petPack()?.id === 'whale', '读取设备选择')
    const src = () => main.querySelector('img')?.getAttribute('src')
    await until(() => requests.some((r) => r.path.endsWith('/files/rest.png')), '收到首帧请求')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(src()).toBeUndefined()
    restFails = false
    store.setState('connection', 'reconnecting')
    store.setState('connection', 'ready')
    await until(() => !!src()?.startsWith('blob:'), '停靠帧已加载')
    const previous = store.petPack()
    const original = src()
    setPetsChange({ id: 'whale', removed: false, seq: 1 })
    await until(() => store.petPack() !== previous, '刷新同一版本')
    expect(src()).toBe(original)
    const rest = requests.filter((r) => r.path.endsWith('/files/rest.png'))
    expect(rest).toHaveLength(2)
    expect(rest.at(-1)).toMatchObject({
      origin: PHONE,
      path: '/api/personalization/pet/whale/files/rest.png',
      method: 'GET',
    })
    expect(main.querySelector<HTMLElement>('.petw-dock')!.style.width).toBe('136px')
    expect(main.style.getPropertyValue('--pet-dock-width')).toBe('')
    const figure = main.querySelector('.petw-pet')!
    await until(
      () => requests.some((r) => r.path.endsWith('/files/idle.png')),
      '停靠时备好站姿首帧',
    )
    pointer(figure, 'pointerdown', 45, 60)
    pointer(figure, 'pointermove', 150, 10)
    expect(src()).toStartWith('blob:')
    expect(src()).not.toBe(original)
    pointer(figure, 'pointercancel', 150, 10)
    expect(src()).toBe(original)
    const reads = requests.filter((r) => r.path === '/api/personalization/pet')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((r) => r.method === 'GET' && r.origin === PHONE)).toBe(true)
    expect(localStorage.getItem('qywork.pet')).not.toContain('whale')
    selected = null
    setPetsChange({ id: 'whale', removed: false, seq: 2 })
    await until(() => store.petPack() === null, '设备已切回内置宠物')
    expect(src()).toStartWith('data:image/svg+xml')
  } finally {
    stop()
    close()
  }
})

test('横屏时仅在输入框右上角附近恢复趴姿，矮屏站姿利用顶部留白避开输入框', async () => {
  const { createRoot } = await import('solid-js')
  const { PET_PAD, perchOffset } = await import('../../lib/pet-protocol.ts')
  const { appPetLayout } = await import('./app-pet-layout.ts')
  const size = 144
  const width = size + 2 * PET_PAD
  const { main, close } = await mount()
  const layer = main.querySelector<HTMLElement>('.petw-layer')!
  const area = new DOMRect(233, 37, 906, 675)
  const input = new DOMRect(326, 591, 720, 105)
  layer.getBoundingClientRect = () => area
  main.querySelector('.composer-body')!.getBoundingClientRect = () => input
  const { bounds, dispose } = createRoot((dispose) => ({
    bounds: appPetLayout(
      () => layer,
      () => width,
      () => PET_PAD,
      () => true,
      () => true,
    ),
    dispose,
  }))
  try {
    const drop = (center: number, bottom: number) =>
      bounds.drop(bounds.move(center - width / 2, bottom - size - PET_PAD))
    const point = drop(input.right - 66, input.top)
    expect(point).toBeNull()
    const dock = bounds.locate(point)
    const contact = perchOffset(size)
    expect(area.left + dock.x + contact.x).toBeCloseTo(input.right)
    expect(area.top + dock.y + contact.y).toBeCloseTo(input.top)
    const form = main.querySelector('form')!
    expect(form.style.getPropertyValue('--perch-rise')).toBe(`${Math.ceil(contact.y - PET_PAD)}px`)
    expect(form.style.getPropertyValue('--perch-inset')).toBe(`${Math.ceil(contact.x)}px`)
    expect(drop(input.right - width / 2, input.top)).toBeNull()
    expect(drop(input.right, input.top)).toBeNull()
    expect(drop(input.right - 66, input.top - PET_PAD - 1)).not.toBeNull()
    expect(drop(input.left + input.width / 2, input.top)).not.toBeNull()
    expect(drop(area.left + width / 2, input.top)).not.toBeNull()

    const short = new DOMRect(0, 37, 655, 283)
    const bar = new DOMRect(12, 193, 631, 111)
    layer.getBoundingClientRect = () => short
    main.querySelector('.composer-body')!.getBoundingClientRect = () => bar
    main.classList.add('empty')
    await until(() => bounds.locate(null).x === short.width - width, '重新测量横屏输入框')
    const floating = drop(short.width / 2, bar.top)!
    expect(floating.y).toBe(0)
    expect(short.top + bounds.locate(floating).y + size + PET_PAD).toBe(bar.top)
    expect(drop(bar.right - 66, bar.top)).toBeNull()
  } finally {
    dispose()
    close()
  }
})

test('屏幕坐标恒为零时仍按页面坐标拖动，取消不改动位置，返回输入框后重新停靠', async () => {
  const { readPetPoint, savePetPoint } = await import('./app-pet-layout.ts')
  const { main, pet, close } = await mount()
  const vp = new EventTarget()
  const descriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  const screen = Object.getOwnPropertyDescriptor(window, 'screen')
  const innerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  const device = { width: 390, height: 844 }
  Object.defineProperty(window, 'screen', { configurable: true, value: device })
  Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => device.width })
  const media = window.matchMedia
  let mobile = true
  window.matchMedia = (query) =>
    ({ ...media.call(window, query), matches: mobile }) as MediaQueryList
  try {
    const layer = main.querySelector<HTMLElement>('.petw-layer')!
    layer.getBoundingClientRect = () => new DOMRect(0, 36, 390, 684)
    main.querySelector('form')!.getBoundingClientRect = () => new DOMRect(12, 560, 366, 140)
    let edge = 600
    main.querySelector('.composer-body')!.getBoundingClientRect = () =>
      new DOMRect(12, edge, 366, 100)
    let hasPerch = false
    let size = 64
    const layout = await import('./app-pet-layout.ts')
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: Object.assign(vp, { offsetTop: 0, height: 720 }),
    })
    const { createRoot } = await import('solid-js')
    const { bounds, dispose } = createRoot((dispose) => ({
      bounds: layout.appPetLayout(
        () => layer,
        () => size + 28,
        () => 0,
        () => hasPerch,
        () => true,
      ),
      dispose,
    }))
    try {
      const dock = bounds.locate(null)
      expect(dock.y + 78).toBe(564)
      hasPerch = true
      const contact = bounds.locate(null)
      expect(contact.y + 14 + 64 * 0.94).toBeCloseTo(564)
      expect(bounds.drop(bounds.move(contact.x, contact.y + 36))).toBeNull()
      size = 144
      const whale = bounds.locate(null)
      expect(bounds.drop(bounds.move(whale.x - 12, whale.y + 36))).toBeNull()
      expect(bounds.drop(bounds.move(whale.x - 29, whale.y + 36 - 14))).not.toBeNull()
      edge = 365
      main.classList.add('empty')
      await until(
        () => Math.abs(bounds.locate(null).y + 36 + 14 + 144 * 0.94 - edge) < 1,
        '输入框仅移动时跟随边框',
      )
      edge = 600
      main.classList.remove('empty')
      await until(() => bounds.locate(null).y === whale.y, '恢复会话位置')
      size = 64
      hasPerch = false
      const p = bounds.drop(bounds.move(87, 172))!
      expect(bounds.locate(p)).toEqual({ x: 87, y: 136 })
      expect(bounds.drop(dock)).toBeNull()
      const near = { x: dock.x - 29, y: dock.y - 14 }
      expect(bounds.locate(bounds.drop(near))).toEqual(near)
      const menu = bounds.popup({ x: 0, y: 0 }, 244, 190)
      expect(menu.x).toBe(12)
      expect(menu.width).toBe(180)
      expect(menu.y).toBeGreaterThan(78)
      for (const [w, h, expected] of [
        [320, 655, 180],
        [430, 885, 180],
        [885, 430, 180],
        [712, 1139, 210],
        [1139, 712, 210],
        [160, 500, 136],
      ] as const) {
        Object.assign(device, { width: w, height: h })
        layer.getBoundingClientRect = () => new DOMRect(0, 36, w, 684)
        vp.dispatchEvent(new Event('resize'))
        const box = bounds.popup(bounds.locate({ x: 1, y: 0 }), 244, 250)
        expect(box.x + box.width).toBeLessThanOrEqual(w - 12)
        expect(box.width).toBe(expected)
        expect(bounds.popup(dock, 244, 34).width).toBe(expected)
      }
      layer.getBoundingClientRect = () => new DOMRect(0, 36, 1139, 684)
      Object.assign(device, { width: 1139, height: 712 })
      Object.assign(vp, { height: 318 })
      vp.dispatchEvent(new Event('resize'))
      const short = bounds.locate(null)
      const side = bounds.popup(short, 244, 250)
      expect(side.width).toBe(210)
      expect(side.x + side.width).toBeLessThan(short.x)
      expect(side.y + side.height).toBeLessThan(282)
      Object.assign(vp, { height: 720 })
      mobile = false
      vp.dispatchEvent(new Event('resize'))
      expect(bounds.popup(dock, 244, 34).width).toBe(244)
      Object.assign(vp, { height: 330 })
      vp.dispatchEvent(new Event('resize'))
      expect(bounds.locate(null).y + 78).toBe(294)
      savePetPoint(p)
      pointer(pet, 'pointerdown', 95, 180)
      pointer(pet, 'pointermove', 45, 60)
      expect(main.querySelector('.petw-dock.dragging')).not.toBeNull()
      pointer(pet, 'pointercancel', 45, 60)
      expect(readPetPoint()).toEqual(p)
      expect(main.querySelector('.petw-dock.dragging')).toBeNull()
      for (const interrupt of [
        () => window.dispatchEvent(new Event('blur')),
        () => document.dispatchEvent(new Event('visibilitychange')),
      ]) {
        pointer(pet, 'pointerdown', 95, 180)
        pointer(pet, 'pointermove', 42, 60)
        interrupt()
        expect(main.querySelector('.petw-dock.dragging')).toBeNull()
        pointer(pet, 'pointerdown', 60, 80)
        pointer(pet, 'pointermove', 120, 145)
        expect(main.querySelector('.petw-dock.dragging')).not.toBeNull()
        pointer(pet, 'pointercancel', 120, 145)
        expect(readPetPoint()).toEqual(p)
      }
      savePetPoint(bounds.drop(bounds.locate(null)))
      expect(readPetPoint()).toBeNull()
    } finally {
      dispose()
    }
  } finally {
    window.matchMedia = media
    if (innerWidth) Object.defineProperty(window, 'innerWidth', innerWidth)
    else Reflect.deleteProperty(window, 'innerWidth')
    if (screen) Object.defineProperty(window, 'screen', screen)
    else Reflect.deleteProperty(window, 'screen')
    if (descriptor) Object.defineProperty(window, 'visualViewport', descriptor)
    else Reflect.deleteProperty(window, 'visualViewport')
    savePetPoint(null)
    close()
  }
})
