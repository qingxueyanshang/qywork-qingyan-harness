/** 本机 Python 页签只使用当前项目的服务，按行提交，关闭后不能接收旧输出。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'
import {
  capabilitiesFor,
  HOME,
  installPage,
  json,
  requests,
  respond,
  uninstallPage,
} from '../lib/devices/page.test-helper.ts'

beforeAll(() => installPage(`${HOME}/?android=1#t=home`))
afterAll(uninstallPage)

test('安卓终端等待独立能力，回传输入、输出、结束和重开，不沿用旧编号', async () => {
  const { render, delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'submit'])
  const store = await import('../lib/store/index.ts')
  const { hasPythonTerminal, PythonTerminal } = await import('./PythonTerminal.tsx')
  store.setWorkspace({ id: 'ws_term', name: '项目', root: '/project' })
  expect(hasPythonTerminal()).toBe(false)
  const caps = capabilitiesFor('android')
  Object.assign(caps.features!, { mobilePython: true })
  store.setState('capabilities', caps)
  expect(hasPythonTerminal()).toBe(true)
  const input = '/api/python/terminal/input'
  const frames: ReadableStreamDefaultController<Uint8Array>[] = []
  const frame = (obj: object) =>
    frames.at(-1)!.enqueue(new TextEncoder().encode(`${JSON.stringify(obj)}\n`))
  respond((r) => {
    if (r.path === input) return json({ ok: true })
    if (r.path === '/api/python/terminal')
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            frames.push(c)
            frame({ id: `s${frames.length}` })
            frame({ channel: 'stderr', text: '>>> ' })
          },
        }),
      )
  })
  const el = document.createElement('div')
  document.body.append(el)
  store.openPanelTab('terminal')
  const id = store.activePanelTab()!
  const dispose = render(() => <PythonTerminal id={id} />, el)
  const submit = (value: string) => {
    el.querySelector('input')!.value = value
    el.querySelector('form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    )
  }
  const button = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent === label)
  const sent = () => requests.filter((r) => r.path === input)
  try {
    await until(() => !!el.querySelector('input'), '交互解释器已打开')
    submit('a=8')
    await until(() => sent().length === 1 && !button('发送')!.disabled, '输入已被接收')
    expect(sent()[0]).toMatchObject({
      origin: HOME,
      ws: 'ws_term',
      auth: 'Bearer home',
      body: { id: 's1', action: 'write', text: 'a=8\n' },
    })
    frame({ channel: 'stdout', text: '<b>正文</b>\n' })
    await until(
      () => !!el.querySelector('pre')?.textContent?.includes('<b>正文</b>'),
      '以纯文本表示输出',
    )
    expect(el.querySelector('b')).toBeNull()
    button('结束输入')!.click()
    await until(() => sent().length === 2, '关闭输入')
    expect(el.querySelector('input')!.disabled).toBe(true)
    expect(button('发送')!.disabled).toBe(true)
    expect(sent()[1]?.body).toEqual({ action: 'end', id: 's1' })
    frame({ exitCode: 0 })
    frames[0]!.close()
    await until(() => !!button('重开'), '退出后可以重开')
    expect(el.textContent).toContain('退出码 0')
    button('重开')!.click()
    await until(() => !!el.querySelector('input'), '第二次打开')
    expect(el.textContent).not.toContain('正文')
    button('停止')!.click()
    await until(() => sent().length === 3, '停止本次解释器')
    expect(sent()[2]?.body).toEqual({ action: 'stop', id: 's2' })
    store.closePanelTab(id)
    frame({ channel: 'stdout', text: '过期' })
    frames[1]!.close()
    await until(() => !el.querySelector('input'), '旧输入已移除')
    expect(el.textContent).not.toContain('过期')
  } finally {
    store.closePanelTab(id)
    dispose()
    el.remove()
  }
})

test('安卓新开预览仅在本机自检通过后显示 Python 终端入口', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { default: SidePanel } = await import('./SidePanel.tsx')
  const caps = capabilitiesFor('android')
  store.setState('capabilities', caps)
  store.setWorkspace({ id: 'ws_menu', name: '项目', root: '/project' })
  store.setSidePanel('files')
  respond(() => json({ nodes: [] }))
  const host = document.createElement('div')
  document.body.append(host)
  const unmount = render(() => <SidePanel />, host)
  try {
    host.querySelector<HTMLButtonElement>('[aria-label="新开预览"]')!.click()
    await until(() => !!host.querySelector('.board-label'), '打开新开预览')
    const labels = () => [...host.querySelectorAll('.board-label')].map((el) => el.textContent)
    expect(labels()).not.toContain('Python 终端')
    store.setState('capabilities', { ...caps, features: { ...caps.features!, mobilePython: true } })
    expect(labels()).toContain('Python 终端')
    expect(labels()).not.toContain('终端')
    respond((r) =>
      r.path === '/api/python/terminal'
        ? new Response(
            '{"id":"fromMenu"}\n{"channel":"stdout","text":"Python 已启动"}\n{"exitCode":0}\n',
          )
        : json({ nodes: [] }),
    )
    const button = [...host.querySelectorAll('.board-label')]
      .find((el) => el.textContent === 'Python 终端')!
      .closest('button')!
    button.click()
    await until(
      () => !!host.querySelector('.terminal-panel pre')?.textContent?.includes('Python 已启动'),
      '菜单进入隔离 Python',
    )
    expect(requests.at(-1)?.ws).toBe('ws_menu')
    store.closePanelTab(store.activePanelTab()!)
  } finally {
    unmount()
    host.remove()
  }
})

test('收起面板再切换项目也会断开旧终端', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { PythonTerminal } = await import('./PythonTerminal.tsx')
  const previous = globalThis.fetch
  let connection: AbortSignal | undefined
  globalThis.fetch = Object.assign(
    async (_: string, init?: RequestInit) => {
      connection = init?.signal ?? undefined
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"id":"third"}\n'))
          },
        }),
      )
    },
    { preconnect: previous.preconnect },
  ) as typeof fetch
  store.openPanelTab('terminal')
  const id = store.activePanelTab()!
  const el = document.createElement('div')
  const dispose = render(() => <PythonTerminal id={id} />, el)
  try {
    await until(() => !!el.querySelector('input'), '第三次打开')
    dispose()
    expect(connection?.aborted).toBe(false)
    store.setWorkspace({ id: 'ws_other', name: '其他项目', root: '/different' })
    expect(connection?.aborted).toBe(true)
  } finally {
    globalThis.fetch = previous
    store.closePanelTab(id)
  }
})
