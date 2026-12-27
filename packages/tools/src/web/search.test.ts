/**
 * 覆盖 `web/router.ts`（来源的顺序、切换与暂停）、`web/sources.ts`（四个来源的请求与响应解析）
 * 与 `web.ts` 中的 `web_search`（结果与失败说明）。内置浏览器来源的页面读取见 server 的 `browser/search.test.ts`。
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  condenseMessage,
  openBatchBudget,
  type ToolContext,
  toolMessageContent,
} from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import * as netSafety from '../net-safety.ts'
import { webSearchTool } from '../web.ts'
import { type BrowserSearchResult, type SearchOutcome, SearchPort } from './port.ts'
import { type SearchHandlers, SearchRouter } from './router.ts'
import {
  parseDuckDuckGo,
  SEARCH_HANDLERS,
  type SearchSource,
  type SourceResult,
} from './sources.ts'

/** 非空时替换 DuckDuckGo 的请求：返回值即 `safeFetch` 的结果，抛出即请求失败。 */
let ddgReply: (() => Promise<Awaited<ReturnType<typeof netSafety.safeFetch>>>) | null = null
mock.module('../net-safety.ts', () => ({
  ...netSafety,
  safeFetch: (raw: string, opts: Parameters<typeof netSafety.safeFetch>[1]) =>
    ddgReply ? ddgReply() : netSafety.safeFetch(raw, opts),
}))

const CLOUD: SearchSource = { name: 'cloud', provider: 'qywork', origin: 'http://x', key: 'k' }
const DEEPSEEK: SearchSource = { name: 'deepseek', provider: 'ds', key: 'sk-test' }
const DDG: SearchSource = { name: 'duckduckgo' }
/** 内置浏览器来源的端口不经选择器调用：选择器用例中处理器按来源名预设结果。 */
const BROWSER: SearchSource = {
  name: 'browser',
  page: { search: () => Promise.reject(new Error('选择器用例不调用端口')) },
}
const ALL = [CLOUD, DEEPSEEK, DDG, BROWSER]
const HIT = { title: '示例', url: 'https://example.com', snippet: '摘要' }

const ok = (hits = [HIT]): SourceResult => ({ ok: true, hits, charge: null })
const down = (reason = '无法连接', timeout = false): SourceResult => ({
  ok: false,
  reason,
  down: true,
  timeout,
})
const rejected = (reason: string): SourceResult => ({
  ok: false,
  reason,
  down: false,
  timeout: false,
})

/** 按来源名排队的处理器结果，并记录尝试顺序。 */
function scripted(plan: Partial<Record<SearchSource['name'], SourceResult[]>>) {
  const tried: string[] = []
  const handler = (source: SearchSource) => {
    tried.push(source.name)
    const next = plan[source.name]?.shift()
    if (!next) throw new Error(`${source.name} 没有预设结果`)
    return Promise.resolve(next)
  }
  const handlers: SearchHandlers = {
    cloud: handler,
    deepseek: handler,
    duckduckgo: handler,
    browser: handler,
  }
  return { handlers, tried }
}

const signal = () => new AbortController().signal

describe('来源选择器', () => {
  test('图片搜索只尝试支持图片的来源，不将图片或辅助描述转发给网页来源', async () => {
    const { tried, handlers } = scripted({ cloud: [down()], deepseek: [down()] })
    const result = await new SearchRouter(() => 0, handlers).search(
      ALL,
      { type: 'image_to_image', image: { url: 'https://example.com/a.jpg' } },
      5,
      signal(),
    )
    expect(result.ok).toBe(false)
    expect(tried).toEqual(['cloud', 'deepseek'])
  })

  test('按顺序尝试，第一个成功的来源即为结果，其余来源不发请求', async () => {
    const { handlers, tried } = scripted({ cloud: [ok()] })
    const r = await new SearchRouter(() => 0, handlers).search(ALL, 'q', 5, signal())
    expect(r).toMatchObject({ ok: true, source: CLOUD, failures: [] })
    expect(tried).toEqual(['cloud'])
  })

  test('来源失败时在同一次调用中改用下一个，结果附带之前的失败', async () => {
    const { handlers, tried } = scripted({ cloud: [down('请求超时', true)], deepseek: [ok()] })
    const r = await new SearchRouter(() => 0, handlers).search(ALL, 'q', 5, signal())
    expect(r).toMatchObject({
      ok: true,
      source: DEEPSEEK,
      failures: [{ source: 'cloud', reason: '请求超时', timeout: true }],
    })
    expect(tried).toEqual(['cloud', 'deepseek'])
  })

  test('不可用的来源暂停 1 分钟：期间排在最后，到期后恢复原顺序', async () => {
    let now = 0
    const { handlers, tried } = scripted({
      cloud: [down(), ok()],
      deepseek: [ok(), ok()],
    })
    const router = new SearchRouter(() => now, handlers)
    await router.search(ALL, 'q', 5, signal())
    now = 59_999
    await router.search(ALL, 'q', 5, signal())
    expect(tried).toEqual(['cloud', 'deepseek', 'deepseek'])
    now = 60_000
    await router.search(ALL, 'q', 5, signal())
    expect(tried).toEqual(['cloud', 'deepseek', 'deepseek', 'cloud'])
  })

  test('连续失败时暂停时长翻倍，上限 30 分钟；任一次成功即清零', async () => {
    let now = 0
    const fails = Array.from({ length: 7 }, () => down())
    const { handlers } = scripted({ cloud: [...fails, ok(), down()] })
    const router = new SearchRouter(() => now, handlers)
    const pauses: number[] = []
    for (let i = 0; i < 7; i++) {
      const start = now
      await router.search([CLOUD], 'q', 5, signal())
      // 二分求出暂停的到期时刻。
      let lo = start
      let hi = start + 3_600_000
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        now = mid
        if (router.paused('cloud')) lo = mid + 1
        else hi = mid
      }
      pauses.push(lo - start)
      now = lo
    }
    expect(pauses).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000])
    await router.search([CLOUD], 'q', 5, signal())
    expect(router.paused('cloud')).toBe(false)
    await router.search([CLOUD], 'q', 5, signal())
    now += 60_000
    expect(router.paused('cloud')).toBe(false)
  })

  test('只有一个来源且处于暂停中时仍发出请求', async () => {
    const { handlers, tried } = scripted({ duckduckgo: [down(), ok()] })
    const router = new SearchRouter(() => 0, handlers)
    await router.search([DDG], 'q', 5, signal())
    expect(router.paused('duckduckgo')).toBe(true)
    expect(await router.search([DDG], 'q', 5, signal())).toMatchObject({ ok: true })
    expect(tried).toEqual(['duckduckgo', 'duckduckgo'])
  })

  test('请求本身不被接受时改用下一个来源，但不暂停', async () => {
    const { handlers } = scripted({
      cloud: [rejected('搜索词超过 128 个字符')],
      duckduckgo: [ok()],
    })
    const router = new SearchRouter(() => 0, handlers)
    const r = await router.search(
      ALL.filter((s) => s !== DEEPSEEK),
      'q',
      5,
      signal(),
    )
    expect(r).toMatchObject({ ok: true, source: DDG })
    expect(router.paused('cloud')).toBe(false)
  })

  test('没有结果属于成功，不改用其他来源', async () => {
    const { handlers, tried } = scripted({ cloud: [ok([])] })
    const r = await new SearchRouter(() => 0, handlers).search(ALL, 'q', 5, signal())
    expect(r).toMatchObject({ ok: true, source: CLOUD, hits: [] })
    expect(tried).toEqual(['cloud'])
  })

  test('全部失败时按尝试顺序列出每个来源的原因', async () => {
    const { handlers } = scripted({
      cloud: [down('积分不足，请充值')],
      deepseek: [down('API Key 无效')],
      duckduckgo: [down('无法连接')],
      browser: [down('浏览器控制已关闭')],
    })
    const r = await new SearchRouter(() => 0, handlers).search(ALL, 'q', 5, signal())
    expect(r).toEqual({
      ok: false,
      failures: [
        { source: 'cloud', reason: '积分不足，请充值', timeout: false },
        { source: 'deepseek', reason: 'API Key 无效', timeout: false },
        { source: 'duckduckgo', reason: '无法连接', timeout: false },
        { source: 'browser', reason: '浏览器控制已关闭', timeout: false },
      ],
    })
  })

  test('未登录且没有 Key、DuckDuckGo 无法访问时由内置浏览器取得结果；DuckDuckGo 暂停期间内置浏览器先尝试', async () => {
    const { handlers, tried } = scripted({
      duckduckgo: [down('请求超时', true)],
      browser: [ok(), ok()],
    })
    const router = new SearchRouter(() => 0, handlers)
    expect(await router.search([DDG, BROWSER], 'q', 5, signal())).toMatchObject({
      ok: true,
      source: BROWSER,
      failures: [{ source: 'duckduckgo', reason: '请求超时', timeout: true }],
    })
    expect(await router.search([DDG, BROWSER], 'q', 5, signal())).toMatchObject({
      ok: true,
      source: BROWSER,
      failures: [],
    })
    expect(tried).toEqual(['duckduckgo', 'browser', 'browser'])
  })

  test('处理器抛出异常时按来源不可用处理，继续尝试下一个', async () => {
    const handlers: SearchHandlers = {
      cloud: () => Promise.reject(new SyntaxError('Unexpected token')),
      deepseek: () => Promise.resolve(ok()),
      duckduckgo: () => Promise.resolve(ok()),
      browser: () => Promise.resolve(ok()),
    }
    const router = new SearchRouter(() => 0, handlers)
    const r = await router.search(ALL, 'q', 5, signal())
    expect(r).toMatchObject({
      ok: true,
      source: DEEPSEEK,
      failures: [{ source: 'cloud', reason: '响应无法解析' }],
    })
    expect(router.paused('cloud')).toBe(true)
  })

  test('停止后不再尝试其余来源，也不暂停被中断的来源', async () => {
    const ac = new AbortController()
    const tried: string[] = []
    const handlers: SearchHandlers = {
      cloud: () => {
        tried.push('cloud')
        ac.abort()
        return Promise.reject(new DOMException('aborted', 'AbortError'))
      },
      deepseek: () => Promise.resolve(ok()),
      duckduckgo: () => Promise.resolve(ok()),
      browser: () => Promise.resolve(ok()),
    }
    const router = new SearchRouter(() => 0, handlers)
    const r = await router.search(ALL, 'q', 5, ac.signal)
    expect(r).toEqual({
      ok: false,
      failures: [{ source: 'cloud', reason: '已停止', timeout: false }],
    })
    expect(tried).toEqual(['cloud'])
    expect(router.paused('cloud')).toBe(false)
  })
})

describe('云端来源', () => {
  let server: ReturnType<typeof Bun.serve>
  let reply: (req: Request) => Response | Promise<Response> = () => new Response(null)
  beforeAll(() => {
    server = Bun.serve({ port: 0, fetch: (req) => reply(req) })
  })
  afterAll(() => server.stop(true))
  const source = (): Extract<SearchSource, { name: 'cloud' }> => ({
    name: 'cloud',
    provider: 'qywork',
    origin: `http://127.0.0.1:${server.port}`,
    key: 'qyd_device',
  })

  test('云端以图搜图保留图片与实际扣费，不补充空搜索词', async () => {
    const input = { type: 'image_to_image', image: { url: 'https://example.com/q.jpg' } } as const
    const image = { thumbnail: 'https://example.com/t.jpg' }
    let request: unknown
    reply = async (req) => {
      request = await req.json()
      return Response.json({ results: [{ ...HIT, image }], credits: 0.003 })
    }
    const result = await SEARCH_HANDLERS.cloud(source(), input, 2, signal())
    expect(request).toEqual({ ...input, count: 2 })
    expect(result).toEqual({
      ok: true,
      hits: [{ ...HIT, image }],
      charge: { cost: 0.003, currency: 'CREDIT' },
    })
  })

  test('以设备密钥请求网关的搜索接口，结果与扣除的积分原样取回', async () => {
    let seen: { path: string; auth: string | null; body: unknown } | null = null
    reply = async (req) => {
      seen = {
        path: new URL(req.url).pathname,
        auth: req.headers.get('authorization'),
        body: await req.json(),
      }
      return Response.json({
        results: [{ ...HIT, date: '2026-12-01T16:00:00Z', site: '示例站' }],
        credits: 0.00215,
      })
    }
    const r = await SEARCH_HANDLERS.cloud(source(), '天气', 5, signal())
    expect(seen!).toEqual({
      path: '/v1/tools/search',
      auth: 'Bearer qyd_device',
      body: { query: '天气', count: 5 },
    })
    expect(r).toEqual({
      ok: true,
      hits: [{ ...HIT, date: '2026-12-01T16:00:00Z', site: '示例站' }],
      charge: { cost: 0.00215, currency: 'CREDIT' },
    })
  })

  test('没有结果时网关不扣费，不产生花费', async () => {
    reply = () => Response.json({ results: [], credits: 0 })
    expect(await SEARCH_HANDLERS.cloud(source(), 'q', 5, signal())).toEqual({
      ok: true,
      hits: [],
      charge: null,
    })
  })

  test('网关拒绝时取其中文说明，来源记为不可用', async () => {
    reply = () =>
      Response.json(
        { type: 'error', error: { type: 'payment_required', message: '积分不足，请充值' } },
        { status: 402 },
      )
    expect(await SEARCH_HANDLERS.cloud(source(), 'q', 5, signal())).toEqual({
      ok: false,
      reason: '积分不足，请充值',
      down: true,
      timeout: false,
    })
  })

  test('400 表示请求不被接受，不暂停来源', async () => {
    reply = () => new Response('bad', { status: 400 })
    expect(await SEARCH_HANDLERS.cloud(source(), 'q', 5, signal())).toMatchObject({
      ok: false,
      down: false,
    })
  })

  test('连接被拒绝时记为无法连接', async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response(null) })
    const port = closed.port
    closed.stop(true)
    const r = await SEARCH_HANDLERS.cloud(
      { ...source(), origin: `http://127.0.0.1:${port}` },
      'q',
      5,
      signal(),
    )
    expect(r).toEqual({ ok: false, reason: '无法连接', down: true, timeout: false })
  })

  test('搜索词超过 128 个字符时不发请求', async () => {
    let called = false
    reply = () => {
      called = true
      return Response.json({ results: [], credits: 0 })
    }
    const r = await SEARCH_HANDLERS.cloud(source(), '字'.repeat(129), 5, signal())
    expect(r).toEqual({ ok: false, reason: '搜索词超过 128 个字符', down: false, timeout: false })
    expect(called).toBe(false)
    expect(await SEARCH_HANDLERS.cloud(source(), '字'.repeat(128), 5, signal())).toMatchObject({
      ok: true,
    })
  })
})

describe('DeepSeek 来源', () => {
  const realFetch = globalThis.fetch
  let seen: { url: string; init: RequestInit | undefined } | null = null
  const respond = (res: Response) => {
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      seen = { url: String(url), init }
      return Promise.resolve(res)
    }) as typeof fetch
  }
  afterEach(() => {
    globalThis.fetch = realFetch
    seen = null
  })
  const source = DEEPSEEK as Extract<SearchSource, { name: 'deepseek' }>

  test('以文搜图使用图片搜索词上限，返回网页与图片链接，空结果不计费', async () => {
    const input = { type: 'text_to_image', query: '图'.repeat(129) } as const
    const url = 'https://example.com/image'
    respond(
      Response.json({
        type: input.type,
        results: [{ ...HIT, image: { url, thumbnail_url: null, image_alt: '图片' } }],
      }),
    )
    expect(await SEARCH_HANDLERS.deepseek(source, input, 2, signal())).toEqual({
      ok: true,
      hits: [{ ...HIT, image: { url, alt: '图片' } }],
      charge: { cost: 0.005, currency: 'CNY' },
    })
    expect(JSON.parse(String(seen!.init?.body))).toEqual({ ...input, count: 2 })
    respond(Response.json({ type: input.type, results: [] }))
    expect(await SEARCH_HANDLERS.deepseek(source, input, 2, signal())).toEqual({
      ok: true,
      hits: [],
      charge: null,
    })
  })

  test('请求官方搜索接口；结果取站点名称与日期，有结果时按每次 0.005 元记账', async () => {
    respond(
      Response.json({
        results: [
          {
            title: '标题',
            url: 'https://a.cn',
            snippet: '摘要',
            site_name: '站点',
            date: '2026-12-01T16:00:00Z',
            rerank_score: 0.9,
          },
          { title: '缺少地址' },
        ],
      }),
    )
    const r = await SEARCH_HANDLERS.deepseek(source, '查询', 3, signal())
    expect(seen!.url).toBe('https://api.deepseek.com/v1/tools/search')
    expect(new Headers(seen!.init?.headers).get('authorization')).toBe('Bearer sk-test')
    expect(JSON.parse(String(seen!.init?.body))).toEqual({ query: '查询', count: 3 })
    expect(r).toEqual({
      ok: true,
      hits: [
        {
          title: '标题',
          url: 'https://a.cn',
          snippet: '摘要',
          site: '站点',
          date: '2026-12-01T16:00:00Z',
        },
      ],
      charge: { cost: 0.005, currency: 'CNY' },
    })
  })

  test('没有结果时不记账', async () => {
    respond(Response.json({ results: [] }))
    expect(await SEARCH_HANDLERS.deepseek(source, 'q', 3, signal())).toEqual({
      ok: true,
      hits: [],
      charge: null,
    })
  })

  test('401、402、429 写为中文说明，其余状态码写状态名', async () => {
    const cases: [number, string][] = [
      [401, 'API Key 无效'],
      [402, '账户余额不足'],
      [429, '请求过于频繁'],
      [503, 'HTTP 503 服务不可用'],
    ]
    for (const [status, reason] of cases) {
      respond(new Response('{"error":{"message":"english"}}', { status }))
      expect(await SEARCH_HANDLERS.deepseek(source, 'q', 3, signal())).toEqual({
        ok: false,
        reason,
        down: true,
        timeout: false,
      })
    }
  })

  test('请求超时记为超时', async () => {
    globalThis.fetch = (() =>
      Promise.reject(new DOMException('timed out', 'TimeoutError'))) as unknown as typeof fetch
    expect(await SEARCH_HANDLERS.deepseek(source, 'q', 3, signal())).toEqual({
      ok: false,
      reason: '请求超时',
      down: true,
      timeout: true,
    })
  })
})

describe('DuckDuckGo 来源', () => {
  afterEach(() => {
    ddgReply = null
  })
  const source = DDG as Extract<SearchSource, { name: 'duckduckgo' }>
  const page = (html: string) => () =>
    Promise.resolve({
      ok: true,
      status: 200,
      body: new TextEncoder().encode(html),
    } as unknown as Awaited<ReturnType<typeof netSafety.safeFetch>>)

  test('解析结果页，不记账', async () => {
    ddgReply = page('<a class="result__a" href="/l/?uddg=https%3A%2F%2Fa.dev">标题</a>')
    expect(await SEARCH_HANDLERS.duckduckgo(source, 'q', 5, signal())).toEqual({
      ok: true,
      hits: [{ title: '标题', url: 'https://a.dev', snippet: '' }],
      charge: null,
    })
  })

  test('页面中有结果容器却未解析出条目时，来源记为不可用', async () => {
    ddgReply = page('<div class="result__a"></div>')
    expect(await SEARCH_HANDLERS.duckduckgo(source, 'q', 5, signal())).toEqual({
      ok: false,
      reason: '结果页面无法解析',
      down: true,
      timeout: false,
    })
  })

  test('没有结果容器时为没有结果', async () => {
    ddgReply = page('<html><body>No results.</body></html>')
    expect(await SEARCH_HANDLERS.duckduckgo(source, 'q', 5, signal())).toMatchObject({
      ok: true,
      hits: [],
    })
  })

  test('连接失败与超时', async () => {
    ddgReply = () =>
      Promise.reject(new TypeError('Unable to connect. Is the computer able to access the url?'))
    expect(await SEARCH_HANDLERS.duckduckgo(source, 'q', 5, signal())).toEqual({
      ok: false,
      reason: '无法连接',
      down: true,
      timeout: false,
    })
    ddgReply = () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
    expect(await SEARCH_HANDLERS.duckduckgo(source, 'q', 5, signal())).toEqual({
      ok: false,
      reason: '请求超时',
      down: true,
      timeout: true,
    })
  })
})

describe('内置浏览器来源', () => {
  const source = (result: BrowserSearchResult, onCall?: (count: number) => void) =>
    ({
      name: 'browser',
      page: {
        search: (_q: string, count: number) => {
          onCall?.(count)
          return Promise.resolve(result)
        },
      },
    }) as Extract<SearchSource, { name: 'browser' }>

  test('结果原样取回，不记账', async () => {
    let asked = 0
    const r = await SEARCH_HANDLERS.browser(
      source({ ok: true, hits: [{ ...HIT, site: '示例站' }] }, (n) => {
        asked = n
      }),
      'q',
      7,
      signal(),
    )
    expect(r).toEqual({ ok: true, hits: [{ ...HIT, site: '示例站' }], charge: null })
    expect(asked).toBe(7)
  })

  test('失败时来源记为不可用，超时如实标记', async () => {
    expect(
      await SEARCH_HANDLERS.browser(
        source({ ok: false, reason: '请求超时', timeout: true }),
        'q',
        5,
        signal(),
      ),
    ).toEqual({ ok: false, reason: '请求超时', down: true, timeout: true })
  })

  test('停止时不暂停该来源', async () => {
    const ac = new AbortController()
    ac.abort()
    expect(
      await SEARCH_HANDLERS.browser(
        source({ ok: false, reason: '已停止', timeout: false }),
        'q',
        5,
        ac.signal,
      ),
    ).toEqual({ ok: false, reason: '已停止', down: false, timeout: false })
  })
})

describe('DuckDuckGo 结果页解析', () => {
  const page = `
    <a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&rut=x">示例 <b>文档</b></a>
    <a class="result__snippet" href="#">这是一段摘要</a>
    <a class="result__a" href="/l/?uddg=https%3A%2F%2Fother.dev%2Fapi">另一个结果</a>
  `

  test('解码出跳转链接中的真实地址', () => {
    const hits = parseDuckDuckGo(page, 10)
    expect(hits).toHaveLength(2)
    expect(hits[0]!.url).toBe('https://example.com/docs')
    expect(hits[1]!.url).toBe('https://other.dev/api')
  })

  test('标题中的标签被去除', () => {
    expect(parseDuckDuckGo(page, 10)[0]!.title).toBe('示例 文档')
  })

  test('摘要尽量提取，未提取到不视为失败', () => {
    expect(parseDuckDuckGo(page, 10)[0]!.snippet).toBe('这是一段摘要')
    expect(parseDuckDuckGo(page, 10)[1]!.snippet).toBe('')
  })

  test('limit 生效', () => {
    expect(parseDuckDuckGo(page, 1)).toHaveLength(1)
  })

  test('空页面返回空数组而不是抛错', () => {
    expect(parseDuckDuckGo('<html></html>', 10)).toEqual([])
  })
})

describe('web_search 的结果说明', () => {
  function ctx(outcome: SearchOutcome | null): ToolContext {
    const port = outcome ? { search: () => Promise.resolve(outcome) } : null
    return {
      workspaceRoot: '/tmp',
      conversationId: 'cv',
      runId: 'rn',
      model: 'test',
      contextWindow: 200_000,
      density: DEFAULT_DENSITY,
      vision: null,
      state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
      sink: null,
      port: ((key: unknown) => (key === SearchPort ? port : null)) as ToolContext['port'],
      signal: new AbortController().signal,
      emit: () => {},
      requestPermission: async () => ({ allowed: true }),
    }
  }

  test('以图搜图读取工作区图片，只在请求中传输图片内容，保留区域和辅助描述', async () => {
    const c = ctx(null)
    const path = 'search.gif'
    const bytes = Buffer.from('GIF89a10001000', 'ascii')
    bytes.writeUInt16LE(100, 6)
    bytes.writeUInt16LE(100, 8)
    const root = await mkdtemp(join(tmpdir(), 'search-'))
    await Bun.write(join(root, path), bytes)
    let request: unknown
    const port = {
      search: async (query: unknown) => {
        request = query
        return { ok: true, source: 'cloud', hits: [], failures: [] }
      },
    }
    const result = await webSearchTool.fn(
      { image: path, query: '山', region: { x_min: 0.1, y_max: 0.5 } },
      {
        ...c,
        workspaceRoot: root,
        port: (() => port) as ToolContext['port'],
      },
    )
    expect(result.status).toBe('success')
    expect(request).toEqual({
      type: 'image_to_image',
      query: '山',
      image: {
        base64: bytes.toString('base64'),
        region: { x_min: 0.1, x_max: 1, y_min: 0, y_max: 0.5 },
      },
    })
    expect(JSON.stringify(result)).not.toContain(bytes.toString('base64'))
  })

  test('无效图片输入不发起搜索，未配置图片来源时说明启用条件', async () => {
    const c = ctx({ ok: false, failures: [] })
    for (const args of [
      { type: 'text_to_image' },
      { type: 'image_to_image' },
      { type: 'text_to_image', query: '图', image: 'a.jpg' },
      { type: 'text_to_image', query: '字'.repeat(10001) },
      { image: 'https://127.0.0.1/a.png' },
      { image: 'https://93.184.216.34/a.png', region: { x_min: 0.6, x_max: 0.5 } },
      { image: 'a.txt' },
      { type: 'text', query: '图', region: {} },
    ]) {
      expect(await webSearchTool.fn(args, c)).toMatchObject({
        status: 'failure',
        errorKind: 'invalid_args',
      })
    }
    expect((await webSearchTool.fn({ type: 'text_to_image', query: '山' }, c)).message).toContain(
      '登录账号',
    )
  })

  test('写明来源且不在 message 重复列出清单；模型信封中完整保留全部字段且仅出现一次', async () => {
    const hits = [
      { ...HIT, site: '示例站', date: '2026-12-01T12:00:00Z' },
      { title: '无元数据', url: 'https://b.dev', snippet: '' },
    ]
    const r = await webSearchTool.fn(
      { query: '天气' },
      ctx({ ok: true, source: 'cloud', failures: [], hits }),
    )
    expect(r.status).toBe('success')
    expect(r.message).toBe('找到 2 条。来源：云端搜索')
    expect(r.data).toEqual({ results: hits, query: '天气', source: 'cloud' })
    const wire = toolMessageContent('web_search', {
      status: r.status,
      executed: true,
      message: r.message ?? '',
      ...(r.data ? { data: r.data } : {}),
    })
    expect(typeof wire).toBe('string')
    const text = String(wire)
    expect(text.split('https://example.com')).toHaveLength(2)
    expect(text.split('https://b.dev')).toHaveLength(2)
    expect(text).toContain('2026-12-01T12:00:00Z')
    expect(text).toContain('示例站')
    expect(text).toContain(HIT.snippet)
  })

  test('含日期、站点与摘录的 15 条结果无截断无遗漏，模型仅收一份且收纳后保留来源与回查地址', async () => {
    const hits = Array.from({ length: 15 }, (_, i) => {
      const no = String(i + 1).padStart(2, '0')
      return {
        title: `规范文档标题 ${no}`,
        url: `https://docs.example.com/guide-${no}`,
        site: `文档站${no}`,
        date: `2026-11-${no}T08:00:00Z`,
        snippet: `第 ${no} 条完整摘录，含关键结论与参数细节。`,
      }
    })
    const r = await webSearchTool.fn(
      { query: '规范指南', limit: 15 },
      ctx({
        ok: true,
        source: 'deepseek',
        failures: [{ source: 'cloud', reason: '请求超时', timeout: true }],
        hits,
      }),
    )
    expect(r.status).toBe('success')
    expect(r.message).toBe('找到 15 条。来源：DeepSeek 搜索（云端搜索失败：请求超时）')
    expect((r.data as { results: unknown[] }).results).toEqual(hits)
    const wire = String(
      toolMessageContent('web_search', {
        status: r.status,
        executed: true,
        message: r.message ?? '',
        ...(r.data ? { data: r.data } : {}),
      }),
    )
    for (const h of hits) {
      expect(wire.split(h.url)).toHaveLength(2)
      expect(wire.split(h.title)).toHaveLength(2)
      expect(wire).toContain(h.snippet)
      expect(wire).toContain(h.date)
      expect(wire).toContain(h.site)
    }
    const condensed = condenseMessage({
      role: 'tool',
      toolCallId: 'call_ws_1',
      content: wire,
      _record: 'rn_1:st_ws_1',
    })
    const env = JSON.parse(String(condensed.content)) as Record<string, unknown>
    expect(env.step_id).toBe('rn_1:st_ws_1')
    expect(env.summary).toBe('找到 15 条。来源：DeepSeek 搜索（云端搜索失败：请求超时）')
    expect(env.result_omitted).toBe(true)
  })

  test('切换过来源时写明之前失败的来源与原因', async () => {
    const r = await webSearchTool.fn(
      { query: 'q' },
      ctx({
        ok: true,
        source: 'duckduckgo',
        hits: [HIT],
        failures: [
          { source: 'cloud', reason: '积分不足，请充值', timeout: false },
          { source: 'deepseek', reason: '请求超时', timeout: true },
        ],
      }),
    )
    expect(r.message?.split('\n')[0]).toBe(
      '找到 1 条。来源：DuckDuckGo（云端搜索失败：积分不足，请充值；DeepSeek 搜索失败：请求超时）',
    )
  })

  test('没有结果', async () => {
    const r = await webSearchTool.fn(
      { query: '不存在的词' },
      ctx({ ok: true, source: 'deepseek', hits: [], failures: [] }),
    )
    expect(r).toMatchObject({
      status: 'success',
      message: '未找到「不存在的词」的结果。来源：DeepSeek 搜索',
    })
  })

  test('只有 DuckDuckGo 且失败时，说明 DeepSeek 搜索的启用方式', async () => {
    const r = await webSearchTool.fn(
      { query: 'q' },
      ctx({ ok: false, failures: [{ source: 'duckduckgo', reason: '无法连接', timeout: false }] }),
    )
    expect(r).toMatchObject({
      status: 'failure',
      errorKind: 'network_error',
      message:
        '联网搜索失败。DuckDuckGo：无法连接。' +
        '登录账号，或在模型库中添加 DeepSeek 官方接口的 API Key 后，可使用 DeepSeek 搜索。',
    })
  })

  test('DuckDuckGo 与内置浏览器都失败时同样说明 DeepSeek 搜索的启用方式', async () => {
    const r = await webSearchTool.fn(
      { query: 'q' },
      ctx({
        ok: false,
        failures: [
          { source: 'duckduckgo', reason: '请求超时', timeout: true },
          { source: 'browser', reason: '必应返回空白页面', timeout: false },
        ],
      }),
    )
    expect(r).toMatchObject({
      status: 'failure',
      errorKind: 'network_error',
      message:
        '联网搜索失败。DuckDuckGo：请求超时；必应（内置浏览器）：必应返回空白页面。' +
        '登录账号，或在模型库中添加 DeepSeek 官方接口的 API Key 后，可使用 DeepSeek 搜索。',
    })
  })

  test('内置浏览器取得结果时写明来源与之前失败的来源', async () => {
    const hits = [{ ...HIT, site: 'example.com' }]
    const r = await webSearchTool.fn(
      { query: 'q' },
      ctx({
        ok: true,
        source: 'browser',
        hits,
        failures: [{ source: 'duckduckgo', reason: '请求超时', timeout: true }],
      }),
    )
    expect(r.message).toBe('找到 1 条。来源：必应（内置浏览器）（DuckDuckGo失败：请求超时）')
    expect(r.data).toEqual({ results: hits, query: 'q', source: 'browser' })
  })

  test('多个来源失败时逐个列出，不附带启用说明；全部超时记为 timeout', async () => {
    const r = await webSearchTool.fn(
      { query: 'q' },
      ctx({
        ok: false,
        failures: [
          { source: 'cloud', reason: '请求超时', timeout: true },
          { source: 'duckduckgo', reason: '请求超时', timeout: true },
        ],
      }),
    )
    expect(r).toMatchObject({
      status: 'failure',
      errorKind: 'timeout',
      message: '联网搜索失败。云端搜索：请求超时；DuckDuckGo：请求超时。',
    })
  })

  test('没有搜索端口时如实报告', async () => {
    expect(await webSearchTool.fn({ query: 'q' }, ctx(null))).toMatchObject({
      status: 'failure',
      message: '联网搜索不可用',
    })
  })
})
