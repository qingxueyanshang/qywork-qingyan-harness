/**
 * 接口拒绝图片输入后，只在本轮停止发送，同一会话下一轮恢复历史和新增图片。
 *
 * 覆盖范围：`agent/loop/attempt.ts` 的被拒分支、`agent/loop/index.ts` 的图片发送状态、
 * `session/turn/history.ts` 的历史恢复、`tools/files.ts` 读取图片时的直接返回、
 * `store/repos/steps.ts` 的记录写入与查询。经真实 `Session`、真实 `read_file`、真实 `Store` 与本地 HTTP 端点执行。
 *
 * 原始失败形状：`read_file` 读取图片成功，携带图片的下一次请求被 400 拒绝，本轮失败；
 * 图片留在之后的每次请求中，继续执行时再次被拒。被拒后先原样重发一次，连续两次被拒才移除图片。
 * 断言针对端点实际收到的请求体。
 */

import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import type { AgentEvent, Attachment, ConversationId } from '@qywork/core'
import { ContentStore, listProviderRequests, listRuns, listSteps, Store } from '@qywork/store'
import type { QyConfig } from './config.ts'
import { Session } from './session.ts'

const blobs = new ContentStore(':memory:')

/** 1×1 的 PNG：在缩放上限以内，`read_file` 按原样编码。 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** 第三方接口的后付费合约只包含文本时返回的正文，取自 2026-10-13 的失败记录。 */
const CONTRACT_REJECTION = {
  code: 'POSTPAID_REQUEST_NOT_INCLUDED',
  message: 'This contract currently includes text input and output only',
}

function sse(events: unknown[]): Response {
  return new Response(
    `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const USAGE = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }

function toolCall(id: string, path = 'shot.png'): Response {
  return sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ path }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    USAGE,
  ])
}

function text(content: string): Response {
  return sse([
    { choices: [{ delta: { content }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    USAGE,
  ])
}

/** Gemini 协议的一次 `read_file` 调用。 */
function geminiToolCall(): Response {
  return sse([
    {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'read_file', args: { path: 'shot.png' } } }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
    },
  ])
}

/** 被测接口的协议、Base URL 路径与型号。 */
interface Relay {
  kind: 'openai_chat_completions' | 'gemini_generate_content'
  path: string
  model: string
}

const OPENAI: Relay = { kind: 'openai_chat_completions', path: '/v1', model: 'claude-opus-5-5' }
const GEMINI: Relay = { kind: 'gemini_generate_content', path: '/v1beta', model: 'gemini-4-carbon' }

/**
 * 经真实 `Session` 执行的夹具。端点对每个请求调用 `respond`，参数是请求体原文；
 * 每次 `ask` 前新建 `Session`，状态只能从同一个 `Store` 中的会话记录推导。`relay` 默认为 OpenAI 兼容协议。
 */
async function harness(respond: (body: string) => Response, relay: Relay = OPENAI) {
  const bodies: string[] = []
  const provider = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.text()
      bodies.push(body)
      return respond(body)
    },
  })
  const store = new Store({ path: ':memory:' })
  const config: QyConfig = {
    active: { provider: 'relay', model: relay.model },
    providers: {
      relay: {
        kind: relay.kind,
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${provider.port}${relay.path}`,
        models: { [relay.model]: {} },
      },
    },
  }
  const workspaceRoot = await mkdtemp(
    join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'image-rejection-'),
  )
  await writeFile(join(workspaceRoot, 'shot.png'), PNG_1X1)
  await writeFile(join(workspaceRoot, 'book.txt'), '章节文字'.repeat(500))
  let conversationId: ConversationId | undefined
  const sessions: Session[] = []
  const ask = async (prompt: string, attachments?: Attachment[]) => {
    const session = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot,
      signal: new AbortController().signal,
      allowedTools: ['read_file'],
    })
    sessions.push(session)
    const events: AgentEvent[] = []
    for await (const ev of session.ask(
      prompt,
      conversationId,
      attachments ? { attachments } : undefined,
    )) {
      events.push(ev)
      if (ev.type === 'run.started') conversationId = ev.conversationId as ConversationId
    }
    return events
  }
  const runs = () => listRuns(store, conversationId!)
  const close = async () => {
    await Promise.all(sessions.map((session) => session.dispose()))
    store.close()
    await provider.stop(true)
  }
  return { bodies, store, ask, runs, close, workspaceRoot }
}

function expectNoImageRejection(h: Awaited<ReturnType<typeof harness>>) {
  const steps = listSteps(h.store, h.runs()[0]!.id)
  expect(steps.some((s) => s.payload?.kind === 'user' && s.payload.imagesRejected)).toBe(false)
}

function finished(events: AgentEvent[]) {
  return events.find(
    (e): e is Extract<AgentEvent, { type: 'run.finished' }> => e.type === 'run.finished',
  )
}

/** 两种协议的图像块：OpenAI 兼容协议为 `image_url`，Gemini 为 `inlineData`。 */
const hasImage = (body: string) => body.includes('"image_url"') || body.includes('"inlineData"')

test('接口拒绝图片后仅本轮停止发送，旧会话的下一轮恢复历史图片、附件和工具读取', async () => {
  let reject = true
  /*
   * 端点：请求体含图像块即返回 400；其余请求依次取出脚本中的下一项。
   * 被拒的请求不消耗脚本，因此脚本只描述模型的正常回复。
   */
  const script: (() => Response)[] = [
    () => toolCall('call_1'),
    () => toolCall('same_run'),
    () => text('图片无法查看。'),
    () => toolCall('call_2'),
    () => text('完成'),
  ]
  const h = await harness((body) => {
    if (reject && hasImage(body)) return Response.json(CONTRACT_REJECTION, { status: 400 })
    return (script.shift() ?? (() => text('完成')))()
  })
  try {
    // 第一轮：读取图片 → 携带图片的请求被拒 → 原样重发再次被拒 → 移除图片后重发 → 本轮完成。
    const firstEvents = await h.ask('看图')
    expect(firstEvents.filter((e) => e.type === 'run.error')).toEqual([])
    expect(finished(firstEvents)?.status).toBe('done')
    expect(h.bodies.map(hasImage)).toEqual([false, true, true, false, false])
    expect(h.bodies[3]).toContain('本轮含图请求被拒绝，此图片未发送')
    expect(h.bodies[4]).toContain('shot.png 未读取。下一轮可重新读取。')
    expect(h.bodies[3]).not.toContain(CONTRACT_REJECTION.message)

    const firstRun = h.runs()[0]!
    const rows = listProviderRequests(h.store, firstRun.id).filter((r) => r.purpose === 'turn')
    expect(rows.map((r) => r.status)).toEqual([
      'received',
      'rejected',
      'rejected',
      'received',
      'received',
    ])
    expect(rows.map((r) => r.diagnostic?.retry?.decision)).toEqual([
      undefined,
      'media_recheck',
      'images_removed',
      undefined,
      undefined,
    ])

    // 未送达的那次读取：工具 step 带有标记，实时事件携带同一个 step id。
    const readStep = listSteps(h.store, firstRun.id).find((s) => s.toolCallId === 'call_1')!
    expect(readStep.status).toBe('success')
    expect(readStep.payload).toMatchObject({ kind: 'tool_result', imagesUndelivered: true })
    expect(firstEvents.filter((e) => e.type === 'tool.images_undelivered')).toHaveLength(1)

    const notice = listSteps(h.store, firstRun.id).find(
      (s) => s.payload?.kind === 'user' && s.payload.imagesRejected,
    )
    if (!notice?.content) throw new Error('缺少图片拒绝通知')
    expect(notice.content).toContain('下一轮可重新读取')
    expect(firstEvents).toContainEqual({
      type: 'tool.images_undelivered',
      runId: firstRun.id,
      noticeId: notice.id,
      message: notice.content,
      stepIds: [readStep.id],
    })
    const previous = '本会话此后发往该接口的请求不携带图片。'
    h.store.db.query('UPDATE steps SET content = ? WHERE id = ?').run(previous, notice.id)
    reject = false
    const secondEvents = await h.ask('再看一次', [
      {
        type: 'image',
        name: 'shot.png',
        path: 'shot.png',
        mime: 'image/png',
        size: PNG_1X1.length,
      },
    ])
    expect(finished(secondEvents)?.status).toBe('done')
    expect(h.bodies.slice(5).map(hasImage)).toEqual([true, true])
    expect(h.bodies[5]).not.toContain(previous)
    expect(h.bodies[5]!.split(PNG_1X1.toString('base64'))).toHaveLength(3)
    // 同一图片已随历史发送，再读时复用该次记录。
    expect(h.bodies[6]).toContain('same_as')
    expect(h.bodies[6]!.split(PNG_1X1.toString('base64'))).toHaveLength(3)
    const secondRun = h.runs()[1]!
    const reread = listSteps(h.store, secondRun.id).find((s) => s.toolCallId === 'call_2')!
    expect(reread.status).toBe('success')
    expect(reread.payload).not.toHaveProperty('imagesUndelivered')
    expect(listProviderRequests(h.store, secondRun.id).every((r) => r.status === 'received')).toBe(
      true,
    )
  } finally {
    await h.close()
  }
}, 20_000)

/** 失败路径的终态：移除图片后重发仍被拒，说明原因不在图片，本轮按不可重发的错误结束，只重发一次。 */
test('移除图片后重发仍被拒时本轮结束并显示接口原文', async () => {
  let first = true
  const h = await harness(() => {
    if (first) {
      first = false
      return toolCall('call_1')
    }
    return Response.json(CONTRACT_REJECTION, { status: 400 })
  })
  try {
    const events = await h.ask('看图')
    expect(finished(events)?.status).toBe('failed')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([
      {
        type: 'run.error',
        runId: h.runs()[0]!.id,
        code: 'invalid_request',
        message: `HTTP 400 请求无效：${CONTRACT_REJECTION.message}`,
      },
    ])
    expect(h.bodies.map(hasImage)).toEqual([false, true, true, false])
    const decisions = listProviderRequests(h.store, h.runs()[0]!.id)
      .filter((r) => r.status === 'rejected')
      .map((r) => r.diagnostic?.retry?.decision)
    expect(decisions).toEqual(['media_recheck', 'images_removed', 'not_retryable'])
    // 原因不在图片：执行事实与未送达标记都不写入，继续执行时照常发送图片。
    expect(events.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
    expectNoImageRejection(h)
    const readStep = listSteps(h.store, h.runs()[0]!.id).find((s) => s.toolCallId === 'call_1')!
    expect(readStep.payload).not.toHaveProperty('imagesUndelivered')
  } finally {
    await h.close()
  }
}, 20_000)

/**
 * 原始失败形状（2026-11-26 用户会话诊断）：模型服务刷新凭据失败，以 400 拒绝一次带图片的请求，移除图片后的重发成功，
 * 「接口拒绝图片」写入会话，此后该会话不再向该模型发送图片。原样重发一次即成功时图片照常发送，不写入记录。
 */
test('服务刷新凭据失败按暂时故障原样重发，不移除图片、不写入媒体拒绝记录', async () => {
  let failures = 1
  const script: (() => Response)[] = [() => toolCall('call_1'), () => text('看到了。')]
  const h = await harness((body) => {
    if (hasImage(body) && failures > 0) {
      failures--
      return Response.json(
        { error: { type: 'invalid_request_error', message: 'OAuth refresh failed' } },
        { status: 400 },
      )
    }
    return (script.shift() ?? (() => text('完成')))()
  })
  try {
    const events = await h.ask('看图')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([])
    expect(finished(events)?.status).toBe('done')
    expect(h.bodies.map(hasImage)).toEqual([false, true, true])
    const rows = listProviderRequests(h.store, h.runs()[0]!.id).filter((r) => r.purpose === 'turn')
    expect(rows.map((r) => r.status)).toEqual(['received', 'rejected', 'received'])
    expect(rows[1]!.diagnostic?.retry?.decision).toBe('resend')
    expect(events.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
    expectNoImageRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)

test.each([
  [400, 'unknown provider for model sample-model'],
  [422, 'max_tokens must be a positive integer'],
  [400, 'video input is not supported'],
] as const)(
  '带图请求的非图片拒绝只发送一次：%i %s',
  async (status, message) => {
    let first = true
    const h = await harness(() => {
      if (first) {
        first = false
        return toolCall('call_1')
      }
      return Response.json({ error: { type: 'invalid_request_error', message } }, { status })
    })
    try {
      const events = await h.ask('看图')
      expect(finished(events)?.status).toBe('failed')
      expect(h.bodies.map(hasImage)).toEqual([false, true])
      const run = h.runs()[0]!
      expect(run.errorMessage).toContain(message)
      expect(listProviderRequests(h.store, run.id).at(-1)?.diagnostic?.retry?.decision).toBe(
        'not_retryable',
      )
      expect(events.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
      expectNoImageRejection(h)
    } finally {
      await h.close()
    }
  },
  20_000,
)

test('明确拒绝图片后复核返回其他错误，不移图重发', async () => {
  const script = [
    () => toolCall('call_1'),
    () => Response.json({ error: { message: 'invalid image_url' } }, { status: 422 }),
    () =>
      Response.json({ error: { message: 'unknown provider for model sample' } }, { status: 400 }),
  ]
  const h = await harness(() => script.shift()?.() ?? text('结束'))
  try {
    const events = await h.ask('看图')
    expect(finished(events)?.status).toBe('failed')
    expect(h.bodies.map(hasImage)).toEqual([false, true, true])
    expect(events.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
  } finally {
    await h.close()
  }
}, 20_000)

test('只有附件时拒绝提示也能送达，下一轮若仍拒绝则再次复核', async () => {
  const h = await harness((body) =>
    hasImage(body) ? Response.json(CONTRACT_REJECTION, { status: 400 }) : text('无法看图'),
  )
  try {
    const attachment: Attachment = {
      name: 'shot.png',
      path: 'shot.png',
      type: 'image',
      mime: 'image/png',
      size: PNG_1X1.length,
    }
    for (const prompt of ['核对', '重看']) {
      const events = await h.ask(prompt, prompt === '核对' ? [attachment] : [])
      expect(events.filter((e) => e.type === 'tool.images_undelivered')).toMatchObject([
        { stepIds: [], message: expect.stringContaining('下一轮可重新读取') },
      ])
    }
    expect(h.bodies.map(hasImage)).toEqual([true, true, false, true, true, false])
  } finally {
    await h.close()
  }
}, 20_000)

test('截断图片与正常图片混合时只跳过损坏项，工具读取报错，原路径修复后可用', async () => {
  const script = [
    () => toolCall('damaged', 'stage.png'),
    () => toolCall('normal'),
    () => text('完成'),
  ]
  const h = await harness(() => script.shift()?.() ?? text('完成'))
  try {
    const bad = PNG_1X1.subarray(0, 45)
    const path = join(h.workspaceRoot, 'stage.png')
    await writeFile(path, bad)
    const events = await h.ask('比较附件', [
      { name: 'stage.png', path: 'stage.png', size: bad.length, type: 'image', mime: 'image/png' },
      {
        name: 'shot.png',
        path: 'shot.png',
        size: PNG_1X1.length,
        type: 'image',
        mime: 'image/png',
      },
    ])
    expect(finished(events)?.status).toBe('done')
    expect(h.bodies.map(hasImage)).toEqual([true, true, true])
    expect(h.bodies[0]).toContain('stage.png，图片不完整或无法解码，未发送')
    expect(h.bodies[0]).not.toContain('invalidImages')
    expect(events.filter((e) => e.type === 'tool.images_undelivered')).toMatchObject([
      { stepIds: [], message: '图片无法读取，未发送：stage.png' },
    ])
    expect(h.bodies[0]!.split(PNG_1X1.toString('base64'))).toHaveLength(2)
    expect(h.bodies[2]!.split(PNG_1X1.toString('base64'))).toHaveLength(3)
    const steps = listSteps(h.store, h.runs()[0]!.id)
    expect(steps.find((s) => s.toolCallId === 'damaged')?.payload).toMatchObject({
      outcome: { status: 'failure', errorKind: 'invalid_image' },
    })
    expect(steps.find((s) => s.toolCallId === 'normal')?.status).toBe('success')
    expectNoImageRejection(h)
    await writeFile(path, PNG_1X1)
    const next = await h.ask('继续')
    expect(next.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
    expect(h.bodies[3]!.split(PNG_1X1.toString('base64'))).toHaveLength(4)
  } finally {
    await h.close()
  }
}, 20_000)

test('新会话实例的首笔请求沿用同一会话上次被接受的图片压缩级别', async () => {
  let n = 0
  const h = await harness(() => {
    if (n++ === 0) return new Response('too large', { status: 413 })
    return text('完成')
  })
  try {
    // 无压缩存储的 64 × 64 RGB 图片，转为 JPEG 后体积更小。
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data])
      const out = Buffer.alloc(body.length + 8)
      out.writeUInt32BE(data.length)
      body.copy(out, 4)
      out.writeUInt32BE(Bun.hash.crc32(body) >>> 0, body.length + 4)
      return out
    }
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.from('00000040000000400802000000', 'hex')),
      chunk('IDAT', deflateSync(Buffer.alloc(64 * (1 + 64 * 3)), { level: 0 })),
      chunk('IEND', Buffer.alloc(0)),
    ])
    await writeFile(join(h.workspaceRoot, 'shot.png'), png)
    const events = await h.ask('检查图片', [
      {
        name: 'shot.png',
        path: 'shot.png',
        type: 'image',
        size: png.length,
        mime: 'image/png',
      },
    ])
    expect(finished(events)?.status).toBe('done')
    expect(finished(await h.ask('继续'))?.status).toBe('done')
    const rows = h.runs().map((run) => listProviderRequests(h.store, run.id))
    expect(rows.map((requests) => requests.map((r) => r.configuration?.mediaRecovery))).toEqual([
      [undefined, { level: 'recompress' }],
      [{ level: 'recompress' }],
    ])
    expect(h.bodies.map(hasImage)).toEqual([true, true, true])
    expect(h.bodies[0]).toContain(png.toString('base64'))
    expect(h.bodies[1]).toContain('data:image/jpeg;base64,')
    expect(h.bodies[1]!.length).toBeLessThan(h.bodies[0]!.length)
  } finally {
    await h.close()
  }
}, 20_000)

test('不能缩小的附件超限时明确失败，下一轮仍发送原附件', async () => {
  let n = 0
  const h = await harness(() => {
    if (n++ === 0)
      return Response.json({ error: { message: 'request too large' } }, { status: 413 })
    return text('完成')
  })
  try {
    const events = await h.ask('请按原要求检查', [
      {
        name: 'shot.png',
        path: 'shot.png',
        type: 'image',
        size: PNG_1X1.length,
        mime: 'image/png',
      },
    ])
    expect(finished(events)?.status).toBe('failed')
    expect(h.runs()[0]!.errorMessage).toContain('413')
    expect(h.bodies.map(hasImage)).toEqual([true])
    expect(finished(await h.ask('继续'))?.status).toBe('done')
    expect(h.bodies[1]).toContain('请按原要求检查')
    expect(h.bodies[1]?.split(PNG_1X1.toString('base64'))).toHaveLength(2)
    expect(events.filter((e) => e.type === 'compaction' && e.phase !== 'started')).toHaveLength(1)
  } finally {
    await h.close()
  }
}, 20_000)

test('读取文本超限后返回读取范围指引，保留用户指令和工具调用', async () => {
  const h = await harness((body) => {
    if (body.includes('交接摘要') || body.includes('章节文字'))
      return new Response('too large', { status: 413 })
    if (!body.includes('book.txt')) return toolCall('read_book', 'book.txt')
    return text('完成')
  })
  try {
    const events = await h.ask('请检查章节')
    expect(finished(events)?.status).toBe('done')
    expect(h.bodies.some((body) => body.includes('章节文字'))).toBe(true)
    const last = h.bodies.at(-1)!
    expect(last).toContain('请检查章节')
    expect(last).toContain('read_book')
    expect(last).toContain('缩小读取范围')
    expect(last).not.toContain('章节文字')
  } finally {
    await h.close()
  }
}, 20_000)

test('流内请求体超限与摘要失败后不移除图片，保留接口原文', async () => {
  const script = [
    () => toolCall('one'),
    () => sse([{ error: { code: 'request_too_large', message: 'image payload too large' } }]),
    () => Response.json({ error: { message: 'summary too large' } }, { status: 413 }),
  ]
  const h = await harness(() => script.shift()?.() ?? text('结束'))
  try {
    const events = await h.ask('检查')
    expect(finished(events)?.status).toBe('failed')
    expect(h.runs()[0]!.errorMessage).toContain('image payload too large')
    expect(h.bodies.map(hasImage)).toEqual([false, true, false])
    expect(h.bodies[2]).toContain('交接摘要')
    expect(h.bodies.join('')).not.toContain('delivery_error')
  } finally {
    await h.close()
  }
}, 20_000)

/** 精简后的请求仍被拒时停止，不原样重发，也不禁用图片。 */
test('带图片的请求被 413 拒绝时不按接口拒绝图片处理', async () => {
  let first = true
  const h = await harness(() => {
    if (first) {
      first = false
      return toolCall('call_1')
    }
    return new Response('<html>413 Request Entity Too Large</html>', { status: 413 })
  })
  try {
    const events = await h.ask('看图')
    expect(finished(events)?.status).toBe('failed')
    expect(h.bodies.map(hasImage)).toEqual([false, true, false])
    expect(h.bodies[2]).toContain('交接摘要')
    expect(h.runs()[0]!.errorMessage).toContain('413')
    const decisions = listProviderRequests(h.store, h.runs()[0]!.id)
      .filter((r) => r.status === 'rejected' && r.purpose === 'turn')
      .map((r) => r.diagnostic?.retry?.decision)
    expect(decisions).toEqual(['not_retryable'])
    expectNoImageRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)

/**
 * 原始失败形状（2026-12-06 会话记录）：Gemini 协议的接口以 400 报告提示词被内容安全策略拦截。归为参数错误时，
 * 带图片的请求被按接口拒绝图片原样重发、移除图片后再发，同一内容发送三次。
 * 拦截按拒绝结束：只发送一次，报错是接口原文，图片不移除、不写入记录。
 */
test('Gemini 协议以 400 报告提示词被拦截时按拒绝结束，带图片的请求只发送一次', async () => {
  const blocked =
    "A response attempt was blocked by content safety filters: The prompt could not be submitted. The prompt contains sensitive words that violate Google's Generative AI Prohibited Use policy. Try rephrasing the prompt."
  let first = true
  const h = await harness(() => {
    if (first) {
      first = false
      return geminiToolCall()
    }
    return Response.json(
      {
        error: { message: blocked, type: 'invalid_request', code: 'invalid_request', param: null },
      },
      { status: 400 },
    )
  }, GEMINI)
  try {
    const events = await h.ask('看图')
    const run = h.runs()[0]!
    expect(finished(events)?.status).toBe('failed')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([
      { type: 'run.error', runId: run.id, code: 'provider_unavailable', message: blocked },
    ])
    expect(h.bodies.map(hasImage)).toEqual([false, true])
    const rows = listProviderRequests(h.store, run.id).filter((r) => r.purpose === 'turn')
    expect(rows.map((r) => [r.status, r.finishReason])).toEqual([
      ['received', 'STOP'],
      ['received', 'prompt_blocked:HTTP_400'],
    ])
    expect(rows.some((r) => r.diagnostic?.retry)).toBe(false)
    expect(events.some((e) => e.type === 'tool.images_undelivered')).toBe(false)
    expectNoImageRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)
