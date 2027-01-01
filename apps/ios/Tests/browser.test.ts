/** 覆盖 Local/browser.ts、native.ts、共用七工具与移动端口。仅替换 Swift 调用边界，文件使用临时目录中的原件。 */
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBatchBudget, Ports, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai/text'
import type { MobileCommand } from '../../../packages/server/src/browser/mobile/port.ts'
import { openBrowser } from '../Local/browser.ts'
import { deliver } from '../Local/native.ts'

const workspaceId = 'ws_test'
const conversationId = 'cv_test'
const workspaceRoot = `/projects/${crypto.randomUUID()}`
const tabId = 'bt_test'
const info = { tabId, url: 'https://example.org/', title: '明细', controlled: true }
const elements = [
  { tag: 'input', role: 'textbox', name: '名称', ref: 'e1' },
  { tag: 'input', role: 'button', name: '原件', inputType: 'file', ref: 'e2' },
  { tag: 'a', role: 'link', name: '下载', ref: 'e3' },
]
const original = Object.getOwnPropertyDescriptor(globalThis, '__qyNative')
const SystemURL = globalThis.URL
afterEach(() => {
  globalThis.URL = SystemURL
  if (original) Object.defineProperty(globalThis, '__qyNative', original)
  else Reflect.deleteProperty(globalThis, '__qyNative')
})

type Transfer = { workspaceId: string; conversationId: string } & (
  | { op: 'stage'; paths: string[] }
  | { op: 'check'; path: string }
  | { op: 'save'; id: string; bytes: number; path: string }
  | { op: 'discard'; id: string }
)
type Message = { id: number } & (
  | { op: 'browser'; command: MobileCommand }
  | { op: 'browser.transfer'; command: Transfer }
  | { op: 'cancel' }
)
function host() {
  const commands: MobileCommand[] = []
  const transfers: Transfer[] = []
  const cancelled: number[] = []
  const state = {
    ready: true,
    isolated: true,
    epoch: 'A',
    doc: 'd1',
    login: false,
    badBatch: false,
    wrongBytes: false,
    unavailable: false,
    hold: false,
  }
  const pending = Promise.withResolvers<number>()
  const dir = mkdtempSync(join(tmpdir(), 'ios-browser-'))
  mkdirSync(join(dir, '资料'))
  const source = '资料/原件 #%.bin'
  const bytes = new Uint8Array([0, 129, 255])
  writeFileSync(join(dir, source), bytes)
  function local(path: string) {
    if (!path.startsWith(`${workspaceRoot}/`) || path.includes('..') || path.includes('\\'))
      throw new Error('越界')
    return join(dir, path.slice(workspaceRoot.length + 1))
  }
  function transfer(c: Transfer) {
    transfers.push(c)
    if (c.workspaceId !== workspaceId || c.conversationId !== conversationId)
      throw new Error('项目错误')
    if (c.op === 'stage')
      return c.paths.map((path) => ({
        id: 'upload_1',
        name: state.badBatch ? 'other' : path.split('/').at(-1),
        bytes: readFileSync(local(path)).length,
      }))
    if (c.op === 'check' && existsSync(local(c.path))) throw new Error('文件已存在')
    if (c.op === 'save') {
      if (state.wrongBytes) return 0
      writeFileSync(local(c.path), bytes, { flag: 'wx' })
      return readFileSync(local(c.path)).length
    }
    return null
  }
  function browser(c: MobileCommand) {
    const ok = (data: unknown) => ({ requestId: c.requestId, ok: true, data })
    if (c.op === 'ready') {
      if (state.unavailable) throw new Error('未连接')
      return ok({ ready: state.ready, isolated: state.isolated, epoch: state.epoch })
    }
    if (c.op === 'open') return ok(info)
    if (c.op === 'tabs') return ok({ tabs: [info] })
    if (c.op === 'page')
      return ok({
        documentId: state.doc,
        result: state.login
          ? { private: true, title: 'private-title' }
          : { ...info, elements, ok: true, met: true, x: 10, y: 25 },
      })
    if (c.op === 'upload') return ok({ count: c.files.length })
    if (c.op === 'download') return ok({ downloadId: c.downloadId, bytes: bytes.length })
    return ok({})
  }
  Object.assign(globalThis, {
    // JavaScriptCore 只提供外站解析结果，不能构造或改写文件地址。
    URL: class {
      constructor(raw: string) {
        const { href, protocol, hostname, username, password, origin } = new SystemURL(raw)
        if (!['http:', 'https:'].includes(protocol)) throw new Error('仅允许外站')
        Object.assign(this, { href, protocol, hostname, username, password, origin })
        Object.freeze(this)
      }
    },
    __qyNative(raw: string) {
      const m: Message = JSON.parse(raw)
      if (m.op === 'cancel') cancelled.push(m.id)
      else {
        if (m.op === 'browser') {
          commands.push(m.command)
          if (m.command.op === 'page' && state.hold) {
            pending.resolve(m.id)
            return '{}'
          }
        }
        queueMicrotask(() => {
          try {
            const value = m.op === 'browser' ? browser(m.command) : transfer(m.command)
            deliver(m.id, JSON.stringify({ done: true, value }))
          } catch {
            deliver(m.id, JSON.stringify({ failure: { code: 'EIO', message: '原生请求失败' } }))
          }
        })
      }
      return '{}'
    },
  })
  return { commands, transfers, state, source, bytes, dir, pending, cancelled }
}

async function session() {
  const device = host()
  const browser = await openBrowser(workspaceId, conversationId)
  if (!browser) throw new Error('未取得工具')
  const registry = new ToolRegistry()
  const ports = new Ports()
  for (const spec of browser.tools)
    if (!spec.requires?.some((key) => !ports.has(key))) registry.register(spec)
  const ctx: ToolContext = {
    workspaceRoot,
    conversationId,
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), 200000, 0),
    sink: null,
    port: ports.get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
  return {
    ...device,
    ctx,
    registry,
    release: browser.release,
    run: (name: string, args: Record<string, unknown>) => registry.execute(name, args, ctx),
  }
}

test('宿主未连接、未就绪、资料未隔离或没有代次时不注册工具', async () => {
  const { state, commands } = host()
  for (const changes of [
    { unavailable: true },
    { unavailable: false, ready: false },
    { ready: true, isolated: false },
    { isolated: true, epoch: '' },
  ]) {
    Object.assign(state, changes)
    expect(await openBrowser(workspaceId, conversationId)).toBeUndefined()
  }
  expect(commands.map((c) => c.op)).toEqual(['ready', 'ready', 'ready', 'ready'])
})

test('注册表没有浏览器端口时仍通过本轮绑定调用七工具；项目文件按实际字节交接', async () => {
  const { registry, commands, transfers, run, source, dir, bytes, release } = await session()
  expect(registry.list().map((t) => t.name)).toEqual([
    'browser_tabs',
    'browser_navigate',
    'browser_observe',
    'browser_act',
    'browser_wait',
    'browser_upload',
    'browser_download',
  ])
  expect(registry.list().every((t) => t.permissionEffect === 'browser')).toBe(true)
  expect(await run('browser_tabs', { action: 'create', url: info.url })).toMatchObject({
    status: 'success',
    data: { tab: info },
  })
  expect(await run('browser_navigate', { tabId, action: 'reload' })).toMatchObject({
    status: 'success',
  })
  expect(await run('browser_observe', { tabId })).toMatchObject({
    status: 'success',
    data: { elements },
    subject: '明细',
  })
  expect(
    await run('browser_act', { tabId, ref: 'e1', action: 'fill', text: '样本' }),
  ).toMatchObject({ status: 'success' })
  expect(await run('browser_wait', { tabId, selector: 'input', state: 'visible' })).toMatchObject({
    status: 'success',
    data: { met: true },
  })
  const up = await run('browser_upload', { tabId, ref: 'e2', paths: [source] })
  expect(up).toMatchObject({ status: 'success', data: { files: [source] } })
  expect(commands.find((c) => c.op === 'upload')).toMatchObject({
    documentId: 'd1',
    files: [{ id: 'upload_1', name: '原件 #%.bin', bytes: 3 }],
  })
  const path = '资料/保存.bin'
  const saved = await run('browser_download', { tabId, ref: 'e3', path })
  expect(saved).toMatchObject({ status: 'success', data: { path, bytes: 3 } })
  expect([...readFileSync(join(dir, path))]).toEqual([...bytes])
  const id = commands.find((c) => c.op === 'download')!.downloadId
  expect(transfers.map(({ workspaceId: _, conversationId: __, ...body }) => body)).toEqual([
    { op: 'stage', paths: [`${workspaceRoot}/${source}`] },
    { op: 'discard', id: 'upload_1' },
    { op: 'check', path: `${workspaceRoot}/${path}` },
    { op: 'save', id, path: `${workspaceRoot}/${path}`, bytes: 3 },
    { op: 'discard', id },
  ])
  expect(JSON.stringify([commands, up, saved])).not.toContain(workspaceRoot)
  await Promise.all([release(), release()])
  expect(commands.filter((c) => c.op === 'release')).toHaveLength(1)
  const scoped = commands.filter((c) => 'owner' in c)
  expect(new Set(scoped.map((c) => c.owner)).size).toBe(1)
  expect(
    scoped.every(
      (c) =>
        c.workspaceId === workspaceId && c.conversationId === conversationId && c.epoch === 'A',
    ),
  ).toBe(true)
  expect(await run('browser_tabs', { action: 'list' })).toMatchObject({
    status: 'failure',
    executed: false,
  })
})

test('会话、权限、文件范围与共用参数约束在原生操作前生效', async () => {
  const { run, ctx, commands, transfers, source, release } = await session()
  ctx.conversationId = 'other'
  expect(await run('browser_tabs', { action: 'list' })).toMatchObject({
    errorKind: 'permission_denied',
  })
  ctx.conversationId = conversationId
  ctx.requestPermission = async () => ({ allowed: false, reason: '未授权' })
  expect(await run('browser_upload', { tabId, ref: 'e2', paths: [source] })).toMatchObject({
    errorKind: 'permission_denied',
  })
  ctx.requestPermission = async () => ({ allowed: true })
  for (const path of [
    '/tmp/a',
    '../a',
    'dir/../a',
    '.QY/a',
    'folder/.qy-stage-a',
    'C:/a',
    'a\\b',
    'file:///a',
  ]) {
    expect(await run('browser_upload', { tabId, ref: 'e2', paths: [source, path] })).toMatchObject({
      executed: false,
      errorKind: 'invalid_argument',
    })
    expect(await run('browser_download', { tabId, ref: 'e3', path })).toMatchObject({
      executed: false,
      errorKind: 'invalid_argument',
    })
  }
  expect(await run('browser_tabs', { action: 'create', url: 'file:///a' })).toMatchObject({
    executed: false,
  })
  expect(await run('browser_upload', { tabId, paths: Array(11).fill(source) })).toMatchObject({
    executed: false,
  })
  expect(await run('browser_wait', { tabId, selector: 'body', state: 'text' })).toMatchObject({
    executed: false,
  })
  expect(commands.every((c) => c.op === 'ready' || c.op === 'tabs')).toBe(true)
  expect(transfers).toEqual([])
  await release()
})

test('原件缺失、上传描述不符、文件已存在、保存字节不符均不报成功，临时交接按编号释放', async () => {
  const { run, state, commands, transfers, source, release } = await session()
  await run('browser_observe', { tabId })
  const upload = (path: string) => run('browser_upload', { tabId, paths: [path], ref: 'e2' })
  expect(await upload('missing')).toMatchObject({ executed: false, status: 'failure' })
  state.badBatch = true
  expect(await upload(source)).toMatchObject({ executed: false, status: 'failure' })
  expect(transfers.at(-1)).toMatchObject({ op: 'discard', id: 'upload_1' })
  expect(commands.some((c) => c.op === 'upload')).toBe(false)
  expect(await run('browser_download', { tabId, ref: 'e3', path: source })).toMatchObject({
    executed: false,
    errorKind: 'download_blocked',
  })
  expect(commands.some((c) => c.op === 'download')).toBe(false)
  state.wrongBytes = true
  expect(await run('browser_download', { tabId, ref: 'e3', path: 'a.bin' })).toMatchObject({
    executed: true,
    errorKind: 'download_blocked',
  })
  expect(transfers.at(-1)).toMatchObject({
    op: 'discard',
    id: commands.find((c) => c.op === 'download')!.downloadId,
  })
  await release()
})

test('文档更换拒绝旧元素，登录页不回传隐私，不重复触发动作', async () => {
  const { run, state, commands, release } = await session()
  await run('browser_observe', { tabId })
  state.doc = 'd2'
  expect(await run('browser_act', { tabId, action: 'click', ref: 'e1' })).toMatchObject({
    errorKind: 'stale_ref',
    executed: false,
  })
  expect(commands.some((c) => c.op === 'tap')).toBe(false)
  state.login = true
  const result = await run('browser_observe', { tabId })
  expect(result).toMatchObject({ errorKind: 'browser_login_required' })
  expect(JSON.stringify(result)).not.toContain('private-title')
  await release()
})

test('释放撤回在途原生请求，迟到回执不再触发点击', async () => {
  const { run, state, commands, cancelled, pending, release } = await session()
  await run('browser_observe', { tabId })
  state.hold = true
  const task = run('browser_act', { tabId, action: 'click', ref: 'e1' })
  const nativeId = await pending.promise
  const requestId = commands.at(-1)!.requestId
  await release()
  expect(cancelled).toContain(nativeId)
  expect(commands.find((c) => c.op === 'cancel')).toMatchObject({ targetId: requestId })
  deliver(
    nativeId,
    JSON.stringify({
      done: true,
      value: { requestId, ok: true, data: { documentId: 'd1', result: { x: 2, y: 3 } } },
    }),
  )
  expect(await task).toMatchObject({ errorKind: 'aborted', executed: false })
  expect(commands.some((c) => c.op === 'tap')).toBe(false)
})

test('浏览器工具可在禁止 Node 和 Bun 内置模块的目标打包', async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, '../Local/browser.ts')],
    target: 'browser',
    format: 'esm',
    plugins: [
      {
        name: 'ios-browser-boundary',
        setup(builder) {
          builder.onResolve({ filter: /^(node|bun):/ }, ({ path, importer }) => {
            throw new Error(`${importer}: ${path}`)
          })
        },
      },
    ],
  })
  expect(build.outputs).toHaveLength(1)
  const source = await build.outputs[0]!.text()
  expect(source).toContain('openBrowser')
  expect(source).not.toMatch(/\b(?:Bun|Buffer)\s*\./)
})
