/** 覆盖 mobile/page.ts 的实际注入表达式。DOM 夹具不模拟可信输入或真实浏览器布局。 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { BrowserElement } from '@qywork/tools'
import { Window } from 'happy-dom'
import { mobilePageScript, type PageInput } from './page.ts'

const fixture = readFileSync(new URL('fixture.html', import.meta.url), 'utf8')
function page() {
  const win = new Window({ url: 'https://example.org/fixture.html' })
  const doc = win.document
  doc.write(fixture)
  const run = (args: PageInput) => {
    const script = mobilePageScript(args)
    const evaluate = new Function('window', 'document', 'location', `return ${script}`)
    return JSON.parse(evaluate(win, doc, win.location)) as {
      elements?: BrowserElement[]
      x?: number
      y?: number
      errorKind?: string
      executed?: boolean
      private?: boolean
      met?: boolean
      ok?: boolean
    }
  }
  const observe = () => run({ op: 'observe' }).elements!
  return { doc, run, observe }
}

test('同文档查询保留编号；替换节点、改变控件身份和重建文档后拒绝旧编号', () => {
  const { doc, run, observe } = page()
  const input = doc.querySelector('input')!
  const ref = observe().find((e) => e.tag === 'input')!.ref
  expect(run({ op: 'observe', query: '批号' }).elements?.find((e) => e.tag === 'input')?.ref).toBe(
    ref,
  )
  const fill = { op: 'fill', ref, text: '123' } as const
  expect(run(fill)).toEqual({ ok: true })
  expect(input.value).toBe('123')
  input.id = 'changed'
  expect(run(fill)).toEqual({ errorKind: 'stale_ref', executed: false })
  const next = observe().find((e) => e.tag === 'input')!.ref
  expect(next).not.toBe(ref)
  input.replaceWith(input.cloneNode(true))
  expect(run({ ...fill, ref: next })).toEqual({ errorKind: 'stale_ref', executed: false })
  expect(page().run(fill)).toEqual({ errorKind: 'stale_ref', executed: false })
})

test('实际选择与条件读取共用页面；禁用选项和非法选择器不执行', () => {
  const { run, observe } = page()
  const ref = observe().find((e) => e.tag === 'select')!.ref
  expect(run({ op: 'options', ref, offset: 1 })).toMatchObject({
    total: 3,
    items: [
      { label: '西', value: 'west' },
      { label: '关闭', value: '关闭', disabled: true },
    ],
  })
  expect(run({ op: 'select', ref, text: '西' })).toEqual({ ok: true })
  expect(run({ op: 'wait', selector: '#store', state: 'value', expected: 'west' })).toEqual({
    met: true,
  })
  expect(run({ op: 'select', ref, text: '关闭' })).toEqual({
    errorKind: 'invalid_argument',
    executed: false,
  })
  expect(run({ op: 'wait', selector: '[', state: 'visible' })).toEqual({
    errorKind: 'invalid_argument',
    executed: false,
  })
  expect(run({ op: 'wait', selector: 'output', state: 'text', expected: '未核对' })).toEqual({
    met: true,
  })
})

test('输入文字不作为脚本执行；私密页拒绝观察、选择与条件探测', () => {
  const { doc, run, observe } = page()
  const ref = observe().find((e) => e.tag === 'input')!.ref
  const text = `"); document.title='x'; //`
  expect(run({ op: 'fill', ref, text })).toEqual({ ok: true })
  expect(doc.title).toBe('项目明细')
  expect(JSON.stringify(observe())).not.toContain('document.title')
  for (const field of ['type="password"', 'autocomplete="one-time-code"', 'placeholder="验证码"']) {
    doc.body.innerHTML = `<input ${field} value="secret">`
    expect(run({ op: 'observe' })).toEqual({ private: true })
    expect(run({ op: 'fill', ref, text })).toEqual({ private: true })
    expect(run({ op: 'wait', selector: 'input', state: 'value', expected: 'secret' })).toEqual({
      private: true,
    })
  }
})

test('跨行链接按实际行框定位；明确坐标及遮挡不改选其他位置', () => {
  const { doc, run, observe } = page()
  const link = doc.querySelector('a[download]')!
  const ref = observe().find((e) => e.name === '下载明细')!.ref
  const point = { op: 'point', ref } as const
  const first = { left: 370, top: 40, width: 20, height: 20 }
  const second = { left: 10, top: 60, width: 60, height: 20 }
  Object.assign(link, {
    getBoundingClientRect: () => ({
      left: 10,
      top: 40,
      right: 390,
      bottom: 80,
      width: 380,
      height: 40,
    }),
    getClientRects: () => [first, second],
  })
  Object.assign(doc, {
    elementFromPoint: (x: number, y: number) => (x === 40 && y === 70 ? link : doc.body),
  })
  expect(run(point)).toEqual({ x: 40, y: 70 })
  expect(run({ ...point, point: { x: 190, y: 20 } }).errorKind).toBe('target_blocked')
  Object.assign(doc, { elementFromPoint: () => doc.body })
  expect(run(point).errorKind).toBe('target_blocked')
})

test('文件输入框拒绝错误类型和单选多文件；被遮挡或没有布局的目标不返回可信落点', () => {
  const { run, observe } = page()
  const list = observe()
  const file = list.find((e) => e.inputType === 'file')!.ref
  const button = list.find((e) => e.tag === 'button')!.ref
  expect(run({ op: 'point', ref: button, files: 1 }).errorKind).toBe('invalid_argument')
  expect(run({ op: 'point', ref: file, files: 2 }).errorKind).toBe('invalid_argument')
  expect(run({ op: 'point', ref: button }).errorKind).toBe('target_blocked')
})
