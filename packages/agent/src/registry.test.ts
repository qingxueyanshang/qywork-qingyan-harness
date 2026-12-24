/**
 * 工具名的 provider 约束、必填参数与唯一执行入口。
 *
 * 该问题由实测发现，且只在真实产物与真实 provider 下出现：
 * 安装 id 为 `demo.lines` 的插件（反向域名风格，清单文档推荐的写法）后，
 * 工具名为 `demo.lines__count`，此后每一轮 run 都被
 * `Invalid 'tools[0].function.name'` 400 拒绝，且错误信息不指明是哪个插件。
 *
 * 单元测试、typecheck、本地运行 agent 均能通过：内置工具名中没有点。
 */

import { describe, expect, test } from 'bun:test'
import {
  resolveAction,
  sanitizeToolName,
  TOOL_NAME_PATTERN,
  type ToolContext,
  ToolRegistry,
  type ToolSpec,
} from './registry.ts'

const spec = (name: string): ToolSpec => ({
  name,
  description: 'd',
  parameters: { type: 'object' },
  verb: '读取',
  category: 'context',
  facet: '测试',
  summary: '测试夹具',
  permissionEffect: 'read',
  fn: async () => ({ status: 'success', message: 'ok' }),
})

describe('注册期拒绝 provider 不接受的名称', () => {
  test('拒绝含点的名称：反向域名风格的插件 id 会产生点', () => {
    expect(() => new ToolRegistry().register(spec('demo.lines__count'))).toThrow('provider')
  })

  for (const bad of ['a:b', 'a/b', 'a b', 'a.b', '工具', 'a+b']) {
    test(`拒绝 ${JSON.stringify(bad)}`, () => {
      expect(() => new ToolRegistry().register(spec(bad))).toThrow()
    })
  }

  test('超过 64 字符时拒绝', () => {
    expect(() => new ToolRegistry().register(spec('a'.repeat(65)))).toThrow()
  })

  test('合法名称照常注册', () => {
    const r = new ToolRegistry()
    r.register(spec('read_file'))
    r.register(spec('mcp__github__create-issue'))
    expect(r.list()).toHaveLength(2)
  })
})

describe('执行入口 fail-closed', () => {
  test('缺少必填参数不会进入权限解析或工具函数，回执写明缺少的参数', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('read_file'),
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      verb: () => {
        throw new Error('缺少必填参数时不应进入动作解析')
      },
      fn: async () => {
        throw new Error('缺少必填参数时不应执行工具')
      },
    })
    const out = await r.execute('read_file', {}, {} as ToolContext)
    expect(out).toEqual({
      status: 'failure',
      executed: false,
      message: '工具 read_file 缺少必填参数：path。请按工具定义传入 JSON 参数。',
      errorKind: 'invalid_tool_arguments',
    })
  })

  test('缺少必填参数时列出 schema 未声明的已传参数', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('run_command'),
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
        additionalProperties: false,
      },
      fn: async () => {
        throw new Error('缺少必填参数时不应执行工具')
      },
    })
    const out = await r.execute('run_command', { Command: 'echo ok' }, {} as ToolContext)
    expect(out).toEqual({
      status: 'failure',
      executed: false,
      message:
        '工具 run_command 缺少必填参数：command。收到未知参数：Command。请按工具定义传入 JSON 参数。',
      errorKind: 'invalid_tool_arguments',
    })
  })

  test('schema 未禁止额外属性时不提示未知参数', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('read_file'),
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      fn: async () => {
        throw new Error('缺少必填参数时不应执行工具')
      },
    })
    const out = await r.execute('read_file', { Path: 'a.ts' }, {} as ToolContext)
    expect(out).toEqual({
      status: 'failure',
      executed: false,
      message: '工具 read_file 缺少必填参数：path。请按工具定义传入 JSON 参数。',
      errorKind: 'invalid_tool_arguments',
    })
  })

  test('只校验注册 schema 的必填键，可选字段和合法无参工具照常执行', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('read_file'),
      permissionEffect: 'internal_control',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, limit: { type: 'integer' } },
        required: ['path'],
      },
      fn: async (args) => ({ status: 'success', message: 'ok', data: args }),
    })
    r.register({ ...spec('status'), permissionEffect: 'internal_control' })
    expect(
      await r.execute('read_file', { path: 'pelican-bike/index.html' }, {} as ToolContext),
    ).toMatchObject({
      status: 'success',
      executed: true,
      data: { path: 'pelican-bike/index.html' },
    })
    expect(await r.execute('status', {}, {} as ToolContext)).toMatchObject({
      status: 'success',
      executed: true,
    })
  })

  test('常驻工具的可选非空参数收到 null 时剥离该键，必填与可空参数保留原值', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('read_file'),
      permissionEffect: 'internal_control',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          line: { type: 'integer' },
          offset: { type: 'integer' },
          note: { type: ['string', 'null'] },
        },
        required: ['path'],
      },
      fn: async (args) => ({ status: 'success', message: 'ok', data: args }),
    })
    expect(
      await r.execute(
        'read_file',
        { path: 'a.ts', line: null, offset: 10, note: null },
        {} as ToolContext,
      ),
    ).toMatchObject({
      status: 'success',
      executed: true,
      data: { path: 'a.ts', offset: 10, note: null },
    })
  })

  test('声明了命令行的调用把命令传给权限裁决；未声明的调用不带该字段', async () => {
    const r = new ToolRegistry()
    r.register({
      ...spec('runner'),
      permissionEffect: 'execute',
      commandLine: (a) => String(a.cmd),
    })
    r.register({ ...spec('plain'), permissionEffect: 'write' })
    const seen: unknown[] = []
    const ctx = {
      requestPermission: async (call: unknown) => {
        seen.push(call)
        return { allowed: false as const, reason: '拒绝' }
      },
    } as unknown as ToolContext
    expect(await r.execute('runner', { cmd: 'ls' }, ctx)).toMatchObject({ executed: false })
    expect(await r.execute('plain', {}, ctx)).toMatchObject({ executed: false })
    expect(seen).toEqual([
      { toolName: 'runner', args: { cmd: 'ls' }, command: 'ls' },
      { toolName: 'plain', args: {} },
    ])
  })

  /**
   * 原始失败形状：裁决读取会话的权限模式时账本损坏而抛出，异常越过执行器，整轮以失败结束，
   * 已登记「即将执行」的该调用被记为执行状态不明。
   */
  test('权限裁决抛出时返回未执行的结构化失败，不执行工具', async () => {
    const r = new ToolRegistry()
    let ran = false
    r.register({
      ...spec('writer'),
      permissionEffect: 'write',
      fn: async () => {
        ran = true
        return { status: 'success', message: 'ok' }
      },
    })
    const ctx = {
      requestPermission: async () => {
        throw new Error('steps.payload 无法解析')
      },
    } as unknown as ToolContext
    expect(await r.execute('writer', {}, ctx)).toEqual({
      status: 'failure',
      executed: false,
      message: '工具 writer 的权限裁决出错，未执行：steps.payload 无法解析',
      errorKind: 'permission_check_failed',
    })
    expect(ran).toBe(false)
  })

  test('注册表未命中返回未执行的结构化失败', async () => {
    const out = await new ToolRegistry().execute('missing_tool', {}, {} as unknown as ToolContext)
    expect(out).toEqual({
      status: 'failure',
      executed: false,
      message: '工具 missing_tool 未注册',
      errorKind: 'unregistered_tool_call',
    })
  })
})

describe('规范化', () => {
  test('非法字符统一替换为下划线', () => {
    expect(sanitizeToolName('demo.lines__count')).toBe('demo_lines__count')
    expect(sanitizeToolName('mcp__my.server__do:it')).toBe('mcp__my_server__do_it')
  })

  test('规范化结果必定能通过校验', () => {
    for (const raw of ['a.b', '中文工具', 'x/y z', '@scope/pkg__tool']) {
      expect(TOOL_NAME_PATTERN.test(sanitizeToolName(raw))).toBe(true)
    }
  })

  test('截断至 64 字符：provider 的上限同样是硬性限制', () => {
    expect(sanitizeToolName('x'.repeat(100))).toHaveLength(64)
  })

  /**
   * 规范化会产生重名。本用例锁定这一事实：生成名称的一方必须自行查重，
   * 不能假设规范化后的名称仍然唯一。
   */
  test('a.b 与 a_b 规范化后同名：调用方必须自行查重', () => {
    expect(sanitizeToolName('a.b')).toBe(sanitizeToolName('a_b'))
  })
})

/**
 * 动作语义的解析：动词由工具声明，动作由动词查表得出，开头由类目得出。
 *
 * 不要为注册表中未找到的工具返回默认值（如「读取 工具名」）：这会使一个可能执行写入、删除或命令的未知
 * 工具在卡片上显示「读取 xxx」，即编造一个具体且错误的动词。
 */
describe('动作语义按参数解析，不按工具名推测', () => {
  test('常量动词得出动作与开头，对象缺省取目标', () => {
    const a = resolveAction(
      { ...spec('read_thing'), targetExtractor: (x) => String(x.path) },
      { path: 'a.ts' },
    )
    expect(a).toEqual({
      kind: 'read',
      head: '会话读取',
      verb: '读取',
      object: 'a.ts',
      target: 'a.ts',
    })
  })

  test('函数动词能取得 args，动作随动词变化', () => {
    const s: ToolSpec = {
      ...spec('facade'),
      verb: (a) => (a.mode === 'rm' ? '删除' : '读取'),
    }
    expect(resolveAction(s, { mode: 'rm' }).kind).toBe('delete')
    expect(resolveAction(s, { mode: 'cat' }).kind).toBe('read')
  })

  /** 部分动作仅凭参数无法区分创建与更新，区别在于 ctx 中的既有状态；权限预检没有 ctx，同样须返回。 */
  test('函数动词能取得 ctx', () => {
    const s: ToolSpec = {
      ...spec('stateful'),
      verb: (_a, c) => (c?.state.get('has') ? '更新' : '创建'),
    }
    const c = { state: new Map([['has', true]]) } as unknown as ToolContext
    expect(resolveAction(s, {}).verb).toBe('创建')
    expect(resolveAction(s, {}, c).verb).toBe('更新')
    expect(resolveAction(s, {}, c).kind).toBe('edit')
  })

  test('声明了对象时显示对象而不是目标：目标可以是不透明编号', () => {
    const s: ToolSpec = {
      ...spec('tabbed'),
      targetExtractor: () => 'tab_7',
      object: () => '网页',
    }
    expect(resolveAction(s, {})).toMatchObject({ object: '网页', target: 'tab_7' })
  })
})

describe('Claude 原生延迟模式工具表', () => {
  function nativeRegistry(): ToolRegistry {
    const r = new ToolRegistry()
    r.register({ ...spec('load_tool'), description: '读取按需工具定义' })
    r.register({ ...spec('read_file'), description: '读取文件' })
    r.register({
      ...spec('notes'),
      description: '笔记工具的完整说明',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      deferred: { brief: '记一条笔记' },
    })
    r.register({
      ...spec('mcp__demo__ping'),
      description: '外部 server 的完整说明',
      deferred: { brief: '外部服务', external: true },
    })
    return r
  }

  test('内置按需工具发送完整定义并标记 deferLoading，外部工具保持桩定义', () => {
    const r = nativeRegistry()
    const normal = r.schemas()
    expect(normal.find((t) => t.name === 'notes')?.deferLoading).toBeUndefined()
    expect(normal.find((t) => t.name === 'notes')?.description).toContain('记一条笔记')

    const native = r.nativeSchemas()
    const notes = native.find((t) => t.name === 'notes')!
    expect(notes.description).toBe('笔记工具的完整说明')
    expect(notes.parameters).toEqual({ type: 'object', properties: { text: { type: 'string' } } })
    expect(notes.deferLoading).toBe(true)
    const external = native.find((t) => t.name === 'mcp__demo__ping')!
    expect(external.description).toContain('外部服务')
    expect(external.description).toContain('load_tool')
    expect(external.deferLoading).toBeUndefined()
    const loader = native.find((t) => t.name === 'load_tool')!
    expect(loader.description).toContain('当前按需工具')
    expect(loader.description).toContain('notes：记一条笔记')
    expect(loader.description).not.toContain('mcp__demo__ping')
  })

  test('工具注册变化后原生工具表缓存失效', () => {
    const r = nativeRegistry()
    expect(r.nativeSchemas().find((t) => t.name === 'notes')?.deferLoading).toBe(true)
    r.register({ ...spec('other'), description: '其他工具' })
    expect(r.nativeSchemas().map((t) => t.name)).toContain('other')
  })
})
