/**
 * 账号界面：`../SettingsEntry.tsx`（侧栏最底部一行：账号与系统设置图标）、`AccountDialog.tsx`（账号弹窗，其中的手机接入见 `PairPanel.test.tsx`）、`LoginForm.tsx`（登录表单）、`NameEdit.tsx`（用户名的修改）、
 * `RechargeDialog.tsx`（充值窗口）、`RedeemDialog.tsx`（兑换码窗口）、`SupportDialog.tsx`（联系客服窗口）与 `lib/store/support.ts`、
 * `ActivityGrid.tsx`（Token 活动方格）、`../LoginGate.tsx`（首次启动的登录页）、`../ModelPicker.tsx` 与 `lib/store/cloud.ts`。
 * 服务端接口以替身代替，状态以替身返回值为准。
 */
import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  Announcement,
  CloudRechargeOffer,
  CloudRequest,
  CloudState,
  CloudUsage,
  SupportMessage,
} from '@qywork/core'
import { rechargePercent } from '@qywork/core'
import type { JSX } from 'solid-js'

let store: typeof import('../../lib/store/index.ts')
let cloudStore: typeof import('../../lib/store/cloud.ts')
let supportStore: typeof import('../../lib/store/support.ts')
let originalApi: typeof store.client.api
let originalRaw: typeof store.client.raw
/** 客服对话；发送的表单记在 `supportSent`，`supportRefusal` 非空时发送以该原因失败。 */
let supportThread: SupportMessage[]
let supportSent: FormData[]
let supportRefusal: string | null
let ApiError: typeof import('../../lib/client.ts').ApiError
let cloud: CloudState
let providers: unknown[]
let grouped: boolean
const fast = {
  shortName: '对话 · X',
  group: { id: 'z', name: '性能分组' },
  displayName: '对话 · X · 性能分组',
}
const saver = {
  shortName: '对话 · X',
  group: { id: 'a', name: '特惠分组' },
  displayName: '对话 · X · 特惠分组',
}
/** 模型目录中已配置的生成模型。 */
let media: unknown[]
let calls: string[]
let pages: CloudRequest[][]
/** 账号概览的读取在它完成前不返回。 */
let accountGate: Promise<void>
/** 云端已发布的公告，新者在前。 */
let notices: Announcement[]
let rechargeOffer: CloudRechargeOffer
let offerError: Error | null
let offerGate: Promise<void>
let rechargePosts: { amount: number; expectedBonusCredits?: number }[]
let orderTotal: number
/** 充值订单状态的依次答复；`Error` 表示该次读取失败。 */
let rechargeReplies: (string | Error)[]
/** 收到的兑换码；只有 NEW2026 兑换成功，得到 10 积分。 */
let redeemCodes: string[]
/** 为真时账号概览与使用记录的读取全部失败。 */
let cloudDown: boolean
/** 服务端配置：云端接口下有两个型号，默认对话模型是本地接口的型号。 */
let stored: Record<string, unknown> = {}
const STORED = {
  providers: {
    local: { kind: 'openai_chat_completions', hasApiKey: true, models: { mine: {} } },
    qywork: {
      kind: 'anthropic_messages',
      hasApiKey: true,
      models: { 'claude-opus-5-5': {}, 'relay-model': {} },
    },
  },
  active: { provider: 'local', model: 'mine' },
}

const SIGNED_IN: CloudState = {
  state: 'signed_in',
  email: 'me@example.com',
  name: '',
  credits: 12.5,
  avatar: null,
  provider: 'qywork',
  origin: 'https://qywork.io',
  recharge: true,
  rechargeOffers: true,
  announcementRead: null,
  support: true,
  supportUnread: 0,
}

const USAGE: CloudUsage = {
  requests: 3,
  inputTokens: 1000,
  outputTokens: 500,
  cacheReadTokens: 2000,
  cacheWriteTokens: 0,
  credits: 1.5,
  days: [],
}

function record(
  id: string,
  failure: string | null = null,
  terms: Partial<
    Pick<
      CloudRequest,
      'longContext' | 'offPeak' | 'cacheWrite1hTokens' | 'mediaMeter' | 'model' | 'delisted'
    >
  > = {},
): CloudRequest {
  return {
    id,
    model: 'Claude Sonnet 5.5',
    delisted: false,
    failure,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: terms.cacheWrite1hTokens ?? 0,
    cacheWrite1hTokens: 0,
    longContext: false,
    offPeak: false,
    mediaMeter: null,
    ...terms,
    credits: 0.25,
    startedAt: new Date(Date.UTC(2026, 10, 1) + Number(id) * 60_000).toISOString(),
  }
}

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input', 'submit'])
  store = await import('../../lib/store/index.ts')
  cloudStore = await import('../../lib/store/cloud.ts')
  ApiError = (await import('../../lib/client.ts')).ApiError
  supportStore = await import('../../lib/store/support.ts')
  originalApi = store.client.api
  originalRaw = store.client.raw
  store.client.raw = async (path: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path.startsWith('/api/cloud/support/files/')) {
      return new Response('png', { headers: { 'content-type': 'image/png' } })
    }
    if (path !== '/api/cloud/support' || init?.method !== 'POST')
      throw new Error(`unexpected ${path}`)
    const form = init.body as FormData
    supportSent.push(form)
    if (supportRefusal) {
      return Response.json({ error: 'cloud', message: supportRefusal }, { status: 400 })
    }
    const files = form.getAll('files') as File[]
    const sent: SupportMessage = {
      id: String(100 + supportSent.length),
      fromAdmin: false,
      body: String(form.get('body')),
      attachments: files.map((f, i) => ({
        id: String(i + 1),
        name: f.name,
        mime: f.type,
        size: f.size,
      })),
      createdAt: '2026-11-24T02:00:00.000Z',
    }
    supportThread = [...supportThread, sent]
    return Response.json(sent)
  }
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/models') {
      return { providers, media, mediaLibrary: [], library: [] } as T
    }
    if (path === '/api/cloud/state') return structuredClone(cloud) as T
    if (path === '/api/cloud/login') {
      const body = JSON.parse(String(init?.body)) as { password: string }
      if (body.password !== 'password-123') {
        throw new ApiError(400, path, JSON.stringify({ error: 'cloud', message: '邮箱或密码错误' }))
      }
      cloud = SIGNED_IN
      return structuredClone(cloud) as T
    }
    if (path === '/api/cloud/devices') return { deviceId: 'source', devices: [] } as T
    if (path === '/api/cloud/logout') {
      cloud = { state: 'signed_out' }
      return structuredClone(cloud) as T
    }
    if (path === '/api/cloud/avatar') {
      const { image } = JSON.parse(String(init?.body)) as { image: string }
      cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), avatar: image }
      return structuredClone(cloud) as T
    }
    if (path === '/api/cloud/name') {
      const { name } = JSON.parse(String(init?.body)) as { name: string }
      if (name.length > 30) {
        throw new ApiError(
          400,
          path,
          JSON.stringify({ error: 'cloud', message: '用户名不超过 30 个字符' }),
        )
      }
      cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), name }
      return structuredClone(cloud) as T
    }
    if (path === '/api/config') {
      if (init?.method === 'PUT') {
        stored = JSON.parse(String(init.body)).config
        return { ok: true } as T
      }
      return {
        config: structuredClone(stored),
        path: '',
        version: 'v',
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      } as T
    }
    if (path === '/api/pairing')
      return {
        available: cloud.state === 'signed_in' && !!cloud.deviceId,
        enabled: false,
        tunnel: null,
      } as T
    if (cloudDown && /^\/api\/cloud\/(account|requests)/.test(path)) {
      throw new ApiError(400, path, JSON.stringify({ error: 'cloud', message: '无法连接账号服务' }))
    }
    // 账号概览：账号状态、用量、型号与第一页使用记录在同一个请求中。
    if (path === '/api/cloud/account') {
      await accountGate
      return {
        state: structuredClone(cloud),
        usage: structuredClone(USAGE),
        rechargeOffer: structuredClone(rechargeOffer),
        models: [
          {
            output: 'chat',
            id: 'claude-opus-5-5',
            ...(grouped ? fast : {}),
            ratio: 0.85,
            official: true,
            price: { input: 300, output: 1500, cacheRead: 30, cacheWrite: 375 },
          },
          {
            output: 'chat',
            id: 'relay-model',
            ...(grouped ? saver : {}),
            ratio: 1,
            official: false,
            price: { input: 100, output: 200, cacheRead: 0.0175, cacheWrite: 0 },
          },
          {
            output: 'image',
            id: 'doubao-seedream-5-5-261028',
            unit: null,
            unitPrice: null,
            ratio: 0.8,
            schedule: {
              unit: 'image',
              items: [
                { label: '1K/1.5K', rate: 0.104 },
                { label: '2K', rate: 0.184 },
                { label: '4K', rate: 0.416 },
                { label: '参考图', rate: 0.04 },
              ],
            },
          },
          {
            output: 'video',
            id: 'doubao-seedance-2-0-260128',
            unit: 'second',
            unitPrice: { '720p': 0.2, '1080p': 0.4 },
          },
        ],
        skills: [{ id: 'ppt', name: '演示文稿', description: '制作与排版演示文稿' }],
        requests: pages.shift() ?? [],
      } as T
    }
    if (path.startsWith('/api/cloud/requests')) return (pages.shift() ?? []) as T
    if (path === '/api/cloud/announcements') return structuredClone(notices) as T
    if (path === '/api/cloud/support') return structuredClone(supportThread) as T
    if (path === '/api/cloud/support/read') {
      cloud = { ...(cloud as Extract<CloudState, { state: 'signed_in' }>), supportUnread: 0 }
      return structuredClone(cloud) as T
    }
    if (path === '/api/cloud/announcements/seen') {
      const { publishedAt, popupAt } = JSON.parse(String(init?.body))
      cloud = {
        ...(cloud as Extract<CloudState, { state: 'signed_in' }>),
        announcementRead: { publishedAt, popupAt },
      }
      return structuredClone(cloud) as T
    }
    if (path === '/api/cloud/recharge') {
      if (init?.method !== 'POST') {
        await offerGate
        if (offerError) throw offerError
        return structuredClone(rechargeOffer) as T
      }
      const body = JSON.parse(String(init.body))
      rechargePosts.push(body)
      const { amount, expectedBonusCredits } = body
      if (expectedBonusCredits === undefined) {
        orderTotal = amount
        return {
          orderNo: `QY${rechargePosts.length}`,
          codeUrl: 'weixin://wxpay/bizpayurl?pr=TEST',
          amount,
          serverNow: '2026-11-04T04:00:00.000Z',
          expiresAt: '2026-11-04T04:05:00.000Z',
        } as T
      }
      const bonusCredits = (amount * rechargePercent(amount, rechargeOffer.tiers)) / 100
      if (expectedBonusCredits !== bonusCredits) throw new ApiError(409, path, '')
      orderTotal = amount + bonusCredits
      return {
        orderNo: `QY${rechargePosts.length}`,
        codeUrl: 'weixin://wxpay/bizpayurl?pr=TEST',
        amount,
        bonusCredits,
        totalCredits: orderTotal,
        expiresAt: '2026-11-04T04:05:00.000Z',
      } as T
    }
    if (path === '/api/cloud/redeem') {
      const { code } = JSON.parse(String(init?.body)) as { code: string }
      redeemCodes.push(code)
      if (code !== 'NEW2026') {
        throw new ApiError(
          400,
          path,
          JSON.stringify({ error: 'cloud', message: '账号服务返回 404：兑换码不存在' }),
        )
      }
      cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), credits: 22.5 }
      return { credits: 10, state: structuredClone(cloud) } as T
    }
    if (path.startsWith('/api/cloud/recharge/')) {
      const reply = rechargeReplies.shift() ?? 'pending'
      if (reply instanceof Error) {
        throw new ApiError(400, path, JSON.stringify({ error: 'cloud', message: reply.message }))
      }
      if (reply === 'paid')
        cloud = {
          ...(cloud as Extract<CloudState, { state: 'signed_in' }>),
          credits: 12.5 + orderTotal,
        }
      return { status: reply } as T
    }
    throw new Error(`unexpected ${path}`)
  }
})

beforeEach(async () => {
  cloud = { state: 'signed_out' }
  grouped = false
  providers = []
  media = []
  calls = []
  // 上一个用例留下的账号概览随退出状态清除。
  await cloudStore.refreshCloudState()
  pages = []
  accountGate = Promise.resolve()
  notices = []
  rechargeOffer = { tiers: [], expiresAt: null, serverNow: '2026-11-04T04:00:00.000Z' }
  offerError = null
  offerGate = Promise.resolve()
  rechargePosts = []
  rechargeReplies = []
  redeemCodes = []
  cloudDown = false
  supportThread = []
  supportSent = []
  supportRefusal = null
  stored = structuredClone(STORED)
  store.setAccountOpen(false)
})

afterAll(async () => {
  store.client.api = originalApi
  store.client.raw = originalRaw
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function mount(view: () => JSX.Element) {
  const { render } = await import('solid-js/web')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(view, host)
  return {
    host,
    text: () => host.textContent ?? '',
    button: (label: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label),
    fill: (type: string, value: string) => {
      const input = host.querySelector(`input[type="${type}"]`) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    },
    close: () => {
      dispose()
      host.remove()
    },
  }
}

test('恢复旧安装的登录后，打开和重开账号页都只显示远程开关，不再索取账号密码', async () => {
  // 旧宿主在没有控制会话时仍会返回此字段，不能让新界面重复索取密码。
  const restored = { ...SIGNED_IN, deviceId: 'source', verifyDevice: true }
  cloud = restored
  await cloudStore.refreshCloudState()
  for (let i = 0; i < 2; i++) {
    const view = await dialog()
    try {
      await until(() => !!view.host.querySelector('.pair-toggle input'))
      expect(view.text()).toContain('允许其他设备和网页访问本机项目')
      expect(view.host.querySelectorAll('input[type="password"]')).toHaveLength(0)
      expect(view.text()).not.toContain('验证身份')
      expect(view.host.querySelector<HTMLInputElement>('.pair-toggle input')?.checked).toBe(false)
    } finally {
      view.close()
    }
  }
  expect(calls).not.toContain('POST /api/cloud/verify')
  expect(calls).not.toContain('POST /api/cloud/login')
  expect(calls).not.toContain('POST /api/pairing/remote')
})

/** 挂载侧栏最底部一行。`account` 是账号按钮（未配置云端服务时为 null），`settings` 是只有图标的系统设置按钮。 */
async function entry() {
  const { SettingsEntry } = await import('../SettingsEntry.tsx')
  const view = await mount(() => (
    <ul>
      <SettingsEntry />
    </ul>
  ))
  return {
    ...view,
    account: () => view.host.querySelector<HTMLButtonElement>('.foot-account'),
    row: () => view.host.querySelector<HTMLElement>('.foot-row')!,
    settings: () => view.host.querySelector<HTMLButtonElement>('.foot-settings')!,
    accountName: () => view.host.querySelector('.foot-account-name')?.textContent,
  }
}

async function dialog(retryMs?: number) {
  const { default: AccountDialog } = await import('./AccountDialog.tsx')
  return mount(() => <AccountDialog {...(retryMs === undefined ? {} : { retryMs })} />)
}

test('侧栏最底部一行：账号与只有图标的系统设置并排；未配置云端服务时只有设置图标；账号未登录为「登录」、已登录为邮箱；各自打开对应弹窗，账号弹窗显示期间整行选中，设置弹窗显示期间只有设置图标选中', async () => {
  cloud = { state: 'unavailable' }
  await cloudStore.refreshCloudState()
  const plain = await entry()
  expect(plain.account()).toBeNull()
  expect(plain.settings().textContent).toBe('')
  expect(plain.settings().getAttribute('aria-label')).toBe('系统设置')
  plain.settings().click()
  expect(store.settingsPage()).toBe('general')
  expect(plain.settings().classList.contains('active')).toBe(true)
  store.closeSettings()
  expect(plain.settings().classList.contains('active')).toBe(false)
  plain.close()

  cloud = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  const out = await entry()
  expect(out.accountName()).toBe('登录')
  out.close()

  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const view = await entry()
  expect(view.accountName()).toBe('me@example.com')
  view.account()!.click()
  expect(store.accountOpen()).toBe(true)
  expect(view.row().classList.contains('active')).toBe(true)
  expect(view.settings().classList.contains('active')).toBe(false)
  store.setAccountOpen(false)
  expect(view.row().classList.contains('active')).toBe(false)
  view.close()
})

test('登录表单：密码错误时显示原因；登录成功后弹窗显示账号、统计与使用记录，积分后标注计价条件', async () => {
  cloud = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  pages = [
    [
      record('3', null, { longContext: true, cacheWrite1hTokens: 100 }),
      record('2', null, { offPeak: true }),
      record('1', '429 请求过多'),
    ],
  ]
  const view = await dialog()
  await until(() => view.host.querySelector('.account-form') !== null)

  view.fill('email', 'me@example.com')
  view.fill('password', 'wrong-password')
  ;(view.host.querySelector('form') as HTMLFormElement).requestSubmit()
  await until(() => view.text().includes('邮箱或密码错误'))

  view.fill('password', 'password-123')
  ;(view.host.querySelector('form') as HTMLFormElement).requestSubmit()
  await until(() => view.text().includes('使用记录') && view.text().includes('429 请求过多'))
  expect(view.text()).toContain('me@example.com')
  expect(view.host.querySelector('input[type="password"]')).toBeNull()
  expect(calls).toContain('GET /api/cloud/devices')
  expect(calls).not.toContain('POST /api/cloud/verify')
  expect(view.text()).toContain('12.50')
  expect(view.text()).toContain('1.50')
  // 累计 Token 为四项之和；「输入」含缓存命中。
  expect(view.text()).toContain('3.5K')
  expect(view.text()).toContain('完成')
  const rowOf = (id: string) => {
    const at = new Date(record(id).startedAt).getMinutes().toString().padStart(2, '0')
    return [...view.host.querySelectorAll('tbody tr')].find((r) =>
      r.querySelector('td')?.textContent?.endsWith(`:${at}`),
    )
  }
  const terms = (id: string) =>
    [...(rowOf(id)?.querySelectorAll('.account-term') ?? [])].map((t) => t.textContent)
  expect(terms('3')).toEqual(['长上下文', '1 小时缓存'])
  expect(terms('2')).toEqual(['空闲时段'])
  // 积分在前、标记在后。
  expect(rowOf('2')?.querySelector('.account-term')?.parentElement?.textContent).toBe(
    '0.25空闲时段',
  )
  expect(terms('1')).toEqual([])
  // 可用模型、倍率与单价（积分 / 百万 token）；读取后模型列表随之刷新。
  await until(() => view.text().includes('claude-opus-5-5'))
  expect(view.text()).toContain('1,500')
  expect(view.text()).toContain('0.85×')
  // 倍率只相对官方价列出；按单价计价的型号此列为「—」。
  expect(view.text()).toContain('倍率（官方价）')
  const relay = [...view.host.querySelectorAll('tr')].find((r) =>
    r.textContent?.includes('relay-model'),
  )
  expect(relay?.querySelectorAll('td')[1]?.textContent).toBe('—')
  // 单价按实际值显示，不按金额保留两位小数：0.0175 不显示为 0.02，0 不显示为 0.00。
  expect(
    [...(relay?.querySelectorAll('td') ?? [])].slice(2, 6).map((td) => td.textContent),
  ).toEqual(['100', '200', '0.0175', '0'])
  // 生成型号按类别单独成表：参数、计费单位与逐档单价；官方价按倍率换算为具体积分，不显示「官方价」「×倍率」。
  const seedream = [...view.host.querySelectorAll('tr')].find((r) =>
    r.textContent?.includes('doubao-seedream-5-5-261028'),
  )
  expect(
    [...(seedream?.querySelectorAll('td') ?? [])].slice(1, 4).map((td) => td.textContent),
  ).toEqual(['—', '每张', '1K/1.5K 0.104 · 2K 0.184 · 4K 0.416 · 参考图 0.04'])
  expect(view.text()).toContain('视频')
  const seedance = [...view.host.querySelectorAll('tr')].find((r) =>
    r.textContent?.includes('doubao-seedance-2-0-260128'),
  )
  expect(
    [...(seedance?.querySelectorAll('td') ?? [])].slice(1, 4).map((td) => td.textContent),
  ).toEqual(['—', '每秒', '720p 0.2 · 1080p 0.4'])
  expect(calls).toContain('GET /api/models')
  // 不足一页：没有更早的记录。
  expect(view.button('加载更早记录')).toBeUndefined()
  view.close()
})

test('使用记录按实扣显示估算标记，估算命中与明确零命中分开呈现', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [
    [
      { ...record('3'), estimated: true, cacheReadMissing: true, cacheReadTokens: 3619 },
      { ...record('2'), estimated: false },
      { ...record('1'), estimated: false, cacheReadMissing: true },
    ],
  ]
  const view = await dialog()
  await until(() => view.text().includes('0.25（估算）'))
  const rows = [...view.host.querySelectorAll('.lib-table')].at(-1)!.querySelectorAll('tbody tr')
  expect(rows[0]?.querySelectorAll('td')[4]?.textContent).toBe('—')
  expect(rows[1]?.querySelectorAll('td')[4]?.textContent).toBe('0')
  expect(rows[1]?.textContent).not.toContain('（估算）')
  expect(rows[0]?.querySelectorAll('td')[4]?.getAttribute('data-tip')).toBe(
    '未取得实际用量，按估算扣费',
  )
  expect(rows[1]?.querySelectorAll('td')[4]?.hasAttribute('data-tip')).toBe(false)
  expect(rows[2]?.querySelectorAll('td')[4]?.textContent).toBe('—')
  expect(rows[2]?.querySelectorAll('td')[4]?.getAttribute('data-tip')).toBe(
    '上游未报告命中量，本次按 0% 计费',
  )
  view.close()
})

test('使用记录满一页时可继续加载，下一页从上一页最后一条的时间开始', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [Array.from({ length: 50 }, (_, i) => record(String(99 - i))), [record('1')]]
  const view = await dialog()
  await until(() => view.button('加载更早记录') !== undefined)
  view.button('加载更早记录')?.click()
  // 使用记录是弹窗中的最后一张表，上方还有「可用模型」表。
  const records = () =>
    [...view.host.querySelectorAll('.lib-table')].at(-1)?.querySelectorAll('tbody tr').length
  await until(() => records() === 51)
  const last = calls.filter((c) => c.startsWith('GET /api/cloud/requests')).at(-1)
  expect(last).toContain(`before=${encodeURIComponent(record('50').startedAt)}`)
  expect(view.button('加载更早记录')).toBeUndefined()
  view.close()
})

/**
 * 原始失败形状：使用记录按电脑的时区显示。电脑设为纽约时区时，北京时间 11-12 07:30 的记录显示为
 * 11/11 18:30，与云端网页账号页的北京时间不一致。
 */
test('使用记录按北京时间显示，不随电脑的时区变化', async () => {
  const tzBefore = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    // 前提：本进程的本地时区已切换为纽约。
    expect(new Date('2026-11-11T23:30:00.000Z').getHours()).toBe(18)
    cloud = SIGNED_IN
    await cloudStore.refreshCloudState()
    pages = [[{ ...record('1'), startedAt: '2026-11-11T23:30:00.000Z' }]]
    const view = await dialog()
    const firstCell = () =>
      [...view.host.querySelectorAll('.lib-table')].at(-1)?.querySelector('tbody tr td')
    await until(() => firstCell() != null)
    expect(firstCell()?.textContent).toContain('11/12 07:30')
    view.close()
  } finally {
    if (tzBefore === undefined) delete process.env.TZ
    else process.env.TZ = tzBefore
  }
})

test('退出登录后弹窗显示登录表单', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const view = await dialog()
  await until(() => view.host.querySelector('button[aria-label="退出登录"]') !== null)
  ;(view.host.querySelector('button[aria-label="退出登录"]') as HTMLButtonElement).click()
  await until(() => view.host.querySelector('.account-form') !== null)
  expect(calls).toContain('POST /api/cloud/logout')
  view.close()
})

test('官网按钮：在右侧面板打开云端地址的首页，并关闭账号弹窗', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  // 右侧面板的页签属于工作区，没有工作区时不打开。
  store.setWorkspace({ id: 'ws_account', root: 'C:/ws', name: 'ws' })
  store.setAccountOpen(true)
  const view = await dialog()
  const button = () =>
    view.host.querySelector('button[aria-label="打开官网"]') as HTMLButtonElement | null
  await until(() => button() !== null)
  button()?.click()
  expect(
    store.panelTabs().some((t) => t.kind === 'preview' && t.url === 'https://qywork.io/'),
  ).toBe(true)
  expect(store.accountOpen()).toBe(false)
  store.setWorkspace(null)
  view.close()
})

test('公告：未读时侧栏入口与账号窗口的铃铛带圆点，打开公告后都消失；未登录时入口不带圆点；没有公告时没有铃铛', async () => {
  const feed = await import('../../lib/store/announcements.ts')
  const unread = (host: HTMLElement) => host.querySelector('[aria-label="有新公告"]') !== null
  notices = [
    {
      id: '7',
      kind: 'notice',
      version: null,
      title: '服务维护',
      body: '今晚维护。',
      publishedAt: '2026-11-05T08:00:00.000Z',
      popupAt: null,
    },
  ]
  await feed.loadAnnouncements()

  cloud = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  const out = await entry()
  expect(unread(out.host)).toBe(false)
  out.close()

  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const side = await entry()
  expect(unread(side.host)).toBe(true)
  store.setAccountOpen(true)
  const view = await dialog()
  const bell = () =>
    view.host.querySelector('button[aria-label="公告"]') as HTMLButtonElement | null
  await until(() => bell() !== null)
  expect(unread(bell() as HTMLElement)).toBe(true)
  bell()?.click()
  expect(feed.announcementsOpen()).toBe(true)
  expect(unread(bell() as HTMLElement)).toBe(false)
  expect(unread(side.host)).toBe(false)
  feed.closeAnnouncements()
  // 已读位置写在云端账号上：另一端读取账号状态后同样没有圆点。
  await until(() => calls.includes('POST /api/cloud/announcements/seen'))
  expect(cloud).toMatchObject({ announcementRead: { publishedAt: notices[0]!.publishedAt } })
  // 另一端阅读了较新的一条公告之后，本端重新读取账号状态，圆点随之消失。
  notices = [{ ...notices[0]!, id: '8', publishedAt: '2026-11-06T08:00:00.000Z' }]
  await feed.loadAnnouncements()
  expect(unread(side.host)).toBe(true)
  cloud = {
    ...(cloud as Extract<CloudState, { state: 'signed_in' }>),
    announcementRead: { publishedAt: notices[0]!.publishedAt, popupAt: null },
  }
  await cloudStore.refreshCloudState()
  expect(unread(side.host)).toBe(false)

  notices = []
  await feed.loadAnnouncements()
  expect(bell()).toBeNull()
  side.close()
  view.close()
})

test('首次打开时各节显示占位，读取完成后显示内容；只发出一个云端读取，不另读账号状态', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const from = calls.length
  let release!: () => void
  accountGate = new Promise((resolve) => {
    release = resolve
  })
  pages = [[record('1')]]
  const view = await dialog()
  await until(() => view.host.querySelectorAll('.skeleton').length === 3)
  release()
  await until(() => view.text().includes('完成'))
  expect(view.host.querySelector('.skeleton')).toBeNull()
  expect(calls.slice(from).filter((c) => c.startsWith('GET /api/cloud/'))).toEqual([
    'GET /api/cloud/account',
  ])
  view.close()
})

test('内置技能一节列出型号清单中的技能名称与描述，在型号价格之后', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [[record('1')]]
  const view = await dialog()
  await until(() => view.text().includes('内置技能'))
  const sections = [...view.host.querySelectorAll('.account-section')].map((h) => h.textContent)
  expect(sections.indexOf('内置技能')).toBeGreaterThan(
    sections.findIndex((t) => t?.startsWith('对话')),
  )
  expect(view.text()).toContain('演示文稿')
  // 描述在单元格内省略，全文经悬停提示显示。
  const desc = view.host.querySelector<HTMLElement>('td.account-skill-desc')
  expect(desc?.dataset.tip).toBe('制作与排版演示文稿')
  expect(desc?.textContent?.trim()).toBe('制作与排版演示文稿')
  view.close()
})

/** 原始失败形状：每次打开都从占位开始，等待数个云端请求全部返回（实测约 10 秒）才有内容。 */
test('再次打开时先显示上一次的内容，不显示占位；读取完成后更新为最新的内容', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [[record('1')], [record('2'), record('1')]]
  const records = (view: Awaited<ReturnType<typeof dialog>>) =>
    [...view.host.querySelectorAll('.lib-table')].at(-1)?.querySelectorAll('tbody tr').length
  const first = await dialog()
  await until(() => records(first) === 1)
  first.close()

  let release!: () => void
  accountGate = new Promise((resolve) => {
    release = resolve
  })
  const again = await dialog()
  expect(again.text()).toContain('累计 Token')
  expect(again.text()).toContain('claude-opus-5-5')
  expect(records(again)).toBe(1)
  expect(again.host.querySelector('.skeleton')).toBeNull()
  release()
  await until(() => records(again) === 2)
  again.close()
})

test('账号概览读取失败时只显示一处原因与一个重试，各节不显示；重试后显示各节', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  cloudDown = true
  pages = [[record('1')]]
  const view = await dialog()
  await until(() => view.button('重试') !== undefined)
  expect(view.text().split('无法连接账号服务')).toHaveLength(2)
  expect(view.host.querySelectorAll('.settings-error')).toHaveLength(1)
  expect(view.text()).not.toContain('使用记录')
  expect(view.text()).not.toContain('积分 / 百万 token')

  cloudDown = false
  view.button('重试')?.click()
  await until(() => view.text().includes('完成') && view.text().includes('claude-opus-5-5'))
  expect(view.text()).toContain('累计 Token')
  expect(view.host.querySelector('.settings-error')).toBeNull()
  view.close()
})

test('读取失败后不经操作自动重新读取：云端恢复后各节出现，报错消失', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  cloudDown = true
  pages = [[record('1')]]
  const view = await dialog(20)
  await until(() => view.button('重试') !== undefined)
  // 云端未恢复期间持续重新读取，报错始终只有一处。
  const usageReads = () => calls.filter((c) => c === 'GET /api/cloud/account').length
  await until(() => usageReads() >= 3)
  expect(view.host.querySelectorAll('.settings-error')).toHaveLength(1)

  cloudDown = false
  await until(() => view.text().includes('完成') && view.text().includes('claude-opus-5-5'))
  expect(view.text()).toContain('累计 Token')
  expect(view.host.querySelector('.settings-error')).toBeNull()
  // 成功后不再读取。重新读取的计时器间隔为 20ms，最晚在读取成功时设置：
  // 此后设置的同间隔计时器触发时，之前设置的计时器都已触发。
  const settled = usageReads()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(usageReads()).toBe(settled)
  view.close()
})

test('首次启动且没有任何接口时显示登录页；已有接口时不显示', async () => {
  cloud = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  const { LoginGate } = await import('../LoginGate.tsx')
  const { overlayOpen } = await import('../../lib/store/ui.ts')
  const first = await mount(() => <LoginGate />)
  await until(() => first.host.querySelector('.login-gate .account-form') !== null)
  expect(first.text()).toContain('使用自己的 API key')
  expect(overlayOpen()).toBe(true)
  first.close()
  expect(overlayOpen()).toBe(false)

  providers = [{ name: 'mine', kind: 'openai_chat_completions', models: [] }]
  await (await import('../../lib/store/settings.ts')).reloadModelCatalog()
  const later = await mount(() => <LoginGate />)
  // 显示条件取自已读取的状态，挂载时发起的读取由桩立即返回：让出一轮事件循环后即可判定。
  await new Promise((r) => setTimeout(r, 0))
  expect(later.host.querySelector('.login-gate')).toBeNull()
  expect(overlayOpen()).toBe(false)
  later.close()
})

/** 原始失败形状：登录页覆盖整个窗口，顶栏的拖动区与窗口按钮一并被遮住，无装饰的窗口无法移动、最小化与关闭。 */
test('桌面端的登录页自带拖动区与窗口按钮', async () => {
  await (await import('../../lib/store/settings.ts')).reloadModelCatalog()
  const { LoginGate } = await import('../LoginGate.tsx')
  const g = globalThis as Record<string, unknown>
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    transformCallback: () => 1,
    invoke: async () => false,
  }
  try {
    const view = await mount(() => <LoginGate />)
    await until(() => view.host.querySelector('.login-gate .account-form') !== null)
    const bar = view.host.querySelector('.login-gate-bar')
    expect(bar?.hasAttribute('data-tauri-drag-region')).toBe(true)
    expect(
      [...(bar?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label')),
    ).toEqual(['最小化', '最大化', '关闭'])
    view.close()
  } finally {
    delete g.__TAURI_INTERNALS__
  }
})

test('Token 活动：53 列 × 7 行，今天之后不绘制，按有请求各天中的名次分档，月初所在列带月份', async () => {
  const { activityCells } = await import('./ActivityGrid.tsx')
  const today = new Date(2026, 10, 4, 15) // 2026-11-04，周三
  const { cells, months } = activityCells(
    [
      { day: '2026-11-01', requests: 1, tokens: 10, credits: 0 },
      { day: '2026-11-02', requests: 1, tokens: 20, credits: 0 },
      { day: '2026-11-03', requests: 1, tokens: 30, credits: 0 },
      { day: '2026-11-04', requests: 1, tokens: 40, credits: 0 },
    ],
    today,
  )
  expect(cells).toHaveLength(53 * 7)
  const last = cells.slice(-7)
  expect(last.map((c) => c.day)).toEqual([
    '2026-11-02',
    '2026-11-03',
    '2026-11-04',
    '2026-11-05',
    '2026-11-06',
    '2026-11-07',
    '2026-11-08',
  ])
  expect(last.map((c) => c.future)).toEqual([false, false, false, true, true, true, true])
  const level = (day: string) => cells.find((c) => c.day === day)?.level
  expect([
    level('2026-11-01'),
    level('2026-11-02'),
    level('2026-11-03'),
    level('2026-11-04'),
  ]).toEqual([1, 2, 3, 4])
  expect(level('2026-10-31')).toBe(0)
  // 只有一天有请求时为最深一档。
  const single = activityCells([{ day: '2026-11-04', requests: 1, tokens: 5, credits: 0 }], today)
  expect(single.cells.find((c) => c.day === '2026-11-04')?.level).toBe(4)
  // 11 月 1 日是周日，位于倒数第二列。
  expect(months.at(-2)).toBe('11月')
  expect(months).toHaveLength(53)
})

test('模型下拉列表：清单没有分组时沿用「账号订阅」，账号模型排在最前', async () => {
  const row = (id: string) => ({
    id,
    label: id,
    effortLevels: [],
    effort: null,
    currency: 'USD',
    vision: null,
    video: false,
    known: true,
  })
  providers = [
    { name: 'mine', models: [row('m1')] },
    { name: 'qywork', models: [row('claude-sonnet-5-5')] },
  ]
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  await (await import('../../lib/store/settings.ts')).reloadModelCatalog()
  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider: 'mine', model: 'm1' } as never],
    busyConversations: [],
    views: {},
  })
  const { ModelPicker } = await import('../ModelPicker.tsx')
  const view = await mount(() => <ModelPicker />)
  try {
    ;(view.host.querySelector('.mode-chip') as HTMLButtonElement).click()
    const entry = [...view.host.querySelectorAll<HTMLButtonElement>('.model-entry')].find((b) =>
      b.textContent?.includes('模型'),
    )
    entry?.click()
    await until(() => view.host.querySelectorAll('.model-group-name').length === 2)
    expect(
      [...view.host.querySelectorAll('.model-group-name')].map((g) => g.textContent?.trim()),
    ).toEqual(['账号订阅', 'mine'])
  } finally {
    view.close()
    store.setState({
      activeConversation: null,
      conversations: [],
      busyConversations: [],
      views: {},
    })
  }
})

test('更换头像后，侧栏入口与账号弹窗显示头像图片，不再显示首字母', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const side = await entry()
  const view = await dialog()
  await until(() => view.host.querySelector('.account-head .account-avatar') !== null)
  expect(view.host.querySelector('.account-head .account-avatar img')).toBeNull()
  const image = 'data:image/webp;base64,UklGRg=='
  await cloudStore.setCloudAvatar(image)
  await until(() => view.host.querySelector('.account-head .account-avatar img') !== null)
  expect(view.host.querySelector('.account-head .account-avatar img')?.getAttribute('src')).toBe(
    image,
  )
  expect(side.host.querySelector('.account-avatar img')?.getAttribute('src')).toBe(image)
  expect(calls).toContain('PUT /api/cloud/avatar')
  side.close()
  view.close()
})

test('用户名：未设置时入口显示邮箱、弹窗显示「设置用户名」；保存后入口、弹窗与头像首字符都改为用户名，邮箱仍显示；Escape 放弃且弹窗保留；清除后恢复', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  store.setAccountOpen(true)
  const side = await entry()
  const view = await dialog()
  const nameButton = () => view.host.querySelector<HTMLButtonElement>('.account-name')
  const input = () => view.host.querySelector<HTMLInputElement>('.account-name-input')
  const saves = () => calls.filter((c) => c === 'PUT /api/cloud/name').length
  await until(() => nameButton() !== null)
  expect(nameButton()?.textContent).toBe('设置用户名')
  expect(side.accountName()).toBe('me@example.com')
  expect(side.host.querySelector('.account-avatar')?.textContent).toBe('M')

  // Escape 放弃：不写入，账号弹窗保留。
  nameButton()?.click()
  await until(() => input() !== null)
  ;(input() as HTMLInputElement).value = '放弃'
  input()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => input() === null)
  expect(saves()).toBe(0)
  expect(store.accountOpen()).toBe(true)

  // Enter 保存，首尾空白不保存。
  nameButton()?.click()
  await until(() => input() !== null)
  ;(input() as HTMLInputElement).value = '  青学  '
  input()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => nameButton()?.textContent === '青学')
  expect(saves()).toBe(1)
  expect(side.accountName()).toBe('青学')
  expect(side.host.querySelector('.account-avatar')?.textContent).toBe('青')
  expect(view.host.querySelector('.account-email')?.textContent).toBe('me@example.com')

  // 内容未改变时失去焦点不写入。
  nameButton()?.click()
  await until(() => input() !== null)
  input()?.dispatchEvent(new Event('blur'))
  await until(() => input() === null)
  expect(saves()).toBe(1)

  // 云端拒绝时显示原因，用户名不变。
  nameButton()?.click()
  await until(() => input() !== null)
  ;(input() as HTMLInputElement).value = '字'.repeat(31)
  input()?.dispatchEvent(new Event('blur'))
  await until(() => view.text().includes('用户名不超过 30 个字符'))
  expect(nameButton()?.textContent).toBe('青学')

  // 保存空内容即清除。
  nameButton()?.click()
  await until(() => input() !== null)
  ;(input() as HTMLInputElement).value = ''
  input()?.dispatchEvent(new Event('blur'))
  await until(() => nameButton()?.textContent === '设置用户名')
  expect(side.accountName()).toBe('me@example.com')
  store.setAccountOpen(false)
  side.close()
  view.close()
})

test('充值按钮：云端开通充值时显示在头部行尾，未开通时不显示、兑换码仍显示；点击打开充值窗口，关闭按钮移除窗口', async () => {
  cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), recharge: false }
  await cloudStore.refreshCloudState()
  const off = await dialog()
  await until(() => off.host.querySelector('.account-head') !== null)
  expect(off.button('充值')).toBeUndefined()
  expect(off.button('兑换码')).toBeDefined()
  off.close()

  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const view = await dialog()
  await until(() => view.button('充值') !== undefined)
  // 充值在行尾，左侧依次是兑换码、联系客服，再左侧是公告、官网与退出按钮组。
  const beside = view.button('充值')?.previousElementSibling
  expect(beside?.textContent?.trim()).toBe('兑换码')
  expect(beside?.previousElementSibling?.getAttribute('aria-label')).toBe('联系客服')
  expect(
    beside?.previousElementSibling?.previousElementSibling?.classList.contains('account-actions'),
  ).toBe(true)
  view.button('充值')?.click()
  await until(() => view.host.querySelector('.recharge-dialog') !== null)
  expect(view.host.querySelector<HTMLDialogElement>('.recharge-dialog')?.open).toBe(true)
  view.host.querySelector<HTMLButtonElement>('.recharge-close')?.click()
  await until(() => view.host.querySelector('.recharge-dialog') === null)
  view.close()
})

test('联系客服：云端开通时在充值左侧显示耳麦图标，未开通时不显示；有未读的客服回复时图标与侧栏入口带圆点', async () => {
  cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), support: false }
  await cloudStore.refreshCloudState()
  const off = await dialog()
  await until(() => off.host.querySelector('.account-head') !== null)
  expect(off.host.querySelector('[aria-label="联系客服"]')).toBeNull()
  off.close()

  cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), supportUnread: 2 }
  await cloudStore.refreshCloudState()
  const side = await entry()
  expect(side.host.querySelector('.app-update-dot')?.getAttribute('aria-label')).toBe('有新消息')
  side.close()
  const view = await dialog()
  await until(() => view.host.querySelector('[aria-label="联系客服"]') !== null)
  const button = view.host.querySelector('[aria-label="联系客服"]') as HTMLButtonElement
  expect(button.querySelector('[aria-label="有新消息"]')).not.toBeNull()
  view.close()
})

test('联系客服窗口：打开时读取对话并把客服的新回复记为已读；选择的文件随消息发送，成功后清空输入；云端拒绝时显示原因', async () => {
  cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), supportUnread: 1 }
  supportThread = [
    {
      id: '7',
      fromAdmin: true,
      body: '请提供截图',
      attachments: [{ id: '3', name: '步骤.png', mime: 'image/png', size: 3 }],
      createdAt: '2026-11-24T01:00:00.000Z',
    },
  ]
  await cloudStore.refreshCloudState()
  const view = await dialog()
  await until(() => view.host.querySelector('[aria-label="联系客服"]') !== null)
  ;(view.host.querySelector('[aria-label="联系客服"]') as HTMLButtonElement).click()
  await until(() => view.text().includes('请提供截图'))
  // 客服的回复以耳机图标为头像，自己的消息以账号头像（未设置时为名称首字符）。
  expect(view.host.querySelector('.support-msg:not(.mine) .support-agent svg')).not.toBeNull()
  expect(view.host.querySelector<HTMLDialogElement>('.support-dialog')?.open).toBe(true)
  expect(view.host.querySelector('.support-image img')?.getAttribute('src')).toContain(
    '/api/cloud/support/files/3',
  )
  await until(() => calls.includes('POST /api/cloud/support/read'))
  expect(supportStore.supportUnread()).toBe(false)
  // 点击附件经本机接口取得内容后下载，不打开带令牌的地址。
  const clicked: string[] = []
  const onClick = (e: Event) => {
    const a = e.target as HTMLAnchorElement
    if (a.download) {
      clicked.push(a.download)
      e.preventDefault()
    }
  }
  document.addEventListener('click', onClick, true)
  view.host.querySelector<HTMLButtonElement>('.support-image')?.click()
  await until(() => clicked.length === 1)
  document.removeEventListener('click', onClick, true)
  expect(clicked).toEqual(['步骤.png'])
  expect(calls).toContain('GET /api/cloud/support/files/3')

  // 输入区使用会话输入框的同一组件样式，待发送附件在输入框内部。
  const input = view.host.querySelector('.support-compose .composer-input') as HTMLTextAreaElement
  const send = view.host.querySelector('.support-compose .send-btn') as HTMLButtonElement
  expect(send.disabled).toBe(true)
  input.value = '登录后一直转圈'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const picker = view.host.querySelector('.support-compose input[type="file"]') as HTMLInputElement
  const log = new File(['日志'], 'qywork.log', { type: 'text/plain' })
  Object.defineProperty(picker, 'files', { value: [log], configurable: true })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
  await until(() => view.text().includes('qywork.log'))
  expect(
    view.host.querySelector('.support-compose .composer-body .attach-chip.file'),
  ).not.toBeNull()
  send.click()
  await until(() => supportSent.length === 1)
  expect(supportSent[0]?.get('body')).toBe('登录后一直转圈')
  expect((supportSent[0]?.getAll('files') as File[]).map((f) => f.name)).toEqual(['qywork.log'])
  await until(() => view.host.querySelectorAll('.support-msg.mine:not([aria-busy])').length === 1)
  expect(view.host.querySelector('.support-msg.mine .account-avatar')?.textContent).toBe('M')
  expect(input.value).toBe('')
  expect(view.host.querySelector('.support-compose .attach-row')).toBeNull()

  supportRefusal = '账号服务返回 400：消息不能为空'
  input.value = 'x'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  send.click()
  await until(() => view.text().includes('消息不能为空'))

  view.host.querySelector<HTMLButtonElement>('.support-close')?.click()
  await until(() => view.host.querySelector('.support-dialog') === null)
  expect(supportStore.supportOpen()).toBe(false)
  view.close()
})

test('客服发送附件：等待回执时显示文件与动效，失败保留草稿，重试成功只留一条消息', async () => {
  const { default: SupportDialog } = await import('./SupportDialog.tsx')
  const view = await mount(() => <SupportDialog self={{ label: 'M', avatar: null }} />)
  const raw = store.client.raw
  let finish!: (res: Response) => void
  const uploads: FormData[] = []
  store.client.raw = async (_, init) => {
    uploads.push(init?.body as FormData)
    return new Promise<Response>((resolve) => {
      finish = resolve
    })
  }
  try {
    await until(() => supportStore.supportMessages()?.length === 0)
    const input = view.host.querySelector('textarea')!
    const picker = view.host.querySelector<HTMLInputElement>('input[type="file"]')!
    const file = new File([new Uint8Array(2 * 1024 * 1024)], '资料.zip')
    Object.defineProperty(picker, 'files', { value: [file] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    const send = view.host.querySelector<HTMLButtonElement>('.send-btn')!
    send.click()
    const pending = view.host.querySelector('.support-msg[aria-busy="true"]')!
    expect(pending.textContent).toContain('资料.zip')
    expect(pending.textContent).toContain('2.0 MB')
    expect(pending.querySelector('.support-sending .icon-spin')).not.toBeNull()
    expect(pending.textContent).toContain('发送中')
    expect(send.disabled).toBe(true)
    expect(view.host.querySelector('.attach-row')).toBeNull()
    input.value = '补充说明'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    finish(Response.json({ message: '发送失败' }, { status: 400 }))
    await until(() => view.text().includes('发送失败'))
    expect(view.host.querySelector('.support-sending')).toBeNull()
    expect(view.host.querySelector('.attach-row')?.textContent).toContain(file.name)
    expect(input.value).toBe('补充说明')
    send.click()
    expect((uploads[1]?.get('files') as File).name).toBe(file.name)
    expect(uploads[1]?.get('body')).toBe('补充说明')
    const reply = {
      id: '73',
      fromAdmin: false,
      body: '补充说明',
      createdAt: new Date().toISOString(),
      attachments: [
        { id: '3', name: file.name, mime: 'application/octet-stream', size: file.size },
      ],
    }
    supportThread = [reply]
    await supportStore.loadSupport()
    expect(view.host.querySelectorAll('.support-msg.mine')).toHaveLength(1)
    expect(view.text()).toContain('发送中')
    finish(Response.json(reply))
    await until(() => !view.text().includes('发送中'))
    expect(view.host.querySelectorAll('.support-msg.mine')).toHaveLength(1)
    expect(view.host.querySelector('button.support-file')?.textContent).toContain(file.name)
    expect(input.value).toBe('')
  } finally {
    store.client.raw = raw
    view.close()
  }
})

test('桌面客服附件：保存窗口收到原名，取消时不下载，写入失败后可以重新保存', async () => {
  const { default: SupportDialog } = await import('./SupportDialog.tsx')
  const file = { id: '41', name: '部署.conf', mime: 'application/octet-stream', size: 523 }
  supportThread = [
    {
      id: '7',
      fromAdmin: true,
      body: '',
      attachments: [file],
      createdAt: new Date().toISOString(),
    },
  ]
  const view = await mount(() => <SupportDialog self={{ label: 'M', avatar: null }} />)
  const g = globalThis as Record<string, unknown>
  const saves: unknown[] = []
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: unknown) => {
      saves.push([cmd, args])
      if (saves.length === 1) return null
      if (saves.length === 2) throw new Error('写入失败：空间不足')
      return '/tmp/部署.conf'
    },
  }
  try {
    await until(() => view.text().includes(file.name))
    const attachment = view.host.querySelector<HTMLButtonElement>('.support-file')!
    attachment.click()
    attachment.click()
    await until(() => !view.text().includes('正在保存'))
    expect(saves).toEqual([['save_support_file', { id: '41', fileName: '部署.conf', size: 523 }]])
    expect(view.host.querySelector('.support-status')?.textContent).toBe('')
    attachment.click()
    await until(() => view.text().includes('写入失败：空间不足'))
    const rightClick = () => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      attachment.querySelector('.support-file-name')!.dispatchEvent(e)
      expect(e.defaultPrevented).toBe(true)
    }
    rightClick()
    const dialog = view.host.querySelector('dialog')!
    expect(dialog.querySelector('[role="menuitem"]')?.textContent?.trim()).toBe('另存为')
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(dialog.querySelector('[role="menu"]')).toBeNull()
    expect(dialog.open).toBe(true)
    rightClick()
    view.button('另存为')!.click()
    await until(() => view.text().includes('已保存至 /tmp/部署.conf'))
    expect(saves[2]).toEqual(saves[0])
    expect(dialog.querySelector('[role="menu"]')).toBeNull()
    expect(view.text()).not.toContain('写入失败')
    expect(calls).not.toContain('GET /api/cloud/support/files/41')
  } finally {
    delete g.__TAURI_INTERNALS__
    view.close()
  }
})

test('客服对话有新消息（support.changed）：重新读取未读数，窗口打开时重新读取对话', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  cloud = { ...(SIGNED_IN as Extract<CloudState, { state: 'signed_in' }>), supportUnread: 1 }
  await supportStore.supportChanged()
  expect(supportStore.supportUnread()).toBe(true)
  expect(calls.filter((c) => c === 'GET /api/cloud/support')).toEqual([])

  supportStore.openSupport()
  supportThread = [
    {
      id: '9',
      fromAdmin: true,
      body: '已处理',
      attachments: [],
      createdAt: '2026-11-24T03:00:00.000Z',
    },
  ]
  await supportStore.supportChanged()
  expect(supportStore.supportMessages()?.map((m) => m.body)).toEqual(['已处理'])
  expect(supportStore.supportUnread()).toBe(false)
  supportStore.closeSupport()
})

test('兑换码按钮：点击打开兑换码窗口，关闭按钮移除窗口，账号窗口保留', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const view = await dialog()
  await until(() => view.button('兑换码') !== undefined)
  view.button('兑换码')?.click()
  await until(() => view.host.querySelector('.redeem-dialog') !== null)
  expect(view.host.querySelector<HTMLDialogElement>('.redeem-dialog')?.open).toBe(true)
  view.host.querySelector<HTMLButtonElement>('.redeem-close')?.click()
  await until(() => view.host.querySelector('.redeem-dialog') === null)
  expect(view.host.querySelector('.account-dialog')).not.toBeNull()
  view.close()
})

async function redeemWindow() {
  const { default: RedeemDialog } = await import('./RedeemDialog.tsx')
  let closed = 0
  const view = await mount(() => <RedeemDialog onClose={() => closed++} />)
  const submit = () => (view.host.querySelector('form') as HTMLFormElement).requestSubmit()
  const input = () => view.host.querySelector('.redeem-input') as HTMLInputElement
  const result = () => view.host.querySelector('.redeem-result') as HTMLElement
  return { view, submit, input, result, closed: () => closed }
}

test('兑换码窗口：未输入时不能提交；失败时显示原因并保留输入；成功后显示得到的积分、清空输入框并更新余额；Escape 交给调用方关闭', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const { view, submit, input, result, closed } = await redeemWindow()
  expect(view.text()).toContain('余额 12.50 积分')
  const button = () => view.host.querySelector<HTMLButtonElement>('.redeem-submit')
  expect(button()?.disabled).toBe(true)
  view.fill('text', '   ')
  expect(button()?.disabled).toBe(true)
  submit()
  expect(redeemCodes).toEqual([])

  view.fill('text', 'NOPE')
  submit()
  await until(() => result().textContent === '账号服务返回 404：兑换码不存在')
  expect(result().classList.contains('error')).toBe(true)
  expect(input().value).toBe('NOPE')

  view.fill('text', ' NEW2026 ')
  submit()
  await until(() => result().textContent === '已兑换 10.00 积分')
  expect(result().classList.contains('error')).toBe(false)
  expect(result().classList.contains('done')).toBe(true)
  expect(input().value).toBe('')
  expect(view.text()).toContain('余额 22.50 积分')
  expect((cloudStore.cloudState() as { credits?: number }).credits).toBe(22.5)
  expect(redeemCodes).toEqual(['NOPE', 'NEW2026'])

  view.host
    .querySelector('.redeem-dialog')
    ?.dispatchEvent(new Event('cancel', { cancelable: true }))
  expect(closed()).toBe(1)
  view.close()
})

test('账号页已取得活动时充值首屏即显示赠送，核对结束前不能付款，更新后不沿用旧报价', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  rechargeOffer.tiers = [{ minYuan: 50, percent: 5 }]
  const view = await dialog()
  let release!: () => void
  offerGate = new Promise((resolve) => {
    release = resolve
  })
  try {
    await until(() => cloudStore.cloudOverview()?.rechargeOffer?.tiers[0]?.percent === 5)
    rechargeOffer.tiers = [{ minYuan: 50, percent: 8 }]
    view.button('充值')?.click()
    const submit = view.host.querySelector<HTMLButtonElement>('.recharge-submit')
    expect(view.text()).toContain('送5%')
    expect(view.text()).toContain('合计 52.5 积分')
    expect(submit?.disabled).toBe(true)
    release()
    await until(() => !submit?.disabled)
    expect(view.text()).toContain('合计 54 积分')
    expect(rechargePosts).toHaveLength(0)
  } finally {
    release()
    view.close()
  }
})

test('充值选购页从后台恢复时读取刚开启的活动，保留自定义金额，不影响已生成的订单', async () => {
  const { view, summary, submit } = await recharge()
  try {
    view.fill('number', '80')
    expect(summary()).toContain('合计 80 积分')
    rechargeOffer.tiers = [{ minYuan: 50, percent: 10 }]
    document.dispatchEvent(new Event('visibilitychange'))
    await until(() => summary()?.includes('合计 88 积分') === true)
    submit()
    await until(() => !!view.host.querySelector('.recharge-qr'))
    const n = calls.filter((c) => c === 'GET /api/cloud/recharge').length
    rechargeOffer.tiers = []
    document.dispatchEvent(new Event('visibilitychange'))
    expect(calls.filter((c) => c === 'GET /api/cloud/recharge')).toHaveLength(n)
    expect(view.text()).toContain('到账 88 积分')
  } finally {
    view.close()
  }
})

async function recharge(state: CloudState = SIGNED_IN) {
  cloud = state
  await cloudStore.refreshCloudState()
  const { default: RechargeDialog } = await import('./RechargeDialog.tsx')
  let closed = 0
  const view = await mount(() => <RechargeDialog pollMs={5} onClose={() => closed++} />)
  const submit = () => (view.host.querySelector('form') as HTMLFormElement).requestSubmit()
  const ready = () =>
    view.host.querySelector<HTMLButtonElement>('.recharge-submit')?.disabled === false
  await until(ready)
  const summary = () => view.host.querySelector('.recharge-summary')?.textContent
  const presets = () => [...view.host.querySelectorAll<HTMLButtonElement>('.recharge-preset')]
  return { view, submit, ready, summary, presets, closed: () => closed }
}

const posted = () => rechargePosts.length

test('充值窗口：默认 50 元，可选预设金额或输入其他金额；其他金额不合法时不能提交；显示客服微信', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const { view, submit, summary, presets } = await recharge()
  expect(presets().map((b) => b.querySelector('.recharge-preset-yuan')?.textContent)).toEqual([
    '¥10',
    '¥50',
    '¥100',
    '¥200',
    '¥500',
    '¥1000',
  ])
  expect(view.text()).not.toContain('推荐')
  expect(view.text()).not.toContain('送')
  expect(summary()).toContain('合计 50 积分')
  expect(view.text()).toContain('余额 12.50 积分')
  expect(view.text()).toContain('如有问题，请联系客服，微信：li1573i')
  expect(view.host.querySelector('.recharge-preset.active')?.textContent).toContain('¥50')
  expect(view.host.querySelector('.recharge-submit')?.textContent).toBe('微信支付 ¥50')
  presets()[2]?.click()
  expect(view.host.querySelector('.recharge-submit')?.textContent).toBe('微信支付 ¥100')
  for (const value of ['0', '-1', '1.5', '10001', '']) {
    view.fill('number', value)
    expect(view.host.querySelector('.recharge-preset.active')).toBeNull()
    expect(view.host.querySelector<HTMLButtonElement>('.recharge-submit')?.disabled).toBe(true)
    expect(summary()).toBe('')
    submit()
    expect(posted()).toBe(0)
  }
  view.fill('number', '8')
  expect(view.host.querySelector('.recharge-submit')?.textContent).toBe('微信支付 ¥8')
  submit()
  await until(() => view.host.querySelector('.recharge-qr img') !== null)
  expect(view.text()).toContain('¥8.00')
  expect(rechargePosts).toEqual([{ amount: 8, expectedBonusCredits: 0 }])
  view.close()
})

test('充值窗口：长期活动推荐 200 元，预设与自定义按相同门槛计算，保留百分之一积分', async () => {
  rechargeOffer.tiers = [
    { minYuan: 200, percent: 20 },
    { minYuan: 50, percent: 7 },
  ]
  const { view, submit, presets, summary } = await recharge()
  expect(presets().map((b) => b.querySelector('.recharge-bonus')?.textContent)).toEqual([
    undefined,
    '送7%',
    '送7%',
    '送20%',
    '送20%',
    '送20%',
  ])
  expect(view.host.querySelectorAll('.recharge-recommend')).toHaveLength(1)
  expect(presets()[3]?.textContent).toContain('推荐')
  expect(presets()[3]?.textContent).toContain('到账 240 积分')
  expect(summary()).toContain('充值 50 + 赠送 3.5')
  expect(summary()).toContain('合计 53.5 积分')
  presets()[3]?.click()
  expect(presets()[3]?.getAttribute('aria-pressed')).toBe('true')
  expect(summary()).toContain('充值 200 + 赠送 40')
  for (const [amount, total] of [
    [1, 1],
    [49, 49],
    [199, 212.93],
    [200, 240],
    [10000, 12000],
  ] as const) {
    view.fill('number', String(amount))
    expect(summary()).toContain(`合计 ${total} 积分`)
  }
  view.fill('number', '51')
  expect(summary()).toContain('充值 51 + 赠送 3.57')
  expect(summary()).toContain('合计 54.57 积分')
  submit()
  await until(() => view.text().includes('到账 54.57 积分'))
  expect(rechargePosts).toEqual([{ amount: 51, expectedBonusCredits: 3.57 }])
  view.close()
})

test('充值窗口：仅推荐有赠送的预设金额，无匹配套餐时不显示推荐', async () => {
  for (const [minYuan, recommended] of [
    [500, 500],
    [350, 500],
    [1200, null],
  ] as const) {
    rechargeOffer.tiers = [{ minYuan, percent: 12 }]
    const { view, presets } = await recharge()
    try {
      const marked = presets().filter((button) => button.querySelector('.recharge-recommend'))
      expect(marked).toHaveLength(recommended === null ? 0 : 1)
      if (recommended !== null) {
        expect(marked[0]?.textContent).toContain(`¥${recommended}`)
        expect(marked[0]?.textContent).toContain('送12%')
      }
    } finally {
      view.close()
    }
  }
})

test('充值窗口：本机时间与服务器相差数月，活动仍按服务器时刻自动结束并保留自定义金额', async () => {
  rechargeOffer.tiers = [{ minYuan: 50, percent: 10 }]
  rechargeOffer.expiresAt = '2026-11-04T04:00:00.150Z'
  const { view, summary, submit } = await recharge()
  view.fill('number', '80')
  expect(summary()).toContain('合计 88 积分')
  await until(() => !view.text().includes('推荐'))
  expect(view.text()).not.toContain('送')
  expect(summary()).toContain('合计 80 积分')
  rechargeOffer.tiers = []
  submit()
  await until(() => view.text().includes('到账 80 积分'))
  expect(rechargePosts).toEqual([{ amount: 80, expectedBonusCredits: 0 }])
  view.close()
})

test('未声明福利能力的设备只按金额充值，选购、扫码、到账及继续充值均不读取活动', async () => {
  const device = { ...SIGNED_IN } as Extract<CloudState, { state: 'signed_in' }>
  delete device.rechargeOffers
  rechargeOffer.tiers = [{ minYuan: 200, percent: 10 }]
  offerError = new ApiError(404, '/api/cloud/recharge', '接口不存在')
  const { view, submit, summary } = await recharge(device)
  try {
    view.fill('number', '200')
    expect(view.text()).not.toContain('重新加载')
    expect(view.text()).not.toContain('送')
    expect(view.text()).not.toContain('推荐')
    expect(summary()).toContain('合计 200 积分')
    submit()
    await until(() => view.host.querySelector('.recharge-qr img') !== null)
    expect(rechargePosts).toEqual([{ amount: 200 }])
    expect(view.text()).toContain('微信扫码支付 · 到账 200 积分 · 5:00')
    rechargeReplies.push('paid')
    await until(() => view.text().includes('已到账 200 积分'))
    await until(() => view.text().includes('余额 212.50 积分'))
    view.button('继续充值')?.click()
    expect(summary()).toContain('合计 200 积分')
    expect(calls).not.toContain('GET /api/cloud/recharge')
  } finally {
    view.close()
  }
})

test('充值窗口：活动读取失败仅重试读取，不以零赠送代替未知优惠下单', async () => {
  offerError = new Error('读取失败')
  const { view, submit, summary } = await recharge()
  expect(view.text()).toContain('读取失败')
  expect(summary()).toBe('')
  offerError = null
  rechargeOffer.tiers = [{ minYuan: 10, percent: 5 }]
  submit()
  submit()
  await until(() => !!summary()?.includes('合计 52.5 积分'))
  expect(posted()).toBe(0)
  view.close()
})

test('充值窗口：409 时刷新活动并保留金额，重新确认前不再下单', async () => {
  rechargeOffer.tiers = [{ minYuan: 50, percent: 10 }]
  const { view, submit, summary } = await recharge()
  view.fill('number', '123')
  rechargeOffer.tiers = [{ minYuan: 50, percent: 5 }]
  submit()
  await until(() => view.text().includes('请重新确认'))
  expect(summary()).toContain('合计 129.15 积分')
  expect(view.host.querySelector('.recharge-qr')).toBeNull()
  expect(rechargePosts).toEqual([{ amount: 123, expectedBonusCredits: 12.3 }])
  submit()
  await until(() => view.text().includes('到账 129.15 积分'))
  expect(rechargePosts[1]).toEqual({ amount: 123, expectedBonusCredits: 6.15 })
  view.close()
})

test('充值窗口：付款码与成功页在活动到期后仍按订单到账，倒计时以服务器为准', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  rechargeOffer.tiers = [{ minYuan: 50, percent: 10 }]
  rechargeOffer.expiresAt = '2026-11-04T04:01:00.000Z'
  const { view, submit, summary } = await recharge()
  try {
    submit()
    await until(() => view.host.querySelector('.recharge-qr img') !== null)
    expect(view.text()).toContain('¥50.00')
    expect(view.text()).toContain('到账 55 积分 · 5:00')
    rechargeOffer.tiers = []
    setSystemTime(new Date(Date.now() + 120_000))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(view.text()).toContain('到账 55 积分 · 3:00')
    rechargeReplies.push('paid')
    await until(() => view.text().includes('已到账 55 积分'))
    await until(() => view.text().includes('余额 67.50 积分'))
    view.button('继续充值')?.click()
    await until(() => !!summary()?.includes('合计 50 积分'))
    expect(view.text()).not.toContain('送')
  } finally {
    setSystemTime()
    view.close()
  }
})

test('充值窗口：生成付款码后读取状态，读取失败时显示原因并继续读取；到账后刷新余额并停止读取，可继续充值', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  rechargeReplies = ['pending', new Error('无法连接账号服务'), 'pending', 'paid']
  const { view, submit, closed } = await recharge()
  submit()
  await until(() => view.host.querySelector('.recharge-qr img') !== null)
  expect(calls).toContain('POST /api/cloud/recharge')
  expect(view.host.querySelector('.recharge-qr img')?.getAttribute('src')).toStartWith(
    'data:image/svg+xml;utf8,',
  )
  expect(view.text()).toContain('微信扫码支付 · 到账 50 积分 · ')
  // 桌面上直接扫描屏幕上的二维码，不显示保存按钮。
  expect(view.button('保存二维码')).toBeUndefined()
  await until(() => view.text().includes('无法连接账号服务'))
  await until(() => view.text().includes('已到账 50 积分'))
  expect(view.host.querySelector('.recharge-qr img')).toBeNull()
  await until(() => (cloudStore.cloudState() as { credits?: number }).credits === 62.5)
  const polls = calls.filter((c) => c.startsWith('GET /api/cloud/recharge/')).length
  expect(polls).toBe(4)
  // 读取订单状态的计时器间隔为 5ms，最晚在处理到账结果时设置：
  // 此后设置的同间隔计时器触发时，之前设置的计时器都已触发。
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(calls.filter((c) => c.startsWith('GET /api/cloud/recharge/')).length).toBe(polls)
  view.button('继续充值')?.click()
  await until(() => view.host.querySelector('.recharge-presets') !== null)
  view.button('完成')?.click()
  expect(closed()).toBe(0)
  view.close()
})

test('充值窗口：触屏上可保存付款码，保存为按付款码绘制的 PNG', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  rechargeReplies = ['pending']
  const originalMatch = globalThis.matchMedia
  const originalContext = HTMLCanvasElement.prototype.getContext
  const originalUrl = HTMLCanvasElement.prototype.toDataURL
  const originalClick = HTMLAnchorElement.prototype.click
  const cells: number[] = []
  const saved: { href: string; download: string }[] = []
  globalThis.matchMedia = ((query: string) =>
    ({ matches: query === '(pointer: coarse)', media: query }) as MediaQueryList) as never
  HTMLCanvasElement.prototype.getContext = (() => ({
    fillStyle: '',
    fillRect: (_x: number, _y: number, w: number) => cells.push(w),
  })) as never
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AAAA'
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    saved.push({ href: this.href, download: this.download })
  }
  try {
    const { view, submit } = await recharge()
    submit()
    await until(() => view.button('保存二维码') !== undefined)
    view.button('保存二维码')?.click()
    expect(saved).toEqual([{ href: 'data:image/png;base64,AAAA', download: 'qywork-付款码.png' }])
    // 先铺满白底，其余为 8px 的模块。
    expect(cells.length).toBeGreaterThan(1)
    expect(cells.slice(1).every((w) => w === 8)).toBe(true)
    view.close()
  } finally {
    globalThis.matchMedia = originalMatch
    HTMLCanvasElement.prototype.getContext = originalContext
    HTMLCanvasElement.prototype.toDataURL = originalUrl
    HTMLAnchorElement.prototype.click = originalClick
  }
})

test('充值窗口：付款码到期后等待核对，隐藏付款操作并接收迟到的到账结果', async () => {
  rechargeOffer.tiers = [{ minYuan: 50, percent: 10 }]
  const { view, submit } = await recharge()
  try {
    submit()
    await until(() => view.host.querySelector('.recharge-qr img') !== null)
    setSystemTime(new Date(Date.now() + 301_000))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(view.text()).toContain('正在核对支付结果')
    expect(view.text()).not.toContain('已过期')
    expect(view.host.querySelector('.recharge-qr img')).toBeNull()
    expect(view.button('更换金额')).toBeUndefined()
    expect(view.button('重新确认')).toBeUndefined()
    rechargeReplies.push('paid')
    await until(() => view.text().includes('已到账 55 积分'))
    expect(posted()).toBe(1)
  } finally {
    setSystemTime()
    view.close()
  }
})

test('充值窗口：付款码过期后刷新活动并重新确认，保留金额；关闭按钮与 Escape 交给调用方关闭', async () => {
  rechargeOffer.tiers = [{ minYuan: 5, percent: 25 }]
  rechargeReplies = ['expired']
  const { view, submit, closed, ready, summary } = await recharge()
  view.fill('number', '8')
  submit()
  await until(() => view.text().includes('付款码已过期'))
  expect(view.host.querySelector('.recharge-qr')?.classList.contains('done')).toBe(true)
  expect(view.host.querySelector('.recharge-qr')?.classList.contains('paid')).toBe(false)
  rechargeOffer.tiers = []
  view.button('重新确认')?.click()
  await until(ready)
  expect(summary()).toContain('合计 8 积分')
  expect(rechargePosts).toEqual([{ amount: 8, expectedBonusCredits: 2 }])
  submit()
  await until(() => calls.includes('GET /api/cloud/recharge/QY2'))
  expect(posted()).toBe(2)
  expect(view.text()).toContain('¥8.00')
  view.button('更换金额')?.click()
  await until(() => view.host.querySelector('.recharge-presets') !== null)
  view.host.querySelector<HTMLButtonElement>('.recharge-close')?.click()
  view.host
    .querySelector('.recharge-dialog')
    ?.dispatchEvent(new Event('cancel', { cancelable: true }))
  expect(closed()).toBe(2)
  view.close()
})

test('充值窗口打开时按 Escape 只关闭充值窗口：焦点不在窗口内（落在 body）时账号窗口同样保留', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  store.setAccountOpen(true)
  const view = await dialog()
  await until(() => view.button('充值') !== undefined)
  view.button('充值')?.click()
  await until(() => view.host.querySelector('.recharge-dialog') !== null)
  ;(document.activeElement as HTMLElement | null)?.blur()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(store.accountOpen()).toBe(true)
  view.host.querySelector<HTMLButtonElement>('.recharge-close')?.click()
  await until(() => view.host.querySelector('.recharge-dialog') === null)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(store.accountOpen()).toBe(false)
  view.close()
})

test('模型选择器只在标题显示分组，型号不附价格，切换同名型号后按编号选中并显示对应档位', async () => {
  const provider = 'qywork'
  const a = { ...fast, id: 'qy-a', label: fast.displayName, price: { scale: 0.85 }, effort: 'high' }
  const b = {
    ...saver,
    id: 'qy-b',
    label: saver.displayName,
    price: { input: 0.0175, output: 12 },
    effort: 'low',
  }
  const models = [
    a,
    { ...a, id: 'qy-c', shortName: '模型 Y', label: '模型 Y · 性能分组' },
    b,
    { ...b, id: 'qy-d', group: { id: 'd', name: '停用分组' }, delisted: true },
  ]
  providers = [
    { name: '个人接口', models: [{ id: b.id, label: '个人模型', known: false }] },
    { name: provider, models: models.map((m) => ({ ...m, effortLevels: ['low', 'high'] })) },
  ]
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  await store.reloadModelCatalog()
  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider, model: a.id } as never],
  })
  const api = store.client.api
  const writes: unknown[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/conversations/cv' && init?.method === 'PATCH') {
      const ref = JSON.parse(String(init.body))
      writes.push(ref)
      return {
        seq: 1,
        event: { type: 'conversation.updated', conversationId: 'cv', ...ref, updatedAt: 1 },
      } as T
    }
    if (path === '/api/conversations/cv/context') return { context: { total: 0 } } as T
    return api<T>(path, init)
  }
  const { ModelPicker } = await import('../ModelPicker.tsx')
  const view = await mount(() => <ModelPicker />)
  try {
    const chip = view.host.querySelector<HTMLButtonElement>('.mode-chip')!
    expect(chip.textContent).toBe(`${fast.shortName}high`)
    chip.click()
    const entry = view.host.querySelector<HTMLButtonElement>('.model-entry')!
    expect(entry.textContent).toBe(`模型${fast.shortName}`)
    entry.click()
    const list = view.host.querySelector('.model-sub')!
    const labels = (selector: string) =>
      [...list.querySelectorAll(selector)].map((el) => el.textContent)
    expect(list.textContent).not.toContain('账号订阅')
    expect(labels('.model-group-name')).toEqual(['性能分组', '特惠分组', '个人接口'])
    expect(labels('.model-name')).toEqual(['对话 · X', '模型 Y', '对话 · X', '个人模型'])
    expect(labels('.model-item')).toEqual(['对话 · X', '模型 Y', '对话 · X', '个人模型自定义'])
    const items = list.querySelectorAll<HTMLButtonElement>('.model-item')
    expect(list.querySelector('[aria-selected=true]')).toBe(items[0]!)
    items[2]!.click()
    expect(writes).toEqual([{ provider, model: b.id }])
    await until(() => !store.savingModel())
    expect(store.activeModel()).toEqual({ provider, model: b.id })
    expect(entry.textContent).toBe(`模型${saver.shortName}`)
    entry.click()
    expect(view.host.querySelectorAll('.model-item.active')).toHaveLength(1)
    expect(view.host.querySelector('.model-item.active[aria-selected=true]')).toBe(
      view.host.querySelectorAll('.model-item')[2]!,
    )
    chip.click()
    expect(chip.textContent).toBe(`${saver.shortName}low`)
    store.setState('conversations', 0, 'model', 'qy-d')
    expect(chip.textContent).toBe(`${saver.shortName}（已下架）low`)
    store.setState('conversations', 0, { provider: '个人接口', model: b.id })
    expect(chip.textContent).toBe('个人模型')
    expect(calls).not.toContain('PUT /api/config')
  } finally {
    view.close()
    store.client.api = api
    store.setState({ activeConversation: null, conversations: [], context: null })
  }
})

test('账号对话表只列一行表头和各组标题，默认模型全表唯一，历史保留请求时的完整名称', async () => {
  grouped = true
  cloud = SIGNED_IN
  pages = [[record('1', null, { model: '对话 · X · 原分组' })]]
  await cloudStore.refreshCloudState()
  const { reloadConfig, configBusy } = await import('../settings/configStore.ts')
  await reloadConfig()
  const view = await dialog()
  try {
    await until(() => !!view.host.querySelector('th[scope=rowgroup]'))
    const table = view.host.querySelector('th[scope=rowgroup]')!.closest('table')!
    expect(table.querySelectorAll('thead tr')).toHaveLength(1)
    expect(table.textContent).not.toContain('账号订阅')
    expect(
      [...table.querySelectorAll('tbody th')].map((th) => [
        th.textContent,
        th.getAttribute('colspan'),
      ]),
    ).toEqual([
      ['性能分组', '7'],
      ['特惠分组', '7'],
    ])
    expect(
      [...table.querySelectorAll('tbody tr')].map((tr) => tr.firstElementChild?.textContent),
    ).toEqual(['性能分组', '对话 · X', '特惠分组', '对话 · X'])
    expect([...table.querySelectorAll('td.num')].map((td) => td.textContent)).toEqual([
      '0.85×',
      '300',
      '1,500',
      '30',
      '375',
      '—',
      '100',
      '200',
      '0.0175',
      '0',
    ])
    expect(view.text()).toContain('对话 · X · 原分组')
    for (const [i, model] of ['claude-opus-5-5', 'relay-model'].entries()) {
      const pick = table.querySelectorAll<HTMLButtonElement>('.model-pick')[i]!
      pick.click()
      await until(() => !configBusy() && pick.classList.contains('on'))
      expect(table.querySelectorAll('.model-pick.on')).toHaveLength(1)
      expect(stored.active).toEqual({ provider: 'qywork', model })
    }
  } finally {
    view.close()
  }
})

test('可用模型可设为默认对话模型，写入与模型设置页同一处；再次点击取消默认', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  const { reloadConfig, configBusy } = await import('../settings/configStore.ts')
  await reloadConfig()
  const view = await dialog()
  const row = () =>
    [...view.host.querySelectorAll('tr')].find((r) => r.textContent?.includes('claude-opus-5-5'))
  await until(() => row()?.querySelector('.model-pick')?.hasAttribute('disabled') === false)
  const pick = () => row()?.querySelector<HTMLButtonElement>('.model-pick')
  expect(pick()?.textContent).toBe('设为默认')
  pick()?.click()
  await until(() => !configBusy() && pick()?.classList.contains('on') === true)
  expect(stored.active).toEqual({ provider: 'qywork', model: 'claude-opus-5-5' })
  pick()?.click()
  await until(() => !configBusy() && pick()?.classList.contains('on') === false)
  expect(stored.active).toBeUndefined()
  // 云端清单中有、配置的云端接口下尚未包含的型号不能设为默认。
  delete (stored.providers as Record<string, { models: Record<string, unknown> }>).qywork!.models[
    'relay-model'
  ]
  await reloadConfig()
  const relay = [...view.host.querySelectorAll('tr')].find((r) =>
    r.textContent?.includes('relay-model'),
  )
  await until(() => relay?.querySelector('.model-pick')?.hasAttribute('disabled') === true)
  view.close()
})

test('可用模型与生成模型显示模型目录中的名称，生成模型列出时长与素材上限；目录中没有的型号显示型号本身', async () => {
  const row = (id: string, label: string) => ({
    id,
    label,
    effortLevels: [],
    effort: null,
    currency: 'USD',
    vision: null,
    video: false,
    known: true,
  })
  providers = [
    {
      name: 'qywork',
      models: [
        row('claude-opus-5-5', 'Claude Opus 5.5'),
        row('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
      ],
    },
  ]
  media = [
    {
      provider: 'qywork',
      id: 'doubao-seedance-2-0-260128',
      kind: 'ark_video',
      output: 'video',
      label: 'Seedance 2.0',
      operations: [],
      isDefault: false,
      known: true,
      maxImages: 9,
      maxVideos: 3,
      maxAudios: 3,
      params: [{ name: 'duration', label: '时长', type: 'integer', min: 4, max: 15 }],
    },
  ]
  pages = [[record('1')]]
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  await (await import('../../lib/store/settings.ts')).reloadModelCatalog()
  const view = await dialog()
  try {
    await until(
      () => view.text().includes('Claude Opus 5.5') && view.text().includes('Claude Sonnet 5.5'),
    )
    const first = (text: string) =>
      [...view.host.querySelectorAll('tbody tr')]
        .map((r) => r.querySelector('td')?.textContent)
        .includes(text)
    expect(first('Claude Opus 5.5')).toBe(true)
    expect(first('Seedance 2.0')).toBe(true)
    // 生成模型的参数：时长范围与参考素材上限。
    const seedance = [...view.host.querySelectorAll('tbody tr')].find(
      (r) => r.querySelector('td')?.textContent === 'Seedance 2.0',
    )
    expect(seedance?.querySelectorAll('td')[1]?.textContent).toBe('4–15秒 · 图≤9、视频≤3、音频≤3')
    // 目录中没有的型号（尚未同步到本机配置）显示型号本身。
    expect(first('relay-model')).toBe(true)
    expect(view.text()).not.toContain('claude-opus-5-5')
    expect(view.text()).not.toContain('doubao-seedance-2-0-260128')
  } finally {
    view.close()
    providers = []
    media = []
    await (await import('../../lib/store/settings.ts')).reloadModelCatalog()
  }
})

test('使用记录中的生成任务：三个 token 列合为一格显示计量（数量、单位与分辨率档位）；型号未知时显示「—」', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [
    [
      record('2', null, { mediaMeter: { units: 30, unit: 'second', resolution: '720p' } }),
      record('1', '结果不明，积分已退回', { mediaMeter: { units: 2, unit: 'image' } }),
      record('0', '积分不足', { model: null }),
    ],
  ]
  const view = await dialog()
  await until(() => view.text().includes('30 秒 · 720p'))
  const cells = (text: string) =>
    [...view.host.querySelectorAll('tbody tr')]
      .find((r) => r.textContent?.includes(text))
      ?.querySelectorAll('td')
  expect(cells('30 秒 · 720p')?.length).toBe(5)
  expect(cells('2 张')?.[4]?.textContent).toBe('结果不明，积分已退回')
  // 读取请求之前被拒时型号未知。
  expect(cells('积分不足')?.[1]?.textContent).toBe('—')
  view.close()
})

/**
 * 原始失败形状：已下架的对话型号不在本机模型目录中，使用记录显示它的对外编号；云端已删除的型号显示「—」。
 * 名称改由云端随记录给出，本机目录中没有该型号时同样显示名称。
 */
test('使用记录的型号名称取自记录：已下架的型号标出「（已下架）」，删除时未记录名称的为「已下架的型号」', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  pages = [
    [
      record('3', null, { model: 'GPT-6 Astra', delisted: true }),
      record('2', '连接中断', { model: null, delisted: true }),
      record('1', null, { model: 'Claude Sonnet 5.5' }),
    ],
  ]
  const view = await dialog()
  await until(() => view.text().includes('连接中断'))
  const model = (text: string) =>
    [...view.host.querySelectorAll('tbody tr')]
      .filter((r) => r.textContent?.includes(text))
      .map((r) => r.querySelectorAll('td')[1]?.textContent)
  expect(model('GPT-6 Astra')).toEqual(['GPT-6 Astra（已下架）'])
  expect(model('连接中断')).toEqual(['已下架的型号'])
  expect(model('Claude Sonnet 5.5')).toEqual(['Claude Sonnet 5.5'])
  view.close()
})

test('窄屏顶栏返回按钮可分别退出联系客服与账号窗口', async () => {
  cloud = SIGNED_IN
  await cloudStore.refreshCloudState()
  store.setAccountOpen(true)
  const view = await dialog()
  await until(() => view.host.querySelector('[aria-label="联系客服"]') !== null)
  view.host.querySelector<HTMLButtonElement>('[aria-label="联系客服"]')!.click()
  await until(() => view.host.querySelector('.support-dialog') !== null)
  view.host.querySelector<HTMLButtonElement>('.support-back')!.click()
  await until(() => view.host.querySelector('.support-dialog') === null)
  expect(store.accountOpen()).toBe(true)

  expect(view.host.querySelector('.account-mobile-bar')).toBeNull()
  expect(view.host.querySelector('.account-head .account-mobile-back')).not.toBeNull()
  view.host.querySelector<HTMLButtonElement>('.account-head .account-mobile-back')!.click()
  expect(store.accountOpen()).toBe(false)
  view.close()
})
