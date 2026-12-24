/** Claude 原生延迟加载的 `load_tool` 回执投影：引用生成、去重与失效回执保留。 */

import { describe, expect, test } from 'bun:test'
import type { ChatRequest, WireMessage } from '@qywork/ai'
import { AgentLoop, type ToolContext } from '../index.ts'
import { deferredDefinition, ToolRegistry, type ToolSpec } from '../registry.ts'
import { baseCtx, call, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'
import { projectNativeLoads } from './request.ts'

const base = (name: string): ToolSpec => ({
  name,
  description: `${name} 的完整说明`,
  parameters: { type: 'object', properties: { text: { type: 'string' } } },
  verb: '读取',
  category: 'context',
  facet: '测试',
  summary: '测试夹具',
  permissionEffect: 'read',
  fn: async () => ({ status: 'success', message: 'ok' }),
})

function receipt(summary: string, loaded: string[]): string {
  return JSON.stringify({
    tool: 'load_tool',
    status: 'success',
    executed: true,
    summary,
    result: { loaded, definitionVersion: 'v' },
  })
}

function toolMessages(...contents: string[]): WireMessage[] {
  return contents.map((content, i) => ({
    role: 'tool',
    toolCallId: `c${i}`,
    content,
  }))
}

describe('Claude 原生延迟工具引用投影', () => {
  test('成功回执里的内置按需工具定义换成 toolReferences，重复加载不重复引用', () => {
    const registry = new ToolRegistry()
    const notes = { ...base('notes'), deferred: { brief: '记笔记' } }
    registry.register(notes)
    const definition = deferredDefinition(notes)
    const summary = `以下工具现在可以按定义直接调用：${definition}`
    const messages = toolMessages(receipt(summary, ['notes']), receipt(summary, ['notes']))

    const out = projectNativeLoads(messages, {
      registry,
      definitionTokens: (name) => (name === 'notes' ? 123 : 0),
    })
    const first = out[0]!
    expect(first.toolReferences).toEqual(['notes'])
    expect(first._toolReferenceTokens).toBe(123)
    expect(JSON.parse(first.content as string).summary).toBe('以下工具已加载：notes。')

    const second = out[1]!
    expect(second.toolReferences).toBeUndefined()
    expect(second._toolReferenceTokens).toBeUndefined()
    expect(JSON.parse(second.content as string).summary).toBe('以下工具已加载：notes。')
  })

  test('外部工具不生成引用，完整定义仍保留在文本中', () => {
    const registry = new ToolRegistry()
    const ext = {
      ...base('mcp__demo__ping'),
      deferred: { brief: '外部工具', external: true as const },
    }
    registry.register(ext)
    const summary = `以下工具现在可以按定义直接调用：${deferredDefinition(ext)}`
    const messages = toolMessages(receipt(summary, ['mcp__demo__ping']))
    const out = projectNativeLoads(messages, { registry })
    expect(out[0]).toBe(messages[0])
    expect(out[0]!.toolReferences).toBeUndefined()
  })

  test('当前定义与回执中的文本不一致时保持原回执，不发送失效引用', () => {
    const registry = new ToolRegistry()
    registry.register({
      ...base('notes'),
      description: '更新后的说明',
      deferred: { brief: '记笔记' },
    })
    const oldSummary =
      '以下工具现在可以按定义直接调用：\\n## notes\\n旧说明\\n参数定义（JSON Schema）：{}'
    const messages = toolMessages(receipt(oldSummary, ['notes']))
    const out = projectNativeLoads(messages, { registry })
    expect(out[0]).toBe(messages[0])
    expect(out[0]!.toolReferences).toBeUndefined()
  })
})

describe('AgentLoop 原生延迟工具模式', () => {
  test('支持原生延迟的适配器使用原生工具表，加载回执在下一轮带上 toolReferences，工具表不变', async () => {
    const registry = new ToolRegistry()
    const notes = { ...base('notes'), deferred: { brief: '记笔记' } }
    registry.register(notes)
    registry.register({
      ...base('load_tool'),
      fn: async (args) => {
        const names = Array.isArray(args.names) ? args.names.map(String) : []
        const specs = names
          .map((n) => registry.get(n))
          .filter((s): s is ToolSpec => Boolean(s?.deferred))
        return {
          status: 'success',
          message: `以下工具现在可以按定义直接调用：${specs.map((s) => deferredDefinition(s)).join('\n')}`,
          data: { loaded: specs.map((s) => s.name) },
        }
      },
    })

    const captured: ChatRequest[] = []
    const inner = fakeAdapter([[call('load_tool', { names: ['notes'] })], null])
    const adapter = {
      ...inner,
      supportsDeferredTools: true,
      async *stream(req: ChatRequest) {
        captured.push(req)
        yield* inner.stream(req)
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 's',
      persist: noopPersistence(),
      makeToolContext: (runId) =>
        ({
          ...baseCtx(runId),
          emit: () => {},
        }) as ToolContext,
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId: 'rn_native' as never,
      history: [],
      signal: new AbortController().signal,
    })) {
      // 运行完成即可。
    }
    expect(captured).toHaveLength(2)
    const first = captured[0]!
    const second = captured[1]!
    expect(first.tools.find((t) => t.name === 'notes')?.deferLoading).toBe(true)
    expect(first.tools.find((t) => t.name === 'load_tool')?.description).toContain('notes：记笔记')
    expect(second.tools).toBe(first.tools)
    const loaded = second.messages.find((m) => m.role === 'tool')
    expect(loaded?.toolReferences).toEqual(['notes'])
    expect(JSON.parse(loaded?.content as string).summary).toBe('以下工具已加载：notes。')
  })
})
