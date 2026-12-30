/** 覆盖 read_file、工具与用户音频装配、Responses 实际发出的请求、拒绝重发与同一会话的历史投影。 */
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, ConversationId } from '@qywork/core'
import { ContentStore, listProviderRequests, listRuns, listSteps, Store } from '@qywork/store'
import { Session } from '../session.ts'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const model = 'gpt-6.3-astra'
const sound = Buffer.alloc(8044)
sound.write('RIFF')
sound.writeUInt32LE(sound.length - 8, 4)
sound.write('WAVEfmt ', 8)
sound.writeUInt32LE(16, 16)
sound.writeUInt16LE(1, 20)
sound.writeUInt16LE(1, 22)
sound.writeUInt32LE(8000, 24)
sound.writeUInt32LE(8000, 28)
sound.writeUInt16LE(1, 32)
sound.writeUInt16LE(8, 34)
sound.write('data', 36)
sound.writeUInt32LE(sound.length - 44, 40)
const audioUrl = `data:audio/wav;base64,${sound.toString('base64')}`

function response(call = false) {
  const item = {
    type: 'function_call',
    id: 'fc_audio',
    status: 'completed',
    name: 'read_file',
    call_id: 'call_audio',
    arguments: JSON.stringify({ path: 'talk.wav' }),
  }
  const events = [
    call
      ? { type: 'response.output_item.done', item, output_index: 0 }
      : { type: 'response.output_text.delta', delta: '已处理', output_index: 0, item_id: 'msg_ok' },
    {
      type: 'response.completed',
      response: {
        id: 'r',
        status: 'completed',
        output: call ? [item] : [],
        usage: { input_tokens: 5000, output_tokens: 12 },
      },
    },
  ]
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('音频拒绝仅影响本轮，下一轮恢复发送历史录音和新附件', async () => {
  let reject = true
  const bodies: string[] = []
  const provider = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.text()
      bodies.push(body)
      if (reject && body.includes('"input_audio"'))
        return Response.json(
          {
            error: {
              code: 'unsupported_audio',
              message: 'input_audio is not supported: ECHO_MARKER_0412',
            },
          },
          { status: 400 },
        )
      return response(bodies.length === 1)
    },
  })
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'qywork-audio-'))
  await writeFile(join(root, 'talk.wav'), sound)
  await writeFile(join(root, 'chart.png'), png)
  let id: ConversationId | undefined
  const ask = async () => {
    const session = new Session({
      content,
      store,
      workspaceRoot: root,
      config: {
        active: { provider: 'relay', model },
        providers: {
          relay: {
            kind: 'openai_responses',
            apiKey: 'test',
            baseUrl: `http://127.0.0.1:${provider.port}/v1`,
            models: { [model]: {} },
          },
        },
      },
      signal: new AbortController().signal,
      allowedTools: ['read_file'],
    })
    try {
      const events: AgentEvent[] = []
      for await (const event of session.ask(
        '分析附件和录音',
        id,
        id
          ? {
              attachments: [
                {
                  type: 'file',
                  name: 'talk.wav',
                  mime: 'audio/wav',
                  size: sound.length,
                  path: 'talk.wav',
                },
              ],
            }
          : {
              attachments: [
                {
                  type: 'image',
                  name: 'chart.png',
                  mime: 'image/png',
                  size: png.length,
                  path: 'chart.png',
                },
              ],
            },
      )) {
        if (event.type === 'run.started') id = event.conversationId as ConversationId
        events.push(event)
      }
      expect(events.filter((e) => e.type === 'run.error' || e.type === 'run.retrying')).toEqual([])
      expect(events.find((e) => e.type === 'run.finished')?.status).toBe('done')
    } finally {
      await session.dispose()
    }
  }
  try {
    await ask()
    expect(bodies.map((b) => b.includes(audioUrl))).toEqual([false, true, true, false])
    expect(bodies[3]).toContain('接口拒绝音频输入')
    expect(bodies[3]).toContain('文字稿')
    expect(bodies[3]).not.toContain('ECHO_MARKER_0412')
    expect(bodies.every((b) => b.includes('"input_image"'))).toBe(true)
    const run = listRuns(store, id!)[0]!
    const notice = listSteps(store, run.id).find(
      (step) => step.payload?.kind === 'user' && step.payload.audioRejected,
    )
    if (!notice?.content) throw new Error('缺少音频拒绝通知')
    expect(notice.content).toContain('文字稿')
    const saved = store.db
      .query<{ content: string }, [string]>('select content from steps where id = ?')
      .get(notice.id)
    expect(saved?.content).toBe(notice.content)
    expect(saved?.content).not.toContain('ECHO_MARKER_0412')
    expect(
      listProviderRequests(store, run.id)
        .map((r) => r.diagnostic?.retry?.decision)
        .filter(Boolean),
    ).toEqual(['media_recheck', 'audio_removed'])
    expect(
      listSteps(store, run.id).some((s) => s.payload?.kind === 'user' && s.payload.imagesRejected),
    ).toBe(false)
    expect(
      listSteps(store, run.id).some((s) => s.payload?.kind === 'user' && s.payload.videosRejected),
    ).toBe(false)
    const previous = '本会话此后发往该接口的请求不直接携带音频'
    store.db.query('UPDATE steps SET content = ? WHERE id = ?').run(previous, notice.id)
    reject = false
    await ask()
    expect(bodies).toHaveLength(5)
    expect(bodies[4]!.split(audioUrl)).toHaveLength(3)
    expect(bodies[4]).not.toContain(previous)
    expect(bodies[4]).not.toContain('ECHO_MARKER_0412')
    expect(bodies[4]).not.toContain('未发送音频内容')
    expect(bodies[4]).toContain('"input_image"')
  } finally {
    store.close()
    await provider.stop(true)
  }
}, 20000)
