import { describe, expect, mock, test } from 'bun:test'
import {
  batchRemaining,
  chargeBatchBudget,
  openBatchBudget,
  type ToolContext,
  toolMessageContent,
} from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import * as netSafety from './net-safety.ts'
import { type FetchOutcome, SearchPort } from './web/port.ts'
import { htmlToText, webFetchTool } from './web.ts'

/**
 * 访问本文件启动的回环服务时放行 127.0.0.1：SSRF 防护默认拒绝回环地址，web 工具使用默认策略。
 * 只在 `loopback` 包裹的调用期间放行，其余用例照常经过默认策略。
 */
let allowLoopback = false
/** 非空时替换请求超时，供超时用例在毫秒级内触发。 */
let timeoutMs: number | undefined
const realSafeFetch = netSafety.safeFetch
mock.module('./net-safety.ts', () => ({
  ...netSafety,
  safeFetch: (raw: string, opts: Parameters<typeof realSafeFetch>[1] = {}) =>
    realSafeFetch(raw, {
      ...opts,
      ...(allowLoopback ? { allowHosts: ['127.0.0.1'] } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
}))

async function loopback<T>(fn: () => Promise<T>): Promise<T> {
  allowLoopback = true
  try {
    return await fn()
  } finally {
    allowLoopback = false
  }
}

function ctx(): ToolContext {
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
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

describe('HTML 转纯文本', () => {
  test('去除 script/style 的内容：它们不是正文', () => {
    const out = htmlToText('<p>正文</p><script>var evil = 1</script><style>.a{color:red}</style>')
    expect(out).toBe('正文')
    expect(out).not.toContain('evil')
    expect(out).not.toContain('color')
  })

  test('块级标签替换为换行：否则整页合并为一行', () => {
    expect(htmlToText('<p>第一段</p><p>第二段</p>')).toBe('第一段\n\n第二段')
  })

  test('列表项加前缀', () => {
    expect(htmlToText('<ul><li>甲</li><li>乙</li></ul>')).toContain('- 甲')
  })

  test('&amp; 最后替换：否则 &amp;lt; 会经两步还原为标签', () => {
    // 页面上要显示的是字面量 "&lt;"，而不是 < 号。
    expect(htmlToText('<p>&amp;lt;script&amp;gt;</p>')).toBe('&lt;script&gt;')
  })

  test('常见实体还原', () => {
    expect(htmlToText('<p>a&nbsp;b &quot;c&quot; &#39;d&#39;</p>')).toBe('a b "c" \'d\'')
  })

  test('注释被去除', () => {
    expect(htmlToText('<p>见<!-- 内部备注 -->正文</p>')).toBe('见正文')
  })

  test('多余空行压缩为两个', () => {
    expect(htmlToText('<p>a</p><br><br><br><br><p>b</p>')).toBe('a\n\nb')
  })
})

describe('抓取的用量记账', () => {
  /**
   * 摘录受本次决策的剩余额度约束，且投递量如实记账：
   * 不记账时，同一决策中后续的读取工具会按不存在的余额准入。
   */
  test('摘录按剩余额度收窄并记账', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response('甲'.repeat(200_000), { headers: { 'content-type': 'text/plain' } }),
    })
    try {
      const c = ctx()
      openBatchBudget(c.state, 1000, 25_000)
      expect(chargeBatchBudget(c, 800).ok).toBe(true)
      expect(batchRemaining(c)).toBe(200)

      const r = await loopback(() =>
        webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, c),
      )

      expect(r.status).toBe('success')
      // 8 KB 默认摘录约 2700 个中文字；余额只有 200 token，摘录必须按余额收窄。
      expect((r.data as { content: string }).content.length).toBeLessThan(500)
      expect(batchRemaining(c)).toBeLessThan(200)
      expect(chargeBatchBudget(c, 200).ok).toBe(false)
    } finally {
      await server.stop(true)
    }
  })
})

/** 原始失败形状：请求超时与断开、无法连接同记为 `network_error`，工具行显示「失败」而不是「超时」。 */
test('请求超时记为 timeout，工具行据此显示「超时」', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise(() => {}) })
  timeoutMs = 100
  try {
    const r = await loopback(() =>
      webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
    )
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('timeout')
  } finally {
    timeoutMs = undefined
    await server.stop(true)
  }
})

test('HTTP 失败写明状态码名称，与模型请求和生成的报错写法一致', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('slow down', { status: 429 }),
  })
  try {
    const r = await loopback(() =>
      webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
    )
    expect(r.status).toBe('failure')
    expect(r.message).toBe('HTTP 429 请求过多')
  } finally {
    await server.stop(true)
  }
})

describe('web_fetch 的安全检查', () => {
  test('内网地址被拦截，且说明是哪条规则', async () => {
    const r = await webFetchTool.fn({ url: 'http://169.254.169.254/latest/meta-data/' }, ctx())
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('blocked_by_policy')
    // 只返回「失败」时，模型会原地重试同一个地址。
    expect(r.message).toContain('cloud_metadata')
  })

  test('回环地址被拦截', async () => {
    const r = await webFetchTool.fn({ url: 'http://127.0.0.1:8080/admin' }, ctx())
    expect(r.errorKind).toBe('blocked_by_policy')
  })

  test('file:// 被拦截', async () => {
    const r = await webFetchTool.fn({ url: 'file:///etc/passwd' }, ctx())
    expect(r.errorKind).toBe('blocked_by_policy')
  })

  test('缺少 url 时直接失败', async () => {
    expect((await webFetchTool.fn({}, ctx())).status).toBe('failure')
  })

  test('声明为网络访问副作用：需经过权限检查', () => {
    expect(webFetchTool.permissionEffect).toBe('network')
  })
})

describe('抓取内容的完整性', () => {
  /** 超过读取上限时，保存与投递的都只是开头：说明与 data 中都要写明，不当作完整的远端正文。 */
  test('响应超过读取上限时标明只取得开头', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response('a'.repeat(4 * 1024 * 1024 + 10), {
          headers: { 'content-type': 'text/plain' },
        }),
    })
    try {
      const r = await loopback(() =>
        webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
      )
      expect(r.status).toBe('success')
      expect(r.message).toContain('只取得开头')
      expect((r.data as { acquisition?: string }).acquisition).toBe('partial')
    } finally {
      await server.stop(true)
    }
  })
})

function withFetch(fn: (url: string) => Promise<FetchOutcome>) {
  const c = ctx()
  c.port = ((key: unknown) =>
    key === SearchPort ? { fetchPage: fn } : null) as ToolContext['port']
  return c
}

test('无扩展名的图片直链只由本机读取，按图片投递并计入额度', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const c = withFetch(async () => {
    throw new Error('图片不应提交给网页正文接口')
  })
  openBatchBudget(c.state, 1000, 25000)
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/link'
        ? new Response(null, { status: 302, headers: { location: '/img' } })
        : new Response(png, { headers: { 'content-type': 'application/octet-stream' } }),
  })
  try {
    const url = `http://127.0.0.1:${server.port}/link`
    const r = await loopback(() => webFetchTool.fn({ url, image: true }, c))
    expect(r.status).toBe('success')
    expect(r.data).toMatchObject({
      source: 'local',
      url: url.replace('/link', '/img'),
      redirects: [url],
      contentType: 'image/png',
      images: [{ mime: 'image/png', data: png.toString('base64') }],
    })
    expect(r.data).not.toHaveProperty('content')
    expect(batchRemaining(c)).toBeLessThan(1000)
    const wire = toolMessageContent('web_fetch', {
      status: r.status,
      message: r.message ?? '',
      ...(r.data ? { data: r.data } : {}),
    })
    expect(Array.isArray(wire) && wire.map((b) => b.type)).toEqual(['text', 'image'])
    expect(JSON.stringify(wire[0])).not.toContain(png.toString('base64'))
    const auto = await loopback(() => webFetchTool.fn({ url }, ctx()))
    expect(auto.data).toHaveProperty('images')
  } finally {
    await server.stop(true)
  }
})

test('图片读取拒绝内网、参数冲突和不支持图片的模型，不将错误页面或超限响应作为图片投递', async () => {
  const local = 'http://127.0.0.1/'
  expect((await webFetchTool.fn({ url: local, image: true }, ctx())).errorKind).toBe(
    'blocked_by_policy',
  )
  expect((await webFetchTool.fn({ url: local, image: true, raw: true }, ctx())).errorKind).toBe(
    'invalid_args',
  )
  for (const opt of [{ vision: false }, { imagesRejected: true }] as const) {
    expect(
      (await webFetchTool.fn({ url: local, image: true }, { ...ctx(), ...opt })).message,
    ).toContain('图片输入')
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/large'
        ? new Response(new Uint8Array(10 * 1024 * 1024 + 1), {
            headers: { 'content-type': 'image/jpeg' },
          })
        : new Response('<html>expired</html>', { headers: { 'content-type': 'image/png' } }),
  })
  try {
    for (const path of ['large', 'invalid']) {
      const r = await loopback(() =>
        webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/${path}`, image: true }, ctx()),
      )
      expect(r.status).toBe('failure')
      expect(r.message).toContain(path === 'large' ? '10 MiB' : '未取得有效')
      expect(r.data).toBeUndefined()
    }
  } finally {
    await server.stop(true)
  }
})

test('云端网页正文保留 Markdown、标题和来源，链接片段不对外发送', async () => {
  const urls: string[] = []
  const c = withFetch(async (url) => {
    urls.push(url)
    return {
      ok: true,
      source: 'cloud',
      title: '测试标题',
      content: '# 正文\n\n[文档](./doc)',
      failures: [],
    }
  })
  const r = await webFetchTool.fn({ url: 'https://93.184.216.34/path?q=1#private' }, c)
  expect(r.status).toBe('success')
  expect(urls).toEqual(['https://93.184.216.34/path?q=1'])
  expect(r.data).toMatchObject({
    source: 'cloud',
    title: '测试标题',
    contentType: 'text/markdown',
    content: '# 正文\n\n[文档](./doc)',
  })
  expect(r.message).toContain('云端网页读取')
})
test('内网地址不提交抓取服务，原始 HTML 和含签名的链接保留本机读取', async () => {
  let calls = 0
  const c = withFetch(async () => {
    calls++
    return { ok: false, failures: [] }
  })
  expect((await webFetchTool.fn({ url: 'http://127.0.0.1/' }, c)).errorKind).toBe(
    'blocked_by_policy',
  )
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('<h1>原文</h1>', { headers: { 'content-type': 'text/html' } }),
  })
  try {
    const addr = `http://127.0.0.1:${server.port}/`
    const a = await loopback(() => webFetchTool.fn({ url: addr, raw: true }, c))
    expect(a.data).toMatchObject({ source: 'local', content: '<h1>原文</h1>' })
    const b = await loopback(() =>
      webFetchTool.fn({ url: `${addr}?X-Amz-Signature=placeholder` }, c),
    )
    expect(b.data).toMatchObject({ source: 'local', content: '原文' })
    expect(calls).toBe(0)
  } finally {
    await server.stop(true)
  }
})
