/**
 * 覆盖范围：`square/SquareDialog.tsx`、`SquareGrid.tsx`（含末尾哨兵读取下一页）、`SquareItem.tsx`、`MineList.tsx`、
 * `actions.ts`、`kinds.tsx`（条目图标）、`previews.tsx`、`SquareEntry.tsx`、`PublishDialog.tsx`（各类型的内容区、作品按名称搜索文件）
 * 与 `lib/store/square.ts`，以及详情中的来源链接在右侧面板打开并关闭弹窗。本机服务的应答由测试给出（替换 `client.api`）。
 * happy-dom 没有 IntersectionObserver，此处使用只记录回调与观察元素的替身，由测试自行触发相交。
 */

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { CloudState, SquareCard, SquareDetail } from '@qywork/core'
import type { JSX } from 'solid-js'

let store: typeof import('../../lib/store/index.ts')
let cloudStore: typeof import('../../lib/store/cloud.ts')
let squareStore: typeof import('../../lib/store/square.ts')
let originalApi: typeof import('../../lib/store/index.ts')['client']['api']
let originalRaw: typeof import('../../lib/store/index.ts')['client']['raw']
let published: Record<string, unknown> | null = null
/** 发布请求中的 `cover` 字段；没有时为 null。 */
let publishedCover: FormDataEntryValue | null = null
let calls: string[] = []
/** 给出时 `/api/square/mine` 等它完成后才应答。 */
let mineGate: Promise<void> | null = null
/** 大于 0 时插件第二页的读取失败，每失败一次减一。 */
let pageFailures = 0
/** 本机已安装的条目：列表与详情据此标注 `installed`，安装成功时加入。 */
let installedIds = new Set<string>()
/** 给出时 `/api/square/install` 等它完成后才应答。 */
let installGate: Promise<void> | null = null
let cloud: CloudState

class FakeObserver {
  static instances: FakeObserver[] = []
  observed: Element[] = []
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    FakeObserver.instances.push(this)
  }
  observe(el: Element) {
    this.observed.push(el)
  }
  unobserve(el: Element) {
    this.observed = this.observed.filter((e) => e !== el)
  }
  disconnect() {
    this.observed = []
  }
  takeRecords() {
    return []
  }
  intersect() {
    this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
  }
}

const card = (id: string, kind: SquareCard['kind'], title: string): SquareCard => ({
  id,
  kind,
  title,
  summary: '',
  author: '用户 a1b2c3',
  cover: null,
  icon: null,
  version: 1,
  updatedAt: '2026-11-27T00:00:00.000Z',
  source: 'upload',
  repo: null,
  license: null,
  homepage: null,
  installName: null,
})

const SKILL_ICON = 'c'.repeat(64)
const SKILL_HOME = 'https://github.com/acme/skills/tree/main/release'

const DETAILS: Record<string, SquareDetail> = {
  sq_work: {
    ...card('sq_work', 'work', '海边'),
    meta: { format: 'image', prompt: '写一首关于海的诗' },
    files: [{ path: 'image.png', hash: 'b'.repeat(64), size: 10, mime: 'image/png' }],
    mine: false,
  },
  sq_skill: {
    ...card('sq_skill', 'skill', '发版流程'),
    summary: '按步骤发布版本',
    author: 'acme',
    icon: SKILL_ICON,
    source: 'github',
    repo: 'acme/skills',
    license: 'MIT',
    homepage: SKILL_HOME,
    installName: '发版流程',
    meta: { name: '发版流程', description: '发布一个版本' },
    files: [{ path: 'SKILL.md', hash: 'a'.repeat(64), size: 10, mime: 'text/markdown' }],
    mine: false,
  },
  sq_mcp: {
    ...card('sq_mcp', 'mcp', '本机记忆'),
    installName: 'memory',
    meta: { name: 'memory', server: { command: 'npx', args: ['-y', 'memory-server'] } },
    files: [],
    mine: false,
  },
}

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input', 'submit'])
  store = await import('../../lib/store/index.ts')
  cloudStore = await import('../../lib/store/cloud.ts')
  squareStore = await import('../../lib/store/square.ts')
  originalApi = store.client.api
  originalRaw = store.client.raw
  store.client.raw = async (path: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path !== '/api/square/publish') throw new Error(`unexpected ${path}`)
    published = JSON.parse(String((init?.body as FormData).get('manifest')))
    publishedCover = (init?.body as FormData).get('cover')
    return Response.json({ id: 'sq_new', version: 1, status: 'pending' })
  }
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/cloud/state') return structuredClone(cloud) as T
    if (path.startsWith('/api/square/items?')) {
      const p = new URLSearchParams(path.split('?')[1])
      const kind = p.get('kind')
      // 插件分两页：第一页带下一页的起点 `p1`。
      if (kind === 'plugin') {
        if (!p.get('before')) return { items: [card('sq_p1', 'plugin', '插件一')], next: 'p1' } as T
        if (pageFailures > 0) {
          pageFailures--
          throw new Error('云端服务暂时不可用')
        }
        return { items: [card('sq_p2', 'plugin', '插件二')], next: null } as T
      }
      const items = Object.values(DETAILS)
        .filter((d) => d.kind === kind)
        .map((d) => ({ ...d, installed: installedIds.has(d.id) }))
      return { items, next: null } as T
    }
    const item = /^\/api\/square\/items\/(.+)$/.exec(path)
    if (item) {
      const id = decodeURIComponent(item[1]!)
      return { ...structuredClone(DETAILS[id]), installed: installedIds.has(id) } as T
    }
    if (path.startsWith('/api/files/find?')) {
      const p = new URLSearchParams(path.split('?')[1])
      // 空查询只返回浅层的临时文件，与服务端按目录逐层遍历、条数有上限时的结果相同。
      if (!p.get('q')) {
        return { matches: [{ path: '.tmp/a.png', kind: 'file' }], truncated: true } as T
      }
      const deck = '09_其他项目/01_千石有声/原稿/千石有声.pptx'
      const hit = p.get('office') === 'pptx' && deck.includes(p.get('q') ?? '')
      return { matches: hit ? [{ path: deck, kind: 'file' }] : [], truncated: false } as T
    }
    if (path === '/api/square/install') {
      if (installGate) await installGate
      installedIds.add((JSON.parse(String(init?.body)) as { id: string }).id)
      return { message: '已安装全局技能 发版流程' } as T
    }
    if (path === '/api/plugins') {
      return { plugins: [{ id: 'weather', name: '天气', version: '1.0.0' }] } as T
    }
    if (path === '/api/pets') {
      const frames = (names: string[]) => ({ frames: names, fps: 4 })
      return {
        pets: [
          {
            id: 'pet-whale',
            updatedAt: 7,
            pack: {
              name: '鲸鱼',
              states: { idle: frames(['idle-1.png', 'idle-2.png']), run: frames(['run-1.png']) },
            },
          },
        ],
      } as T
    }
    if (path === '/api/square/mine') {
      if (mineGate) await mineGate
      return [
        {
          id: 'sq_mine',
          kind: 'work',
          title: '我的作品',
          version: 2,
          status: 'rejected',
          note: '内容重复',
          listed: true,
          updatedAt: '2026-11-27T00:00:00.000Z',
          source: 'upload',
        },
      ] as T
    }
    throw new Error(`unexpected ${path}`)
  }
})

beforeEach(async () => {
  calls = []
  mineGate = null
  pageFailures = 0
  installedIds = new Set()
  installGate = null
  cloud = {
    state: 'signed_in',
    email: 'me@example.com',
    name: '',
    credits: 1,
    avatar: null,
    provider: 'qywork',
    origin: 'https://qywork.io',
    recharge: false,
    announcementSeen: null,
    support: false,
    supportUnread: 0,
  }
  await cloudStore.refreshCloudState()
  squareStore.setSquareOpen(false)
  store.setComposerSeed(null)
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
    close: () => {
      dispose()
      host.remove()
    },
  }
}

test('入口常驻，只在未配置云端服务时不出现；已登录时打开创作广场，未登录时打开登录窗口；弹窗显示期间入口保持选中', async () => {
  const { SquareEntry } = await import('./SquareEntry.tsx')
  const view = await mount(() => (
    <ul>
      <SquareEntry />
    </ul>
  ))
  const entry = () => view.button('创作广场')
  entry()!.click()
  expect(squareStore.squareOpen()).toBe(true)
  expect(entry()!.classList.contains('active')).toBe(true)
  squareStore.setSquareOpen(false)
  expect(entry()!.classList.contains('active')).toBe(false)

  cloud = { state: 'signed_out' }
  await cloudStore.refreshCloudState()
  store.setAccountOpen(false)
  entry()!.click()
  expect(store.accountOpen()).toBe(true)
  expect(squareStore.squareOpen()).toBe(false)
  store.setAccountOpen(false)

  cloud = { state: 'unavailable' }
  await cloudStore.refreshCloudState()
  expect(entry()).toBeUndefined()
  view.close()
})

const navItem = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('.square-nav .nav-item')].find(
    (b) => b.textContent?.trim() === label,
  )!

/** 切换到该类型后按「发布」，返回打开的发布窗口。 */
async function openPublish(host: HTMLElement, label: string) {
  navItem(host, label).click()
  host.querySelector<HTMLButtonElement>('.square-publish-button')!.click()
  await until(() => host.querySelector('.square-publish-dialog') !== null)
  return host.querySelector<HTMLDialogElement>('.square-publish-dialog')!
}

function fill(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 按名称取得发布窗口中的输入控件。 */
const control = (dialog: HTMLElement, label: string) =>
  dialog.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!

const submit = (dialog: HTMLElement) =>
  dialog
    .querySelector<HTMLFormElement>('.square-publish')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

test('类型中没有提示词；作品详情的「使用提示词」把提示词放入输入框并关闭弹窗', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  squareStore.setSquareOpen(true)
  const view = await mount(() => <SquareDialog />)
  const labels = [...view.host.querySelectorAll('.square-nav .nav-item')].map((b) =>
    b.textContent?.trim(),
  )
  expect(labels).toEqual(['作品', '画布', '插件', '技能', 'MCP', '宠物', '皮肤', '发布记录'])
  await until(() => view.host.querySelector('.square-tile') !== null)
  view.host.querySelector<HTMLButtonElement>('.square-tile')!.click()
  await until(() => view.host.querySelector('.square-detail') !== null)
  view.button('使用提示词')!.click()
  await until(() => store.composerSeed() === '写一首关于海的诗')
  expect(squareStore.squareOpen()).toBe(false)
  view.close()
})

test('技能行上的「安装」不读取详情；进行中显示「安装中…」，完成后显示「已安装」且不可点击，结果显示在本行', async () => {
  let release!: () => void
  installGate = new Promise((resolve) => {
    release = resolve
  })
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  navItem(view.host, '技能').click()
  await until(() => view.host.querySelector('.square-row') !== null)
  view.button('安装')!.click()
  await until(() => view.button('安装中…') !== undefined)
  expect(view.button('安装中…')!.disabled).toBe(true)
  release()
  await until(
    () =>
      view.host.querySelector('.square-row .square-desc')?.textContent ===
      '已安装全局技能 发版流程',
  )
  expect(view.button('已安装')!.disabled).toBe(true)
  expect(view.button('安装')).toBeUndefined()
  expect(calls).toContain('POST /api/square/install')
  expect(calls).not.toContain('GET /api/square/items/sq_skill')
  view.close()
})

test('本机已安装的条目在列表与详情中显示「已安装」「已添加」且不可点击', async () => {
  installedIds = new Set(['sq_skill', 'sq_mcp'])
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const skill = await rowOf(view.host, '技能', '发版流程')
  const action = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button.btn-ghost')!
  expect(action(skill).textContent).toBe('已安装')
  expect(action(skill).disabled).toBe(true)
  const detail = await openRow(view.host, skill)
  const primary = detail.querySelector<HTMLButtonElement>('button.btn-primary')!
  expect(primary.textContent).toBe('已安装')
  expect(primary.disabled).toBe(true)
  const mcp = await rowOf(view.host, 'MCP', '本机记忆')
  expect(action(mcp).textContent).toBe('已添加')
  expect(action(mcp).disabled).toBe(true)
  expect(calls).not.toContain('POST /api/square/install')
  view.close()
})

test('安装进行中打开详情或关闭再打开弹窗，按钮仍显示「安装中…」；完成后显示「已安装」；再次打开时按本机状态显示', async () => {
  let release!: () => void
  installGate = new Promise((resolve) => {
    release = resolve
  })
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const action = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button.btn-ghost')!

  const first = await mount(() => <SquareDialog />)
  action(await rowOf(first.host, '技能', '发版流程')).click()
  await until(() => first.button('安装中…') !== undefined)
  const detail = await openRow(first.host, first.host.querySelector<HTMLElement>('.square-row')!)
  const primary = detail.querySelector<HTMLButtonElement>('button.btn-primary')!
  expect(primary.textContent).toBe('安装中…')
  expect(primary.disabled).toBe(true)
  first.close()

  const second = await mount(() => <SquareDialog />)
  const row = await rowOf(second.host, '技能', '发版流程')
  expect(action(row).textContent).toBe('安装中…')
  expect(action(row).disabled).toBe(true)
  release()
  await until(() => action(row).textContent === '已安装')
  expect(action(row).disabled).toBe(true)
  expect(row.querySelector('.square-desc')?.textContent).toBe('已安装全局技能 发版流程')
  expect(calls.filter((c) => c === 'POST /api/square/install')).toHaveLength(1)
  second.close()

  // 弹窗关闭期间在设置页卸载了该技能：再次打开时按本机服务的标注显示，不沿用上次的结果。
  installedIds.delete('sq_skill')
  const third = await mount(() => <SquareDialog />)
  const again = await rowOf(third.host, '技能', '发版流程')
  expect(action(again).textContent).toBe('安装')
  expect(action(again).disabled).toBe(false)
  expect(again.querySelector('.square-desc')?.textContent).toBe('按步骤发布版本')
  third.close()
})

test('技能详情显示文件并可安装，标题行没有「发布」；安装后显示「已安装」，标题行的返回回到列表且该行同样显示「已安装」', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  navItem(view.host, '技能').click()
  await until(() => view.host.querySelector('.square-row-main') !== null)
  expect(view.host.querySelector('.square-publish-button')).not.toBeNull()
  view.host.querySelector<HTMLButtonElement>('.square-row-main')!.click()
  await until(() => view.host.querySelector('.square-detail') !== null)
  expect(view.host.querySelector('.square-publish-button')).toBeNull()
  expect(view.text()).toContain('按步骤发布版本')
  expect(view.text()).toContain('SKILL.md')
  view.button('安装')!.click()
  await until(() => view.text().includes('已安装全局技能 发版流程'))
  expect(calls).toContain('POST /api/square/install')
  expect(view.button('已安装')!.disabled).toBe(true)
  view.host.querySelector<HTMLButtonElement>('[aria-label="返回"]')!.click()
  await until(() => view.host.querySelector('.square-row') !== null)
  expect(view.host.querySelector('.square-detail')).toBeNull()
  expect(view.host.querySelector('.square-publish-button')).not.toBeNull()
  expect(view.button('已安装')!.disabled).toBe(true)
  view.close()
})

/** 切换到该类型，等标题为 `title` 的列表行出现后返回该行。 */
async function rowOf(host: HTMLElement, label: string, title: string) {
  navItem(host, label).click()
  const find = () =>
    [...host.querySelectorAll<HTMLElement>('.square-row')].find(
      (r) => r.querySelector('.square-name')?.textContent === title,
    )
  await until(() => find() !== undefined)
  return find()!
}

/** 打开该行的详情，等列表被详情替换后返回详情元素。 */
async function openRow(host: HTMLElement, row: HTMLElement) {
  row.querySelector<HTMLButtonElement>('.square-row-main')!.click()
  await until(
    () =>
      host.querySelector('.square-detail') !== null && host.querySelector('.square-row') === null,
  )
  return host.querySelector<HTMLElement>('.square-detail')!
}

test('列表行：有图标文件时显示该图片，否则显示类型图标；标题后为来源名；没有简介时不显示简介', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const skill = await rowOf(view.host, '技能', '发版流程')
  expect(skill.querySelector('.square-icon img')?.getAttribute('src')).toContain(
    `/api/square/files/${SKILL_ICON}`,
  )
  expect(skill.querySelector('.square-icon svg')).toBeNull()
  expect(skill.querySelector('.square-source')?.textContent).toBe('acme')
  expect(skill.querySelector('.square-desc')?.textContent).toBe('按步骤发布版本')

  const mcp = await rowOf(view.host, 'MCP', '本机记忆')
  expect(mcp.querySelector('.square-icon img')).toBeNull()
  expect(mcp.querySelector('.square-icon svg')).not.toBeNull()
  expect(mcp.querySelector('.square-source')?.textContent).toBe('用户 a1b2c3')
  expect(mcp.querySelector('.square-desc')).toBeNull()
  view.close()
})

test('官方收录的详情显示「官方收录」与来源链接，链接在右侧面板打开并关闭创作广场；上传的条目只显示发布者', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  store.setWorkspace({ id: 'ws_square', root: 'C:/ws', name: 'ws' })
  squareStore.setSquareOpen(true)
  const view = await mount(() => <SquareDialog />)

  const skill = await openRow(view.host, await rowOf(view.host, '技能', '发版流程'))
  expect(skill.querySelector('.square-official')?.textContent).toBe('官方收录')
  const meta = skill.querySelector('.square-detail-meta')!
  expect(meta.textContent).toContain('MIT')
  expect(meta.textContent).toContain('版本 1')
  const link = meta.querySelector('a')!
  expect(link.textContent).toBe('acme/skills')
  expect(link.getAttribute('href')).toBe(SKILL_HOME)
  expect(skill.querySelector('.square-icon img')?.getAttribute('src')).toContain(SKILL_ICON)
  expect(skill.textContent?.split('按步骤发布版本').length).toBe(2)
  const click = new MouseEvent('click', { bubbles: true, cancelable: true })
  link.dispatchEvent(click)
  expect(click.defaultPrevented).toBe(true)
  expect(store.panelTabs()).toMatchObject([{ kind: 'preview', url: SKILL_HOME }])
  expect(squareStore.squareOpen()).toBe(false)
  for (const t of store.panelTabs()) store.closePanelTab(t.id)

  const mcp = await openRow(view.host, await rowOf(view.host, 'MCP', '本机记忆'))
  expect(mcp.querySelector('.square-official')).toBeNull()
  expect(mcp.querySelector('.square-detail-meta a')).toBeNull()
  expect(mcp.querySelector('.square-detail-meta')?.textContent).toContain('用户 a1b2c3')
  expect(mcp.querySelector('.square-icon svg')).not.toBeNull()
  view.close()
  store.setWorkspace(null)
})

test('列表滚动到末尾时读取下一页：读取进行中不重复读取，失败时显示原因与重试，重试后继续读取', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  navItem(view.host, '插件').click()
  await until(() => view.text().includes('插件一'))
  expect(view.button('加载更多')).toBeUndefined()
  const observer = () =>
    FakeObserver.instances.find((o) => o.observed.some((el) => view.host.contains(el)))
  await until(() => observer() !== undefined)
  expect(observer()!.options?.root).toBe(view.host.querySelector('.square-scroll'))

  pageFailures = 1
  observer()!.intersect()
  await until(() => view.button('重试') !== undefined)
  expect(view.text()).toContain('云端服务暂时不可用')
  expect(observer()).toBeUndefined()

  view.button('重试')!.click()
  await until(() => observer() !== undefined)
  observer()!.intersect()
  observer()!.intersect()
  await until(() => view.text().includes('插件二'))
  const titles = [...view.host.querySelectorAll('.square-row .square-name')].map(
    (e) => e.textContent,
  )
  expect(titles).toEqual(['插件一', '插件二'])
  expect(view.button('重试')).toBeUndefined()
  expect(observer()).toBeUndefined()
  view.close()
})

test('打开发布记录时弹窗不被移出文档：读取期间保留上一项，完成后显示状态与驳回原因', async () => {
  const { Suspense } = await import('solid-js')
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  let release = () => {}
  mineGate = new Promise((resolve) => {
    release = resolve
  })
  // 与 `App.tsx` 相同，弹窗位于 Suspense 之内：其中的读取使它挂起时，整个弹窗被移出文档。
  const view = await mount(() => (
    <Suspense>
      <SquareDialog />
    </Suspense>
  ))
  await until(() => view.host.querySelector('.square-dialog') !== null)
  const dialog = view.host.querySelector('.square-dialog')
  navItem(view.host, '发布记录').click()
  await until(() => calls.includes('GET /api/square/mine'))
  for (let i = 0; i < 5; i++) {
    expect(view.host.querySelector('.square-dialog')).toBe(dialog)
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  release()
  await until(() => view.text().includes('内容重复'))
  expect(view.host.querySelector('.square-dialog')).toBe(dialog)
  expect(view.text()).toContain('已驳回')
  view.close()
})

test('发布当前类型：皮肤的发布窗口没有选择列表，提交后转到发布记录', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '皮肤')
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('.square-publish-title')?.textContent).toBe('发布皮肤')
  expect(dialog.querySelector('.square-choices, .square-thumbs')).toBeNull()
  expect(dialog.querySelector('.square-skin')).not.toBeNull()
  fill(control(dialog, '标题'), '夜色')
  submit(dialog)
  await until(() => view.host.querySelector('.square-publish-dialog') === null)
  expect(published).toMatchObject({ title: '夜色', source: { kind: 'skin' } })
  await until(() => view.text().includes('内容重复'))
  expect(navItem(view.host, '发布记录').classList.contains('active')).toBe(true)
  expect(view.host.querySelector('.square-publish-button')).toBeNull()
  view.close()
})

test('发布插件：从已安装的插件卡片中选择；缺少标题或内容时窗口内显示原因且不提交', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  published = null
  const dialog = await openPublish(view.host, '插件')
  expect(dialog.querySelector('.square-publish-title')?.textContent).toBe('发布插件')
  expect(dialog.textContent).not.toContain('GitHub')
  submit(dialog)
  await until(() => dialog.querySelector('.square-publish-error')?.textContent === '请填写标题')
  fill(control(dialog, '标题'), '天气插件')
  submit(dialog)
  await until(() => dialog.querySelector('.square-publish-error')?.textContent === '请选择插件')
  expect(published).toBeNull()
  await until(() => dialog.querySelector('.square-choice') !== null)
  dialog.querySelector<HTMLButtonElement>('.square-choice')!.click()
  expect(dialog.querySelector('.square-choice')?.getAttribute('aria-selected')).toBe('true')
  submit(dialog)
  await until(() => published !== null)
  expect(published).toMatchObject({ title: '天气插件', source: { kind: 'plugin', id: 'weather' } })
  view.close()
})

test('发布插件：点击条目左侧的方块选择封面图片，方块显示该图片，发布时随请求提交', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  published = null
  const dialog = await openPublish(view.host, '插件')
  const pick = dialog.querySelector<HTMLButtonElement>('button.square-listing-thumb')!
  expect(pick.getAttribute('aria-label')).toBe('封面')
  expect(pick.querySelector('img')).toBeNull()
  pick.click()
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'logo.png', {
    type: 'image/png',
  })
  Object.defineProperty(input, 'files', { value: [image], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(() => pick.querySelector('img') !== null)
  fill(control(dialog, '标题'), '天气插件')
  await until(() => dialog.querySelector('.square-choice') !== null)
  dialog.querySelector<HTMLButtonElement>('.square-choice')!.click()
  submit(dialog)
  await until(() => published !== null)
  expect(publishedCover).toBeInstanceOf(Blob)
  expect((publishedCover as Blob).size).toBe(4)
  view.close()
})

test('发布宠物：选择卡片与上方的条目预览显示待机动画的第一帧，即发布后的封面', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '宠物')
  const thumb = () => dialog.querySelector('.square-listing-thumb img')
  expect(thumb()).toBeNull()
  await until(() => dialog.querySelector('.square-choice') !== null)
  const choice = dialog.querySelector<HTMLButtonElement>('.square-choice')!
  expect(choice.querySelector('img')?.getAttribute('src')).toContain(
    '/api/pets/pet-whale/files/idle-1.png?v=7',
  )
  choice.click()
  await until(() => thumb() !== null)
  expect(thumb()?.getAttribute('src')).toContain('/api/pets/pet-whale/files/idle-1.png?v=7')
  expect(dialog.querySelector('.square-listing-thumb')?.classList.contains('contain')).toBe(true)
  view.close()
})

test('作品按名称搜索文件：空查询列不到的深层文件可以搜到并发布', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '作品')
  const rows = () => [...dialog.querySelectorAll<HTMLButtonElement>('.square-thumb')]
  await until(() => rows().some((r) => r.textContent?.includes('a.png')))
  expect(rows().some((r) => r.textContent?.includes('千石有声.pptx'))).toBe(false)
  fill(dialog.querySelector<HTMLInputElement>('input[type="search"]')!, '千石')
  const deck = '09_其他项目/01_千石有声/原稿/千石有声.pptx'
  await until(() => rows().some((r) => r.textContent?.includes('千石有声.pptx')))
  expect(calls.some((c) => c.includes('q=%E5%8D%83%E7%9F%B3') && c.includes('office=pptx'))).toBe(
    true,
  )
  rows()
    .find((r) => r.textContent?.includes('千石有声.pptx'))!
    .click()
  fill(control(dialog, '标题'), '千石有声')
  submit(dialog)
  await until(() => view.host.querySelector('.square-publish-dialog') === null)
  expect(published).toMatchObject({ title: '千石有声', source: { kind: 'work', path: deck } })
  view.close()
})
