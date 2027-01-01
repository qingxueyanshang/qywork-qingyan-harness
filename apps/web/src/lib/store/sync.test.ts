/** 覆盖会话历史、实时事件和列表请求交错时，重连、分页与项目切换后的最终显示。 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

GlobalRegistrator.register({ url: 'http://localhost/' })
const store = await import('./index.ts')
const { flushPace } = await import('./events/pace.ts')
const { client, state, setState, applyEvent, reloadActiveConversation, transcript, view } = store
const api = client.api
const ws = { id: 'ws_a', root: 'C:/a', name: '甲' }
const id = 'cv_a'
const summary = (id: string) => ({ id, workspaceId: ws.id, title: id, updatedAt: 1 })
const message = (n: number) => ({ id: `ms_${n}`, content: `消息${n}`, createdAt: n })
const page = (first: number, last: number) => ({
  messages: Array.from({ length: last - first + 1 }, (_, i) => message(first + i)),
  runs: [],
  steps: [],
  todos: [],
  workflowStarts: [],
  earlierTurns: Array.from({ length: first - 1 }, (_, i) => ({ id: `ms_${i + 1}` })),
  nextCursor: first > 1 ? `ms_${first}` : null,
  live: { seq: 10, runId: null, request: null },
})
const event = (seq: number, event: object) =>
  applyEvent({ seq, at: 1, conversationId: id, event } as never)
const ids = () => transcript().map((t) => t.id)
let response: (path: string) => unknown

beforeEach(() => {
  store.setWorkspace(ws)
  setState({ activeConversation: id, conversations: [summary(id), summary('cv_b')] as never })
  store.openView(id)
  client.api = (async (path: string) => {
    if (path.endsWith('/queue')) return { queue: [], goal: null, commands: [] }
    if (path.endsWith('/context')) return { context: null }
    return response(path)
  }) as typeof api
})
afterEach(() => {
  flushPace()
  client.api = api
  for (const tab of store.panelTabs()) store.closePanelTab(tab.id)
  setState({ activeConversation: null, conversations: [], views: {} })
  store.setWorkspace(null)
})
afterAll(() => GlobalRegistrator.unregister())

test('重连时最新页向后移动，已加载的更早轮次仍在前面，下一页从原边界继续', async () => {
  response = () => page(4, 5)
  await reloadActiveConversation()
  response = () => page(2, 3)
  await store.loadOlderConversation(id)
  response = () => page(5, 6)
  const loading = reloadActiveConversation()
  event(11, { type: 'run.started', runId: 'rn_7', userMessageId: 'ms_7', userMessage: message(7) })
  await loading
  expect(ids()).toEqual(['ms_2', 'ms_3', 'ms_4', 'ms_5', 'ms_6', 'ms_7'])
  expect(view().history.nextCursor).toBe('ms_2')
  expect(view().history.earlierTurns.map((t) => t.id)).toEqual(['ms_1'])
  response = (path) => {
    expect(path).toContain('before=ms_2')
    return page(1, 1)
  }
  expect(await store.loadOlderConversation(id)).toBe(true)
  expect(ids()).toEqual(['ms_1', 'ms_2', 'ms_3', 'ms_4', 'ms_5', 'ms_6', 'ms_7'])
})

test('断线期间超过一页时从新游标补齐中间记录，不将断线前的旧轮次追加到末尾', async () => {
  response = () => page(1, 2)
  await reloadActiveConversation()
  response = () => page(5, 6)
  await reloadActiveConversation()
  expect(ids()).toEqual(['ms_5', 'ms_6'])
  expect(view().history.nextCursor).toBe('ms_5')
  response = () => page(1, 4)
  expect(await store.loadOlderConversation(id)).toBe(true)
  expect(ids()).toEqual(['ms_1', 'ms_2', 'ms_3', 'ms_4', 'ms_5', 'ms_6'])
})

test('正文增量与历史页交错时既不截断也不重复，同一用户消息只显示一次', async () => {
  const injected = { id: 'st_input', kind: 'user', content: '补充', runId: 'rn_1' }
  response = () => ({
    ...page(1, 1),
    runs: [{ id: 'rn_1', userMessageId: 'ms_1', clientRequestId: 'request', finishedAt: null }],
    steps: [injected, { id: 'st_text', runId: 'rn_1', kind: 'text', content: '甲' }],
    live: { seq: 10, runId: 'rn_1', request: null },
  })
  setState('views', id, 'transcript', [{ id: 'local_request', text: '消息1', kind: 'user' }])
  const delta = (seq: number, delta: string) =>
    event(seq, { type: 'text.delta', runId: 'rn_1', stepId: 'st_text', delta, at: seq })
  const loading = reloadActiveConversation()
  delta(9, '甲')
  delta(11, '乙')
  flushPace()
  await loading
  expect(transcript().map((t) => t.text)).toEqual(['消息1', '补充', '甲乙'])
  await reloadActiveConversation()
  event(6, { type: 'run.started', runId: 'rn_1', userMessageId: 'ms_1', userMessage: message(1) })
  event(7, { type: 'message.injected', stepId: injected.id, content: injected.content })
  delta(9, '甲')
  delta(11, '乙')
  flushPace()
  expect(transcript().map((t) => t.text)).toEqual(['消息1', '补充', '甲乙'])
})

test('重连无法补发时同时恢复当前会话和可见子会话', async () => {
  store.openConversationTab('cv_child', '子会话')
  response = (path) => (path.includes('/cv_child/') ? page(1, 2) : page(1, 1))
  ;(client as unknown as { opts: { onResync(): void } }).opts.onResync()
  await until(() => view().history.loading === null, '主会话已恢复')
  expect(ids()).toEqual(['ms_1'])
  expect(store.viewOf('cv_child').transcript.map((t) => t.id)).toEqual(['ms_1', 'ms_2'])
})

test('删除通知先于旧列表响应时保留当前会话，删除当前会话时只选择一次', async () => {
  const pageRead = Promise.withResolvers<unknown>()
  response = () => pageRead.promise
  const pending = store.loadConversations()
  const remove = (target: string, seq: number) =>
    event(seq, { type: 'conversation.deleted', workspaceId: ws.id, conversationIds: [target] })
  remove('cv_b', 12)
  pageRead.resolve({ conversations: [summary(id), summary('cv_b')], seq: 11 })
  await pending
  expect(state.conversations.map((c) => String(c.id))).toEqual([id])
  expect(state.activeConversation).toBe(id)
  let reads = 0
  response = (path) => {
    if (path !== '/api/conversations') return page(1, 1)
    reads++
    return { conversations: [summary('cv_c')], seq: 13 }
  }
  remove(id, 13)
  remove(id, 13)
  await until(() => state.activeConversation === 'cv_c' && !view().history.loading, '已切换会话')
  expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_c'])
  expect(state.views[id]).toBeUndefined()
  expect(reads).toBe(1)
})

test('连续切换均失败时恢复已确认项目，较早的失败不覆盖后一次选择', async () => {
  const first = Promise.withResolvers<never>()
  const last = Promise.withResolvers<never>()
  const requests = [first, last]
  response = (path) => {
    if (path === '/api/workspaces') return requests.shift()!.promise
    if (path === '/api/conversations') return { conversations: [summary('cv_wrong')], seq: 1 }
    return page(1, 1)
  }
  const openingB = store.activateWorkspace({ id: 'ws_b', rootPath: 'C:/b', name: '乙' })
  const openingC = store.activateWorkspace({ id: 'ws_c', rootPath: 'C:/c', name: '丙' })
  last.reject(new Error('丙已离线'))
  await expect(openingC).rejects.toThrow('丙已离线')
  first.reject(new Error('乙已离线'))
  const late = await openingB.catch((error: unknown) => error)
  expect(store.workspace()).toEqual(ws)
  expect(late).toBeUndefined()
  expect(state.activeConversation).toBe(id)
  expect(state.conversations.map((c) => String(c.id))).toEqual([id, 'cv_b'])
})

test('切换项目失败时仍应用原项目期间的归档和新建通知', async () => {
  const pending = Promise.withResolvers<never>()
  response = (path) => (path.includes('/history') ? page(1, 1) : pending.promise)
  const changing = store.activateWorkspace({ id: 'ws_b', rootPath: 'C:/b', name: '乙' })
  event(1, { type: 'conversation.archived', workspaceId: ws.id, conversationIds: [id] })
  event(2, { type: 'conversation.created', conversation: summary('cv_c') })
  pending.reject(new Error('切换失败'))
  await expect(changing).rejects.toThrow('切换失败')
  expect(state.conversations.map((c) => String(c.id))).toEqual(['cv_c', 'cv_b'])
  expect(state.activeConversation).toBe('cv_c')
})

test('创建分支的响应晚于归档通知时不重新打开分支或发送消息', async () => {
  const { forkConversation } = await import('./actions.ts')
  const branch = summary('cv_fork')
  const pending = Promise.withResolvers<unknown>()
  response = (path) => (path.includes('/fork') ? pending.promise : page(1, 1))
  const creating = forkConversation('分支消息')
  event(2, { type: 'conversation.created', conversation: branch })
  event(3, { type: 'conversation.archived', workspaceId: ws.id, conversationIds: [branch.id] })
  pending.resolve({ conversation: branch })
  await expect(creating).rejects.toThrow('分支已不在会话列表中')
  expect(state.conversations.map((c) => String(c.id))).toEqual([id, 'cv_b'])
  expect(state.activeConversation).toBe(id)
})

test('同一会话在另一端再次改名，较早的响应不覆盖新标题', async () => {
  const pending = Promise.withResolvers<unknown>()
  response = () => pending.promise
  const renaming = store.renameConversation(id, '较早')
  event(6, { type: 'conversation.updated', conversationId: id, updatedAt: 1, title: '较新' })
  pending.resolve({ conversation: { ...summary(id), title: '较早' }, seq: 5 })
  await renaming
  expect(state.conversations[0]?.title).toBe('较新')
})
