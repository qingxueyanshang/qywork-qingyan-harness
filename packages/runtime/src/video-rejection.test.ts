/**
 * 原生视频的两项处理：发送前按模型规格的时长范围改为抽帧说明；接口仍拒绝时，本轮改为说明重发，
 * 同一会话的下一轮恢复按模型规格发送视频。
 *
 * 覆盖范围：`agent/loop/request.ts` 的 `runDensity` / `materialize` 对视频的处理、`agent/loop/attempt.ts`
 * 的被拒分支、`session/turn/history.ts` 的跨轮装配、`session/attachments.ts` 附件的视频块、`store/repos/steps.ts` 的记录写入与查询。
 * 经真实 `Session`、真实 `read_file`、真实 `Store` 与本地 HTTP 端点执行，断言针对端点实际收到的请求体。
 *
 * 原始失败形状：Qwen3.8 Flash 收到 0.5 秒的视频返回 400「The video file is too short」，整轮失败，
 * 视频留在之后的每次请求中，继续执行时再次被拒。
 */

import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide } from '@qywork/agent'
import type { AgentEvent, ConversationId } from '@qywork/core'
import { ContentStore, listProviderRequests, listRuns, listSteps, Store } from '@qywork/store'
import { OfficePort } from '@qywork/tools'
import type { QyConfig } from './config.ts'
import { Session } from './session.ts'

const blobs = new ContentStore(':memory:')

/** 百炼对过短视频返回的正文，取自 2026-10-27 的实测。 */
const TOO_SHORT = {
  error: {
    code: 'invalid_parameter_error',
    message:
      'The video modality input does not meet the requirements because: The video file is too short.',
  },
}

function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}

/** 只有索引的 mp4：`mvhd` 写入时长，`tkhd` 写入画面尺寸；时长与尺寸由 `videoMetaOf` 读出。 */
function mp4(seconds: number): Buffer {
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeInt32BE(0x10000, 40)
  tkhd.writeUInt32BE(640 * 65536, 76)
  tkhd.writeUInt32BE(360 * 65536, 80)
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000', 'latin1')),
    box('mdat', Buffer.alloc(4096)),
    box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd))),
  ])
}

function sse(events: unknown[]): Response {
  return new Response(
    `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const USAGE = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }

function toolCall(id: string): Response {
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
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'clip.mp4' }) },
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

/** 经真实 `Session` 执行；默认模型为接受原生视频的 qwen3.8-flash，视频以 base64 内联。 */
async function harness(
  respond: (body: string) => Response,
  seconds: number,
  protocol: { kind: 'openai_chat_completions' | 'openai_responses'; model: string } = {
    kind: 'openai_chat_completions',
    model: 'qwen3.8-flash',
  },
) {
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
    active: { provider: 'relay', model: protocol.model },
    providers: {
      relay: {
        kind: protocol.kind,
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { [protocol.model]: {} },
      },
    },
  }
  const workspaceRoot = await mkdtemp(
    join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'video-rejection-'),
  )
  await writeFile(join(workspaceRoot, 'clip.mp4'), mp4(seconds))
  let conversationId: ConversationId | undefined
  const sessions: Session[] = []
  const ask = async (prompt: string, withClip = false) => {
    const session = new Session({
      content: blobs,
      store,
      config,
      workspaceRoot,
      signal: new AbortController().signal,
      allowedTools: ['read_file'],
      ...(protocol.kind === 'openai_responses'
        ? {
            ports: new Ports([
              provide(OfficePort, { videoDecoder: true, enabled: () => true } as never),
            ]),
          }
        : {}),
    })
    sessions.push(session)
    const events: AgentEvent[] = []
    for await (const ev of session.ask(
      prompt,
      conversationId,
      withClip
        ? {
            attachments: [
              { type: 'video', name: 'clip.mp4', mime: 'video/mp4', size: 0, path: 'clip.mp4' },
            ],
          }
        : undefined,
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
  return { bodies, store, ask, runs, close }
}

function finished(events: AgentEvent[]) {
  return events.find(
    (e): e is Extract<AgentEvent, { type: 'run.finished' }> => e.type === 'run.finished',
  )
}

const hasVideo = (body: string) => body.includes('"video_url"')

const responsesUsage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 10,
}

function responsesSse(events: Record<string, unknown>[]): Response {
  return new Response(
    events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function responsesToolCall(id: string, name: string, args: Record<string, unknown>): Response {
  const argumentsText = JSON.stringify(args)
  return responsesSse([
    { type: 'response.created', response: { id: `r_${id}`, status: 'in_progress' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        type: 'function_call',
        id: `fc_${id}`,
        status: 'in_progress',
        arguments: '',
        call_id: id,
        name,
      },
    },
    {
      type: 'response.function_call_arguments.delta',
      delta: argumentsText,
      item_id: `fc_${id}`,
      output_index: 0,
    },
    {
      type: 'response.function_call_arguments.done',
      arguments: argumentsText,
      item_id: `fc_${id}`,
      output_index: 0,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        id: `fc_${id}`,
        status: 'completed',
        arguments: argumentsText,
        call_id: id,
        name,
      },
    },
    {
      type: 'response.completed',
      response: { id: `r_${id}`, status: 'completed', usage: responsesUsage },
    },
  ])
}

function responsesText(text: string): Response {
  return responsesSse([
    { type: 'response.created', response: { id: 'r_text', status: 'in_progress' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        type: 'message',
        id: 'm_text',
        status: 'in_progress',
        content: [],
        role: 'assistant',
      },
    },
    { type: 'response.output_text.delta', delta: text, item_id: 'm_text', output_index: 0 },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'message',
        id: 'm_text',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      },
    },
    {
      type: 'response.completed',
      response: { id: 'r_text', status: 'completed', usage: responsesUsage },
    },
  ])
}

function responsesInvalidRequest(message: string): Response {
  return responsesSse([
    { type: 'error', error: { type: 'invalid_request', code: 'invalid_request', message } },
  ])
}

const hasResponsesVideo = (body: string) => body.includes('"type":"input_video_reference"')
const hasVideoReadTool = (body: string) => body.includes('"type":"video_read"')

test('接口拒绝视频后仅本轮改为抽帧说明，同一会话下一轮恢复发送视频', async () => {
  let reject = true
  const script: (() => Response)[] = [
    () => toolCall('call_1'),
    () => text('视频无法直接查看。'),
    () => toolCall('call_2'),
    () => text('完成'),
  ]
  const h = await harness((body) => {
    if (reject && hasVideo(body)) return Response.json(TOO_SHORT, { status: 400 })
    return (script.shift() ?? (() => text('完成')))()
  }, 10)
  try {
    // 第一轮：读取视频 → 携带视频的请求被拒 → 原样重发再次被拒 → 视频改为说明后重发 → 本轮完成。
    const firstEvents = await h.ask('看视频')
    expect(firstEvents.filter((e) => e.type === 'run.error')).toEqual([])
    expect(finished(firstEvents)?.status).toBe('done')
    expect(h.bodies.map(hasVideo)).toEqual([false, true, true, false])
    expect(h.bodies[3]).toContain('接口拒绝视频输入，此视频未发送')
    expect(h.bodies[3]).toContain('read_file')
    expect(h.bodies[3]).not.toContain('The video file is too short')

    const firstRun = h.runs()[0]!
    const rows = listProviderRequests(h.store, firstRun.id).filter((r) => r.purpose === 'turn')
    expect(rows.map((r) => r.status)).toEqual(['received', 'rejected', 'rejected', 'received'])
    expect(rows[1]!.diagnostic?.retry?.decision).toBe('media_recheck')
    expect(rows[2]!.diagnostic?.retry?.decision).toBe('videos_removed')
    expect(firstEvents.some((e) => e.type === 'run.retrying')).toBe(false)
    const notice = listSteps(h.store, firstRun.id).find(
      (step) => step.payload?.kind === 'user' && step.payload.videosRejected,
    )
    if (!notice) throw new Error('缺少视频拒绝通知')
    const previous = '本会话此后发往该接口的请求不直接携带视频'
    h.store.db.query('UPDATE steps SET content = ? WHERE id = ?').run(previous, notice.id)

    reject = false
    const secondEvents = await h.ask('再看一次')
    expect(finished(secondEvents)?.status).toBe('done')
    expect(h.bodies.slice(4).map(hasVideo)).toEqual([true, true])
    expect(h.bodies[4]).not.toContain(previous)
    expect(h.bodies[4]).not.toContain('接口拒绝视频输入，此视频未发送')
    expect(h.bodies[5]).toContain('call_2')
  } finally {
    await h.close()
  }
}, 20_000)

test('时长短于模型规格的视频附件发送前即改为说明，不发出必然被拒的请求', async () => {
  const h = await harness((body) => {
    if (hasVideo(body)) return Response.json(TOO_SHORT, { status: 400 })
    return text('收到')
  }, 0.5)
  try {
    const events = await h.ask('这是录制好的视频', true)
    expect(finished(events)?.status).toBe('done')
    expect(h.bodies).toHaveLength(1)
    expect(hasVideo(h.bodies[0]!)).toBe(false)
    expect(h.bodies[0]).toContain('该视频时长 0.5 秒，短于当前模型接受的 2 秒，未直接发送')
    expect(h.bodies[0]).toContain('read_file')
    const rows = listProviderRequests(h.store, h.runs()[0]!.id)
    expect(rows.map((r) => r.status)).toEqual(['received'])
  } finally {
    await h.close()
  }
}, 20_000)

test('流内拒绝 video_read 时每轮只复核一次，恢复后正常发送历史视频与工具', async () => {
  let first = true
  let reject = true
  const h = await harness(
    (body) => {
      if (reject && hasResponsesVideo(body))
        return responsesInvalidRequest('Unsupported tool type: video_read')
      if (first) {
        first = false
        return responsesToolCall('call_1', 'read_file', { path: 'clip.mp4' })
      }
      return responsesText('完成')
    },
    10,
    { kind: 'openai_responses', model: 'gpt-6.3-astra' },
  )
  try {
    const events = await h.ask('看视频')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([])
    expect(finished(events)?.status).toBe('done')
    expect(h.bodies.map(hasResponsesVideo)).toEqual([false, true, true, false])
    expect(h.bodies.map(hasVideoReadTool)).toEqual([false, true, true, false])
    expect(h.bodies[3]).toContain('接口拒绝视频输入，此视频未发送')
    expect(h.bodies[3]).toContain('read_file')

    const run = h.runs()[0]!
    const rows = listProviderRequests(h.store, run.id).filter((r) => r.purpose === 'turn')
    expect(rows.map((r) => r.status)).toEqual(['received', 'rejected', 'rejected', 'received'])
    expect(rows[1]!.diagnostic?.retry?.decision).toBe('media_recheck')
    expect(rows[2]!.diagnostic?.retry?.decision).toBe('videos_removed')
    const repeated = await h.ask('再看一次')
    expect(finished(repeated)?.status).toBe('done')
    expect(repeated.some((e) => e.type === 'run.retrying')).toBe(false)
    expect(h.bodies.slice(4).map(hasResponsesVideo)).toEqual([true, true, false])
    expect(h.bodies.slice(4).map(hasVideoReadTool)).toEqual([true, true, false])

    reject = false
    expect(finished(await h.ask('重新读取视频'))?.status).toBe('done')
    expect(h.bodies.slice(7).map(hasResponsesVideo)).toEqual([true])
    expect(hasVideoReadTool(h.bodies[7]!)).toBe(true)
  } finally {
    await h.close()
  }
}, 20_000)

test('流内 invalid_request 的说明不含媒体词时不按媒体拒绝处理', async () => {
  let first = true
  const h = await harness(
    (body) => {
      if (hasResponsesVideo(body)) return responsesInvalidRequest('请求参数无效')
      if (first) {
        first = false
        return responsesToolCall('call_1', 'read_file', { path: 'clip.mp4' })
      }
      return responsesText('完成')
    },
    10,
    { kind: 'openai_responses', model: 'gpt-6.3-astra' },
  )
  try {
    const events = await h.ask('看视频')
    expect(finished(events)?.status).toBe('failed')
    expect(h.bodies.map(hasResponsesVideo)).toEqual([false, true])
    expectNoVideoRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)

function expectNoVideoRejection(h: Awaited<ReturnType<typeof harness>>) {
  const steps = listSteps(h.store, h.runs()[0]!.id)
  expect(steps.some((s) => s.payload?.kind === 'user' && s.payload.videosRejected)).toBe(false)
}

test('流内 invalid_request 只提图片时不把视频记为被拒', async () => {
  let first = true
  const h = await harness(
    (body) => {
      if (hasResponsesVideo(body)) return responsesInvalidRequest('Unsupported image input')
      if (first) {
        first = false
        return responsesToolCall('call_1', 'read_file', { path: 'clip.mp4' })
      }
      return responsesText('完成')
    },
    10,
    { kind: 'openai_responses', model: 'gpt-6.3-astra' },
  )
  try {
    const events = await h.ask('看视频')
    expect(finished(events)?.status).toBe('failed')
    expect(h.bodies.map(hasResponsesVideo)).toEqual([false, true])
    expectNoVideoRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)

test('HTTP 413 后不能通过移除视频完成请求，不把视频记为被拒', async () => {
  let first = true
  const h = await harness(
    (body) => {
      if (hasResponsesVideo(body)) {
        return Response.json({ error: { message: 'request too large' } }, { status: 413 })
      }
      if (first) {
        first = false
        return responsesToolCall('call_1', 'read_file', { path: 'clip.mp4' })
      }
      return responsesText('完成')
    },
    10,
    { kind: 'openai_responses', model: 'gpt-6.3-astra' },
  )
  try {
    const events = await h.ask('看视频')
    expect(finished(events)?.status).toBe('failed')
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'run.error', message: expect.stringContaining('413') }),
    )
    expect(h.bodies.map(hasResponsesVideo)).toEqual([false, true, false])
    expect(h.bodies[2]).toContain('交接摘要')
    expect(h.bodies[1]).toContain('clip.mp4')
    expectNoVideoRejection(h)
  } finally {
    await h.close()
  }
}, 20_000)
