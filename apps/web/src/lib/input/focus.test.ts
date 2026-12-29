/** 覆盖指针与键盘交替操作时的焦点环（focus.ts、base.css）。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { installFocusNavigation } from './focus.ts'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(() => GlobalRegistrator.unregister())

test('点击后按 Escape 及再次点击不显示细框，键盘导航仍可显示', () => {
  const undo = installFocusNavigation(document)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../../styles/base.css', import.meta.url), 'utf8')
  const host = document.createElement('div')
  host.style.setProperty('--text-secondary', 'gray')
  document.head.append(style)
  document.body.append(host)
  const button = () => host.appendChild(document.createElement('button'))
  const key = (key: string) =>
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  const press = (target: HTMLElement, pointerType: string) => {
    target.dispatchEvent(new PointerEvent('pointerdown', { pointerType, bubbles: true }))
    target.focus()
  }
  try {
    for (const pointer of ['mouse', 'touch', 'pen']) {
      const trigger = button()
      press(trigger, pointer)
      key('Escape')
      expect(getComputedStyle(trigger).outlineStyle).toBe('none')
      key('Tab')
      const next = button()
      next.focus()
      expect(getComputedStyle(next).outlineStyle).toBe('solid')
      press(next, pointer)
      expect(document.activeElement).toBe(next)
      expect(document.documentElement.hasAttribute('data-pointer-focus')).toBe(true)
      key('ArrowDown')
      const item = button()
      item.focus()
      expect(getComputedStyle(item).outlineStyle).toBe('solid')
      const input = host.appendChild(document.createElement('input'))
      press(input, pointer)
      key('ArrowLeft')
      expect(getComputedStyle(input).outlineStyle).toBe('none')
    }
  } finally {
    undo()
    host.remove()
    style.remove()
  }
})
