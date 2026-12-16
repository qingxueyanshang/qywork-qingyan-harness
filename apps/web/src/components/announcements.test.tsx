/**
 * 公告：`lib/store/announcements.ts`（读取、未读判定、已读记录与紧急公告的自动弹窗）、`lib/store/cloud.ts` 的 `markAnnouncementSeen`、
 * `lib/store/release-notes.ts` 关闭时的已读记录与 `AnnouncementsDialog.tsx`（列表渲染、关闭）。服务端接口以替身代替，已读位置在替身的账号状态中。
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Announcement, CloudState } from '@qywork/core'

let store: typeof import('../lib/store/index.ts')
let feed: typeof import('../lib/store/announcements.ts')
let cloudStore: typeof import('../lib/store/cloud.ts')
let notesStore: typeof import('../lib/store/release-notes.ts')
let originalApi: typeof store.client.api
let calls: string[]
/** 替身的返回：公告列表，或抛出的错误。 */
let reply: Announcement[] | Error
/** 替身的账号状态：已读位置保存在其中，与云端账号相同。 */
let account: Extract<CloudState, { state: 'signed_in' }>
/** 读取账号状态时代替 `account` 的返回：另一种账号状态，或抛出的错误（本机服务无法访问）。 */
let stateReply: CloudState | Error | null

const notice = (id: string, publishedAt: string, popup = false): Announcement => ({
  id,
  kind: 'notice',
  version: null,
  title: `通知 ${id}`,
  body: '今晚 23:00 维护。',
  publishedAt,
  popupAt: popup ? publishedAt : null,
})
const RELEASE: Announcement = {
  id: '1',
  kind: 'release',
  version: '0.3.11',
  title: 'qywork 0.3.11 更新',
  body: '### 云端账号\n\n- 应用内登录',
  publishedAt: '2026-11-04T11:22:21.544Z',
  popupAt: null,
}

const position = (id: string) => ({
  publishedAt: id === '1' ? RELEASE.publishedAt : `2026-11-0${Number(id) + 3}T08:00:00.000Z`,
  popupAt: null,
})

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
  store = await import('../lib/store/index.ts')
  feed = await import('../lib/store/announcements.ts')
  cloudStore = await import('../lib/store/cloud.ts')
  notesStore = await import('../lib/store/release-notes.ts')
  originalApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(path)
    if (path === '/api/cloud/state') {
      if (stateReply instanceof Error) throw stateReply
      return structuredClone(stateReply ?? account) as T
    }
    if (path.startsWith('/api/cloud/release-notes?version=')) {
      const version = new URLSearchParams(path.split('?')[1]).get('version')
      const release = reply instanceof Error ? undefined : reply.find((a) => a.version === version)
      return (release ? { ...release, version } : null) as T
    }
    if (path === '/api/cloud/announcements/seen') {
      const { publishedAt, popupAt } = JSON.parse(String(init?.body))
      account = { ...account, announcementRead: { publishedAt, popupAt } }
      return structuredClone(account) as T
    }
    if (path !== '/api/cloud/announcements') throw new Error(`unexpected ${path}`)
    if (reply instanceof Error) throw reply
    return structuredClone(reply) as T
  }
})

beforeEach(async () => {
  account = {
    state: 'signed_in',
    email: 'me@example.com',
    name: '',
    credits: 1,
    avatar: null,
    provider: 'qywork',
    origin: 'https://qywork.io',
    recharge: false,
    announcementRead: null,
    support: false,
    supportUnread: 0,
  }
  stateReply = { state: 'signed_out' }
  calls = []
  await cloudStore.refreshCloudState()
  stateReply = null
  feed.closeAnnouncements()
  calls = []
  await cloudStore.refreshCloudState()
  calls = []
})

afterAll(async () => {
  store.client.api = originalApi
  await GlobalRegistrator.unregister()
})

test('最新一条未读时显示圆点；打开后记为已读并写入云端账号；另一端已读后本端读取账号状态即为已读；有更新的公告时再次未读', async () => {
  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  expect(calls).toEqual(['/api/cloud/announcements'])
  expect(feed.announcements().map((a) => a.id)).toEqual(['2', '1'])
  expect(feed.announcementsUnread()).toBe(true)

  feed.openAnnouncements()
  expect(feed.announcementsOpen()).toBe(true)
  expect(feed.announcementsUnread()).toBe(false)
  await Bun.sleep(0)
  expect(calls).toContain('/api/cloud/announcements/seen')
  expect(account.announcementRead).toEqual(position('2'))
  expect(localStorage.getItem('qywork.announcements.seen')).toBeNull()
  feed.closeAnnouncements()
  expect(feed.announcementsOpen()).toBe(false)

  await feed.loadAnnouncements()
  expect(feed.announcementsUnread()).toBe(false)
  reply = [
    notice('3', '2026-11-06T08:00:00.000Z'),
    notice('2', '2026-11-05T08:00:00.000Z'),
    RELEASE,
  ]
  await feed.loadAnnouncements()
  expect(feed.announcementsUnread()).toBe(true)
  // 另一端（官网或另一台设备上打开的界面）标记已读之后，本端重新读取账号状态即为已读。
  account = { ...account, announcementRead: position('3') }
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)
})

/**
 * 原始失败形状：云端读取失败时账号状态的已读位置为 null，与「未读过任何公告」相同，最新一条被判为未读，
 * 窗口每次获得焦点时都会读取，每失败一次，圆点即重新出现。
 */
test('账号状态 成功 → 失败 → 成功：已读位置未取得时不视为未读，沿用的值照常判定；退出后不视为未读', async () => {
  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  account = { ...account, announcementRead: position('2') }
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)

  // 服务端从未取得已读位置：缺省。
  const { announcementRead: _seen, ...unknown } = account
  stateReply = unknown
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)
  // 本机服务本身无法访问：账号状态不变。
  stateReply = new Error('无法连接服务端')
  await expect(cloudStore.refreshCloudState()).rejects.toThrow('无法连接服务端')
  expect(feed.announcementsUnread()).toBe(false)

  stateReply = null
  reply = [notice('3', '2026-11-06T08:00:00.000Z'), notice('2', '2026-11-05T08:00:00.000Z')]
  await feed.loadAnnouncements()
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(true)
  // 读取失败时服务端沿用上一次取得的值：确有未读时圆点保留。
  stateReply = { ...account, credits: null }
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(true)
  stateReply = null
  account = { ...account, announcementRead: position('3') }
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)

  stateReply = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)
})

test('已读位置未取得时打开公告窗口同样写入已读位置', async () => {
  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  const { announcementRead: _seen, ...unknown } = account
  account = unknown
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)
  // 写入请求在 `openAnnouncements` 返回前即已发出（替身同步记录已读位置）。
  feed.openAnnouncements()
  expect(calls).toContain('/api/cloud/announcements/seen')
  expect(account.announcementRead).toEqual(position('2'))
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)
})

/** 原始失败形状：更新后弹出本版说明，关闭后账号入口与铃铛仍显示该版本公告未读。 */
test('本版说明关闭后，该版本公告未读时记为已读，其后未读的公告仍为未读；该版本公告已读时不写入', async () => {
  reply = [RELEASE, notice('0', '2026-11-03T08:00:00.000Z')]
  await feed.loadAnnouncements()
  expect(feed.announcementsUnread()).toBe(true)
  localStorage.clear()
  await notesStore.showReleaseNotesOnce('0.3.11')
  expect(notesStore.releaseNotesShown()?.title).toBe('qywork 0.3.11 更新')
  notesStore.closeReleaseNotes()
  expect(feed.announcementsUnread()).toBe(false)
  await Bun.sleep(0)
  expect(account.announcementRead).toEqual(position('1'))
  await cloudStore.refreshCloudState()
  expect(feed.announcementsUnread()).toBe(false)

  // 本版公告之后另有通知：另一端已读该通知时，关闭本版说明不使已读位置回退。
  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  account = { ...account, announcementRead: position('2') }
  await cloudStore.refreshCloudState()
  localStorage.clear()
  await notesStore.showReleaseNotesOnce('0.3.11')
  calls = []
  notesStore.closeReleaseNotes()
  await Bun.sleep(0)
  expect(calls).not.toContain('/api/cloud/announcements/seen')
  expect(account.announcementRead).toEqual(position('2'))

  // 本版公告与其后的通知都未读：只记到本版公告，通知仍为未读。
  account = { ...account, email: 'other@example.com', announcementRead: null }
  await cloudStore.refreshCloudState()
  localStorage.clear()
  await notesStore.showReleaseNotesOnce('0.3.11')
  notesStore.closeReleaseNotes()
  await Bun.sleep(0)
  expect(account.announcementRead).toEqual(position('1'))
  expect(feed.announcementsUnread()).toBe(true)
})

/** 原始需求：紧急公告须让已登录的用户都看到，不依赖用户点开铃铛，其后又发布了普通公告时同样弹出。 */
test('有未读的要求弹窗的公告时自动打开只列出这些公告的窗口，已读位置记到其中最新的一条，其后的普通公告仍为未读；关闭后不再弹出；账号状态晚于列表取得时同样弹出；未登录时不打开', async () => {
  const { createRoot } = await import('solid-js')
  const dispose = createRoot((d) => {
    feed.popupUnreadAnnouncements()
    return d
  })
  const shown = () => feed.announcementsShown().map((a) => a.id)

  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  expect(feed.announcementsUnread()).toBe(true)
  expect(feed.announcementsOpen()).toBe(false)

  // 要求弹窗的通知之后又发布了普通通知，重新读取（`announcements.changed`）。
  reply = [
    notice('4', '2026-11-07T08:00:00.000Z'),
    notice('3', '2026-11-06T08:00:00.000Z', true),
    notice('2', '2026-11-05T08:00:00.000Z'),
  ]
  await feed.loadAnnouncements()
  expect(feed.announcementsOpen()).toBe(true)
  expect(shown()).toEqual(['3'])
  expect(calls).toContain('/api/cloud/announcements/seen')
  expect(account.announcementRead).toEqual({ ...position('3'), popupAt: position('3').publishedAt })
  expect(feed.announcementsUnread()).toBe(true)
  feed.closeAnnouncements()
  await feed.loadAnnouncements()
  await cloudStore.refreshCloudState()
  expect(feed.announcementsOpen()).toBe(false)
  expect(feed.announcementsUnread()).toBe(true)

  // 铃铛打开时列出全部公告。
  feed.openAnnouncements()
  expect(shown()).toEqual(['4', '3', '2'])
  expect(account.announcementRead).toEqual({ ...position('4'), popupAt: position('3').publishedAt })
  feed.closeAnnouncements()

  // 未登录时不弹出；登录后取得账号状态即弹出。
  stateReply = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  reply = [
    notice('5', '2026-11-08T08:00:00.000Z', true),
    notice('4', '2026-11-07T08:00:00.000Z'),
    notice('3', '2026-11-06T08:00:00.000Z', true),
  ]
  await feed.loadAnnouncements()
  expect(feed.announcementsOpen()).toBe(false)
  stateReply = null
  await cloudStore.refreshCloudState()
  expect(feed.announcementsOpen()).toBe(true)
  expect(shown()).toEqual(['5'])
  expect(account.announcementRead).toEqual({ ...position('5'), popupAt: position('5').publishedAt })
  feed.closeAnnouncements()
  dispose()
})

test('删除后只更新列表不重弹；同一公告重新开启只弹一次，旧账号响应与刷新不重弹', async () => {
  const { createRoot } = await import('solid-js')
  const a = notice('2', position('2').publishedAt, true)
  const b = notice('3', position('3').publishedAt, true)
  reply = [a]
  await feed.loadAnnouncements()
  const dispose = createRoot((d) => {
    feed.popupUnreadAnnouncements()
    return d
  })
  try {
    expect(feed.announcementsShown()).toEqual([a])
    feed.closeAnnouncements()
    reply = [b, a]
    await feed.loadAnnouncements()
    expect(feed.announcementsShown()).toEqual([b])
    feed.closeAnnouncements()
    reply = [a]
    await feed.loadAnnouncements()
    expect(feed.announcementsOpen()).toBe(false)
    expect(feed.announcementsUnread()).toBe(false)
    await cloudStore.refreshCloudState()
    expect(feed.announcementsOpen()).toBe(false)
    reply = [{ ...a, popupAt: null }]
    await feed.loadAnnouncements()
    expect(feed.announcementsOpen()).toBe(false)
    stateReply = account
    const enabled = { ...a, popupAt: position('4').publishedAt }
    reply = [enabled]
    await feed.loadAnnouncements()
    expect(feed.announcementsShown()).toEqual([enabled])
    feed.closeAnnouncements()
    await cloudStore.refreshCloudState()
    await feed.loadAnnouncements()
    expect(feed.announcementsOpen()).toBe(false)
    expect(account.announcementRead).toEqual({
      publishedAt: b.publishedAt,
      popupAt: enabled.popupAt,
    })
    expect(calls.filter((p) => p.endsWith('/seen'))).toHaveLength(3)
  } finally {
    dispose()
  }
})

test('同批多条按各自开启时间判定；错过关闭推送仍能再次弹出；更新的普通公告仍未读', async () => {
  const { createRoot } = await import('solid-js')
  const a = { ...notice('2', position('2').publishedAt), popupAt: position('5').publishedAt }
  const b = notice('3', position('3').publishedAt, true)
  const plain = notice('4', position('4').publishedAt)
  reply = [plain, b, a]
  await feed.loadAnnouncements()
  const dispose = createRoot((d) => {
    feed.popupUnreadAnnouncements()
    return d
  })
  try {
    expect(feed.announcementsShown()).toEqual([b, a])
    expect(account.announcementRead).toEqual({ publishedAt: b.publishedAt, popupAt: a.popupAt })
    expect(feed.announcementsUnread()).toBe(true)
    feed.closeAnnouncements()
    const enabled = { ...a, popupAt: '2026-11-09T08:00:00.000Z' }
    reply = [plain, b, enabled]
    await feed.loadAnnouncements()
    expect(feed.announcementsShown()).toEqual([enabled])
    reply = [plain, b]
    await feed.loadAnnouncements()
    expect(feed.announcementsOpen()).toBe(false)
    expect(feed.announcementsUnread()).toBe(true)
    feed.openAnnouncements()
    expect(feed.announcementsUnread()).toBe(false)
    expect(account.announcementRead).toEqual({
      publishedAt: plain.publishedAt,
      popupAt: enabled.popupAt,
    })
    feed.closeAnnouncements()
    await cloudStore.refreshCloudState()
    expect(feed.announcementsOpen()).toBe(false)
  } finally {
    dispose()
  }
})

test('读取失败时保留上一次的列表；没有公告时不视为未读', async () => {
  reply = [RELEASE]
  await feed.loadAnnouncements()
  reply = new Error('无法连接账号服务')
  await feed.loadAnnouncements()
  expect(feed.announcements().map((a) => a.id)).toEqual(['1'])
  reply = []
  await feed.loadAnnouncements()
  expect(feed.announcements()).toEqual([])
  expect(feed.announcementsUnread()).toBe(false)
})

test('公告窗口：新者在前列出类型、日期、标题与按 Markdown 渲染的正文；关闭按钮关闭窗口', async () => {
  reply = [notice('2', '2026-11-05T08:00:00.000Z'), RELEASE]
  await feed.loadAnnouncements()
  feed.openAnnouncements()
  const { render } = await import('solid-js/web')
  const { default: AnnouncementsDialog } = await import('./AnnouncementsDialog.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <AnnouncementsDialog />, host)
  const items = [...host.querySelectorAll('.announcements-item')]
  expect(items.map((i) => i.querySelector('.announcements-meta')?.textContent)).toEqual([
    '通知 · 2026-11-05',
    '版本更新 · 2026-11-04',
  ])
  expect(items.map((i) => i.querySelector('h3')?.textContent)).toEqual([
    '通知 2',
    'qywork 0.3.11 更新',
  ])
  expect(items[1]?.querySelector('.markdown li')?.textContent).toBe('应用内登录')
  ;[...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '关闭')?.click()
  expect(feed.announcementsOpen()).toBe(false)
  dispose()
  host.remove()
})

/**
 * 原始失败形状：后台在正文中录入的单个换行按 Markdown 的软换行渲染为空格，发布后各行连成一段。
 */
test('公告正文中的单个换行显示为换行，Markdown 子集照常渲染', async () => {
  reply = [
    {
      ...notice('2', '2026-11-05T08:00:00.000Z'),
      body: '第一行\n第二行\n\n### 小标题\n\n- 条目',
    },
  ]
  await feed.loadAnnouncements()
  feed.openAnnouncements()
  const { render } = await import('solid-js/web')
  const { default: AnnouncementsDialog } = await import('./AnnouncementsDialog.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <AnnouncementsDialog />, host)
  const body = host.querySelector('.announcements-item .markdown')
  expect(body?.innerHTML).toContain('第一行<br>第二行')
  expect(body?.querySelector('h3')?.textContent).toBe('小标题')
  expect(body?.querySelector('li')?.textContent).toBe('条目')
  dispose()
  host.remove()
})
