/** 覆盖 MCP 配置工具的参数、回执及迁移与启用的命令核验。 */
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import type { ToolContext } from '@qywork/agent'
import { Ports, provide, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { registerBuiltinTools } from './index.ts'
import { McpConfigPort } from './mcp-config/port.ts'
import { moveMcpServerTool, writeMcpServerTool } from './mcp-config.ts'

function ctx(mcpConfig: McpConfigPort): ToolContext {
  return {
    workspaceRoot: 'C:/workspace',
    conversationId: 'cv',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([provide(McpConfigPort, mcpConfig)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

describe('模型侧 MCP 配置工具', () => {
  test('只在装配 MCP 配置通道时注册', () => {
    const bare = new ToolRegistry()
    registerBuiltinTools(bare)
    expect(bare.get('write_mcp_server')).toBeUndefined()

    const ready = new ToolRegistry()
    registerBuiltinTools(ready, new Ports([provide(McpConfigPort, {} as McpConfigPort)]))
    expect(ready.get('write_mcp_server')).toBeDefined()
    expect(ready.get('move_mcp_server')).toBeDefined()
  })

  test('明确指定的 global 原样传给实际写入的端口', async () => {
    let received: unknown
    const result = await writeMcpServerTool.fn(
      { name: 'docs', config_json: '{"url":"https://example.com/mcp"}', scope: 'global' },
      ctx({
        writeServer: async (input) => {
          received = input
          return {
            ok: true,
            saved: true,
            activation: {
              connected: true,
              toolNames: ['mcp__docs__ping'],
              failures: [],
              inactive: [],
            },
            path: 'C:/home/.qywork/mcp.json',
            replaced: false,
          }
        },
        moveServer: async () => ({ ok: false }),
        commandLineOf: async () => null,
        enableServer: async () => ({ ok: false }),
      }),
    )
    expect(result.status).toBe('success')
    expect(received).toMatchObject({ name: 'docs', scope: 'global' })
  })

  test('config_json 直接传对象时按 JSON 文本交给端口；形状不符时不调用端口', async () => {
    const received: unknown[] = []
    const port: McpConfigPort = {
      writeServer: async (input: unknown) => {
        received.push(input)
        return { ok: true, saved: true, path: 'p', replaced: false }
      },
      moveServer: async () => ({ ok: false }),
      commandLineOf: async () => null,
      enableServer: async () => ({ ok: false }),
    }
    await writeMcpServerTool.fn(
      { name: 'docs', config_json: { url: 'https://example.com/mcp' }, scope: 'project' },
      ctx(port),
    )
    expect(received).toEqual([
      { name: 'docs', configJson: '{"url":"https://example.com/mcp"}', scope: 'project' },
    ])
    const bad = await writeMcpServerTool.fn(
      { name: 'docs', config_json: '["x"]', scope: 'project' },
      ctx(port),
    )
    expect(bad.message).toBe('config_json 须为 JSON 对象，收到的是数组')
    expect(received).toHaveLength(1)
  })

  test('迁移与启用在命令核验前拒绝其他项目，不使用当前项目的同名服务', async () => {
    const events: string[] = []
    const port: McpConfigPort = {
      writeServer: async () => ({ ok: false }),
      commandLineOf: async ({ scope }) => {
        events.push(`lookup:${scope}`)
        return 'fixture-command'
      },
      moveServer: async () => {
        events.push('move')
        return { ok: false }
      },
      enableServer: async () => {
        events.push('enable')
        return { ok: false }
      },
    }
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(McpConfigPort, port)]))
    const context: ToolContext = {
      ...ctx(port),
      workspaceRoot: resolve('current'),
      requestPermission: async ({ command }) => {
        events.push(`check:${command}`)
        return { allowed: false, reason: '测试拒绝执行' }
      },
    }
    for (const [tool, args] of [
      ['move_mcp_server', { name: 'same', from_scope: 'project', to_scope: 'global' }],
      ['enable_mcp_server', { name: 'same' }],
    ] as const) {
      const rejected = await registry.execute(
        tool,
        { ...args, target_project: resolve('other') },
        context,
      )
      expect(rejected).toMatchObject({ status: 'failure', executed: false })
      expect(rejected.message).toContain('目标项目的会话')
      expect(events).toEqual([])
      for (const local of [args, { ...args, target_project: context.workspaceRoot }]) {
        const denied = await registry.execute(tool, local, context)
        expect(denied).toMatchObject({ executed: false, errorKind: 'permission_denied' })
        expect(events.splice(0)).toEqual(['lookup:project', 'check:fixture-command'])
      }
    }
  })

  test('迁移是单个端口动作，不由模型拆成先写入再删除两步', async () => {
    let calls = 0
    const result = await moveMcpServerTool.fn(
      { name: 'docs', from_scope: 'project', to_scope: 'global' },
      ctx({
        writeServer: async () => ({ ok: false }),
        commandLineOf: async () => null,
        enableServer: async () => ({ ok: false }),
        moveServer: async (input) => {
          calls += 1
          expect(input).toEqual({ name: 'docs', fromScope: 'project', toScope: 'global' })
          return {
            ok: true,
            saved: true,
            activation: {
              connected: true,
              toolNames: ['mcp__docs__ping'],
              failures: [],
              inactive: [],
            },
            fromPath: 'project',
            toPath: 'global',
          }
        },
      }),
    )
    expect(result.status).toBe('success')
    expect(calls).toBe(1)
  })
})
