/**
 * 本机页面操作另一台设备上的项目：请求的去向、令牌更换、断线与撤销访问、本机外壳能力的边界。
 * 覆盖 `store/devices.ts`、`store/client.ts`、`store/drafts.ts`、`devices/native.ts`、`devices/media.ts`。
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  FakeSocket,
  HOME,
  installPage,
  json,
  PHONE,
  pairing,
  requests,
  respond,
  uninstallPage,
} from '../devices/page.test-helper.ts'

const PROJECT = { id: 'ws_same', root: '/phone/same', name: '共同项目' }
const phone = {
  id: 'dev_phone',
  name: 'Pocket',
  platform: 'android',
  online: true,
  projects: [{ id: PROJECT.id, name: PROJECT.name, createdAt: 1, unavailable: false }],
}

let store: typeof import('./index.ts')
let devices: typeof import('./devices.ts')
let session: typeof import('../session.ts')
let reloads = 0
let opened = 0
let open: () => Response | Promise<Response>
let directory: () => Response

const socket = () => FakeSocket.all.at(-1)!
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeAll(async () => {
  installPage(`${HOME}/`, {
    globals: {
      __QYWORK__: { token: 'home', base: HOME },
      // 外壳主窗口：标签与 `SHELL_WEBVIEWS` 一致时才视为桌面端。
      __TAURI_INTERNALS__: {
        invoke: async (command: string) =>
          command === 'app_update'
            ? { mode: 'installed', currentVersion: '1.0.0', stage: 'idle', version: null }
            : undefined,
        transformCallback: () => 0,
        metadata: { currentWebview: { label: 'main' } },
      },
    },
    session: {
      'qywork.target': { deviceId: 'dev_phone', name: 'Pocket', platform: 'android' },
      '@dev_phone/qywork.workspace': PROJECT,
      'qywork.workspace': { id: PROJECT.id, root: 'C:/work/same', name: '本机的同名项目' },
    },
  })
  store = await import('./index.ts')
  await import('./connection.ts')
  devices = await import('./devices.ts')
  session = await import('../session.ts')
  const { navigation } = await import('../devices/target.ts')
  navigation.reload = () => {
    reloads++
  }
})
afterAll(uninstallPage)

beforeEach(() => {
  requests.length = reloads = opened = 0
  open = () => json(pairing(`token-${opened}`))
  directory = () => json({ deviceId: 'dev_pc', devices: [phone] })
  respond((r) => {
    if (r.path === '/api/cloud/devices') return directory()
    if (r.path === '/api/cloud/devices/dev_phone/open') {
      opened++
      return open()
    }
    return undefined
  })
})
afterEach(() => {
  jest.useRealTimers()
})

test('连接之前：执行请求失败而不发往本机，媒体地址不指向页面自身的来源', async () => {
  expect(store.workspace()).toEqual(PROJECT)
  await expect(store.client.api('/api/conversations')).rejects.toMatchObject({ status: 0 })
  expect(requests).toEqual([])
  expect(store.client.fileUrl('a.png', 1)).toStartWith('https://device.invalid/')
  expect(store.sendMessage('不应发出')).toBe(false)
})

test('打开设备后：执行请求带设备令牌与项目，本机级请求仍发往本机', async () => {
  devices.connectWorkspace()
  await until(() => FakeSocket.all.length === 1, '建立连接')
  expect(requests.map((r) => [r.origin, r.method, r.path, r.auth])).toEqual([
    [HOME, 'POST', '/api/cloud/devices/dev_phone/open', 'Bearer home'],
  ])
  expect(socket().url).toStartWith('wss://phone.qywork.io/stream')
  socket().accept()
  expect(socket().sent[0]).toMatchObject({ type: 'hello', token: 'token-1' })
  expect(store.state.connection).toBe('ready')

  await store.client.api('/api/conversations').catch(() => {})
  await devices.homeClient.api('/api/config').catch(() => {})
  // 界面运行记录在连接可用时上报，时机不固定：单独核对去向。
  const isLog = (r: { path: string }) => r.path === '/api/client-log'
  const sent = requests.slice(1)
  expect(sent.filter((r) => !isLog(r)).map((r) => [r.origin, r.path, r.ws, r.auth])).toEqual([
    [PHONE, '/api/conversations', 'ws_same', 'Bearer token-1'],
    [HOME, '/api/config', null, 'Bearer home'],
  ])
  expect(sent.filter(isLog).every((r) => r.origin === HOME && r.auth === 'Bearer home')).toBe(true)
})

test('同名项目的推理等级只读取并写入执行端，保留版本和其他型号', async () => {
  const config = { providers: { p: { models: { m: { effort: 'xhigh' }, other: {} } } } }
  respond((r) => {
    if (r.path === '/api/models') return json({ providers: [], library: [] })
    if (r.path !== '/api/config') return undefined
    if (r.method === 'GET') return json({ version: 'original', config })
    return json({ ok: true })
  })
  await store.setEffort('p', 'm', 'high')
  expect(
    requests.every((r) => r.origin === PHONE && r.ws === PROJECT.id && r.auth === 'Bearer token-1'),
  ).toBe(true)
  expect(requests.filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([
    {
      baseVersion: 'original',
      config: { providers: { p: { models: { m: { effort: 'high' }, other: {} } } } },
    },
  ])
})

test('查看另一台设备时，更新偏好只修改当前安装，账本只查询项目所属端', async () => {
  const { render } = await import('solid-js/web')
  const { UpdateSettings } = await import('../../components/settings/UpdateSettings.tsx')
  const { LedgerLink } = await import('../../components/run/RunsCard.tsx')
  const { actOnUpdate } = await import('./app-update.ts')
  const settings = { providers: {}, updates: { autoCheck: true, autoDownload: false } }
  respond((r) => {
    if (r.path === '/api/usage') return json({ totals: { cost: {} } })
    if (r.path !== '/api/config') return undefined
    if (r.method === 'GET') return json({ config: settings, version: 'home-version' })
    Object.assign(settings, (r.body as { config: typeof settings }).config)
    return json({ ok: true })
  })
  await actOnUpdate('check')
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <>
        <UpdateSettings />
        <LedgerLink revision="1" />
      </>
    ),
    root,
  )
  try {
    const check = () => root.querySelector<HTMLInputElement>('.app-update-section input')
    await until(() => check()?.disabled === false, '更新偏好已读取')
    expect(check()?.checked).toBe(true)
    check()!.checked = false
    check()!.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => !settings.updates.autoCheck && check()?.disabled === false, '更新偏好已保存')
    expect(check()?.checked).toBe(false)
    expect(settings.updates.autoDownload).toBe(false)
    expect(
      requests
        .filter((r) => r.path === '/api/config')
        .every((r) => r.origin === HOME && r.ws === null && r.auth === 'Bearer home'),
    ).toBe(true)
    expect(requests.find((r) => r.method === 'PUT')?.body).toMatchObject({
      baseVersion: 'home-version',
    })
    expect(root.querySelector('.run-ledger-label')?.textContent).toContain('远程设备')
    expect(requests.find((r) => r.path === '/api/usage')).toMatchObject({
      origin: PHONE,
      ws: PROJECT.id,
    })
  } finally {
    dispose()
    root.remove()
  }
})

test('到期前更换令牌：新连接握手成功后才接替，期间不显示重新连接', async () => {
  jest.useFakeTimers()
  devices.recoverAccess()
  jest.advanceTimersByTime(60_000)
  await flush()
  const first = socket()
  // 续接位置只随实际收到的事件推进，不取 `hello.ok` 报告的位置。
  const event = (seq: number) => ({
    type: 'event',
    seq,
    at: 0,
    event: {
      type: 'preferences.changed',
      preferences: { theme: 'light', fontScale: 1, followUpMode: 'queue', hideChatCredits: false },
    },
  })
  first.accept(5)
  first.deliver(event(5))
  const seen: string[] = []
  const { createEffect, createRoot } = await import('solid-js')
  const stop = createRoot((dispose) => {
    createEffect(() => seen.push(store.state.connection))
    return dispose
  })
  const video = store.client.fileUrl('a.mp4', 1)

  jest.advanceTimersByTime(12 * 60_000)
  await flush()
  const second = socket()
  expect(second).not.toBe(first)
  expect(first.readyState).toBe(1)
  second.accept(5)
  // 被接替的连接迟到的事件不再处理。
  first.deliver(event(6))
  expect(second.sent[0]).toMatchObject({ resume: { streamId: 'stream-1', lastSeq: 5 } })
  expect(first.readyState).toBe(3)
  expect(new Set(seen)).toEqual(new Set(['ready']))
  stop()

  // 页面上的旧地址失败后换为新令牌；其他地址与已是新令牌的地址不处理。
  const renewed = store.client.renewedUrl(video)
  expect(renewed).toContain(`token=token-${opened}`)
  expect(store.client.renewedUrl(renewed!)).toBeNull()
  expect(store.client.renewedUrl(`${HOME}/a?token=x`)).toBeNull()
})

test('更换令牌被拒：原连接继续使用，仍可发送', async () => {
  const current = socket()
  store.client.renew({ base: PHONE, token: 'refused', origin: 'desktop' })
  const refused = socket()
  expect(refused).not.toBe(current)
  refused.reject()
  expect([current.readyState, store.state.connection]).toEqual([1, 'ready'])
  const count = current.sent.length
  expect(store.client.send({ type: 'subscribe', conversationIds: [] } as never)).toBe(true)
  expect(current.sent).toHaveLength(count + 1)
})

test('握手被拒：重新打开设备取得新令牌，不显示未配对', async () => {
  const before = opened
  // 上一例留下一条被拒的连接，取仍在使用的一条。
  const last = FakeSocket.all.findLast((s) => s.readyState === 1)!
  jest.useFakeTimers()
  last.deliver({ type: 'hello.err', reason: 'bad_token', message: '令牌无效' })
  last.close()
  expect(store.state.connection).toBe('reconnecting')
  jest.advanceTimersByTime(60_000)
  await flush()
  expect(opened).toBe(before + 1)
  socket().accept()
  expect(store.state.connection).toBe('ready')
})

test('设备离线：报告离线且不改由本机执行，恢复后重新连接', async () => {
  jest.useFakeTimers()
  open = () => json({ message: '设备已离线' }, 409)
  const count = FakeSocket.all.length
  socket().deliver({ type: 'hello.err', reason: 'bad_token', message: '令牌无效' })
  socket().close()
  jest.advanceTimersByTime(60_000)
  await flush()
  expect([store.state.connection, store.state.connectionDetail]).toEqual(['offline', '设备离线'])
  expect(store.sendMessage('不应发出')).toBe(false)
  expect(store.client.send({ type: 'subscribe', conversationIds: [] } as never)).toBe(false)
  // 页面正在重试，不提示重新打开应用。
  expect(store.state.notice?.message).toBe('设备离线')
  expect(FakeSocket.all).toHaveLength(count)
  expect(requests.every((r) => r.origin === HOME && r.path.endsWith('/open'))).toBe(true)

  open = () => json(pairing('token-back'))
  jest.advanceTimersByTime(60_000)
  await flush()
  socket().accept()
  expect(socket().sent[0]).toMatchObject({ token: 'token-back' })
  expect([store.state.connection, store.state.notice]).toEqual(['ready', null])
})

test('服务端拒绝消息：内容放回原会话的草稿，撤去预先显示的消息，不覆盖此后的输入', async () => {
  const { draftOf, updateDraft } = await import('./drafts.ts')
  const { applyRejected } = await import('./connection.ts')
  const { openView } = await import('./state.ts')
  store.setState({ activeConversation: 'cv_1', busyConversations: [], followUps: [] })
  openView('cv_1')
  const file = { type: 'file', name: 'a.txt', mime: 'text/plain', size: 1, path: '/phone/a.txt' }
  expect(store.sendMessage('原消息', [file] as never)).toBe(true)
  const { clientRequestId } = socket().sent.at(-1) as unknown as { clientRequestId: string }
  expect(store.transcript()).toHaveLength(1)
  updateDraft('cv_1', (d) => ({ ...d, text: '后输入的内容' }))
  const frame = {
    type: 'command.rejected',
    command: 'message.send',
    reason: 'invalid_payload',
    message: '附件不存在或不属于当前项目和会话',
    clientRequestId,
  } as const
  applyRejected(frame)
  applyRejected(frame)
  expect(draftOf('cv_1')).toEqual({
    text: '原消息\n\n后输入的内容',
    attachments: [file],
  } as never)
  expect([store.transcript().length, store.isRunning()]).toEqual([0, false])
})

test('另一台设备的偏好不应用到本页；桌面外壳不操作其他设备上的项目', async () => {
  const { nativeProject } = await import('../devices/native.ts')
  const { editPreferences } = await import('./appearance/preferences.ts')
  expect([store.isDesktopShell(), nativeProject()]).toEqual([true, false])
  editPreferences({ theme: 'dark' })
  socket().deliver({
    type: 'event',
    seq: 100,
    at: 0,
    event: {
      type: 'preferences.changed',
      preferences: { theme: 'light', fontScale: 1, followUpMode: 'queue', hideChatCredits: false },
    },
  })
  expect(store.theme()).toBe('dark')
})

test('访问被撤销：清除该设备的草稿与目标并重新加载，本机的记录保留', async () => {
  const { updateDraft } = await import('./drafts.ts')
  sessionStorage.setItem('qywork.drafts', JSON.stringify({ cv_1: { text: '本机草稿' } }))
  sessionStorage.setItem('@dev_phone/qywork.folds', '{}')
  updateDraft('cv_1', () => ({ text: '手机上的草稿', attachments: [] }))
  directory = () => json({ deviceId: 'dev_pc', devices: [] })
  await devices.refreshDevices()
  expect(reloads).toBe(1)
  session.flushSession()
  expect(sessionStorage.getItem('qywork.target')).toBeNull()
  expect(Object.keys(sessionStorage).filter((k) => k.startsWith('@'))).toEqual([])
  expect(sessionStorage.getItem('qywork.drafts')).toContain('本机草稿')
  expect(store.sendMessage('不应发出')).toBe(false)
})
