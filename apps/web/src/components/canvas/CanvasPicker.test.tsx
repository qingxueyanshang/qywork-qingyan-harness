/**
 * 覆盖范围：`CanvasPicker.tsx`（画布检索面板）、`lib/store/canvas.ts` 的 `listCanvases` 与 `createCanvas`、`lib/when.ts`。
 * 本机服务的应答由测试给出（替换 `client.api`）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('../../lib/store/index.ts')
let CanvasPicker: typeof import('./CanvasPicker.tsx').CanvasPicker
let originalApi: typeof import('../../lib/store/index.ts')['client']['api']
let created: unknown[] = []
/** `/api/canvas/new` 拒绝时的错误；为 null 时成功。 */
let createRefusal: Error | null = null
/** 不为 null 时 `/api/canvas/list` 等它完成才应答，用于停留在读取中。 */
let listGate: Promise<void> | null = null
const SESSION = ['分镜/第1集.canvas.json']
/** 2025 年的日期早于今年，按「年-月-日」显示。 */
const LIST = [
  { path: '海报.canvas.json', modifiedAt: new Date(2025, 2, 4).getTime() },
  { path: '分镜/第1集.canvas.json', modifiedAt: new Date(2025, 2, 3).getTime() },
  { path: 'board.canvas.json', modifiedAt: new Date(2025, 2, 2).getTime() },
]

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input', 'keydown'])
  store = await import('../../lib/store/index.ts')
  ;({ CanvasPicker } = await import('./CanvasPicker.tsx'))
  originalApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/conversations/cv_1/board') {
      return { subagents: [], canvases: SESSION } as T
    }
    if (path === '/api/canvas/list') {
      await listGate
      return { canvases: LIST } as T
    }
    if (path === '/api/canvas/new') {
      created.push(JSON.parse(String(init?.body)))
      if (createRefusal) throw createRefusal
      return { path: '分镜.canvas.json' } as T
    }
    if (path === '/api/panel/tabs') return {} as T
    throw new Error(`unexpected ${path}`)
  }
})

beforeEach(() => {
  created = []
  createRefusal = null
  store.setWorkspace({ id: 'ws_canvas_picker', root: 'C:/项目', name: '项目' })
  store.setState({ activeConversation: 'cv_1' })
})

afterEach(() => {
  document.body.replaceChildren()
})

afterAll(async () => {
  store.client.api = originalApi
  store.setWorkspace(null)
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function mount() {
  const { render } = await import('solid-js/web')
  const host = document.createElement('div')
  document.body.append(host)
  let closed = 0
  const dispose = render(() => <CanvasPicker onClose={() => closed++} />, host)
  const list = () => host.querySelector('.canvas-entry-picker-list')!
  const input = () => host.querySelector<HTMLInputElement>('.canvas-entry-picker > input')!
  const part = (el: Element, name: string) =>
    el.querySelector(`.canvas-entry-picker-${name}`)?.textContent ?? ''
  return {
    host,
    closed: () => closed,
    /** 列表中的分组标题与条目，按显示顺序；条目写作「名称 | 目录 | 已打开 | 时间」。 */
    lines: () =>
      [...list().children].map((el) =>
        el.classList.contains('canvas-entry-picker-group')
          ? `# ${el.textContent}`
          : el.classList.contains('canvas-entry-picker-row')
            ? ['name', 'dir', 'open', 'time'].map((n) => part(el, n)).join(' | ')
            : (el.textContent ?? '').trim(),
      ),
    row: (name: string) =>
      [...list().querySelectorAll<HTMLButtonElement>('.canvas-entry-picker-row')].find(
        (b) => part(b, 'name') === name,
      ),
    newButton: () => host.querySelector<HTMLButtonElement>('.canvas-entry-picker-new')!,
    closeButton: () => host.querySelector<HTMLButtonElement>('.canvas-entry-picker-close'),
    type: (value: string) => {
      input().value = value
      input().dispatchEvent(new Event('input', { bubbles: true }))
    },
    enter: () =>
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    dispose,
  }
}

test('标题行带关闭按钮；本会话的画布在前，其余画布按修改时间排在本工作区；每行显示名称、目录、修改时间，已打开的画布带标记', async () => {
  store.openCanvasTab('board.canvas.json', 'board')
  const view = await mount()
  await until(() => view.lines().length === 6)
  expect(view.host.querySelector('.canvas-entry-picker-head h2')?.textContent).toBe('无限画布')
  expect(view.lines()).toEqual([
    '新建画布',
    '# 本会话',
    '第1集 | 分镜 |  | 25-3-3',
    '# 本工作区',
    '海报 |  |  | 25-3-4',
    'board |  | 已打开 | 25-3-2',
  ])
  view.closeButton()!.click()
  expect(view.closed()).toBe(1)
  store.closePanelTab('canvas-board.canvas.json')
  view.dispose()
})

test('打开时不聚焦搜索框', async () => {
  const view = await mount()
  await until(() => view.row('海报') !== undefined)
  expect(document.activeElement).not.toBe(view.host.querySelector('.canvas-entry-picker > input'))
  view.dispose()
})

test('列表读取中显示占位条，读取完成后占位条消失、显示画布', async () => {
  let release = () => {}
  listGate = new Promise((resolve) => {
    release = resolve
  })
  const view = await mount()
  const skeleton = () => view.host.querySelector('.canvas-entry-picker-list > .skeleton')
  await until(() => skeleton() !== null)
  expect(view.row('海报')).toBeUndefined()
  release()
  listGate = null
  await until(() => view.row('海报') !== undefined)
  expect(skeleton()).toBeNull()
  view.dispose()
})

test('输入时按名称筛选；点击已有画布：关闭面板并在右侧打开该画布', async () => {
  const view = await mount()
  await until(() => view.row('海报') !== undefined)
  view.type('海报')
  expect(view.lines()).toEqual(['新建「海报」', '# 本工作区', '海报 |  |  | 25-3-4'])
  view.row('海报')!.click()
  expect(view.closed()).toBe(1)
  expect(store.activePanelTab()).toBe('canvas-海报.canvas.json')
  view.dispose()
})

test('Enter：有匹配时打开第一个匹配的画布，没有匹配时以输入的名称新建', async () => {
  const view = await mount()
  await until(() => view.row('第1集') !== undefined)
  view.type('第1')
  view.enter()
  expect(view.closed()).toBe(1)
  expect(store.activePanelTab()).toBe('canvas-分镜/第1集.canvas.json')
  expect(created).toEqual([])

  view.type('分镜草稿')
  view.enter()
  await until(() => view.closed() === 2)
  expect(created).toEqual([{ path: '分镜草稿.canvas.json' }])
  view.dispose()
})

test('新建：未输入时由服务端按时间命名，新建后打开该画布；失败时显示原因且面板保留', async () => {
  const view = await mount()
  view.newButton().click()
  await until(() => view.closed() === 1)
  expect(created).toEqual([{}])
  expect(store.activePanelTab()).toBe('canvas-分镜.canvas.json')

  createRefusal = new Error('分镜.canvas.json 已存在')
  view.type('分镜')
  view.newButton().click()
  await until(() => view.host.querySelector('.canvas-entry-picker-error') !== null)
  expect(view.host.querySelector('.canvas-entry-picker-error')?.textContent).toContain('已存在')
  expect(view.closed()).toBe(1)
  view.dispose()
})

test('窄屏顶栏带返回按钮，点击即关闭画布检索界面', async () => {
  const view = await mount()
  const back = view.host.querySelector<HTMLButtonElement>('.canvas-entry-picker-back')
  expect(back?.getAttribute('aria-label')).toBe('返回')
  back!.click()
  expect(view.closed()).toBe(1)
  view.dispose()
})
