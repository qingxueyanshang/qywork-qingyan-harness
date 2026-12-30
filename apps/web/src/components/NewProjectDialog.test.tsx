/**
 * 新建 work 弹窗选择本机文件夹：安卓的选择、取消、重选、改用新建与失败，未登记授权的释放，
 * 以及桌面与浏览器的原有行为。
 * 覆盖 `components/NewProjectDialog.tsx`、`devices/folder.ts`，以及手机打开本机项目时的登记请求。
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import { createSignal } from 'solid-js'
import {
  HOME,
  installPage,
  json,
  requests,
  respond,
  type Sent,
  uninstallPage,
} from '../lib/devices/page.test-helper.ts'
import type { WorkspaceInput } from '../lib/store/index.ts'

type Tree = { id: string; name: string }

const PHOTOS: Tree = { id: 'a'.repeat(64), name: '旅行照片' }
const NOTES: Tree = { id: 'b'.repeat(64), name: '读书笔记' }
const globals = globalThis as Record<string, unknown>

let host: HTMLElement
let dispose = () => {}
let picks = 0
let pickTree: () => Promise<Tree | null>
let created: WorkspaceInput[] = []
let onCreate: (input: WorkspaceInput) => Promise<void>
let setOpen: (open: boolean) => void

const find = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
const click = (text: string) => find(text)!.click()
const nameInput = () => host.querySelector<HTMLInputElement>('.new-project input')!
const typeName = (value: string) => {
  nameInput().value = value
  nameInput().dispatchEvent(new Event('input', { bubbles: true }))
}
const folder = () => host.querySelector('.np-path')?.textContent ?? null
const failure = () => host.querySelector('.np-error')?.textContent

const isRelease = (r: Sent) => r.path === '/api/workspaces' && r.method === 'DELETE'
/** 已请求释放的授权，按发出顺序。 */
const released = () => requests.filter(isRelease).map((r) => (r.body as { treeId: string }).treeId)

/** 点击选择按钮并等待系统选择器的结果写入弹窗。 */
async function choose(tree: Tree, by = '选择本机文件夹'): Promise<void> {
  pickTree = async () => tree
  click(by)
  await until(() => folder() === tree.name, `选择「${tree.name}」`)
}

async function mount(canPickFolder: boolean): Promise<void> {
  const { render } = await import('solid-js/web')
  const { NewProjectDialog } = await import('./NewProjectDialog.tsx')
  const [open, set] = createSignal(true)
  setOpen = set
  dispose = render(
    () => (
      <NewProjectDialog
        open={open()}
        canPickFolder={canPickFolder}
        devices={null}
        onCreate={(input) => onCreate(input)}
        onClose={() => set(false)}
      />
    ),
    host,
  )
}

beforeAll(async () => {
  installPage(`${HOME}/`, {
    globals: { __QYWORK__: { token: 'home', base: HOME }, __QYWORK_ANDROID__: true },
  })
  await import('../lib/store/index.ts')
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})
afterAll(uninstallPage)

beforeEach(() => {
  requests.length = 0
  respond((r) => (isRelease(r) ? json({ ok: true }) : undefined))
  picks = 0
  created = []
  onCreate = async (input) => {
    created.push(input)
  }
  globals.__QYWORK_PICK_TREE__ = () => {
    picks++
    return pickTree()
  }
  host = document.createElement('div')
  document.body.append(host)
})
afterEach(async () => {
  dispose()
  // 卸载时发出的释放请求在此完成，不推迟下一项测试的选择。
  await Bun.sleep(0)
  host.remove()
  delete globals.__TAURI_INTERNALS__
})

test('选择文件夹后填入目录名，创建时提交授权标识与名称，不提交路径', async () => {
  await mount(true)
  expect(find('创建项目')?.disabled).toBe(true)
  await choose(PHOTOS)
  expect(nameInput().value).toBe(PHOTOS.name)
  click('创建项目')
  await until(() => host.querySelector('.new-project') === null, '创建后关闭')
  expect(created).toEqual([{ treeId: PHOTOS.id, name: PHOTOS.name }])
})

test('取消系统选择器不是错误：未选择时保持空白，已选择时保留原文件夹', async () => {
  await mount(true)
  pickTree = async () => null
  click('选择本机文件夹')
  await Bun.sleep(0)
  expect([picks, folder(), nameInput().value, failure()]).toEqual([1, null, '', ''])

  await choose(PHOTOS)
  pickTree = async () => null
  click('重新选择')
  await Bun.sleep(0)
  expect([picks, folder(), nameInput().value]).toEqual([3, PHOTOS.name, PHOTOS.name])
  expect(find('创建项目')?.disabled).toBe(false)
})

test('重新选择时更新填入的目录名，不覆盖用户修改的名称', async () => {
  await mount(true)
  await choose(PHOTOS)
  await choose(NOTES, '重新选择')
  expect(nameInput().value).toBe(NOTES.name)
  typeName('我的项目')
  await choose(PHOTOS, '重新选择')
  expect(nameInput().value).toBe('我的项目')
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ treeId: PHOTOS.id, name: '我的项目' }])
})

test('清空名称时使用目录名', async () => {
  await mount(true)
  await choose(PHOTOS)
  typeName('')
  expect(find('创建项目')?.disabled).toBe(false)
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ treeId: PHOTOS.id, name: PHOTOS.name }])
})

test('改用新建：清除所选文件夹与填入的名称，只提交新名称', async () => {
  await mount(true)
  await choose(PHOTOS)
  click('改用新建')
  expect([folder(), nameInput().value, find('创建项目')?.disabled]).toEqual([null, '', true])
  typeName('新项目')
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ name: '新项目' }])
})

test('选择失败：显示原因，保留已选择的文件夹，可以再次选择', async () => {
  await mount(true)
  await choose(PHOTOS)
  pickTree = async () => {
    throw new Error('无法取得文件夹权限')
  }
  click('重新选择')
  await until(() => failure() === '无法取得文件夹权限', '显示失败原因')
  expect(folder()).toBe(PHOTOS.name)
  await choose(NOTES, '重新选择')
  expect(failure()).toBe('')
})

test('选择期间不能创建，重复点击只打开一次选择器', async () => {
  await mount(true)
  typeName('新项目')
  const gate = Promise.withResolvers<Tree | null>()
  pickTree = () => gate.promise
  click('选择本机文件夹')
  click('选择本机文件夹')
  expect([picks, find('创建项目')?.disabled]).toEqual([1, true])
  gate.resolve(PHOTOS)
  await until(() => folder() === PHOTOS.name, '写入所选文件夹')
  expect([nameInput().value, find('创建项目')?.disabled]).toEqual(['新项目', false])
})

test('选择期间关闭并重新打开：上一次的结果不写入新表单', async () => {
  await mount(true)
  const gate = Promise.withResolvers<Tree | null>()
  pickTree = () => gate.promise
  click('选择本机文件夹')
  setOpen(false)
  setOpen(true)
  await choose(NOTES)
  expect(released()).toEqual([])
  gate.resolve(PHOTOS)
  await Bun.sleep(0)
  expect([folder(), nameInput().value]).toEqual([NOTES.name, NOTES.name])
  expect(released()).toEqual([PHOTOS.id])
})

test('创建期间关闭并重新打开：上一次的结果不关闭新表单，也不显示其错误', async () => {
  await mount(true)
  for (const settle of ['resolve', 'reject'] as const) {
    const gate = Promise.withResolvers<void>()
    onCreate = () => gate.promise
    typeName('新项目')
    click('创建项目')
    click('取消')
    setOpen(true)
    if (settle === 'resolve') gate.resolve()
    else gate.reject(new Error('上一次的错误'))
    await Bun.sleep(0)
    expect([host.querySelector('.new-project') !== null, failure()]).toEqual([true, ''])
  }
})

test('更换文件夹、改用新建与取消弹窗时，各释放一次不再使用的授权', async () => {
  await mount(true)
  await choose(PHOTOS)
  expect(released()).toEqual([])
  await choose(NOTES, '重新选择')
  await Bun.sleep(0)
  expect(released()).toEqual([PHOTOS.id])
  click('改用新建')
  expect(released()).toEqual([PHOTOS.id, NOTES.id])
  await choose(PHOTOS)
  click('取消')
  expect(released()).toEqual([PHOTOS.id, NOTES.id, PHOTOS.id])
  expect(requests.filter(isRelease)[0]).toEqual({
    origin: HOME,
    method: 'DELETE',
    path: '/api/workspaces',
    ws: null,
    auth: 'Bearer home',
    body: { treeId: PHOTOS.id },
  })
})

test('重新选择同一文件夹或取消系统选择器时，不释放正在使用的授权', async () => {
  await mount(true)
  await choose(PHOTOS)
  for (const result of [PHOTOS, null]) {
    pickTree = async () => result
    click('重新选择')
    await Bun.sleep(0)
    expect([folder(), released()]).toEqual([PHOTOS.name, []])
  }
  expect(picks).toBe(3)
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ treeId: PHOTOS.id, name: PHOTOS.name }])
})

test('释放完成后才再次打开选择器：重新选择同一文件夹取得的授权不会被收回', async () => {
  await mount(true)
  await choose(PHOTOS)
  const gate = Promise.withResolvers<Response>()
  respond((r) => (isRelease(r) ? gate.promise : undefined))
  click('改用新建')
  click('选择本机文件夹')
  await Bun.sleep(0)
  expect([picks, released()]).toEqual([1, [PHOTOS.id]])
  gate.resolve(json({ ok: true }))
  await until(() => folder() === PHOTOS.name, '再次选择')
  await Bun.sleep(0)
  expect([picks, released()]).toEqual([2, [PHOTOS.id]])
})

test('选择结果返回时弹窗已关闭或已卸载：释放该授权', async () => {
  for (const leave of [() => setOpen(false), () => dispose()]) {
    requests.length = 0
    await mount(true)
    const gate = Promise.withResolvers<Tree | null>()
    pickTree = () => gate.promise
    click('选择本机文件夹')
    leave()
    gate.resolve(PHOTOS)
    await until(() => released().length > 0, '释放授权')
    expect(released()).toEqual([PHOTOS.id])
    dispose()
  }
})

test('登记期间关闭弹窗：登记结束前不释放，失败后释放', async () => {
  await mount(true)
  await choose(PHOTOS)
  const gate = Promise.withResolvers<void>()
  onCreate = () => gate.promise
  click('创建项目')
  click('取消')
  await Bun.sleep(0)
  expect(released()).toEqual([])
  gate.reject(new Error('没有此文件夹的读写权限'))
  await until(() => released().length > 0, '释放授权')
  expect(released()).toEqual([PHOTOS.id])
})

test('登记失败后重新打开弹窗并选择同一文件夹：上一次的失败不释放该授权', async () => {
  await mount(true)
  await choose(PHOTOS)
  const gate = Promise.withResolvers<void>()
  onCreate = () => gate.promise
  click('创建项目')
  click('取消')
  setOpen(true)
  await choose(PHOTOS)
  gate.reject(new Error('没有此文件夹的读写权限'))
  await Bun.sleep(0)
  expect([folder(), failure(), released()]).toEqual([PHOTOS.name, '', []])
})

test('释放失败不影响弹窗，下一次更换时再次释放', async () => {
  await mount(true)
  await choose(PHOTOS)
  respond((r) => (isRelease(r) ? json({ error: '未能释放文件夹授权' }, 503) : undefined))
  click('改用新建')
  await Bun.sleep(0)
  expect([released(), failure()]).toEqual([[PHOTOS.id], ''])
  respond((r) => (isRelease(r) ? json({ ok: true }) : undefined))
  await choose(NOTES)
  await Bun.sleep(0)
  expect([folder(), released()]).toEqual([NOTES.name, [PHOTOS.id, PHOTOS.id]])
})

test('手机打开本机项目时，侧栏新建项目直接在本机登记并切换', async () => {
  const store = await import('../lib/store/index.ts')
  const { Sidebar } = await import('./Sidebar.tsx')
  const { render } = await import('solid-js/web')
  const workspace = { id: 'ws_tree', name: PHOTOS.name, rootPath: `/data/trees/${PHOTOS.id}` }
  respond((r) => {
    if (r.path !== '/api/workspaces') return undefined
    return r.method === 'GET'
      ? json({ workspaces: [] })
      : json({ workspace, conversations: [{ id: 'conv_tree', title: '', updatedAt: 1 }], seq: 1 })
  })
  requests.length = 0
  dispose = render(() => <Sidebar />, host)
  click('新建 work')
  await choose(PHOTOS)
  click('创建项目')
  await until(() => store.workspace()?.id === workspace.id, '切换到新项目')
  const posts = requests.filter((r) => r.path === '/api/workspaces' && r.method === 'POST')
  expect(posts.map((r) => [r.origin, r.body])).toEqual([
    [HOME, { treeId: PHOTOS.id, name: PHOTOS.name }],
  ])
  await until(() => host.querySelector('.new-project') === null, '创建后关闭')
  await Bun.sleep(0)
  expect(released()).toEqual([])
})

test('桌面端：显示完整路径，名称留空时只提交路径，不增加「重新选择」', async () => {
  delete globals.__QYWORK_PICK_TREE__
  globals.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    transformCallback: () => 0,
    invoke: async (cmd: string) => (cmd === 'pick_workspace' ? 'D:\\资料\\论文' : undefined),
  }
  const { canPickFolder } = await import('../lib/devices/folder.ts')
  expect(canPickFolder()).toBe(true)
  await mount(true)
  click('选择本机文件夹')
  await until(() => folder() === 'D:\\资料\\论文', '显示所选路径')
  expect([nameInput().value, find('重新选择')]).toEqual(['', undefined])
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ path: 'D:\\资料\\论文' }])
  expect(released()).toEqual([])
})

test('没有系统选择器的页面不显示选择按钮，仍可按名称新建', async () => {
  delete globals.__QYWORK_PICK_TREE__
  const { canPickFolder } = await import('../lib/devices/folder.ts')
  expect(canPickFolder()).toBe(false)
  await mount(false)
  expect(find('选择本机文件夹')).toBeUndefined()
  typeName('新项目')
  click('创建项目')
  await until(() => created.length === 1, '创建')
  expect(created).toEqual([{ name: '新项目' }])
})
