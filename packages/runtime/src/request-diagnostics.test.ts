/** 覆盖共享摘要发送器、逐请求账本及诊断导出。 */
import { expect, spyOn, test } from 'bun:test'
import { resolve } from 'node:path'
import { createSummaryTrace } from '@qywork/agent'
import { buildAdapter, DEFAULT_DENSITY, estimateMessages, estimateText } from '@qywork/ai'
import { emptyBreakdown, emptyOmitted, log } from '@qywork/core'
import {
  appendMessage,
  createConversation,
  createRun,
  finishRun,
  listProviderRequests,
  Store,
  summaryOutputPercentile,
  upsertWorkspace,
} from '@qywork/store'
import { exportConversationDiagnostics } from './archive.ts'
import { RuntimeCompaction } from './compaction.ts'
import type { QyConfig } from './config.ts'
import { requestPersistence } from './request-persistence.ts'
import { makeSummarizer } from './summarizer.ts'
import { buildHistory } from './transcript.ts'

function fixture(baseUrl: string) {
  const store = new Store({ path: ':memory:' })
  const config: QyConfig = {
    active: { provider: 'p', model: 'diagnostic-model' },
    providers: {
      p: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key-123456',
        baseUrl,
        models: { 'diagnostic-model': {} },
      },
    },
  }
  const ws = upsertWorkspace(store, resolve('.tmp/request-diagnostics'), 'test')
  const cv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'diagnostic-model',
  })
  const run = createRun(store, {
    conversationId: cv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: cv.model,
    clientRequestId: crypto.randomUUID(),
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const profile = {
    kind: 'openai_chat_completions' as const,
    apiKey: 'test-key-123456',
    baseUrl,
    model: cv.model,
  }
  const persist = requestPersistence(store, config)
  const trace = createSummaryTrace(persist, run.id, 0, buildAdapter(profile), run.usage, 'p')
  return { store, config, ws, cv, run, profile, persist, trace }
}

function sse(rows: unknown[]) {
  return rows.map((row) => `data: ${JSON.stringify(row)}\n\n`).join('')
}

test('摘要发送时缩短原文地址，跨流分片的回执还原完整地址，既有数字标记不被误改', async () => {
  const where = '[action:rn_0mx8ubxtw0000hxmjg0:st_0mxa6wy6o0000tetn1j]'
  const asked = '[message:ms_0mxa8qc6p0000n51p81]'
  const user = '不要更改模型，先核对已完成的任务。'
  const source = `${user} ${asked}\n${Array.from({ length: 250 }, (_, i) => `${where} 记录 ${i}`).join('\n')}\n保留字面量 [message:1]。`
  const provider = Bun.serve({
    port: 0,
    async fetch(request) {
      const json = (await request.json()) as { messages: { content: string }[] }
      const sent = json.messages.at(-1)!.content
      expect(sent.length).toBeLessThan(source.length * 0.6)
      expect(sent).toContain(user)
      expect(sent).not.toContain(where)
      const ask = /不要更改模型，先核对已完成的任务。 (\[message:\d+\])/.exec(sent)![1]!
      const step = /(\[action:\d+\]) 记录 0/.exec(sent)![1]!
      expect(ask).not.toBe('[message:1]')
      const text = `${ask}；已完成 ${step}；保留字面量 [message:1]。`
      return new Response(
        sse([
          ...Array.from(text, (part) => ({
            choices: [{ delta: { content: part }, finish_reason: null }],
          })),
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
  try {
    const summarize = makeSummarizer({ profile: () => h.profile })
    expect(await summarize(source, 128, h.trace)).toBe(
      `${asked}；已完成 ${where}；保留字面量 [message:1]。`,
    )
    expect(listProviderRequests(h.store, h.run.id)).toHaveLength(1)
  } finally {
    h.store.close()
    await provider.stop(true)
  }
})

test('摘要重试收到正文后被拒答：不采用部分输出，记录接口终态且不再重试', async () => {
  let calls = 0
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      await req.text()
      if (++calls === 1)
        return Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 })
      return new Response(
        sse([
          { choices: [{ delta: { content: '尚未完成的摘要' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
  try {
    const summarize = makeSummarizer({ profile: () => h.profile, sleep: async () => {} })
    await expect(summarize('生成摘要', 128, h.trace)).rejects.toThrow('content_filter')
    const rows = listProviderRequests(h.store, h.run.id)
    expect(rows.map((r) => [r.turnIndex, r.retryIndex, r.status])).toEqual([
      [0, 0, 'rejected'],
      [0, 1, 'received'],
    ])
    expect(rows[1]?.finishReason).toBe('content_filter')
    expect(calls).toBe(2)
  } finally {
    h.store.close()
    await provider.stop(true)
  }
})

for (const trigger of ['manual', 'idle', 'automatic'] as const) {
  test(`${trigger} 压缩的摘要准备起点与流事件属于同一笔请求`, async () => {
    const provider = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        await req.arrayBuffer()
        return new Response(
          sse([{ choices: [{ delta: { content: '已核实。' }, finish_reason: 'stop' }] }]),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
    const info = spyOn(log, 'info')
    try {
      for (let i = 0; i < 6; i++) {
        appendMessage(h.store, {
          conversationId: h.cv.id,
          role: 'user',
          content: `第${i}份${'核对材料。'.repeat(10_000)}`,
        })
      }
      const history = await buildHistory(h.store, h.cv.id, null, async (c) => c)
      const total = estimateMessages(history, DEFAULT_DENSITY)
      const port = new RuntimeCompaction({
        store: h.store,
        conversationId: h.cv.id,
        workspaceRoot: h.ws.rootPath,
        messageIdUpperBound: null,
        summarize: makeSummarizer({ profile: () => h.profile, sleep: async () => {} }),
      })
      expect(
        await port.run({
          trigger,
          trace: h.trace,
          model: h.cv.model,
          latestUnitSeen: trigger !== 'automatic',
          occupancy: total,
          estimatedOccupancy: total,
          contextWindow: total,
          compactPercent: 80,
          measure: (project) => estimateMessages(project(history), DEFAULT_DENSITY),
          density: DEFAULT_DENSITY,
        }),
      ).toMatchObject({ status: 'compacted', summarized: true })
      const rows = listProviderRequests(h.store, h.run.id)
      expect(rows).toHaveLength(1)
      const row = rows[0]!
      const records = info.mock.calls.filter(([, , fields]) => fields?.requestId === row.id)
      expect(records.map(([, , fields]) => fields)).toEqual([
        { requestId: row.id, preparationStartedAt: expect.any(Number) },
      ])
      expect(row).toMatchObject({
        purpose: 'summary',
        status: 'received',
        configuration: { toolCount: 0 },
      })
      expect(row.createdAt).toBeGreaterThanOrEqual(Number(records[0]![2]!.preparationStartedAt))
      expect(row.sentAt!).toBeGreaterThanOrEqual(row.createdAt)
      expect(row.firstEventAt!).toBeGreaterThanOrEqual(row.sentAt!)
      expect(row.completedAt!).toBeGreaterThanOrEqual(row.firstEventAt!)
    } finally {
      info.mockRestore()
      h.store.close()
      await provider.stop(true)
    }
  })
}

test('适配器准备失败时，逐请求账本不记录发送、首事件或内容时刻', async () => {
  const h = fixture('http://127.0.0.1:1/v1')
  try {
    const summarize = makeSummarizer({ profile: () => h.profile })
    await expect(
      summarize('摘要材料', 128, {
        ...h.trace,
        open(req, adapter, retry) {
          const id = h.trace.open(req, adapter, retry)
          adapter!.stream = () => {
            throw new Error('请求体装配失败')
          }
          return id
        },
      }),
    ).rejects.toThrow('请求体装配失败')
    expect(listProviderRequests(h.store, h.run.id)).toMatchObject([
      {
        purpose: 'summary',
        sentAt: null,
        headersAt: null,
        firstEventAt: null,
        firstContentAt: null,
        completedAt: expect.any(Number),
        providerOutputTokens: null,
      },
    ])
  } finally {
    h.store.close()
  }
})

for (const mode of ['success', 'empty', 'stream_error', 'eof', 'abort'] as const) {
  test(`摘要请求的 ${mode} 经真实传输、写入数据库与导出后保留终态`, async () => {
    const controller = new AbortController()
    const provider = Bun.serve({
      port: 0,
      async fetch(req) {
        await req.text()
        if (mode === 'abort') {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode(': waiting\n\n'))
              },
              cancel() {},
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        }
        const text = { choices: [{ delta: { content: '摘要正文' }, finish_reason: null }] }
        const empty = {
          choices: [{ delta: { content: '', reasoning_content: '' }, finish_reason: null }],
        }
        const usage = {
          choices: [],
          usage: {
            prompt_tokens: 25,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 11 },
          },
        }
        const end = { choices: [{ delta: {}, finish_reason: 'stop' }] }
        const error = {
          error: {
            type: 'invalid_request_error',
            code: 'bad_parameter',
            param: 'max_tokens',
            message: 'bad max_tokens test-key-123456',
          },
        }
        const rows = {
          success: [text, empty, usage, end],
          empty: [empty, usage, end],
          eof: [text, usage],
          stream_error: [error],
        }
        return new Response(sse(rows[mode]), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
    try {
      const summarize = makeSummarizer({
        profile: () => h.profile,
        signal: controller.signal,
        sleep: async () => {},
      })
      const pending = summarize('生成摘要', 128, h.trace)
      if (mode === 'abort') {
        // 记录响应头之后再中止。不要改为在服务端收到请求时计时中止：负载高时中止先于响应头到达客户端，headersAt 为空。
        while (!listProviderRequests(h.store, h.run.id)[0]?.headersAt) await Bun.sleep(5)
        controller.abort()
      }
      if (mode === 'success') expect(await pending).toBe('摘要正文')
      else if (mode === 'empty') expect(await pending).toBeNull()
      else await expect(pending).rejects.toBeDefined()
      const row = listProviderRequests(h.store, h.run.id)[0]!
      expect(row.configuration).toMatchObject({
        maxOutputTokens: 128,
        toolCount: 0,
        messageCount: 1,
      })
      expect(row.completedAt).not.toBeNull()
      expect(row.headersAt).not.toBeNull()
      if (mode === 'success' || mode === 'empty') {
        expect(row.status).toBe('received')
        expect(row.firstEventAt).not.toBeNull()
        if (mode === 'empty') expect(row.firstContentAt).toBeNull()
        expect(row.lastContentKind).toBe(mode === 'empty' ? null : 'text')
        expect(row.lastVisibleAt).toBeNull()
        expect(row.providerInputTokens).toBe(14)
        expect(row.providerCachedTokens).toBe(11)
      } else {
        // 流内错误事件是对端的明确答复，记为被拒绝；断流与中止无法确定送达，记为结果不明。
        expect(row.status).toBe(mode === 'stream_error' ? 'rejected' : 'uncertain')
        // 断流属于暂时故障，与主请求相同按上限重发；参数错误不重发。
        expect(row.diagnostic?.retry?.decision).toBe(
          mode === 'abort' ? 'interrupted' : mode === 'eof' ? 'resend' : 'not_retryable',
        )
        expect(row.diagnostic?.transport?.status).toBe(200)
        if (mode === 'abort') {
          expect(row.firstEventAt).toBeNull()
          expect(row.diagnostic?.providerEvents).toBe(0)
        }
        if (mode === 'stream_error') expect(row.errorMessage).toContain('bad max_tokens')
        if (mode === 'eof') expect(row.providerInputTokens).toBe(14)
      }
      const exported = exportConversationDiagnostics(h.store, h.cv.id, h.config)
      expect(exported).not.toContain('test-key-123456')
      expect(JSON.parse(exported).runs[0].providerRequests[0].status).toBe(row.status)
    } finally {
      h.store.close()
      await provider.stop(true)
    }
  })
}

/**
 * 原始失败形状：手动压缩的摘要请求遇到一次「上游服务暂时不可用」即放弃，压缩只完成收纳、摘要未完成；
 * 同一时刻的主请求按重发规则自行恢复。摘要请求按同一规则重发，重发记为同一编号的下一次尝试。
 */
test('摘要请求遇到暂时故障时按主请求的规则重发，重发记为同一编号的下一次尝试', async () => {
  let calls = 0
  const provider = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.text()
      calls++
      if (calls === 1) {
        return Response.json(
          { error: { message: '上游服务暂时不可用，请稍后重试', type: 'service_unavailable' } },
          { status: 503 },
        )
      }
      const rows = [
        { choices: [{ delta: { content: '摘要正文' }, finish_reason: null }] },
        { choices: [], usage: { prompt_tokens: 25, completion_tokens: 5 } },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]
      return new Response(sse(rows), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
  let at = Date.now()
  const start = at
  const clock = spyOn(Date, 'now').mockImplementation(() => at)
  const info = spyOn(log, 'info')
  try {
    const waits: number[] = []
    const summarize = makeSummarizer({
      profile: () => {
        at += 75
        return h.profile
      },
      sleep: async (ms) => {
        waits.push(ms)
        at += ms
      },
    })
    expect(await summarize('生成摘要', 128, h.trace)).toBe('摘要正文')
    const rows = listProviderRequests(h.store, h.run.id)
    expect(rows.map((r) => [r.turnIndex, r.retryIndex, r.status])).toEqual([
      [0, 0, 'rejected'],
      [0, 1, 'received'],
    ])
    expect(rows[0]?.diagnostic?.retry).toMatchObject({ decision: 'resend', attempt: 1 })
    expect(waits).toHaveLength(1)
    expect(rows[0]?.firstEventAt).toBeNull()
    expect(rows[0]?.sentAt).toBe(start + 75)
    expect(
      info.mock.calls
        .filter(([, , fields]) => rows.some((row) => row.id === fields?.requestId))
        .map(([, , fields]) => fields),
    ).toEqual([
      { requestId: rows[0]!.id, preparationStartedAt: start },
      { requestId: rows[1]!.id, preparationStartedAt: start + 75 + waits[0]! },
    ])
  } finally {
    info.mockRestore()
    clock.mockRestore()
    h.store.close()
    await provider.stop(true)
  }
})

test('结束轮次时立即将未完成的请求置为终态，保留未发送与已发送的区别', () => {
  const h = fixture('http://127.0.0.1:1/v1')
  try {
    for (let i = 0; i < 2; i++) {
      const id = h.persist.openRequest({
        runId: h.run.id,
        turnIndex: i,
        retryIndex: 0,
        purpose: 'turn',
        providerKind: 'openai_chat_completions',
        model: h.cv.model,
        measuredInputTokens: 20,
        sentCategories: emptyBreakdown(),
        omittedCategories: emptyOmitted(),
        payloadHash: 'test',
        requestBytes: 20,
        cacheRouteFingerprint: 'test',
      })
      if (i === 1) h.persist.markRequestSent(id)
    }
    finishRun(h.store, h.run.id, { status: 'interrupted', stopReason: 'user_interrupt' })
    const rows = listProviderRequests(h.store, h.run.id)
    expect(rows.map((r) => r.status)).toEqual(['uncertain', 'uncertain'])
    expect(rows[0]!.sentAt).toBeNull()
    expect(rows[1]!.sentAt).not.toBeNull()
    expect(
      rows.every((r) => r.completedAt !== null && r.diagnostic?.retry?.decision === 'run_ended'),
    ).toBe(true)
  } finally {
    h.store.close()
  }
})

test('正常摘要写入还原后的正文估算长度，协议截断时写入 NULL 且返回 null', async () => {
  let call = 0
  const provider = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.text()
      call++
      if (call === 1) {
        const rows = [
          {
            choices: [
              { delta: { reasoning_content: '大量内部思考'.repeat(500) }, finish_reason: null },
            ],
          },
          { choices: [{ delta: { content: '已完成处理 [message:1]。' }, finish_reason: null }] },
          { choices: [], usage: { prompt_tokens: 40, completion_tokens: 50_000 } },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]
        return new Response(sse(rows), { headers: { 'content-type': 'text/event-stream' } })
      }
      const rows = [
        { choices: [{ delta: { content: '被截断的不完整摘要' }, finish_reason: null }] },
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 128 } },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ]
      return new Response(sse(rows), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const h = fixture(`http://127.0.0.1:${provider.port}/v1`)
  try {
    const summarize = makeSummarizer({ profile: () => h.profile })
    const fullPrompt =
      '请处理 [message:ms_0mx1234567890abcdef]、[message:ms_0mx1234567890abcdeg] 与 [action:rn_0mx1234567890abcdef:st_0mx1234567890abcdef] 的记录。'
    const okText = await summarize(fullPrompt, 500, h.trace)
    expect(okText).toBe('已完成处理 [message:ms_0mx1234567890abcdef]。')
    const truncated = await summarize(fullPrompt, 128, h.trace)
    expect(truncated).toBeNull()

    const expectedTokens = estimateText(okText!, buildAdapter(h.profile).spec.density)
    const stored = h.store.db
      .query<
        {
          turn_index: number
          provider_output_tokens: number | null
          summary_text_tokens: number | null
        },
        [string]
      >(
        'SELECT turn_index, provider_output_tokens, summary_text_tokens FROM provider_requests WHERE run_id = ? ORDER BY turn_index',
      )
      .all(h.run.id)
    expect(stored).toEqual([
      { turn_index: 0, provider_output_tokens: 50_000, summary_text_tokens: expectedTokens },
      { turn_index: 1, provider_output_tokens: 128, summary_text_tokens: null },
    ])
    expect(summaryOutputPercentile(h.store, h.ws.id, 0.95)).toBe(expectedTokens)
  } finally {
    h.store.close()
    await provider.stop(true)
  }
})
