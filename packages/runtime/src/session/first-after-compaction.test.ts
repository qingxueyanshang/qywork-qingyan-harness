/** 覆盖 Session 重建时从主请求账恢复压后首笔限制，以及无用量、迟报与实报的计量基准。 */
import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lookupModel } from '@qywork/ai'
import type { AgentEvent } from '@qywork/core'
import {
  appendStep,
  ContentStore,
  createConversation,
  createRun,
  getConversation,
  latestAnchoredProviderRequest,
  latestSentProviderRequest,
  listProviderRequests,
  Store,
  setCompactionManifest,
  upsertWorkspace,
} from '@qywork/store'
import { Session } from '../session.ts'

const model = 'gpt-5'
const kind = 'openai_responses'
const spec = lookupModel(model, kind)
const large = '文'.repeat(60_000)

type Reply = 'missing' | 'deferred' | 'actual' | 'reject' | 'abort'

async function fixture() {
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'compacted-turn-'))
  const workspace = upsertWorkspace(store, workspaceRoot, '压缩后续接')
  const cv = createConversation(store, { workspaceId: workspace.id, provider: 'p', model })
  let reply: Reply = 'missing'
  let posts = 0
  let controller: AbortController
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method === 'GET') {
        return Response.json({
          id: 'resp_tool',
          usage: {
            input_tokens: 105_000,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 99_000 },
          },
        })
      }
      await req.text()
      posts++
      if (reply === 'reject')
        return Response.json({ error: { message: 'invalid' } }, { status: 400 })
      if (reply === 'abort') controller.abort()
      const tool = reply === 'deferred'
      const response = {
        id: tool ? 'resp_tool' : `resp_${posts}`,
        status: 'completed',
        output: tool
          ? [{ type: 'function_call', call_id: 'call_a', name: 'list_dir', arguments: '{}' }]
          : [],
        ...(tool || reply === 'actual'
          ? { usage: { input_tokens: 105_000, output_tokens: 10, estimated: tool } }
          : {}),
      }
      if (tool) reply = 'missing'
      const events = [
        ...(tool ? [] : [{ type: 'response.output_text.delta', delta: '完成' }]),
        { type: 'response.completed', response },
      ]
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream', 'x-usage-lookup': 'responses-v1' },
      })
    },
  })
  const last = () => latestSentProviderRequest(store, cv.id)
  function compact(reasonCode?: string) {
    const sent = last()
    const revision = (getConversation(store, cv.id)!.compactionManifest?.revision ?? 0) + 1
    if (reasonCode) {
      const run = createRun(store, {
        conversationId: cv.id,
        workspaceId: workspace.id,
        provider: 'p',
        model,
        clientRequestId: 'idle',
        userMessageId: null,
        messageIdUpperBound: null,
        contextSnapshot: [],
      })
      appendStep(store, {
        runId: run.id,
        seq: 1,
        kind: 'compaction',
        payload: {
          kind: 'compaction',
          phase: 'done',
          manifestRevision: revision,
          compactedMessages: 1,
          summarized: false,
          reasonCode,
        },
      })
    }
    setCompactionManifest(store, cv.id, {
      revision,
      createdAt: sent?.sentAt ?? Date.now(),
      summaries: [],
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      contextAfter: {
        basedOnProviderRequestId: sent?.id ?? null,
        model,
        measured: 100_000,
        total: 105_000,
      },
    })
  }
  compact()
  async function ask(text: string, mode: Reply) {
    reply = mode
    controller = new AbortController()
    const session = new Session({
      store,
      content,
      workspaceRoot,
      config: {
        active: { provider: 'p', model },
        compactPercent: { large: 80 },
        providers: {
          p: {
            kind,
            apiKey: 'fixture',
            baseUrl: `${server.url.origin}/v1`,
            models: { [model]: {} },
          },
        },
      },
      signal: controller.signal,
      allowedTools: ['list_dir'],
    })
    const events: AgentEvent[] = []
    const before = posts
    try {
      for await (const event of session.ask(text, cv.id)) events.push(event)
      const end = events.find((e) => e.type === 'run.finished')!
      return {
        posts: posts - before,
        status: end.status,
        rows: listProviderRequests(store, end.runId),
        reading: events.find((e) => e.type === 'context'),
        errors: events.filter((e) => e.type === 'run.error').map((e) => e.message),
        compacted: events.some((e) => e.type === 'compaction'),
      }
    } finally {
      await session.dispose()
    }
  }
  return {
    ask,
    compact,
    anchor: () => latestAnchoredProviderRequest(store, cv.id),
    async close() {
      await server.stop(true)
      store.close()
      content.close()
    },
  }
}

test('闲时摘要失败后的收纳保留估算，跨轮被拒再继续时不重复补做摘要', async () => {
  const f = await fixture()
  try {
    f.compact('summary_error')
    const rejected = await f.ask('文'.repeat(155_000), 'reject')
    expect(rejected.compacted).toBe(false)
    expect(rejected.rows[0]?.purpose).toBe('turn')
    expect(rejected.rows[0]?.status).toBe('rejected')
    const next = await f.ask('继续', 'missing')
    expect(next.status).toBe('done')
    expect(next.compacted).toBe(false)
    expect(next.posts).toBe(1)
    const row = next.rows[0]!
    expect(row.occupancyTokens).toBeGreaterThan(150_000)
    expect(row.occupancyTokens).toBe(row.measuredInputTokens + 5000)
    f.compact()
    const complete = await f.ask('文'.repeat(155_000), 'missing')
    expect(complete.compacted).toBe(true)
  } finally {
    await f.close()
  }
})

for (const mode of ['missing', 'deferred', 'actual'] as const) {
  test(`重建 Session 后已完成的压后主请求不再受首笔限制：${mode}`, async () => {
    const f = await fixture()
    try {
      const first = await f.ask('文'.repeat(90_000), mode)
      expect(first.status).toBe('done')
      expect(first.rows[0]?.status).toBe('received')
      expect(first.rows[0]?.occupancyTokens).toBeLessThan(150_000)
      if (mode === 'deferred') {
        expect(first.rows).toHaveLength(2)
        expect(first.rows[0]?.providerCachedTokens).toBe(99_000)
      }
      if (mode === 'actual') expect(f.anchor()?.id).toBe(first.rows[0]!.id)
      else expect(f.anchor()).toBeNull()
      const next = await f.ask(large, 'missing')
      expect(next.errors).toEqual([])
      expect(next.compacted).toBe(false)
      expect(next.posts).toBe(1)
      expect(next.status).toBe('done')
      expect(next.reading?.source).toBe(mode === 'actual' ? 'projected' : 'estimated')
      const row = next.rows[0]!
      expect(row.occupancyTokens).toBeGreaterThan(150_000)
      expect(row.occupancyTokens).toBeLessThan(spec.contextWindow * 0.8)
      if (mode !== 'actual') expect(row.occupancyTokens).toBe(row.measuredInputTokens + 5000)
    } finally {
      await f.close()
    }
  })
}

for (const mode of ['first', 'reject', 'abort', 'recompact'] as const) {
  test(`重建 Session 后尚未完成的压后首笔仍受限制：${mode}`, async () => {
    const f = await fixture()
    try {
      if (mode === 'recompact') {
        expect((await f.ask('已送达', 'missing')).status).toBe('done')
        f.compact()
      } else if (mode !== 'first') {
        const failed = await f.ask('尝试发送', mode)
        expect(failed.rows[0]?.status).toBe(mode === 'abort' ? 'uncertain' : 'rejected')
      }
      const next = await f.ask('文'.repeat(155_000), 'missing')
      expect(next.compacted).toBe(true)
      expect(next.errors[0]).toContain('压后首个请求预计')
      expect(next.rows.filter((r) => r.purpose === 'turn')).toHaveLength(0)
    } finally {
      await f.close()
    }
  })
}

test('已完成主请求之后的被拒尝试不恢复首笔限制', async () => {
  const f = await fixture()
  try {
    expect((await f.ask('文'.repeat(90_000), 'missing')).status).toBe('done')
    expect((await f.ask('再试', 'reject')).rows[0]?.status).toBe('rejected')
    const next = await f.ask(large, 'missing')
    expect(next.errors).toEqual([])
    expect(next.compacted).toBe(false)
    expect(next.rows[0]?.occupancyTokens).toBeGreaterThan(150_000)
  } finally {
    await f.close()
  }
})
