/** 本机 HTTP 覆盖云端与自接协议的上传、提交、核对、查询恢复及退款显示。 */
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { taskPhaseLabel } from '@qywork/core'
import { buildMediaAdapter } from './index.ts'
import { taskPhase } from './task.ts'

const calls: string[] = []
const replies: Response[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    calls.push(req.method)
    if (req.method === 'POST') await req.arrayBuffer()
    return replies.shift() ?? new Response('unexpected', { status: 400 })
  },
})
afterAll(() => server.stop(true))
beforeEach(() => {
  calls.length = 0
  replies.length = 0
})
const busy = () => new Response('busy', { status: 503 })
async function run(cloud: boolean, resume = false) {
  const adapter = buildMediaAdapter({
    kind: cloud ? 'qywork_images' : 'openai_videos',
    model: cloud ? 'gpt-image-2' : 'test',
    apiKey: 'test',
    baseUrl: server.url.origin,
  })
  const phases: string[] = []
  const report = (s: string) => {
    const phase = taskPhase(s)
    if (phase && phases.at(-1) !== taskPhaseLabel(phase)) phases.push(taskPhaseLabel(phase))
  }
  const original = globalThis.setTimeout
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => original(fn, ms && ms >= 5000 && ms <= 15000 ? 1 : ms)) as typeof setTimeout)
  try {
    const result = await adapter
      .run(
        {
          operation: cloud ? 'edit' : 'text_to_video',
          prompt: '海',
          inputs: cloud
            ? [
                {
                  role: 'reference',
                  path: 'ref.png',
                  mime: 'image/png',
                  bytes: new Uint8Array([1]),
                },
              ]
            : [],
          params: {},
        },
        {
          signal: AbortSignal.timeout(3000),
          onPhase: report,
          onStatus: report,
          ...(resume ? { resumeTaskId: 'id' } : {}),
        },
      )
      .catch((error: unknown) => error)
    return { phases, result }
  } finally {
    timers.mockRestore()
  }
}

test('云端编号与核对编号均不表示受理，恢复到相同阶段仍再次回报', async () => {
  const active = (taskCreated: boolean, phase: string | null) =>
    Response.json({ status: 'running', taskCreated, phase })
  replies.push(
    Response.json({ id: 'id' }),
    active(false, 'running'),
    active(false, 'checking'),
    busy(),
    active(true, null),
    active(true, 'pending'),
    active(true, 'queued'),
    active(true, 'running'),
    busy(),
    active(true, 'running'),
    active(true, 'saving'),
    Response.json({ status: 'succeeded', files: 1, credits: 1 }),
    new Response('image', { headers: { 'content-type': 'image/png' } }),
  )
  const { phases, result } = await run(true)
  expect(result).toMatchObject({ files: [{ mime: 'image/png' }] })
  expect(phases).toEqual([
    '上传中',
    '提交中',
    '核对提交记录中',
    '任务已创建，等待生成',
    '等待结果',
    '排队中',
    '生成中',
    '重新查询中',
    '生成中',
    '保存结果中',
    '下载中',
  ])
  expect(calls.filter((x) => x === 'POST')).toHaveLength(1)
})
test('普通自接接口查询中断仅重新查询原任务，恢复后显示实际阶段', async () => {
  replies.push(
    Response.json({ id: 'id' }),
    Response.json({ status: 'queued' }),
    busy(),
    Response.json({ status: 'queued' }),
    Response.json({ status: 'completed' }),
    new Response('MP4', { headers: { 'content-type': 'video/mp4' } }),
  )
  const { phases, result } = await run(false)
  expect(result).toMatchObject({ files: [{ mime: 'video/mp4' }] })
  expect(phases).toEqual([
    '提交中',
    '任务已创建，等待生成',
    '排队中',
    '重新查询中',
    '排队中',
    '下载中',
  ])
  expect(calls).toEqual(['POST', 'GET', 'GET', 'GET', 'GET', 'GET'])
})
test('云端非业务 404 与异常状态保留编号，不误报终态或退费', async () => {
  replies.push(new Response('missing', { status: 404 }), Response.json({ status: 'unexpected' }))
  for (let i = 0; i < 2; i++)
    expect((await run(true, true)).result).toMatchObject({ pendingTaskId: 'id' })
  expect(calls).toEqual(['GET', 'GET'])
})
test('终态无退款凭据时不推断退款', async () => {
  replies.push(Response.json({ status: 'unknown', unknownReason: 'query_failed', credits: 0 }))
  expect((await run(true, true)).result).toMatchObject({
    message: '已结束：查询或下载结果持续失败',
    diagnostic: { outcome: 'unknown' },
  })
})
