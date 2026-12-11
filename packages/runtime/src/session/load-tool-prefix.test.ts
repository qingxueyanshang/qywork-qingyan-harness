/**
 * 覆盖 load_tool、压缩后的请求装配与 Chat Completions、Responses 请求体（含加载回执之后的 `additional_tools`）；
 * 全部输入为合成数据，不发送请求。
 */
import { expect, test } from 'bun:test'
import {
  assembleMessages,
  condenseMessage,
  deferredDefinition,
  envelopeHashOf,
  mediaCapabilitiesOf,
  Ports,
  provide,
  ToolRegistry,
  toolDefinitionsFor,
  toolMessageContent,
} from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import {
  buildAdapter,
  type ChatRequest,
  estimateRequestForSpec,
  reasoningReplay,
  type WireMessage,
} from '@qywork/ai'
import { MEDIA_TOOLS, MediaPort, makeLoadToolTool } from '@qywork/tools'

const name = 'generate_image'
const args = { names: [name] }
const adapter = buildAdapter({
  kind: 'openai_chat_completions',
  baseUrl: 'http://127.0.0.1:1',
  model: 'sample-chat',
  apiKey: '',
  transport: { effort: true, effortLevels: ['high'], thinking: 'reasoning_effort' },
})
const table = (quality: string) =>
  `名称「样本」；provider \`demo\`；model \`sample-image\`\n  - quality：${quality}；由用户选择。`
const spec = MEDIA_TOOLS.image
const system = [{ text: '根据提供的参数表选择模型。', cacheBreakpoint: true }]

/** 基线独立生成完整回执，不从候选请求补回或移除任何字段。 */
async function wave(id: string, quality: string, baseline: boolean): Promise<WireMessage[]> {
  const registry = new ToolRegistry()
  registry.register(spec)
  registry.register(makeLoadToolTool(registry))
  const port: MediaPort = {
    parameterTable: () => table(quality),
    displayName: () => undefined,
    generate: async () => {
      throw new Error('不执行生成')
    },
  }
  const outcome = baseline
    ? {
        executed: true,
        status: 'success',
        message: `以下工具现在可以按定义直接调用：${deferredDefinition(spec)}\n${table(quality)}`,
        data: { loaded: [name] },
      }
    : await registry.execute('load_tool', args, {
        ...baseCtx('rn_sample'),
        port: new Ports([provide(MediaPort, port)]).get,
        emit: () => {},
      })
  return [
    { role: 'assistant', content: '', toolCalls: [{ name: 'load_tool', arguments: args, id }] },
    { role: 'tool', toolCallId: id, content: toolMessageContent('load_tool', outcome) },
  ]
}

const identity = (messages: WireMessage[]) => messages
function request(raw: WireMessage[], project = identity, baseline = false) {
  const registry = new ToolRegistry()
  registry.register(spec)
  registry.register(makeLoadToolTool(registry))
  const head = { model: adapter.spec.id, system, tools: registry.schemas() }
  const messages = baseline
    ? project(raw)
    : assembleMessages(raw, project, {
        caps: mediaCapabilitiesOf(adapter, {
          density: adapter.spec.density,
          imagesRejected: false,
          videosRejected: false,
        }),
        envelope: envelopeHashOf(head),
        replay: reasoningReplay(adapter.spec),
        definitions: toolDefinitionsFor(adapter.spec, registry),
      }).messages
  const req: ChatRequest = {
    ...head,
    messages,
    maxOutputTokens: 1024,
    effort: 'high',
    cacheKey: 'sample',
  }
  const body = (
    adapter as unknown as {
      buildBody(r: ChatRequest): {
        messages: { role: string; content: string; tool_call_id?: string }[]
        model: string
        tools: unknown[]
      }
    }
  ).buildBody(req)
  return { body, tokens: estimateRequestForSpec(req, adapter.spec) }
}

async function sequence(baseline: boolean) {
  const a = await wave('a', 'standard', baseline)
  const b = await wave('b', 'standard', baseline)
  const c = await wave('c', 'fine', baseline)
  const d = await wave('d', 'fine', baseline)
  const start: WireMessage[] = [{ role: 'user', content: '读取样本参数。' }]
  const turn = [...start, ...a, ...b]
  const next: WireMessage[] = [
    ...structuredClone(turn),
    { role: 'assistant', content: '已核对。' },
    { role: 'user', content: '继续。' },
  ]
  const history = [...next, ...c, ...d]
  const bodyOf = (raw: WireMessage[], project = identity) => request(raw, project, baseline)
  return [
    bodyOf(start),
    bodyOf([...start, ...a]),
    bodyOf(turn),
    bodyOf(next),
    bodyOf([...next, ...c]),
    bodyOf(history),
    bodyOf(history, (raw) => [
      { role: 'user', content: '摘要：已加载 generate_image。' },
      ...raw.slice(-2),
    ]),
    bodyOf(history, (raw) => [
      ...raw.slice(0, -2).map((m) => condenseMessage(m)),
      ...raw.slice(-2),
    ]),
  ]
}

test('未标记的既有前缀和正文不完整的回执不缩写', async () => {
  const legacy = [...(await wave('a', 'standard', true)), ...(await wave('b', 'standard', true))]
  expect(request(legacy).body).toEqual(request(legacy, identity, true).body)
  const a = await wave('a', 'standard', false)
  const b = await wave('b', 'standard', false)
  for (const m of [a[1]!, b[1]!]) {
    const receipt = JSON.parse(m.content as string)
    receipt.summary = '仅保留加载名称，缺少参数。'
    m.content = JSON.stringify(receipt)
  }
  const raw = [...a, ...b, ...(await wave('c', 'standard', false))]
  const summaries = request(raw)
    .body.messages.filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content).summary)
  expect(summaries.slice(0, 2)).toEqual([
    '仅保留加载名称，缺少参数。',
    '仅保留加载名称，缺少参数。',
  ])
  expect(summaries[2]).toContain(table('standard'))
})

test('同一组请求逐次比较模型可见定义、压缩恢复与新轮前缀', async () => {
  const before = await sequence(true)
  const after = await sequence(false)
  const total = (rows: typeof before) => rows.reduce((n, r) => n + r.tokens, 0)
  console.info(
    `合成请求 ${before.length} 次：基线 ${total(before)} token，候选 ${total(after)} token。`,
  )
  const refs = [[], [], ['b'], ['b'], ['b'], ['b', 'd'], [], []]
  for (const [i, r] of after.entries()) {
    // 只用当前请求内更早的完整回执解释引用；还原后整个协议请求（含用户正文和调用参数）须等于基线。
    let full: string | undefined
    const referenced: string[] = []
    const messages = r.body.messages.map((m) => {
      if (m.role !== 'tool') return m
      const env = JSON.parse(m.content)
      if (env.summary === '完整定义与前文最近一次完整加载的结果相同。') {
        expect(full).toBeDefined()
        env.summary = full
        referenced.push(m.tool_call_id!)
      } else full = env.summary
      return { ...m, content: JSON.stringify(env) }
    })
    expect(referenced).toEqual(refs[i]!)
    expect({ ...r.body, messages }).toEqual(before[i]!.body)
    expect(r.tokens).toBeLessThanOrEqual(before[i]!.tokens)
    expect(r.body).toMatchObject({ model: 'sample-chat', reasoning_effort: 'high' })
    expect(JSON.stringify(r.body.tools)).toBe(JSON.stringify(after[0]!.body.tools))
    if (i > 0 && i < 6) {
      const prefix = after[i - 1]!.body.messages
      expect(JSON.stringify(r.body.messages.slice(0, prefix.length))).toBe(JSON.stringify(prefix))
    }
  }
  console.info(
    '逐请求估算差额（基线减候选）：',
    before.map((r, i) => r.tokens - after[i]!.tokens).join('、'),
  )
  expect(total(after)).toBeLessThan(total(before))
})

/**
 * Responses 型号在加载回执之后另附完整参数定义，工具表与此前的全部条目逐字不变。
 */
test('Responses 型号在加载回执之后附带完整参数定义，工具表与此前的条目不变', async () => {
  const responses = buildAdapter({
    kind: 'openai_responses',
    baseUrl: 'http://127.0.0.1:1',
    model: 'gpt-6.2-astra',
    apiKey: '',
  })
  const registry = new ToolRegistry()
  registry.register(spec)
  registry.register(makeLoadToolTool(registry))
  const head = { model: responses.spec.id, system, tools: registry.schemas() }
  type Item = Record<string, unknown>
  const bodyOf = (raw: WireMessage[], project = identity) => {
    const req: ChatRequest = {
      ...head,
      messages: assembleMessages(raw, project, {
        caps: mediaCapabilitiesOf(responses, {
          density: responses.spec.density,
          imagesRejected: false,
          videosRejected: false,
        }),
        envelope: envelopeHashOf(head),
        replay: reasoningReplay(responses.spec),
        definitions: toolDefinitionsFor(responses.spec, registry),
      }).messages,
      maxOutputTokens: 1024,
      cacheKey: 'sample',
    }
    const body = (
      responses as unknown as { buildBody(r: ChatRequest): { input: Item[]; tools: Item[] } }
    ).buildBody(req)
    return { body, tokens: estimateRequestForSpec(req, responses.spec) }
  }
  const declared = {
    type: 'additional_tools',
    role: 'developer',
    tools: [
      {
        type: 'function',
        name,
        description: spec.description,
        parameters: spec.parameters,
        strict: false,
      },
    ],
  }
  const start: WireMessage[] = [{ role: 'user', content: '读取样本参数。' }]
  const a = await wave('a', 'standard', false)
  const b = await wave('b', 'standard', false)
  const first = bodyOf(start)
  const loaded = bodyOf([...start, ...a])
  const again = bodyOf([...start, ...a, ...b])

  const stub = first.body.tools.find((t) => t.name === name)
  expect(stub?.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: true })
  expect(loaded.body.input.slice(-2)).toEqual([
    expect.objectContaining({ type: 'function_call_output', call_id: 'a' }),
    declared,
  ])
  for (const [prev, next] of [
    [first, loaded],
    [loaded, again],
  ] as const) {
    expect(JSON.stringify(next.body.tools)).toBe(JSON.stringify(prev.body.tools))
    expect(JSON.stringify(next.body.input.slice(0, prev.body.input.length))).toBe(
      JSON.stringify(prev.body.input),
    )
  }
  // 同一工具再次加载时不重复声明；收纳后回执仍写有完整定义，声明随之保留。
  expect(again.body.input.filter((i) => i.type === 'additional_tools')).toEqual([declared])
  const condensed = bodyOf([...start, ...a], (raw) => raw.map((m) => condenseMessage(m)))
  expect(condensed.body.input.at(-1)).toEqual(declared)
  // 摘要折叠加载回执后不再声明。
  const folded = bodyOf([...start, ...a], () => [
    { role: 'user', content: '摘要：已加载 generate_image。' },
  ])
  expect(folded.body.input.some((i) => i.type === 'additional_tools')).toBe(false)
  // 估算计入附带的定义：Chat Completions 型号不附带，同一段历史的差额即定义的占用。
  const chat = buildAdapter({
    kind: 'openai_chat_completions',
    baseUrl: 'http://127.0.0.1:1',
    model: responses.spec.id,
    apiKey: '',
  })
  const plain = assembleMessages([...start, ...a], identity, {
    caps: { image: true, video: null },
    envelope: envelopeHashOf(head),
    replay: reasoningReplay(chat.spec),
    definitions: toolDefinitionsFor(chat.spec, registry),
  }).messages
  expect(plain.some((m) => m.tools)).toBe(false)
  const chatBody = (
    chat as unknown as { buildBody(r: ChatRequest): { messages: Item[] } }
  ).buildBody({
    ...head,
    messages: plain,
    maxOutputTokens: 1024,
  })
  expect(chatBody.messages.at(-1)).toMatchObject({
    role: 'tool',
    tool_call_id: 'a',
    content: expect.stringContaining(name),
  })
  expect(bodyOf([...start, ...a])).toEqual(loaded)
  expect(loaded.tokens).toBeGreaterThan(
    estimateRequestForSpec({ ...head, messages: plain, maxOutputTokens: 1024 }, responses.spec),
  )
})
