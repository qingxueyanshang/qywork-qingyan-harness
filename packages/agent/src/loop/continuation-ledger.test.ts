/** 覆盖 Responses 客户端视频续接经 attempt.ts 写入的逐请求账、分档计价和最终占用锚点。 */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAdapter, CLOUD_REQUEST_ID_HEADER } from '@qywork/ai'
import {
  type AgentEvent,
  CLOUD_PROVIDER,
  REQUEST_GROUP_HEADER,
  REQUEST_PROGRESS_HEADER,
} from '@qywork/core'
import {
  createConversation,
  createRun,
  latestAnchoredProviderRequest,
  listProviderRequests,
  markProviderRequestContent,
  markProviderRequestFirstEvent,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  recordProviderRequestDiagnostic,
  Store,
  settleProviderRequest,
  upsertWorkspace,
} from '@qywork/store'
import { AgentLoop } from '../index.ts'
import { mp4Bytes } from '../mp4.test-helper.ts'
import { ToolRegistry } from '../registry.ts'
import { videoMetaOf } from '../video-meta.ts'
import { baseCtx, noopPersistence } from './fixtures.test-helper.ts'

async function runVideo(failure?: 'http' | 'reader', provider: string = CLOUD_PROVIDER) {
  const dir = await mkdtemp(join(tmpdir(), 'qy-video-ledger-'))
  const path = join(dir, '样片.mp4')
  await writeFile(path, mp4Bytes(10, 640, 480))
  const model = 'gpt-6.3-astra'
  const store = new Store({ path: ':memory:' })
  const workspaceId = upsertWorkspace(store, dir, 'video').id
  const conversationId = createConversation(store, { workspaceId, provider, model }).id
  const runId = createRun(store, {
    workspaceId,
    conversationId,
    provider,
    model,
    clientRequestId: 'video-ledger',
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  }).id
  const requests: string[] = []
  const ids: (string | null)[][] = []
  const batches: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      ids.push([req.headers.get(REQUEST_PROGRESS_HEADER), req.headers.get(REQUEST_GROUP_HEADER)])
      const raw = await req.text()
      const n = requests.push(raw)
      const headers = { [CLOUD_REQUEST_ID_HEADER]: `rq_${n}`, 'content-type': 'text/event-stream' }
      if (failure === 'http' && n === 3) {
        return new Response('{"error":{"message":"Payment required"}}', { status: 402, headers })
      }
      const user = JSON.parse(raw).input.find((item: { role?: string }) => item.role === 'user')
      const video_id = user.content.find(
        (part: { type: string }) => part.type === 'input_video_reference',
      )?.video_id
      const call = { id: `item_${n}`, call_id: `call_${n}`, execution: 'client', video_id }
      const output =
        n === 1
          ? [{ ...call, type: 'video_metadata_call' }]
          : n === 2
            ? [
                {
                  ...call,
                  type: 'video_read_call',
                  status: 'completed',
                  modalities: ['frames'],
                  start_seconds: 0,
                  end_seconds: 1,
                  frames: { fps: 1 },
                },
              ]
            : []
      const usage = { input_tokens: [180000, 272000, 272001][n - 1], output_tokens: n }
      const events = [
        n < 3
          ? { type: 'response.reasoning_summary_text.delta', delta: `分析 ${n}` }
          : { type: 'response.output_text.delta', delta: '完成' },
        { type: 'response.completed', response: { status: 'completed', output, usage } },
      ]
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers })
    },
  })
  try {
    const adapter = buildAdapter({
      kind: 'openai_responses',
      model,
      apiKey: '',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      async videoReader(_path, call) {
        if (call.type === 'video_metadata_call') {
          return { width: 640, height: 480, duration_seconds: 10, source_fps: 25, has_audio: false }
        }
        if (failure === 'reader') throw new Error('解码失败')
        return { frames: [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,QUJD' }] }
      },
    })
    const loop = new AgentLoop({
      providerName: provider,
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: '视频理解',
      makeToolContext: baseCtx,
      persist: {
        ...noopPersistence(),
        openRequest: (input) => openProviderRequest(store, input).id,
        markRequestSent: (id) => markProviderRequestSent(store, id as never),
        markRequestHeaders: (id, at, cloud) =>
          markProviderRequestHeaders(store, id as never, at, cloud),
        markRequestFirstEvent: (id) => markProviderRequestFirstEvent(store, id as never),
        markRequestContent: (id, at, kind, visible) =>
          markProviderRequestContent(store, id as never, at, kind, visible),
        recordRequestDiagnostic: (id, d) => recordProviderRequestDiagnostic(store, id as never, d),
        settleRequest: (id, status, usage, code, reason, message, anchored) => {
          settleProviderRequest(store, id as never, status, usage, code, reason, message, anchored)
        },
        openThinkingStep: (_id, seq, batch) => {
          batches.push(batch)
          return `st_${seq}`
        },
        openTextStep: (_id, seq, batch) => {
          batches.push(batch)
          return `st_${seq}`
        },
      },
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      runId,
      compactPercent: 80,
      signal: new AbortController().signal,
      history: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '甲'.repeat(240000) },
            {
              type: 'video',
              source: { kind: 'path', path },
              mimeType: 'video/mp4',
              meta: videoMetaOf(path),
            },
          ],
        },
      ],
    }))
      events.push(ev)
    const rows = listProviderRequests(store, runId)
    if (provider === CLOUD_PROVIDER) {
      expect(ids).toEqual(rows.map((r) => [r.id, r.id]))
    } else expect(ids).toEqual(rows.map(() => [null, null]))
    const anchor = latestAnchoredProviderRequest(store, conversationId)
    const finished = events.find((ev) => ev.type === 'run.finished')
    if (provider === CLOUD_PROVIDER) {
      expect(finished?.usage.currency).toBe('CREDIT')
      expect(finished?.usage.turns.map((t) => [t.cloudAttemptId, t.costUsd])).toEqual(
        rows.filter((r) => r.providerInputTokens !== null).map((r) => [r.id, null]),
      )
      expect(finished?.usage.cost).toBe(0)
    }
    return { requests, rows, events, finished, anchor, batches }
  } finally {
    await server.stop(true)
    store.close()
  }
}

test('三次 HTTP 各自保留请求号、前缀、用量和结算归属，只有最终回执成为锚点', async () => {
  const { requests, rows, events, finished, anchor, batches } = await runVideo()
  expect(finished?.status).toBe('done')
  expect(requests).toHaveLength(3)
  expect(
    rows.map((r) => [
      r.turnIndex,
      r.retryIndex,
      r.cloudRequestId,
      r.status,
      r.providerInputTokens,
      r.providerOutputTokens,
    ]),
  ).toEqual([
    [0, 0, 'rq_1', 'received', 180000, 1],
    [1, 0, 'rq_2', 'received', 272000, 2],
    [2, 0, 'rq_3', 'received', 272001, 3],
  ])
  expect(batches).toEqual(rows.map((r) => r.id))
  const tools = events.filter((e) => e.type === 'tool.started' || e.type === 'tool.finished')
  expect(tools.map((e) => [e.type, e.toolCallId])).toEqual([
    ['tool.started', 'call_1'],
    ['tool.finished', 'call_1'],
    ['tool.started', 'call_2'],
    ['tool.finished', 'call_2'],
  ])
  expect(tools[0]).toMatchObject({
    toolName: 'video_read',
    batchId: rows[0]!.id,
    action: { head: '文件读写', verb: '读取', object: '视频信息 样片.mp4', providerManaged: true },
  })
  expect(tools[2]).toMatchObject({
    batchId: rows[1]!.id,
    action: { object: '视频画面 样片.mp4 00:00–00:01' },
  })
  expect(tools[3]).toMatchObject({ status: 'success', outcome: { message: '1 帧画面' } })
  expect(JSON.stringify(tools)).not.toMatch(/base64|image_url|audio_url|qy-video-ledger/)
  expect(events.indexOf(tools[1]!)).toBeLessThan(
    events.findIndex((e) => e.type === 'run.request' && e.requestId === rows[1]!.id),
  )
  expect(
    events.filter((ev) => ev.type === 'run.request').map((e) => [e.requestId, e.phase, e.attempt]),
  ).toEqual(
    rows.flatMap((r) => [
      [r.id, 'sent', 0],
      [r.id, 'headers', 0],
    ]),
  )
  for (const [idx, row] of rows.entries()) {
    expect(row.firstEventAt).not.toBeNull()
    expect(row.firstContentAt).not.toBeNull()
    expect(row.diagnostic?.prefix?.comparison.previousRequestId).toBe(rows[idx - 1]?.id ?? null)
    if (idx === 0) continue
    expect(row.payloadHash).toBe(createHash('sha256').update(requests[idx]!).digest('hex'))
    expect(row.requestBytes).toBe(Buffer.byteLength(requests[idx]!))
  }
  expect(anchor?.id).toBe(rows[2]?.id)
  expect(events.findLast((e) => e.type === 'context')).toMatchObject({
    tokens: 272004,
    source: 'actual',
  })
})

test('第三次 HTTP 被拒绝时只在第三行记录错误，不沿用前一笔用量', async () => {
  const { rows, finished, anchor } = await runVideo('http')
  expect(finished?.status).toBe('failed')
  expect(rows.map((r) => [r.status, r.cloudRequestId, r.providerInputTokens])).toEqual([
    ['received', 'rq_1', 180000],
    ['received', 'rq_2', 272000],
    ['rejected', 'rq_3', null],
  ])
  expect(rows[2]?.firstEventAt).toBeNull()
  expect(rows[2]?.diagnostic?.providerEvents).toBe(0)
  expect(anchor).toBeNull()
})

test('解码失败时已返回的用量只计一次，不生成未发送的续接行', async () => {
  const { rows, finished, events } = await runVideo('reader')
  expect(finished?.status).toBe('failed')
  expect(rows.map((r) => r.status)).toEqual(['received', 'received'])
  expect(events.filter((e) => e.type === 'tool.finished').map((e) => e.status)).toEqual([
    'success',
    'failure',
  ])
  expect(rows.map((r) => r.providerInputTokens)).toEqual([180000, 272000])
})

test('自接接口按每笔用量独立分档，拒绝和解码失败保留已产生的费用', async () => {
  const { finished } = await runVideo(undefined, 'test')
  expect(finished?.usage.turns.map((t) => [t.turnIndex, t.input, t.costUsd])).toEqual([
    [0, 180000, 1.44004],
    [1, 272000, 2.17608],
    [2, 272001, 4.352196],
  ])
  expect(finished?.usage.cost).toBe(7.968316)
  for (const failure of ['http', 'reader'] as const) {
    expect((await runVideo(failure, 'test')).finished?.usage.cost).toBe(3.61612)
  }
})
