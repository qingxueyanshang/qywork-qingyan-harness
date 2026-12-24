/**
 * 按需工具的桩定义、`load_tool` 与执行前的参数核对。
 *
 * 覆盖范围：`tool-pool.ts` 全部，以及 `agent/registry.ts` 中按需工具的 `schemas()` 与 `execute()` 分支。
 *
 * 锁定的行为是两条：完整定义不进入请求（失效时费用不变而不报错）；读取定义不改变工具表（失效时缓存整段不命中而不报错）。
 */

import { describe, expect, test } from 'bun:test'
import type { ToolContext, ToolSpec } from '@qywork/agent'
import { Ports, provide, ToolRegistry, toolMessageContent } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { MediaOutput } from '@qywork/core'
import { MediaPort } from './generate/port.ts'
import { generateImageTool } from './generate.ts'
import { MEDIA_TOOLS, registerToolCatalog } from './index.ts'
import {
  deferExternal,
  EXTERNAL_SCHEMA_BUDGET_TOKENS,
  externalSchemaTokens,
  makeLoadToolTool,
} from './tool-pool.ts'

function fakeTool(name: string, description = '一个外部工具'): ToolSpec {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' }, n: { type: 'integer' } },
      required: ['q'],
      additionalProperties: false,
    },
    verb: '调用',
    category: 'mcp_call',
    facet: 'MCP demo',
    summary: description,
    permissionEffect: 'execute',
    fn: async (args) => ({ status: 'success', message: `ok ${JSON.stringify(args)}` }),
  }
}

function ctx(): ToolContext {
  return {
    workspaceRoot: 'C:/ws',
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

/** 一个常驻工具与两个按需工具，加上 `load_tool`。 */
function setup() {
  const registry = new ToolRegistry()
  registry.register(fakeTool('mcp__demo__resident', '常驻的工具'))
  registry.register(deferExternal(fakeTool('mcp__demo__a', '查询甲\n第二行说明')))
  registry.register(deferExternal(fakeTool('mcp__demo__b', '查询乙')))
  const load = makeLoadToolTool(registry)
  registry.register(load)
  return { registry, load }
}

describe('桩定义', () => {
  test('按需工具在请求中只有名称、一句用途与任意对象参数，不以 strict 发送', () => {
    const { registry } = setup()
    const stub = registry.schemas().find((s) => s.name === 'mcp__demo__a')
    expect(stub?.description).toBe('查询甲。调用前先用 load_tool 读取完整定义。')
    expect(registry.get('load_tool')?.description).toContain(
      '「调用前先用 load_tool 读取完整定义。」',
    )
    expect(stub?.description).not.toContain('第二行说明')
    expect(stub?.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: true })
    expect(stub?.strict).toBe(false)
    // 常驻工具照常携带完整定义。
    const resident = registry.schemas().find((s) => s.name === 'mcp__demo__resident')
    expect(resident?.parameters).toEqual(fakeTool('x').parameters)
  })
})

describe('load_tool', () => {
  /** 原始失败形状：加载即修改工具表，工具表位于请求最前部，该次请求整段不命中缓存。 */
  test('返回完整定义，工具表逐字节不变', async () => {
    const { registry, load } = setup()
    const before = JSON.stringify(registry.schemas())
    const out = await load.fn({ names: ['mcp__demo__a', 'mcp__demo__b'] }, ctx())
    expect(out.status).toBe('success')
    expect(out.message).toContain('## mcp__demo__a\n查询甲\n第二行说明')
    expect(out.message).toContain('"required":["q"]')
    expect(out.message).toContain('## mcp__demo__b')
    expect(JSON.stringify(registry.schemas())).toBe(before)
    expect(out.data?.loaded).toEqual(['mcp__demo__a', 'mcp__demo__b'])
  })

  /** 生成工具的参数表依配置变化，随定义按读取时的配置返回，不写入每一轮的快照。 */
  test('读取生成工具时一并返回该类别当前配置的参数表', async () => {
    const registry = new ToolRegistry()
    registry.register(generateImageTool)
    const load = makeLoadToolTool(registry)
    const asked: string[] = []
    const media: MediaPort = {
      displayName: () => undefined,
      parameterTable: (output) => {
        asked.push(output)
        return '## 当前可用的图像模型与参数\n- 名称「图像甲」'
      },
      generate: async () => ({ ok: false, message: '不调用' }),
    }
    const out = await load.fn(
      { names: ['generate_image'] },
      { ...ctx(), port: new Ports([provide(MediaPort, media)]).get },
    )
    expect(out.message).toContain('## generate_image')
    expect(out.message).toContain('名称「图像甲」')
    expect(asked).toEqual(['image'])
  })

  test('常驻工具如实说明完整定义已在工具表中', async () => {
    const { load } = setup()
    const out = await load.fn({ names: ['mcp__demo__resident'] }, ctx())
    expect(out.status).toBe('success')
    expect(out.message).toContain('mcp__demo__resident 的完整定义已在工具表中')
  })

  /** 只返回「未找到」时模型只能推测；给出候选后，它在下一轮即可自行修正（与 `read_skill` 相同）。 */
  test('名称写错时列出按需工具的名称', async () => {
    const { load } = setup()
    const out = await load.fn({ names: ['mcp__demo__x'] }, ctx())
    expect(out.status).toBe('failure')
    expect(out.message).toContain('工具表中没有：mcp__demo__x')
    expect(out.message).toContain('按需工具：mcp__demo__a、mcp__demo__b')
  })

  test('names 为空是参数错误', async () => {
    const { load } = setup()
    const out = await load.fn({ names: [] }, ctx())
    expect(out).toMatchObject({ status: 'failure', errorKind: 'invalid_args' })
  })
})

describe('执行前按完整定义核对参数', () => {
  test('参数符合定义时照常执行', async () => {
    const { registry } = setup()
    const out = await registry.execute('mcp__demo__a', { q: '关键词', n: 2 }, ctx())
    expect(out).toMatchObject({ status: 'success', message: 'ok {"q":"关键词","n":2}' })
  })

  /** 原始失败形状：桩定义不约束参数，模型未读取定义时按推测的参数名调用，工具忽略未声明的参数后按缺省执行。 */
  test('未声明的参数、类型不符时不执行，报错附完整定义', async () => {
    const { registry } = setup()
    const out = await registry.execute('mcp__demo__a', { q: '关键词', query: 'x', n: '2.5' }, ctx())
    expect(out).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'invalid_tool_arguments',
    })
    expect(out.message).toContain('参数 不接受 query')
    expect(out.message).toContain('参数.n 应为整数，收到字符串')
    expect(String(out.data?.definition)).toStartWith('## mcp__demo__a\n')
  })

  /**
   * 原始失败形状：完整定义写在 `message` 中，界面的错误段与工作流卡片显示整份工具说明与 JSON Schema。
   * `message` 只写错误原因；定义仍经信封的 `result` 送达模型。
   */
  test('界面显示的 message 不含完整定义，模型可见内容含完整定义', async () => {
    const { registry } = setup()
    const out = await registry.execute('mcp__demo__a', { q: '关键词', n: '2.5' }, ctx())
    expect(out.message).toBe(
      '工具 mcp__demo__a 的参数不符合定义，未执行：参数.n 应为整数，收到字符串。',
    )
    const visible = toolMessageContent('mcp__demo__a', out)
    expect(typeof visible).toBe('string')
    const envelope = JSON.parse(visible as string)
    expect(envelope.summary).toBe(out.message)
    expect(envelope.result.definition).toContain('参数定义（JSON Schema）：')
    expect(envelope.result.definition).toContain('"required":["q"]')
  })

  /** 两种写法在常驻工具上由 strict 约束或适配器还原，按需工具在执行前按完整定义还原（`normalizeArgs`）。 */
  test('可选参数写为 null、字符串参数写为对象时按定义还原后执行', async () => {
    const registry = new ToolRegistry()
    const received: Record<string, unknown>[] = []
    registry.register(
      deferExternal({
        ...fakeTool('mcp__demo__json'),
        parameters: {
          type: 'object',
          properties: { json: { type: 'string' }, id: { type: 'string' } },
          required: ['json'],
          additionalProperties: false,
        },
        fn: async (args) => {
          received.push(args)
          return { status: 'success', message: 'ok' }
        },
      }),
    )
    const out = await registry.execute('mcp__demo__json', { json: { a: 1 }, id: null }, ctx())
    expect(out.status).toBe('success')
    expect(received).toEqual([{ json: '{"a":1}' }])
  })

  /** 原始失败形状：调用按需的 workflow 时整数参数写为数字文本（`"maxConcurrent": "3"`），按「应为整数，收到字符串」被拒绝。 */
  test('整数参数以数字文本到达时按定义还原后执行', async () => {
    const { registry } = setup()
    const out = await registry.execute('mcp__demo__a', { q: '关键词', n: '3' }, ctx())
    expect(out).toMatchObject({ status: 'success', message: 'ok {"q":"关键词","n":3}' })
  })

  /** 原始失败形状：经 Anthropic 协议调用按需工具时数组参数以 JSON 文本到达，按「应为数组，收到字符串」连续被拒绝。 */
  test('数组参数以 JSON 文本到达时按定义还原后执行', async () => {
    const registry = new ToolRegistry()
    const received: Record<string, unknown>[] = []
    registry.register(
      deferExternal({
        ...fakeTool('mcp__demo__images'),
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string' },
            images: { type: 'array', items: { type: 'string' } },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
        fn: async (args) => {
          received.push(args)
          return { status: 'success', message: 'ok' }
        },
      }),
    )
    const out = await registry.execute(
      'mcp__demo__images',
      { prompt: '换成蓝色背景', images: '["ref/idphoto_original.jpg"]' },
      ctx(),
    )
    expect(out.status).toBe('success')
    expect(received).toEqual([{ prompt: '换成蓝色背景', images: ['ref/idphoto_original.jpg'] }])
  })

  test('缺少必填参数时报错同样附完整定义', async () => {
    const { registry } = setup()
    const out = await registry.execute('mcp__demo__a', {}, ctx())
    expect(out).toMatchObject({ status: 'failure', executed: false })
    expect(out.message).toBe('工具 mcp__demo__a 缺少必填参数：q。请按工具定义传入 JSON 参数。')
    expect(String(out.data?.definition)).toStartWith('## mcp__demo__a\n')
  })
})

describe('外部工具的一句用途', () => {
  const briefOf = (description: string) =>
    deferExternal(fakeTool('mcp__x__t', description)).deferred?.brief

  /** 复现原始失败形状：第三方说明以空行或 `## Overview` 开头时，工具表中该工具只剩名称，模型无法判断是否需要它。 */
  test('跳过空行与标题行，取第一行有内容的文本', () => {
    expect(briefOf('\n\nSearch repositories.')).toBe('Search repositories.')
    expect(briefOf('## Overview\n\nSearch repositories.')).toBe('Search repositories.')
  })

  /** 第三方说明可能包含多段，不截断时一句用途本身就会增长到数百字。 */
  test('只取首行并截断', () => {
    expect(briefOf(`第一行\n第二行`)).toBe('第一行')
    expect(briefOf('长'.repeat(500))?.length).toBeLessThanOrEqual(101)
  })
})

describe('内置工具分档', () => {
  /**
   * 两类按需：使用率低于 1% 的通用工具（账本 60 天 218,559 次工具调用：read_goal 32 次、update_goal 9 次、
   * pause_run 2 次、get_viewing 17 次、stop_subagent 54 次、wait_subagents 1,021 次、read_memory 1,099 次、read_skill 503 次），
   * 以及领域工具（画布、Office、工作流）：是否使用取决于用户的业务领域，本机近 60 天 638 个会话中约九成不使用画布工具。
   * 常驻只保留高频通用工具与 load_tool。
   */
  test('按需的内置工具恰为下列各项（低使用率工具、生成工具与画布、Office、工作流领域工具），高频通用工具与 load_tool 常驻', () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, Object.keys(MEDIA_TOOLS) as MediaOutput[])
    const deferred = registry
      .list()
      .filter((s) => s.deferred)
      .map((s) => s.name)
      .sort()
    expect(registry.schemas()).toHaveLength(72)
    expect(deferred).toEqual(
      [
        'browser_act',
        'browser_download',
        'browser_navigate',
        'browser_observe',
        'browser_tabs',
        'browser_upload',
        'browser_wait',
        'desktop_act',
        'desktop_act_sequence',
        'desktop_observe',
        'desktop_wait',
        'desktop_windows',
        'cancel_canvas',
        'capture_canvas_frame',
        'create_canvas',
        'create_schedule',
        'define_role',
        'delete_memory',
        'delete_schedule',
        'edit_canvas',
        'enable_mcp_server',
        'export_timeline',
        'generate_audio',
        'generate_image',
        'generate_video',
        'get_viewing',
        'import_skill',
        'install_plugin',
        'list_schedules',
        'move_mcp_server',
        'move_memory',
        'move_skill',
        'personalize',
        'pause_run',
        'pet',
        'read_canvas',
        'read_goal',
        'read_memory',
        'read_office',
        'read_office_guide',
        'read_skill',
        'retrieve_canvas',
        'retrieve_media',
        'open_in_panel',
        'new_conversation',
        'write_memory',
        'subagent',
        'run_canvas',
        'square',
        'stop_subagent',
        'update_goal',
        'view_office',
        'export_office_pdf',
        'wait_subagents',
        'workflow',
        'write_mcp_server',
        'write_office',
        'write_skill',
      ].sort(),
    )
    for (const name of [
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'glob',
      'grep',
      'run_command',
      'background_command',
      'read_resource',
      'read_history',
      'write_todos',
      'web_search',
      'web_fetch',
      'load_tool',
    ]) {
      const spec = registry.get(name)!
      expect(spec.deferred).toBeUndefined()
      expect(registry.schemas().find((s) => s.name === name)).toMatchObject({
        description: spec.description,
        parameters: spec.parameters,
        strict: true,
      })
    }
  })

  test('新增按需项按原名加载与校验，非法参数不执行，合法参数仍须经权限裁决', async () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, ['image'])
    const names = [
      'retrieve_media',
      'open_in_panel',
      'new_conversation',
      'write_memory',
      'subagent',
    ]
    const before = JSON.stringify(registry.schemas())
    const result = await registry.execute('load_tool', { names }, ctx())
    for (const name of names)
      expect(result.message).toContain(JSON.stringify(registry.get(name)!.parameters))
    for (const [name, args] of [
      ['open_in_panel', {}],
      ['open_in_panel', { path: 'a', workbench: 'p/w' }],
      ['write_memory', {}],
      ['new_conversation', { title: 't' }],
      ['retrieve_media', { type: 'other' }],
      ['subagent', { model: 1 }],
    ] as const) {
      expect(await registry.execute(name, args, ctx())).toMatchObject({
        status: 'failure',
        executed: false,
      })
    }
    const asked: string[] = []
    const denied = await registry.execute(
      'subagent',
      { name: 'helper', task: '核对', model: null },
      {
        ...ctx(),
        requestPermission: async (call) => {
          asked.push(call.toolName)
          return { allowed: false, reason: '拒绝' }
        },
      },
    )
    expect(asked).toEqual(['subagent'])
    expect(denied.executed).toBe(false)
    expect(JSON.stringify(registry.schemas())).toBe(before)
  })

  test('同批加载浏览器与桌面动作后，工具表不变，完整参数及权限仍可用', async () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, null)
    const names = ['browser_act', 'desktop_act']
    const before = JSON.stringify(registry.schemas())
    const r = await registry.execute('load_tool', { names }, ctx())
    expect(r.status).toBe('success')
    for (const name of names) {
      const tool = registry.get(name)!
      expect(r.message).toContain(name)
      expect(r.message).toContain(JSON.stringify(tool.parameters))
      expect(tool.permissionEffect).toBeDefined()
    }
    expect(JSON.stringify(registry.schemas())).toBe(before)
  })

  test('画布与生成关闭时，按需的画布工具与常驻的画布工具一样不注册', () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, null)
    for (const name of [
      'retrieve_canvas',
      'cancel_canvas',
      'export_timeline',
      'capture_canvas_frame',
    ]) {
      expect(registry.has(name)).toBe(false)
    }
  })

  /** 是否列出可分配给子 agent 的模型按 `registry.has('define_role' | 'subagent' | 'workflow')` 判断：按需工具仍在工具表中。 */
  test('按需工具仍在工具表中，按名称判断是否注册的调用方不受影响', () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, [])
    expect(registry.has('define_role')).toBe(true)
    expect(registry.schemas().some((s) => s.name === 'define_role')).toBe(true)
  })

  /** MCP 配置的权限判定与界面上的工具卡都按工具名识别：按需工具调用时使用真实名称。 */
  test('按需工具的权限判定收到真实工具名', async () => {
    const registry = new ToolRegistry()
    registry.register(deferExternal({ ...fakeTool('mcp__demo__a'), permissionEffect: 'execute' }))
    const asked: string[] = []
    const out = await registry.execute(
      'mcp__demo__a',
      { q: 'x' },
      {
        ...ctx(),
        requestPermission: async (call) => {
          asked.push(call.toolName)
          return { allowed: true }
        },
      },
    )
    expect(out.status).toBe('success')
    expect(asked).toEqual(['mcp__demo__a'])
  })
})

describe('按量决策', () => {
  /**
   * 阈值判定的是总量而不是个数：实测中 sequential-thinking 一个工具即为 2016 token，
   * 按个数定档会把它判为小配置。
   */
  test('一个大工具即可超出预算', () => {
    const fat = fakeTool('mcp__x__fat', '参数说明'.repeat(EXTERNAL_SCHEMA_BUDGET_TOKENS))
    expect(externalSchemaTokens([fat], DEFAULT_DENSITY)).toBeGreaterThan(
      EXTERNAL_SCHEMA_BUDGET_TOKENS,
    )
  })

  test('几个小工具仍在预算内', () => {
    const small = ['a', 'b', 'c'].map((n) => fakeTool(`mcp__demo__${n}`))
    expect(externalSchemaTokens(small, DEFAULT_DENSITY)).toBeLessThan(EXTERNAL_SCHEMA_BUDGET_TOKENS)
  })

  test('空集合计为 0，不估算为非零值', () => {
    expect(externalSchemaTokens([], DEFAULT_DENSITY)).toBe(0)
  })
})
