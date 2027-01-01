/** 覆盖 App 顶栏和 android-actions.ts。只替换本机 HTTP、连接与系统动作桥，检查原请求号和可见结果。 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import { HOME, installPage, json, requests, respond, uninstallPage } from './page.test-helper.ts'

const project = { id: 'ws_local', name: '同名', root: '/local' }
const conversation = { id: 'cv_local', workspaceId: project.id, title: '核对' }
const account = {
  state: 'signed_in',
  accountId: 'a',
  email: 'local@example.com',
  deviceId: 'android',
}
const globals = globalThis as Record<string, unknown>
type Request = { requestId: string; action: string; text?: string; url?: string }
const calls: Request[] = []
const revoked: string[] = []
let resets = 0
const replies: ReturnType<typeof Promise.withResolvers<unknown>>[] = []
let owner: object = account
let store: typeof import('../store/index.ts')
let cloud: typeof import('../store/cloud.ts')
let host: HTMLDivElement
let dispose = () => {}
const button = () => host.querySelector<HTMLButtonElement>('.topbar-tools [aria-label="手机操作"]')
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="手机操作"]')
const status = () => dialog()?.querySelector('output')?.textContent
const click = (label: string) => {
  const el = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  expect(el).toBeDefined()
  el!.click()
}
const submit = (action: string, value = '') => {
  const select = dialog()!.querySelector('select')!
  select.value = action
  select.dispatchEvent(new Event('change', { bubbles: true }))
  const input = dialog()!.querySelector('textarea')
  if (input) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  dialog()!.querySelector<HTMLButtonElement>('.btn-primary')!.click()
}
const reply = async (i: number, status: string, requestId = calls[i]!.requestId) => {
  replies[i]!.resolve({ requestId, status })
  await Bun.sleep(0)
}

beforeAll(async () => {
  installPage(`${HOME}/?android=1`, {
    globals: { __QYWORK_ANDROID__: true, __QYWORK__: { token: 'home', base: HOME } },
  })
  respond((r) => {
    if (r.path === '/api/cloud/state') return json(owner)
    if (r.path === '/api/cloud/devices') return json({ deviceId: 'android', devices: [] })
    if (r.path === '/api/workspaces') return json({ workspaces: [] })
    if (r.path === '/api/workspace') return json(project)
    if (r.path === '/api/models') return json({ providers: [], library: [] })
    if (r.path === '/api/conversations') return json({ conversations: [conversation], seq: 1 })
    if (r.path.endsWith('/queue')) return json({ commands: [], goal: null, queue: [] })
    if (r.path.endsWith('/history'))
      return json({
        messages: [],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        nextCursor: null,
        earlierTurns: [],
        live: { seq: 1, runId: null, request: null },
      })
    return undefined
  })
  store = await import('../store/index.ts')
  cloud = await import('../store/cloud.ts')
  store.client.connect = () => {}
  await import('../../App.tsx')
}, 30000)

beforeEach(async () => {
  calls.length = replies.length = revoked.length = requests.length = 0
  owner = account
  globals.__QYWORK_ANDROID__ = true
  globals.__QYWORK_ANDROID_RESET__ = async () => {
    resets++
  }
  globals.__QYWORK_ANDROID_ACTION__ = (request: Request) => {
    calls.push(request)
    const task = Promise.withResolvers<unknown>()
    replies.push(task)
    return task.promise
  }
  globals.__QYWORK_ANDROID_REVOKE__ = async (requestId: string) => {
    revoked.push(requestId)
    return true
  }
  await cloud.refreshCloudState()
  store.setWorkspace(project)
  store.setState({ connection: 'ready', conversations: [], activeConversation: null, views: {} })
  const { App } = await import('../../App.tsx')
  const { render } = await import('solid-js/web')
  host = document.createElement('div')
  document.body.append(host)
  dispose = render(App, host)
  await until(
    () =>
      store.state.activeConversation === conversation.id && store.view().history.loading === null,
    '本机会话已恢复',
  )
})
afterEach(() => {
  dispose()
  host.remove()
  delete globals.__QYWORK_ANDROID_ACTION__
  delete globals.__QYWORK_ANDROID_REVOKE__
  delete globals.__QYWORK_ANDROID_RESET__
})
afterAll(uninstallPage)

test('安卓会话顶栏仅按本人选择请求原生确认，不把启动或选中应用报告为分享完成', async () => {
  expect(store.state.connection).toBe('ready')
  expect(store.workspace()?.id).toBe(project.id)
  expect(store.state.activeConversation).toBe(conversation.id)
  expect(button()).not.toBeNull()
  button()!.click()
  expect(calls).toHaveLength(0)
  submit('open', 'https://example.org/a?q=1')
  expect(calls[0]).toEqual({
    action: 'open',
    url: 'https://example.org/a?q=1',
    requestId: expect.any(String),
  })
  dialog()!.querySelector<HTMLButtonElement>('.btn-primary')!.click()
  expect(calls).toHaveLength(1)
  await reply(0, 'launched')
  expect(status()).toBe('已交给系统打开')
  submit('open', 'geo:0,0?q=上海')
  expect(calls[1]?.url).toBe('geo:0,0?q=上海')
  await reply(1, 'cancelled')
  expect(status()).toBe('已取消')
  submit('shareText', '一行\n另一行')
  expect(calls[2]).toEqual({
    requestId: expect.any(String),
    action: 'shareText',
    text: '一行\n另一行',
  })
  await reply(2, 'selected')
  expect(status()).toBe('已选择接收应用')
  submit('shareFile')
  expect(calls[3]).toEqual({ requestId: expect.any(String), action: 'shareFile' })
  await reply(3, 'unknown')
  expect(status()).toBe('系统处理结果未知')
  expect(new Set(calls.map((c) => c.requestId)).size).toBe(4)
  expect(requests.some((r) => r.path.includes('/browser') || r.path.includes('/attachments'))).toBe(
    false,
  )
})

test('非公开链接、无内容及非法参数不提交；原生拒绝和未知回执不显示成功', async () => {
  button()!.click()
  for (const url of [
    'http://example.org',
    'https://localhost',
    'https://127.0.0.1',
    'https://[::1]',
    'https://user@example.org',
    'file:///test',
    'content://picked/file',
    'intent://a',
    'geo:上海',
  ]) {
    submit('open', url)
    expect(status()).toContain('链接')
  }
  submit('shareText', '   ')
  expect(calls).toHaveLength(0)
  submit('shareText', '本人填写')
  replies[0]!.reject(new Error('已有系统操作等待确认'))
  await until(() => status() === '已有系统操作等待确认', '原生拒绝')
  submit('shareFile')
  await reply(1, 'selected', calls[0]!.requestId)
  expect(status()).not.toBe('已选择接收应用')
  submit('shareFile')
  await reply(2, 'revoked')
  expect(status()).toBe('请求已撤销')
})

for (const key of [
  '__QYWORK_ANDROID__',
  '__QYWORK_ANDROID_ACTION__',
  '__QYWORK_ANDROID_REVOKE__',
]) {
  test(`缺少 ${key} 时不提供入口，也不能从已打开的对话框提交`, () => {
    button()!.click()
    delete globals[key]
    submit('shareFile')
    expect(calls).toHaveLength(0)
    store.setState('conversations', [])
    store.setState('conversations', [conversation] as never)
    expect(button()).toBeNull()
  })
}

test('无主会话或连接时不提供手机操作入口', () => {
  const restore = () => store.setState('conversations', [conversation] as never)
  store.setState('conversations', [{ ...conversation, parentConversationId: 'parent' }] as never)
  expect(button()).toBeNull()
  store.setState('conversations', [{ ...conversation, workspaceId: 'ws_other' }] as never)
  expect(button()).toBeNull()
  restore()
  store.setState('connection', 'reconnecting')
  expect(button()).toBeNull()
  expect(calls).toHaveLength(0)
})

test('主动交给系统的分享停止收音但保留本次请求，迟到的通话结束事件不撤销分享', async () => {
  const voice = (kind: string) =>
    window.dispatchEvent(new CustomEvent('qywork-voice', { detail: { session: 'call', kind } }))
  voice('ready')
  button()!.click()
  submit('shareFile')
  voice('handoff')
  voice('ended')
  expect(revoked).toEqual([])
  await reply(0, 'selected')
  expect(status()).toBe('已选择接收应用')
})

test('文件选择器返回前切换同名项目，旧请求即使在返回原目标后才完成也不得生效', async () => {
  button()!.click()
  submit('shareFile')
  const before = resets
  const other = { ...project, id: 'ws_b', root: '/other' }
  store.setWorkspace(other)
  store.setState('conversations', [{ ...conversation, workspaceId: other.id }] as never)
  expect(revoked).toEqual([calls[0]!.requestId])
  expect(resets).toBeGreaterThan(before)
  expect(dialog()).toBeNull()
  store.setWorkspace(project)
  store.setState('conversations', [conversation] as never)
  button()!.click()
  submit('shareText', '另一条')
  await reply(0, 'selected')
  expect(status()).toBe('等待系统确认')
  await reply(1, 'cancelled')
  expect(status()).toBe('已取消')
  expect(calls).toHaveLength(2)
})

test('修改邮箱不撤销同一账号的操作，缺少账号标识时撤销且不再提供入口', async () => {
  button()!.click()
  submit('shareFile')
  const before = resets
  owner = { ...account, email: 'renamed@example.com' }
  await cloud.refreshCloudState()
  expect(resets).toBe(before)
  expect(status()).toBe('等待系统确认')
  owner = { ...account, accountId: undefined }
  await cloud.refreshCloudState()
  expect(revoked).toEqual([calls[0]!.requestId])
  expect(button() === null).toBe(true)
  expect(resets).toBeGreaterThan(before)
  await reply(0, 'selected')
  expect(dialog() === null).toBe(true)
})

test('旧通话迟到的结束事件不能撤销新通话期间发起的分享', async () => {
  const voice = (session: string, kind: string) =>
    window.dispatchEvent(new CustomEvent('qywork-voice', { detail: { session, kind } }))
  voice('old', 'ready')
  voice('new', 'ready')
  button()!.click()
  submit('shareFile')
  voice('old', 'ended')
  expect(revoked).toEqual([])
  await reply(0, 'selected')
  expect(status()).toBe('已选择接收应用')
})

for (const reason of [
  '换项目',
  '换会话',
  '切设备',
  '退出账号',
  '换账号',
  '断线',
  '接管',
  '离开页面',
  '主动撤销',
]) {
  test(`${reason}按原请求号撤销，旧操作回执不得改变后续操作`, async () => {
    button()!.click()
    submit('shareFile')
    const id = calls[0]!.requestId
    const before = resets
    if (reason === '换项目') store.setWorkspace({ ...project, id: 'ws_other' })
    if (reason === '换会话') {
      store.setState('conversations', [conversation, { ...conversation, id: 'cv_other' }] as never)
      store.setState('activeConversation', 'cv_other')
    }
    if (reason === '切设备') {
      const { switchDevice } = await import('../store/devices.ts')
      await switchDevice('dev_remote', { id: 'ws_other' }).catch(() => {})
    }
    if (reason === '退出账号' || reason === '换账号') {
      owner = reason === '退出账号' ? { state: 'signed_out' } : { ...account, accountId: 'other' }
      await cloud.refreshCloudState()
    }
    if (reason === '断线') store.setState('connection', 'offline')
    if (reason === '接管') {
      for (const kind of ['ready', 'ended'])
        window.dispatchEvent(new CustomEvent('qywork-voice', { detail: { kind, session: 'one' } }))
    }
    if (reason === '离开页面') window.dispatchEvent(new Event('pagehide'))
    if (reason === '主动撤销') click('撤销请求')
    if (['换项目', '换会话', '切设备', '退出账号', '换账号', '断线'].includes(reason))
      expect(resets).toBeGreaterThan(before)
    expect(revoked).toEqual([id])
    expect(dialog()).toBeNull()
    if (reason === '退出账号' || reason === '断线' || reason === '换项目')
      expect(button()).toBeNull()
    owner = account
    await cloud.refreshCloudState()
    store.setWorkspace(project)
    store.setState({ connection: 'ready', activeConversation: conversation.id })
    await until(() => button() !== null, '原项目重新可用')
    button()!.click()
    submit('open', 'https://example.org')
    expect(calls[1]!.requestId).not.toBe(id)
    await reply(0, 'selected')
    expect(status()).toBe('等待系统确认')
    await reply(1, 'launched')
    expect(status()).toBe('已交给系统打开')
    expect(revoked).toEqual([id])
  })
}
