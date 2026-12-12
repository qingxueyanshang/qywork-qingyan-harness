/** 覆盖 `search/port.ts`：各类配置下列出的来源，以及搜索花费的记账。 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { MediaSpend } from '@qywork/core'
import type { BrowserSearchPort } from '@qywork/tools'
import type { QyConfig } from '../config.ts'
import { makeSearchPort, searchSources } from './port.ts'

const DS_MODELS = { 'deepseek-flash': {} }

describe('可用来源', () => {
  test('未登录、没有 DeepSeek Key：只有 DuckDuckGo', () => {
    const config: QyConfig = {
      providers: { mine: { kind: 'openai_chat_completions', apiKey: 'k', models: {} } },
    }
    expect(searchSources(config)).toEqual([{ name: 'duckduckgo' }])
  })

  test('已登录：云端排在第一位，地址去掉末尾的斜杠', () => {
    const config: QyConfig = {
      providers: {
        qywork: {
          kind: 'anthropic_messages',
          apiKey: 'qyd_x',
          baseUrl: 'https://qywork.io/',
          models: {},
        },
      },
    }
    expect(searchSources(config)).toEqual([
      { name: 'cloud', provider: 'qywork', origin: 'https://qywork.io', key: 'qyd_x' },
      { name: 'duckduckgo' },
    ])
  })

  test('DeepSeek 官方端点的 Key 可用于搜索，两种协议的地址都识别', () => {
    for (const baseUrl of ['https://api.deepseek.com/v1', 'https://api.deepseek.com/anthropic']) {
      const config: QyConfig = {
        providers: {
          ds: { kind: 'openai_chat_completions', apiKey: 'sk-1', baseUrl, models: DS_MODELS },
        },
      }
      expect(searchSources(config)[0]).toEqual({ name: 'deepseek', provider: 'ds', key: 'sk-1' })
    }
  })

  test('未填地址时按模型的厂商取官方端点', () => {
    const config: QyConfig = {
      providers: { ds: { kind: 'openai_chat_completions', apiKey: 'sk-2', models: DS_MODELS } },
    }
    expect(searchSources(config)[0]).toEqual({ name: 'deepseek', provider: 'ds', key: 'sk-2' })
  })

  test('经第三方接口调用 DeepSeek 模型的 Key 不用于搜索', () => {
    const config: QyConfig = {
      providers: {
        relay: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-3',
          baseUrl: 'https://relay.example.com/v1',
          models: DS_MODELS,
        },
        nokey: {
          kind: 'openai_chat_completions',
          baseUrl: 'https://api.deepseek.com/v1',
          models: DS_MODELS,
        },
      },
    }
    expect(searchSources(config)).toEqual([{ name: 'duckduckgo' }])
  })

  test('已登录且有 DeepSeek Key：云端、DeepSeek、DuckDuckGo 依次排列', () => {
    const config: QyConfig = {
      providers: {
        ds: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-4',
          baseUrl: 'https://api.deepseek.com',
          models: DS_MODELS,
        },
        qywork: {
          kind: 'anthropic_messages',
          apiKey: 'qyd_y',
          baseUrl: 'https://qywork.io',
          models: {},
        },
      },
    }
    expect(searchSources(config).map((s) => s.name)).toEqual(['cloud', 'deepseek', 'duckduckgo'])
  })

  test('内置浏览器可用时列在最后，使用装配方提供的端口', () => {
    const page: BrowserSearchPort = { search: () => Promise.resolve({ ok: true, hits: [] }) }
    expect(searchSources({ providers: {} }, page)).toEqual([
      { name: 'duckduckgo' },
      { name: 'browser', page },
    ])
  })
})

describe('花费记账', () => {
  let server: ReturnType<typeof Bun.serve>
  let credits = 0
  let results: unknown[] = []
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ results, credits }),
    })
  })
  afterAll(() => server.stop(true))
  const config = (): QyConfig => ({
    providers: {
      qywork: {
        kind: 'anthropic_messages',
        apiKey: 'qyd_z',
        baseUrl: `http://127.0.0.1:${server.port}`,
        models: {},
      },
    },
  })

  test('云端扣费时记一条联网搜索花费，金额为网关返回的积分', async () => {
    credits = 0.00215
    results = [{ title: 't', url: 'https://a.dev', snippet: '', date: null, site: null }]
    const spends: MediaSpend[] = []
    const r = await makeSearchPort(config(), (s) => spends.push(s)).search(
      'q',
      5,
      new AbortController().signal,
    )
    expect(r).toMatchObject({ ok: true, source: 'cloud', failures: [] })
    expect(spends).toEqual([
      {
        kind: 'web_search',
        provider: 'qywork',
        model: '云端搜索',
        output: 'search',
        quantity: 1,
        cost: 0.00215,
        currency: 'CREDIT',
        at: expect.any(Number),
      },
    ])
  })

  test('没有结果时不记花费', async () => {
    credits = 0
    results = []
    const spends: MediaSpend[] = []
    const r = await makeSearchPort(config(), (s) => spends.push(s)).search(
      'q',
      5,
      new AbortController().signal,
    )
    expect(r).toMatchObject({ ok: true, source: 'cloud', hits: [] })
    expect(spends).toEqual([])
  })
})

describe('网页读取路径和费用', () => {
  const cfg: QyConfig = {
    providers: {
      qywork: {
        kind: 'anthropic_messages',
        apiKey: 'qyd_fixture',
        baseUrl: 'https://cloud.example.com',
        models: {},
      },
      mine: {
        kind: 'openai_chat_completions',
        apiKey: 'test-only',
        baseUrl: 'https://api.deepseek.com/v1',
        models: DS_MODELS,
      },
    },
  }
  const url = 'https://example.org/guide?q=test'
  const page = { title: '开发指南', content: '# 正文' }
  const signal = new AbortController().signal
  async function simulate(
    replies: Response[],
    fn: (
      port: ReturnType<typeof makeSearchPort>,
      seen: string[],
      spends: MediaSpend[],
    ) => Promise<void>,
  ) {
    const orig = globalThis.fetch
    const seen: string[] = [],
      spends: MediaSpend[] = []
    const auth: string[] = [],
      bodies: unknown[] = []
    try {
      globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
        seen.push(String(input))
        auth.push(new Headers(init?.headers).get('authorization') ?? '')
        bodies.push(JSON.parse(String(init?.body)))
        return replies.shift() ?? new Response(null, { status: 503 })
      }) as typeof fetch
      await fn(
        makeSearchPort(cfg, (s) => spends.push(s)),
        seen,
        spends,
      )
      expect(bodies).toEqual(seen.map(() => ({ url })))
      expect(auth).toEqual(['Bearer qyd_fixture', 'Bearer test-only'].slice(0, seen.length))
    } finally {
      globalThis.fetch = orig
    }
  }
  test('网页读取优先使用云端，按返回的积分记录一次，不再请求官方接口', async () => {
    await simulate([Response.json({ ...page, credits: 0.00215 })], async (port, seen, spends) => {
      expect(await port.fetchPage(url, signal)).toEqual({
        ok: true,
        source: 'cloud',
        ...page,
        failures: [],
      })
      expect(seen).toEqual(['https://cloud.example.com/v1/tools/fetch'])
      expect(spends).toEqual([
        {
          kind: 'web_fetch',
          provider: 'qywork',
          model: '云端网页读取',
          output: 'fetch',
          quantity: 1,
          cost: 0.00215,
          currency: 'CREDIT',
          at: expect.any(Number),
        },
      ])
    })
  })
  test('云端无正文时改用客户官方接口，只按人民币记录一笔', async () => {
    await simulate(
      [Response.json({ title: '', content: ' ', credits: 0 }), Response.json(page)],
      async (port, seen, spends) => {
        expect(await port.fetchPage(url, signal)).toMatchObject({
          ok: true,
          source: 'deepseek',
          ...page,
        })
        expect(seen).toEqual([
          'https://cloud.example.com/v1/tools/fetch',
          'https://api.deepseek.com/v1/tools/fetch',
        ])
        expect(spends).toHaveLength(1)
        expect(spends[0]).toMatchObject({
          provider: 'mine',
          output: 'fetch',
          currency: 'CNY',
          cost: 0.005,
        })
      },
    )
  })
  test('两个接口都失败时允许本机读取，不记录费用、不带回上游原文', async () => {
    await simulate(
      [new Response('private fixture', { status: 404 }), new Response('not JSON')],
      async (port, seen, spends) => {
        const r = await port.fetchPage(url, signal)
        expect(r.ok).toBe(false)
        expect(r.failures.map((f) => f.source)).toEqual(['cloud', 'deepseek'])
        expect(JSON.stringify(r)).not.toContain('private fixture')
        expect(seen).toHaveLength(2)
        expect(spends).toEqual([])
      },
    )
  })
  test('取消后不发请求', async () => {
    await simulate([], async (port, seen, spends) => {
      expect((await port.fetchPage(url, AbortSignal.abort())).ok).toBe(false)
      expect(seen).toEqual([])
      expect(spends).toEqual([])
    })
  })
})
