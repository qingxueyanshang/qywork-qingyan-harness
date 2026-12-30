/** 覆盖 AppPet、PetFigure、app-pet-layout 与安卓打开远程项目时的任务推导。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  FakeSocket,
  HOME,
  installPage,
  json,
  PHONE,
  requests,
  respond,
  uninstallPage,
} from '../../lib/devices/page.test-helper.ts'

let store: typeof import('../../lib/store/index.ts')
let selected: import('@qywork/core').PetEntry | null = null
const id = 'cv_remote'
const remoteTime = Date.now() - 90_000
beforeAll(async () => {
  installPage(`${HOME}/?android=1#t=lab`, {
    session: { 'qywork.target': { deviceId: 'tablet', name: '平板', platform: 'android' } },
  })
  respond(({ path }) => {
    if (path === '/api/personalization/pet') return json(selected)
    if (path.endsWith('/files/rest.png')) return new Response(new Uint8Array([2, 7]))
    if (path === `/api/conversations/${id}`)
      return json({ conversation: { title: '报告', parentConversationId: null }, workspace: null })
    if (path.endsWith('/history'))
      return json({ messages: [{ content: '汇总数据', origin: null }] })
    if (path.endsWith('/runs'))
      return json({
        runs: [
          {
            status: 'done',
            stopReason: 'awaiting_user',
            createdAt: remoteTime,
            finishedAt: remoteTime,
          },
        ],
      })
  })
  store = await import('../../lib/store/index.ts')
  store.client.bind({ base: PHONE, origin: 'mobile', token: 'remote' })
  store.client.connect()
  const socket = FakeSocket.all[0]!
  socket.start()
  socket.deliver({
    type: 'hello.ok',
    streamId: 'mobile',
    serverTime: remoteTime,
    capabilities: capabilitiesFor('android'),
    busyConversations: [],
    currentSeq: 0,
    resync: false,
    panelTabs: [],
  })
})
afterAll(async () => {
  store.client.close()
  await uninstallPage()
})

function pointer(el: Element, type: string, x: number, y: number) {
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 2,
      button: 0,
      bubbles: true,
      cancelable: true,
      pointerType: 'touch',
      clientX: x,
      clientY: y,
    }),
  )
}

async function mount() {
  const { render } = await import('solid-js/web')
  const { AppPet } = await import('./AppPet.tsx')
  const main = document.createElement('main')
  document.body.append(main)
  const dispose = render(
    () => (
      <>
        <div>
          <form id="conversation-composer" />
        </div>
        <AppPet />
      </>
    ),
    main,
  )
  return {
    main,
    pet: main.querySelector('.petw-pet')!,
    close: () => {
      dispose()
      main.remove()
    },
  }
}

test('安卓显示内置宠物，任务角标与提醒使用当前设备和握手时钟，不访问宠物库', async () => {
  expect(store.inAppPet).toBe(true)
  expect(store.petPrefs().place).toBe('app')
  const stop = store.observePet()
  const { main, pet, close } = await mount()
  try {
    const { setPetApply } = await import('../../lib/store/appearance/pet.ts')
    setPetApply({ id: 'unavailable', seq: 1 })
    expect(store.petPrefs().pack).toBeNull()
    expect(main.querySelector('img')?.getAttribute('src')).toStartWith('data:image/svg+xml')
    store.setState('busyConversations', [id])
    await until(() => store.petEntries()[0]?.title === '汇总数据', '收到远程会话')
    expect(main.querySelector('.petw-badge')?.textContent).toBe('1')
    pointer(pet, 'pointerdown', 50, 50)
    pointer(pet, 'pointerup', 50, 50)
    expect(main.querySelector('.petw-row-main')?.textContent).toContain('汇总数据')
    main.querySelector<HTMLButtonElement>('.petw-stop')!.click()
    expect(FakeSocket.all[0]?.sent.at(-1)).toMatchObject({
      type: 'conversation.interrupt',
      conversationId: id,
    })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    store.setState('busyConversations', [])
    await until(() => !!main.querySelector('.petw-bubble-state.awaiting_user'), '待回复提醒')
    expect(main.querySelector('.petw-badge')).toBeNull()
    expect(main.querySelector('.petw-bubble')?.textContent).toContain('汇总数据')
    expect(requests.some((r) => r.path.startsWith('/api/pets'))).toBe(false)
    expect(
      requests.filter((r) => r.path.startsWith('/api/conversations/')).map((r) => r.origin),
    ).toEqual([PHONE, PHONE, PHONE])
    store.setPetPrefs({ place: 'hidden' })
    const n = requests.length
    store.setState('busyConversations', ['cv_hidden'])
    store.setState('busyConversations', [])
    expect(requests.length).toBe(n)
  } finally {
    stop()
    close()
    store.setPetPrefs({ place: 'app' })
    const { dropResult } = await import('../../lib/store/appearance/pet.ts')
    dropResult(id)
  }
})

test('应用内显示执行设备选中的宠物和停靠帧，切回内置宠物不改写查看端的选择', async () => {
  const { setPetsChange } = await import('../../lib/store/appearance/pet.ts')
  const anim = { frames: ['idle.png'], fps: 1 }
  selected = {
    id: 'whale',
    updatedAt: 42,
    pack: {
      name: '蓝鲸',
      size: 108,
      states: {
        idle: anim,
        desktop: anim,
        working: anim,
        done: anim,
        failed: anim,
        perch: { frames: ['rest.png'], fps: 1 },
      },
    },
  }
  const stop = store.observePet()
  const { main, close } = await mount()
  try {
    await until(() => store.petPack()?.id === 'whale', '读取设备选择')
    const src = () => main.querySelector('img')?.getAttribute('src')
    await until(() => !!src()?.startsWith('blob:'), '停靠帧已加载')
    expect(requests.filter((r) => r.path.endsWith('/files/rest.png'))).toMatchObject([
      { origin: PHONE, path: '/api/personalization/pet/whale/files/rest.png', method: 'GET' },
    ])
    expect(main.querySelector<HTMLElement>('.petw-dock')!.style.width).toBe('136px')
    const reads = requests.filter((r) => r.path === '/api/personalization/pet')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((r) => r.method === 'GET' && r.origin === PHONE)).toBe(true)
    expect(localStorage.getItem('qywork.pet')).not.toContain('whale')
    selected = null
    setPetsChange({ id: 'whale', removed: false, seq: 2 })
    await until(() => store.petPack() === null, '设备已切回内置宠物')
    expect(src()).toStartWith('data:image/svg+xml')
  } finally {
    stop()
    close()
  }
})

test('屏幕坐标恒为零时仍按页面坐标拖动，取消不改动位置，返回输入框后重新停靠', async () => {
  const { readPetPoint, savePetPoint } = await import('./app-pet-layout.ts')
  const { main, pet, close } = await mount()
  const vp = new EventTarget()
  const descriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  const media = window.matchMedia
  let mobile = true
  window.matchMedia = (query) =>
    ({ ...media.call(window, query), matches: mobile }) as MediaQueryList
  try {
    const layer = main.querySelector<HTMLElement>('.petw-layer')!
    layer.getBoundingClientRect = () => new DOMRect(0, 36, 390, 684)
    main.querySelector('form')!.getBoundingClientRect = () => new DOMRect(12, 600, 366, 100)
    const layout = await import('./app-pet-layout.ts')
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: Object.assign(vp, { offsetTop: 0, height: 720 }),
    })
    const { createRoot } = await import('solid-js')
    const { bounds, dispose } = createRoot((dispose) => ({
      bounds: layout.appPetLayout(
        () => layer,
        () => 92,
        () => 0,
      ),
      dispose,
    }))
    try {
      const dock = bounds.locate(null)
      expect(dock.y + 78).toBe(564)
      const p = bounds.drop(bounds.move(87, 172))!
      expect(bounds.locate(p)).toEqual({ x: 87, y: 136 })
      expect(bounds.drop(dock)).toBeNull()
      const near = { x: dock.x - 29, y: dock.y - 14 }
      expect(bounds.locate(bounds.drop(near))).toEqual(near)
      const menu = bounds.popup({ x: 0, y: 0 }, 244, 190)
      expect(menu.x).toBe(12)
      expect(menu.width).toBe(335)
      expect(menu.y).toBeGreaterThan(78)
      for (const w of [320, 430, 812]) {
        layer.getBoundingClientRect = () => new DOMRect(0, 36, w, 684)
        vp.dispatchEvent(new Event('resize'))
        const box = bounds.popup(bounds.locate({ x: 1, y: 0 }), 244, 250)
        expect(box.x + box.width).toBeLessThanOrEqual(w - 12)
        expect(box.width).toBe(Math.min(420, Math.round(w * 0.86)))
      }
      mobile = false
      vp.dispatchEvent(new Event('resize'))
      expect(bounds.popup(dock, 244, 34).width).toBe(244)
      Object.assign(vp, { height: 330 })
      vp.dispatchEvent(new Event('resize'))
      expect(bounds.locate(null).y + 78).toBe(294)
      savePetPoint(p)
      pointer(pet, 'pointerdown', 95, 180)
      pointer(pet, 'pointermove', 45, 60)
      expect(main.querySelector('.petw-dock.dragging')).not.toBeNull()
      pointer(pet, 'pointercancel', 45, 60)
      expect(readPetPoint()).toEqual(p)
      expect(main.querySelector('.petw-dock.dragging')).toBeNull()
      for (const interrupt of [
        () => window.dispatchEvent(new Event('blur')),
        () => document.dispatchEvent(new Event('visibilitychange')),
      ]) {
        pointer(pet, 'pointerdown', 95, 180)
        pointer(pet, 'pointermove', 42, 60)
        interrupt()
        expect(main.querySelector('.petw-dock.dragging')).toBeNull()
        pointer(pet, 'pointerdown', 60, 80)
        pointer(pet, 'pointermove', 120, 145)
        expect(main.querySelector('.petw-dock.dragging')).not.toBeNull()
        pointer(pet, 'pointercancel', 120, 145)
        expect(readPetPoint()).toEqual(p)
      }
      savePetPoint(bounds.drop(bounds.locate(null)))
      expect(readPetPoint()).toBeNull()
    } finally {
      dispose()
    }
  } finally {
    window.matchMedia = media
    if (descriptor) Object.defineProperty(window, 'visualViewport', descriptor)
    else Reflect.deleteProperty(window, 'visualViewport')
    savePetPoint(null)
    close()
  }
})
