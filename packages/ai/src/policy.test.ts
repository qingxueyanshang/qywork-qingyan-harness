/**
 * 模型上下文策略与协议感知估算。
 *
 * 覆盖范围：`policy.ts` 的 `modelContextPolicy`（全目录阶梯价阈值、缓存策略、历史推理裁剪真值表、
 * 工具 schema 模式）以及 `estimateSchemasForSpec` / `estimateRequestForSpec` 在四种协议与严格模式下的估算差异与缓存行为。
 */

import { describe, expect, test } from 'bun:test'
import type { ProviderKind, ReasoningEcho } from '@qywork/core'
import {
  applySpecOverride,
  builtinCatalog,
  CHAT_REASONING_PROTOCOLS,
  lookupModel,
  type ModelSpec,
  reasoningReplay,
  unknownModel,
} from './catalog.ts'
import { estimateRequestForSpec, estimateSchemasForSpec, modelContextPolicy } from './policy.ts'
import { sendsStrict, strictify } from './providers/openai-compat.ts'
import { DEFAULT_DENSITY, estimateJson, estimateMessages, estimateText } from './tokens.ts'
import type { ChatRequest, ToolSchema } from './types.ts'

const EXPECTED_CLIFFS: Record<string, number> = {
  'claude-haiku-5-5': 100_001,
  'gpt-6.3-astra': 272_001,
  'gpt-6.2-astra': 272_001,
  'gpt-6.2-sol': 272_001,
  'gpt-6-astra': 272_001,
  'gpt-6.1-sol': 272_001,
  'gpt-6.1-terra': 272_001,
  'gpt-6-sol': 272_001,
  'gpt-6-luna': 272_001,
  'gpt-6-cyber': 272_001,
  'gpt-5.6-sol': 272_001,
  'gpt-5.6-terra': 272_001,
  'gpt-5.6-luna': 272_001,
  'gpt-5.6-cyber': 272_001,
  'muse-ember-1.0': 200_001,
  'gemini-3.1-pro-preview': 200_001,
  'grok-4.7': 200_000,
  'grok-4.6': 200_000,
  'grok-4.5': 200_000,
  'qwen3.7-plus': 256_001,
  'qwen3.7-flash': 32_001,
  'qwen3-vl-plus': 32_001,
  'qwen3-vl-flash': 32_001,
  'glm-4.7': 32_000,
  'glm-5v-turbo': 32_000,
  'glm-4.6v': 32_000,
  'MiniMax-M3': 524_289,
}

describe('modelContextPolicy 阶梯价阈值', () => {
  test('全目录阶梯价阈值精确导出，且不改写 contextWindow', () => {
    for (const spec of builtinCatalog()) {
      const windowBefore = spec.contextWindow
      const policy = modelContextPolicy(spec)
      const expectedCliff = EXPECTED_CLIFFS[spec.id] ?? null
      expect({ id: spec.id, provider: spec.provider, cliff: policy.priceCliffTokens }).toEqual({
        id: spec.id,
        provider: spec.provider,
        cliff: expectedCliff,
      })
      expect(spec.contextWindow).toBe(windowBefore)
    }
  })

  test('GLM-4.7 忽略 thresholdTokens 为 0 的输出双轴档，取 32K 输入阈值', () => {
    const glm = lookupModel('glm-4.7', 'openai_chat_completions')
    const policy = modelContextPolicy(glm)
    expect(policy.priceCliffTokens).toBe(32_000)
  })

  test('手动单价覆盖清除阶梯价阈值，倍率覆盖保留阶梯价阈值', () => {
    const sol = lookupModel('gpt-6.2-sol', 'openai_responses')
    const manual = applySpecOverride(sol, { input: 1, output: 5, cacheRead: 0.1 })
    expect(modelContextPolicy(manual).priceCliffTokens).toBeNull()

    const scaled = applySpecOverride(sol, { scale: 0.5, currency: 'CREDIT' })
    expect(modelContextPolicy(scaled).priceCliffTokens).toBe(272_001)
  })

  test('单价未上涨的档位不视为阶梯价悬崖', () => {
    const base: ModelSpec = {
      ...unknownModel('flat-tier', 'openai_responses'),
      pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 0, cacheWrite1h: 0 },
      longContext: [
        { thresholdTokens: 100_000, input: 2, output: 10, cacheRead: 0.2, note: '平价档' },
      ],
    }
    expect(modelContextPolicy(base).priceCliffTokens).toBeNull()
  })
})

describe('modelContextPolicy 缓存、推理与 schema 策略', () => {
  test('显式断点与默认短 TTL 仅按协议判定，写入附加费按单价判定', () => {
    for (const spec of builtinCatalog()) {
      const policy = modelContextPolicy(spec)
      const isAnthropic = spec.provider === 'anthropic_messages'
      expect(policy.cache.explicitBreakpoints).toBe(isAnthropic)
      expect(policy.cache.defaultTtlMs).toBe(isAnthropic ? 300_000 : null)
      expect(policy.cache.minCacheablePrefix).toBe(spec.minCacheablePrefix)
      expect(policy.cache.routing).toBe(spec.cacheRouting)
      const expectedSurcharge =
        spec.pricing.input !== null &&
        spec.pricing.cacheWrite5m !== null &&
        spec.pricing.cacheWrite5m > spec.pricing.input
      expect(policy.cache.hasWriteSurcharge).toBe(expectedSurcharge)
      expect(policy.reasoning.replay).toEqual(reasoningReplay(spec))
    }

    expect(
      modelContextPolicy(lookupModel('claude-opus-5-5', 'anthropic_messages')).cache
        .hasWriteSurcharge,
    ).toBe(true)
    expect(
      modelContextPolicy(lookupModel('gpt-6.2-sol', 'openai_responses')).cache.hasWriteSurcharge,
    ).toBe(true)
    expect(
      modelContextPolicy(lookupModel('deepseek-flash', 'openai_chat_completions')).cache
        .hasWriteSurcharge,
    ).toBe(false)
    expect(
      modelContextPolicy(lookupModel('kimi-k3.1-pro', 'openai_chat_completions')).cache
        .hasWriteSurcharge,
    ).toBe(false)
    expect(
      modelContextPolicy(lookupModel('gemini-4-neon', 'gemini_generate_content')).cache
        .hasWriteSurcharge,
    ).toBe(false)
  })

  test('prunableOnRebuild 对 4 种协议与 6 种 chatReasoningProtocol 组合满足完整真值表', () => {
    const providers: readonly ProviderKind[] = [
      'anthropic_messages',
      'openai_chat_completions',
      'openai_responses',
      'gemini_generate_content',
    ]
    const echoes: readonly ReasoningEcho[] = [
      'none',
      'encrypted_content',
      'reasoning_text',
      'reasoning_text_object',
    ]

    for (const provider of providers) {
      for (const chatReasoningProtocol of CHAT_REASONING_PROTOCOLS) {
        for (const reasoningEcho of echoes) {
          const spec: ModelSpec = {
            ...unknownModel('synthetic-model', provider),
            chatReasoningProtocol,
            reasoningEcho,
          }
          const policy = modelContextPolicy(spec)
          const replay = reasoningReplay(spec)
          let expected = false
          if (provider === 'anthropic_messages') {
            expected =
              chatReasoningProtocol === 'standard' || chatReasoningProtocol === 'deepseek_preserved'
          } else if (provider === 'openai_chat_completions') {
            expected = chatReasoningProtocol === 'deepseek_preserved'
          } else if (provider === 'openai_responses') {
            expected =
              chatReasoningProtocol === 'deepseek_preserved' &&
              (reasoningEcho === 'reasoning_text' || reasoningEcho === 'reasoning_text_object')
          } else {
            expected = false
          }
          expect({
            provider,
            chatReasoningProtocol,
            reasoningEcho,
            replay,
            prunable: policy.reasoning.prunableOnRebuild,
          }).toEqual({
            provider,
            chatReasoningProtocol,
            reasoningEcho,
            replay,
            prunable: expected,
          })
        }
      }
    }
  })

  test('内置目录典型模型的 prunableOnRebuild 与 schema.mode 符合协议契约', () => {
    expect(
      modelContextPolicy(lookupModel('claude-opus-5-5', 'anthropic_messages')).reasoning
        .prunableOnRebuild,
    ).toBe(true)
    expect(
      modelContextPolicy(lookupModel('deepseek-flash', 'openai_chat_completions')).reasoning
        .prunableOnRebuild,
    ).toBe(true)
    expect(
      modelContextPolicy(lookupModel('deepseek-flash', 'openai_responses')).reasoning
        .prunableOnRebuild,
    ).toBe(true)
    expect(
      modelContextPolicy(lookupModel('deepseek-flash', 'anthropic_messages')).reasoning
        .prunableOnRebuild,
    ).toBe(true)

    for (const [id, kind] of [
      ['gpt-6.2-sol', 'openai_responses'],
      ['grok-4.7', 'openai_responses'],
      ['grok-4.6', 'openai_responses'],
      ['qwen3.8-max', 'openai_chat_completions'],
      ['qwen4-max', 'openai_chat_completions'],
      ['glm-5.3', 'openai_chat_completions'],
      ['glm-5.3', 'openai_responses'],
      ['kimi-k3.1-pro', 'openai_chat_completions'],
      ['mimo-v2.6-pro', 'openai_chat_completions'],
      ['mimo-v2.6-pro', 'openai_responses'],
      ['mimo-v2.6-pro', 'anthropic_messages'],
      ['MiniMax-M3.1-Flash', 'anthropic_messages'],
      ['gemini-4-neon', 'openai_chat_completions'],
      ['gemini-4-neon', 'gemini_generate_content'],
    ] as const) {
      expect({
        id,
        kind,
        prunable: modelContextPolicy(lookupModel(id, kind)).reasoning.prunableOnRebuild,
      }).toEqual({ id, kind, prunable: false })
    }

    // Anthropic 与 Gemini 原生适配器始终报告 native，即使传入回退覆盖后的 strict 配置。
    expect(
      modelContextPolicy({
        ...lookupModel('qwen4-max', 'openai_chat_completions'),
        provider: 'anthropic_messages',
      }).schema.mode,
    ).toBe('native')
    expect(
      modelContextPolicy({
        ...lookupModel('qwen4-max', 'openai_chat_completions'),
        provider: 'gemini_generate_content',
      }).schema.mode,
    ).toBe('native')
    expect(modelContextPolicy(lookupModel('gpt-6.2-sol', 'openai_responses')).schema.mode).toBe(
      'native',
    )
    expect(
      modelContextPolicy(lookupModel('qwen4-max', 'openai_chat_completions')).schema.mode,
    ).toBe('openai_strict')
    expect(
      modelContextPolicy(lookupModel('deepseek-flash', 'openai_chat_completions')).schema.mode,
    ).toBe('native')
  })
})

describe('协议感知估算 estimateSchemasForSpec 与 estimateRequestForSpec', () => {
  const sampleTools: ToolSchema[] = [
    {
      name: 'write_file',
      description: '写入文件并指定覆盖模式',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          mode: { type: 'string', enum: ['create', 'overwrite'] },
          on_conflict: { type: 'string', enum: ['error', 'rename'] },
          content: { type: 'string' },
        },
        required: ['path', 'mode', 'content'],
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
      name: 'deferred_tool',
      description: '按需工具存根',
      strict: false,
      parameters: { type: 'object', properties: {} },
    },
  ]

  test('空工具数组返回 0；循环引用不抛出异常', () => {
    const spec = lookupModel('gpt-6.2-sol', 'openai_responses')
    expect(estimateSchemasForSpec([], spec)).toBe(0)
    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.self = cyclic
    expect(
      estimateSchemasForSpec([{ name: 'bad', description: '循环', parameters: cyclic }], spec),
    ).toBe(0)
  })

  test('反映 openai_strict 转换、Chat function 包装层及各协议键名的精确估算差异', () => {
    const d = DEFAULT_DENSITY
    const respNative = estimateSchemasForSpec(sampleTools, {
      provider: 'openai_responses',
      chatToolSchema: 'native',
      density: d,
    })
    const respStrict = estimateSchemasForSpec(sampleTools, {
      provider: 'openai_responses',
      chatToolSchema: 'openai_strict',
      density: d,
    })
    const chatNative = estimateSchemasForSpec(sampleTools, {
      provider: 'openai_chat_completions',
      chatToolSchema: 'native',
      density: d,
    })
    const chatStrict = estimateSchemasForSpec(sampleTools, {
      provider: 'openai_chat_completions',
      chatToolSchema: 'openai_strict',
      density: d,
    })
    const anthropicEst = estimateSchemasForSpec(sampleTools, {
      provider: 'anthropic_messages',
      chatToolSchema: 'openai_strict',
      density: d,
    })
    const geminiEst = estimateSchemasForSpec(sampleTools, {
      provider: 'gemini_generate_content',
      chatToolSchema: 'openai_strict',
      density: d,
    })

    expect(respStrict).toBeGreaterThan(respNative)
    expect(chatStrict).toBeGreaterThan(chatNative)
    expect(chatStrict).toBeGreaterThan(respStrict)

    // 逐协议核对与适配器实际序列化 JSON 的 estimateJson 一致。
    const sorted = [...sampleTools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    expect(anthropicEst).toBe(
      estimateJson(
        sorted.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        })),
        d,
      ),
    )
    expect(geminiEst).toBe(
      estimateJson(
        sorted.map((t) => ({
          name: t.name,
          description: t.description,
          parametersJsonSchema: t.parameters,
        })),
        d,
      ),
    )
    expect(respNative).toBe(
      estimateJson(
        sorted.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          strict: false,
        })),
        d,
      ),
    )
    expect(respStrict).toBe(
      estimateJson(
        sorted.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: sendsStrict(t, 'openai_strict') ? strictify(t.parameters) : t.parameters,
          strict: sendsStrict(t, 'openai_strict'),
        })),
        d,
      ),
    )
    expect(chatNative).toBe(
      estimateJson(
        sorted.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        })),
        d,
      ),
    )
    expect(chatStrict).toBe(
      estimateJson(
        sorted.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: sendsStrict(t, 'openai_strict') ? strictify(t.parameters) : t.parameters,
            ...(sendsStrict(t, 'openai_strict') ? { strict: true } : {}),
          },
        })),
        d,
      ),
    )
  })

  test('仅含 strict 为 false 的存根工具时，strict 与 native 估算完全一致', () => {
    const stubs: ToolSchema[] = [
      {
        name: 'stub_a',
        description: '存根',
        strict: false,
        parameters: { type: 'object', properties: {} },
      },
    ]
    expect(
      estimateSchemasForSpec(stubs, {
        provider: 'openai_responses',
        chatToolSchema: 'openai_strict',
        density: DEFAULT_DENSITY,
      }),
    ).toBe(
      estimateSchemasForSpec(stubs, {
        provider: 'openai_responses',
        chatToolSchema: 'native',
        density: DEFAULT_DENSITY,
      }),
    )
  })

  test('同引用数组命中缓存且在不同密度下独立缩放，长度变化时自动失效', () => {
    const mutable: ToolSchema[] = [...sampleTools]
    const gpt = lookupModel('gpt-6.2-sol', 'openai_responses')
    const claudeDensity = lookupModel('claude-opus-5-5', 'anthropic_messages').density

    const first = estimateSchemasForSpec(mutable, gpt)
    const second = estimateSchemasForSpec(mutable, gpt)
    expect(second).toBe(first)

    // 复用同一份特征计数，切换密度后结果按新密度重算。
    const withClaudeDensity = estimateSchemasForSpec(mutable, {
      provider: 'openai_responses',
      chatToolSchema: gpt.chatToolSchema,
      density: claudeDensity,
    })
    expect(withClaudeDensity).toBeGreaterThan(first)

    mutable.push({
      name: 'extra_tool',
      description: '追加的工具定义',
      strict: true,
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    })
    expect(estimateSchemasForSpec(mutable, gpt)).toBeGreaterThan(first)
  })

  test('estimateRequestForSpec 等于系统提示词、协议形态工具与消息估算之和', () => {
    const spec = lookupModel('gpt-6.2-sol', 'openai_responses')
    const req: ChatRequest = {
      model: spec.id,
      system: [{ text: '冻结系统提示词' }],
      messages: [{ role: 'user', content: '执行一次检查' }],
      tools: sampleTools,
      maxOutputTokens: 1024,
    }
    expect(estimateRequestForSpec(req, spec)).toBe(
      estimateText('冻结系统提示词', spec.density) +
        estimateText('遵循开发者消息中的指令。', spec.density) +
        estimateSchemasForSpec(req.tools, spec) +
        estimateMessages(req.messages, spec.density),
    )
  })
})
