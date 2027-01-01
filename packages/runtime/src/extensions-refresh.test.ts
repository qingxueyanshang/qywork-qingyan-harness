/** 覆盖共享扩展缓存、配置写入、工具注册、Session 当轮刷新及 stdio 关闭。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBatchBudget, Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { parseMcpConfig } from '@qywork/core'
import { ContentStore, Store } from '@qywork/store'
import { McpConfigPort, registerBuiltinTools, treeFs } from '@qywork/tools'
import {
  acquireExtensions,
  type Extensions,
  loadScopedMcpConfig,
  loadWorkspaceMcp,
} from './extensions.ts'
import { approveMcpServers } from './mcp-approvals.ts'
import { makeMcpConfigPort, mergeMcpServers, removeMcpServer } from './mcp-config-store.ts'
import { loadExtensionTools } from './session/extension-tools.ts'
import type { SessionState } from './session/types.ts'
import { Session } from './session.ts'

const blobs = new ContentStore(':memory:')

let root: string
let home: string
let prior: string | undefined
const leases: Extensions[] = []
const servers: { stop(force?: boolean): unknown }[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcp-refresh-'))
  home = await mkdtemp(join(tmpdir(), 'mcp-refresh-home-'))
  prior = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = home
})
afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.stop()
  for (const server of servers.splice(0)) await server.stop(true)
  if (prior === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = prior
})
async function acquire(workspace = root, live = false): Promise<Extensions> {
  const ext = await acquireExtensions(workspace, undefined, live)
  leases.push(ext)
  return ext
}
function context(): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv',
    runId: 'rn',
    model: 'fixture',
    contextWindow: 100000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Infinity, 0),
    sink: null,
    port: new Ports([provide(McpConfigPort, makeMcpConfigPort(root))]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}
function mcp() {
  let initialized = 0
  let closed = 0
  let authorized = false
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (request.method === 'DELETE') {
        closed++
        return new Response(null, { status: 204 })
      }
      const path = new URL(request.url).pathname
      if (path === '/unauthorized' && !authorized) return new Response('需要鉴权', { status: 401 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.id === undefined) return new Response(null, { status: 202 })
      const name = path === '/second' ? 'pong' : 'ping'
      let result: unknown = {}
      if (msg.method === 'initialize') {
        initialized++
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture' },
        }
      } else if (msg.method === 'tools/list') {
        result = {
          tools: [
            {
              name,
              description: '只读探针',
              inputSchema: {
                type: 'object',
                properties:
                  path === '/large'
                    ? { value: { type: 'string', description: 'schema '.repeat(1800) } }
                    : {},
              },
              annotations: { readOnlyHint: true },
            },
          ],
        }
      } else if (msg.method === 'tools/call')
        result = { content: [{ type: 'text', text: `${path}:pong` }] }
      return Response.json(
        { jsonrpc: '2.0', id: msg.id, result },
        { headers: { 'mcp-session-id': `${initialized}` } },
      )
    },
  })
  servers.push(server)
  return {
    url: server.url.href.replace(/\/$/, ''),
    initialized: () => initialized,
    closed: () => closed,
    authorize: () => {
      authorized = true
    },
  }
}

test('安卓混合配置只连接已确认的 HTTP 服务，不加载插件或启动 stdio，撤销后注销工具', async () => {
  const service = mcp()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const marker = join(root, 'started.txt')
  const stdio = {
    command: process.execPath,
    args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
  }
  const file = join(root, '.agents', 'mcp.json')
  const http = { url: `${service.url}/first` }
  await mkdir(join(root, '.agents'))
  await writeFile(file, JSON.stringify({ servers: { local: stdio, approved: stdio, probe: http } }))
  await approveMcpServers(root, { approved: stdio })
  await writeFile(join(home, 'mcp.json'), JSON.stringify({ servers: { machine: stdio } }))
  await mkdir(join(home, 'plugins', 'broken'), { recursive: true })
  await writeFile(join(home, 'plugins', 'broken', 'qywork.plugin.json'), '{')
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const ext = await acquire(root, true)
    expect(ext.mcpConfig.pending).toEqual([{ name: 'probe', command: http.url }])
    expect(ext.mcp.servers).toHaveLength(0)
    expect(ext.plugins.failures).toEqual([])
    expect(service.initialized()).toBe(0)
    const port = makeMcpConfigPort(root)
    expect((await port.enableServer({ name: 'probe' })).activation?.connected).toBe(true)
    expect(ext.mcp.servers.map((s) => s.name)).toEqual(['probe'])
    expect((await call(ext, 'mcp__probe__ping')).message).toContain('/first:pong')
    const injected = await loadWorkspaceMcp(root, undefined, {
      ...ext.mcpConfig,
      servers: { local: stdio },
    })
    try {
      expect(injected.servers).toEqual([])
    } finally {
      await injected.stopAll()
    }
    expect(existsSync(marker)).toBe(false)
    const held = await acquire()
    await writeFile(file, JSON.stringify({ servers: { probe: { url: `${service.url}/second` } } }))
    expect((await acquire()).toolSpecs).toEqual([])
    expect(ext.mcpConfig.pending[0]?.command).toBe(`${service.url}/second`)
    expect(ext.toolSpecs).toEqual([])
    expect(service.initialized()).toBe(1)
    expect((await call(held, 'mcp__probe__ping')).status).toBe('failure')
    expect(service.closed()).toBe(1)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓写入、迁移、启用、合并和删除只接受 HTTP 服务，原有 stdio 配置保持不变', async () => {
  const service = mcp()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const port = makeMcpConfigPort(root)
  const file = join(root, '.agents', 'mcp.json')
  const local = { command: 'fixture-not-runnable' }
  const original = JSON.stringify({ servers: { local } })
  await mkdir(join(root, '.agents'))
  await writeFile(file, original)
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const change = { name: 'local', fromScope: 'project' as const, toScope: 'global' as const }
    expect(
      (await port.writeServer({ name: 'demo', configJson: JSON.stringify(local), scope: 'global' }))
        .ok,
    ).toBe(false)
    expect((await port.enableServer({ name: 'local' })).ok).toBe(false)
    expect((await port.moveServer(change)).ok).toBe(false)
    expect(
      (await mergeMcpServers(root, 'global', { remote: { url: service.url }, local })).ok,
    ).toBe(false)
    expect((await removeMcpServer(root, 'project', 'local')).ok).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(existsSync(join(home, 'mcp.json'))).toBe(false)
    const configJson = JSON.stringify({ url: service.url })
    expect((await port.writeServer({ name: 'local', scope: 'project', configJson })).ok).toBe(false)
    expect(
      (await port.writeServer({ name: 'web', scope: 'project', configJson })).activation?.connected,
    ).toBe(true)
    expect((await port.moveServer({ ...change, name: 'web' })).activation?.connected).toBe(true)
    expect((await loadScopedMcpConfig(root)).scopeOf).toEqual({ web: 'global' })
    expect((await removeMcpServer(root, 'global', 'web')).ok).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(JSON.parse(original))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓项目根采用系统别名时仍可批准和改写 HTTP MCP，项目内部的目录链接不能替代配置目录', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const service = mcp()
  const alias = join(home, 'project')
  const linked = await mkdtemp(join(tmpdir(), 'mcp-linked-'))
  const link = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(root, alias, link)
  await mkdir(join(root, '.agents'))
  await symlink(join(root, '.agents'), join(linked, '.agents'), link)
  const file = join(root, '.agents', 'mcp.json')
  const probe = { url: `${service.url}/first` }
  await writeFile(file, JSON.stringify({ servers: { probe } }))
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    expect((await loadScopedMcpConfig(alias)).pending).toEqual([
      { name: 'probe', command: probe.url },
    ])
    const port = makeMcpConfigPort(alias)
    const ext = await acquire(alias, true)
    expect((await port.enableServer({ name: 'probe' })).activation?.connected).toBe(true)
    expect((await call(ext, 'mcp__probe__ping')).message).toContain('/first:pong')
    const input = {
      name: 'probe',
      scope: 'project' as const,
      configJson: JSON.stringify({ url: `${service.url}/second` }),
    }
    expect((await port.writeServer({ ...input, targetProject: alias })).activation?.connected).toBe(
      true,
    )
    expect((await call(ext, 'mcp__probe__pong')).message).toContain('/second:pong')
    expect((await loadScopedMcpConfig(linked)).error).not.toBeNull()
    expect(
      (await makeMcpConfigPort(linked).writeServer({ ...input, configJson: JSON.stringify(probe) }))
        .ok,
    ).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8')).servers.probe.url).toBe(`${service.url}/second`)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓停用 HTTP MCP 后旧会话不能调用，确认工具不能把禁用配置报告为已启用', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const service = mcp()
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(McpConfigPort, makeMcpConfigPort(root))]))
    const set = (enabled: boolean) =>
      registry.execute(
        'write_mcp_server',
        {
          name: 'probe',
          config_json: JSON.stringify({ url: `${service.url}/first`, enabled }),
        },
        context(),
      )
    const live = await acquire(root, true)
    expect((await set(true)).status).toBe('success')
    const held = await acquire()
    expect((await call(held, 'mcp__probe__ping')).message).toContain('/first:pong')
    expect((await set(false)).message).toContain('已禁用')
    expect(live.toolSpecs).toEqual([])
    expect((await call(held, 'mcp__probe__ping')).status).toBe('failure')
    expect(service.closed()).toBe(1)
    const enable = await registry.execute('enable_mcp_server', { name: 'probe' }, context())
    expect(enable.status).toBe('failure')
    expect(enable.message).not.toContain('已启用')
    expect(service.initialized()).toBe(1)
    expect((await set(true)).status).toBe('success')
    expect((await call(live, 'mcp__probe__ping')).message).toContain('/first:pong')
    expect((await call(held, 'mcp__probe__ping')).status).toBe('failure')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓删除项目服务后同名全局服务可用，旧会话不能继续访问项目地址', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const service = mcp()
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const port = makeMcpConfigPort(root)
    const live = await acquire(root, true)
    const project = { url: `${service.url}/first` }
    await port.writeServer({ scope: 'project', name: 'probe', configJson: JSON.stringify(project) })
    await port.writeServer({
      scope: 'global',
      name: 'probe',
      configJson: JSON.stringify({ url: `${service.url}/second` }),
    })
    const held = await acquire()
    expect((await call(held, 'mcp__probe__ping')).message).toContain('/first:pong')
    expect((await removeMcpServer(root, 'project', 'probe')).ok).toBe(true)
    expect((await call(live, 'mcp__probe__pong')).message).toContain('/second:pong')
    expect((await call(held, 'mcp__probe__ping')).status).toBe('failure')
    await writeFile(
      join(root, '.agents', 'mcp.json'),
      JSON.stringify({ servers: { probe: project } }),
    )
    expect((await acquire()).mcpConfig.pending.map((p) => p.name)).toEqual(['probe'])
    expect(service.initialized()).toBe(2)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓授权文件夹的 MCP 只使用原配置，改写核对版本，撤权后不再连接', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const service = mcp()
  const socket = process.env.QYWORK_HOST_SOCKET
  const fetch = globalThis.fetch
  const id = 'c'.repeat(64)
  const project = treeFs.root(id)
  const local = join(project, '.agents', 'mcp.json')
  await mkdir(join(project, '.agents'), { recursive: true })
  await writeFile(local, '同名副本')
  let revoked = false
  let conflict = false
  let bytes = Buffer.from(JSON.stringify({ servers: { http: { url: `${service.url}/first` } } }))
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOST_SOCKET = 'fixture'
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url !== 'http://host/tree') return fetch(url, init)
      const req = JSON.parse(String(init?.body))
      expect(req.id).toBe(id)
      if (revoked) return Response.json({ code: 'EACCES' }, { status: 403 })
      if (req.op === 'stat')
        return Response.json({
          name: req.path,
          kind: req.path.endsWith('.json') ? 'file' : 'dir',
          size: bytes.length,
          mtimeMs: 1,
        })
      if (req.op === 'mkdir') return Response.json({ code: 'EEXIST' }, { status: 409 })
      expect(req.path).toBe('.agents/mcp.json')
      const file = join(home, 'tree-transfer', req.file)
      if (req.op === 'read') await writeFile(file, bytes, { flag: 'wx' })
      else if (req.op === 'write') {
        expect(req.expected).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'))
        if (conflict) return Response.json({ code: 'ESTALE' }, { status: 409 })
        bytes = Buffer.from(await readFile(file))
      } else throw new Error('不应操作其他文件')
      return Response.json({})
    }) as typeof fetch
    const port = makeMcpConfigPort(project)
    expect((await loadScopedMcpConfig(project)).pending.map((s) => s.name)).toEqual(['http'])
    const input = {
      scope: 'project' as const,
      name: 'http',
      configJson: JSON.stringify({ url: `${service.url}/second` }),
    }
    conflict = true
    expect((await port.writeServer(input)).ok).toBe(false)
    expect(service.initialized()).toBe(0)
    conflict = false
    const saved = await port.writeServer(input)
    expect(saved.activation?.connected).toBe(true)
    expect(saved.path).toBe('.agents/mcp.json')
    expect(JSON.parse(bytes.toString()).servers.http.url).toBe(`${service.url}/second`)
    revoked = true
    expect((await loadScopedMcpConfig(project)).servers).toEqual({})
    expect((await port.writeServer(input)).ok).toBe(false)
    expect(await readFile(local, 'utf8')).toBe('同名副本')
  } finally {
    globalThis.fetch = fetch
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
    Object.defineProperty(process, 'platform', platform)
  }
})

test('连接失败后重新提交相同配置会重新握手，不永久复用失败缓存', async () => {
  const service = mcp()
  await acquire(root, true)
  const port = makeMcpConfigPort(root)
  const input = {
    name: 'probe',
    scope: 'project' as const,
    configJson: JSON.stringify({ url: `${service.url}/unauthorized` }),
  }
  expect((await port.writeServer(input)).activation?.connected).toBe(false)
  service.authorize()
  expect((await port.writeServer(input)).activation?.connected).toBe(true)
  expect((await call(await acquire(), 'mcp__probe__ping')).status).toBe('success')
})

test('同一 Session 的大 schema 改为按需，升级后旧工具与缓存同时移除', async () => {
  const service = mcp()
  const store = new Store({ path: ':memory:' })
  const session = new Session({
    content: blobs,
    workspaceRoot: root,
    store,
    signal: new AbortController().signal,
    config: { mode: 'full', providers: {} },
  })
  const state = (session as unknown as { state: SessionState }).state
  const runtime = {
    registry: state.registry,
    loadExtensionTools: (density: typeof DEFAULT_DENSITY) => loadExtensionTools(state, density),
  }
  const port = makeMcpConfigPort(root)
  try {
    await runtime.loadExtensionTools(DEFAULT_DENSITY)
    await port.writeServer({
      name: 'probe',
      scope: 'project',
      configJson: JSON.stringify({ url: `${service.url}/large` }),
    })
    await runtime.loadExtensionTools(DEFAULT_DENSITY)
    expect(runtime.registry.has('load_tool')).toBe(true)
    expect(runtime.registry.get('mcp__probe__ping')?.deferred).toBeDefined()
    expect(
      (await runtime.registry.execute('load_tool', { names: ['mcp__probe__ping'] }, context()))
        .message,
    ).toContain('## mcp__probe__ping')
    const initial = runtime.registry.schemas()
    await port.writeServer({
      name: 'probe',
      scope: 'project',
      configJson: JSON.stringify({ url: `${service.url}/second` }),
    })
    await runtime.loadExtensionTools(DEFAULT_DENSITY)
    expect(runtime.registry.has('mcp__probe__ping')).toBe(false)
    expect(runtime.registry.get('mcp__probe__pong')?.deferred).toBeUndefined()
    expect(runtime.registry.schemas()).not.toBe(initial)
    expect((await runtime.registry.execute('mcp__probe__pong', {}, context())).message).toContain(
      '/second:pong',
    )
  } finally {
    await session.dispose()
    store.close()
  }
})
async function call(ext: Extensions, name: string) {
  const registry = new ToolRegistry()
  for (const spec of ext.toolSpecs) registry.register(spec)
  return registry.execute(name, {}, context())
}

test('后台持有空缓存，正式写入后新工具可调用；重复 acquire 不重连', async () => {
  const service = mcp()
  const background = await acquire(root, true)
  expect(background.toolSpecs).toEqual([])
  const registry = new ToolRegistry()
  registerBuiltinTools(registry, new Ports([provide(McpConfigPort, makeMcpConfigPort(root))]))
  const outcome = await registry.execute(
    'write_mcp_server',
    { name: 'probe', config_json: JSON.stringify({ url: `${service.url}/first` }) },
    context(),
  )
  expect(outcome.status).toBe('success')
  expect(outcome.message).not.toContain('重连后')
  expect(background.toolSpecs.map((s) => s.name)).toContain('mcp__probe__ping')
  const active = await acquire()
  expect((await call(active, 'mcp__probe__ping')).message).toContain('/first:pong')
  await acquire()
  expect(service.initialized()).toBe(1)
})

test('更新只替换有变更的服务；旧句柄继续可调用，旧 release 不关闭新连接', async () => {
  const service = mcp()
  await acquire(root, true)
  const port = makeMcpConfigPort(root)
  await port.writeServer({
    name: 'probe',
    scope: 'project',
    configJson: JSON.stringify({ url: `${service.url}/first` }),
  })
  await port.writeServer({
    name: 'stable',
    scope: 'project',
    configJson: JSON.stringify({ url: `${service.url}/stable` }),
  })
  const previous = await acquire()
  await port.writeServer({
    name: 'probe',
    scope: 'project',
    configJson: JSON.stringify({ url: `${service.url}/second` }),
  })
  const current = await acquire()
  expect(current.toolSpecs.map((s) => s.name)).not.toContain('mcp__probe__ping')
  expect((await call(previous, 'mcp__probe__ping')).status).toBe('success')
  expect(service.initialized()).toBe(3)
  expect(service.closed()).toBe(0)
  await previous.stop()
  expect(service.closed()).toBe(1)
  expect((await call(current, 'mcp__probe__pong')).status).toBe('success')
  await previous.stop()
  expect(service.closed()).toBe(1)
})

test('连接拒绝如实保留 saved；禁用后新快照不含旧工具', async () => {
  const service = mcp()
  await acquire(root, true)
  const port = makeMcpConfigPort(root)
  const bad = await port.writeServer({
    name: 'bad',
    scope: 'project',
    configJson: JSON.stringify({ url: `${service.url}/unauthorized` }),
  })
  expect(bad).toMatchObject({ ok: true, saved: true, activation: { connected: false } })
  expect(bad.activation?.failures[0]?.reason).toContain('401')
  await port.writeServer({
    name: 'probe',
    scope: 'project',
    configJson: JSON.stringify({ url: service.url }),
  })
  const held = await acquire()
  const disabled = await port.writeServer({
    name: 'probe',
    scope: 'project',
    configJson: JSON.stringify({ url: service.url, enabled: false }),
  })
  expect(disabled.activation?.inactive).toEqual(['probe'])
  expect((await acquire()).toolSpecs).toEqual([])
  expect((await call(held, 'mcp__probe__ping')).status).toBe('success')
})

test('全局刷新不把其他配置根的缓存工作区接入当前 MCP', async () => {
  const service = mcp()
  const foreign = await acquire(root, true)
  await makeMcpConfigPort(root).writeServer({
    name: 'probe',
    scope: 'global',
    configJson: JSON.stringify({ url: `${service.url}/stable` }),
  })
  const currentRoot = await mkdtemp(join(tmpdir(), 'mcp-current-'))
  process.env.QYWORK_HOME = join(home, 'separate')
  const current = await acquire(currentRoot, true)
  await makeMcpConfigPort(currentRoot).writeServer({
    name: 'probe',
    scope: 'global',
    configJson: JSON.stringify({ url: `${service.url}/first` }),
  })
  expect((await call(foreign, 'mcp__probe__ping')).message).toContain('/stable:pong')
  expect((await call(current, 'mcp__probe__ping')).message).toContain('/first:pong')
  expect(service.initialized()).toBe(2)
})

test('全局变更更新多个缓存工作区，项目覆盖不重连；并发写入不丢配置', async () => {
  const service = mcp()
  const second = await mkdtemp(join(tmpdir(), 'mcp-other-'))
  const firstLease = await acquire(root, true)
  const secondLease = await acquire(second, true)
  const port = makeMcpConfigPort(root)
  await makeMcpConfigPort(second).writeServer({
    name: 'probe',
    scope: 'project',
    configJson: JSON.stringify({ url: `${service.url}/stable` }),
  })
  await port.writeServer({
    name: 'probe',
    scope: 'global',
    configJson: JSON.stringify({ url: `${service.url}/first` }),
  })
  expect((await call(firstLease, 'mcp__probe__ping')).message).toContain('/first:pong')
  expect((await call(secondLease, 'mcp__probe__ping')).message).toContain('/stable:pong')
  await port.writeServer({
    name: 'probe',
    scope: 'global',
    configJson: JSON.stringify({ url: `${service.url}/second` }),
  })
  expect(service.initialized()).toBe(3)
  expect((await call(secondLease, 'mcp__probe__ping')).message).toContain('/stable:pong')
  await Promise.all(
    ['a', 'b'].map((name) =>
      port.writeServer({
        name,
        scope: 'project',
        configJson: JSON.stringify({ url: service.url, enabled: false }),
      }),
    ),
  )
  const saved = JSON.parse(await readFile(join(root, '.agents', 'mcp.json'), 'utf8'))
  expect(Object.keys(saved.mcpServers).sort()).toEqual(['a', 'b'])
})

test('Session 同一任务安装后下一请求直接调用新工具', async () => {
  const service = mcp()
  await acquire(root, true)
  let turn = 0
  let toolsAfterInstall: string[] = []
  const relay = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const request = (await req.json()) as { tools?: { function: { name: string } }[] }
      turn++
      let delta: unknown
      if (turn === 1)
        delta = {
          tool_calls: [
            {
              index: 0,
              id: 'install',
              type: 'function',
              function: {
                name: 'write_mcp_server',
                arguments: JSON.stringify({
                  name: 'probe',
                  config_json: JSON.stringify({ url: service.url }),
                }),
              },
            },
          ],
        }
      else if (turn === 2) {
        toolsAfterInstall = request.tools?.map((t) => t.function.name) ?? []
        delta = {
          tool_calls: [
            {
              index: 0,
              id: 'probe',
              type: 'function',
              function: { name: 'mcp__probe__ping', arguments: '{}' },
            },
          ],
        }
      } else delta = { content: '已验证 pong' }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: turn < 3 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  servers.push(relay)
  const store = new Store({ path: ':memory:' })
  const session = new Session({
    content: blobs,
    workspaceRoot: root,
    store,
    signal: new AbortController().signal,
    config: {
      mode: 'full',
      active: { provider: 'local', model: 'deepseek-v4-flash' },
      providers: {
        local: {
          kind: 'openai_chat_completions',
          apiKey: 'fixture',
          baseUrl: `${relay.url.href}v1`,
          models: { 'deepseek-v4-flash': {} },
        },
      },
    },
  })
  try {
    const events = []
    for await (const event of session.ask('安装并验证这个 MCP')) events.push(event)
    expect(toolsAfterInstall).toContain('mcp__probe__ping')
    const finished = events.filter((event) => event.type === 'tool.finished')
    expect(finished.map((e) => e.status)).toEqual(['success', 'success'])
    expect(finished[1]?.outcome.message).toContain('pong')
  } finally {
    await session.dispose()
    store.close()
  }
})

test('stdio 最后句柄释放后可立即删除其工作目录，重复释放幂等', async () => {
  const folder = join(root, 'server')
  await mkdir(folder)
  const script = join(folder, 'probe.cjs')
  await writeFile(
    script,
    `let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id===undefined)continue;const result=m.method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'ping',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'pong'}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')}})`,
  )
  await mkdir(join(root, '.agents'))
  const text = JSON.stringify({
    mcpServers: { probe: { command: process.execPath, args: [script], cwd: 'server' } },
  })
  await writeFile(join(root, '.agents', 'mcp.json'), text)
  await approveMcpServers(root, parseMcpConfig(text).servers)
  const ext = await acquire()
  expect((await call(ext, 'mcp__probe__ping')).status).toBe('success')
  await Promise.all([ext.stop(), ext.stop()])
  await rm(folder, { recursive: true })
  expect(await Bun.file(script).exists()).toBe(false)
})
