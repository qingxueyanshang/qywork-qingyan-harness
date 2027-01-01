/** 覆盖 project-tools.ts 导出的云端工具和 project-web.ts 协议，仅使用原生消息样本。 */
import { afterEach, expect, test } from 'bun:test'
import { openBatchBudget, type ToolContext, ToolRegistry } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { CLOUD_PROVIDER, type MediaSpend, newResourceId } from '@qywork/core'
import { deliver, type Reply } from '../Local/native.ts'
import { cloudWebTools } from '../Local/project-tools.ts'

const url = 'https://news.example.com/story?id=2'
const hit = { title: '标题', url, snippet: '摘录', date: null, site: '示例' }
const page = { title: hit.title, content: '## 内容\n\n正文', credits: 1.25 }
const image = {
  url: 'https://images.example.com/p.png',
  thumbnail: 'https://images.example.com/s.png',
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, '__qyNative')
})

function web(...replies: Reply[]) {
  const ctx: ToolContext = {
    ...baseCtx('run_1'),
    emit() {},
    stepId: 'step_1',
    state: openBatchBudget(new Map(), Infinity, 0),
  }
  const requests: { op: string; body: unknown }[] = []
  const charges: MediaSpend[] = []
  const registry = new ToolRegistry()
  for (const spec of cloudWebTools((context, spend) => {
    expect(context.runId).toBe('run_1')
    expect(context.stepId).toBe('step_1')
    charges.push(spend)
  })) {
    expect(spec.permissionEffect).toBe('network')
    registry.register(spec)
  }
  let cancelled = false
  let pending: number | undefined
  const started = Promise.withResolvers<void>()
  Object.assign(globalThis, {
    __qyNative(raw: string) {
      const message = JSON.parse(raw)
      if (message.op === 'cancel') {
        expect(message.id).toBe(pending)
        cancelled = true
        queueMicrotask(() =>
          deliver(
            message.id,
            JSON.stringify({ failure: { code: 'ECANCELED', message: '请求已取消' } }),
          ),
        )
      } else {
        expect(Object.keys(message).sort()).toEqual(['body', 'id', 'op'])
        requests.push({ op: message.op, body: JSON.parse(message.body) })
        const next = replies.shift()
        if (next) queueMicrotask(() => deliver(message.id, JSON.stringify({ done: true, ...next })))
        else {
          pending = message.id
          started.resolve()
        }
      }
      return '{}'
    },
  })
  return {
    ctx,
    charges,
    requests,
    started: started.promise,
    cancelled: () => cancelled,
    search: (args: Record<string, unknown>) => registry.execute('web_search', args, ctx),
    fetchPage: (args: Record<string, unknown>) => registry.execute('web_fetch', args, ctx),
  }
}

test('网页搜索与正文读取沿用正式协议，按本笔实扣积分记录，空结果不产生花费', async () => {
  const w = web(
    { value: { results: [hit], credits: 0.375 } },
    { value: page },
    { value: { results: [], credits: 0 } },
  )
  expect(await w.search({ query: ' 示例 ', limit: 23 })).toMatchObject({
    status: 'success',
    data: {
      results: [{ title: '标题', url, snippet: '摘录', site: '示例' }],
      source: 'cloud',
      query: '示例',
    },
  })
  expect(await w.fetchPage({ url: `${url}#part`, raw: false, image: false })).toMatchObject({
    status: 'success',
    data: {
      url,
      source: 'cloud',
      title: hit.title,
      contentType: 'text/markdown',
      content: page.content,
    },
  })
  expect(await w.search({ query: '空', type: 'text' })).toMatchObject({
    status: 'success',
    data: { results: [] },
  })
  expect(w.requests).toEqual([
    { op: 'web.search', body: { query: '示例', count: 20 } },
    { op: 'web.fetch', body: { url } },
    { op: 'web.search', body: { query: '空', count: 8 } },
  ])
  expect(w.charges).toEqual([
    {
      kind: 'web_search',
      provider: CLOUD_PROVIDER,
      model: '云端搜索',
      output: 'search',
      quantity: 1,
      currency: 'CREDIT',
      cost: 0.375,
      at: expect.any(Number),
    },
    {
      kind: 'web_fetch',
      provider: CLOUD_PROVIDER,
      model: '云端网页读取',
      output: 'fetch',
      quantity: 1,
      currency: 'CREDIT',
      cost: 1.25,
      at: expect.any(Number),
    },
  ])
})

test('图片搜索只转发公开网址、相对区域与描述，保留来源页与图片链接', async () => {
  const response = { value: { credits: 0, results: [{ ...hit, image }] } }
  const w = web(response, response)
  const query = '图'.repeat(129)
  expect((await w.search({ type: 'text_to_image', query })).status).toBe('success')
  expect(
    await w.search({ image: `${image.url}#ref`, region: { x_min: 0.2, y_max: 0.8 }, limit: '3' }),
  ).toMatchObject({ status: 'success', data: { results: [{ url, image }] } })
  expect(w.requests).toEqual([
    { op: 'web.search', body: { query, type: 'text_to_image', count: 8 } },
    {
      op: 'web.search',
      body: {
        type: 'image_to_image',
        count: 3,
        image: { url: image.url, region: { x_min: 0.2, x_max: 1, y_min: 0, y_max: 0.8 } },
      },
    },
  ])
})

test('本机路径、带凭证的链接、内网地址、无效参数及未授权请求均不提交', async () => {
  const w = web({ value: page })
  for (const address of [
    'file:///sample',
    'http://localhost/test',
    'https://192.168.0.1',
    'https://[::1]',
    'https://user:password@news.example.com',
    'http://news.example.com:25',
    `${url}&api%5Fkey=a`,
    `${url}&x-signature=a`,
  ]) {
    expect(await w.fetchPage({ url: address })).toMatchObject({
      executed: false,
      errorKind: 'blocked_by_policy',
    })
    expect((await w.search({ image: address })).executed).toBe(false)
  }
  for (const args of [{ image: true }, { raw: true }])
    expect((await w.fetchPage({ url, ...args })).executed).toBe(false)
  for (const args of [
    { query: '图'.repeat(129) },
    { query: '示例', limit: '1,2' },
    { image: 'photo.png' },
    { image: image.url, region: { x_min: 0.8, x_max: 0.1 } },
    { type: 'text', image: image.url, query: '网页' },
  ])
    expect((await w.search(args)).executed).toBe(false)
  w.ctx.requestPermission = async () => ({ allowed: false, reason: '未授权' })
  expect((await w.fetchPage({ url })).errorKind).toBe('permission_denied')
  expect((await w.search({ query: '搜索' })).errorKind).toBe('permission_denied')
  expect(w.requests).toEqual([])
  expect(w.charges).toEqual([])
})

test('长网页正文按工具预算摘录，正文库保留 Markdown 内容供续读', async () => {
  const content = '一条很长的记录。'.repeat(3000)
  const w = web({ value: { ...page, content } })
  const resourceId = newResourceId()
  const stored: string[] = []
  w.ctx.sink = {
    land(input) {
      expect(input.toolName).toBe('web_fetch')
      expect(input.mimeType).toBe('text/markdown')
      stored.push(new TextDecoder().decode(input.body))
      return { resourceId, contentHash: 'test' }
    },
    stat: () => null,
    read: () => null,
  }
  const result = await w.fetchPage({ url })
  expect(result.status).toBe('success')
  expect(result.data?.content).toContain(resourceId)
  expect(result.data?.coverage).toMatchObject({ query: url, truncated: true })
  expect(result.resources?.[0]?.resourceId).toBe(resourceId)
  expect(stored).toEqual([content])
  expect(w.charges).toHaveLength(1)
})

test('无效的应答、未提供积分和原生错误均不作为成功结果，不切换其他来源', async () => {
  const w = web(
    { value: { results: [hit] } },
    { value: { results: [{ title: 2 }], credits: 0 } },
    { value: { ...page, credits: -1 } },
    { value: { ...page, content: ' ', credits: 0 } },
    { failure: { code: 'http_504', message: '联网工具请求失败：HTTP 504' } },
  )
  for (let i = 0; i < 2; i++)
    expect((await w.search({ query: '查询' })).errorKind).toBe('invalid_response')
  for (let i = 0; i < 2; i++)
    expect((await w.fetchPage({ url })).errorKind).toBe('invalid_response')
  expect(await w.fetchPage({ url })).toMatchObject({
    status: 'failure',
    errorKind: 'timeout',
    message: '联网工具请求失败：HTTP 504',
  })
  expect(w.requests).toHaveLength(5)
  expect(w.charges).toEqual([])
})

test('用户停止后通知原生端取消同一请求并等待取消回执，不再请求或生成费用', async () => {
  const w = web()
  const controller = new AbortController()
  w.ctx.signal = controller.signal
  const request = w.search({ query: '示例' })
  await w.started
  controller.abort()
  expect(await request).toMatchObject({ status: 'failure', message: '云端搜索已停止' })
  expect(w.cancelled()).toBe(true)
  expect(w.requests).toHaveLength(1)
  expect(w.charges).toEqual([])
})
