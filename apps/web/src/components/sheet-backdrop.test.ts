/** 覆盖确认框与新建 work 弹窗的定位，按 app.css 的顺序加载基础样式和窄屏规则。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/', width: 430, height: 800 })
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test.each(['confirm-dialog', 'new-project'])('窄屏弹窗相对视口水平与垂直居中：%s', (name) => {
  const style = document.createElement('style')
  style.textContent = ['overlays', 'utility']
    .map((file) => readFileSync(new URL(`../styles/app/${file}.css`, import.meta.url), 'utf8'))
    .join('\n')
  document.head.append(style)
  const backdrop = document.createElement('div')
  backdrop.className = 'sheet-backdrop pass-through'
  const dialog = document.createElement('div')
  dialog.className = name
  backdrop.append(dialog)
  document.body.append(backdrop)
  try {
    const grid = getComputedStyle(backdrop)
    expect(grid.position).toBe('fixed')
    expect(grid.display).toBe('grid')
    expect(grid.placeItems).toBe('center')
    expect(getComputedStyle(dialog).overflowY).toBe('auto')
  } finally {
    backdrop.remove()
    style.remove()
  }
})
