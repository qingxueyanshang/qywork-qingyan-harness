/** 使用原生接口的测试应答验证协议、授权引用、撤销、取消和释放；不连接真实 MCP 服务。 */
import { afterEach, expect, test } from 'bun:test'
import { openBatchBudget, ToolRegistry } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { openMobileMcp } from '../Local/mcp.ts'
import { deliver } from '../Local/native.ts'

afterEach(() => {
  Reflect.deleteProperty(globalThis, '__qyNative')
})
test('本机 MCP 只注册已批准的 HTTP 工具，工具参数与会话按原端点提交，撤销后失败', async () => {
  let approved = true
  const methods: string[] = []
  const sent: unknown[] = []
  Object.assign(globalThis, {
    __qyNative: (raw: string) => {
      const q = JSON.parse(raw)
      expect(q.workspaceId).toBe('w')
      expect(q.url).toBeUndefined()
      expect(q.headers).toBeUndefined()
      const respond = (value: unknown) =>
        queueMicrotask(() => deliver(q.id, JSON.stringify({ done: true, value })))
      if (q.op === 'mcp.list')
        respond([
          { name: 'bin', revision: 'x', transport: 'stdio' },
          { name: 'pending', revision: '', transport: 'http' },
          { name: 'approved', revision: 'ok', transport: 'http' },
        ])
      else {
        expect(q.name).toBe('approved')
        expect(q.revision).toBe('ok')
        const msg = q.body ? JSON.parse(q.body) : null
        const method = msg?.method ?? q.method
        methods.push(method)
        if (method !== 'initialize') {
          expect(q.session).toBe('one')
          expect(q.version).toBe('2025-06-18')
        }
        if (!approved && method !== 'DELETE')
          return JSON.stringify({ failure: { code: 'denied', message: '已撤销' } })
        const tool = {
          name: 'reply.text',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        }
        const result =
          method === 'initialize'
            ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
            : method === 'tools/list'
              ? { tools: [tool] }
              : { content: [{ type: 'text', text: msg?.params?.arguments?.text }] }
        if (method === 'tools/call') sent.push(msg.params)
        respond({ session: 'one', message: { jsonrpc: '2.0', id: msg?.id, result } })
      }
      return '{}'
    },
  })
  const loaded = await openMobileMcp('w')
  expect(loaded.failures).toEqual([])
  expect(loaded.tools.map((t) => t.name)).toEqual(['mcp__approved__reply_text'])
  expect(loaded.tools[0]!.permissionEffect).toBe('execute')
  const registry = new ToolRegistry()
  registry.register(loaded.tools[0]!)
  const execute = (allow: boolean) =>
    registry.execute(
      loaded.tools[0]!.name,
      { text: '确认内容' },
      {
        ...baseCtx('w'),
        emit: () => {},
        state: openBatchBudget(new Map(), Infinity, 0),
        signal: new AbortController().signal,
        requestPermission: async () =>
          allow ? { allowed: true as const } : { allowed: false as const, reason: '未授权' },
      },
    )
  expect((await execute(false)).status).toBe('failure')
  expect(sent).toEqual([])
  expect((await execute(true)).message).toBe('确认内容')
  approved = false
  expect((await execute(true)).status).toBe('failure')
  expect(sent).toEqual([{ name: 'reply.text', arguments: { text: '确认内容' } }])
  await loaded.release()
  await loaded.release()
  expect(methods).toEqual([
    'initialize',
    'notifications/initialized',
    'tools/list',
    'tools/call',
    'tools/call',
    'DELETE',
  ])
  expect((await execute(true)).status).toBe('failure')
})

test('确认时取消只结束当前的原生 MCP 请求，撤销后不再等待远端清理', async () => {
  let waiting = 0,
    cancelled = 0
  const ask = Promise.withResolvers<void>()
  Object.assign(globalThis, {
    __qyNative: (raw: string) => {
      const q = JSON.parse(raw)
      const reply = (value: unknown) =>
        queueMicrotask(() => deliver(q.id, JSON.stringify({ value, done: true })))
      if (q.op === 'cancel') {
        cancelled = q.id
        deliver(q.id, JSON.stringify({ failure: { code: 'cancelled', message: '已取消' } }))
      } else if (q.op === 'mcp.list') reply([{ name: 'one', revision: 'r', transport: 'http' }])
      else if (q.method === 'DELETE')
        return JSON.stringify({ failure: { code: 'denied', message: '已撤销' } })
      else {
        const msg = JSON.parse(q.body)
        if (msg.method === 'tools/call') {
          waiting = q.id
          ask.resolve()
        } else
          reply({
            session: 's',
            message: {
              jsonrpc: '2.0',
              id: msg.id,
              result:
                msg.method === 'initialize'
                  ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
                  : { tools: [{ name: 't', inputSchema: { type: 'object' } }] },
            },
          })
      }
      return '{}'
    },
  })
  const service = await openMobileMcp('w')
  const abort = new AbortController()
  try {
    const operation = service.tools[0]!.fn(
      {},
      { ...baseCtx('w'), emit: () => {}, signal: abort.signal },
    )
    await ask.promise
    abort.abort()
    expect((await operation).status).toBe('failure')
    expect(cancelled).toBe(waiting)
  } finally {
    await service.release()
  }
})

test('移动 MCP 资源不依赖进程或本机文件模块', async () => {
  const build = await Bun.build({
    entrypoints: [`${import.meta.dir}/../Local/mcp.ts`],
    target: 'browser',
    format: 'iife',
    plugins: [
      {
        name: 'boundary',
        setup(builder) {
          builder.onResolve({ filter: /^(node|bun):/ }, ({ path }) => {
            throw Error(path)
          })
        },
      },
    ],
  })
  expect(build.success).toBe(true)
  expect(await build.outputs[0]!.text()).not.toContain('Bun.')
})
