/**
 * 覆盖 `anthropic-progress.ts` 的展示分段与 `anthropic.ts` 的请求体装配、流解析：工具结果（含图片块）转换为 Messages 协议的
 * wire 形状，原生思考块（签名、密文、位置）的采集与原位回放。启动本机 server 作为端点，
 * 原样保存收到的 body：公共层测试只能证明图片块存在，无法证明最后一个
 * serializer 未改变形状或丢失块。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { EffortLevel, StepId } from '@qywork/core'
import { lookupModel } from '../catalog.ts'
import { buildAdapter } from '../factory.ts'
import { estimateRequestForSpec } from '../policy.ts'
import { REQUEST_FIELDS } from '../request-fields.ts'
import { estimateJson, estimateRequest } from '../tokens.ts'
import type {
  ChatRequest,
  ProviderEvent,
  ProviderProfile,
  ToolSchema,
  WireMessage,
} from '../types.ts'
import { MAX_CACHE_BREAKPOINTS } from './anthropic.ts'
import { anthropicProgress, stepProgress, thinkingSource } from './anthropic-progress.ts'

const bodies: Record<string, unknown>[] = []
const requestHeaders: Headers[] = []
let lastEvents: ProviderEvent[] = []
let server: ReturnType<typeof Bun.serve>
let base = ''
/** 端点本次返回的事件流；采集用例临时替换，结束时还原。 */
let reply = ''

/** SDK 可完整读取的最小事件流：一段正文与 end_turn 终态。 */
const SSE = [
  'event: message_start',
  `data: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  })}`,
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n')

beforeAll(() => {
  reply = SSE
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      requestHeaders.push(new Headers(req.headers))
      bodies.push((await req.json()) as Record<string, unknown>)
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

async function send(
  messages: WireMessage[],
  effort?: EffortLevel,
  model = 'claude-opus-5',
  transport?: ProviderProfile['transport'],
  extra: Partial<ChatRequest> = {},
): Promise<Record<string, unknown>> {
  bodies.length = 0
  const profile: ProviderProfile = {
    kind: 'anthropic_messages',
    apiKey: 'sk-x',
    model,
    baseUrl: base,
    ...(transport ? { transport } : {}),
  }
  const adapter = buildAdapter(profile)
  lastEvents = []
  for await (const event of adapter.stream({
    model,
    system: [],
    messages,
    tools: [],
    maxOutputTokens: 64,
    ...(effort ? { effort } : {}),
    ...extra,
    signal: new AbortController().signal,
  })) {
    lastEvents.push(event)
  }
  return bodies[0]!
}

test('云端请求携带会话编号请求头，直连请求不带', async () => {
  await send([{ role: 'user', content: 'hi' }], undefined, 'claude-opus-5', undefined, {
    cacheKey: 'cv_0123456789abcdefghij',
    cloudAttempt: () => ({ requestId: 'r', groupId: 'g', branch: 'b' }),
  })
  expect(requestHeaders.at(-1)?.get('x-qywork-session-id')).toBe('cv_0123456789abcdefghij')

  await send([{ role: 'user', content: 'hi' }])
  expect(requestHeaders.at(-1)?.get('x-qywork-session-id')).toBeNull()
})

describe('思考档位严格遵守用户选择', () => {
  test.each(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5'])(
    '%s 发送五档自适应思考与摘要，未选择或不支持的档位使用默认值',
    async (model) => {
      for (const effort of [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
        undefined,
        'minimal',
      ] as const) {
        const body = await send([{ role: 'user', content: 'hi' }], effort, model, {
          thinking: 'always_on',
        })
        expect(body.model).toBe(model)
        expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
        expect(body.output_config).toEqual(effort && effort !== 'minimal' ? { effort } : undefined)
        expect(body.max_tokens).toBe(16_000)
        for (const field of ['temperature', 'top_p', 'top_k', 'tool_choice']) {
          expect(body).not.toHaveProperty(field)
        }
      }
    },
  )

  test('Claude 恒开思考模型请求摘要，旧检测记录不覆盖模型库声明', async () => {
    for (const model of ['claude-opus-5-5', 'claude-fable-5-1', 'claude-fable-5']) {
      for (const effort of ['medium', 'xhigh'] as const) {
        const body = await send([{ role: 'user', content: 'hi' }], effort, model, {
          thinking: 'always_on',
        })
        expect(body.model).toBe(model)
        expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
        expect(body.output_config).toEqual({ effort })
      }
    }
  })

  test('MiMo 按 Messages 形状回传文本轮与工具轮思考，不发送虚构的强度参数', async () => {
    const body = await send(
      [
        { role: 'user', content: '开始' },
        { role: 'assistant', content: '计划', reasoningContent: '第一轮思考' },
        { role: 'user', content: '继续' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: '工具轮思考',
          toolCalls: [
            { id: 'c1', name: 'read_file', arguments: { path: 'pelican-bike/index.html' } },
          ],
        },
        { role: 'tool', toolCallId: 'c1', content: '内容' },
      ],
      'high',
      'mimo-v2.6-pro',
    )
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('output_config')
    expect(body.messages).toMatchObject([
      { role: 'user' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '第一轮思考' },
          { type: 'text', text: '计划' },
        ],
      },
      { role: 'user' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '工具轮思考' },
          {
            type: 'tool_use',
            id: 'c1',
            name: 'read_file',
            input: { path: 'pelican-bike/index.html' },
          },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '内容' }] },
    ])
  })

  test('MiniMax 和 Step 的 Messages 档位与工具结果按原生协议发送', async () => {
    for (const model of ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'step-5-preview']) {
      for (const effort of lookupModel(model, 'anthropic_messages').effortLevels) {
        const body = await send(
          [
            { role: 'user', content: '开始' },
            {
              role: 'assistant',
              content: '',
              reasoningContent: '先读文件',
              toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
            },
            { role: 'tool', toolCallId: 'c1', content: '内容' },
          ],
          effort,
          model,
        )
        expect(body.thinking).toBeUndefined()
        expect(body.output_config).toEqual({ effort })
        // send 只申请 64 token，思考恒开时按适配器既有规则预留至 16K。
        expect(body.max_tokens).toBe(16_000)
        const history = body.messages as { content: Record<string, unknown>[] }[]
        expect(history[1]?.content).toContainEqual({
          type: 'tool_use',
          id: 'c1',
          name: 'read_file',
          input: { path: 'a.ts' },
        })
        expect(history[2]?.content).toEqual([
          { type: 'tool_result', tool_use_id: 'c1', content: '内容' },
        ])
        if (model !== 'step-5-preview')
          expect(history[1]?.content[0]).toEqual({ type: 'thinking', thinking: '先读文件' })
      }
    }
  })

  test('DeepSeek 三档使用 output_config，并完整回传文本轮和工具轮思考', async () => {
    const messages: WireMessage[] = [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答', reasoningContent: '第一轮思考' },
      { role: 'user', content: '查一下' },
      {
        role: 'assistant',
        content: '',
        reasoningContent: '工具轮思考',
        toolCalls: [{ id: 'call_1', name: 'lookup', arguments: {} }],
      },
      { role: 'tool', content: '结果', toolCallId: 'call_1' },
    ]
    for (const effort of ['low', 'high', 'max'] as const) {
      const body = await send(messages, effort, 'deepseek-flash')
      expect(body.output_config).toEqual({ effort })
      expect(body.thinking).toBeUndefined()
      const history = body.messages as { content: Record<string, unknown>[] }[]
      expect(history[1]?.content).toEqual([
        { type: 'thinking', thinking: '第一轮思考' },
        { type: 'text', text: '第一答' },
      ])
      expect(history[3]?.content[0]).toEqual({ type: 'thinking', thinking: '工具轮思考' })
    }
  })

  test('message_start 早于模型内容进入遥测', async () => {
    await send([{ role: 'user', content: 'hi' }])
    const started = lastEvents.findIndex((e) => e.type === 'response_started')
    const content = lastEvents.findIndex(
      (e) => e.type === 'thinking_delta' || e.type === 'text_delta',
    )
    expect(started).toBeGreaterThan(0)
    expect(content).toBeGreaterThan(started)
  })

  test('模型明确支持的档位原样发送', async () => {
    const body = await send([{ role: 'user', content: 'hi' }], 'max')
    expect(body.output_config).toEqual({ effort: 'max' })
  })

  test('模型不支持的档位省略，不静默替换为最高档', async () => {
    const body = await send([{ role: 'user', content: 'hi' }], 'minimal')
    expect(body).not.toHaveProperty('output_config')
  })
})

describe('工具结果带图片', () => {
  test('tool_result 只含文本，图片作为并列块排在其后并注明所属调用', async () => {
    const body = await send([
      { role: 'user', content: '看图' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c_img', name: 'read_file', arguments: { path: 'a.png' } }],
      },
      {
        role: 'tool',
        toolCallId: 'c_img',
        content: [
          { type: 'text', text: '{"status":"success"}' },
          { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QUJD' } },
        ],
      },
    ])
    const messages = body.messages as { role: string; content: unknown }[]
    const toolTurn = messages.find(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as { type?: string }[]).some((b) => b.type === 'tool_result'),
    )
    expect(toolTurn).toBeDefined()
    expect(toolTurn!.role).toBe('user')
    // 内部字段不得进入请求体。
    expect('_toolBatch' in toolTurn!).toBe(false)
    expect('_media' in toolTurn!).toBe(false)
    expect(toolTurn!.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'c_img',
        content: [{ type: 'text', text: '{"status":"success"}' }],
      },
      { type: 'text', text: '工具调用 c_img 返回的图片：' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ])
  })

  test('同一轮多个带图片的结果：全部 tool_result 在前，各组图片按调用顺序在后', async () => {
    const image = (data: string) =>
      ({ type: 'image', mimeType: 'image/png', source: { kind: 'base64', data } }) as const
    const body = await send([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c_1', name: 'read_file', arguments: { path: 'a.png' } },
          { id: 'c_2', name: 'read_file', arguments: { path: 'b.ts' } },
          { id: 'c_3', name: 'read_file', arguments: { path: 'c.png' } },
        ],
      },
      { role: 'tool', toolCallId: 'c_1', content: [{ type: 'text', text: '甲' }, image('QUJD')] },
      { role: 'tool', toolCallId: 'c_2', content: '乙' },
      { role: 'tool', toolCallId: 'c_3', content: [{ type: 'text', text: '丙' }, image('REVG')] },
    ])
    const messages = body.messages as { role: string; content: unknown }[]
    const toolTurn = messages.find(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as { type?: string }[]).some((b) => b.type === 'tool_result'),
    )
    expect(
      (toolTurn!.content as { type: string; text?: string; tool_use_id?: string }[]).map(
        (b) => b.tool_use_id ?? b.text ?? b.type,
      ),
    ).toEqual([
      'c_1',
      'c_2',
      'c_3',
      '工具调用 c_1 返回的图片：',
      'image',
      '工具调用 c_3 返回的图片：',
      'image',
    ])
  })

  /** `features` 只用于估算：请求体中的文本块只有类型与正文。 */
  test('附带文本块按原顺序进入 tool_result，不带特征计数', async () => {
    const features = {
      cjk: 9,
      rareCjk: 0,
      word: 1,
      letter: 5,
      caseBreak: 0,
      digit: 0,
      punctRun: 0,
      punct: 0,
      space: 0,
      other: 0,
    }
    const body = await send([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c_skill', name: 'read_skill', arguments: {} }],
      },
      {
        role: 'tool',
        toolCallId: 'c_skill',
        content: [
          { type: 'text', text: '{"status":"success"}' },
          { type: 'text', text: '标记', features },
        ],
      },
    ])
    const messages = body.messages as { role: string; content: unknown }[]
    const result = messages
      .flatMap((m) => (Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : []))
      .find((b) => b.type === 'tool_result')
    expect(result?.content).toEqual([
      { type: 'text', text: '{"status":"success"}' },
      { type: 'text', text: '标记' },
    ])
  })

  test('收纳后的图片省略标记逐字进入 tool_result', async () => {
    const omitted = '{"call_id":"c_img","status":"success","images_omitted":true}'
    const body = await send([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c_img', name: 'read_file', arguments: { path: 'a.png' } }],
      },
      { role: 'tool', toolCallId: 'c_img', content: omitted },
    ])
    const messages = body.messages as { role: string; content: unknown }[]
    const toolTurn = messages.find(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as { type?: string }[]).some((block) => block.type === 'tool_result'),
    )
    const result = (toolTurn!.content as Record<string, unknown>[]).find(
      (block) => block.type === 'tool_result',
    )
    expect(result?.content).toBe(omitted)
  })

  test('同一轮的多个工具结果合并为一条 user 消息', async () => {
    const body = await send([
      { role: 'user', content: '看' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c_1', name: 'read_file', arguments: { path: 'a.ts' } },
          { id: 'c_2', name: 'read_file', arguments: { path: 'b.ts' } },
        ],
      },
      { role: 'tool', toolCallId: 'c_1', content: '甲' },
      { role: 'tool', toolCallId: 'c_2', content: '乙', toolFailed: true },
    ])
    const messages = body.messages as { role: string; content: unknown }[]
    const toolTurns = messages.filter(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as { type?: string }[]).some((b) => b.type === 'tool_result'),
    )
    expect(toolTurns).toHaveLength(1)
    expect(toolTurns[0]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'c_1', content: '甲' },
      { type: 'tool_result', tool_use_id: 'c_2', content: '乙', is_error: true },
    ])
  })
})

/**
 * 原始失败形状：电脑上设置了 `ANTHROPIC_AUTH_TOKEN`（命令行工具接入第三方接口的常见设置）时，请求在 `x-api-key` 之外
 * 另带 `Authorization: Bearer <该变量>`；云端网关优先读取 Bearer，以「设备密钥无效」拒绝 Claude 型号，OpenAI 协议的型号不受影响。
 */
describe('鉴权', () => {
  test('只以配置中的 key 发送 x-api-key，不读取环境变量 ANTHROPIC_AUTH_TOKEN', async () => {
    const prior = process.env.ANTHROPIC_AUTH_TOKEN
    process.env.ANTHROPIC_AUTH_TOKEN = 'token-from-environment'
    try {
      requestHeaders.length = 0
      await send([{ role: 'user', content: 'hi' }])
      expect(requestHeaders[0]?.get('x-api-key')).toBe('sk-x')
      expect(requestHeaders[0]?.get('authorization')).toBeNull()
    } finally {
      if (prior === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
      else process.env.ANTHROPIC_AUTH_TOKEN = prior
    }
  })
})

describe('连接', () => {
  test('每次请求都声明不复用连接', async () => {
    requestHeaders.length = 0
    await send([{ role: 'user', content: 'hi' }])
    // 第三方接口会关闭空闲的 keep-alive 连接，复用旧连接的下一次请求会立即断开或持续无响应。
    expect(requestHeaders[0]?.get('connection')).toBe('close')
  })
})

/** 按事件对象拼接一段 SSE，末尾是否带 `message_stop` 由调用方决定。 */
function sse(events: Record<string, unknown>[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

const START = {
  type: 'message_start',
  message: {
    id: 'msg_t',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 0 },
  },
}

/** Opus 5.5 的交错块形态：思考 → 正文 → 思考 → 工具调用，签名分两段到达。 */
const THINKING_TURN = [
  START,
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先看' } },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'sig-a1' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'sig-a2' },
  },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '读一下' } },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'redacted_thinking', data: 'cipher' },
  },
  { type: 'content_block_stop', index: 2 },
  {
    type: 'content_block_start',
    index: 3,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  },
  { type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: '没签名' } },
  { type: 'content_block_stop', index: 3 },
  {
    type: 'content_block_start',
    index: 4,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 4,
    delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' },
  },
  { type: 'content_block_stop', index: 4 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 90, output_tokens_details: { thinking_tokens: 42 } },
  },
]

async function capture(events: Record<string, unknown>[]): Promise<ProviderEvent[]> {
  reply = sse(events)
  try {
    await send([{ role: 'user', content: 'hi' }], undefined, 'claude-opus-5-5')
  } catch {
    // 截断用例在此处抛出；事件已记录在 lastEvents 中。
  } finally {
    reply = SSE
  }
  return lastEvents
}

describe('原生思考的进度说明', () => {
  const model = 'claude-opus-5-6'
  const kind = 'anthropic_messages'
  const block = (thinking: string, beforeToolUse = 'a') => ({
    type: 'thinking',
    thinking,
    signature: `sig-${thinking}`,
    beforeToolUse,
  })
  const a = block('甲')
  const b = block('乙')
  const redacted = { type: 'redacted_thinking', data: 'cipher', beforeToolUse: 'a' }

  test('每个工具只标注最后一块，不按语言、长度或重复正文定位', () => {
    const en = 'Checking. '.repeat(32)
    const items = [a, b, block(en), block('甲', 'b'), block('乙', 'b'), block('丙', 'c')]
    const original = JSON.stringify(items)
    const ranges = anthropicProgress(kind, items)
    expect(ranges).toEqual([
      [2, 322],
      [323, 324],
    ])
    const text = items.map((b) => b.thinking).join('')
    const steps = [
      { stepId: 'first' as StepId, start: 0 },
      { stepId: 'second' as StepId, start: 322 },
    ]
    expect(stepProgress(thinkingSource(items), ranges, text, steps)).toEqual([
      { stepId: steps[0]!.stepId, length: 322, ranges: [[2, 322]] },
      { stepId: steps[1]!.stepId, length: 3, ranges: [[1, 2]] },
    ])
    expect(stepProgress(thinkingSource(items), ranges, `未签名${text}`, steps)).toEqual([])
    expect(JSON.stringify(items)).toBe(original)
  })

  test('不跨锚点、遮蔽块、空块、缺签名块、正文或其他协议判定', () => {
    const text = { type: 'thinking', thinking: '思考', signature: 's', beforeText: true }
    for (const items of [
      [a],
      [a, block('乙', 'b')],
      [text, text],
      [a, { ...b, beforeText: true }],
      [a, redacted, b],
      [a, b, redacted],
      [a, block(''), b],
      [a, b, block('  ')],
      [a, { ...b, signature: '' }],
      [a, text, b],
      [a, b, block('丙', 'b'), a, b],
    ])
      expect(anthropicProgress(kind, items)).toEqual([])
    expect(anthropicProgress(null, [a, b])).toEqual([])
    expect(anthropicProgress('openai_responses', [a, b])).toEqual([])
  })

  test('由实际后继块与终态确认进度，截断、缺签名和服务端工具不拆分', async () => {
    const pair = ['甲', '乙'].flatMap((thinking, index) => [
      { type: 'content_block_start', index, content_block: { type: 'thinking' } },
      { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } },
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature: `sig-${thinking}` },
      },
      { type: 'content_block_stop', index },
    ])
    const start = (type: string, index = 2) => ({
      type: 'content_block_start',
      index,
      content_block: { type, id: 'a', name: 'read_file' },
    })
    const tool = start('tool_use')
    const end = { type: 'message_stop' }
    const stop = { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
    const read = async (tail: Record<string, unknown>[], id = model) => {
      reply = sse([...pair, ...tail])
      try {
        await send([{ role: 'user', content: '检查' }], 'high', id)
        return lastEvents.find((ev) => ev.type === 'response_reasoning')
      } finally {
        reply = SSE
      }
    }
    for (const id of [model, 'claude-opus-5-5', 'claude-sonnet-5-6', 'custom-id', 'qy-example']) {
      const args = {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      }
      const event = await read([tool, args, stop, end], id)
      const at = lastEvents.findIndex((ev) => ev.type === 'thinking_progress')
      expect(lastEvents[at]).toEqual({ type: 'thinking_progress', text: '甲乙', ranges: [[1, 2]] })
      expect(at).toBeLessThan(lastEvents.findIndex((ev) => ev.type === 'tool_call_progress'))
      expect(event?.progress).toEqual([[1, 2]])
      expect(event?.reasoning.items).toEqual([a, b])
      expect(bodies[0]?.model).toBe(id)
    }
    for (const tail of [
      [start('server_tool_use'), stop, end],
      [start('text'), stop, end],
      [start('thinking'), start('tool_use', 3), stop, end],
    ]) {
      expect((await read(tail))?.progress).toBeUndefined()
      expect(lastEvents.some((e) => e.type === 'thinking_progress')).toBe(false)
    }
    for (const tail of [
      [tool, start('tool_use', 3), stop, end],
      [tool, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, end],
    ]) {
      expect((await read(tail))?.progress).toBeUndefined()
      expect(lastEvents.filter((e) => e.type === 'thinking_progress')).toHaveLength(1)
    }
    await expect(read([tool, stop])).rejects.toThrow()
    expect(lastEvents.some((e) => e.type === 'response_reasoning')).toBe(false)
  })
})

describe('原生思考块', () => {
  test.each(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5'])(
    '%s 的思考摘要可见，工具续接按原位置回传签名与密文',
    async (model) => {
      reply = sse([
        { ...START, message: { ...START.message, model } },
        THINKING_TURN[1]!,
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
        ...THINKING_TURN.slice(2),
        { type: 'message_stop' },
      ])
      try {
        await send([{ role: 'user', content: '读 a.ts' }], 'high', model)
      } finally {
        reply = SSE
      }
      expect(lastEvents).toContainEqual(
        expect.objectContaining({ type: 'thinking_delta', delta: '先看' }),
      )
      const reasoning = lastEvents.find((event) => event.type === 'response_reasoning')
      const toolCalls = lastEvents.find((event) => event.type === 'tool_calls')
      if (reasoning?.type !== 'response_reasoning' || toolCalls?.type !== 'tool_calls') {
        throw new Error('响应缺少原生思考或工具调用')
      }
      const body = await send(
        [
          { role: 'user', content: '读 a.ts' },
          {
            role: 'assistant',
            content: '读一下',
            responseReasoning: reasoning.reasoning,
            toolCalls: toolCalls.calls,
          },
          { role: 'tool', toolCallId: 'toolu_1', content: '文件内容' },
        ],
        'high',
        model,
      )
      const messages = body.messages as { content: Record<string, unknown>[] }[]
      expect(messages[1]?.content).toEqual([
        { type: 'thinking', thinking: '先看', signature: 'sig-a1sig-a2' },
        { type: 'text', text: '读一下' },
        { type: 'redacted_thinking', data: 'cipher' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
      ])
      expect(messages[2]?.content).toEqual([
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '文件内容' },
      ])
    },
  )

  test('采集签名、密文与位置锚，思考 token 取自回执', async () => {
    const events = await capture([...THINKING_TURN, { type: 'message_stop' }])
    expect(bodies[0]?.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    const thinkingIndex = events.findIndex((e) => e.type === 'thinking_delta' && e.delta === '先看')
    expect(thinkingIndex).toBeGreaterThan(-1)
    expect(thinkingIndex).toBeLessThan(events.findIndex((e) => e.type === 'text_delta'))
    const reasoning = events.find((e) => e.type === 'response_reasoning')
    expect(reasoning?.type === 'response_reasoning' && reasoning.reasoning).toEqual({
      items: [
        { type: 'thinking', thinking: '先看', signature: 'sig-a1sig-a2', beforeText: true },
        { type: 'redacted_thinking', data: 'cipher', beforeToolUse: 'toolu_1' },
      ],
      tokens: 42,
    })
    const usage = events.find((e) => e.type === 'usage')
    expect(usage?.type === 'usage' && usage.usage.reasoningTokens).toBe(42)
  })

  test('流在 message_stop 之前断开时不交付思考块', async () => {
    const events = await capture(THINKING_TURN)
    expect(events.some((e) => e.type === 'response_reasoning')).toBe(false)
  })

  const native = {
    items: [
      { type: 'thinking', thinking: '先看', signature: 'sig-a', beforeText: true },
      { type: 'redacted_thinking', data: 'cipher', beforeToolUse: 'toolu_1' },
      { type: 'thinking', thinking: '截断了', signature: 'sig-x', beforeToolUse: 'toolu_gone' },
    ],
    tokens: 42,
    prefix: 'p',
  }

  test('按位置锚原样重新插入，正文不再另行发送，锚定已丢弃调用的块排在末尾回放', async () => {
    const body = await send(
      [
        { role: 'user', content: '读 a.ts' },
        {
          role: 'assistant',
          content: '读一下',
          reasoningContent: '先看',
          responseReasoning: native,
          toolCalls: [{ id: 'toolu_1', name: 'read_file', arguments: { path: 'a.ts' } }],
        },
        { role: 'tool', toolCallId: 'toolu_1', content: '内容' },
      ],
      undefined,
      'claude-opus-5-5',
    )
    const assistant = (body.messages as { content: Record<string, unknown>[] }[])[1]!
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: '先看', signature: 'sig-a' },
      { type: 'text', text: '读一下' },
      { type: 'redacted_thinking', data: 'cipher' },
      { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
      { type: 'thinking', thinking: '截断了', signature: 'sig-x' },
    ])
  })

  /** 实测形状：写入大文件的参数在中途被截断，整批调用被丢弃，续写时仍须携带调用前的思考。 */
  test('截断轮：第一个已丢弃调用之前的思考回放，其后的块不回放', async () => {
    const body = await send(
      [
        { role: 'user', content: '写游戏' },
        {
          role: 'assistant',
          content: '',
          responseReasoning: {
            items: [
              { type: 'thinking', thinking: '设计', signature: 'sig-1', beforeToolUse: 'toolu_a' },
              { type: 'thinking', thinking: '再写', signature: 'sig-2', beforeToolUse: 'toolu_b' },
              { type: 'thinking', thinking: '收尾', signature: 'sig-3' },
            ],
            tokens: 9,
          },
        },
        { role: 'user', content: '续写' },
      ],
      undefined,
      'claude-opus-5-5',
    )
    const assistant = (body.messages as { content: Record<string, unknown>[] }[])[1]!
    expect(assistant.content).toEqual([{ type: 'thinking', thinking: '设计', signature: 'sig-1' }])
  })

  test('纯文本轮同样回放；缓存断点不位于思考块上', async () => {
    const body = await send(
      [
        // 前缀须达到该模型的最短可缓存长度，断点才会生效。
        { role: 'user', content: '问'.repeat(1000) },
        {
          role: 'assistant',
          content: '答',
          responseReasoning: {
            items: [{ type: 'thinking', thinking: '想', signature: 's', beforeText: true }],
            tokens: 5,
          },
          cacheBreakpoint: true,
        },
        { role: 'user', content: '再问' },
      ],
      undefined,
      'claude-opus-5-5',
    )
    const assistant = (body.messages as { content: Record<string, unknown>[] }[])[1]!
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: '想', signature: 's' },
      { type: 'text', text: '答', cache_control: { type: 'ephemeral' } },
    ])
  })

  test('没有原生块时 Claude 不发送思考正文', async () => {
    const body = await send(
      [
        { role: 'user', content: '问' },
        { role: 'assistant', content: '答', reasoningContent: '想' },
        { role: 'user', content: '再问' },
      ],
      undefined,
      'claude-opus-5-5',
    )
    expect((body.messages as { content: unknown }[])[1]!.content).toBe('答')
  })
})

describe('缓存写入的档位', () => {
  /** 一段正文的完整响应；`start` 与 `delta` 分别是 `message_start` 与 `message_delta` 中的 usage。 */
  const textTurn = (start: Record<string, unknown>, delta: Record<string, unknown>) => [
    { ...START, message: { ...START.message, usage: start } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: delta,
    },
    { type: 'message_stop' },
  ]

  async function usageOf(events: Record<string, unknown>[]) {
    const usage = (await capture(events)).find((e) => e.type === 'usage')
    if (usage?.type !== 'usage') throw new Error('响应中没有用量事件')
    return usage.usage
  }

  test('分档值在 message_start 中回报时读出 1 小时档写入量', async () => {
    const usage = await usageOf(
      textTurn(
        {
          input_tokens: 10,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 33_851,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 33_851 },
        },
        { output_tokens: 5 },
      ),
    )
    expect(usage.cacheWriteTokens).toBe(33_851)
    expect(usage.cacheWrite1hTokens).toBe(33_851)
  })

  test('没有分档值时不写入 1 小时档，合计照常读出', async () => {
    const usage = await usageOf(
      textTurn(
        { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 2000 },
        { output_tokens: 5 },
      ),
    )
    expect(usage.cacheWriteTokens).toBe(2000)
    expect('cacheWrite1hTokens' in usage).toBe(false)
  })

  test('分档值只在 message_delta 中回报时同样读出', async () => {
    const usage = await usageOf(
      textTurn(
        { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 5000 },
        {
          output_tokens: 5,
          cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 4000 },
        },
      ),
    )
    expect(usage.cacheWriteTokens).toBe(5000)
    expect(usage.cacheWrite1hTokens).toBe(4000)
  })

  test('只有分档没有合计时合计取两档之和；1 小时档大于合计时取合计', async () => {
    const tiersOnly = await usageOf(
      textTurn(
        {
          input_tokens: 10,
          output_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 700 },
        },
        { output_tokens: 5 },
      ),
    )
    expect(tiersOnly.cacheWriteTokens).toBe(1000)
    expect(tiersOnly.cacheWrite1hTokens).toBe(700)

    const overTotal = await usageOf(
      textTurn(
        {
          input_tokens: 10,
          output_tokens: 0,
          cache_creation_input_tokens: 600,
          cache_creation: { ephemeral_1h_input_tokens: 900 },
        },
        { output_tokens: 5 },
      ),
    )
    expect(overTotal.cacheWriteTokens).toBe(600)
    expect(overTotal.cacheWrite1hTokens).toBe(600)
  })

  /** 原始失败形状：一档为数值、另一档为字符串时相加得到字符串拼接结果（`700 + "300"` 为 `"700300"`）。 */
  test('分档值只接受数值，字符串分档不参与合计', async () => {
    const usage = await usageOf(
      textTurn(
        {
          input_tokens: 10,
          output_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: '300', ephemeral_1h_input_tokens: 700 },
        },
        { output_tokens: 5 },
      ),
    )
    expect(usage.cacheWriteTokens).toBe(700)
    expect(usage.cacheWrite1hTokens).toBe(700)
  })

  /** 原始失败形状：usage 为空对象时记为 provider 回报，账本把全部为 0 的用量当作真实值。 */
  test('usage 为空对象或字段不是数值时保持未回报', async () => {
    for (const empty of [{}, { input_tokens: '10', output_tokens: null }]) {
      const usage = await usageOf(textTurn(empty, empty))
      expect(usage.source).toBe('estimated')
    }
    expect((await usageOf(textTurn({}, { output_tokens: 5 }))).source).toBe('provider')
  })

  /**
   * 原始失败形状：第三方接口不缓存时 usage 中没有任何缓存字段，`input_tokens` 为完整输入；
   * 命中与写入记为 null，运行页显示 N/A。数值取自本机账本中该渠道的一次请求。
   */
  test('已回报用量而没有缓存字段时，命中与写入为 0', async () => {
    const usage = await usageOf(
      textTurn({ input_tokens: 498_036, output_tokens: 0 }, { output_tokens: 5 }),
    )
    expect(usage).toMatchObject({
      inputTokens: 498_036,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      source: 'provider',
    })
  })

  /** 缺少的字段在返回时才记为 0：逐块记为 0 时，`message_delta` 中较晚到达的分档会被忽略。 */
  test('message_start 没有缓存字段时，message_delta 中的命中与分档照常读出', async () => {
    const usage = await usageOf(
      textTurn(
        { input_tokens: 10, output_tokens: 0 },
        {
          output_tokens: 5,
          cache_read_input_tokens: 800,
          cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 700 },
        },
      ),
    )
    expect(usage.cachedTokens).toBe(800)
    expect(usage.cacheWriteTokens).toBe(1000)
    expect(usage.cacheWrite1hTokens).toBe(700)
  })
})

describe('离线报文字节、估算与四断点黄金校验', () => {
  function countBreakpoints(body: Record<string, unknown>): number {
    const tools = (body.tools as { cache_control?: unknown }[] | undefined) ?? []
    const system = (body.system as { cache_control?: unknown }[] | undefined) ?? []
    const messages = (body.messages as { content?: unknown }[] | undefined) ?? []
    let count =
      tools.filter((t) => Boolean(t.cache_control)).length +
      system.filter((s) => Boolean(s.cache_control)).length
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue
      count += m.content.filter(
        (b) => typeof b === 'object' && b !== null && 'cache_control' in b,
      ).length
    }
    return count
  }

  test('离线多轮请求体字节确定、无 defer_loading 或 strict 泄漏、断点总数不超过上限且估算对齐', async () => {
    const tools: ToolSchema[] = [
      {
        name: 'write_file',
        description: '写入工作区文件',
        strict: true,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            mode: { type: 'string', enum: ['create', 'overwrite'] },
          },
          required: ['path', 'content', 'mode'],
        },
      },
      {
        name: 'read_file',
        description: '读取工作区文件',
        strict: true,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            offset: { type: 'integer' },
            limit: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      {
        name: 'browser_observe',
        description: '观察内置浏览器页面。调用前先用 load_tool 读取完整定义。',
        strict: false,
        parameters: { type: 'object', properties: {} },
      },
    ]
    const reqBase: ChatRequest = {
      model: 'claude-opus-5-5',
      system: [{ text: '固定系统指令。'.repeat(240), cacheBreakpoint: true }],
      messages: [
        { role: 'user', content: '检查协议与目录实现。'.repeat(80), cacheBreakpoint: true },
        {
          role: 'assistant',
          content: '先读取文件。',
          responseReasoning: {
            items: [
              { type: 'thinking', thinking: '分析需求', signature: 'sig-turn-1', beforeText: true },
            ],
            tokens: 18,
          },
          toolCalls: [
            { id: 'toolu_a', name: 'read_file', arguments: { path: 'a.ts' } },
            { id: 'toolu_b', name: 'read_file', arguments: { path: 'b.ts' } },
          ],
          cacheBreakpoint: true,
        },
        {
          role: 'tool',
          toolCallId: 'toolu_a',
          content: '文件内容甲'.repeat(40),
          cacheBreakpoint: true,
        },
        {
          role: 'tool',
          toolCallId: 'toolu_b',
          content: '文件内容乙'.repeat(40),
          cacheBreakpoint: true,
        },
        { role: 'assistant', content: '已完成核对。', cacheBreakpoint: true },
        { role: 'user', content: '继续补充测试。'.repeat(20), cacheBreakpoint: true },
      ],
      tools,
      maxOutputTokens: 16_000,
      effort: 'high',
    }

    const sendFull = async (req: ChatRequest) => {
      bodies.length = 0
      const adapter = buildAdapter({
        kind: 'anthropic_messages',
        apiKey: 'sk-offline-only',
        model: req.model,
        baseUrl: base,
      })
      const events: ProviderEvent[] = []
      for await (const ev of adapter.stream(req)) events.push(ev)
      return { body: bodies[0]!, events }
    }

    const forward = await sendFull(reqBase)
    const reversed = await sendFull({ ...reqBase, tools: [...tools].reverse() })

    // 工具顺序打乱后生成的请求体逐字节一致，保证前缀缓存稳定。
    const forwardJson = JSON.stringify(forward.body)
    const reversedJson = JSON.stringify(reversed.body)
    expect(Buffer.byteLength(forwardJson, 'utf8')).toBe(Buffer.byteLength(reversedJson, 'utf8'))
    expect(forwardJson).toBe(reversedJson)

    for (const key of Object.keys(forward.body)) {
      expect(REQUEST_FIELDS.anthropic_messages).toContain(key)
    }
    const wireTools = forward.body.tools as Record<string, unknown>[]
    expect(wireTools.map((t) => t.name)).toEqual(['browser_observe', 'read_file', 'write_file'])
    for (const t of wireTools) {
      expect('defer_loading' in t).toBe(false)
      expect('strict' in t).toBe(false)
      expect('cache_control' in t).toBe(false)
    }
    expect(countBreakpoints(forward.body)).toBeLessThanOrEqual(MAX_CACHE_BREAKPOINTS)
    expect(countBreakpoints(forward.body)).toBe(MAX_CACHE_BREAKPOINTS)

    const spec = lookupModel('claude-opus-5-5', 'anthropic_messages')
    const prepared = forward.events.find((e) => e.type === 'request_prepared')
    expect(prepared?.type === 'request_prepared' && prepared.measuredInputTokens).toBe(
      estimateRequestForSpec(reqBase, spec),
    )
    expect(estimateRequestForSpec(reqBase, spec)).toBe(
      estimateRequest({ ...reqBase, tools: [] }, spec.density) +
        estimateJson(wireTools, spec.density),
    )
  })
})

describe('Claude 原生延迟工具加载', () => {
  async function sendNative(req: ChatRequest): Promise<Record<string, unknown>> {
    bodies.length = 0
    const adapter = buildAdapter({
      kind: 'anthropic_messages',
      apiKey: 'sk-offline-only',
      model: req.model,
      baseUrl: base,
      nativeToolDeferral: true,
    })
    for await (const _ of adapter.stream(req)) {
      // 请求体由本地服务记录。
    }
    return bodies[0]!
  }

  test('defer_loading 只标记延迟工具，缓存断点落在最后一个非延迟工具，工具引用按协议渲染', async () => {
    const tools: ToolSchema[] = [
      {
        name: 'load_tool',
        description: '读取按需工具的完整说明与参数定义。'.repeat(80),
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'notes',
        description: '记笔记工具的完整说明。'.repeat(80),
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        deferLoading: true,
      },
      {
        name: 'read_file',
        description: '读取工作区文件。',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ]
    const req: ChatRequest = {
      model: 'claude-opus-5-6',
      system: [],
      messages: [
        { role: 'user', content: '加载 notes' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'load_tool', arguments: { names: ['notes'] } }],
        },
        {
          role: 'tool',
          toolCallId: 'c1',
          content: '{"tool":"load_tool","status":"success","summary":"以下工具已加载：notes。"}',
          toolReferences: ['notes'],
          _toolReferenceTokens: 321,
        },
      ],
      tools,
      maxOutputTokens: 64,
    }

    const body = await sendNative(req)
    const wireTools = body.tools as Record<string, unknown>[]
    expect(wireTools.map((t) => t.name)).toEqual(['load_tool', 'notes', 'read_file'])
    const deferred = wireTools.find((t) => t.name === 'notes')!
    expect(deferred.defer_loading).toBe(true)
    expect(deferred.cache_control).toBeUndefined()
    const lastNonDeferred = wireTools.filter((t) => !t.defer_loading).at(-1)!
    expect(lastNonDeferred.name).toBe('read_file')
    expect(lastNonDeferred.cache_control).toEqual({ type: 'ephemeral' })

    const messages = body.messages as { content: unknown }[]
    const toolMessage = messages.at(-1)!
    expect(toolMessage.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'c1',
        content: [{ type: 'tool_reference', tool_name: 'notes' }],
      },
      {
        type: 'text',
        text: '{"tool":"load_tool","status":"success","summary":"以下工具已加载：notes。"}',
      },
    ])
    const prepared = await sendNative(req)
    expect(prepared.model).toBe('claude-opus-5-6')
  })

  test('未声明原生能力时适配器不启用延迟加载', () => {
    const spec = lookupModel('claude-opus-5-6', 'anthropic_messages')
    const adapter = buildAdapter({
      kind: 'anthropic_messages',
      apiKey: 'sk-x',
      model: spec.id,
      baseUrl: base,
    })
    expect(adapter.supportsDeferredTools).toBeFalsy()
    const nativeAdapter = buildAdapter({
      kind: 'anthropic_messages',
      apiKey: 'sk-x',
      model: spec.id,
      baseUrl: base,
      nativeToolDeferral: true,
    })
    expect(nativeAdapter.supportsDeferredTools).toBe(true)
  })
})
