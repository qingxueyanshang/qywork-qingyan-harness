/** 覆盖 mobile/{port,execution,wire,index,files}.ts。本机协议使用受控回执，文件操作使用磁盘原件。 */
import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { androidFiles } from './files.ts'
import { androidRequest, createAndroidBrowser, createMobileBrowser } from './index.ts'
import type { MobileCommand, MobileRequest } from './wire.ts'

const tabId = 'tab1'
const url = 'https://example.org/'
const info = { tabId, url, title: '明细', controlled: true }
const elements = [{ ref: 'e1', role: 'button', tag: 'button', name: '提交', value: 'secret' }]
async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'browser-mobile-')))
  const transfer = join(home, 'browser-transfer')
  const calls: MobileCommand[] = []
  const state = {
    epoch: 'A',
    isolated: true,
    enabled: true,
    doc: 'd1',
    controlled: true,
    chooser: 'c1',
    queued: null as MobileRequest | null,
    private: false,
    download: 'ok',
    saved: [] as string[],
  }
  const request: MobileRequest = async (cmd, signal) => {
    calls.push(cmd)
    if (state.queued) return state.queued(cmd, signal)
    const ok = (data: unknown) => ({ requestId: cmd.requestId, ok: true, data })
    if (cmd.op === 'ready') return ok({ ready: true, epoch: state.epoch, isolated: state.isolated })
    if (cmd.op === 'tabs')
      return ok({
        tabs:
          cmd.workspaceId === 'w' && cmd.conversationId === 'c'
            ? [
                { ...info, controlled: state.controlled },
                { ...info, tabId: 'tab2' },
              ]
            : [],
      })
    if (cmd.op === 'open' || cmd.op === 'bind') {
      state.controlled = true
      return ok(info)
    }
    if (cmd.op === 'page') {
      if (cmd.documentId && cmd.documentId !== state.doc)
        return { requestId: cmd.requestId, ok: false, errorKind: 'stale_ref', executed: false }
      const result = state.private
        ? { private: true, value: 'secret' }
        : { url, title: '明细', elements, ok: true, x: 18, y: 29, met: true, image: 'secret' }
      return ok({ documentId: state.doc, result })
    }
    if (cmd.op === 'tap') return ok({ chooserId: state.chooser, multiple: true })
    if (cmd.op === 'upload') {
      for (const file of cmd.files)
        state.saved.push(await readFile(join(transfer, file.id), 'utf8'))
      return ok({ count: cmd.files.length })
    }
    if (cmd.op === 'download') {
      if (state.download !== 'missing')
        await writeFile(join(transfer, cmd.downloadId), new Uint8Array([0, 255, 2]), { flag: 'wx' })
      return ok({
        downloadId: state.download === 'stale' ? 'old' : cmd.downloadId,
        bytes: state.download === 'size' ? 2 : 3,
      })
    }
    return ok({})
  }
  const browser = createMobileBrowser(request, androidFiles(home), () => state.enabled)
  const begin = async () => {
    expect(await browser.refresh()).toBe(true)
    const port = browser.portFor('c', 'w')
    port.localFiles(async () => null)
    await port.observe({ tabId })
    return port
  }
  return { browser, calls, home, transfer, state, begin }
}

test('仅隔离宿主就绪时发布能力，并发握手共用探测，切号使旧控制失效', async () => {
  const { browser, calls, state } = await fixture()
  const updates: boolean[] = []
  const off = browser.onChange((cap) => updates.push(cap.connected))
  expect(browser.available()).toBe(false)
  state.isolated = false
  expect(await browser.refresh()).toBe(false)
  state.isolated = true
  const first = browser.refresh()
  expect(browser.refresh()).toBe(first)
  expect(await first).toBe(true)
  expect(calls.length).toBe(2)
  const port = browser.portFor('c', 'w')
  state.enabled = false
  expect(browser.capability().connected).toBe(true)
  await expect(port.open(url)).rejects.toMatchObject({ executed: false })
  state.enabled = true
  state.epoch = 'B'
  await browser.refresh()
  await expect(port.tabs()).rejects.toMatchObject({ executed: false })
  state.queued = async () => ({
    ok: true,
    requestId: 'wrong',
    data: { ready: true, isolated: true, epoch: 'C' },
  })
  expect(await browser.refresh()).toBe(false)
  expect(updates).toEqual([true, false])
  off()
  await browser.stop()
  expect(await browser.refresh()).toBe(false)
})

test('退出立即撤销目录和旧控制，迟到的握手不能恢复旧资料', async () => {
  const { browser, state, begin } = await fixture()
  const port = await begin()
  const changes: boolean[] = []
  browser.onChange((value) => changes.push(value.connected))
  const delayed = Promise.withResolvers<void>()
  state.queued = async (cmd) => {
    if (cmd.op === 'ready') await delayed.promise
    return { ok: true, requestId: cmd.requestId, data: { ready: true, isolated: true, epoch: 'A' } }
  }
  const late = browser.refresh()
  const released = browser.disconnect()
  expect(browser.capability().connected).toBe(false)
  expect(changes).toEqual([false])
  await released
  state.queued = null
  state.epoch = 'B'
  expect(await browser.refresh()).toBe(true)
  const current = browser.portFor('c', 'w')
  delayed.resolve()
  expect(await late).toBe(false)
  await expect(port.tabs()).rejects.toMatchObject({ executed: false })
  expect(await current.tabs()).toHaveLength(2)
  expect(changes).toEqual([false, true])
  await browser.stop()
})

test('页面只接受当前执行者及会话；登录时阻止表单值、画面和后续输入', async () => {
  const { browser, state, begin, calls } = await fixture()
  const port = await begin()
  expect(await port.open(url)).toMatchObject({ tabId })
  expect(JSON.stringify(await port.observe({ tabId }))).not.toContain('secret')
  expect(
    await port.wait({ tabId, state: 'attached', selector: 'button', timeoutMs: 100 }),
  ).toMatchObject({ met: true })
  for (const other of [browser.portFor('other', 'w'), browser.portFor('c', 'other')]) {
    await expect(other.bind(tabId)).rejects.toMatchObject({ executed: false })
  }
  state.controlled = false
  await expect(port.observe({ tabId })).rejects.toMatchObject({ executed: false })
  await port.bind(tabId)
  await port.navigate({ tabId, action: 'reload' })
  for (const bad of [
    'file:///a',
    'javascript:1',
    'http://127.1/',
    'http://[::1]/',
    'https://user:password@example.org/',
  ])
    await expect(port.open(bad)).rejects.toMatchObject({ executed: false })
  await expect(port.act({ tabId, action: 'drag', ref: 'e1' })).rejects.toMatchObject({
    errorKind: 'unsupported',
    executed: false,
  })
  await expect(port.observe({ tabId, screenshot: true })).rejects.toMatchObject({
    errorKind: 'unsupported',
    executed: false,
  })
  state.private = true
  await expect(port.observe({ tabId })).rejects.toMatchObject({
    errorKind: 'browser_login_required',
  })
  await expect(port.act({ tabId, action: 'click', ref: 'e1' })).rejects.toMatchObject({
    executed: false,
  })
  expect(calls.some((c) => c.op === 'tap')).toBe(false)
  await port.close('tab2')
  await browser.closeConversation('c')
  expect(calls.at(-1)).toMatchObject({ op: 'close.conversation', conversationId: 'c', epoch: 'A' })
})

test('安卓按绝对路径逐段编码复核整批上传；拒绝相对路径、目录跳转与越界', async () => {
  const { begin, calls } = await fixture()
  const port = await begin()
  const checked: string[] = []
  port.localFiles(async (url) => {
    checked.push(url)
    return url.startsWith('file:///storage/docs/') ? null : '越界'
  })
  const upload = (...paths: string[]) => port.upload({ tabId, ref: 'e1', paths })
  for (const path of [
    'a.txt',
    '/storage/docs/../x',
    '/storage/docs/./x',
    '//other/a',
    '/storage/docs/a\u0000b',
  ]) {
    await expect(upload(path)).rejects.toMatchObject({
      errorKind: 'invalid_argument',
      executed: false,
    })
  }
  expect(checked).toEqual([])
  await expect(upload('/storage/docs/中文/%2F ?#.txt', '/outside/file')).rejects.toMatchObject({
    errorKind: 'credential_path',
    executed: false,
  })
  expect(checked).toEqual([
    'file:///storage/docs/%E4%B8%AD%E6%96%87/%252F%20%3F%23.txt',
    'file:///outside/file',
  ])
  expect(calls.some((c) => c.op === 'upload')).toBe(false)
  await port.release()
})

test('选择请求仅使用一次且绑定文档；失效、撤权和多文件中途失败均不交付', async () => {
  const { calls, home, transfer, begin, state } = await fixture()
  const port = await begin()
  const path = join(home, 'a.txt')
  await writeFile(path, '原件')
  const click = () => port.act({ tabId, action: 'click', ref: 'e1' })
  expect(await click()).toMatchObject({ activity: { fileChooser: { multiple: true } } })
  const upload = () => port.upload({ tabId, paths: [path] })
  await expect(port.upload({ tabId, paths: [path, join(home, 'missing')] })).rejects.toMatchObject({
    executed: false,
  })
  expect(await readdir(transfer)).toEqual([])
  port.localFiles(async () => '撤权')
  await expect(upload()).rejects.toMatchObject({ errorKind: 'credential_path' })
  port.localFiles(async () => null)
  state.doc = 'd2'
  await expect(upload()).rejects.toMatchObject({ errorKind: 'stale_ref' })
  expect(calls.some((c) => c.op === 'upload')).toBe(false)
  await port.observe({ tabId })
  state.chooser = 'c2'
  await click()
  await upload()
  await expect(upload()).rejects.toMatchObject({ executed: false })
  const transfers = calls.filter((c) => c.op === 'upload')
  expect(transfers).toHaveLength(1)
  expect(transfers[0]).toMatchObject({
    documentId: 'd2',
    chooserId: 'c2',
    files: [{ name: 'a.txt', bytes: 6 }],
  })
  expect(JSON.stringify(transfers)).not.toContain(home)
  expect(state.saved).toEqual(['原件'])
  expect(await readdir(transfer)).toEqual([])
})

test('同一页接管取消在途请求，不接受迟到点击，也不撤销其他页', async () => {
  const { browser, begin, state, calls } = await fixture()
  const port = await begin()
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<unknown>()
  state.queued = async (c) => {
    if (c.op === 'tabs') return { requestId: c.requestId, ok: true, data: { tabs: [info] } }
    if (c.op === 'page') {
      started.resolve()
      return done.promise
    }
    return { requestId: c.requestId, ok: true, data: {} }
  }
  const action = port.act({ tabId, action: 'click', ref: 'e1' })
  const rejected = action.catch((err: unknown) => err)
  await started.promise
  await browser.show('c', 'w', { tabId })
  expect(await rejected).toMatchObject({ errorKind: 'aborted', executed: false })
  const id = calls.findLast((c) => c.op === 'page')!.requestId
  done.resolve({ requestId: id, ok: true, data: { documentId: 'd1', result: { x: 1, y: 1 } } })
  state.queued = null
  expect(calls.some((c) => c.op === 'cancel' && c.targetId === id)).toBe(true)
  await expect(port.bind(tabId)).rejects.toMatchObject({ executed: false })
  expect(await port.observe({ tabId: 'tab2' })).toMatchObject({ tabId: 'tab2' })
  expect(calls.some((c) => c.op === 'tap')).toBe(false)
  await Promise.all([port.release(), port.release()])
  expect(calls.filter((c) => c.op === 'release')).toHaveLength(1)
})

test('已发送点击遇到中止不重放，按请求号撤销并保留可能已执行状态', async () => {
  const { begin, state, calls } = await fixture()
  const port = await begin()
  const stop = new AbortController()
  port.localFiles(async () => null, stop.signal)
  state.queued = async (c) => {
    if (c.op === 'tap') {
      stop.abort()
      return new Promise(() => {})
    }
    return {
      requestId: c.requestId,
      ok: true,
      data: { tabs: [info], documentId: 'd1', result: { x: 1, y: 2 } },
    }
  }
  await expect(port.act({ tabId, action: 'click', ref: 'e1' })).rejects.toMatchObject({
    errorKind: 'aborted',
    executed: true,
  })
  expect(calls.filter((c) => c.op === 'tap')).toHaveLength(1)
  expect(calls.find((c) => c.op === 'cancel')).toMatchObject({
    targetId: calls.find((c) => c.op === 'tap')!.requestId,
  })
})

test('下载匹配本次身份和真实字节，不覆盖已有文件，不接受缺失文件与错误长度', async () => {
  const { begin, home, calls, transfer, state } = await fixture()
  const port = await begin()
  const path = join(home, 'out.bin')
  const run = () => port.download({ tabId, ref: 'e1', absolutePath: path, idleMs: 120000 })
  for (const kind of ['missing', 'stale', 'size']) {
    state.download = kind
    await expect(run()).rejects.toMatchObject({ errorKind: 'download_blocked', executed: true })
    expect(await readdir(transfer)).toEqual([])
    expect(await Bun.file(path).exists()).toBe(false)
  }
  state.download = 'ok'
  expect(await run()).toEqual({ path, bytes: 3 })
  await expect(run()).rejects.toMatchObject({ errorKind: 'download_blocked', executed: false })
  expect([...(await readFile(path))]).toEqual([0, 255, 2])
  expect(calls.filter((c) => c.op === 'download')).toHaveLength(4)
  expect(await readdir(transfer)).toEqual([])
})

test('安卓接口只向已指定的宿主套接字发送 JSON，不跟随重定向', async () => {
  const before = globalThis.fetch
  const requests: unknown[] = []
  try {
    globalThis.fetch = (async (url, init) => {
      requests.push({ url, ...init })
      return Response.json({ requestId: 'id', ok: true, data: { ready: false } })
    }) as typeof fetch
    expect(createAndroidBrowser(() => true)).toBeNull()
    const call = androidRequest('private.sock')
    const cmd = { op: 'ready' as const, requestId: 'id' }
    await call(cmd, new AbortController().signal)
    expect(requests).toMatchObject([
      {
        url: 'http://host/browser',
        method: 'POST',
        unix: 'private.sock',
        body: JSON.stringify(cmd),
        redirect: 'error',
      },
    ])
  } finally {
    globalThis.fetch = before
  }
})
