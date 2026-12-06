/** 覆盖 /fork 从输入框提交、创建并选择分支、发送或恢复草稿的全过程，以及调度历史与概要页操作的归属。 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { SUBAGENT_NODE_ID } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(() => GlobalRegistrator.unregister())
let cleanup: (() => void) | undefined
afterEach(() => cleanup?.())

const source = 'cv_fork_source'
const branch = 'cv_fork_branch'
const other = 'cv_fork_other'
const child = 'cv_fork_child'
const childCopy = 'cv_fork_child_copy'
const summary = (id: string) => ({ id, workspaceId: 'ws_fork', provider: 'test', model: 'model' })
const page = {
  messages: [],
  runs: [],
  steps: [],
  workflowStarts: [],
  todos: [],
  earlierTurns: [],
  nextCursor: null,
  live: { seq: 0, runId: null, request: null },
}
const snapshot = {
  ...page,
  messages: [{ id: 'ms_fork', content: '核对接口', createdAt: 1 }],
  runs: [{ id: 'rn_fork', userMessageId: 'ms_fork', status: 'done', createdAt: 1 }],
  steps: [
    {
      id: 'st_fork',
      runId: 'rn_fork',
      kind: 'tool_action',
      toolName: 'subagent',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { name: '审阅', task: '检查接口' },
        nodes: {
          [SUBAGENT_NODE_ID]: { kind: 'role', label: '审阅', phase: 'done', subagentId: childCopy },
        },
        outcome: { status: 'success', message: '已派发' },
      },
    },
  ],
}

async function mount(httpFork = false) {
  const store = await import('../lib/store/index.ts')
  const { flushSession } = await import('../lib/session.ts')
  const { delegateEvents, render } = await import('solid-js/web')
  const { Composer } = await import('./Composer.tsx')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const { OverviewPanel } = await import('./OverviewPanel.tsx')
  const { NoticeCard } = await import('./NoticeCard.tsx')
  delegateEvents(['input', 'click', 'submit', 'keydown'])
  store.setWorkspace({ id: 'ws_fork', root: 'C:/work', name: 'work' })
  store.setState({
    activeConversation: source,
    conversations: [summary(source), summary(other)] as never,
    notice: null,
    busyConversations: [source],
    followUps: [],
  })
  const created = Promise.withResolvers<{ conversation: ReturnType<typeof summary> }>()
  const history = Promise.withResolvers<unknown>()
  const posts: { path: string; body: unknown }[] = []
  const commands: Parameters<typeof store.client.send>[0][] = []
  const { api, send } = store.client
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(init.body)) })
      if (httpFork) return api.call(store.client, path, init) as Promise<T>
      return (await created.promise) as T
    }
    if (path === '/api/models') return { providers: [], library: [] } as T
    if (path.includes('/history?'))
      return (path.includes(`/${branch}/`) ? await history.promise : page) as T
    if (path.endsWith('/context')) return { context: null } as T
    if (path.endsWith('/goal')) return { goal: null } as T
    if (path.endsWith('/commands')) return { commands: [] } as T
    if (path.endsWith('/queue')) return { queue: [] } as T
    if (path.endsWith('/board')) {
      const id = path.includes(`/${source}/`)
        ? child
        : path.includes(`/${branch}/`)
          ? childCopy
          : null
      return { subagents: id ? [{ id, title: '审阅', kind: 'role' }] : [], canvases: [] } as T
    }
    throw new Error(`未预期请求：${path}`)
  }
  store.client.send = (cmd) => {
    commands.push(cmd)
    return true
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <>
        <Composer empty={false} />
        <TranscriptRows items={store.transcript()} />
        <OverviewPanel />
        <NoticeCard />
      </>
    ),
    host,
  )
  const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
  const type = (value: string) => {
    input.value = value
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }
  const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
  cleanup = () => {
    dispose()
    for (const tab of store.panelTabs()) store.closePanelTab(tab.id)
    store.client.api = api
    store.client.send = send
    store.setState({
      activeConversation: null,
      conversations: [],
      busyConversations: [],
      followUps: [],
      notice: null,
    })
    store.setWorkspace(null)
    flushSession()
    sessionStorage.clear()
    host.remove()
  }
  return {
    store,
    host,
    input,
    type,
    submit,
    posts,
    commands,
    created,
    history,
    open: () => created.resolve({ conversation: summary(branch) }),
    offline: () => {
      store.client.send = send
    },
  }
}

test('主会话忙碌但子 agent 已结束：补全和空参数不创建，连续提交只在分支发送一次参数原文，分支可操作自己的子 agent 副本', async () => {
  const f = await mount()
  await until(() => !!f.host.querySelector('.overview-subagent .overview-row'), '原会话的子 agent')
  expect(f.host.querySelector('.overview-act')).toBeNull()
  f.type('/fo')
  const option = f.host.querySelector<HTMLButtonElement>('[role="option"]')!
  expect(option.textContent).toContain('/fork')
  expect(option.textContent).toContain('复制会话和子 agent，正在执行的任务仍在原会话运行')
  option.click()
  expect(f.input.value).toBe('/fork ')
  f.submit()
  expect(f.posts).toEqual([])
  const title = ' /goal 核对  输入\n  保留缩进  '
  f.type(`/fork ${title}`)
  f.input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  )
  f.submit()
  expect(f.posts).toEqual([{ path: `/api/conversations/${source}/fork`, body: { title } }])
  expect(f.commands).toEqual([])
  f.type('原会话后续草稿')
  f.store.applyEvent({
    seq: 1,
    at: 0,
    event: { type: 'conversation.created', conversation: summary(branch) },
  } as never)
  f.open()
  await until(() => f.store.state.activeConversation === branch, '切换至分支')
  expect(f.commands).toEqual([])
  expect(f.host.querySelector('.overview-subagent .overview-act')).toBeNull()
  f.type('分支后续草稿')
  expect(f.host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true)
  f.input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  )
  expect(f.commands).toEqual([])
  f.history.resolve(snapshot)
  await until(() => f.commands.length > 0, '分支首条消息')
  expect(f.commands).toEqual([
    expect.objectContaining({
      type: 'message.send',
      conversationId: branch,
      content: title,
      clientRequestId: expect.any(String),
    }),
  ])
  expect(f.store.state.followUps).toEqual([])
  expect(f.store.state.busyConversations.includes(source)).toBe(true)
  expect(f.store.state.conversations.filter((c) => c.id === branch)).toHaveLength(1)
  const node = f.host.querySelector<HTMLButtonElement>('button.wf-node')!
  expect(node.textContent).toContain('检查接口')
  expect(node.disabled).toBe(false)
  node.click()
  expect(f.store.panelTabs().at(-1)?.id).toBe(`conversation-${childCopy}`)
  expect(f.host.querySelector('.overview-act')).toBeNull()
  // 副本独立进入忙态之后，停止指令的父会话与子会话均属于分支。
  f.store.applyEvent({
    seq: 2,
    at: 0,
    event: { type: 'conversation.busy', conversationId: childCopy, busy: true },
  } as never)
  await until(() => !!f.host.querySelector('.overview-subagent .overview-act'), '副本的停止按钮')
  f.host.querySelector<HTMLButtonElement>('.overview-subagent .overview-act')!.click()
  expect(f.commands.slice(1)).toEqual([
    expect.objectContaining({
      type: 'subagent.stop',
      conversationId: branch,
      subagentId: childCopy,
    }),
  ])
  expect(f.store.state.busyConversations.includes(child)).toBe(false)
  expect(f.input.value).toBe('分支后续草稿')
  await f.store.selectConversation(source)
  expect(f.input.value).toBe('原会话后续草稿')
  await until(() => !!f.host.querySelector('.overview-subagent .overview-row'), '原会话的子 agent')
  f.host.querySelector<HTMLButtonElement>('.overview-subagent .overview-row')!.click()
  expect(f.store.panelTabs().at(-1)?.id).toBe(`conversation-${child}`)
})

test('子 agent 运行时仍提交请求，HTTP 409 的 error 原文显示且完整草稿保留', async () => {
  const f = await mount(true)
  f.store.setState('busyConversations', [source, child])
  const error = '子 agent 正在运行，请在结束或停止后创建分支'
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ error }, { status: 409 }),
  )
  try {
    const draft = '/fork 分支问题\n  保留格式  '
    f.type(draft)
    f.submit()
    await until(() => !!f.host.querySelector('.notice-card span'), '服务端拒绝说明')
    expect(f.host.querySelector('.notice-card span')?.textContent).toBe(error)
    expect(f.posts).toEqual([
      { path: `/api/conversations/${source}/fork`, body: { title: draft.slice(6) } },
    ])
    expect(f.input.value).toBe(draft)
    expect(f.store.state.activeConversation).toBe(source)
    expect(f.store.state.busyConversations.includes(child)).toBe(true)
    expect(f.commands).toEqual([])
  } finally {
    fetch.mockRestore()
  }
})

test('创建失败显示原因并保留完整命令，不向原会话发送', async () => {
  const f = await mount()
  f.type('/fork 检查接口')
  f.submit()
  f.created.reject(new Error('无法创建快照'))
  await until(() => f.store.state.notice?.reason === 'fork_failed', '创建失败通知')
  expect(f.store.state.notice?.message).toContain('无法创建快照')
  expect(f.store.state.activeConversation).toBe(source)
  expect(f.input.value).toBe('/fork 检查接口')
  expect(f.commands).toEqual([])
})

test('服务端未返回新会话时保留命令，绝不向原会话发送', async () => {
  const f = await mount()
  f.type('/fork 检查接口')
  f.submit()
  f.created.resolve({ conversation: summary(source) })
  await until(() => f.store.state.notice?.reason === 'fork_failed', '无效分支标识')
  expect(f.input.value).toBe('/fork 检查接口')
  expect(f.commands).toEqual([])
})

test('切出原会话再切回，旧的创建响应不会重新选择分支', async () => {
  const f = await mount()
  f.type('/fork 检查接口')
  f.submit()
  await f.store.selectConversation(other)
  await f.store.selectConversation(source)
  f.open()
  f.history.resolve(page)
  await until(() => f.store.state.notice?.reason === 'fork_selection_changed', '切换序号已改变')
  expect(f.store.state.activeConversation).toBe(source)
  expect(f.commands).toEqual([])
  await f.store.selectConversation(branch)
  expect(f.input.value).toBe('检查接口')
})

test('项目已切换，分支不进入其他项目的列表，当前草稿不变', async () => {
  const f = await mount()
  f.type('/fork 检查接口')
  f.submit()
  f.store.setWorkspace({ id: 'ws_other', name: '其他项目', root: 'C:/other' })
  f.store.setState({ activeConversation: other, conversations: [summary(other)] as never })
  f.type('其他项目草稿')
  f.open()
  await until(() => f.store.state.notice?.reason === 'fork_selection_changed', '项目已切换')
  expect(f.input.value).toBe('其他项目草稿')
  expect(f.store.state.conversations.map((c) => String(c.id))).toEqual([other])
  expect(f.commands).toEqual([])
})

for (const phase of ['创建分支', '加载分支历史'] as const) {
  test(`${phase}期间切换会话，延迟响应不改变选择、不发送，正文保存在分支`, async () => {
    const f = await mount()
    f.type('/fork 检查接口')
    f.submit()
    if (phase === '加载分支历史') {
      f.open()
      await until(() => f.store.state.activeConversation === branch, '分支历史请求')
    }
    const selected = phase === '创建分支' ? other : source
    await f.store.selectConversation(selected)
    f.type('当前会话草稿')
    f.open()
    f.history.resolve(page)
    await until(() => f.store.state.notice?.reason === 'fork_selection_changed', '取消自动发送')
    expect(f.store.state.activeConversation).toBe(selected)
    expect(f.input.value).toBe('当前会话草稿')
    expect(f.commands).toEqual([])
    await f.store.selectConversation(branch)
    expect(f.input.value).toBe('检查接口')
    expect(f.commands).toEqual([])
  })
}

for (const failure of ['历史读取失败', '发送时连接已断开'] as const) {
  test(`${failure}时不重新创建分支，首条正文与已输入的分支草稿都保留`, async () => {
    const f = await mount()
    f.type('/fork 检查接口')
    f.submit()
    f.open()
    await until(() => f.store.state.activeConversation === branch, '切换至分支')
    f.type('已有草稿')
    if (failure === '历史读取失败') f.history.reject(new Error(failure))
    else {
      f.offline()
      f.history.resolve(page)
    }
    await until(() => f.input.value === '检查接口\n\n已有草稿', '恢复未发送的正文')
    expect(f.posts).toHaveLength(1)
    expect(f.commands).toEqual([])
    expect(f.store.transcript().some((t) => t.text === '检查接口')).toBe(false)
    expect(
      failure === '历史读取失败'
        ? f.store.view().history.error?.message
        : f.store.state.notice?.reason,
    ).toBe(failure === '历史读取失败' ? failure : 'not_ready')
    await f.store.selectConversation(source)
    expect(f.input.value).toBe('')
  })
}
