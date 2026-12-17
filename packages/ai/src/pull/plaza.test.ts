/**
 * 覆盖 `plaza.ts`（模型广场的价格折算），以及 `index.ts` 在没有计费清单时把广场价格附到型号列表中的对话型号。
 * 广场数据的形状取自 2026-11-04 读取的某第三方接口的 `/api/v1/model-plaza`，价格为每 token 的美元基础价。
 */

import { afterAll, expect, test } from 'bun:test'
import { applySpecOverride, computeCost, lookupModel, type SpecOverride } from '../catalog.ts'
import { pullModels } from './index.ts'
import { plazaPrices } from './plaza.ts'

const M = 1e-6
const tier = (min: number, input: number, output: number, cacheRead: number, write: number) => ({
  min_tokens: min,
  max_tokens: null,
  input_price: input * M,
  output_price: output * M,
  cache_read_price: cacheRead * M,
  cache_write_price: write * M,
})
const model = (name: string, input: number, output: number, cacheRead: number, write: number) => ({
  name,
  pricing: {
    billing_mode: 'token',
    input_price: input * M,
    output_price: output * M,
    cache_read_price: cacheRead * M,
    cache_write_price: write * M,
    intervals: [] as ReturnType<typeof tier>[],
  },
})
const group = (rate: number, models: unknown[], extra: Record<string, unknown> = {}) => ({
  rate_multiplier: rate,
  peak_rate_enabled: false,
  long_context_pricing_enabled: true,
  models,
  ...extra,
})

const astra = model('gpt-6-astra', 10, 50, 1, 12.5)
astra.pricing.intervals = [tier(0, 10, 50, 1, 12.5), tier(272_000, 20, 75, 2, 25)]
// 站点按 $6 / $36 收费，与模型库的标准价 $5 / $30 不一致，分档也由站点自定。
const sol = model('gpt-5.6-sol', 6, 36, 0.6, 7.5)
sol.pricing.intervals = [tier(0, 6, 36, 0.6, 7.5), tier(272_000, 12, 54, 1.2, 15)]

const PLAZA = {
  code: 0,
  data: {
    groups: [
      group(0.33, [astra, sol, model('both', 1, 2, 0, 0)]),
      group(0.33, [astra]),
      group(0.5, [model('both', 1, 2, 0, 0)]),
      group(0.25, [model('peak-only', 1, 2, 0, 0)], { peak_rate_enabled: true }),
      group(1, [{ name: 'per-call', pricing: { billing_mode: 'per_request', input_price: null } }]),
    ],
  },
}

test('基础价与分档都与模型库官方价一致时写倍率；站点自定的价格写单价并带站点的分档', () => {
  const prices = plazaPrices(PLAZA, 'openai_responses')
  expect(prices?.get('gpt-6-astra')).toEqual({ scale: 0.33, currency: 'USD' })
  const relay = prices?.get('gpt-5.6-sol') as SpecOverride
  expect(relay).toMatchObject({ input: 1.98, output: 11.88, cacheRead: 0.198, currency: 'USD' })
  // 30 万 token 的请求按站点的高档实扣：(300K × $12 + 1000 × $54) × 0.33。
  const spec = applySpecOverride(lookupModel('gpt-5.6-sol', 'openai_responses'), relay)
  const usage = { inputTokens: 300_000, outputTokens: 1000 }
  expect(computeCost(spec, usage)).toBeCloseTo((300_000 * 12 + 1000 * 54) * 1e-6 * 0.33, 9)
  expect(computeCost(spec, { inputTokens: 1000, outputTokens: 0 })).toBeCloseTo(0.00198, 9)
})

test('分组倍率不一致、分组开启高峰加价、不按 token 计费时价格不明；格式无法识别时返回 null', () => {
  const prices = plazaPrices(PLAZA, 'openai_responses')
  expect(prices?.has('both')).toBe(false)
  expect(prices?.has('peak-only')).toBe(false)
  expect(prices?.has('per-call')).toBe(false)
  expect(plazaPrices({ data: [] }, 'openai_responses')).toBeNull()
})

test('同名分组仅按当前接口明确提供的基础价匹配，不按顺序、倍率高低或参考价选择', () => {
  const a = group(0.14, [model('pro', 9, 27, 0.3, 0)])
  const b = group(0.3, [model('pro', 4.5, 13.5, 0.15, 0)])
  const pricing = { unit: 'USD/1M tokens', input: 4.5, output: 13.5, cache_read: 0.15 }
  const price = (groups: unknown[], quote: unknown) =>
    plazaPrices({ data: { groups } }, 'openai_chat_completions', [
      { id: 'pro', pricing: quote, reference_pricing: pricing },
    ])?.get('pro')
  const expected = {
    input: 1.35,
    output: 4.05,
    cacheRead: 0.045,
    cacheWrite: 0,
    currency: 'USD',
  } as const
  expect(price([a, b], pricing)).toEqual(expected)
  expect(price([b, a], pricing)).toEqual(expected)
  expect(price([b, a, b], pricing)).toEqual(expected)
  for (const quote of [
    null,
    { ...pricing, unit: 'CNY/1M tokens' },
    { ...pricing, output: 13 },
    { ...pricing, cache_read: 0.3 },
  ]) {
    expect(price([a, b], quote)).toBeUndefined()
  }
  expect(price([a, b, { ...b, rate_multiplier: 0.5 }], pricing)).toBeUndefined()
  expect(price([a, { ...b, peak_rate_enabled: true }], pricing)).toBeUndefined()
  expect(price([a, b, group(0.3, [model('pro', 4.5, 13.5, 0.15, 1)])], pricing)).toBeUndefined()
})

test('同名分组的长上下文分档数量一致但价格不同，不能确认报价', () => {
  const entry = (input: number) => ({
    ...astra,
    pricing: { ...astra.pricing, intervals: [tier(272_000, input, 75, 2, 25)] },
  })
  const groups = [group(0.33, [entry(20)]), group(0.33, [entry(22)])]
  expect(plazaPrices({ data: { groups } }, 'openai_responses')?.has(astra.name)).toBe(false)
})

const servers: ReturnType<typeof Bun.serve>[] = []
afterAll(async () => {
  for (const s of servers) await s.stop(true)
})

test('计费清单不可用时用型号列表的报价识别同名分组，保留小数和零缓存写入价', async () => {
  const id = 'deepseek-v4-pro'
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/v1/models')
        return Response.json({
          data: [
            { id, pricing: { input: 4.5, output: 13.5, cache_read: 0.15, unit: 'USD/1M tokens' } },
          ],
        })
      if (path === '/api/v1/model-plaza')
        return Response.json({
          data: {
            groups: [
              group(0.14, [model(id, 9, 27, 0.3, 0)]),
              group(0.3, [model(id, 4.5, 13.5, 0.15, 0)]),
            ],
          },
        })
      return new Response(null, { status: 401 })
    },
  })
  servers.push(server)
  const result = await pullModels(
    {
      kind: 'openai_chat_completions',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: 'fixture',
    },
    new AbortController().signal,
  )
  expect(result.models).toEqual([
    {
      id,
      output: 'chat',
      known: true,
      price: { input: 1.35, output: 4.05, cacheRead: 0.045, cacheWrite: 0, currency: 'USD' },
    },
  ])
})

test('没有计费清单时型号列表中的对话型号带广场价格；广场中没有的型号不带', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/v1/model-plaza') return Response.json(PLAZA)
      if (path === '/v1/models')
        return Response.json({ data: [{ id: 'gpt-6-astra' }, { id: 'gpt-6-luna' }] })
      return new Response('not found', { status: 404 })
    },
  })
  servers.push(server)
  const result = await pullModels(
    {
      kind: 'openai_responses',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: 'sk-test',
    },
    new AbortController().signal,
  )
  expect(result.source).toBe('models')
  expect(result.models).toEqual([
    { id: 'gpt-6-astra', output: 'chat', known: true, price: { scale: 0.33, currency: 'USD' } },
    { id: 'gpt-6-luna', output: 'chat', known: true },
  ])
})
