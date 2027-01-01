/**
 * 覆盖范围：`loop/attempt.ts` 发出的 `run.request` / `run.retrying` 两条阶段事件的字段与顺序，
 * 内置接口的重发关联与 `provider_requests.last_content_at` 的推进判据（经由 `markRequestContent`）。
 * 故障端点来自 `@qywork/ai` 的 `providers/fault-server.test-helper.ts`。
 * `text-entry.test-helper.ts` 直接打包同一循环与文本传输，验证无 Node 环境的工具回执和请求标识。
 *
 * 使用真实的 `@qywork/store`：断言检查事件中的 requestId 与账本记录行是否一致，
 * 用替身无法验证。step 相关的钩子为空实现，不在本文件的范围内。
 */

import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { buildAdapter, DEFAULT_DENSITY, type WireMessage } from '@qywork/ai'
import { type FaultServer, startFaultServer } from '@qywork/ai/fault-server.test-helper'
import {
  type AgentEvent,
  CLOUD_PROVIDER,
  type ProviderRequest,
  REQUEST_INPUT_HEADER,
  REQUEST_PROGRESS_HEADER,
  type RunId,
} from '@qywork/core'
import {
  createConversation,
  createRun,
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
import { AgentLoop, type LoopPersistence, type ToolContextBase } from '../index.ts'
import { ToolRegistry } from '../registry.ts'
import type { textLoop } from './text-entry.test-helper.ts'

interface Ledger {
  runId: RunId
  persist: LoopPersistence
  /** 每次 `markRequestContent` 收到的观察时刻，按到达顺序。 */
  contentMarks: number[]
  rows(): ProviderRequest[]
  close(): void
}

function ledger(): Ledger {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/phase-ws', 'phase-ws')
  const cv = createConversation(store, { workspaceId: ws.id, provider: 'fault', model: 'm' })
  const run = createRun(store, {
    conversationId: cv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    clientRequestId: 'phase-ledger',
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const contentMarks: number[] = []
  let seq = 0
  const persist: LoopPersistence = {
    nextSeq: () => ++seq,
    markImagesUndelivered: () => [],
    landUserStep: () => 'st_user',
    openTextStep: () => 'st_text',
    openThinkingStep: () => 'st_thinking',
    failThinkingSteps: () => {},
    appendText: () => {},
    openToolStep: () => 'st_tool',
    markExecuting: () => {},
    settleTool: (_stepId, _status, outcome) => outcome,
    saveUsage: () => {},
    recordCompaction: () => {},
    openRequest: (input) => openProviderRequest(store, input).id,
    markRequestSent: (id) => markProviderRequestSent(store, id as never),
    markRequestHeaders: (id, at) => markProviderRequestHeaders(store, id as never, at),
    markRequestFirstEvent: (id) => markProviderRequestFirstEvent(store, id as never),
    markRequestContent: (id, at, kind, visible) => {
      contentMarks.push(at)
      markProviderRequestContent(store, id as never, at, kind, visible)
    },
    recordRequestDiagnostic: (id, diagnostic) =>
      recordProviderRequestDiagnostic(store, id as never, diagnostic),
    settleRequest: (id, status, usage, errorCode, finishReason, errorMessage) =>
      settleProviderRequest(
        store,
        id as never,
        status,
        usage,
        errorCode,
        finishReason,
        errorMessage,
      ),
  }
  return {
    runId: run.id,
    persist,
    contentMarks,
    rows: () => listProviderRequests(store, run.id),
    close: () => store.close(),
  }
}

function baseCtx(runId: string): ToolContextBase {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv',
    runId,
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: () => null,
    signal: new AbortController().signal,
    requestPermission: async () => ({ allowed: true }),
  }
}

async function runAgainst(
  led: Ledger,
  baseUrl: string,
  providerName = 'fault',
  history: WireMessage[] = [],
): Promise<AgentEvent[]> {
  const loop = new AgentLoop({
    providerName,
    adapter: buildAdapter({
      kind: 'openai_responses',
      baseUrl,
      model: 'deepseek-flash',
      apiKey: 'sk-fault',
    }),
    registry: new ToolRegistry(),
    systemPrompt: 'sys',
    makeToolContext: baseCtx,
    persist: led.persist,
    // 退避时长按夹具给出的 Retry-After 写入事件，但不实际等待：本文件断言的是字段，不是时长。
    sleep: async () => {},
  })
  const events: AgentEvent[] = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: led.runId,
    history,
    signal: new AbortController().signal,
  })) {
    events.push(ev)
  }
  return events
}

test('无 Bun 和 Node 的循环执行文本工具，并将回执与用户输入标识交给下一次请求', async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'text-entry.test-helper.ts')],
    target: 'browser',
    format: 'iife',
    plugins: [
      {
        name: 'host-boundary',
        setup(build) {
          build.onResolve({ filter: /^(node|bun):/ }, ({ path }) => {
            throw new Error(`引入了宿主模块 ${path}`)
          })
        },
      },
    ],
  })
  expect(built.outputs).toHaveLength(1)
  const scope = {
    TextEncoder,
    TextDecoder,
    crypto,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    structuredClone,
  }
  const make: typeof textLoop = runInNewContext(
    `${await built.outputs[0]!.text()}\n;globalThis.textLoop`,
    scope,
  )
  const led = ledger()
  try {
    const prompt = '统计这段文字 🔖'
    const ids: string[] = []
    const digests: string[] = []
    const input = `${prompt}：${crypto.randomUUID()}`
    const sha256 = (text: string) => Bun.CryptoHasher.hash('sha256', text, 'hex')
    let receipt: { tool_call_id: string; content: string } | undefined
    const loop = make(
      { makeToolContext: baseCtx, persist: led.persist, sha256 },
      async function* (body, headers) {
        ids.push(headers[REQUEST_PROGRESS_HEADER]!)
        digests.push(headers[REQUEST_INPUT_HEADER]!)
        expect(headers[REQUEST_INPUT_HEADER]).toBe(
          `${prompt.length}.0.${sha256(`${Bun.hash.wyhash(body)}:${prompt}`)}`,
        )
        const first = ids.length === 1
        if (!first) receipt = JSON.parse(body).messages.at(-1)
        const delta = first
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_text',
                  function: { name: 'measure_text', arguments: JSON.stringify({ text: input }) },
                },
              ],
            }
          : { content: '完成' }
        const chunk = {
          choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 12 },
        }
        yield { status: 200, headers: {} }
        yield {
          bytes: new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`),
        }
      },
    )
    const events: AgentEvent[] = []
    for await (const event of loop.run({
      runId: led.runId,
      signal: new AbortController().signal,
      compactPercent: 80,
      history: [{ role: 'user', content: prompt, _userText: prompt }],
    }))
      events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
    expect(receipt?.tool_call_id).toBe('call_text')
    expect(JSON.parse(receipt!.content).result.bytes).toBe(Buffer.byteLength(input))
    expect(new Set(digests).size).toBe(2)
    expect(ids).toEqual(led.rows().map((r) => r.id))
    expect(led.rows().map((r) => r.status)).toEqual(['received', 'received'])
  } finally {
    led.close()
  }
})

test('内置接口原样重发沿用首次请求号，进度关联号逐次对应本地请求行，不写入模型输入', async () => {
  const fault = startFaultServer('retry_after_then_ok')
  const led = ledger()
  try {
    await runAgainst(led, fault.openaiBaseUrl, CLOUD_PROVIDER)
    const rows = led.rows()
    expect(rows).toHaveLength(2)
    expect(fault.attempts).toEqual(rows.map((r) => r.id))
    expect(rows[0]!.id).not.toBe(rows[1]!.id)
    expect(fault.groups).toEqual([rows[0]!.id, rows[0]!.id])
    expect(fault.bodies[0]).toBe(fault.bodies[1])
    for (const row of rows) expect(fault.bodies.join('')).not.toContain(row.id)
  } finally {
    led.close()
    await fault.stop()
  }
})

test('同轮复核图片沿用首个请求号，移除图片后的请求另分一组', async () => {
  const fault = startFaultServer('inline_error')
  fault.inlineError = { type: 'invalid_request_error', message: 'Image input is not supported' }
  const led = ledger()
  try {
    await runAgainst(led, fault.openaiBaseUrl, CLOUD_PROVIDER, [
      {
        role: 'user',
        content: [
          { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'QUJD' } },
        ],
      },
    ])
    const rows = led.rows()
    expect(rows.map((r) => r.turnIndex)).toEqual([0, 0, 0])
    expect(fault.bodies[0]).toBe(fault.bodies[1])
    expect(fault.bodies[2]).not.toBe(fault.bodies[1])
    expect(fault.attempts).toEqual(rows.map((r) => r.id))
    expect(fault.groups).toEqual([rows[0]!.id, rows[0]!.id, rows[2]!.id])
  } finally {
    led.close()
    await fault.stop()
  }
})

test('工具结果在下一轮独立分组，连续重发及等待服务恢复均沿用该轮首个请求号', async () => {
  const fault = startFaultServer('tool_then_unavailable')
  const led = ledger()
  try {
    await runAgainst(led, fault.openaiBaseUrl, CLOUD_PROVIDER)
    const rows = led.rows()
    expect(rows.some((r) => r.diagnostic?.retry?.decision === 'recovery_wait')).toBe(true)
    expect(rows[1]!.turnIndex).not.toBe(rows[0]!.turnIndex)
    expect(fault.attempts).toEqual(rows.map((r) => r.id))
    expect(fault.groups).toEqual(rows.map((_, i) => (i === 0 ? rows[0]!.id : rows[1]!.id)))
  } finally {
    led.close()
    await fault.stop()
  }
})

test('退避重发的阶段事件：退避 → 发出 → 响应头 → 内容，次数与请求行一一对应', async () => {
  const fault: FaultServer = startFaultServer('retry_after_then_ok')
  fault.retryAfterSeconds = 60
  const led = ledger()
  try {
    const events = await runAgainst(led, fault.openaiBaseUrl)
    expect(fault.attempts).toEqual([null, null])
    expect(fault.groups).toEqual([null, null])
    const phases = events
      .filter(
        (e) => e.type === 'run.request' || e.type === 'run.retrying' || e.type === 'text.delta',
      )
      .map((e) =>
        e.type === 'run.request'
          ? `${e.phase}:${e.attempt}/${e.max}`
          : e.type === 'run.retrying'
            ? `backoff:${e.attempt}/${e.max}`
            : 'content',
      )
    /*
     * 被拒绝的请求没有 `headers` 阶段：非 2xx 响应由适配器直接抛错，不会产生
     * `response_started`。界面因此在退避之前停留在「正在请求…」。
     */
    expect(phases).toEqual(['sent:0/5', 'backoff:1/5', 'sent:1/5', 'headers:1/5', 'content'])

    const rows = led.rows()
    const sent = events.filter((e) => e.type === 'run.request' && e.phase === 'sent')
    expect(sent.map((e) => (e.type === 'run.request' ? e.requestId : ''))).toEqual(
      rows.map((r) => r.id),
    )

    const retrying = events.find((e) => e.type === 'run.retrying')
    expect(retrying?.type).toBe('run.retrying')
    if (retrying?.type !== 'run.retrying') throw new Error('缺少 run.retrying')
    // 上游返回 Retry-After 60 时，事件与诊断中记录该值，不记录本地退避基准。
    expect(retrying.backoffMs).toBe(60_000)
    expect(retrying.requestId).toBe(rows[0]!.id)
    expect(retrying.reason).toBe('HTTP 503 服务不可用：No available accounts')
    expect(retrying.reason).toBe(rows[0]!.diagnostic?.causes?.[0]?.message)
    expect(retrying.at).toBeGreaterThanOrEqual(rows[0]!.sentAt!)
    expect(rows[0]!.diagnostic?.retry).toMatchObject({
      decision: 'resend',
      attempt: 1,
      backoffMs: 60_000,
      at: retrying.at,
    })

    // 界面取得的内容时刻与账本对应列的值相同，因此刷新前后计算出的间隔一致。
    const delta = events.find((e) => e.type === 'text.delta')
    if (delta?.type !== 'text.delta') throw new Error('缺少 text.delta')
    expect(delta.at).toBe(rows[1]!.lastContentAt!)
    expect(rows[1]!.lastContentKind).toBe('text')
    expect(rows[1]!.lastVisibleAt).toBe(delta.at)
    // 被拒绝的请求行未收到任何内容，两个内容时刻列均为空。
    expect(rows[0]!.firstContentAt).toBeNull()
    expect(rows[0]!.lastContentAt).toBeNull()
  } finally {
    led.close()
    await fault.stop()
  }
}, 30_000)

test('未完成的工具参数只推进内容时刻，不计为可见正文', async () => {
  const fault: FaultServer = startFaultServer('truncated_tool_call')
  const led = ledger()
  try {
    const events = await runAgainst(led, fault.openaiBaseUrl)
    expect(events.some((e) => e.type === 'tool.generating')).toBe(true)
    const row = led.rows()[0]!
    expect(row.lastContentKind).toBe('tool_arguments')
    expect(row.lastContentAt).not.toBeNull()
    expect(row.lastVisibleAt).toBeNull()
  } finally {
    led.close()
    await fault.stop()
  }
}, 30_000)

test('保活行不推进内容时刻，首值记入 first_content_at、末值记入 last_content_at', async () => {
  const fault: FaultServer = startFaultServer('keepalive_then_ok')
  const led = ledger()
  try {
    await runAgainst(led, fault.openaiBaseUrl)
    const row = led.rows()[0]!
    expect(row.status).toBe('received')
    expect(led.contentMarks.length).toBeGreaterThan(0)
    expect(row.firstContentAt).toBe(led.contentMarks[0]!)
    expect(row.lastContentAt).toBe(led.contentMarks.at(-1)!)
    /*
     * 夹具先发送 5 行 `: ping`（每行间隔 80 ms），再发送正文。若保活行计为内容，
     * 首内容时刻会位于响应头之后的数十毫秒内，本断言随即失败。
     */
    expect(row.firstContentAt! - row.headersAt!).toBeGreaterThanOrEqual(300)
  } finally {
    led.close()
    await fault.stop()
  }
}, 30_000)
