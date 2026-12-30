/** 覆盖安卓连接电脑时通用设置的宠物选择、事件刷新、重连与本端偏好隔离。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  FakeSocket,
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from '../../lib/devices/page.test-helper.ts'

const pc = 'https://pc.example.com'
const path = '/api/personalization/pet'
const whale = { id: 'whale', name: '蓝鲸' }
const cat = { id: 'cat', name: '小猫' }
const local = { place: 'hidden', pack: 'local' }
const choice = (pet: typeof whale | null) =>
  pet && { id: pet.id, pack: { name: pet.name }, updatedAt: 1 }

beforeAll(() => {
  installPage(`${HOME}/?android=1#t=home`, {
    session: {
      'qywork.target': { deviceId: 'pc', name: '电脑', platform: 'win32' },
      '@pc/qywork.workspace': { id: 'ws_pc', root: '', name: '电脑项目' },
    },
  })
  localStorage.setItem('qywork.pet', JSON.stringify(local))
})
afterAll(uninstallPage)

test('通用设置在关闭显示时也能切换电脑宠物，失败回滚，重连和其他端的修改同步更新', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { SettingsDialog } = await import('./SettingsDialog.tsx')
  let current: typeof whale | null = whale
  let pets = [whale, cat]
  const denied = Promise.withResolvers<Response>()
  let deny = false
  let listFailed = false
  respond((r) => {
    if (r.path === '/api/cloud/devices/pc/open') return json({ url: `${pc}/#t=pc-token` })
    if (r.path === '/api/host/environment') return json({ environment: [] })
    if (r.path === '/api/config')
      return json({ config: { providers: {} }, version: 'test', notices: [], problems: [] })
    if (r.path === `${path}/options`)
      return listFailed ? json({ error: '无法读取宠物列表' }, 500) : json({ pets })
    if (r.path !== path) return
    if (r.method === 'PUT') {
      if (deny) return denied.promise
      const id = (r.body as { id: string | null }).id
      current = pets.find((p) => p.id === id) ?? null
    }
    return json(choice(current))
  })
  const { connectWorkspace } = await import('../../lib/store/devices.ts')
  const stop = store.observePet()
  connectWorkspace()
  await until(() => FakeSocket.all.length === 1, '连接电脑')
  const socket = FakeSocket.all[0]!
  socket.start()
  socket.deliver({
    type: 'hello.ok',
    streamId: 'pc',
    serverTime: Date.now(),
    currentSeq: 0,
    resync: false,
    busyConversations: [],
    panelTabs: [],
    capabilities: capabilitiesFor('win32'),
  })
  const sent = () => requests.filter((r) => r.path.startsWith(path))
  expect(sent()).toEqual([])
  store.openSettings('general')
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <SettingsDialog />, root)
  const trigger = () => root.querySelector<HTMLButtonElement>('[aria-label="宠物皮肤"]')!
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('[data-pet-option]')]
  const error = () => root.querySelector('.settings-error')?.textContent
  const changed = (seq: number, removed = false) =>
    socket.deliver({ seq, event: { type: 'pets.changed', id: 'whale', removed } })
  try {
    await until(() => trigger()?.textContent === '蓝鲸', '恢复电脑的当前选择')
    const toggle = root.querySelector<HTMLInputElement>('[aria-label="应用内宠物"]')!
    expect(toggle.checked).toBe(false)
    expect(root.querySelectorAll('.pet-pick')).toHaveLength(1)
    trigger().click()
    await until(() => options().length === 3, '列出电脑已导入的宠物')
    expect(options().map((b) => b.textContent)).toEqual(['团子', '蓝鲸', '小猫'])
    expect(options()[1]?.getAttribute('aria-checked')).toBe('true')
    expect(document.querySelectorAll('.pet-option-remove')).toHaveLength(0)
    options()[2]!.click()
    await until(() => store.petPack()?.id === 'cat', '应用小猫')
    expect(trigger().textContent).toBe('小猫')
    expect(options()).toHaveLength(0)
    expect(toggle.checked).toBe(false)
    expect(current).toEqual(cat)
    deny = true
    trigger().click()
    options()[1]!.click()
    pets = [cat]
    changed(1, true)
    denied.resolve(json({ error: '宠物不存在' }, 404))
    await until(() => error() === '宠物不存在', '先收到变更广播时仍显示切换失败原因')
    expect(trigger().textContent).toBe('小猫')
    expect(store.petPack()?.id).toBe('cat')
    deny = false
    trigger().click()
    options()[0]!.click()
    await until(() => store.petPack() === null, '切回内置宠物')
    expect(current).toBeNull()
    expect(trigger().textContent).toBe('团子')
    expect(error()).toBeUndefined()
    listFailed = true
    changed(2)
    await until(() => error() === '无法读取宠物列表', '显示列表读取失败原因')
    listFailed = false
    pets = [whale, cat]
    current = whale
    changed(3)
    await until(() => trigger().textContent === '蓝鲸' && !error(), '同步来自电脑的选择')
    store.setState('connection', 'reconnecting')
    pets = [cat]
    current = cat
    store.setState('connection', 'ready')
    await until(() => trigger().textContent === '小猫', '重新连接后恢复选择')
    trigger().click()
    await until(() => options().length === 2, '重连后刷新宠物列表')
    expect(options()[1]?.textContent).toBe('小猫')
    expect(options()[1]?.getAttribute('aria-checked')).toBe('true')
    trigger().click()
    toggle.click()
    expect(store.petPrefs().place).toBe('app')
    expect(JSON.parse(localStorage.getItem('qywork.pet')!)).toEqual({ ...local, place: 'app' })
    expect(
      sent()
        .filter((r) => r.method === 'PUT')
        .map((r) => r.body),
    ).toEqual([
      { id: 'cat', initialize: false },
      { id: 'whale', initialize: false },
      { id: null, initialize: false },
    ])
    for (const r of sent())
      expect(r).toMatchObject({ origin: pc, ws: 'ws_pc', auth: 'Bearer pc-token' })
    expect(requests.some((r) => r.path.startsWith('/api/pets'))).toBe(false)
  } finally {
    dispose()
    root.remove()
    store.closeSettings()
    stop()
    store.client.close()
  }
})
