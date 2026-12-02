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
