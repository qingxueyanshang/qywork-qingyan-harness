/**
 * 覆盖范围：`square/SquareDialog.tsx`、`SquareGrid.tsx`（含末尾哨兵读取下一页、空态入口、底缘状态带）、
 * `SquareItem.tsx`（面包屑、内容角标、安装进度与反馈）、`MineList.tsx`（状态分层、高亮、下架确认与禁用态）、
 * `actions.ts`、`kinds.tsx`、`previews.tsx`、`SquareEntry.tsx`、`SquareNotices.tsx`、
 * `PublishDialog.tsx`（画布/作品自定义封面、画布选图、图标更换移除与校验、提交前预检、三步进度、后台上传与取消、
 * 强调色确认态、多行报错保留表单、新版本回填）与 `lib/store/square.ts`。
 */

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  CloudState,
  SquareCard,
  SquareDetail,
  SquareInstallEvent,
  SquareMineItem,
  SquarePublishEvent,
} from '@qywork/core'
import type { JSX } from 'solid-js'
import { capabilitiesFor } from '../../lib/devices/page.test-helper.ts'

let store: typeof import('../../lib/store/index.ts')
let cloudStore: typeof import('../../lib/store/cloud.ts')
let squareStore: typeof import('../../lib/store/square.ts')
let actionsMod: typeof import('./actions.ts')
let originalApi: typeof import('../../lib/store/index.ts')['client']['api']
let originalRaw: typeof import('../../lib/store/index.ts')['client']['raw']
let published: Record<string, unknown> | null = null
/** 发布请求中的 `cover` 字段；没有时为 null。 */
let publishedCover: FormDataEntryValue | null = null
/** 自定义发布流处理器；缺省时按正常三阶段流式成功返回。 */
let publishHandler: ((signal?: AbortSignal) => Response | Promise<Response>) | null = null
/** 自定义安装流处理器；缺省时按正常下载与写入事件流返回。 */
let installHandler: ((id: string, signal?: AbortSignal) => Response | Promise<Response>) | null =
  null
let calls: string[] = []
/** 给出时 `/api/square/mine` 等它完成后才应答。 */
let mineGate: Promise<void> | null = null
/** 给出时 `DELETE /api/square/items/:id` 等它完成后才应答。 */
let removeGate: Promise<void> | null = null
/** 本人发布记录列表（可随测试修改）。 */
let mineItems: SquareMineItem[] = []
/** 大于 0 时插件第二页的读取失败，每失败一次减一。 */
let pageFailures = 0
/** 本机已安装的条目：列表与详情据此标注 `installed`，安装成功时加入。 */
let installedIds = new Set<string>()
/** 给出时 `/api/square/install` 等它完成后才应答。 */
let installGate: Promise<void> | null = null
let cloud: CloudState

const ndjson = (events: readonly object[]): Response =>
  new Response(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
  })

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
  sq_canvas: {
    ...card('sq_canvas', 'canvas', '分镜工作流'),
    summary: '含参考图与提示词的画布',
    cover: 'd'.repeat(64),
    meta: {},
    files: [
      { path: 'canvas.json', hash: 'e'.repeat(64), size: 512, mime: 'application/json' },
      { path: 'files/shot.png', hash: 'd'.repeat(64), size: 4096, mime: 'image/png' },
      { path: 'cover.png', hash: 'f'.repeat(64), size: 2048, mime: 'image/png' },
    ],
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
  sq_p1: {
    ...card('sq_p1', 'plugin', '插件一'),
    summary: '提供工具栏扩展',
    installName: 'plugin-one',
    meta: { pluginId: 'plugin-one', name: '插件一', version: '1.0.0' },
    files: [
      { path: 'qywork.plugin.json', hash: '1'.repeat(64), size: 64, mime: 'application/json' },
    ],
    mine: false,
  },
  sq_mine: {
    ...card('sq_mine', 'work', '我的作品'),
    summary: '旧版本简介内容',
    meta: { format: 'image' },
    files: [{ path: 'image.png', hash: 'b'.repeat(64), size: 10, mime: 'image/png' }],
    mine: true,
  },
}

const DEFAULT_MINE = (): SquareMineItem[] => [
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
]

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input', 'submit'])
  store = await import('../../lib/store/index.ts')
  cloudStore = await import('../../lib/store/cloud.ts')
  squareStore = await import('../../lib/store/square.ts')
  actionsMod = await import('./actions.ts')
  originalApi = store.client.api
  originalRaw = store.client.raw
  store.client.raw = async (path: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/square/publish') {
      published = JSON.parse(String((init?.body as FormData).get('manifest')))
      publishedCover = (init?.body as FormData).get('cover')
      if (publishHandler) return publishHandler(init?.signal ?? undefined)
      const events: SquarePublishEvent[] = [
        { type: 'stage', stage: 'prepare' },
        { type: 'stage', stage: 'upload' },
        { type: 'progress', loaded: 512, total: 1024 },
        { type: 'progress', loaded: 1024, total: 1024 },
        { type: 'stage', stage: 'finalize' },
        { type: 'done', id: 'sq_new', version: 1, status: 'pending' },
      ]
      return ndjson(events)
    }
    if (path === '/api/square/install') {
      const { id } = JSON.parse(String(init?.body)) as { id: string }
      if (installHandler) return installHandler(id, init?.signal ?? undefined)
      if (installGate) await installGate
      installedIds.add(id)
      const done: SquareInstallEvent =
        id === 'sq_canvas'
          ? {
              type: 'done',
              message: '已导入画布 分镜工作流/分镜工作流.canvas.json',
              canvas: '分镜工作流/分镜工作流.canvas.json',
            }
          : id === 'sq_p1'
            ? { type: 'done', message: '已安装插件 插件一，重启后加载' }
            : id === 'sq_mcp'
              ? { type: 'done', message: '已添加全局 MCP memory' }
              : { type: 'done', message: '已安装全局技能 发版流程' }
      const events: SquareInstallEvent[] = [
        { type: 'stage', stage: 'fetch' },
        { type: 'stage', stage: 'download' },
        { type: 'progress', done: 1, total: 1, bytes: 1024, totalBytes: 1024 },
        { type: 'stage', stage: 'verify' },
        { type: 'stage', stage: 'apply' },
        done,
      ]
      return ndjson(events)
    }
    if (path.startsWith('/api/files/raw?')) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    throw new Error(`unexpected ${path}`)
  }
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/cloud/state') return structuredClone(cloud) as T
    if (path.startsWith('/api/square/items?')) {
      const p = new URLSearchParams(path.split('?')[1])
      const kind = p.get('kind')
      if (kind === 'plugin') {
        if (!p.get('before')) return { items: [DETAILS.sq_p1], next: 'p1' } as T
        if (pageFailures > 0) {
          pageFailures--
          throw new Error('云端服务暂时不可用')
        }
        return { items: [card('sq_p2', 'plugin', '插件二')], next: null } as T
      }
      const items = Object.values(DETAILS)
        .filter((d) => d.kind === kind && !d.mine)
        .map((d) => ({ ...d, installed: installedIds.has(d.id) }))
      return { items, next: null } as T
    }
    const item = /^\/api\/square\/items\/(.+)$/.exec(path)
    if (item && init?.method === 'DELETE') {
      const id = decodeURIComponent(item[1]!)
      if (removeGate) await removeGate
      mineItems = mineItems.filter((m) => m.id !== id)
      return { ok: true } as T
    }
    if (item) {
      const id = decodeURIComponent(item[1]!)
      return { ...structuredClone(DETAILS[id]), installed: installedIds.has(id) } as T
    }
    if (path === '/api/square/uninstall') {
      const { id } = JSON.parse(String(init?.body)) as { id: string }
      installedIds.delete(id)
      return {
        message: id === 'sq_mcp' ? '已移除全局 MCP memory' : '已卸载全局技能 发版流程',
      } as T
    }
    if (path === '/api/square/inspect') {
      const { source } = JSON.parse(String(init?.body)) as {
        source: { kind: string; path?: string }
      }
      if (source.kind === 'canvas') {
        return {
          files: 3,
          bytes: 20480,
          images: ['art/frame-1.png', 'art/frame-2.png'],
        } as T
      }
      return { files: 2, bytes: 4096 } as T
    }
    if (path.startsWith('/api/files/find?')) {
      const p = new URLSearchParams(path.split('?')[1])
      if (p.get('q') === '.canvas.json') {
        return {
          matches: [{ path: 'demo/story.canvas.json', kind: 'file' }],
          truncated: false,
        } as T
      }
      if (!p.get('q')) {
        return { matches: [{ path: '.tmp/a.png', kind: 'file' }], truncated: true } as T
      }
      const deck = '09_其他项目/01_千石有声/原稿/千石有声.pptx'
      const hit = p.get('office') === 'pptx' && deck.includes(p.get('q') ?? '')
      return { matches: hit ? [{ path: deck, kind: 'file' }] : [], truncated: false } as T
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
      return structuredClone(mineItems) as T
    }
    throw new Error(`unexpected ${path}`)
  }
})

beforeEach(async () => {
  calls = []
  published = null
  publishedCover = null
  publishHandler = null
  installHandler = null
  mineGate = null
  removeGate = null
  mineItems = DEFAULT_MINE()
  pageFailures = 0
  installedIds = new Set()
  installGate = null
  squareStore.resetSquareState()
  actionsMod.resetSquareActions()
  cloud = {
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
  await cloudStore.refreshCloudState()
  squareStore.setSquareOpen(false)
  store.setComposerSeed(null)
  store.closeSettings()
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

/** 取得左栏某一项导航按钮（忽略末尾的数字徽标）。 */
const navLabel = (b: Element): string => {
  const span = b.querySelector('span:not(.square-nav-badge)')
  return (span ? span.textContent : b.textContent)?.trim() ?? ''
}

const navItem = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('.square-nav .nav-item')].find(
    (b) => navLabel(b) === label,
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

test('类型中没有提示词；左栏发布记录显示驳回红标；详情标题行只有返回，条目名只在信息区出现一次；可将提示词填入输入框', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  squareStore.setSquareOpen(true)
  const view = await mount(() => <SquareDialog />)
  const labels = [...view.host.querySelectorAll('.square-nav .nav-item')].map(navLabel)
  expect(labels).toEqual(['作品', '画布', '插件', '技能', 'MCP', '宠物', '皮肤', '发布记录'])
  await until(() => view.host.querySelector('.square-nav-badge.danger')?.textContent === '1')
  await until(() => view.host.querySelector('.square-tile') !== null)
  view.host.querySelector<HTMLButtonElement>('.square-tile')!.click()
  await until(() => view.host.querySelector('.square-detail-title') !== null)
  expect(view.host.querySelector('.square-crumb-back')?.textContent).toBe('作品')
  expect(view.host.querySelector('.square-detail-title')?.textContent).toBe('海边')
  expect(view.text().split('海边').length).toBe(2)
  view.button('使用提示词')!.click()
  await until(() => store.composerSeed() === '写一首关于海的诗')
  expect(squareStore.squareOpen()).toBe(false)
  view.close()
})

test('空态只说明没有条目，不放发布或清除搜索按钮：发布入口只有标题行一处', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  navItem(view.host, '宠物').click()
  await until(() => view.text().includes('暂无宠物'))
  expect(view.host.querySelectorAll('.empty-box button')).toHaveLength(0)
  expect(view.host.querySelectorAll('.square-publish-button')).toHaveLength(1)
  view.close()
})

test('技能行上的「安装」不读取详情；保留简介并在行内状态行显示进度与结果，弹窗打开时不另发通知；完成后按钮为「卸载」', async () => {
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
  expect(view.host.querySelector('.square-row .square-status.busy .square-bar')).not.toBeNull()
  release()
  await until(
    () => view.host.querySelector('.square-status-text')?.textContent === '已安装全局技能 发版流程',
  )
  // 保留原简介，不被安装结果覆盖。
  expect(view.host.querySelector('.square-row .square-desc')?.textContent).toBe('按步骤发布版本')
  expect(view.button('卸载')!.disabled).toBe(false)
  expect(view.button('安装')).toBeUndefined()
  expect(calls).toContain('POST /api/square/install')
  expect(calls).not.toContain('GET /api/square/items/sq_skill')
  expect(squareStore.squareNotices()).toHaveLength(0)
  view.close()
})

test('本机已安装的技能与 MCP 显示「卸载」：经确认后卸载，按钮恢复为安装并在状态行显示结果', async () => {
  installedIds = new Set(['sq_skill', 'sq_mcp'])
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const action = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button.btn-ghost')!
  const confirm = () =>
    view.host.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-primary')

  const mcp = await rowOf(view.host, 'MCP', '本机记忆')
  expect(action(mcp).textContent).toBe('卸载')
  expect(action(mcp).disabled).toBe(false)

  const skill = await rowOf(view.host, '技能', '发版流程')
  expect(action(skill).textContent).toBe('卸载')
  const detail = await openRow(view.host, skill)
  const button = () =>
    detail.querySelector<HTMLButtonElement>(
      '.square-detail-top button:is(.btn-ghost, .btn-primary)',
    )!
  expect(button().textContent).toBe('卸载')
  expect(button().classList.contains('btn-ghost')).toBe(true)
  button().click()
  await until(() => confirm() !== null)
  expect(view.host.querySelector('.confirm-message')?.textContent).toContain('全局技能目录')
  expect(calls).not.toContain('POST /api/square/uninstall')
  confirm()!.click()
  await until(() => view.text().includes('已卸载全局技能 发版流程'))
  expect(calls).toContain('POST /api/square/uninstall')
  expect(button().textContent).toBe('安装')
  expect(button().classList.contains('btn-primary')).toBe(true)
  expect(button().disabled).toBe(false)
  expect(calls).not.toContain('POST /api/square/install')
  view.close()
})

test('安装进行中打开详情或关闭再打开弹窗，按钮仍显示「安装中…」；完成后显示结果；再次打开按本机状态刷新', async () => {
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
  await until(() => action(row).textContent === '卸载')
  expect(action(row).disabled).toBe(false)
  expect(row.querySelector('.square-status-text')?.textContent).toBe('已安装全局技能 发版流程')
  expect(row.querySelector('.square-desc')?.textContent).toBe('按步骤发布版本')
  expect(calls.filter((c) => c === 'POST /api/square/install')).toHaveLength(1)
  second.close()

  // 弹窗关闭期间在设置页卸载了该技能：再次打开时按本机服务的标注显示，不沿用上次的结果。
  installedIds.delete('sq_skill')
  const third = await mount(() => <SquareDialog />)
  const again = await rowOf(third.host, '技能', '发版流程')
  expect(action(again).textContent).toBe('安装')
  expect(action(again).disabled).toBe(false)
  expect(again.querySelector('.square-desc')?.textContent).toBe('按步骤发布版本')
  expect(again.querySelector('.square-status')).toBeNull()
  third.close()
})

test('安装进行中关闭弹窗后在后台完成，全局通知送达且重新打开弹窗可看到结果', async () => {
  let release!: () => void
  installGate = new Promise((resolve) => {
    release = resolve
  })
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const { SquareNotices } = await import('./SquareNotices.tsx')
  const notices = await mount(() => <SquareNotices />)
  const first = await mount(() => <SquareDialog />)
  const row = await rowOf(first.host, '技能', '发版流程')
  row.querySelector<HTMLButtonElement>('button.btn-ghost')!.click()
  await until(() => first.button('安装中…') !== undefined)
  first.close()
  release()
  await until(() => notices.text().includes('已安装全局技能 发版流程'))
  const { placeBrowserView, parkBrowserView } = await import('../../lib/browser.ts')
  const stack = notices.host.querySelector<HTMLElement>('.square-toast-stack')!
  try {
    placeBrowserView('html', { x: 600, y: 105, width: 500, height: 600 })
    expect(stack.style.getPropertyValue('--notice-space')).toBe('600px')
  } finally {
    parkBrowserView('html')
  }
  expect(stack.style.getPropertyValue('--notice-space')).toBe('')
  const reopened = await mount(() => <SquareDialog />)
  const again = await rowOf(reopened.host, '技能', '发版流程')
  expect(again.querySelector('.square-status-text')?.textContent).toBe('已安装全局技能 发版流程')
  reopened.close()
  notices.close()
})

test('安卓可以浏览全部分类，插件、MCP 和宠物不提供本机操作，技能和图片仍可用', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const { SquareEntry } = await import('./SquareEntry.tsx')
  const previous = store.state.capabilities
  store.setState({ capabilities: capabilitiesFor('android') })
  installedIds.add('sq_mcp')
  mineItems.push({ ...mineItems[0]!, kind: 'plugin', id: 'sq_mine_plugin' })
  const view = await mount(() => (
    <>
      <SquareEntry />
      <SquareDialog />
    </>
  ))
  try {
    view.button('创作广场')!.click()
    expect(squareStore.squareOpen() && squareStore.squareAvailable()).toBe(true)
    const plugin = await rowOf(view.host, '插件', '插件一')
    expect(plugin.querySelector('.btn-ghost')).toBeNull()
    expect(view.button('发布')).toBeUndefined()
    plugin.querySelector<HTMLButtonElement>('.square-row-main')!.click()
    await until(() => view.host.querySelector('.square-detail-title')?.textContent === '插件一')
    expect(view.button('安装')).toBeUndefined()
    const mcp = await rowOf(view.host, 'MCP', '本机记忆')
    expect(mcp.querySelector('.btn-ghost')).toBeNull()
    navItem(view.host, '宠物').click()
    expect(view.button('发布')).toBeUndefined()
    navItem(view.host, '发布记录').click()
    await until(() => view.host.querySelectorAll('.square-mine-item').length === 2)
    const revisions = view.host.querySelectorAll(
      '.square-mine-actions .btn-ghost:not(.danger-text)',
    )
    expect(revisions).toHaveLength(1)
    expect(calls.some((p) => p.includes('/api/square/install'))).toBe(false)
    const skill = await rowOf(view.host, '技能', '发版流程')
    skill.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
    await until(() => view.button('卸载') !== undefined)
    const dialog = await openPublish(view.host, '作品')
    expect(control(dialog, '搜索文件').placeholder).toBe('搜索工作区中的图片或视频')
    await until(() => calls.some((p) => p.includes('kinds=image')))
    expect(calls.some((p) => p.includes('office=pptx'))).toBe(false)
  } finally {
    view.close()
    store.setState({ capabilities: previous })
  }
})

test('插件安装给出醒目重启提醒；MCP 安装后可直接前往配置；画布导入不自动关窗并提供打开画布入口', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  store.setWorkspace({ id: 'ws_sq', root: 'C:/ws', name: 'ws' })
  squareStore.setSquareOpen(true)
  const view = await mount(() => <SquareDialog />)

  const pluginRow = await rowOf(view.host, '插件', '插件一')
  pluginRow.querySelector<HTMLButtonElement>('button.btn-ghost')!.click()
  await until(() => pluginRow.querySelector('.square-status.warning') !== null)
  expect(pluginRow.querySelector('.square-status.warning')?.textContent).toContain('重启后加载')

  const mcpRow = await rowOf(view.host, 'MCP', '本机记忆')
  mcpRow.querySelector<HTMLButtonElement>('button.btn-ghost')!.click()
  await until(() => mcpRow.querySelector('.square-status-link')?.textContent === '前往配置')
  mcpRow.querySelector<HTMLButtonElement>('.square-status-link')!.click()
  expect(store.settingsPage()).toBe('mcp')
  expect(squareStore.squareOpen()).toBe(false)

  squareStore.setSquareOpen(true)
  navItem(view.host, '画布').click()
  await until(() => view.host.querySelector('.square-tile') !== null)
  view.host.querySelector<HTMLButtonElement>('.square-tile')!.click()
  await until(() => view.host.querySelector('.square-detail') !== null)
  // 自定义封面文件 cover.png 不混入详情文件列表。
  expect(view.host.querySelector('.square-files')?.textContent).not.toContain('cover.png')
  view.button('导入')!.click()
  await until(() => view.button('打开画布') !== undefined)
  expect(squareStore.squareOpen()).toBe(true)
  view.button('打开画布')!.click()
  expect(squareStore.squareOpen()).toBe(false)
  view.close()
  store.setWorkspace(null)
})

test('技能详情显示文件并可安装，标题行没有「发布」；安装后按钮为「卸载」，返回列表后该行同样为「卸载」', async () => {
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
  expect(view.button('卸载')!.disabled).toBe(false)
  view.host.querySelector<HTMLButtonElement>('.square-crumb-back')!.click()
  await until(() => view.host.querySelector('.square-row') !== null)
  expect(view.host.querySelector('.square-detail')).toBeNull()
  expect(view.host.querySelector('.square-publish-button')).not.toBeNull()
  expect(view.button('卸载')!.disabled).toBe(false)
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

test('打开发布记录时弹窗不被移出文档：显示双版本分层标；下架进入禁用态，完成后移除且不另发通知', async () => {
  const { Suspense } = await import('solid-js')
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  let release = () => {}
  mineGate = new Promise((resolve) => {
    release = resolve
  })
  const view = await mount(() => (
    <Suspense>
      <SquareDialog />
    </Suspense>
  ))
  await until(() => view.host.querySelector('.square-dialog') !== null)
  const dialog = view.host.querySelector('.square-dialog')
  navItem(view.host, '发布记录').click()
  await until(() => calls.filter((c) => c === 'GET /api/square/mine').length >= 2)
  for (let i = 0; i < 4; i++) {
    expect(view.host.querySelector('.square-dialog')).toBe(dialog)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  // 读取超过阈值后显示与其他页面一致的通用占位条，不再渲染无间距的自定义骨架卡片。
  await until(() => view.host.querySelector('.skeleton') !== null)
  expect(view.host.querySelector('.skeleton')).not.toBeNull()
  expect(view.host.querySelector('.square-skeleton')).toBeNull()
  release()
  await until(() => view.text().includes('内容重复'))
  expect(view.host.querySelector('.skeleton')).toBeNull()
  expect(view.host.querySelector('.square-dialog')).toBe(dialog)
  expect(view.host.querySelector('.square-status-pill.rejected')?.textContent).toBe('已驳回')
  expect(view.host.querySelector('.square-status-pill.listed')?.textContent).toBe('已有上架版本')
  expect(view.host.querySelector('.square-publish-button')).not.toBeNull()

  // 发布新版本时回填原标题与旧简介。
  view.button('发布新版本')!.click()
  await until(() => view.host.querySelector('.square-publish-dialog') !== null)
  const pub = view.host.querySelector<HTMLDialogElement>('.square-publish-dialog')!
  expect(control(pub, '标题').value).toBe('我的作品')
  await until(() => control(pub, '简介').value === '旧版本简介内容')
  pub.querySelector<HTMLButtonElement>('.square-publish-close')!.click()
  await until(() => view.host.querySelector('.square-publish-dialog') === null)

  // 下架：先弹确认说明影响，确认后进入「下架中…」禁用态，完成后从列表移除。
  let finishRemove!: () => void
  removeGate = new Promise((resolve) => {
    finishRemove = resolve
  })
  view.button('下架')!.click()
  await until(() => view.host.querySelector('[role="alertdialog"]') !== null)
  expect(view.host.querySelector('.confirm-message')?.textContent).toContain('不可撤销')
  view.host.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-primary')!.click()
  await until(() => view.button('下架中…') !== undefined)
  expect(view.button('下架中…')!.disabled).toBe(true)
  finishRemove()
  await until(() => view.text().includes('暂无发布记录'))
  expect(view.host.querySelectorAll('.empty-box button')).toHaveLength(0)
  expect(squareStore.squareNotices()).toHaveLength(0)
  view.close()
})

test('发布皮肤：确认页只有「查看发布记录」一个按钮，点击后转到发布记录且不另发通知', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '皮肤')
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('.square-publish-title')?.textContent).toBe('发布皮肤')
  expect(dialog.querySelector('.square-choices, .square-thumbs')).toBeNull()
  expect(dialog.querySelector('.square-skin')).not.toBeNull()
  await until(
    () =>
      dialog.querySelector('.square-publish-meta')?.textContent?.includes('待上传 2 个文件') ===
      true,
  )
  fill(control(dialog, '标题'), '夜色')
  submit(dialog)
  await until(() => dialog.querySelector('.square-done-title')?.textContent === '已提交审核')
  expect(published).toMatchObject({ title: '夜色', source: { kind: 'skin' } })
  const footButtons = [...dialog.querySelectorAll('.square-publish-foot button')].map(
    (b) => b.textContent,
  )
  expect(footButtons).toEqual(['查看发布记录'])
  view.button('查看发布记录')!.click()
  await until(() => view.host.querySelector('.square-publish-dialog') === null)
  await until(() => view.text().includes('内容重复'))
  expect(navItem(view.host, '发布记录').classList.contains('active')).toBe(true)
  expect(view.host.querySelector('.square-publish-button')).not.toBeNull()
  expect(squareStore.squareNotices()).toHaveLength(0)
  expect(view.host.querySelector('.square-nav-task')).toBeNull()
  view.close()
})

test('发布插件：缺少标题或内容时显示原因；支持上传/移除图标及即时格式校验', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '插件')
  expect(dialog.querySelector('.square-publish-title')?.textContent).toBe('发布插件')
  submit(dialog)
  await until(() => dialog.querySelector('.square-publish-error')?.textContent === '请填写标题')
  fill(control(dialog, '标题'), '天气插件')
  submit(dialog)
  await until(() => dialog.querySelector('.square-publish-error')?.textContent === '请选择插件')
  expect(published).toBeNull()

  const pick = dialog.querySelector<HTMLButtonElement>('button.square-listing-thumb')!
  expect(pick.getAttribute('aria-label')).toBe('上传图标')
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  // 非图片文件被即时拒绝。
  const badFile = new File(['hello'], 'note.txt', { type: 'text/plain' })
  Object.defineProperty(input, 'files', { value: [badFile], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(
    () => dialog.querySelector('.square-publish-error')?.textContent?.includes('图标须为') === true,
  )
  expect(pick.querySelector('img')).toBeNull()

  const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'logo.png', {
    type: 'image/png',
  })
  Object.defineProperty(input, 'files', { value: [image], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(() => pick.querySelector('img') !== null)
  // 点击移除恢复默认图标，再重新上传。
  dialog.querySelector<HTMLButtonElement>('[aria-label="移除图标"]')!.click()
  await until(() => pick.querySelector('img') === null)
  Object.defineProperty(input, 'files', { value: [image], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(() => pick.querySelector('img') !== null)

  await until(() => dialog.querySelector('.square-choice') !== null)
  dialog.querySelector<HTMLButtonElement>('.square-choice')!.click()
  submit(dialog)
  await until(() => published !== null)
  expect(published).toMatchObject({ title: '天气插件', source: { kind: 'plugin', id: 'weather' } })
  expect(publishedCover).toBeInstanceOf(Blob)
  expect((publishedCover as Blob).size).toBe(4)
  view.close()
})

test('发布画布：展示 4 格选图并支持上传自定义封面覆盖', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '画布')
  await until(() => dialog.querySelector('.square-choice') !== null)
  dialog.querySelector<HTMLButtonElement>('.square-choice')!.click()
  await until(() => dialog.querySelectorAll('.square-cover-opt').length === 3)
  // 点选画布中的第二张图片作为封面。
  dialog.querySelectorAll<HTMLButtonElement>('.square-cover-opt')[1]!.click()
  // 再上传自定义封面覆盖。
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  const custom = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], 'custom.png', {
    type: 'image/png',
  })
  Object.defineProperty(input, 'files', { value: [custom], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(() => dialog.querySelector('.square-cover-badge')?.textContent === '自定义封面')
  fill(control(dialog, '标题'), '分镜画布')
  submit(dialog)
  await until(() => published !== null)
  expect(published).toMatchObject({
    title: '分镜画布',
    source: { kind: 'canvas', path: 'demo/story.canvas.json' },
  })
  expect(publishedCover).toBeInstanceOf(Blob)
  expect((publishedCover as Blob).size).toBe(6)
  view.close()
})

test('上传中关闭发布窗口即转入后台，底栏只有「取消上传」；重新打开可查看进度，取消需确认并保留表单；失败保留表单可重试', async () => {
  let releaseStream!: () => void
  publishHandler = (signal) =>
    new Response(
      new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(enc.encode(`${JSON.stringify({ type: 'stage', stage: 'upload' })}\n`))
          controller.enqueue(
            enc.encode(`${JSON.stringify({ type: 'progress', loaded: 500, total: 1000 })}\n`),
          )
          await new Promise<void>((resolve) => {
            releaseStream = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          if (!signal?.aborted) {
            controller.enqueue(
              enc.encode(
                `${JSON.stringify({ type: 'done', id: 'sq_bg', version: 1, status: 'pending' })}\n`,
              ),
            )
          }
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
    )
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '皮肤')
  fill(control(dialog, '标题'), '极光皮肤')
  submit(dialog)
  await until(() => dialog.querySelector('.square-progress-pct')?.textContent === '50%')
  const footButtons = [...dialog.querySelectorAll('.square-publish-foot button')].map(
    (b) => b.textContent,
  )
  expect(footButtons).toEqual(['取消上传'])
  // 关闭发布窗口即转入后台，左栏出现进行中任务卡。
  dialog.querySelector<HTMLButtonElement>('.square-publish-close')!.click()
  await until(() => view.host.querySelector('.square-publish-dialog') === null)
  const navTask = view.host.querySelector<HTMLButtonElement>('.square-nav-task')!
  expect(navTask.textContent).toContain('极光皮肤')
  expect(navTask.textContent).toContain('50%')
  // 点击左栏任务卡重新打开进度窗口，测试取消上传二次确认。
  navTask.click()
  await until(() => view.host.querySelector('.square-publish-dialog') !== null)
  view.button('取消上传')!.click()
  await until(() => view.host.querySelector('[role="alertdialog"]') !== null)
  view.button('中止上传')!.click()
  await until(() => view.host.querySelector('.square-progress-view') === null)
  releaseStream()
  // 取消后返回表单，并可修改后重试；云端报错时完整展示且保留表单。
  publishHandler = () =>
    ndjson([{ type: 'error', status: 422, message: '第一行错误说明\n第二行详细原因' }])
  const reopened = view.host.querySelector<HTMLDialogElement>('.square-publish-dialog')!
  fill(control(reopened, '标题'), '极光皮肤重试')
  submit(reopened)
  await until(
    () =>
      reopened.querySelector('.square-publish-error')?.textContent?.includes('第二行详细原因') ===
      true,
  )
  expect(control(reopened, '标题').value).toBe('极光皮肤重试')
  view.close()
})

test('后台发布在创作广场打开期间完成：结果只显示在左栏任务卡，不另发通知；点击进入发布记录后任务卡消失', async () => {
  let releaseStream!: () => void
  publishHandler = () =>
    new Response(
      new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(enc.encode(`${JSON.stringify({ type: 'stage', stage: 'upload' })}\n`))
          await new Promise<void>((resolve) => {
            releaseStream = resolve
          })
          controller.enqueue(
            enc.encode(
              `${JSON.stringify({ type: 'done', id: 'sq_bg', version: 1, status: 'pending' })}\n`,
            ),
          )
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
    )
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '皮肤')
  fill(control(dialog, '标题'), '晨曦')
  submit(dialog)
  await until(() => dialog.querySelector('.square-progress-view') !== null)
  dialog.querySelector<HTMLButtonElement>('.square-publish-close')!.click()
  await until(() => view.host.querySelector('.square-publish-dialog') === null)
  releaseStream()
  await until(() => view.host.querySelector('.square-nav-task.done') !== null)
  expect(view.host.querySelector('.square-nav-task')?.textContent).toContain('已提交审核')
  expect(squareStore.squareNotices()).toHaveLength(0)
  view.host.querySelector<HTMLButtonElement>('.square-nav-task')!.click()
  await until(() => navItem(view.host, '发布记录').classList.contains('active'))
  await until(() => view.host.querySelector('.square-nav-task') === null)
  expect(view.host.querySelector('.square-publish-dialog')).toBeNull()
  view.close()
})

test('发布宠物：选择卡片与上方的条目预览显示待机动画的第一帧，即发布后的封面', async () => {
  const { default: SquareDialog } = await import('./SquareDialog.tsx')
  const view = await mount(() => <SquareDialog />)
  const dialog = await openPublish(view.host, '宠物')
  const thumb = () => dialog.querySelector('.square-cover-stage img')
  expect(thumb()).toBeNull()
  await until(() => dialog.querySelector('.square-choice') !== null)
  const choice = dialog.querySelector<HTMLButtonElement>('.square-choice')!
  expect(choice.querySelector('img')?.getAttribute('src')).toContain(
    '/api/pets/pet-whale/files/idle-1.png?v=7',
  )
  choice.click()
  await until(() => thumb() !== null)
  expect(thumb()?.getAttribute('src')).toContain('/api/pets/pet-whale/files/idle-1.png?v=7')
  expect(dialog.querySelector('.square-cover-stage')?.classList.contains('contain')).toBe(true)
  view.close()
})

test('作品按名称搜索文件：空查询列不到的深层文件可以搜到、附带自定义封面并发布', async () => {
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
  // PPTX 作品也可上传自定义封面。
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  const cover = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9])], 'deck-cover.png', {
    type: 'image/png',
  })
  Object.defineProperty(input, 'files', { value: [cover], configurable: true })
  input.dispatchEvent(new Event('change'))
  await until(() => dialog.querySelector('.square-cover-badge')?.textContent === '自定义封面')
  fill(control(dialog, '标题'), '千石有声')
  submit(dialog)
  await until(() => dialog.querySelector('.square-done-title')?.textContent === '已提交审核')
  expect(published).toMatchObject({ title: '千石有声', source: { kind: 'work', path: deck } })
  expect(publishedCover).toBeInstanceOf(Blob)
  expect((publishedCover as Blob).size).toBe(5)
  view.close()
})

test('窄屏顶栏返回按钮关闭创作广场；详情页触发浏览器后退先回到列表', async () => {
  const prevMatchMedia = globalThis.matchMedia
  globalThis.matchMedia = ((query: string) =>
    ({ matches: query === '(max-width: 820px)', media: query }) as MediaQueryList) as never
  try {
    const { default: SquareDialog } = await import('./SquareDialog.tsx')
    squareStore.setSquareOpen(true)
    const view = await mount(() => <SquareDialog />)
    await until(() => view.host.querySelector('.square-tile') !== null)
    view.host.querySelector<HTMLButtonElement>('.square-tile')!.click()
    await until(() => view.host.querySelector('.square-detail-title') !== null)
    expect(view.host.querySelector('.square-dialog')?.classList.contains('in-item')).toBe(true)

    window.dispatchEvent(new PopStateEvent('popstate'))
    await until(() => view.host.querySelector('.square-tile') !== null)
    expect(view.host.querySelector('.square-dialog')?.classList.contains('in-item')).toBe(false)
    expect(squareStore.squareOpen()).toBe(true)

    expect(view.host.querySelector('.square-mobile-bar')).toBeNull()
    expect(view.host.querySelector('.square-head .square-mobile-back')).not.toBeNull()
    view.host.querySelector<HTMLButtonElement>('.square-head .square-mobile-back')!.click()
    expect(squareStore.squareOpen()).toBe(false)
    view.close()
  } finally {
    globalThis.matchMedia = prevMatchMedia
  }
})
