/**
 * Responses 协议适配器。
 *
 * 重点在于形状：`input` 是条目序列而非消息序列，工具调用是顶层条目，
 * 工具定义是扁平的，输入侧文本使用 `input_text`，输出侧使用 `output_text`。
 * 以上各条按 chat 协议编写都会得到「结构合法但语义错误」的请求；
 * 此类请求不会报错，模型却无法看到自己调用过的内容。
 */

import { describe, expect, test } from 'bun:test'
import { lookupModel } from '../catalog.ts'
import { type ProviderUsage, settleUsage, type WireMessage } from '../types.ts'
import { applyUsage, buildInput, buildTools } from './openai-responses.ts'

describe('DeepSeek 官方 Responses 的缺失思考校验', () => {
  const user: WireMessage = { role: 'user', content: '继续' }
  const assistant: WireMessage = { role: 'assistant', content: '我来核对。' }
  const batch = (id: string, reasoningContent?: string): WireMessage[] => [
    {
      role: 'assistant',
      content: '',
      ...(reasoningContent ? { reasoningContent } : {}),
      toolCalls: [{ id, name: 'lookup', arguments: {} }],
    },
    { role: 'tool', toolCallId: id, content: 'A' },
  ]
  const input = (messages: WireMessage[], hasTools = true) =>
    buildInput(messages, 'reasoning_text', 'native', undefined, { official: true, hasTools })
  const space = { type: 'reasoning', content: [{ type: 'reasoning_text', text: ' ' }] }

  test('旧轮缺失和旧占位均省略，真实思考原样保留', () => {
    const items = input([
      user,
      ...batch('old', ' 思考\n'),
      ...batch('legacy', '(上一轮的思考内容未能保留)'),
      assistant,
      { role: 'context', content: '当前环境' },
      user,
    ])
    expect(items.filter((i) => i.type === 'reasoning')).toEqual([
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: ' 思考\n' }] },
    ])
  })

  test('压缩后只补本轮单独保留的助手正文，不改动紧接的工具思考', () => {
    const items = input([user, assistant, ...batch('new', '核对')])
    expect(items[1]).toEqual(space)
    expect(items[2]?.role).toBe('assistant')
    expect(items[3]).toEqual({
      type: 'reasoning',
      content: [{ type: 'reasoning_text', text: '核对' }],
    })
    expect(items.slice(4).map((i) => i.type)).toEqual(['function_call', 'function_call_output'])
    expect(input([user, assistant], false).map((i) => i.type)).toEqual(['message', 'message'])
  })

  test('官方空思考调用直接续接，其他缺少思考的工具批次仍受校验', () => {
    const id = 'call_00_ET_example'
    const items = input([user, ...batch(id), ...batch('other', '  ')])
    expect(items[1]).toMatchObject({ type: 'function_call', call_id: id })
    expect(items[2]).toMatchObject({ type: 'function_call_output', call_id: id })
    expect(items[3]).toEqual(space)
    expect(items.filter((i) => i.type === 'reasoning')).toHaveLength(1)
  })
})

describe('input 是条目序列，不是消息序列', () => {
  test('普通用户消息使用 input_text', () => {
    const items = buildInput([{ role: 'user', content: '你好' }], 'none', 'native')
    expect(items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] },
    ])
  })

  test('运行上下文并入所属的用户消息，协议中没有额外的角色或条目', () => {
    const items = buildInput(
      [
        { role: 'context', content: '工作区：C:/ws' },
        { role: 'user', content: '继续' },
      ],
      'none',
      'native',
    )
    expect(items).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '工作区：C:/ws\n\n继续' }],
      },
    ])
  })

  /** 输入侧与输出侧的文本块类型不同。写反时请求被拒绝，而错误只提示「content 无效」。 */
  test('assistant 正文使用 output_text', () => {
    const items = buildInput([{ role: 'assistant', content: '好的' }], 'none', 'native')
    expect((items[0]!.content as { type: string }[])[0]!.type).toBe('output_text')
  })

  /**
   * 工具调用是顶层条目，而不是 assistant message 上的字段。
   * 这是按 chat 协议编写时最容易出错之处。
   */
  test('工具调用展开为顶层 function_call 条目', () => {
    const items = buildInput(
      [
        {
          role: 'assistant',
          content: '我来读一下',
          toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'a.ts' } }],
        },
      ],
      'none',
      'native',
    )
    expect(items).toHaveLength(2)
    expect(items[0]!.type).toBe('message')
    expect(items[1]).toEqual({
      type: 'function_call',
      call_id: 'call_1',
      name: 'read_file',
      arguments: '{"path":"a.ts"}',
    })
  })

  test('没有正文的工具轮只产生 function_call，不添加空的 message', () => {
    const items = buildInput(
      [{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'x', arguments: {} }] }],
      'none',
      'native',
    )
    expect(items).toHaveLength(1)
    expect(items[0]!.type).toBe('function_call')
  })

  test('工具结果是 function_call_output，按 call_id 对应', () => {
    const items = buildInput(
      [{ role: 'tool', toolCallId: 'call_1', content: '读到了' }],
      'none',
      'native',
    )
    expect(items[0]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: '读到了',
    })
  })

  test('工具结果附带的定义合并为一个 additional_tools，放在同一批最后一个结果之后', () => {
    const schema = (name: string) => ({
      name,
      description: `${name} 的说明`,
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      strict: false,
    })
    const items = buildInput(
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'load', name: 'load_tool', arguments: { names: ['a'] } },
            { id: 'read', name: 'read_file', arguments: { path: 'x' } },
            { id: 'load2', name: 'load_tool', arguments: { names: ['b'] } },
          ],
        },
        { role: 'tool', toolCallId: 'load', content: '加载 a', tools: [schema('a')] },
        { role: 'tool', toolCallId: 'read', content: '读取' },
        { role: 'tool', toolCallId: 'load2', content: '加载 b', tools: [schema('b')] },
        { role: 'user', content: '继续' },
      ],
      'none',
      'native',
    )
    expect(items.map((i) => i.type)).toEqual([
      'function_call',
      'function_call',
      'function_call',
      'function_call_output',
      'function_call_output',
      'function_call_output',
      'additional_tools',
      'message',
    ])
    expect(items[6]).toEqual({
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'function', ...schema('a') },
        { type: 'function', ...schema('b') },
      ],
    })
    // 没有后续消息时同样发送；没有附带定义时不出现该条目。
    const tail = buildInput(
      [{ role: 'tool', toolCallId: 'load', content: '加载 a', tools: [schema('a')] }],
      'none',
      'native',
    )
    expect(tail.at(-1)?.type).toBe('additional_tools')
    const none = buildInput(
      [{ role: 'tool', toolCallId: 'read', content: '读取' }],
      'none',
      'native',
    )
    expect(none.some((i) => i.type === 'additional_tools')).toBe(false)
  })

  test('收纳后的图片省略标记逐字进入 function_call_output', () => {
    const omitted = '{"call_id":"call_1","status":"success","images_omitted":true}'
    const items = buildInput(
      [{ role: 'tool', toolCallId: 'call_1', content: omitted }],
      'none',
      'native',
    )
    expect(items[0]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: omitted,
    })
  })

  test('工具结果中的图片使用 function_call_output 的内容块，保留 call_id', () => {
    const items = buildInput(
      [
        {
          role: 'tool',
          toolCallId: 'call_img',
          content: [
            { type: 'text', text: '{"status":"success"}' },
            { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QUJD' } },
          ],
        },
      ],
      'none',
      'native',
    )
    expect(items).toHaveLength(1)
    expect(items[0]!.type).toBe('function_call_output')
    expect(items[0]!.call_id).toBe('call_img')
    expect(items[0]!.output).toEqual([
      { type: 'input_text', text: '{"status":"success"}' },
      { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
    ])
  })

  /** `features` 只用于估算：请求体中的文本块只有类型与正文。 */
  test('工具结果的附带文本块按原顺序发送，不带特征计数', () => {
    const features = {
      cjk: 2,
      rareCjk: 0,
      word: 0,
      letter: 0,
      caseBreak: 0,
      digit: 0,
      punctRun: 0,
      punct: 0,
      space: 0,
      other: 0,
    }
    const items = buildInput(
      [
        {
          role: 'tool',
          toolCallId: 'call_skill',
          content: [
            { type: 'text', text: '{"status":"success"}' },
            { type: 'text', text: '标记', features },
          ],
        },
      ],
      'none',
      'native',
    )
    expect(items[0]!.output).toEqual([
      { type: 'input_text', text: '{"status":"success"}' },
      { type: 'input_text', text: '标记' },
    ])
  })

  test('多模态：图片使用 input_image 的 data URL', () => {
    const msg: WireMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看这个' },
        { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'AAAA' } },
      ],
    }
    const content = buildInput([msg], 'none', 'native')[0]!.content as Record<string, string>[]
    expect(content[0]!.type).toBe('input_text')
    expect(content[1]!.type).toBe('input_image')
    expect(content[1]!.image_url).toBe('data:image/png;base64,AAAA')
  })

  test('一整轮对话的条目顺序保持原样', () => {
    const items = buildInput(
      [
        { role: 'user', content: '改一下' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'edit', arguments: {} }] },
        { role: 'tool', toolCallId: 'c1', content: '改好了' },
        { role: 'assistant', content: '完成' },
      ],
      'none',
      'native',
    )
    expect(items.map((i) => i.type)).toEqual([
      'message',
      'function_call',
      'function_call_output',
      'message',
    ])
  })
})

/**
 * 是否回传由目录字段 `spec.reasoningEcho` 声明，两个方向各对应一种 400：
 * 声明须回传的端点少发送时返回 `must be passed back to the API`，
 * 声明不回传的端点多发送时返回 `array too long. Expected an array with maximum length 0`。
 *
 * 两者都只在第二轮出现：第一轮没有可回传的历史，请求正常；模型调用工具并
 * 回传结果后即返回 400。任何单轮测试都无法发现，而 agent 主循环均为多轮。
 * 实测规则见适配器文件头。
 */
describe('思考内容回传', () => {
  const withReasoning: WireMessage[] = [
    { role: 'user', content: '北京天气？' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: '北京' } }],
      reasoningContent: '要调 get_weather',
    },
    { role: 'tool', toolCallId: 'c1', content: '晴 28 度' },
  ]

  test('reasoning 条目排在其对应的 function_call 之前', () => {
    const items = buildInput(withReasoning, 'reasoning_text', 'native')
    expect(items.map((i) => i.type)).toEqual([
      'message',
      'reasoning',
      'function_call',
      'function_call_output',
    ])
    expect(items[1]).toEqual({
      type: 'reasoning',
      content: [{ type: 'reasoning_text', text: '要调 get_weather' }],
    })
  })

  /** 有正文的工具轮，顺序为 reasoning → 正文 → 调用。实测端点接受该顺序。 */
  test('带正文时 reasoning 仍在最前', () => {
    const items = buildInput(
      [
        {
          role: 'assistant',
          content: '我查一下',
          toolCalls: [{ id: 'c1', name: 'x', arguments: {} }],
          reasoningContent: '想了想',
        },
      ],
      'reasoning_text',
      'native',
    )
    expect(items.map((i) => i.type)).toEqual(['reasoning', 'message', 'function_call'])
  })

  /**
   * 压缩投影或旧记录会使某一轮缺失思考内容，此时补充占位文本。
   * 空串等同于未发送，同样返回 400，因此占位文本不能为空。
   */
  test('声明须回传时，缺失思考内容的轮次补充占位文本而非留空', () => {
    const items = buildInput(
      [
        ...withReasoning,
        { role: 'user', content: '上海呢？' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c2', name: 'get_weather', arguments: {} }],
        },
      ],
      'reasoning_text',
      'native',
    )
    const reasonings = items.filter((i) => i.type === 'reasoning')
    expect(reasonings).toHaveLength(2)
    const second = reasonings[1] as { content: { text: string }[] }
    expect(second.content[0]!.text.length).toBeGreaterThan(0)
    expect(second.content[0]!.text).not.toContain('get_weather')
  })

  /**
   * 锁定反方向 400 的回归。
   *
   * 摘要型端点（`reasoning.summary`）同样会返回思考内容，历史中因此存在
   * `reasoningContent`；按「历史中有即回传」判定会产生假阳性，其后果是
   * `Invalid 'input[1].content': array too long. Expected an array with maximum
   * length 0`：每一轮工具调用之后的请求都无法发送。判据只能来自目录。
   */
  test('声明不回传时，历史中带有思考内容也不产生 reasoning 条目', () => {
    const items = buildInput(withReasoning, 'none', 'native')
    expect(items.map((i) => i.type)).toEqual(['message', 'function_call', 'function_call_output'])
  })

  test('声明须回传时，空白的 reasoningContent 补充占位文本而非留空', () => {
    const items = buildInput(
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'x', arguments: {} }],
          reasoningContent: '   ',
        },
      ],
      'reasoning_text',
      'native',
    )
    const reasoning = items.find((i) => i.type === 'reasoning') as { content: { text: string }[] }
    expect(reasoning.content[0]!.text.trim().length).toBeGreaterThan(0)
  })

  test('声明完整回传时，纯文本 assistant 轮也保留思考', () => {
    const items = buildInput(
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '你好', reasoningContent: '打个招呼' },
      ],
      'reasoning_text',
      'native',
    )
    expect(items.filter((i) => i.type === 'reasoning')).toEqual([
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '打个招呼' }] },
    ])
  })
})

describe('工具定义是扁平的', () => {
  const tools = [
    { name: 'b_tool', description: 'b', parameters: { type: 'object' } },
    { name: 'a_tool', description: 'a', parameters: { type: 'object' } },
  ]

  test('没有 chat 协议的 function 包装层，非严格工具显式声明 strict: false', () => {
    const out = buildTools(tools)
    expect(out[0]).toEqual({
      type: 'function',
      name: 'a_tool',
      description: 'a',
      parameters: { type: 'object' },
      strict: false,
    })
    expect('function' in out[0]!).toBe(false)
  })

  test('native 模式下常驻工具保留可选参数并显式声明 strict: false', () => {
    const resident = {
      name: 'read_file',
      description: '读取文件',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          line: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    }
    expect(buildTools([resident], 'native')).toEqual([
      {
        type: 'function',
        name: 'read_file',
        description: '读取文件',
        parameters: resident.parameters,
        strict: false,
      },
    ])
  })

  test('按需工具显式退出 Responses 的严格模式，允许按错误回执补传参数', () => {
    const tool = {
      name: 'workflow',
      description: '派发任务图',
      parameters: { type: 'object', properties: {} },
      strict: false,
    }
    expect(buildTools([tool])[0]).toMatchObject({ strict: false, parameters: tool.parameters })
  })

  /** 工具渲染在前缀的最前面，顺序变化会使整段缓存失效。 */
  test('按名称排序，顺序确定', () => {
    expect(buildTools(tools).map((t) => t.name)).toEqual(['a_tool', 'b_tool'])
  })
})

describe('用量口径', () => {
  const fresh = (): ProviderUsage => ({
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: 0,
    source: 'estimated',
  })

  /**
   * Responses 的 `input_tokens` 包含缓存命中，Anthropic 的不包含。
   * 不扣除时缓存命中越多，账单偏差越大；兼容适配器存在同一问题。
   */
  test('input_tokens 扣除缓存命中，统一为排他口径', () => {
    const u = fresh()
    applyUsage(u, {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens: 50,
    })
    expect(u.inputTokens).toBe(200)
    expect(u.cachedTokens).toBe(800)
  })

  /**
   * 原始失败形状：Gemini 未命中时省略整个 `input_tokens_details`，命中记为 null，
   * 运行页的命中与写入两列显示 N/A。
   */
  test('已回报用量而没有缓存明细时，返回的命中与写入为 0', () => {
    const u = fresh()
    applyUsage(u, { input_tokens: 100, output_tokens: 10 })
    expect(settleUsage(u)).toMatchObject({
      cachedTokens: 0,
      cacheReadMissing: true,
      cacheWriteTokens: 0,
      inputTokens: 100,
    })
    for (const cached_tokens of [0, 60]) {
      applyUsage(u, { input_tokens: 100, input_tokens_details: { cached_tokens } })
      const explicit = settleUsage(u)
      expect(explicit.cacheReadMissing).toBeUndefined()
      expect(explicit.cachedTokens).toBe(cached_tokens)
      expect(explicit.inputTokens).toBe(100 - cached_tokens)
    }
  })

  /**
   * 缓存写入量也包含在 `input_tokens` 中。不扣除时该部分会同时计入 inputTokens 与
   * cacheWriteTokens，`computeCost` 按 1.0x 与 1.25x 各计算一次。
   */
  test('input_tokens 同时扣除命中量与新写入量', () => {
    const u = fresh()
    applyUsage(u, {
      input_tokens: 2600,
      input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 400 },
      output_tokens: 50,
    })
    expect(u.cachedTokens).toBe(2000)
    expect(u.cacheWriteTokens).toBe(400)
    expect(u.inputTokens).toBe(200)
  })

  test('没有 cache_write_tokens 时返回 0，且不影响 inputTokens', () => {
    const u = fresh()
    applyUsage(u, {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens: 10,
    })
    expect(settleUsage(u).cacheWriteTokens).toBe(0)
    expect(u.inputTokens).toBe(200)
  })

  test('推理 token 单独读取', () => {
    const u = fresh()
    applyUsage(u, {
      input_tokens: 10,
      output_tokens: 90,
      output_tokens_details: { reasoning_tokens: 70 },
    })
    expect(u.reasoningTokens).toBe(70)
  })

  test('端点返回用量时标记为 provider，不再视为估算', () => {
    const u = fresh()
    applyUsage(u, { input_tokens: 1, output_tokens: 1 })
    expect(u.source).toBe('provider')
  })

  test('没有 usage 字段时保持原样', () => {
    const u = fresh()
    applyUsage(u, undefined)
    expect(u.source).toBe('estimated')
  })

  /** 原始失败形状：usage 为空对象时记为 provider 回报，账本把全部为 0 的用量当作真实值。 */
  test('usage 为空对象或字段不是数值时保持未回报', () => {
    for (const raw of [{}, { input_tokens: '10', output_tokens: null }]) {
      const u = fresh()
      applyUsage(u, raw)
      expect(u).toEqual(fresh())
    }
  })
})

describe('装配', () => {
  test('factory 能够构造 responses 适配器', async () => {
    const { buildAdapter } = await import('../factory.ts')
    const a = buildAdapter({
      kind: 'openai_responses',
      apiKey: 'sk-x',
      model: 'gpt-5',
      baseUrl: 'https://relay.example/v1',
    })
    expect(a.kind).toBe('openai_responses')
  })

  /**
   * `transmits` 必须按 spec 的参数格式计算，不能是类级常量，也不能只检查档位表是否非空。
   *
   * `gpt-5` 不在目录中 → `thinking:'none'` + `effortLevels:[]` → 装配期省略整个 reasoning，
   * 请求中没有任何相关字节。此处若声明为 true，`qy probe` 的探针会判定「通过」
   * （并非端点支持，而是客户端未发送），`--save` 再将无依据的结论写回目录。
   *
   * `claude-opus-5` 是相反情形：`lookupModel` 的回退只改写协议、保留能力约束，
   * 因此该模型以五档 effort 使用 Responses 协议，但 `output_config.effort` 无法经由本
   * 协议发送，声明为可发送同样会导致误判通过。
   */
  test('按参数格式声明：无法发送的字段不得声明为可发送', async () => {
    const { buildAdapter } = await import('../factory.ts')
    const unknown = buildAdapter({
      kind: 'openai_responses',
      apiKey: 'sk-x',
      model: 'gpt-5',
      baseUrl: 'https://relay.example/v1',
    })
    expect(unknown.transmits).toEqual({ effort: false })

    const rewritten = buildAdapter({
      kind: 'openai_responses',
      apiKey: 'sk-x',
      model: 'claude-opus-5',
      baseUrl: 'https://relay.example/v1',
    })
    expect(rewritten.transmits).toEqual({ effort: false })

    const native = buildAdapter({
      kind: 'openai_responses',
      apiKey: 'sk-x',
      model: 'gemini-3.8-flash',
      baseUrl: 'https://relay.example/v1',
    })
    expect(native.transmits).toEqual({ effort: true })
  })

  test('spec 未知时使用保守默认值，不视为已知模型', async () => {
    const { buildAdapter } = await import('../factory.ts')
    const a = buildAdapter({
      kind: 'openai_responses',
      apiKey: 'sk-x',
      model: '没听说过',
      baseUrl: 'https://relay.example/v1',
    })
    expect(a.spec.id).toBe('没听说过')
    expect(a.spec.pricing.input).toBe(0)
  })

  test('lookupModel 对 responses 供应商同样返回保守默认值', () => {
    expect(lookupModel('x', 'openai_responses').thinking).toBe('none')
  })
})
