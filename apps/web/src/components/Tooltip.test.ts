/**
 * 覆盖 `Tooltip.tsx` 的约定：悬停文案一律使用 `data-tip`，原生 `title` 只保留在 `iframe` 上作为无障碍名称。
 * 扫描 `apps/web/src` 下全部非测试 `.tsx`，按语法树判定，组件的同名属性（如 `ConfirmDialog` 的 `title`）不计入。
 *
 * 另覆盖提示的上下位置。原始失败形状：内置浏览器地址栏按钮的提示显示在下方，被地址栏下方的原生子视图遮挡，
 * 始终不可见。
 *
 * 另覆盖触屏轻点。原始失败形状：手机上运行停止原因的详情（请求编号、对端原文）只在提示中，触屏不显示提示，无法读取。
 */
import { afterAll, beforeAll, describe, expect, jest, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import ts from 'typescript'

const src = resolve(import.meta.dir, '..')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return sources(path)
    return e.name.endsWith('.tsx') && !e.name.includes('.test.') ? [path] : []
  })
}

function nativeTitles(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hits: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'title') {
      const tag = node.parent.parent.tagName.getText(sf)
      if (/^[a-z]/.test(tag) && tag !== 'iframe') {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        hits.push(`${relative(src, file).replaceAll('\\', '/')}:${line} <${tag}>`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

test('悬停文案使用 data-tip：除 iframe 外，元素上没有原生 title', () => {
  expect(sources(src).flatMap(nativeTitles)).toEqual([])
})

describe('提示的位置', () => {
  beforeAll(() => {
    GlobalRegistrator.register({ url: 'http://localhost/', height: 768 })
  })
  afterAll(async () => {
    await GlobalRegistrator.unregister()
  })

  /** 悬停在一个上沿 y=100、高 20 的按钮上，返回提示的纵坐标。提示高 24，间距 6。 */
  async function tipTop(place: string | undefined): Promise<number> {
    const { render } = await import('solid-js/web')
    const { Tooltip } = await import('./Tooltip.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(Tooltip, host as unknown as HTMLElement)
    const tip = host.querySelector<HTMLElement>('.tooltip')!
    Object.defineProperty(tip, 'offsetWidth', { value: 40 })
    Object.defineProperty(tip, 'offsetHeight', { value: 24 })
    const target = document.createElement('button')
    target.dataset.tip = '后退'
    if (place) target.dataset.tipPlace = place
    target.getBoundingClientRect = () =>
      ({ left: 10, top: 100, right: 30, bottom: 120, width: 20, height: 20 }) as DOMRect
    document.body.append(target)
    jest.useFakeTimers()
    try {
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      jest.advanceTimersByTime(400)
      const y = /translate\([^,]+px, (-?\d+)px\)/.exec(tip.style.transform)?.[1]
      return Number(y)
    } finally {
      jest.useRealTimers()
      dispose()
      host.remove()
      target.remove()
    }
  }

  test('默认显示在下方；带 data-tip-place="above" 时显示在上方', async () => {
    expect(await tipTop(undefined)).toBe(126)
    expect(await tipTop('above')).toBe(70)
  })

  test('持续悬停在等待响应上时，提示随最新进度更新', async () => {
    const { render } = await import('solid-js/web')
    const { Tooltip } = await import('./Tooltip.tsx')
    const host = document.createElement('div')
    const target = document.createElement('span')
    target.textContent = '等待响应…'
    target.dataset.tip = '云端已请求上游，尚未收到响应'
    document.body.append(host, target)
    const dispose = render(Tooltip, host as unknown as HTMLElement)
    const tip = host.querySelector('.tooltip')!
    try {
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      await Bun.sleep(400)
      expect(tip.textContent).toBe(target.dataset.tip)
      target.dataset.tip = '上游已响应，尚未收到模型输出'
      await Bun.sleep(0)
      expect(tip.textContent).toBe(target.dataset.tip)
    } finally {
      dispose()
      host.remove()
      target.remove()
    }
  })

  test('150% 缩放时文件树提示向左避开网页，网页工具栏提示在上方显示', async () => {
    const { render } = await import('solid-js/web')
    const { Tooltip } = await import('./Tooltip.tsx')
    const { placeBrowserView, parkBrowserView } = await import('../lib/browser.ts')
    const host = document.createElement('div')
    const target = document.createElement('button')
    document.body.append(host, target)
    const dispose = render(Tooltip, host as unknown as HTMLElement)
    const tip = host.querySelector<HTMLElement>('.tooltip')!
    Object.defineProperty(tip, 'offsetWidth', { value: 68 })
    Object.defineProperty(tip, 'offsetHeight', { value: 30 })
    const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    Object.defineProperty(window, 'devicePixelRatio', { value: 1.5, configurable: true })
    jest.useFakeTimers()
    try {
      const hover = (x: number, y: number) => {
        target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        target.getBoundingClientRect = () => new DOMRect(x, y, 20, 20)
        target.dataset.tip = '全部折叠'
        target.dispatchEvent(
          new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }),
        )
        jest.advanceTimersByTime(400)
        return tip.style.transform
      }
      placeBrowserView('html', { x: 900, y: 156, width: 600, height: 990 })
      expect(hover(573, 111)).toBe('translate(526px, 137px)')
      expect(hover(730, 78)).toBe('translate(706px, 42px)')
      parkBrowserView('html')
      expect(hover(573, 111)).toBe('translate(549px, 137px)')
    } finally {
      parkBrowserView('html')
      if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio)
      else Reflect.deleteProperty(window, 'devicePixelRatio')
      jest.useRealTimers()
      dispose()
      host.remove()
      target.remove()
    }
  })

  test('长按显示附件提示，松开不保存，后续轻点仍执行保存', async () => {
    const { render } = await import('solid-js/web')
    const { Tooltip, tipOnLongPress } = await import('./Tooltip.tsx')
    const host = document.createElement('div')
    const target = document.createElement('button')
    document.body.append(host, target)
    const dispose = render(Tooltip, host as unknown as HTMLElement)
    const name = '另存为 手机与电脑的附件交付记录.pdf'
    target.dataset.tip = name
    tipOnLongPress(target)
    let saves = 0
    target.onclick = () => saves++
    const touch = (type: string) =>
      target.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerType: 'touch', pointerId: 1 }),
      )
    try {
      jest.useFakeTimers()
      touch('pointerdown')
      jest.advanceTimersByTime(500)
      touch('pointerup')
      host.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: target }))
      target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      target.click()
      expect(host.querySelector('.tooltip.show')?.textContent).toBe(name)
      expect(saves).toBe(0)
      touch('pointerdown')
      touch('pointerup')
      target.click()
      expect(host.querySelector('.tooltip.show')).toBeNull()
      expect(saves).toBe(1)
    } finally {
      jest.useRealTimers()
      dispose()
      host.remove()
      target.remove()
    }
  })

  /** 触屏轻点一个元素，返回提示是否显示。 */
  async function tapShows(tag: string, text: string, tip: string): Promise<boolean> {
    const { render } = await import('solid-js/web')
    const { Tooltip } = await import('./Tooltip.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(Tooltip, host as unknown as HTMLElement)
    const target = document.createElement(tag)
    target.textContent = text
    target.dataset.tip = tip
    document.body.append(target)
    try {
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))
      target.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return host.querySelector('.tooltip')!.classList.contains('show')
    } finally {
      dispose()
      host.remove()
      target.remove()
    }
  }

  test('触屏轻点：详情只在提示中时显示；提示与正文相同、或元素可交互时不显示', async () => {
    expect(
      await tapShows(
        'span',
        '模型服务出错',
        'provider_unavailable：模型服务返回 502，请求编号 r_1',
      ),
    ).toBe(true)
    expect(await tapShows('span', '已完成', '已完成')).toBe(false)
    expect(await tapShows('button', '后退', '后退一页')).toBe(false)
  })
})
