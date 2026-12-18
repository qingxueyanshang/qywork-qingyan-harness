/**
 * 溢出恢复的完整链路：**假 provider 只构造响应，其余全部使用真实实现**。
 *
 * **单元测试不足的原因。** `agent/loop/compact.test.ts` 中的恢复测试使用假 adapter：它抛出的是测试内
 * 直接构造的 `ProviderError`，`capacity` 字段由手工填写。它**绕过了
 * 错误分类**，而分类是恢复的第一道判据，无法识别时恢复一次都不会触发。
 *
 * 实测（`scripts/overflow-recovery.ts`）发现 deepseek 超出窗口时不报错，而是静默截断，
 * 报错型路径在真实 provider 上无法触发。因此这里只把 provider 模拟为会报错的
 * 类型，其余全部使用真实实现：真实 HTTP、真实适配器、真实 `classifyProviderError`、
 * 真实 `RuntimeCompaction`、真实 loop。
 *
 * 不经由 WebSocket：该层负责订阅与鉴权，与恢复链路无关，加入后只会使失败
 * 无法区分来自哪一侧。
 *
 * **本测试的验证范围。** 验证真实 HTTP 容量拒绝到恢复终态的完整链路：provider 返回真实形状的
 * 容量拒绝 → 适配器抛出 → `classifyProviderError` 识别出 `context_overflow` 并带上 `capacity`
 * → loop 以其为凭证触发一次真实压缩：
 * 1. 可折叠历史经绝对压后尾部上限与保底投影预算完成摘要并缩小请求后，重发一次即成功；
 * 2. 无可折叠内容时压缩返回跳过、不重发，如实上报 `context_overflow`；
 * 3. 固定下限过大导致压缩后重发仍被容量拒绝时，不重复压缩或重复恢复，如实上报 `context_overflow`。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentLoop, ToolRegistry } from '@qywork/agent'
import { buildAdapter } from '@qywork/ai'
import type { AgentEvent, RunId } from '@qywork/core'
import { makeSummarizer, RuntimeCompaction } from '@qywork/runtime'
import {
  appendMessage,
  ContentStore,
  contentPathFor,
  createConversation,
  listMessages,
  Store,
  upsertWorkspace,
} from '@qywork/store'

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

/**
 * 容量拒绝的**真实形状**。
 *
 * 按 OpenAI 兼容端点的原始格式编写：HTTP 400 + `code: context_length_exceeded`，
 * 消息中带两个数值。这两处正是 `capacity.ts` 取证的位置：原生错误码决定 `matchSource`，
 * 消息中的数值提供 `reportedInputTokens`（用于校正锚点）。构造得与真实格式不一致时，
 * 本测试只能证明分类器能识别测试自己构造的错误。
 */
function capacityRejection(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message:
          "This model's maximum context length is 1000000 tokens. " +
          'However, your messages resulted in 1200000 tokens.',
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}

function textTurn(id: string, text: string, inputTokens = 20): Response {
  return new Response(
    sse([
      { type: 'response.created', response: { id } },
      { type: 'response.output_text.delta', delta: text },
      {
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          usage: {
            input_tokens: inputTokens,
            output_tokens: 8,
            input_tokens_details: { cached_tokens: 0 },
          },
        },
      },
    ]),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

let rejected = 0
let summaryCalls = 0
let rejectLimit = 1
let rejectBody = false
/**
 * 摘要请求按**请求体中是否含摘要提示词**识别，不按调用序号：压缩步骤的次序
 * 取决于 loop 内部顺序，按序号编写时顺序一旦改变，测试会在无提示的情况下检查另一个请求。
 */
const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    if (body.includes('交接摘要')) {
      summaryCalls++
      return textTurn('resp_sum', '## 用户要求\n- 先前的若干轮。\n## 下一步\n继续。')
    }
    if (rejected < rejectLimit) {
      rejected++
      if (rejectBody)
        return Response.json(
          { error: { code: 'request_too_large', message: 'request too large' } },
          { status: 413 },
        )
      return capacityRejection()
    }
    return textTurn('resp_ok', '压缩之后重发成功。', rejectBody ? 95_000 : 20)
  },
})

let dir = ''
let store: Store
let content: ContentStore

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-overflow-'))
  const dbPath = join(dir, 'overflow.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
})

async function runOverflowCase(opts: {
  messageCount: number
  rejectTimes: number
  systemPrompt?: string
  runId: string
  bodyOverflow?: boolean
}) {
  rejectBody = !!opts.bodyOverflow
  rejected = 0
  summaryCalls = 0
  rejectLimit = opts.rejectTimes

  const ws = upsertWorkspace(store, dir, 'overflow')
  const conv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'fake',
    model: 'deepseek-v4-flash',
    title: `溢出恢复-${opts.runId}`,
  })
  for (let i = 0; i < opts.messageCount; i++) {
    appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: `第 ${i} 轮：${'铺垫内容，占位用。'.repeat(400)}`,
    })
  }

  const profile = {
    kind: 'openai_responses' as const,
    apiKey: 'sk-fake',
    model: 'deepseek-v4-flash',
    baseUrl: `http://127.0.0.1:${provider.port}/v1`,
  }
  const adapter = buildAdapter(profile)

  const inner = new RuntimeCompaction({
    store,
    conversationId: conv.id,
    workspaceRoot: process.cwd(),
    messageIdUpperBound: null,
    summarize: makeSummarizer({
      profile: () => profile,
    }),
  })
  // 记录调用次数。断言「恢复被触发」只能依据该计数，不能依据摘要请求数：
  // 收纳段足够时压缩不调用模型。
  let compactionRuns = 0
  const compaction = {
    project: (m: Parameters<typeof inner.project>[0]) => inner.project(m),
    run: (input: Parameters<typeof inner.run>[0]) => {
      compactionRuns++
      return inner.run(input)
    },
  }

  const attempts: [number, number, string, number][] = []
  const loop = new AgentLoop({
    adapter,
    registry: new ToolRegistry(),
    systemPrompt: opts.systemPrompt ?? 'sys',
    persist: {
      nextSeq: () => 1,
      markImagesUndelivered: () => [],
      markRequestHeaders: () => {},
      markRequestFirstEvent: () => {},
      markRequestContent: () => {},
      recordRequestDiagnostic: () => {},
      openTextStep: () => 'st_1',
      openThinkingStep: () => 'st_1',
      landUserStep: () => 'st_user_1',
      failThinkingSteps: () => {},
      appendText: () => {},
      openToolStep: () => 'st_1',
      markExecuting: () => {},
      settleTool: (_stepId, _status, outcome) => outcome,
      saveUsage: () => {},
      recordCompaction: () => {},
      openRequest: (r) => {
        attempts.push([r.turnIndex, r.retryIndex, r.purpose, r.requestBytes])
        return `pr_${attempts.length}`
      },
      markRequestSent: () => {},
      settleRequest: () => {},
    },
    makeToolContext: () => ({
      workspaceRoot: dir,
      conversationId: conv.id,
      runId: opts.runId,
      model: 'deepseek-v4-flash',
      contextWindow: adapter.spec.contextWindow,
      density: adapter.spec.density,
      vision: adapter.spec.vision,
      state: new Map(),
      sink: null,
      port: () => null,
      signal: new AbortController().signal,
      emit: () => {},
      requestPermission: async () => ({ allowed: true }),
    }),
    compaction,
  })

  /*
   * history 必须**带有消息 id**，从账本中读取。
   *
   * 投影按单元键对齐（`_messageId`），传入没有 id 的历史时 `project()` 无法压缩任何
   * 条目、原样返回：压缩「成功」而请求未减少任何字节，恢复因此不重发。
   */
  const history = listMessages(store, conv.id, null).map((m) => ({
    role: m.role,
    content: m.content,
    _messageId: m.id,
  }))

  const events: AgentEvent[] = []
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: opts.runId as RunId,
    history,
    signal: new AbortController().signal,
  })) {
    events.push(ev)
  }
  return { events, compactionRuns, rejected, summaryCalls, attempts }
}

test('HTTP 413 在触发线下也使用原有历史摘要，主请求与摘要编号不冲突', async () => {
  const result = await runOverflowCase({
    messageCount: 40,
    rejectTimes: 1,
    runId: 'rn_bytes',
    bodyOverflow: true,
  })
  expect(result.compactionRuns).toBe(1)
  expect(result.summaryCalls).toBe(1)
  expect(result.events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
  expect(result.attempts.map(([turn, retry, purpose]) => [turn, retry, purpose])).toEqual([
    [0, 0, 'turn'],
    [1, 0, 'summary'],
    [2, 0, 'turn'],
  ])
  expect(result.attempts[2]![3]).toBeLessThan(result.attempts[0]![3])
}, 30_000)

/**
 * 存在可折叠历史时：容量拒绝 → 识别凭证 → 压缩一次并缩小请求 → 重发一次成功。
 *
 * 压后尾部上限与正常投递预留量分离，且超支时保底授予投影预算后，40 轮历史折叠前 39 轮、
 * 仅保留尚未查看的最后一轮，真实 HTTP 摘要与重发全链路恢复成功，不发生重复压缩。
 */
test('容量拒绝 → 识别凭证 → 压缩一次缩小请求 → 重发成功', async () => {
  const {
    events,
    compactionRuns,
    rejected: rej,
    summaryCalls: sums,
  } = await runOverflowCase({
    messageCount: 40,
    rejectTimes: 1,
    runId: 'rn_recover_ok',
  })

  expect(rej).toBe(1)
  expect(compactionRuns).toBe(1)
  expect(sums).toBe(1)
  const done = events.find((e) => e.type === 'compaction' && e.phase === 'done')
  expect(done?.type === 'compaction' && done.summarized).toBe(true)
  expect(events.some((e) => e.type === 'run.error')).toBe(false)
  const finished = events.find((e) => e.type === 'run.finished')
  expect(finished?.type === 'run.finished' && finished.status).toBe('done')
  const text = events
    .filter((e) => e.type === 'text.delta')
    .map((e) => e.delta)
    .join('')
  expect(text).toContain('压缩之后重发成功。')
}, 30_000)

/**
 * 无可折叠历史（仅一条尚未查看的消息）时：压缩跳过、不重发，如实以 `context_overflow` 收尾。
 */
test('容量拒绝 → 无可折叠内容时不重发，如实以 context_overflow 结束', async () => {
  const {
    events,
    compactionRuns,
    rejected: rej,
    summaryCalls: sums,
  } = await runOverflowCase({
    messageCount: 1,
    rejectTimes: 1,
    runId: 'rn_nothing_to_fold',
  })

  expect(rej).toBe(1)
  expect(compactionRuns).toBe(1)
  expect(sums).toBe(0)
  const skipped = events.find((e) => e.type === 'compaction' && e.phase === 'skipped')
  expect(skipped?.type === 'compaction' && skipped.reasonCode).toBe('nothing_to_fold')
  const err = events.find((e) => e.type === 'run.error')
  expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
}, 30_000)

/**
 * 服务端在可发送的首请求上再次拒绝时：只压缩一次、不进入重复压缩/恢复循环，
 * 如实上报 `context_overflow`。
 */
test('容量拒绝 → 压缩后重发仍超限时只恢复一次，以 context_overflow 结束', async () => {
  const {
    events,
    compactionRuns,
    rejected: rej,
    summaryCalls: sums,
  } = await runOverflowCase({
    messageCount: 40,
    rejectTimes: 10,
    systemPrompt: 'sys',
    runId: 'rn_persistent_overflow',
  })

  expect(compactionRuns).toBe(1)
  expect(sums).toBe(1)
  expect(rej).toBe(2)
  const err = events.find((e) => e.type === 'run.error')
  expect(err?.type === 'run.error' && err.code).toBe('context_overflow')
}, 30_000)
