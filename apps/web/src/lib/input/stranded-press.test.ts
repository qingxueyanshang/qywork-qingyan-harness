/**
 * 覆盖范围：`stranded-press.ts` 的判定（哪些移动是被报告为移动的按下）与补发的次数。
 * 原始失败形状：移动窗口之后 WebKitGTK 把下一次左键按下报告为 `button` 0、`buttons` 1 的 `pointermove`，
 * 依赖 `pointerdown` 的控件遗漏这次按下；补发之后若再次移动窗口，下一次按下同样如此。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let mod: typeof import('./stranded-press.ts')
let uninstall: () => void = () => {}

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  mod = await import('./stranded-press.ts')
})

afterEach(() => {
  uninstall()
  uninstall = () => {}
  document.body.replaceChildren()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function move(init: PointerEventInit): PointerEvent {
  return new PointerEvent('pointermove', {
    bubbles: true,
    cancelable: true,
    pointerType: 'mouse',
    ...init,
  })
}

/** 安装补发，返回一个记录收到的 pointerdown / pointermove 的元素。 */
function target(): { el: HTMLElement; seen: string[] } {
  uninstall = mod.installStrandedPressFix(window)
  const el = document.createElement('div')
  document.body.append(el)
  const seen: string[] = []
  el.addEventListener('pointerdown', (e) => seen.push(`down ${e.clientX}`))
  el.addEventListener('pointermove', (e) => seen.push(`move ${e.clientX}`))
  return { el, seen }
}

test('被报告为移动的左键按下换成同一位置的 pointerdown', () => {
  const down = mod.strandedPressAsPointerDown(
    move({ button: 0, buttons: 1, clientX: 40, clientY: 70, screenX: 140, shiftKey: true }),
  )
  expect(down?.type).toBe('pointerdown')
  expect([down?.button, down?.buttons, down?.clientX, down?.clientY, down?.screenX]).toEqual([
    0, 1, 40, 70, 140,
  ])
  expect(down?.shiftKey).toBe(true)
  expect(down?.bubbles).toBe(true)
})

test('普通移动、按住拖动、组合按键与触屏、手写笔不处理', () => {
  for (const init of [
    { button: -1, buttons: 0 },
    { button: -1, buttons: 1 },
    { button: 0, buttons: 3 },
    { button: 2, buttons: 3 },
    { button: 0, buttons: 1, pointerType: 'touch' },
    { button: 0, buttons: 1, pointerType: 'pen' },
  ]) {
    expect(mod.strandedPressAsPointerDown(move(init))).toBeNull()
  }
})

test('补发 pointerdown，这次移动不再传播，之后的拖动照常派发', () => {
  const { el, seen } = target()
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 12 }))
  el.dispatchEvent(move({ button: -1, buttons: 1, clientX: 14 }))
  expect(seen).toEqual(['down 12', 'move 14'])
})

test('每次按下只补发一次，松开、取消与窗口失去焦点之后重新计数', () => {
  const { el, seen } = target()
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 1 }))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 2 }))
  el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 3 }))
  el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'mouse' }))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 4 }))
  window.dispatchEvent(new Event('blur'))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 5 }))
  expect(seen).toEqual(['down 1', 'move 2', 'down 3', 'down 4', 'down 5'])
})

test('真实的按下之后再次丢失松开时仍补发；元素失去焦点不重新计数', () => {
  const { el, seen } = target()
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 1 }))
  el.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', clientX: 9 }),
  )
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 2 }))
  el.dispatchEvent(new Event('blur'))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 3 }))
  expect(seen).toEqual(['down 1', 'down 9', 'down 2', 'move 3'])
})

test('补发的按下又被窗口管理器接管时，悬停之后的下一次按下仍补发', () => {
  // 宠物连续拖动两次：第二次按下已补发并开始移动窗口，松开再次由窗口管理器接收，没有 pointerup。
  const { el, seen } = target()
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 1 }))
  el.dispatchEvent(move({ button: -1, buttons: 1, clientX: 2 }))
  el.dispatchEvent(move({ button: -1, buttons: 0, clientX: 3 }))
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 4 }))
  expect(seen).toEqual(['down 1', 'move 2', 'move 3', 'down 4'])
})

test('卸载之后不再补发', () => {
  const { el, seen } = target()
  uninstall()
  uninstall = () => {}
  el.dispatchEvent(move({ button: 0, buttons: 1, clientX: 1 }))
  expect(seen).toEqual(['move 1'])
})
