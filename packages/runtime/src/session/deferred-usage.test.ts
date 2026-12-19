/** 覆盖 Responses 工具迟报的真实 HTTP 读取、原行关联、计费和面板投影。 */
import { expect, test } from 'bun:test'
import { AgentLoop, ToolRegistry } from '@qywork/agent'
import { baseCtx, call, fakeAdapter, noopPersistence } from '@qywork/agent/fixtures.test-helper'
import { buildAdapter, CLOUD_REQUEST_ID_HEADER, computeCost, type ProviderUsage } from '@qywork/ai'
import {
  conversationRequestDetails,
  createConversation,
  createRun,
  getRun,
  listProviderRequests,
  requestBreakdown,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { requestPersistence } from '../request-persistence.ts'

for (const mode of [
  'late',
  'quiet',
  'multi',
  'invalid-steps',
  'zero',
  'mismatch',
  'missing',
  'no-header',
  'no-flag',
  'explicit',
  'unsafe',
  'redirect',
  'retry',
  'timeout',
  'disconnect',
] as const) {
  test(`工具用量回查与请求归属：${mode}`, async () => {
    const store = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(store, '/tmp/test-lookup', 'lookup')
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'fixture', model: 'm' })
    const run = createRun(store, {
      workspaceId: ws.id,
      conversationId: cv.id,
      provider: 'fixture',
      model: 'm',
      clientRequestId: 'lookup',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const persistence = requestPersistence(store, { providers: {} })
    const registry = new ToolRegistry()
    let tools = 0
    registry.register({
      name: 'echo',
      description: '回声',
      parameters: { type: 'object', properties: {} },
      verb: '读取',
      category: 'files',
      facet: '测试',
      summary: '回声',
      permissionEffect: 'read',
      fn: async () => {
        tools++
        return { status: 'success', executed: true, message: '完成' }
      },
    })
    const gets: string[] = []
    let posts = 0
    const delivered = Promise.withResolvers<void>()
    let waiting = false
    const real = {
      input_tokens: 1600,
      output_tokens: 30,
      input_tokens_details: { cached_tokens: mode === 'zero' ? 0 : 1536 },
      output_tokens_details: { reasoning_tokens: 7 },
      ...((mode === 'multi' || mode === 'invalid-steps') && {
        inference_steps: [
          { input_tokens: 780, cached_tokens: 740, output_tokens: 20 },
          { input_tokens: 820, cached_tokens: 796, output_tokens: mode === 'multi' ? 10 : 11 },
        ],
      }),
    }
    const queried = !['no-header', 'no-flag', 'explicit', 'unsafe'].includes(mode)
    const retried = mode === 'retry' || mode === 'timeout' || mode === 'disconnect'
    const server = Bun.serve({
      development: false,
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (req.method === 'GET') {
          gets.push(`${path}:${req.headers.get(CLOUD_REQUEST_ID_HEADER)}:${tools}:${posts}`)
          if (mode === 'redirect') return Response.redirect(new URL('/never', req.url).href)
          if (retried && gets.length === 1) {
            if (mode === 'disconnect') {
              return new Response(
                new ReadableStream({
                  async start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"id":"resp_a",'))
                    await Bun.sleep(10)
                    controller.error(new Error('读取中断'))
                  },
                }),
              )
            }
            return Response.json({ id: 'resp_a' }, { status: mode === 'timeout' ? 408 : 202 })
          }
          if (mode === 'missing') return Response.json({ id: 'resp_a' }, { status: 410 })
          return Response.json({ id: mode === 'mismatch' ? 'resp_b' : 'resp_a', usage: real })
        }
        const n = ++posts
        if (n > 2) return new Response('invalid', { status: 400 })
        const id = n === 1 ? (mode === 'unsafe' ? '../secret' : 'resp_a') : 'resp_b'
        const frames = [
          { type: 'response.created', response: { id } },
          ...(n === 2 ? [{ type: 'response.output_text.delta', delta: '完成' }] : []),
          {
            type: 'response.completed',
            response: {
              id,
              status: 'completed',
              output:
                n === 1
                  ? [{ type: 'function_call', call_id: 'a', name: 'echo', arguments: '{}' }]
                  : [],
              usage:
                n === 1
                  ? {
                      input_tokens: 2540,
                      output_tokens: 5,
                      ...(mode === 'explicit'
                        ? { input_tokens_details: { cached_tokens: 0 } }
                        : {}),
                      estimated: mode !== 'no-flag',
                    }
                  : {
                      input_tokens: 1800,
                      output_tokens: 8,
                      input_tokens_details: { cached_tokens: 1600 },
                      ...(mode === 'multi' && {
                        inference_steps: [
                          { input_tokens: 860, cached_tokens: 800, output_tokens: 5 },
                          { input_tokens: 940, cached_tokens: 800, output_tokens: 3 },
                        ],
                      }),
                    },
            },
          },
        ]
        const body = frames.map((x) => `data: ${JSON.stringify(x)}\n\n`)
        const quiet = mode === 'quiet' && n === 2
        const stream = quiet
          ? new ReadableStream<Uint8Array>({
              async start(controller) {
                waiting = true
                controller.enqueue(new TextEncoder().encode(body.shift()))
                await Promise.race([delivered.promise, Bun.sleep(1500)])
                waiting = false
                controller.enqueue(new TextEncoder().encode(body.join('')))
                controller.close()
              },
            })
          : body.join('')
        return new Response(stream, {
          headers: {
            'content-type': 'text/event-stream',
            [CLOUD_REQUEST_ID_HEADER]: `gateway_${n}`,
            ...(mode === 'no-header' ? {} : { 'x-usage-lookup': 'responses-v1' }),
          },
        })
      },
    })
    try {
      const adapter = buildAdapter({
        kind: 'openai_responses',
        baseUrl: `${server.url.origin}/v1`,
        model: 'gpt-5',
        apiKey: 'fixture',
      })
      const loop = new AgentLoop({
        adapter,
        registry,
        systemPrompt: '测试',
        makeToolContext: baseCtx,
        persist: { ...noopPersistence(), ...persistence },
      })
      let before: number | null = null
      for await (const e of loop.run({
        runId: run.id,
        compactPercent: 80,
        history: [],
        signal: new AbortController().signal,
      })) {
        if (e.type === 'run.error') throw Error(e.message)
        if (e.type === 'tool.finished' && queried) {
          const row = listProviderRequests(store, run.id)[0]!
          before = row.completedAt
          expect(row.diagnostic?.usagePending).toBe(true)
          expect(row.providerCachedTokens).toBeNull()
          expect(gets).toHaveLength(0)
        }
        if (mode === 'quiet' && e.type === 'usage' && e.usage.turns.length === 1) {
          expect(waiting).toBe(true)
          expect(listProviderRequests(store, run.id)[0]?.providerCachedTokens).toBe(1536)
          delivered.resolve()
        }
        if (e.type === 'run.finished') expect(e.status).toBe('done')
      }
      expect(tools).toBe(1)
      expect(posts).toBe(2)
      expect(gets).toEqual(
        Array(queried ? (retried ? 2 : 1) : 0).fill('/v1/responses/resp_a/usage:gateway_1:1:2'),
      )
      const rows = listProviderRequests(store, run.id)
      expect(rows).toHaveLength(2)
      const a = rows[0]!
      const usage = getRun(store, run.id)!.usage
      expect(usage.turns.map((t) => t.turnIndex)).toEqual([0, 1])
      expect(usage.turns[1]?.cached).toBe(1600)
      expect(a.diagnostic?.usagePending).not.toBe(true)
      if (queried) {
        expect(before).not.toBeNull()
        expect(a.completedAt).toBe(before)
        expect(a.diagnostic?.usageResponseId).toBe('resp_a')
      }
      if (mode === 'multi' || mode === 'invalid-steps') {
        const inputOf = (row: typeof a) =>
          Object.values(requestBreakdown(row).breakdown).reduce((n, v) => n + v, 0)
        expect(inputOf(a)).toBe(mode === 'multi' ? 780 : 1600)
        expect(inputOf(rows[1]!)).toBe(mode === 'multi' ? 860 : 1800)
        const anchors = store.db
          .query('SELECT anchored FROM provider_requests WHERE run_id = ? ORDER BY turn_index')
          .values(run.id)
        expect(anchors).toEqual([[0], [1]])
        expect(rows[1]!.diagnostic?.inference?.endTokens).toBe(mode === 'multi' ? 943 : undefined)
        expect(usage.inputTokens).toBe(264)
        expect(usage.cachedTokens).toBe(3136)
        expect(usage.outputTokens).toBe(38)
        expect(usage.reasoningTokens).toBe(7)
      } else if (mode === 'late' || mode === 'quiet' || mode === 'zero' || retried) {
        const cached = real.input_tokens_details.cached_tokens
        expect(a.providerInputTokens).toBe(1600 - cached)
        expect(a.providerOutputTokens).toBe(30)
        expect(a.providerCachedTokens).toBe(cached)
        expect(usage.inputTokens).toBe(1800 - cached)
        expect(usage.cachedTokens).toBe(1600 + cached)
        expect(usage.reasoningTokens).toBe(7)
        const price = computeCost(adapter.spec, {
          inputTokens: 1600 - cached,
          outputTokens: 30,
          cachedTokens: cached,
        })
        const detail = conversationRequestDetails(store, cv.id, null)!.details[0]!
        expect(detail.cost?.amount).toBe(price)
        expect(detail.usage?.cacheReadMissing).toBeUndefined()
        const corrupted = { ...usage, cost: 100 }
        persistence.saveUsage(run.id, corrupted, {
          requestId: a.id,
          responseId: 'resp_a',
          turn: { ...usage.turns[0]!, input: 999 },
        })
        expect(getRun(store, run.id)?.usage).toEqual(usage)
        expect(listProviderRequests(store, run.id)[0]?.providerInputTokens).toBe(1600 - cached)
      } else {
        expect(a.diagnostic?.cacheReadMissing).toBe(mode === 'explicit' ? undefined : true)
        expect(a.providerInputTokens).toBe(2540)
        if (mode !== 'no-flag') {
          expect(usage.turns[0]?.source).toBe('estimated')
          expect(requestBreakdown(a).estimated).toBe(true)
          expect(
            store.db.query('SELECT anchored FROM provider_requests WHERE id = ?').values(a.id),
          ).toEqual([[0]])
        }
      }
    } finally {
      server.stop(true)
      store.close()
    }
  })
}

test('工具未结束时依次交付乱序实报，累计快照按请求顺序保留', async () => {
  const registry = new ToolRegistry()
  const first = Promise.withResolvers<ProviderUsage>()
  const second = Promise.withResolvers<ProviderUsage>()
  const delivered = Promise.withResolvers<void>()
  const sample = (cachedTokens: number): ProviderUsage => ({
    inputTokens: 10,
    outputTokens: 2,
    cachedTokens,
    cacheWriteTokens: null,
    reasoningTokens: 0,
    source: 'provider',
  })
  let tools = 0
  let running = false
  registry.register({
    name: 'echo',
    description: '回声',
    parameters: { type: 'object', properties: {} },
    verb: '读取',
    category: 'files',
    facet: '测试',
    summary: '回声',
    permissionEffect: 'read',
    fn: async () => {
      if (++tools === 3) {
        running = true
        second.resolve(sample(90))
        await delivered.promise
        running = false
      }
      return { status: 'success', executed: true, message: '完成' }
    },
  })
  const adapter = fakeAdapter([
    [call('echo', { n: 1 })],
    [call('echo', { n: 2 })],
    [call('echo', { n: 3 })],
    null,
  ])
  const stream = adapter.stream.bind(adapter)
  let turn = 0
  const queries: number[] = []
  adapter.stream = async function* (req) {
    const index = turn++
    for await (const e of stream(req)) {
      if (e.type !== 'usage' || index >= 2) yield e
      else
        yield {
          ...e,
          lookup: {
            responseId: `resp_${index}`,
            read: () => {
              queries.push(index)
              return index === 0 ? first.promise : second.promise
            },
          },
        }
    }
  }
  const receipts: string[] = []
  let request = 0
  const loop = new AgentLoop({
    adapter,
    registry,
    makeToolContext: baseCtx,
    systemPrompt: '测试',
    persist: {
      ...noopPersistence(),
      openRequest: () => `pr_${request++}`,
      saveUsage(_id, _usage, receipt) {
        if (receipt)
          receipts.push(`${receipt.requestId}:${receipt.responseId}:${receipt.turn.cached}`)
      },
    },
  })
  const snapshots = []
  for await (const e of loop.run({
    runId: 'rn_test' as never,
    compactPercent: 80,
    history: [],
    signal: new AbortController().signal,
  })) {
    if (e.type === 'run.error') throw Error(e.message)
    if (e.type === 'usage') {
      snapshots.push(e.usage)
      if (receipts.length === 1) {
        expect(running).toBe(true)
        first.resolve(sample(0))
      }
      if (e.usage.turns.length === 3) {
        expect(running).toBe(true)
        delivered.resolve()
      }
    }
    if (e.type === 'run.finished') expect(e.status).toBe('done')
  }
  expect(queries).toEqual([0, 1])
  expect(receipts).toEqual(['pr_1:resp_1:90', 'pr_0:resp_0:0'])
  expect(snapshots.map((s) => s.turns.map((t) => t.turnIndex))).toEqual([
    [2],
    [1, 2],
    [0, 1, 2],
    [0, 1, 2, 3],
  ])
  expect(snapshots.at(-1)?.cachedTokens).toBe(90)
  expect(tools).toBe(3)
})
