/** 覆盖会话与画布的真实 HTTP 调用、工具迟报、实扣归属和自接接口计价。 */
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLOUD_REQUEST_ID_HEADER } from '@qywork/ai'
import { type AgentEvent, CLOUD_PROVIDER, type MediaSpend } from '@qywork/core'
import { ContentStore, getRun, listProviderRequests, Store, usageTotals } from '@qywork/store'
import type { QyConfig } from '../config.ts'
import { makeMediaPort } from '../media.ts'
import { Session } from '../session.ts'
import { followRunCharges, readCharges } from './charges.ts'

test('交叠查询只发送新增编号，取消等待不影响其他读取，账号之间不共用回执', async () => {
  const account = { baseUrl: 'https://example.com', apiKey: 'fixture' }
  const release = Promise.withResolvers<void>()
  const batches: string[][] = []
  const read = async (_path: string, init: RequestInit) => {
    const ids = JSON.parse(String(init.body)) as string[]
    batches.push(ids)
    if (batches.length === 1) await release.promise
    return ids.map((id) => ({ id, micro: 1, estimated: false, attempt: null, conversation: null }))
  }
  const a = readCharges(new Set(['rq_1', 'rq_2']), read, account)
  const b = readCharges(new Set(['rq_2', 'rq_3']), read, { ...account })
  const stop = new AbortController()
  const c = readCharges(new Set(['rq_1']), read, account, stop.signal)
  stop.abort(new Error('停止'))
  await expect(c).rejects.toThrow('停止')
  await readCharges(new Set(['rq_1']), read, { ...account, apiKey: 'another' })
  release.resolve()
  expect([...(await a).keys()]).toEqual(['rq_1', 'rq_2'])
  expect([...(await b).keys()].sort()).toEqual(['rq_2', 'rq_3'])
  expect(batches).toEqual([['rq_1', 'rq_2'], ['rq_3'], ['rq_1']])
})

test('未查到结算不视为零，批次失败后仍可继续读取', async () => {
  const scope = {}
  const keys = new Set(Array.from({ length: 501 }, (_, i) => `rq_${i}`))
  const read = async (_path: string, init: RequestInit) => {
    const ids = JSON.parse(String(init.body)) as string[]
    if (ids.length === 1) throw new Error('离线')
    return ids.map((id) => ({ id, micro: 0, estimated: false, attempt: null, conversation: null }))
  }
  const result = await readCharges(keys, read, scope)
  expect(result.size).toBe(500)
  expect(result.has('rq_500')).toBe(false)
  await expect(readCharges(new Set(['rq_500']), read, scope)).rejects.toThrow('离线')
  const retry = await readCharges(
    new Set(['rq_500']),
    async () => [{ id: 'rq_500', micro: 1, estimated: false, attempt: null, conversation: null }],
    scope,
  )
  expect(retry.get('rq_500')?.micro).toBe(1)
})

const model = 'gpt-5'
function config(baseUrl: string, provider: string): QyConfig {
  return {
    active: { provider, model },
    providers: {
      [provider]: {
        kind: 'openai_responses',
        baseUrl,
        apiKey: 'fixture',
        models: {
          [model]: {
            price: { currency: 'CREDIT', input: 100, output: 100, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
    },
  }
}

function response(id: string, call = false) {
  const item = {
    type: 'function_call',
    id: 'fc_test',
    name: 'read_file',
    status: 'completed',
    call_id: 'call_test',
    arguments: '{"path":"a.txt"}',
  }
  const events = [
    call
      ? { type: 'response.output_item.done', item, output_index: 0 }
      : {
          type: 'response.output_text.delta',
          delta: '<!doctype html><html><head></head><body>结果</body></html>',
          output_index: 0,
          item_id: 'msg_test',
        },
    {
      type: 'response.completed',
      response: {
        id: 'resp_test',
        status: 'completed',
        output: call ? [item] : [],
        usage: { input_tokens: 5000, output_tokens: 10, ...(call ? { estimated: true } : {}) },
      },
    },
  ]
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: {
      'content-type': 'text/event-stream',
      [CLOUD_REQUEST_ID_HEADER]: id,
      'x-usage-lookup': 'responses-v1',
    },
  })
}

test('平台工具迟报与普通请求在收尾时批量核对，只复查未结算项，事件与账本金额相同', async () => {
  const batches: string[][] = []
  let posts = 0
  const gateway = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/v1/requests/charges') {
        if (req.headers.get('authorization') !== 'Bearer fixture')
          return new Response(null, { status: 401 })
        const ids = ((await req.json()) as string[]).sort()
        // 工具运行超过一秒时，轮内查询可能先到。首笔在轮末的整批核对之后才结算。
        if (!batches.length && !ids.includes('rq_2')) {
          expect(ids).toEqual(['rq_1'])
          return Response.json([])
        }
        batches.push(ids)
        return Response.json(
          batches.length === 1
            ? [
                { id: 'rq_2', micro: 0, estimated: true },
                { id: 'rq_other', micro: 999999 },
              ]
            : [
                { id: 'rq_1', micro: 10302, estimated: false },
                { id: 'rq_1', micro: 10302, estimated: false },
              ],
        )
      }
      if (path === '/v1/responses/resp_test/usage') {
        return Response.json({
          id: 'resp_test',
          usage: {
            input_tokens: 5000,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 4500 },
          },
        })
      }
      return response(`rq_${++posts}`, posts === 1)
    },
  })
  const store = new Store({ path: ':memory:' })
  const root = await mkdtemp(join(tmpdir(), 'qywork-charge-'))
  await writeFile(join(root, 'a.txt'), '完成')
  const session = new Session({
    content: new ContentStore(':memory:'),
    store,
    workspaceRoot: root,
    config: config(gateway.url.origin, CLOUD_PROVIDER),
    signal: new AbortController().signal,
    allowedTools: ['read_file'],
  })
  try {
    const events: AgentEvent[] = []
    for await (const e of session.ask('读取 a.txt')) {
      if (e.type === 'usage') expect(e.usage.cost).toBe(0)
      events.push(e)
    }
    const end = events.find((e) => e.type === 'run.finished')
    if (!end || end.status !== 'done')
      throw new Error(JSON.stringify(events.filter((e) => e.type === 'run.error')))
    expect(posts).toBe(2)
    expect(batches).toEqual([['rq_1', 'rq_2'], ['rq_1']])
    const rows = listProviderRequests(store, end.runId)
    expect(end.usage.turns.map((t) => t.cloudAttemptId)).toEqual(rows.map((r) => r.id))
    expect(end.usage.turns.map((t) => t.costUsd)).toEqual([0.010302, 0])
    expect(end.usage.turns.map((t) => t.chargeEstimated)).toEqual([false, true])
    expect(getRun(store, end.runId)?.usage.turns.map((t) => t.chargeEstimated)).toEqual([
      false,
      true,
    ])
    expect(end.usage.cachedTokens).toBe(4500)
    expect(end.usage.cost).toBe(0.010302)
    expect(getRun(store, end.runId)?.usage.cost).toBe(0.010302)
    expect(usageTotals(store).cost).toEqual({ CREDIT: 0.010302 })
  } finally {
    await session.dispose()
    store.close()
    await gateway.stop(true)
  }
})

test('模型和工具不等待结算，轮末仍在核对的请求由后台取得实报并刷新一次', async () => {
  let posts = 0
  let ready = false
  let lookups = 0
  const gateway = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/v1/requests/charges')
        return Response.json([
          { id: 'rq_2', micro: 0 },
          ...(ready ? [{ id: 'rq_1', micro: 654321 }] : []),
        ])
      if (path === '/v1/responses/resp_test/usage') {
        lookups++
        return Response.json({
          id: 'resp_test',
          usage: {
            input_tokens: 5000,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 4500 },
          },
        })
      }
      return response(`rq_${++posts}`, posts === 1)
    },
  })
  const store = new Store({ path: ':memory:' })
  const root = await mkdtemp(join(tmpdir(), 'qywork-follow-'))
  await writeFile(join(root, 'a.txt'), '完成')
  const cfg = config(gateway.url.origin, CLOUD_PROVIDER)
  const session = new Session({
    content: new ContentStore(':memory:'),
    store,
    workspaceRoot: root,
    config: cfg,
    signal: new AbortController().signal,
    allowedTools: ['read_file'],
  })
  try {
    const events: AgentEvent[] = []
    for await (const event of session.ask('读取 a.txt')) events.push(event)
    const end = events.find((e) => e.type === 'run.finished')!
    expect(end.status).toBe('done')
    expect(posts).toBe(2)
    expect(events.some((e) => e.type === 'tool.finished')).toBe(true)
    expect(lookups).toBe(0)
    expect(end.usage.turns[0]?.usageStatus).toBe('pending')
    expect(end.usage.inputTokens).toBe(5000)
    expect(listProviderRequests(store, end.runId)[0]?.diagnostic?.usagePending).toBe(true)
    ready = true
    const updates = [] as number[]
    await followRunCharges(
      store,
      end.runId,
      cfg.providers[CLOUD_PROVIDER]!,
      new AbortController().signal,
      (u) => updates.push(u.cost),
    )
    expect(updates).toEqual([0.654321])
    expect(lookups).toBe(1)
    const actual = getRun(store, end.runId)!.usage
    expect(actual.turns.map((t) => t.costUsd)).toEqual([0.654321, 0])
    expect(actual.turns.map((t) => t.turnIndex)).toEqual([0, 1])
    expect(actual.inputTokens).toBe(5500)
    expect(usageTotals(store).cachedTokens).toBe(4500)
    expect(usageTotals(store).outputTokens).toBe(22)
    expect(usageTotals(store).cost).toEqual({ CREDIT: 0.654321 })
  } finally {
    await session.dispose()
    store.close()
    await gateway.stop(true)
  }
})

test('文本和页面均以平台扣款为准，查询失败不重新生成，同币种的自接接口按配置价格计费', async () => {
  let calls = 0
  const batches: string[][] = []
  const gateway = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (new URL(req.url).pathname === '/v1/requests/charges') {
        batches.push((await req.json()) as string[])
        return calls === 3
          ? new Response(null, { status: 503 })
          : Response.json([{ id: `rq_${calls}`, micro: 10302 }])
      }
      return response(`rq_${++calls}`)
    },
  })
  try {
    const spends: MediaSpend[] = []
    for (const type of ['text', 'art', 'text', 'text'] as const) {
      const provider = calls === 3 ? 'self' : CLOUD_PROVIDER
      const port = makeMediaPort(config(gateway.url.origin, provider), (s) => spends.push(s))
      const result = await port.generate(
        { type, prompt: '生成', inputs: [], params: {} },
        new AbortController().signal,
      )
      if (!result.ok) throw new Error(result.message)
    }
    expect(calls).toBe(4)
    expect(batches).toEqual([['rq_1'], ['rq_2'], ['rq_3']])
    expect(spends.map((s) => s.cost)).toEqual([0.010302, 0.010302, 0, 0.501])
  } finally {
    await gateway.stop(true)
  }
})
