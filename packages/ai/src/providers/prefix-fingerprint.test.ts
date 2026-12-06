/**
 * 覆盖范围：`providers/prefix-fingerprint.ts` 以及四种协议适配器（`anthropic.ts`、`gemini.ts`、
 * `openai-responses.ts`、`openai-compat.ts`）在 `request_prepared` 处产出的有界前缀指纹与跨请求比对，
 * 验证正常追加、缓存断点滚动、系统与工具分离、前序改写定位、跨路线不可比、隐私无泄漏与零请求体改动。
 */

import { describe, expect, test } from 'bun:test'
import type { ProviderKind, ProviderRequestId } from '@qywork/core'
import { buildAdapter } from '../factory.ts'
import type { ChatRequest, ToolSchema, WireMessage } from '../types.ts'
import {
  compareWirePrefix,
  fingerprintWireBody,
  MAX_CACHE_CONTROL_SLOTS,
  MAX_PREFIX_SEGMENTS,
  type PreparedWirePrefix,
  wirePrefixRouteKey,
} from './prefix-fingerprint.ts'

const BASE_TOOLS: ToolSchema[] = [
  {
    name: 'read_file',
    description: '读取工作区文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

const EXTRA_TOOL: ToolSchema = {
  name: 'read_resource',
  description: '读取落盘资源',
  parameters: {
    type: 'object',
    properties: { resource_id: { type: 'string' } },
    required: ['resource_id'],
  },
}

const PROTOCOLS: { protocol: ProviderKind; model: string }[] = [
  { protocol: 'anthropic_messages', model: 'claude-opus-5-5' },
  { protocol: 'gemini_generate_content', model: 'gemini-4-neon' },
  { protocol: 'openai_responses', model: 'gpt-6.2-astra' },
  { protocol: 'openai_chat_completions', model: 'deepseek-v4-pro' },
]

function makeBodyFor(
  protocol: ProviderKind,
  model: string,
  req: ChatRequest,
): Record<string, unknown> {
  const adapter = buildAdapter({
    kind: protocol,
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'sk-secret-key-should-never-appear',
    model,
  }) as unknown as { buildBody(r: ChatRequest): Record<string, unknown> }
  return adapter.buildBody(req)
}

function nativeReasoningFor(protocol: ProviderKind): WireMessage['responseReasoning'] {
  if (protocol === 'gemini_generate_content') {
    return {
      items: [{ type: 'google_chat_signature', callId: 'call_1', signature: 'SECRET_GEM_SIG_991' }],
      tokens: 20,
    }
  }
  if (protocol === 'openai_responses') {
    return {
      items: [
        {
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: 'SECRET_ENC_BLOB_992',
          summary: [],
        },
      ],
      tokens: 20,
    }
  }
  if (protocol === 'anthropic_messages') {
    return {
      items: [
        {
          type: 'thinking',
          thinking: 'PRIVATE_THINKING_TEXT_993',
          signature: 'SECRET_ANTH_SIG_994',
        },
      ],
      tokens: 20,
    }
  }
  return undefined
}

describe('协议最终请求体前缀指纹与比对', () => {
  for (const { protocol, model } of PROTOCOLS) {
    test(`${protocol}：区分正常追加、断点滚动、系统变更、工具变更、前序改写与前缀缩减`, () => {
      const sysLong = '系统提示词基线约束内容。'.repeat(280)
      const routeKey = wirePrefixRouteKey('cloud', protocol, model)
      const req = (
        systemText: string,
        tools: ToolSchema[],
        messages: WireMessage[],
      ): ChatRequest => ({
        model,
        system: [{ text: systemText, cacheBreakpoint: true }],
        tools,
        messages,
        maxOutputTokens: 512,
      })

      const u1: WireMessage = {
        role: 'user',
        content: '检查配置文件 SECRET_PROMPT_TEXT_111。'.repeat(12),
        cacheBreakpoint: true,
      }
      const reasoning = nativeReasoningFor(protocol)
      const a1: WireMessage = {
        role: 'assistant',
        content: '先读取文件。',
        toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'a.ts' } }],
        ...(reasoning ? { responseReasoning: reasoning } : {}),
        ...(protocol === 'openai_chat_completions'
          ? { reasoningContent: 'PRIVATE_REASONING_995' }
          : {}),
      }
      const t1: WireMessage = {
        role: 'tool',
        toolCallId: 'call_1',
        content: JSON.stringify({
          tool: 'read_file',
          status: 'success',
          result: 'FULL_RESULT_BODY',
        }),
        cacheBreakpoint: true,
      }
      const a2: WireMessage = { role: 'assistant', content: '已完成第一步。' }
      const u2: WireMessage = {
        role: 'user',
        content: '继续第二步核对。'.repeat(12),
        cacheBreakpoint: true,
      }
      const a3: WireMessage = { role: 'assistant', content: '已完成第二步。' }
      const u3: WireMessage = {
        role: 'user',
        content: '继续第三步核对。'.repeat(12),
        cacheBreakpoint: true,
      }
      const a4: WireMessage = { role: 'assistant', content: '已完成第三步。' }
      const u4: WireMessage = {
        role: 'user',
        content: '继续第四步核对。'.repeat(12),
        cacheBreakpoint: true,
      }

      const body1 = makeBodyFor(protocol, model, req(sysLong, BASE_TOOLS, [u1, a1, t1]))
      const rawBefore = JSON.stringify(body1)
      const p1 = fingerprintWireBody(protocol, body1)
      // 观测过程不得修改请求体字节。
      expect(JSON.stringify(body1)).toBe(rawBefore)

      // 首次请求无前序指纹，判定为不可比。
      const cmpFirst = compareWirePrefix(null, { routeKey, ...p1 })
      expect(cmpFirst.status).toBe('incomparable')
      expect(cmpFirst.previousRequestId).toBeNull()

      // 正常追加：不得误报为前序改写。
      const p2 = fingerprintWireBody(
        protocol,
        makeBodyFor(protocol, model, req(sysLong, BASE_TOOLS, [u1, a1, t1, a2, u2])),
      )
      const cmpAppend = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey, ...p2 },
      )
      expect(cmpAppend.status).toBe('append_only')
      expect(cmpAppend.firstChangedSlot).toBeNull()
      expect(cmpAppend.sharedPrefixItems).toBe(p1.fingerprint.itemCount)

      // 连续追加触发断点滚动时（Anthropic 超过断点预算），区分断点滚动且不误报前序内容变化。
      const p3 = fingerprintWireBody(
        protocol,
        makeBodyFor(protocol, model, req(sysLong, BASE_TOOLS, [u1, a1, t1, a2, u2, a3, u3])),
      )
      const p4 = fingerprintWireBody(
        protocol,
        makeBodyFor(
          protocol,
          model,
          req(sysLong, BASE_TOOLS, [u1, a1, t1, a2, u2, a3, u3, a4, u4]),
        ),
      )
      const cmpRoll = compareWirePrefix(
        { requestId: 'pr_3' as ProviderRequestId, routeKey, ...p3 },
        { routeKey, ...p4 },
      )
      if (protocol === 'anthropic_messages') {
        expect(cmpRoll.status).toBe('cache_breakpoint_rolled')
        expect(cmpRoll.cacheBreakpointsRolled).toBe(true)
        expect(cmpRoll.firstChangedSlot).toBeNull()
        expect(cmpRoll.sharedPrefixItems).toBe(p3.fingerprint.itemCount)
      } else {
        expect(cmpRoll.status).toBe('append_only')
        expect(cmpRoll.cacheBreakpointsRolled).toBe(false)
      }

      // 系统提示词变更与工具表变更彼此可分。
      const pSys = fingerprintWireBody(
        protocol,
        makeBodyFor(
          protocol,
          model,
          req(`${sysLong}\n附加系统变更`, BASE_TOOLS, [u1, a1, t1, a2, u2]),
        ),
      )
      const cmpSys = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey, ...pSys },
      )
      expect(cmpSys.status).toBe('system_changed')
      expect(cmpSys.firstChangedSlot).toBe('system')

      const pTools = fingerprintWireBody(
        protocol,
        makeBodyFor(
          protocol,
          model,
          req(sysLong, [...BASE_TOOLS, EXTRA_TOOL], [u1, a1, t1, a2, u2]),
        ),
      )
      const cmpTools = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey, ...pTools },
      )
      expect(cmpTools.status).toBe('tools_changed')
      expect(cmpTools.firstChangedSlot).toBe('tools')

      // 改写前序工具结果时准确定位到首个变化槽位。
      const t1Mutated: WireMessage = {
        ...t1,
        content: JSON.stringify({ tool: 'read_file', status: 'success', result_omitted: true }),
      }
      const pMut = fingerprintWireBody(
        protocol,
        makeBodyFor(protocol, model, req(sysLong, BASE_TOOLS, [u1, a1, t1Mutated, a2, u2])),
      )
      const cmpMut = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey, ...pMut },
      )
      expect(cmpMut.status).toBe('prior_item_mutated')
      expect(cmpMut.firstChangedSlot).toMatch(/^item\[\d+\]$/)
      expect(cmpMut.sharedPrefixItems).toBeLessThan(p1.fingerprint.itemCount)

      // 压缩替换前序历史时报告前缀替换或缩减。
      const pCompacted = fingerprintWireBody(
        protocol,
        makeBodyFor(
          protocol,
          model,
          req(sysLong, BASE_TOOLS, [{ role: 'user', content: '[摘要]' }, u2]),
        ),
      )
      const cmpCompacted = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey, ...pCompacted },
      )
      expect(cmpCompacted.status).toBe('prefix_replaced_or_shrunk')
      expect(cmpCompacted.firstChangedSlot).toBe('item[0]')

      // 切换路线或模型时判定不可比。
      const cmpDiffRoute = compareWirePrefix(
        { requestId: 'pr_1' as ProviderRequestId, routeKey, ...p1 },
        { routeKey: wirePrefixRouteKey('other', protocol, model), ...p2 },
      )
      expect(cmpDiffRoute.status).toBe('incomparable')

      // 隐私边界：落盘指纹与比对对象不含原文、思考、签名、密文或密钥。
      const serialized = JSON.stringify({ fp: p1.fingerprint, cmp: cmpAppend })
      for (const secret of [
        'SECRET_PROMPT_TEXT_111',
        'SECRET_GEM_SIG_991',
        'SECRET_ENC_BLOB_992',
        'PRIVATE_THINKING_TEXT_993',
        'SECRET_ANTH_SIG_994',
        'PRIVATE_REASONING_995',
        'FULL_RESULT_BODY',
        'sk-secret-key',
      ]) {
        expect(serialized).not.toContain(secret)
      }
    })
  }

  test('超长会话的分段指纹保持有界，跨 run 无内存逐条哈希仍能定位前序改写与截断', () => {
    const items = Array.from({ length: 180 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i} 条消息内容`,
    }))
    const routeKey = wirePrefixRouteKey('cloud', 'openai_responses', 'gpt-6.2-astra')
    const p1 = fingerprintWireBody('openai_responses', {
      instructions: 'sys',
      tools: [],
      input: items,
    })
    expect(p1.fingerprint.segmentHashes.length).toBeLessThanOrEqual(MAX_PREFIX_SEGMENTS)
    expect(p1.fingerprint.cacheControlSlots.length).toBeLessThanOrEqual(MAX_CACHE_CONTROL_SLOTS)
    expect(p1.fingerprint.itemStride).toBeGreaterThan(1)

    // 模拟跨 run：仅携带落盘后的 fingerprint（不带内存 itemHashes）。
    const mutatedItems = items.map((m, i) => (i === 100 ? { ...m, content: '已改写第 100 条' } : m))
    const pMut = fingerprintWireBody('openai_responses', {
      instructions: 'sys',
      tools: [],
      input: [...mutatedItems, { role: 'user', content: '新追加消息' }],
    })
    const cmpMut = compareWirePrefix(
      { requestId: 'pr_prev' as ProviderRequestId, routeKey, fingerprint: p1.fingerprint },
      { routeKey, ...pMut },
    )
    expect(cmpMut.status).toBe('prior_item_mutated')
    expect(cmpMut.firstChangedSlot).toMatch(/^items\[\d+\.\.\d+\]$/)

    const pTrunc = fingerprintWireBody('openai_responses', {
      instructions: 'sys',
      tools: [],
      input: items.slice(0, 120),
    })
    const cmpTrunc = compareWirePrefix(
      { requestId: 'pr_prev' as ProviderRequestId, routeKey, fingerprint: p1.fingerprint },
      { routeKey, ...pTrunc },
    )
    expect(cmpTrunc.status).toBe('prefix_truncated')
    expect(cmpTrunc.firstChangedSlot).toBe('item[120]')
  })

  test('适配器在 request_prepared 中携带协议前缀指纹且不改动实际发送的 HTTP 请求体', async () => {
    let capturedBody = ''
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        capturedBody = await req.text()
        const sse = [
          'event: response.completed',
          'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":2,"input_tokens_details":{"cached_tokens":0}}}}',
          '',
        ].join('\n')
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    try {
      const model = 'gpt-6.2-astra'
      const adapter = buildAdapter({
        kind: 'openai_responses',
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: 'sk-test-wire-secret',
        model,
      })
      const chatReq: ChatRequest = {
        model,
        system: [{ text: '系统提示词' }],
        tools: BASE_TOOLS,
        messages: [{ role: 'user', content: '测试正文内容' }],
        maxOutputTokens: 128,
      }
      let prepared: PreparedWirePrefix | undefined
      for await (const ev of adapter.stream(chatReq)) {
        if (ev.type === 'request_prepared') prepared = ev.wirePrefix
      }
      expect(prepared).toBeDefined()
      expect(prepared!.fingerprint.protocol).toBe('openai_responses')
      expect(prepared!.fingerprint.itemCount).toBe(1)
      const parsedBody = JSON.parse(capturedBody) as Record<string, unknown>
      expect(parsedBody).not.toHaveProperty('wirePrefix')
      expect(parsedBody).not.toHaveProperty('prefixFingerprint')
      expect(JSON.stringify(prepared!.fingerprint)).not.toContain('sk-test-wire-secret')
      expect(JSON.stringify(prepared!.fingerprint)).not.toContain('测试正文内容')
    } finally {
      server.stop(true)
    }
  })

  test('工具参数 schema 与 tool_use.input 中的同名 cache_control 业务字段不被剥离，值变化可被准确定位', () => {
    const routeKey = wirePrefixRouteKey('cloud', 'anthropic_messages', 'claude-opus-5-5')
    const httpTool = (desc: string): ToolSchema => ({
      name: 'http_upload',
      description: '上传对象并设置 HTTP 响应头',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          cache_control: { type: 'string', description: desc },
        },
        required: ['url'],
      },
    })
    const baseReq = (desc: string, headerVal: string): ChatRequest => ({
      model: 'claude-opus-5-5',
      system: [{ text: '系统提示词基线。'.repeat(280), cacheBreakpoint: true }],
      tools: [httpTool(desc)],
      messages: [
        { role: 'user', content: '上传构建产物。', cacheBreakpoint: true },
        {
          role: 'assistant',
          content: '开始上传。',
          toolCalls: [
            {
              id: 'call_upload_1',
              name: 'http_upload',
              arguments: { url: 'https://example.com/a.bin', cache_control: headerVal },
            },
          ],
          cacheBreakpoint: true,
        },
      ],
      maxOutputTokens: 256,
    })

    const pBase = fingerprintWireBody(
      'anthropic_messages',
      makeBodyFor('anthropic_messages', 'claude-opus-5-5', baseReq('默认 no-store', 'no-store')),
    )
    // 仅改变工具参数 schema 中同名业务属性 cache_control 的定义，必须识别为 tools_changed。
    const pSchemaChanged = fingerprintWireBody(
      'anthropic_messages',
      makeBodyFor(
        'anthropic_messages',
        'claude-opus-5-5',
        baseReq('允许 public max-age', 'no-store'),
      ),
    )
    const cmpSchema = compareWirePrefix(
      { requestId: 'pr_schema_1' as ProviderRequestId, routeKey, ...pBase },
      { routeKey, ...pSchemaChanged },
    )
    expect(cmpSchema.status).toBe('tools_changed')
    expect(cmpSchema.firstChangedSlot).toBe('tools')
    expect(cmpSchema.cacheBreakpointsRolled).toBe(false)

    // 仅改变 tool_use.input 中同名业务字段 cache_control 的取值，必须定位到该消息且不得误标为断点滚动。
    const pInputChanged = fingerprintWireBody(
      'anthropic_messages',
      makeBodyFor(
        'anthropic_messages',
        'claude-opus-5-5',
        baseReq('默认 no-store', 'public, max-age=60'),
      ),
    )
    const cmpInput = compareWirePrefix(
      { requestId: 'pr_input_1' as ProviderRequestId, routeKey, ...pBase },
      { routeKey, ...pInputChanged },
    )
    expect(cmpInput.status).toBe('prior_item_mutated')
    expect(cmpInput.firstChangedSlot).toBe('item[1]')
    expect(cmpInput.cacheBreakpointsRolled).toBe(false)
  })

  test('同条数下普通消息内容改写不因 rawItemsHash 变化误标为缓存断点滚动', () => {
    for (const { protocol, model } of PROTOCOLS) {
      const routeKey = wirePrefixRouteKey('cloud', protocol, model)
      const sys = '系统提示词基线。'.repeat(280)
      const pA = fingerprintWireBody(
        protocol,
        makeBodyFor(protocol, model, {
          model,
          system: [{ text: sys, cacheBreakpoint: true }],
          tools: BASE_TOOLS,
          messages: [
            { role: 'user', content: '原始正文甲', cacheBreakpoint: true },
            { role: 'assistant', content: '回复甲' },
          ],
          maxOutputTokens: 128,
        }),
      )
      const pB = fingerprintWireBody(
        protocol,
        makeBodyFor(protocol, model, {
          model,
          system: [{ text: sys, cacheBreakpoint: true }],
          tools: BASE_TOOLS,
          messages: [
            { role: 'user', content: '修改后的正文乙', cacheBreakpoint: true },
            { role: 'assistant', content: '回复甲' },
          ],
          maxOutputTokens: 128,
        }),
      )
      const cmp = compareWirePrefix(
        { requestId: 'pr_same_len' as ProviderRequestId, routeKey, ...pA },
        { routeKey, ...pB },
      )
      expect(cmp.status).toBe('prior_item_mutated')
      expect(cmp.firstChangedSlot).toBe('item[0]')
      expect(cmp.cacheBreakpointsRolled).toBe(false)
    }
  })
})
