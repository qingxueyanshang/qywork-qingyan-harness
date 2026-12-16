/**
 * 覆盖 `styles/app/utility.css` 中窄屏贴底弹窗的水平对齐。
 *
 * 原始失败形状：宽于 400px 的手机上，确认框（宽 400px）贴底显示时贴在左边沿，左右留白不对称。
 * `place-items: end stretch` 对定宽项按左对齐处理，居中的位置须由 `place-items: end center` 给出。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/', width: 430, height: 800 })
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('窄屏贴底弹窗在底部水平居中', () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/utility.css', import.meta.url), 'utf8')
  document.head.append(style)
  const backdrop = document.createElement('div')
  backdrop.className = 'sheet-backdrop'
  document.body.append(backdrop)
  try {
    expect(getComputedStyle(backdrop).placeItems).toBe('end center')
  } finally {
    backdrop.remove()
    style.remove()
  }
})
