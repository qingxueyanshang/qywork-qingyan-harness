/** 覆盖 catalog.ts 与 Chat、Responses 适配器的实际请求、思考回放、工具续轮和用量解析。 */
import { describe, expect, test } from 'bun:test'
import type { ResponseReasoning } from '@qywork/core'
import {
  applyTransportCapabilities,
  builtinCatalog,
  computeCost,
  lookupModel,
  priceAt,
} from '../catalog.ts'
import { buildAdapter } from '../factory.ts'
import type { ChatRequest, ProviderEvent } from '../types.ts'
import { buildInput } from './openai-responses.ts'

const reasoning: ResponseReasoning = {
  items: [{ type: 'reasoning', id: 'rs1', encrypted_content: 'opaque-ciphertext', summary: [] }],
  tokens: 0,
}
const tools = [
  {
    name: 'read_file',
    description: '读取文件',
    strict: true,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, offset: { type: 'integer' } },
      required: ['path'],
    },
  },
]

async function exchange(
  model: string,
  kind: 'openai_responses' | 'openai_chat_completions',
  frames: Record<string, unknown>[],
  request: Partial<ChatRequest> = {},
) {
  let body: Record<string, unknown> = {}
  let headers = new Headers()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      body = (await req.json()) as Record<string, unknown>
      headers = req.headers
      return new Response(frames.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    const adapter = buildAdapter({
      model,
      kind,
      apiKey: 'test',
      baseUrl: `http://127.0.0.1:${server.port}`,
    })
    const events: ProviderEvent[] = []
    for await (const ev of adapter.stream({
      model,
      system: [],
      messages: [{ role: 'user', content: '读取 a.ts' }],
      maxOutputTokens: null,
      tools,
      effort: 'high',
      cacheKey: 'stable-conversation',
      ...request,
    }))
      events.push(ev)
    return { body, headers, events }
  } finally {
    await server.stop(true)
  }
}

describe('MiniMax 与 Step 5 协议映射', () => {
  test('Chat 原生工具 schema、思考输出和工具续轮；Step 根级缓存命中只计一次', async () => {
    for (const model of ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'step-5-preview']) {
      const { body, events } = await exchange(
        model,
        'openai_chat_completions',
        [
          {
            choices: [
              {
                index: 0,
                delta: {
                  [model === 'step-5-preview' ? 'reasoning' : 'reasoning_content']: '先读取',
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'c2',
                      type: 'function',
                      function: { name: 'read_file', arguments: '{"path":"b.ts"}' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 591, completion_tokens: 120, cached_tokens: 512 },
          },
        ],
        {
          messages: [
            {
              role: 'assistant',
              content: '',
              reasoningContent: '历史思考',
              toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
            },
            { role: 'tool', toolCallId: 'c1', content: '内容' },
          ],
        },
      )
      expect(body.reasoning_effort).toBe('high')
      expect(body.thinking).toBeUndefined()
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: tools[0]!.name,
            description: tools[0]!.description,
            parameters: tools[0]!.parameters,
          },
        },
      ])
      expect(body.messages).toMatchObject([
        {
          role: 'assistant',
          reasoning_content: '历史思考',
          tool_calls: [{ id: 'c1', function: { arguments: '{"path":"a.ts"}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: '内容' },
      ])
      expect(events).toContainEqual({
        type: 'thinking_delta',
        delta: '先读取',
        at: expect.any(Number),
      })
      expect(events).toContainEqual({
        type: 'tool_calls',
        calls: [{ id: 'c2', name: 'read_file', arguments: { path: 'b.ts' } }],
        at: expect.any(Number),
      })
      const usage = events.find((e) => e.type === 'usage')
      expect(usage).toMatchObject({
        usage: { inputTokens: 79, cachedTokens: 512, outputTokens: 120, source: 'provider' },
      })
      // 79 × ¥7 + 512 × ¥0.7 + 120 × ¥20 = 3311.4 / 百万。
      if (model === 'step-5-preview' && usage?.type === 'usage')
        expect(computeCost(lookupModel(model, 'openai_chat_completions'), usage.usage)).toBe(
          0.003311,
        )
    }
  })

  test.each([
    ['MiniMax-M4', 262_144],
    ['MiniMax-M3.1-Flash', 524_288],
  ] as const)(
    '%s Responses 用 reasoning_text 数组回放，工具结果继续同一轮',
    async (model, limit) => {
      const { body, events } = await exchange(
        model,
        'openai_responses',
        [
          { type: 'response.reasoning_text.delta', delta: '接着读' },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                {
                  type: 'function_call',
                  call_id: 'c2',
                  name: 'read_file',
                  arguments: '{"path":"b.ts"}',
                },
              ],
            },
          },
        ],
        {
          effort: 'xhigh',
          maxOutputTokens: 600_000,
          messages: [
            { role: 'assistant', content: '计划', reasoningContent: '文本轮思考' },
            { role: 'user', content: '继续' },
            {
              role: 'assistant',
              content: '',
              reasoningContent: '工具轮思考',
              toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
            },
            { role: 'tool', toolCallId: 'c1', content: '内容' },
          ],
        },
      )
      expect(body.reasoning).toEqual({ effort: 'xhigh' })
      expect(body.max_output_tokens).toBe(limit)
      expect(body.prompt_cache_key).toBeUndefined()
      const input = body.input as Record<string, unknown>[]
      expect(input.filter((i) => i.type === 'reasoning')).toEqual([
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '文本轮思考' }] },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '工具轮思考' }] },
      ])
      expect(input).toContainEqual({ type: 'function_call_output', call_id: 'c1', output: '内容' })
      expect(body.tools).toEqual([
        {
          type: 'function',
          name: tools[0]!.name,
          description: tools[0]!.description,
          parameters: tools[0]!.parameters,
          strict: false,
        },
      ])
      expect(events).toContainEqual({
        type: 'thinking_delta',
        delta: '接着读',
        at: expect.any(Number),
      })
      expect(events).toContainEqual({
        type: 'tool_calls',
        calls: [{ id: 'c2', name: 'read_file', arguments: { path: 'b.ts' } }],
        at: expect.any(Number),
      })
    },
  )
})

test('Kimi K3.2 Flash 在 Chat 上发送所选思考档位，不申报未知的输出上限', async () => {
  const frames = [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]
  for (const effort of ['low', 'high', 'max'] as const) {
    const { body } = await exchange('kimi-k3.2-flash', 'openai_chat_completions', frames, {
      effort,
    })
    expect(body.reasoning_effort).toBe(effort)
    expect(body.thinking).toBeUndefined()
    expect(body.max_tokens).toBeUndefined()
    expect(body.max_completion_tokens).toBeUndefined()
  }
})

describe('GLM 5.3 与 Grok 4.7 官方协议映射', () => {
  test('FlashX 精确收录两协议；Responses 不借用 Chat 档位与视频能力', () => {
    expect(builtinCatalog().filter((s) => s.id === 'glm-5.3-flashx')).toHaveLength(2)
    const chat = lookupModel('glm-5.3-flashx', 'openai_chat_completions')
    expect(chat).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      vision: true,
      video: true,
      effortLevels: ['low', 'high', 'max'],
      chatReasoningProtocol: 'glm_preserved',
      pricing: { input: 2, output: 7, cacheRead: 0.57, currency: 'CNY' },
    })
    for (const id of ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx']) {
      const spec = lookupModel(id, 'openai_responses')
      expect(spec).toMatchObject({
        effortLevels: ['high', 'max'],
        reasoningEcho: 'reasoning_text_object',
        chatToolSchema: 'native',
        cacheRouting: 'prompt_cache_key',
        video: false,
      })
      expect(
        applyTransportCapabilities(spec, {
          effort: true,
          effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        }).effortLevels,
      ).toEqual(['high', 'max'])
    }
  })

  test('Grok 4.7 输入达到 200K 时整次请求价格翻倍，不虚构输出上限或 Fast API id', () => {
    for (const kind of ['openai_chat_completions', 'openai_responses'] as const) {
      const spec = lookupModel('grok-4.7', kind)
      expect(spec).toMatchObject({
        maxOutputTokens: null,
        contextWindow: 500_000,
        vision: true,
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
      })
      expect(priceAt(spec, { promptTokens: 199_999 })).toMatchObject({
        input: 2,
        output: 6,
        cacheRead: 0.5,
      })
      expect(priceAt(spec, { promptTokens: 200_000 })).toMatchObject({
        input: 4,
        output: 12,
        cacheRead: 1,
      })
    }
    expect(builtinCatalog().some((s) => s.id === 'grok-4.7-fast')).toBe(false)
  })

  test('Chat 请求保留工具可选字段；GLM 思考开关与 Grok 缓存头各用官方形状', async () => {
    const frames = [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]
    for (const model of ['glm-5.3-flashx', 'grok-4.7']) {
      const { body, headers } = await exchange(model, 'openai_chat_completions', frames)
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: tools[0]!.name,
            description: tools[0]!.description,
            parameters: tools[0]!.parameters,
          },
        },
      ])
      expect(body.reasoning_effort).toBe('high')
      expect(body.prompt_cache_key).toBeUndefined()
      if (model === 'glm-5.3-flashx')
        expect(body.thinking).toEqual({ type: 'enabled', clear_thinking: false })
      else expect(headers.get('x-grok-conv-id')).toBe('stable-conversation')
    }
  })

  test('GLM Responses 用单个 reasoning_text 对象、原生 schema 和独立缓存字段', async () => {
    const { body, events } = await exchange(
      'glm-5.3-flashx',
      'openai_responses',
      [
        { type: 'response.reasoning_text.delta', delta: '先读取文件' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [
              {
                type: 'function_call',
                call_id: 'c2',
                name: 'read_file',
                arguments: '{"path":"b.ts"}',
              },
            ],
          },
        },
      ],
      {
        effort: 'max',
        maxOutputTokens: 200_000,
        messages: [
          { role: 'assistant', content: '计划', reasoningContent: '历史思考' },
          { role: 'user', content: '继续' },
        ],
      },
    )
    expect(body.reasoning).toEqual({ effort: 'max' })
    expect(body.max_output_tokens).toBe(131_072)
    expect(body.prompt_cache_key).toBe('stable-conversation')
    expect(body.input).toEqual([
      { type: 'reasoning', content: { type: 'reasoning_text', text: '历史思考' } },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '计划' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
    ])
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: tools[0]!.name,
        description: tools[0]!.description,
        parameters: tools[0]!.parameters,
        strict: false,
      },
    ])
    expect(events).toContainEqual({
      type: 'tool_calls',
      calls: [
        {
          id: 'c2',
          name: 'read_file',
          arguments: { path: 'b.ts' },
        },
      ],
      at: expect.any(Number),
    })
  })

  test('Grok 完整快照替换此前密文，原样回传且不混入可见思考', async () => {
    const { body, events } = await exchange(
      'grok-4.7',
      'openai_responses',
      [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { ...reasoning.items[0], encrypted_content: 'old' },
        },
        { type: 'response.completed', response: { status: 'completed', output: reasoning.items } },
      ],
      {
        messages: [
          {
            role: 'assistant',
            content: '已读',
            responseReasoning: reasoning,
            toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
          },
          { role: 'tool', toolCallId: 'c1', content: '内容' },
        ],
      },
    )
    expect(body.prompt_cache_key).toBe('stable-conversation')
    expect(body.max_output_tokens).toBeUndefined()
    expect((body.input as unknown[])[0]).toEqual(reasoning.items[0])
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: tools[0]!.name,
        description: tools[0]!.description,
        parameters: tools[0]!.parameters,
        strict: false,
      },
    ])
    expect(events.filter((e) => e.type === 'response_reasoning')).toEqual([
      { type: 'response_reasoning', reasoning, at: expect.any(Number) },
    ])
    expect(events.some((e) => e.type === 'thinking_delta')).toBe(false)
  })

  test('无完整快照时使用 output_item.done；空快照不回放已撤销密文', async () => {
    for (const output of [undefined, []]) {
      const { events } = await exchange('grok-4.7', 'openai_responses', [
        { type: 'response.output_item.done', output_index: 0, item: reasoning.items[0] },
        {
          type: 'response.completed',
          response: { status: 'completed', ...(output ? { output } : {}) },
        },
      ])
      expect(events.filter((e) => e.type === 'response_reasoning')).toEqual(
        output ? [] : [{ type: 'response_reasoning', reasoning, at: expect.any(Number) }],
      )
    }
  })

  test('密文按协议声明原样回放；更换模型时的剥离在装配点执行', () => {
    const messages = [{ role: 'assistant' as const, content: '已读', responseReasoning: reasoning }]
    expect(
      buildInput(messages, 'encrypted_content', 'native').filter((i) => i.type === 'reasoning'),
    ).toEqual(reasoning.items)
    expect(buildInput(messages, 'none', 'native').some((i) => i.type === 'reasoning')).toBe(false)
  })

  test('Grok 4.6 与 4.5 在 Responses 上发送 prompt_cache_key、encrypted_content 与原生 schema', async () => {
    for (const model of ['grok-4.6', 'grok-4.5']) {
      const { body } = await exchange(
        model,
        'openai_responses',
        [{ type: 'response.completed', response: { status: 'completed', output: [] } }],
        {
          messages: [
            {
              role: 'assistant',
              content: '已读',
              responseReasoning: reasoning,
              toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
            },
            { role: 'tool', toolCallId: 'c1', content: '内容' },
          ],
        },
      )
      expect(body.prompt_cache_key).toBe('stable-conversation')
      expect(body.include).toEqual(['reasoning.encrypted_content'])
      expect((body.input as unknown[])[0]).toEqual(reasoning.items[0])
      expect(body.tools).toEqual([
        {
          type: 'function',
          name: tools[0]!.name,
          description: tools[0]!.description,
          parameters: tools[0]!.parameters,
          strict: false,
        },
      ])
    }
  })

  test('收敛默认契约后，Gemini 3.x、Kimi、GLM 5.2 与 MiniMax M3 在 Chat 上发送原生 schema 且不发送 prompt_cache_key', async () => {
    const frames = [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]
    for (const model of [
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
      'kimi-k3.2-flash',
      'kimi-k3.1-pro',
      'glm-5.2',
      'MiniMax-M3',
      'qwen3.7-flash',
    ]) {
      const { body } = await exchange(model, 'openai_chat_completions', frames)
      expect(body.prompt_cache_key).toBeUndefined()
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: tools[0]!.name,
            description: tools[0]!.description,
            parameters: tools[0]!.parameters,
          },
        },
      ])
    }
  })
})
