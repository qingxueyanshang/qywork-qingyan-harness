/** 覆盖安卓渲染授权、真实队列、普通会话及团队工具的就绪和撤销。 */
import { expect, test } from 'bun:test'
import { Ports, ToolRegistry } from '@qywork/agent'
import type { ConversationId } from '@qywork/core'
import { RenderPort, registerBuiltinTools, registerToolCatalog } from '@qywork/tools'
import { hostPortsOf } from '../deps.ts'
import { AndroidRenderer } from './android.ts'
import { RenderQueue } from './queue.ts'

test('真实领取与前台窗口同时有效才可渲染，换号后旧端口和未交付页面立即失效', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const previous = globalThis.fetch
  const queue = new RenderQueue(false)
  const renderer = new AndroidRenderer(queue, 'host.sock')
  let key = ''
  let ready = false
  const config = { providers: {}, officeEnabled: true, mediaEnabled: false }
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    globalThis.fetch = (async (input, init) => {
      if (input === 'http://host/render/key') {
        key = String(init?.body)
        return new Response(null, { status: 204 })
      }
      if (input === 'http://host/render/status')
        return new Response(ready ? 'ready' : 'inactive', { status: ready ? 200 : 503 })
      throw new Error('禁止网络请求')
    }) as typeof fetch
    await renderer.identify('one')
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    const url = new URL('http://127.0.0.1/api/render/next')
    const req = new Request(url.href, { headers: { authorization: `Bearer ${key}` } })
    const authorized = (path: string, remote = false, ip = '127.0.0.1') =>
      renderer.accepts(new URL(path, url), req, remote, ip)
    expect(authorized('/api/render/next')).toBe(true)
    expect(authorized('/api/render/next', true)).toBe(false)
    expect(authorized('/api/render/next', false, '10.0.2.2')).toBe(false)
    for (const path of [
      '/api/render/page',
      '/api/fonts/file?name=aa&doc=private',
      '/api/fonts?name=a&name=b',
      '/api/config',
      '/api/files',
      '/stream',
    ])
      expect(authorized(path)).toBe(false)
    expect(renderer.accepts(url, new Request(`${url.href}?token=${key}`), false, '127.0.0.1')).toBe(
      false,
    )
    const signal = new AbortController().signal
    const ports = async () =>
      new Ports(await hostPortsOf({ config, mobileRenderer: renderer }, 'c' as ConversationId, 'w'))
    ready = true
    expect((await ports()).has(RenderPort)).toBe(false)
    ready = false
    const pending = queue.next(signal)
    expect(await renderer.port()).toBeNull()
    ready = true
    const main = await ports()
    for (const member of [true, false]) {
      const tools = new ToolRegistry()
      registerBuiltinTools(tools, main, { member })
      expect(tools.has('view_office')).toBe(true)
      expect(tools.has('export_office_pdf')).toBe(true)
    }
    const catalog = new ToolRegistry()
    registerToolCatalog(catalog, [], { render: true })
    expect(catalog.has('export_office_pdf')).toBe(true)
    const port = main.get(RenderPort)!
    const rendering = port.render('/app/private/temp', 'docx', signal)
    const id = (await pending)!.id
    expect(queue.file(id)).toBe('/app/private/temp')
    expect(await renderer.port()).not.toBeNull()
    config.officeEnabled = false
    expect((await ports()).has(RenderPort)).toBe(false)
    const switching = renderer.identify('two')
    expect(authorized('/api/render/next')).toBe(false)
    expect((await rendering).ok).toBe(false)
    expect(queue.file(id)).toBeNull()
    expect(queue.done(id, null, null, [])).toBe(false)
    await switching
    const waiting = queue.next(signal)
    expect((await port.render('old', 'docx', signal)).ok).toBe(false)
    await renderer.stop()
    expect(await waiting).toBeNull()
    expect(key).toBe('')
    expect(queue.connected()).toBe(false)
  } finally {
    globalThis.fetch = previous
    Object.defineProperty(process, 'platform', platform)
    queue.disconnect()
  }
})
