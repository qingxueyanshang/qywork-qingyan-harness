/**
 * 覆盖 `api/canvas.ts`：画布列表与按路径新建、入参校验、界面发起的生成不阻塞请求、花费记为无轮次的账目并在用量页列出、
 * 发送前的花费、模型行只下发带界面名称的参数（`api/conversations.ts` 的 `MediaModelRow.params`）。
 *
 * 生成使用真实的端口与百炼适配器，端点是本机模拟服务：该服务暂缓返回响应，测试据此确认请求在生成结束之前已经返回。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rename, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentEvent,
  applyCanvasOps,
  type CanvasListResponse,
  type CanvasView,
  type ConversationUsageResponse,
  emptyCanvas,
  serializeCanvas,
  type UsageResponse,
} from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import {
  createConversation,
  mediaTaskUsage,
  Store,
  upsertWorkspace,
  usageTotals,
} from '@qywork/store'
import { exportBytes } from '../canvas/export.test-helper.ts'
import { CanvasService } from '../canvas/service.ts'
import { type CanvasQuoteResponse, uiMediaPort } from './canvas.ts'
import type { ModelsResponse } from './conversations.ts'
import { type ApiDeps, handleApi } from './index.ts'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9])
const PATH = 'board.canvas.json'

let server: ReturnType<typeof Bun.serve>
let release: () => void = () => {}
let held = Promise.resolve()
const origin = () => `http://127.0.0.1:${server.port}`

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/files/out.jpg') {
        return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })
      }
      await held
      return Response.json({
        output: { choices: [{ message: { content: [{ image: `${origin()}/files/out.jpg` }] } }] },
        usage: { output_image_count: 1, output_image_type: 'qima_output_1k' },
      })
    },
  })
})
afterAll(() => server.stop(true))

function config(): QyConfig {
  return {
    active: { provider: 'ds', model: 'qwen-plus' },
    providers: {
      ds: {
        kind: 'openai_chat_completions',
        baseUrl: `${origin()}/compatible-mode/v1`,
        apiKey: 'sk-ds',
        models: { 'qwen-plus': {} },
        media: {
          'qwen-image-3.0': { kind: 'dashscope_images' },
          'wan3.0-video': { kind: 'dashscope_videos' },
        },
      },
    },
    mediaDefaults: {
      image: { provider: 'ds', model: 'qwen-image-3.0' },
      video: { provider: 'ds', model: 'wan3.0-video' },
    },
    mode: 'auto',
  } as QyConfig
}

async function setup(): Promise<{
  d: ApiDeps & { workspaceId: string }
  root: string
  nodeId: string
  events: AgentEvent[]
  done: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'qywork-canvas-api-'))
  const r = applyCanvasOps(emptyCanvas(), [
    { op: 'add_generate', ref: '$g', output: 'image', prompt: '一只猫' },
  ])
  if (!r.ok) throw new Error(r.error)
  await writeFile(join(root, PATH), serializeCanvas(r.doc))
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, root, 'demo')
  const events: AgentEvent[] = []
  let settled: () => void = () => {}
  const finished = new Promise<void>((resolve) => {
    settled = resolve
  })
  const canvas = new CanvasService({
    publish: (e) => {
      events.push(e)
      if (e.type === 'canvas.run' && e.state !== 'running') settled()
    },
  })
  const d = { store, config: config(), canvas, workspaceId: ws.id } as unknown as ApiDeps & {
    workspaceId: string
  }
  return { d, root, nodeId: r.refs.$g!, events, done: () => finished }
}

function call(d: ApiDeps & { workspaceId: string }, path: string, body?: unknown) {
  const url = `http://127.0.0.1${path}${path.includes('?') ? '&' : '?'}ws=${d.workspaceId}`
  const init: RequestInit = body
    ? {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }
    : {}
  return handleApi(new URL(url), new Request(url, init), d) as Promise<Response>
}

describe('画布接口', () => {
  test('列出工作区中的画布与修改时间，最近修改的在前，不含临时目录中的画布；新建可指定路径，已存在时返回 409 且不覆盖', async () => {
    const { d, root } = await setup()
    await mkdir(join(root, '分镜'), { recursive: true })
    await writeFile(join(root, '分镜', '第1集.canvas.json'), serializeCanvas(emptyCanvas()))
    await mkdir(join(root, '.tmp', 'cv_x'), { recursive: true })
    await writeFile(join(root, '.tmp', 'cv_x', '草稿.canvas.json'), serializeCanvas(emptyCanvas()))
    await writeFile(join(root, 'notes.json'), '{}')
    await utimes(join(root, PATH), new Date('2026-11-01'), new Date('2026-11-01'))
    await utimes(
      join(root, '分镜', '第1集.canvas.json'),
      new Date('2026-11-20'),
      new Date('2026-11-20'),
    )
    const list = async () =>
      ((await (await call(d, '/api/canvas/list')).json()) as CanvasListResponse).canvases
    expect(await list()).toEqual([
      { path: '分镜/第1集.canvas.json', modifiedAt: new Date('2026-11-20').getTime() },
      { path: PATH, modifiedAt: new Date('2026-11-01').getTime() },
    ])

    const made = await call(d, '/api/canvas/new', { path: '海报.canvas.json' })
    expect(await made.json()).toEqual({ path: '海报.canvas.json' })
    expect((await list())[0]?.path).toBe('海报.canvas.json')
    const before = await readFile(join(root, PATH), 'utf8')
    expect((await call(d, '/api/canvas/new', { path: PATH })).status).toBe(409)
    expect(await readFile(join(root, PATH), 'utf8')).toBe(before)
  })
  test('操作不合法时返回 422，文件字节不变', async () => {
    const { d, root } = await setup()
    const before = await readFile(join(root, PATH), 'utf8')
    const bad = await call(d, '/api/canvas/ops', {
      path: PATH,
      ops: [{ op: 'update', id: 'x', versions: [] }],
    })
    expect(bad.status).toBe(422)
    const gone = await call(d, '/api/canvas/ops', {
      path: PATH,
      ops: [{ op: 'remove', id: 'nope' }],
    })
    expect(gone.status).toBe(422)
    expect(await readFile(join(root, PATH), 'utf8')).toBe(before)
  })

  test('上传：原始字节写入 uploads/ 并以给定点为中心添加节点；缺少位置时返回 422 且不写入磁盘', async () => {
    const { d, root } = await setup()
    const upload = (query: string) => {
      const url = `http://127.0.0.1/api/canvas/upload?${query}&ws=${d.workspaceId}`
      return handleApi(
        new URL(url),
        new Request(url, { method: 'POST', body: JPEG }),
        d,
      ) as Promise<Response>
    }
    expect((await upload(`path=${PATH}&name=a.jpg`)).status).toBe(422)
    const ok = await upload(`path=${PATH}&name=${encodeURIComponent('小满.jpg')}&x=1112.5&y=1084.5`)
    expect(ok.status).toBe(200)
    const r = (await ok.json()) as { nodeId: string; path: string }
    expect(r.path).toBe('uploads/小满.jpg')
    expect(new Uint8Array(await readFile(join(root, r.path)))).toEqual(JPEG)
    const doc = JSON.parse(await readFile(join(root, PATH), 'utf8')) as {
      nodes: { id: string; path?: string; x: number; y: number }[]
    }
    expect(doc.nodes.find((n) => n.id === r.nodeId)).toMatchObject({
      path: r.path,
      x: 1000,
      y: 1000,
    })
    expect(doc.nodes.filter((n) => n.path === 'uploads/a.jpg')).toHaveLength(0)
  })

  test('时间线导出：开始时取得会话号、按位置写入字节、完成时写入 generated/；写入位置与会话号不合法时返回 422', async () => {
    const { d, root } = await setup()
    const made = await call(d, '/api/canvas/ops', {
      path: PATH,
      ops: [{ op: 'add_timeline', ref: '$t', name: '粗剪' }],
    })
    const timeline = ((await made.json()) as { refs: Record<string, string> }).refs.$t!
    const write = (query: string, bytes: Uint8Array) => {
      const url = `http://127.0.0.1/api/canvas/export/write?${query}&ws=${d.workspaceId}`
      return handleApi(
        new URL(url),
        new Request(url, { method: 'POST', body: bytes }),
        d,
      ) as Promise<Response>
    }
    const mp4 = new Uint8Array(exportBytes())
    const started = await call(d, '/api/canvas/export/start', { path: PATH, nodeId: timeline })
    const { upload } = (await started.json()) as { upload: string }
    expect((await write(`upload=${upload}&at=-1`, mp4)).status).toBe(422)
    expect((await write(`upload=nope&at=0`, mp4)).status).toBe(422)
    expect((await write(`upload=${upload}&at=8`, mp4.subarray(8))).status).toBe(200)
    expect((await write(`upload=${upload}&at=0`, mp4.subarray(0, 8))).status).toBe(200)
    const done = await call(d, '/api/canvas/export/finish', { upload })
    expect(done.status).toBe(200)
    const r = (await done.json()) as { path: string }
    expect(r.path).toBe('generated/粗剪.mp4')
    expect(new Uint8Array(await readFile(join(root, r.path)))).toEqual(mp4)
  })

  test('两会话同时提交同一卡片，拒绝方的提示词不写入共享文档', async () => {
    const { d, nodeId, done } = await setup()
    const create = () =>
      createConversation(d.store, {
        workspaceId: d.workspaceId as never,
        provider: 'ds',
        model: 'qwen-plus',
      }).id
    const ids = [create(), create()]
    held = new Promise((resolve) => {
      release = resolve
    })
    try {
      const results = await Promise.all(
        ids.map((conversationId, i) =>
          call(d, '/api/canvas/run', {
            path: PATH,
            nodeId,
            conversationId,
            ops: [{ op: 'update', id: nodeId, prompt: `镜头${i}` }],
          }),
        ),
      )
      expect(results.map((r) => r.status).sort()).toEqual([200, 409])
      const winner = results.findIndex((r) => r.status === 200)
      const snapshot = (await (await call(d, `/api/canvas?path=${PATH}`)).json()) as CanvasView
      expect(snapshot.doc.nodes[0]).toMatchObject({ prompt: `镜头${winner}` })
      expect(snapshot.states[nodeId]).toMatchObject({ ownerConversationId: ids[winner] })
    } finally {
      release()
    }
    await done()
    expect(usageTotals(d.store).entries).toBe(1)
  })

  test('画布任务快照与增量共用运行编号，改名后仍能按原归属停止，旧通知不能取消新任务', async () => {
    const { d, root, nodeId, events } = await setup()
    const owner = createConversation(d.store, {
      workspaceId: d.workspaceId as never,
      provider: 'ds',
      model: 'qwen-plus',
    }).id
    const request = { path: PATH, nodeId, conversationId: owner }
    const platform = process.platform
    held = new Promise((resolve) => {
      release = resolve
    })
    try {
      expect((await call(d, '/api/canvas/run', request)).status).toBe(200)
      const first = d.canvas.runs.busyCanvas()[0]!
      expect(first).toEqual({
        runId: expect.any(String),
        workspaceId: d.workspaceId,
        path: PATH,
        nodeId,
        ownerConversationId: owner,
      })
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'canvas.run',
          state: 'running',
          runId: first.runId,
          progress: expect.objectContaining({ ownerConversationId: owner }),
        }),
      )
      const stop = { ...request, runId: first.runId }
      Object.defineProperty(process, 'platform', { value: 'android' })
      expect((await call({ ...d, remoteClient: true }, '/api/canvas/cancel', stop)).status).toBe(
        422,
      )
      expect((await call(d, '/api/canvas/cancel', { ...stop, runId: '' })).status).toBe(422)
      expect(
        (await call(d, '/api/canvas/cancel', { path: PATH, nodeId, runId: first.runId })).status,
      ).toBe(409)
      const moved = join(root, 'moved.canvas.json')
      await rename(join(root, PATH), moved)
      expect((await call(d, '/api/canvas/cancel', stop)).status).toBe(200)
      expect(d.canvas.runs.busyCanvas()).toEqual([])
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'canvas.run',
          state: 'failed',
          runId: first.runId,
        }),
      )
      await rename(moved, join(root, PATH))
      expect((await call(d, '/api/canvas/run', request)).status).toBe(200)
      const second = d.canvas.runs.busyCanvas()[0]!
      expect(second.runId).not.toBe(first.runId)
      expect((await call(d, '/api/canvas/cancel', stop)).status).toBe(409)
      expect(d.canvas.runs.busyCanvas()).toEqual([second])
    } finally {
      Object.defineProperty(process, 'platform', { value: platform })
      release()
      await d.canvas.stop()
    }
  })

  test('同一画布由两个会话先后运行，每次只计入发起会话，项目合计不重复', async () => {
    const { d, nodeId, done } = await setup()
    const create = () =>
      createConversation(d.store, {
        workspaceId: d.workspaceId as never,
        provider: 'ds',
        model: 'qwen-plus',
      }).id
    const a = create(),
      b = create()
    const ledger = async (id: string) =>
      (await (await call(d, `/api/conversations/${id}/usage`)).json()) as ConversationUsageResponse
    held = new Promise((resolve) => {
      release = resolve
    })
    try {
      const res = await call(d, '/api/canvas/run', { path: PATH, nodeId, conversationId: a })
      expect(res.status).toBe(200)
      expect(((await res.json()) as CanvasView).states[nodeId]).toMatchObject({
        ownerConversationId: a,
      })
      for (const conversationId of [b, undefined]) {
        const stop = await call(d, '/api/canvas/cancel', { path: PATH, nodeId, conversationId })
        expect(stop.status).toBe(409)
        expect(await stop.json()).toMatchObject({ message: '请在发起生成的会话中停止' })
      }
      const duplicate = await call(d, '/api/canvas/run', {
        path: PATH,
        nodeId,
        conversationId: b,
        ops: [{ op: 'update', id: nodeId, prompt: '第二个会话' }],
      })
      expect(duplicate.status).toBe(409)
      const current = (await (await call(d, `/api/canvas?path=${PATH}`)).json()) as CanvasView
      expect(current.doc.nodes[0]).toMatchObject({ prompt: '一只猫' })
      expect((await ledger(b)).entries).toHaveLength(0)
    } finally {
      release()
    }
    await done()
    const first = await ledger(a)
    expect(first.entries).toMatchObject([
      { kind: 'media', runId: null, cost: 0.18, currency: 'CNY' },
    ])
    expect((await ledger(b)).entries).toHaveLength(0)
    expect(
      (await call(d, '/api/canvas/run', { path: PATH, nodeId, conversationId: b })).status,
    ).toBe(200)
    await d.canvas.runs.drain()
    expect((await ledger(b)).totals.cost).toEqual({ CNY: 0.18 })
    expect((await ledger(a)).totals.cost).toEqual({ CNY: 0.18 })
    expect(usageTotals(d.store, { workspaceId: d.workspaceId })).toMatchObject({
      entries: 2,
      cost: { CNY: 0.36 },
    })
  })

  test.each(['手动取回', '启动恢复'])(
    '云端生成中断后%s：按原会话记一次积分，不向取回会话转移',
    async (mode) => {
      const { d, root, nodeId } = await setup()
      const path = join(root, 'usage.sqlite')
      d.store.close()
      d.store = new Store({ path })
      const ws = upsertWorkspace(d.store, root, 'demo')
      d.workspaceId = ws.id
      const create = () =>
        createConversation(d.store, { workspaceId: ws.id, provider: 'cloud', model: 'm' }).id
      const a = create(),
        b = create()
      let submitted = 0,
        available = false,
        taskId = ''
      const site = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req) {
          const url = new URL(req.url)
          if (req.method === 'POST' && url.pathname === '/v1/media/jobs') {
            submitted++
            taskId = JSON.parse(String((await req.formData()).get('request'))).id
            return Response.json({ id: taskId }, { status: 201 })
          }
          if (url.pathname === `/v1/media/jobs/${taskId}`)
            return available
              ? Response.json({ status: 'succeeded', credits: 8.86, files: 1 })
              : Response.json({ error: { message: 'denied' } }, { status: 401 })
          if (url.pathname === `/v1/media/jobs/${taskId}/files/0`)
            return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })
          return new Response('not found', { status: 404 })
        },
      })
      try {
        d.config.providers.cloud = {
          kind: 'openai_chat_completions',
          apiKey: 'qk-test',
          baseUrl: site.url.origin,
          models: {},
          media: { 'gpt-image-2': { kind: 'qywork_images' } },
        }
        d.config.mediaDefaults = { image: { provider: 'cloud', model: 'gpt-image-2' } }
        const res = await call(d, '/api/canvas/run', { path: PATH, nodeId, conversationId: a })
        expect(res.status).toBe(200)
        await d.canvas.runs.drain()
        expect(submitted).toBe(1)
        expect(usageTotals(d.store).entries).toBe(0)
        await d.canvas.stop()
        d.store.close()
        d.store = new Store({ path })
        const events: AgentEvent[] = []
        d.canvas = new CanvasService({
          publish: (e) => events.push(e),
          taskOwner: (workspaceId, task) =>
            mediaTaskUsage(d.store, workspaceId, task)?.conversationId ?? undefined,
        })
        available = true
        if (mode === '手动取回') {
          const result = await call(d, '/api/canvas/retrieve', {
            path: PATH,
            nodeId,
            conversationId: b,
          })
          expect(result.status).toBe(200)
          expect(((await result.json()) as CanvasView).states[nodeId]).toMatchObject({
            ownerConversationId: a,
          })
          await d.canvas.runs.drain()
        } else await d.canvas.runs.recover([{ id: ws.id, root }], () => uiMediaPort(d))
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'canvas.run', state: 'done', usageChanged: true }),
        )
        const first = (await (
          await call(d, `/api/conversations/${a}/usage`)
        ).json()) as ConversationUsageResponse
        expect(first.totals.cost).toEqual({ CREDIT: 8.86 })
        expect(first.entries).toMatchObject([
          { kind: 'media', runId: null, cost: 8.86, currency: 'CREDIT' },
        ])
        const repeated = await uiMediaPort(d, b).generate(
          {
            type: 'image',
            inputs: [],
            prompt: '',
            params: {},
            provider: 'cloud',
            model: 'gpt-image-2',
            resumeTaskId: taskId,
          },
          new AbortController().signal,
        )
        expect(repeated.ok).toBe(true)
        expect(submitted).toBe(1)
        expect(usageTotals(d.store, { conversationId: b }).entries).toBe(0)
        expect(usageTotals(d.store, { workspaceId: ws.id })).toMatchObject({
          entries: 1,
          cost: { CREDIT: 8.86 },
        })
      } finally {
        await d.canvas.stop()
        await site.stop(true)
        d.store.close()
      }
    },
  )

  test('画布运行拒绝其他项目和无效会话，不写入草稿也不提交生成', async () => {
    const { d, root, nodeId } = await setup()
    const other = upsertWorkspace(d.store, join(root, 'other'), 'other')
    const id = createConversation(d.store, {
      workspaceId: other.id,
      provider: 'ds',
      model: 'qwen-plus',
    }).id
    const before = await readFile(join(root, PATH), 'utf8')
    for (const conversationId of [id, 'cv_gone', '', 123]) {
      const res = await call(d, '/api/canvas/run', {
        path: PATH,
        nodeId,
        conversationId,
        ops: [{ op: 'update', id: nodeId, prompt: '不应写入' }],
      })
      expect(res.status).toBe(422)
    }
    expect(await readFile(join(root, PATH), 'utf8')).toBe(before)
    expect(usageTotals(d.store).entries).toBe(0)
  })

  test('运行立即返回；生成完成后账本新增一行无轮次、无会话、带项目的 media 账目，并在用量页列出', async () => {
    const { d, root, nodeId, done } = await setup()
    held = new Promise((resolve) => {
      release = resolve
    })
    const res = await call(d, '/api/canvas/run', { path: PATH, nodeId })
    expect(res.status).toBe(200)
    const view = (await res.json()) as CanvasView
    // 端点尚未返回响应，接口已经返回：生成不阻塞本次请求。
    expect(view.states[nodeId]).toMatchObject({ state: 'running' })
    release()
    await done()

    const rows = d.store.db
      .query('SELECT kind, run_id, conversation_id, workspace_id, cost, currency FROM usage_ledger')
      .all()
    expect(rows).toEqual([
      {
        kind: 'media',
        run_id: null,
        conversation_id: null,
        workspace_id: d.workspaceId,
        cost: 0.18,
        currency: 'CNY',
      },
    ])
    const usage = (await (await call(d, '/api/usage?days=1')).json()) as UsageResponse
    expect(usage.workspaceTotals.cost.CNY).toBeCloseTo(0.18, 10)

    const after = (await (await call(d, `/api/canvas?path=${PATH}`)).json()) as CanvasView
    expect(after.states[nodeId]).toEqual({ state: 'normal' })
    expect(
      await readFile(
        join(root, (after.doc.nodes[0] as { versions: { path: string }[] }).versions[0]!.path),
      ),
    ).toEqual(Buffer.from(JPEG))
  })

  test('发送前的花费：万相按秒、Qwen Image 按指定尺寸报价，自动尺寸返回 null', async () => {
    const { d } = await setup()
    const video = (await (
      await call(d, '/api/canvas/quote', {
        output: 'video',
        params: { resolution: '720P', duration: 5 },
        inputs: { images: 1, videos: 0 },
      })
    ).json()) as CanvasQuoteResponse
    // 万相 3.0 按限时 7 折计价：720P 每秒 ¥0.42。
    expect(video.quote?.cost).toBeCloseTo(2.1, 10)
    const image = (await (
      await call(d, '/api/canvas/quote', { output: 'image', params: {} })
    ).json()) as CanvasQuoteResponse
    expect(image.quote).toBeNull()
    const sized = (await (
      await call(d, '/api/canvas/quote', {
        output: 'image',
        params: { size: '768*1024', n: 2 },
        inputs: { images: 1, videos: 0 },
      })
    ).json()) as CanvasQuoteResponse
    expect(sized.quote).toEqual({ cost: 0.38, currency: 'CNY' })
  })

  test('官方价由云端按当前素材数报价，不发送提示词、素材内容或生成任务', async () => {
    const { d } = await setup()
    const calls: unknown[] = []
    const site = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        calls.push([
          req.method,
          new URL(req.url).pathname,
          req.headers.get('authorization'),
          await req.json(),
        ])
        return Response.json({ quote: { currency: 'CREDIT', cost: 0.39 } })
      },
    })
    try {
      const model = 'qy-0123456789abcdef'
      d.config.providers.qywork = {
        kind: 'openai_chat_completions',
        apiKey: 'device-test',
        baseUrl: site.url.origin,
        models: {},
        media: {
          [model]: {
            kind: 'qywork_images',
            spec: {
              cloud: {
                spec: {
                  operations: ['edit'],
                  inputs: { maxImages: 2, maxVideos: 0, transport: 'json' },
                  params: [],
                  meter: {},
                },
                unit: null,
                unitPrice: null,
                ratio: 1.5,
              },
            },
          },
        },
      }
      const inputs = { images: 2, videos: 0, audios: 0 }
      const res = await call(d, '/api/canvas/quote', {
        output: 'image',
        model,
        provider: 'qywork',
        params: {},
        inputs,
        prompt: '私有提示词',
      })
      expect(await res.json()).toEqual({ quote: { cost: 0.39, currency: 'CREDIT' } })
      expect(calls).toEqual([
        ['POST', '/v1/media/quote', 'Bearer device-test', { model, params: {}, inputs }],
      ])
    } finally {
      await site.stop(true)
    }
  })

  test('Qwen Audio 生成前提供 Token 单价，不将未知用量显示为零费用', async () => {
    const { d } = await setup()
    d.config.providers.ds!.media!['qwen-audio-3.1-tts-flash'] = { kind: 'dashscope_speech' }
    const response = (await (
      await call(d, '/api/canvas/quote', {
        output: 'audio',
        provider: 'ds',
        model: 'qwen-audio-3.1-tts-flash',
        params: {},
      })
    ).json()) as CanvasQuoteResponse
    expect(response.quote).toEqual({
      cost: null,
      currency: 'CNY',
      tokenRates: { input: 1.5, output: 12 },
    })
  })

  test('模型行只下发标有界面名称的参数，不包含给模型的说明', async () => {
    const { d } = await setup()
    const models = (await (await call(d, '/api/models')).json()) as ModelsResponse
    const wan = models.media.find((m) => m.id === 'wan3.0-video')!
    expect(wan.params.map((p) => [p.name, p.label])).toEqual([
      ['ratio', '宽高比'],
      ['resolution', '分辨率'],
      ['duration', '时长'],
      ['audio', '声音'],
      ['seed', '随机种子'],
      ['prompt_extend', '提示词扩写'],
      ['watermark', '水印'],
    ])
    expect(JSON.stringify(wan.params)).not.toContain('description')
  })
})
