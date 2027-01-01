/** 浏览器目标的真实循环与持久化；文件、两库使用测试目录，网关只提供本地分片样本。 */
import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import {
  applyTransportCapabilities,
  DEFAULT_DENSITY,
  estimateText,
  lookupModel,
  type TextStream,
} from '@qywork/ai/text'
import {
  type AgentEvent,
  CLOUD_PROVIDER,
  type MediaSpend,
  REQUEST_GROUP_HEADER,
  REQUEST_INPUT_HEADER,
  REQUEST_PROGRESS_HEADER,
} from '@qywork/core'
import { loadMcpServers } from '@qywork/mcp'
import { gitTool } from '@qywork/tools/mobile'
import type { createMobileRuntime, MobileCommand, MobileHost } from '../mobile.ts'

let create: typeof createMobileRuntime
let officeTools: Awaited<ReturnType<NonNullable<MobileHost['openTools']>>>['tools']
let officeRender: (raw: string) => string
let deliverOffice: (id: number, json: string) => void
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-bundle-'))
  try {
    const entry = join(dir, 'entry.ts')
    const src = resolve(import.meta.dir, '../mobile.ts').replaceAll('\\', '/')
    const local = resolve(import.meta.dir, '../../../../apps/ios/Local').replaceAll('\\', '/')
    writeFileSync(
      entry,
      `import {createMobileRuntime} from ${JSON.stringify(src)};
       import {officeTools} from ${JSON.stringify(`${local}/office.ts`)};
       import {deliver} from ${JSON.stringify(`${local}/native.ts`)};
       import {setLogSink} from '@qywork/core'; setLogSink(globalThis.log);
       Object.assign(globalThis, {createMobileRuntime,officeTools,deliver})`,
    )
    const result = await Bun.build({
      entrypoints: [entry],
      target: 'browser',
      format: 'iife',
      plugins: [
        {
          name: 'mobile-host-boundary',
          setup(build) {
            build.onResolve({ filter: /^(node|bun):/ }, ({ path }) => {
              throw Error(`移动入口不能引入 ${path}`)
            })
          },
        },
      ],
    })
    const scope = {
      __qyNative: (raw: string) => officeRender(raw),
      log: (event: { scope: string; message: string }) => console.info(event.scope, event.message),
      crypto,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      AsyncDisposableStack,
    }
    const code = await result.outputs[0]!.text()
    const loaded = runInNewContext(
      `${code}\nif (typeof Bun !== 'undefined' || typeof process !== 'undefined' || typeof Buffer !== 'undefined' || typeof fetch !== 'undefined') throw Error('上下文未隔离'); globalThis`,
      scope,
    )
    create = loaded.createMobileRuntime
    officeTools = loaded.officeTools
    deliverOffice = loaded.deliver
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const model = 'example-text'
const sha256 = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex')
function sample() {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-session-'))
  mkdirSync(join(dir, 'projects'))
  const pathOf = (root: string, path: string) => join(dir, root, path)
  const open = (
    stream: TextStream,
    selection: Pick<MobileHost, 'model' | 'onScheduleTick' | 'effort'> = {
      model: lookupModel(model, 'openai_chat_completions'),
    },
  ) => {
    const db = new Database(join(dir, 'ledger.sqlite3'), { create: true })
    const events: AgentEvent[] = []
    const host: MobileHost = {
      db,
      content: new Database(join(dir, 'content.sqlite3'), { create: true }),
      createSHA256: () => createHash('sha256'),
      sha256,
      randomUUID: () => crypto.randomUUID(),
      ...selection,
      createRoot() {
        const root = `/projects/${crypto.randomUUID()}`
        mkdirSync(join(dir, root))
        return root
      },
      removeEmptyRoot: (root) => rmdirSync(join(dir, root)),
      files: {
        async list(root, path) {
          return readdirSync(pathOf(root, path), { withFileTypes: true }).map((item) => ({
            name: item.name,
            kind: item.isDirectory() ? 'dir' : 'file',
          }))
        },
        async read(root, path) {
          const bytes = readFileSync(pathOf(root, path))
          return { text: bytes.toString('utf8'), version: sha256(bytes) }
        },
        async write(root, path, text, expected, signal) {
          signal?.throwIfAborted()
          const dest = pathOf(root, path)
          if (expected !== null && sha256(readFileSync(dest)) !== expected)
            throw Object.assign(new Error('版本冲突'), { code: 'ESTALE' })
          if (expected === null) mkdirSync(dirname(dest), { recursive: true })
          writeFileSync(dest, text, { flag: expected === null ? 'wx' : 'w' })
          return { path, version: sha256(readFileSync(dest)) }
        },
      },
      stream,
      emit(event) {
        events.push(event)
        if (event.type === 'tool.started' || event.type === 'tool.finished') {
          expect(db.query('SELECT status FROM steps WHERE id=?').get(event.stepId)).toEqual({
            status: event.type === 'tool.started' ? 'running' : event.status,
          })
        }
        if (event.type === 'run.started' || event.type === 'run.finished') {
          expect(db.query('SELECT status FROM runs WHERE id=?').get(event.runId)).toEqual({
            status: event.type === 'run.started' ? 'running' : event.status,
          })
        }
      },
    }
    const app = create(host)
    return { db, host, app, events, [Symbol.asyncDispose]: () => app.close() }
  }
  return {
    dir,
    pathOf,
    open,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function project(app: ReturnType<typeof createMobileRuntime>) {
  const result = await app.dispatch({ type: 'workspace.create', name: '测试项目', model })
  if (!result || !('conversationId' in result)) throw Error('未登记项目')
  return result
}

function call(id: string, name: string, args: object) {
  return {
    tool_calls: [
      { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  }
}

function* response(delta: object, id: string, inputTokens = 1024) {
  const frame = {
    choices: [{ index: 0, delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: inputTokens, completion_tokens: 19, total_tokens: inputTokens + 19 },
  }
  yield { status: 200, headers: { 'x-qywork-request-id': id } }
  const data = new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
  for (let i = 0; i < data.length; i += 7) yield { bytes: data.subarray(i, i + 7) }
}

test('同一画布任务多次取回只记原轮，联网工具独立结算，项目技能只注入当前项目', async () => {
  using f = sample()
  const bodies: string[] = []
  const responses = [
    call('find', 'web_search', { query: '测试' }),
    { content: '已查询' },
    call('retrieve', 'web_search', { query: '复查' }),
    { content: '已复查' },
  ]
  await using session = f.open(async function* (body) {
    const n = bodies.push(body) - 1
    yield* response(responses[n]!, `request_${n}`)
  })
  const first = await project(session.app)
  const second = await project(session.app)
  session.host.projectSkillIndex = async (root) =>
    root === first.rootPath ? '本项目技能：账本样本' : ''
  session.host.openTools = async (_workspace, _conversation, _signal, accounting) => ({
    tools: [
      {
        name: 'web_search',
        category: 'web',
        facet: '搜索',
        verb: '搜索',
        summary: '测试记账',
        description: '测试记账',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
        permissionEffect: 'network',
        async fn(_args, ctx) {
          const spend: MediaSpend = {
            kind: 'qywork_images',
            provider: CLOUD_PROVIDER,
            model: 'sample',
            output: 'image',
            quantity: 1,
            cost: 0.003,
            currency: 'CREDIT',
            at: Date.now(),
          }
          const job = 'mj_1111111111111111'
          if (ctx.conversationId === first.conversationId) {
            accounting.remember(ctx, spend.model, job)
            accounting.spend(ctx, spend, job)
            accounting.spend(ctx, spend, job)
          }
          accounting.spend(ctx, {
            ...spend,
            kind: 'web_search',
            model: '搜索',
            output: 'search',
            cost: 0.001,
          })
          return { status: 'success', message: '完成' }
        },
      },
    ],
  })
  for (const { conversationId } of [first, second]) {
    await session.app.dispatch({
      type: 'message.send',
      content: '核对',
      clientRequestId: crypto.randomUUID(),
      conversationId,
    })
  }
  expect(bodies).toHaveLength(4)
  expect(bodies[0]).toContain('本项目技能：账本样本')
  expect(bodies[2]).not.toContain('本项目技能：账本样本')
  const events = session.events.filter((e) => e.type === 'run.finished')
  expect(events.map((e) => e.usage.media?.map((s) => s.cost))).toEqual([[0.003, 0.001], [0.001]])
  expect(
    session.db.query("SELECT cost FROM usage_ledger WHERE kind='media' ORDER BY cost").values(),
  ).toEqual([[0.001], [0.001], [0.003]])
  const saved = await session.app.dispatch({
    type: 'workspace.open',
    workspaceId: first.workspaceId,
    conversationId: first.conversationId,
  })
  expect(saved).toMatchObject({
    history: { runs: [{ usage: { media: [{ cost: 0.003 }, { cost: 0.001 }] } }] },
  })
})

// 原件和页面取自同一次 view_office 渲染。只替代系统渲染回调和网关应答，不改工具或请求体。
test('Office 页图经正文库进入视觉请求，重开可回放；文本型号既不渲染也不接收历史图片', async () => {
  using fixture = sample()
  const original = readFileSync(join(import.meta.dir, 'fixtures/office.xlsx'))
  const png = readFileSync(join(import.meta.dir, 'fixtures/office.png'))
  const path = '表格.xlsx'
  const page = '统计:1'
  const mime = 'image/png'
  const visual = lookupModel('deepseek-flash', 'openai_chat_completions')
  const bodies: string[] = []
  const deltas = [
    call('show', 'view_office', { path, pages: [page] }),
    { content: '第一轮结束' },
    { content: '重开结束' },
    call('blocked', 'view_office', { path, pages: [page] }),
    { content: '文字轮次结束' },
  ]
  const stream: TextStream = async function* (body, headers) {
    const i = bodies.push(body) - 1
    yield* response(deltas[i] ?? { content: '多余请求' }, headers[REQUEST_PROGRESS_HEADER]!, 3200)
  }
  const attach = (spec: typeof visual) => {
    const s = fixture.open(stream, { model: spec })
    s.host.openTools = async () => ({ tools: officeTools })
    return s
  }
  await using first = attach(visual)
  const info = await first.app.dispatch({
    type: 'workspace.create',
    name: '页面验收',
    model: visual.id,
  })
  if (!info || !('conversationId' in info)) throw Error('未创建项目')
  const { conversationId, rootPath } = info
  const file = fixture.pathOf(rootPath, path)
  writeFileSync(file, original)
  let calls = 0
  officeRender = (raw) => {
    const req = JSON.parse(raw)
    expect(req).toMatchObject({
      op: 'office.render',
      root: rootPath,
      action: 'view',
      path,
      pages: [page],
    })
    const version = sha256(readFileSync(file))
    expect(version).toBe(sha256(original))
    calls++
    const value = {
      version,
      totalPages: 1,
      missingFonts: [],
      images: [{ key: page, label: page, mime, data: png.toString('base64') }],
    }
    queueMicrotask(() => deliverOffice(req.id, JSON.stringify({ done: true, value })))
    return '{}'
  }
  const send = {
    type: 'message.send',
    clientRequestId: 'show',
    conversationId,
    content: '核对金额',
  } as const
  expect(await first.app.dispatch(send)).toMatchObject({ status: 'done' })
  expect(calls).toBe(1)
  expect(first.events.find((e) => e.type === 'tool.finished')).toMatchObject({ status: 'success' })
  const stored = first.db
    .query<{ payload: string }, []>("SELECT payload FROM steps WHERE tool_name='view_office'")
    .get()!
  expect(stored.payload).not.toContain('iVBOR')
  expect(JSON.parse(stored.payload).outcome.data.images[0]).toMatchObject({
    mime,
    bytes: png.byteLength,
    contentHash: `sha256:${sha256(png)}`,
  })
  const imageUrls = (body: string): string[] =>
    JSON.parse(body).messages.flatMap(
      (m: { content: null | string | { image_url?: { url: string } }[] }) =>
        Array.isArray(m.content)
          ? m.content.flatMap((p) => (p.image_url ? [p.image_url.url] : []))
          : [],
    )
  const expected = `data:${mime};base64,${png.toString('base64')}`
  const names = (body: string) =>
    JSON.parse(body).tools.map((t: { function: { name: string } }) => t.function.name)
  expect(names(bodies[0]!)).toContain('view_office')
  expect(imageUrls(bodies[0]!)).toEqual([])
  expect(imageUrls(bodies[1]!).length).toBe(1)
  expect(imageUrls(bodies[1]!)[0] === expected).toBe(true)
  expect(JSON.parse(bodies[1]!).messages.at(-2)).toMatchObject({
    role: 'tool',
    tool_call_id: 'show',
  })
  expect(JSON.parse(bodies[1]!).messages.at(-1).role).toBe('user')
  await first.app.close()
  rmSync(file)
  await using second = attach(visual)
  await second.app.dispatch({ ...send, clientRequestId: 'replay', content: '回顾刚才的页面' })
  expect(imageUrls(bodies[2]!)[0] === expected).toBe(true)
  await second.app.close()
  await using text = attach(applyTransportCapabilities(visual, undefined, { vision: false }))
  await text.app.dispatch({ ...send, clientRequestId: 'text', content: '核对原件' })
  expect(calls).toBe(1)
  for (const body of bodies.slice(3)) {
    expect(names(body)).not.toContain('view_office')
    expect(names(body)).toContain('export_office_pdf')
    expect(imageUrls(body)).toEqual([])
    expect(body).not.toContain('iVBOR')
    expect(body).toContain('当前模型不接受图片输入，此图片未发送')
  }
  expect(bodies).toHaveLength(5)
  expect(text.events.find((e) => e.type === 'tool.finished')).toBeUndefined()
  expect(bodies.at(-1)).toContain('view_office 未注册')
  await text.app.close()
  await using unknown = attach({ ...visual, vision: null })
  await unknown.app.dispatch({ ...send, clientRequestId: 'unknown', content: '检查历史' })
  expect(names(bodies.at(-1)!)).not.toContain('view_office')
  expect(imageUrls(bodies.at(-1)!)).toEqual([])
  expect(bodies.at(-1)).toContain('此图片未发送')
  expect(calls).toBe(1)
}, 15000)

test('文本轮次按真实工具回执读写，重开后同号去重并沿用历史和版本', async () => {
  using fixture = sample()
  const marker = crypto.randomUUID()
  const prompt = '根据原件.txt 生成确认.txt。'
  const requests: { body: string; headers: Record<string, string> }[] = []
  const stream: TextStream = async function* (body, headers) {
    const i = requests.push({ body, headers }) - 1
    const last = JSON.parse(body).messages.at(-1)
    if (i === 0 && !body.includes(marker))
      yield* response(call('read', 'read_file', { path: '原件.txt' }), 'a')
    else if (i === 1 && last.tool_call_id === 'read' && last.content.includes(marker))
      yield* response(
        call('write', 'write_file', {
          path: '确认.txt',
          mode: 'create',
          content: `已核对 ${marker}\r\n`,
        }),
        'b',
      )
    else if (i === 2 && last.tool_call_id === 'write' && last.content.includes('确认.txt'))
      yield* response({ content: '写入成功' }, 'c')
    else if (i === 3 && body.includes('写入成功') && body.includes(marker))
      yield* response(
        call('edit', 'edit_file', {
          path: '确认.txt',
          edits: [{ old_string: '已核对', new_string: '已确认', replace_all: true }],
        }),
        'd',
      )
    else if (i === 4 && last.tool_call_id === 'edit') yield* response({ content: '编辑结束' }, 'e')
    else yield* response({ content: '样本未匹配' }, 'unexpected')
  }
  await using first = fixture.open(stream)
  const { conversationId, rootPath } = await project(first.app)
  const other = await project(first.app)
  writeFileSync(fixture.pathOf(rootPath, '原件.txt'), marker)
  writeFileSync(fixture.pathOf(other.rootPath, '原件.txt'), '乙')
  const send = {
    type: 'message.send',
    conversationId,
    clientRequestId: 'req',
    content: prompt,
  } as const
  const [run, duplicate] = await Promise.all([first.app.dispatch(send), first.app.dispatch(send)])
  expect(run).toMatchObject({ status: 'done', stopReason: 'completed', stepCount: 3 })
  expect(duplicate).toEqual(run)
  expect(requests).toHaveLength(3)
  const { db } = first
  expect(db.query('SELECT status,tool_call_id FROM steps ORDER BY seq').all()).toEqual([
    { status: 'success', tool_call_id: 'read' },
    { status: 'success', tool_call_id: 'write' },
    { status: 'done', tool_call_id: null },
  ])
  expect(db.query('SELECT COUNT(*) FROM file_reads').values()).toEqual([[2]])
  expect(db.query('SELECT COUNT(*) FROM messages').values()).toEqual([[1]])
  expect(
    db
      .query('SELECT id, cloud_request_id, status FROM provider_requests ORDER BY turn_index')
      .values(),
  ).toEqual(
    requests.map(({ headers }, i) => [
      headers[REQUEST_PROGRESS_HEADER]!,
      ['a', 'b', 'c'][i]!,
      'received',
    ]),
  )
  for (const { body, headers } of requests) {
    expect(headers[REQUEST_GROUP_HEADER]).toBe(headers[REQUEST_PROGRESS_HEADER]!)
    expect(
      headers[REQUEST_INPUT_HEADER]?.endsWith(`.${sha256(`${Bun.hash.wyhash(body)}:${prompt}`)}`),
    ).toBe(true)
    expect(body).not.toContain(rootPath)
    expect(
      JSON.parse(body).tools.map((t: { function: { name: string } }) => t.function.name),
    ).toEqual([
      'edit_file',
      'glob',
      'grep',
      'list_dir',
      'pause_run',
      'read_file',
      'read_history',
      'read_memory',
      'read_resource',
      'write_file',
      'write_memory',
      'write_todos',
    ])
  }
  const usage = db.query<{ usage_turns: string }, []>('SELECT usage_turns FROM runs').get()!
  expect(
    JSON.parse(usage.usage_turns).map((turn: { costUsd: number | null }) => turn.costUsd),
  ).toEqual([null, null, null])
  expect(readFileSync(fixture.pathOf(rootPath, '确认.txt'), 'utf8')).toBe(`已核对 ${marker}\r\n`)
  expect(readFileSync(fixture.pathOf(other.rootPath, '原件.txt'), 'utf8')).toBe('乙')
  await first.app.close()
  await using second = fixture.open(stream)
  expect(
    await second.app.dispatch({ type: 'run.lookup', conversationId, clientRequestId: 'req' }),
  ).toEqual(run)
  expect(await second.app.dispatch(send)).toEqual(run)
  expect(requests).toHaveLength(3)
  expect(
    await second.app.dispatch({ ...send, clientRequestId: 'two', content: '修改确认文件的标题' }),
  ).toMatchObject({ status: 'done' })
  expect(requests).toHaveLength(5)
  expect(readFileSync(fixture.pathOf(rootPath, '确认.txt'), 'utf8')).toBe(`已确认 ${marker}\r\n`)
  expect(readFileSync(fixture.pathOf(rootPath, '原件.txt'), 'utf8')).toBe(marker)
})

test('同名项目按编号恢复可选会话和原始历史，打开或新建会话不请求模型', async () => {
  using fixture = sample()
  let requests = 0
  const stream: TextStream = async function* () {
    requests++
    yield* response(
      requests === 1 ? call('read', 'read_file', { path: '原件.txt' }) : { content: '核对完成' },
      `response-${requests}`,
    )
  }
  await using first = fixture.open(stream)
  const a = await project(first.app)
  const b = await project(first.app)
  expect(a.workspaceId).not.toBe(b.workspaceId)
  expect(a.rootPath).not.toBe(b.rootPath)
  const marker = crypto.randomUUID()
  writeFileSync(fixture.pathOf(a.rootPath, '原件.txt'), marker)
  const run = await first.app.dispatch({
    type: 'message.send',
    conversationId: a.conversationId,
    clientRequestId: 'original',
    content: '核对原件',
  })
  if (!run || !('runId' in run)) throw Error('未生成原始轮次')
  expect(requests).toBe(2)
  const extra = await first.app.dispatch({
    type: 'conversation.create',
    workspaceId: a.workspaceId,
    model,
  })
  if (!extra || !('history' in extra)) throw Error('未创建会话')
  expect(extra.conversationId).not.toBe(a.conversationId)
  expect(extra.rootPath).toBe(a.rootPath)
  expect(extra.history.messages).toEqual([])
  await first.app.close()

  await using reopened = fixture.open(stream)
  const { app } = reopened
  const result = await app.dispatch({ type: 'workspace.list' })
  if (!result || !('workspaces' in result)) throw Error('未返回项目列表')
  expect(result.workspaces.map((w) => w.name)).toEqual(['测试项目', '测试项目'])
  const choices = (id: string) => result.workspaces.find((w) => w.workspaceId === id)!.conversations
  expect(choices(a.workspaceId).map((c) => c.conversationId)).toEqual([
    extra.conversationId,
    a.conversationId,
  ])
  expect(choices(b.workspaceId).map((c) => c.conversationId)).toEqual([b.conversationId])
  expect(choices(a.workspaceId)[1]).toMatchObject({ title: '核对原件', model })
  const open = {
    type: 'workspace.open',
    workspaceId: a.workspaceId,
    conversationId: a.conversationId,
  } as const
  const recovered = await app.dispatch(open)
  if (!recovered || !('history' in recovered)) throw Error('未恢复会话')
  expect(recovered).toMatchObject({ ...a, name: '测试项目', title: '核对原件', model })
  expect(recovered.history.messages.map((m) => m.content)).toEqual(['核对原件'])
  expect(recovered.history.runs.map((r) => r.id)).toEqual([run.runId])
  expect(recovered.history.steps.map((s) => [s.runId, s.kind, s.status])).toEqual([
    [run.runId, 'tool_action', 'success'],
    [run.runId, 'text', 'done'],
  ])
  expect(recovered.history.steps[0]?.payload).toMatchObject({
    kind: 'tool_result',
    outcome: { data: { content: marker } },
  })
  expect(recovered.history.steps[1]?.content).toBe('核对完成')
  expect(await app.dispatch({ ...open, conversationId: extra.conversationId })).toEqual(extra)
  expect(
    await app.dispatch({ ...open, workspaceId: b.workspaceId, conversationId: b.conversationId }),
  ).toMatchObject({ history: { messages: [], runs: [], steps: [] } })
  expect(reopened.events).toEqual([])
  expect(requests).toBe(2)
})

test('未选择模型或型号下架时可重开浏览，拒绝新建和发送，历史型号保持原值', async () => {
  using fixture = sample()
  let sent = 0
  const stream: TextStream = async function* () {
    sent++
    yield* response({ content: '原回复' }, 'offline')
  }
  await using initial = fixture.open(stream)
  const { workspaceId, conversationId } = await project(initial.app)
  const send = {
    type: 'message.send',
    conversationId,
    clientRequestId: 'original',
    content: '原始消息',
  } as const
  expect(await initial.app.dispatch(send)).toMatchObject({ status: 'done' })
  await initial.app.close()
  for (const selection of [{}, { model: null }]) {
    await using offline = fixture.open(stream, selection)
    const { app, db } = offline
    const listing = await app.dispatch({ type: 'workspace.list' })
    if (!listing || !('workspaces' in listing)) throw Error('缺少离线项目')
    expect(listing.workspaces[0]?.conversations[0]).toMatchObject({ conversationId, model })
    const opened = await app.dispatch({ type: 'workspace.open', workspaceId, conversationId })
    if (!opened || !('history' in opened)) throw Error('缺少离线历史')
    expect(opened.history.messages[0]?.content).toBe('原始消息')
    expect(opened.history.steps[0]?.content).toBe('原回复')
    await expect(project(app)).rejects.toThrow('未选择')
    await expect(app.dispatch({ type: 'conversation.create', workspaceId, model })).rejects.toThrow(
      '未选择',
    )
    await expect(app.dispatch({ ...send, clientRequestId: 'offline' })).rejects.toThrow('未选择')
    await expect(app.dispatch(send)).rejects.toThrow('未选择')
    expect(
      await app.dispatch({ type: 'run.lookup', conversationId, clientRequestId: 'original' }),
    ).toMatchObject({ status: 'done' })
    expect(db.query('SELECT COUNT(*) FROM messages').values()).toEqual([[1]])
    expect(db.query('SELECT COUNT(*) FROM conversations').values()).toEqual([[1]])
    expect(readdirSync(join(fixture.dir, 'projects'))).toHaveLength(1)
    expect(offline.events).toHaveLength(0)
  }
  expect(sent).toBe(1)
})

test('打开必须给出匹配的项目和会话；根目录丢失时拒绝打开或新建会话', async () => {
  using fixture = sample()
  let requests = 0
  await using session = fixture.open(async function* () {
    requests++
    yield* response({ content: '不应发送' }, 'unexpected')
  })
  const { app } = session
  const { workspaceId, conversationId, rootPath } = await project(app)
  const other = await project(app)
  const open = { type: 'workspace.open', workspaceId, conversationId } as const
  const create = { type: 'conversation.create', workspaceId, model } as const
  const original = await app.dispatch({ type: 'workspace.list' })
  for (const missing of [{ workspaceId }, { conversationId }]) {
    await expect(
      app.dispatch({ type: 'workspace.open', ...missing } as MobileCommand),
    ).rejects.toThrow('缺少')
  }
  await expect(app.dispatch({ ...open, conversationId: other.conversationId })).rejects.toThrow(
    '不属于',
  )
  await expect(app.dispatch({ ...open, workspaceId: other.workspaceId })).rejects.toThrow('不属于')
  await expect(app.dispatch({ ...create, model: 'other' })).rejects.toThrow('未选择')
  renameSync(join(fixture.dir, rootPath), join(fixture.dir, '移出的项目'))
  await expect(app.dispatch(open)).rejects.toThrow()
  await expect(app.dispatch(create)).rejects.toThrow()
  expect(await app.dispatch({ type: 'workspace.list' })).toEqual(original)
  expect(readdirSync(join(fixture.dir, 'projects'))).toHaveLength(1)
  expect(requests).toBe(0)
})

async function exercise(deltas: object[], prompt = '核对项目') {
  const fixture = sample()
  const requests: string[] = []
  const session = fixture.open(async function* (body) {
    const n = requests.push(body) - 1
    yield* response(
      deltas[n] ?? { content: '核对完成' },
      `request-${n}`,
      estimateText(body, DEFAULT_DENSITY),
    )
  })
  const projectInfo = await project(session.app)
  const send = async (content = prompt) =>
    session.app.dispatch({
      type: 'message.send',
      conversationId: projectInfo.conversationId,
      content,
      clientRequestId: crypto.randomUUID(),
    })
  return {
    ...fixture,
    ...session,
    ...projectInfo,
    send,
    requests,
    outcomes: () => session.events.flatMap((e) => (e.type === 'tool.finished' ? [e.outcome] : [])),
    async [Symbol.asyncDispose]() {
      await session.app.close()
      fixture[Symbol.dispose]()
    },
  }
}

test('项目检索只读取匹配文件，返回实际行号，拒绝越界且不授予覆盖权限', async () => {
  await using env = await exercise([
    call('a', 'glob', { pattern: '**/*.txt' }),
    call('b', 'grep', {
      pattern: '^记录[a-z]+',
      glob: '*.txt',
      context: 1,
      case_insensitive: true,
    }),
    call('c', 'grep', { path: '目录/单据.txt', pattern: '记录' }),
    call('d', 'grep', { path: '../', pattern: '记录' }),
    call('e', 'write_file', { path: '目录/单据.txt', mode: 'overwrite', content: '改写' }),
  ])
  mkdirSync(env.pathOf(env.rootPath, '目录'))
  writeFileSync(env.pathOf(env.rootPath, '目录/单据.txt'), '首行\n记录ABC\n尾行')
  writeFileSync(env.pathOf(env.rootPath, '其他.md'), '记录DEF')
  expect(await env.send()).toMatchObject({ status: 'done' })
  const [a, b, c, d, e] = env.outcomes()
  expect(a?.data?.files).toEqual(['目录/单据.txt'])
  expect(b?.data?.matches).toEqual([
    '目录/单据.txt:1-首行\n目录/单据.txt:2:记录ABC\n目录/单据.txt:3-尾行',
  ])
  expect(c?.data?.matches).toEqual(['目录/单据.txt:2:记录ABC'])
  expect(d?.errorKind).toBe('permission_denied')
  expect(e?.errorKind).toBe('stale_write')
})

test('长文本落入正文库，按字节续读和检索，历史按消息与步骤读取，不允许跨会话取回', async () => {
  const deltas: object[] = [call('read', 'read_file', { path: '长文.txt' })]
  await using env = await exercise(deltas)
  const marker = crypto.randomUUID()
  const text = `${'乙'.repeat(87381)}尾\n原始编号 ${marker}`
  writeFileSync(env.pathOf(env.rootPath, '长文.txt'), text)
  expect(await env.send('核对长文')).toMatchObject({ status: 'done' })
  const outcome = env.outcomes()[0]!
  const resource = outcome.resources?.[0]?.resourceId
  expect(resource).toBeTruthy()
  expect(outcome.data?.truncated).toBe(true)
  expect(env.requests[1]).not.toContain(marker)
  const [{ id }] = env.db.query<{ id: string }, []>('SELECT id FROM messages').all() as [
    { id: string },
  ]
  const step = env.db
    .query<{ address: string }, []>(
      "SELECT run_id||':'||id AS address FROM steps WHERE tool_name='read_file'",
    )
    .get()!
  const checks = [
    call('find', 'read_resource', { resource_id: resource, query: marker }),
    call('page', 'read_resource', { resource_id: resource, offset: 262143, length: 3 }),
    call('step', 'read_history', { step_id: step.address }),
    call('msg', 'read_history', { message_id: id }),
    call('query', 'read_history', { query: '核对长文' }),
  ]
  deltas.push({ content: '第一轮' }, ...checks)
  expect(await env.send('回查')).toMatchObject({ status: 'done' })
  const [, find, page, record, msg, query] = env.outcomes()
  expect(find?.data?.hits).toMatchObject([
    { line: 2, text: `原始编号 ${marker}`, offset: Buffer.byteLength(text) - marker.length },
  ])
  expect(page?.data?.content).toBe('尾')
  expect(record?.data?.args).toContain('长文.txt')
  expect(msg?.data?.content).toBe('核对长文')
  expect(String(query?.data?.hits)).toContain(id)
  const other = await project(env.app)
  deltas.push({ content: '第二轮' }, ...checks.slice(0, 4))
  await env.app.dispatch({
    type: 'message.send',
    conversationId: other.conversationId,
    clientRequestId: 'other',
    content: '查阅',
  })
  expect(
    env
      .outcomes()
      .slice(-4)
      .map((o) => o.errorKind),
  ).toEqual(['resource_not_found', 'resource_not_found', 'not_found', 'not_found'])
})

test('待办校验和接续使用最近成功的整表，清单未完成时循环继续，受阻时等待用户', async () => {
  const row = { content: '核实用户授权', status: 'in_progress' }
  const blocked = { ...row, status: 'blocked', blocker: 'user_only', need: '确认访问权限' }
  const deltas = [
    call('start', 'write_todos', { todos: [row] }),
    { content: '准备操作' },
    call('invalid', 'write_todos', { todos: [row, row] }),
    call('await', 'write_todos', { todos: [blocked] }),
    { content: '请确认授权' },
    call('end', 'write_todos', { todos: [{ ...row, status: 'completed' }] }),
  ]
  await using env = await exercise(deltas)
  expect(await env.send()).toMatchObject({ status: 'done', stopReason: 'awaiting_user' })
  expect(env.outcomes().map((x) => x.errorKind ?? x.status)).toEqual([
    'success',
    'invalid_tool_arguments',
    'success',
  ])
  expect(env.requests).toHaveLength(5)
  const state = await env.app.dispatch({
    type: 'workspace.open',
    workspaceId: env.workspaceId,
    conversationId: env.conversationId,
  })
  expect(state).toMatchObject({ history: { todos: [blocked] } })
  expect(await env.send('已经授权，继续')).toMatchObject({
    status: 'done',
    stopReason: 'completed',
  })
  expect(env.requests[5]).toContain('上一轮待办清单')
  expect(
    env.events.flatMap((event) => (event.type === 'todos' ? [event.todos[0]?.status] : [])),
  ).toEqual(['in_progress', 'blocked', 'completed'])
})

test('项目记忆写入项目文件，跨会话只注入首行，读取全文后按版本更新', async () => {
  const marker = crypto.randomUUID()
  const key = '交付约定'
  const write = (id: string, content: string) => call(id, 'write_memory', { key, content })
  const items = [
    write('new', `先核对\n${marker}`),
    { content: '已保存' },
    write('unread', '不应覆盖'),
    call('read', 'read_memory', { key }),
    write('update', '按时核对'),
    call('global', 'write_memory', { key, scope: 'global', content: '禁止跨项目' }),
    { content: '结束' },
  ]
  await using env = await exercise(items)
  expect(await env.send()).toMatchObject({ status: 'done' })
  const path = env.pathOf(env.rootPath, `.agents/memory/${key}.md`)
  expect(readFileSync(path, 'utf8')).toBe(`先核对\n${marker}\n`)
  const next = await env.app.dispatch({
    type: 'conversation.create',
    workspaceId: env.workspaceId,
    model,
  })
  if (!next || !('conversationId' in next)) throw Error('缺少后续会话')
  expect(
    await env.app.dispatch({
      type: 'message.send',
      conversationId: next.conversationId,
      clientRequestId: 'memory',
      content: '检查约定',
    }),
  ).toMatchObject({ status: 'done' })
  expect(env.requests[2]).toContain(`${key}：先核对`)
  expect(env.requests[2]).not.toContain(marker)
  expect(env.outcomes().map((o) => o.errorKind ?? o.status)).toEqual([
    'success',
    'stale_write',
    'success',
    'success',
    'permission_denied',
  ])
  expect(env.outcomes()[2]?.message).toContain(marker)
  expect(readFileSync(path, 'utf8')).toBe('按时核对\n')
  const other = await project(env.app)
  await env.app.dispatch({
    type: 'message.send',
    conversationId: other.conversationId,
    clientRequestId: 'another',
    content: '核对',
  })
  expect(env.requests.at(-1)).not.toContain(key)
})

test('项目记忆删除只接受已读且未变化的版本', async () => {
  const key = '删除校验'
  const remove = (id: string) => call(id, 'delete_memory', { key })
  const read = (id: string) => call(id, 'read_memory', { key })
  await using env = await exercise([
    remove('unread'),
    read('check'),
    { content: '待确认' },
    remove('stale'),
    read('again'),
    remove('ok'),
  ])
  const path = env.pathOf(env.rootPath, `.agents/memory/${key}.md`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '原始内容')
  const versions: string[] = []
  env.host.files.remove = async (root, name, expected, signal) => {
    signal?.throwIfAborted()
    const file = env.pathOf(root, name)
    expect(file).toBe(path)
    versions.push(expected)
    if (sha256(readFileSync(file)) !== expected)
      throw Object.assign(Error('已改变'), { code: 'ESTALE' })
    rmSync(file)
  }
  await env.send()
  writeFileSync(path, '变更内容')
  await env.send('核对后删除')
  expect(versions).toEqual([sha256('原始内容'), sha256('变更内容')])
  expect(env.outcomes().map((o) => o.errorKind ?? o.status)).toEqual([
    'stale_write',
    'success',
    'stale_write',
    'success',
    'success',
  ])
  expect(readdirSync(dirname(path))).toEqual([])
})

test('临时子会话执行文件工具、回执归属、续接与跨会话拒绝', async () => {
  const marker = crypto.randomUUID()
  const deltas: object[] = [
    call('new', 'subagent', { name: '核对', task: '读编号' }),
    call('read', 'read_file', { path: '编号.txt' }),
    { content: `核实 ${marker}` },
    { content: '收到' },
  ]
  await using env = await exercise(deltas)
  const trace: string[] = []
  env.host.emitSubagent = (parent, child, e) => {
    expect(parent).toBe(env.conversationId)
    trace.push(`${child}:${e.type}`)
  }
  writeFileSync(env.pathOf(env.rootPath, '编号.txt'), marker)
  expect(await env.send()).toMatchObject({ status: 'done' })
  const result = env.outcomes()[0]!
  expect(result).toMatchObject({
    status: 'success',
    data: { phase: 'done', output: `核实 ${marker}` },
  })
  const child = String(result.data?.subagentId)
  expect(trace).toContain(`${child}:tool.finished`)
  expect(env.requests[1]).not.toContain('"name":"subagent"')
  expect(env.requests[2]).toContain(marker)
  expect(env.requests[3]).toContain(marker)
  expect(
    env.db
      .query(
        `SELECT c.parent_conversation_id,r.dispatch_node_id,m.origin,json_extract(s.payload,'$.nodes.child.phase') FROM runs r JOIN steps s ON r.dispatch_step_id=s.id JOIN conversations c ON r.conversation_id=c.id JOIN messages m ON m.id=r.user_message_id WHERE c.id=?`,
      )
      .values(child),
  ).toEqual([[env.conversationId, 'child', 'subagent', 'done']])
  const resume = call('resume', 'subagent', { subagent: child, task: '再确认' })
  const history = call('history', 'read_history', { subagent: child, query: marker })
  deltas.push(resume, { content: '再次确认' }, history, { content: '完成' }, resume, history)
  await env.send('继续')
  expect(env.requests[5]).toContain(marker)
  expect(env.outcomes()[1]?.data?.subagentId).toBe(child)
  expect(env.outcomes()[2]?.data?.hits).toBeTruthy()
  const other = await project(env.app)
  await env.app.dispatch({
    type: 'message.send',
    conversationId: other.conversationId,
    clientRequestId: 'cross',
    content: '尝试续接',
  })
  expect(
    env
      .outcomes()
      .slice(-2)
      .map((x) => x.status),
  ).toEqual(['failure', 'failure'])
  expect(env.db.query('SELECT count(*) FROM runs WHERE conversation_id=?').values(child)).toEqual([
    [2],
  ])
  await expect(
    env.app.dispatch({
      type: 'message.send',
      conversationId: child,
      clientRequestId: 'direct',
      content: '越权',
    }),
  ).rejects.toThrow('所属会话')
})

test('关闭中断子任务并等待两个轮次结算，不重发子请求', async () => {
  using fixture = sample()
  const gate1 = gate()
  let requests = 0
  await using session = fixture.open(async function* (_, __, signal) {
    if (++requests === 1)
      yield* response(call('child', 'subagent', { name: '核对', task: '核对编号' }), 'root')
    else {
      yield { status: 200, headers: {} }
      gate1.release()
      await new Promise<void>((_, reject) =>
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }),
      )
    }
  })
  const childEvents: AgentEvent[] = []
  session.host.emitSubagent = (_p, _c, event) => childEvents.push(event)
  const { conversationId } = await project(session.app)
  const turn = session.app.dispatch({
    type: 'message.send',
    conversationId,
    clientRequestId: 'parent',
    content: '委托核对',
  })
  await gate1.ready
  await session.app.close()
  expect(await turn).toMatchObject({ status: 'interrupted' })
  expect(childEvents.at(-1)).toMatchObject({ type: 'run.finished', status: 'interrupted' })
  await using reopened = fixture.open(session.host.stream)
  expect(reopened.db.query('SELECT status FROM runs').values()).toEqual([
    ['interrupted'],
    ['interrupted'],
  ])
  expect(requests).toBe(2)
})

test('定时任务沿用真实仓储，忙碌和型号不符不认领，回到前台只触发一次', async () => {
  using f = sample()
  const def = lookupModel(model, 'openai_chat_completions')
  let checkDue!: (conversationId: string) => Promise<void>
  let revoked = 0
  const onScheduleTick: NonNullable<MobileHost['onScheduleTick']> = (fn) => {
    checkDue = fn
    return () => {
      revoked++
    }
  }
  const load = call('pool', 'load_tool', {
    names: ['create_schedule', 'list_schedules', 'delete_schedule'],
  })
  const create = call('add', 'create_schedule', {
    title: '核对单据',
    prompt: '读取本次单据',
    kind: 'interval',
    every_minutes: 1,
  })
  const deltas: object[] = [load, create, call('ls', 'list_schedules', {}), { content: '已登记' }]
  const requests: string[] = []
  const stream: TextStream = async function* (body) {
    const i = requests.push(body) - 1
    yield* response(
      deltas[i] ?? { content: '完成' },
      `request${i}`,
      estimateText(body, DEFAULT_DENSITY),
    )
  }
  await using first = f.open(stream, { model: def, onScheduleTick })
  const { conversationId, rootPath } = await project(first.app)
  const tick = () => checkDue(conversationId)
  const send = {
    type: 'message.send',
    conversationId,
    clientRequestId: 'create',
    content: '每分钟核对单据',
  } as const
  await first.app.dispatch(send)
  const schedule = first.db.query<{ id: string }, []>('SELECT id FROM schedules').get()!
  expect(schedule.id).toStartWith('sch_')
  expect(requests[3]).toContain(schedule.id)
  await tick()
  expect(requests.length).toBe(4)
  first.db.run('UPDATE schedules SET created_at=created_at-3600000')
  await first.app.close()
  await tick()
  expect(revoked).toBe(1)
  await using wrong = f.open(stream, {
    model: lookupModel('different', 'openai_chat_completions'),
    onScheduleTick,
  })
  await tick()
  expect(wrong.db.query('SELECT last_run_at FROM schedules').get()).toEqual({ last_run_at: null })
  await wrong.app.close()
  await using next = f.open(stream, { model: def, onScheduleTick })
  const other = await project(next.app)
  await checkDue(other.conversationId)
  expect(next.db.query('SELECT last_run_at FROM schedules').get()).toEqual({ last_run_at: null })
  const running = next.app.dispatch({ ...send, clientRequestId: 'manual', content: '手动确认' })
  await tick()
  expect(next.db.query('SELECT last_run_at FROM schedules').get()).toEqual({ last_run_at: null })
  await running
  deltas.push(
    { content: '手动完成' },
    call('report', 'write_file', { path: '本次.txt', mode: 'create', content: '已核对' }),
    { content: '完成' },
  )
  await Promise.all([tick(), tick()])
  expect(readFileSync(f.pathOf(rootPath, '本次.txt'), 'utf8')).toBe('已核对')
  expect(
    next.db
      .query('SELECT count(*) FROM messages WHERE content=? AND conversation_id=?')
      .values('读取本次单据', conversationId),
  ).toEqual([[1]])
  expect(
    next.db.query("SELECT status FROM runs WHERE client_request_id LIKE 'schedule:%'").values(),
  ).toEqual([['done']])
  const remove = call('delete', 'delete_schedule', { id: schedule.id })
  deltas.push(load, remove, { content: '其他项目' }, load, remove)
  await next.app.dispatch({
    ...send,
    conversationId: other.conversationId,
    clientRequestId: 'wrong',
  })
  expect(next.db.query('SELECT count(*) FROM schedules').values()).toEqual([[1]])
  await next.app.dispatch({ ...send, clientRequestId: 'remove' })
  expect(next.db.query('SELECT count(*) FROM schedules').values()).toEqual([[0]])
})

test('宿主只读 Git 支持省略路径及单文件比较，拒绝越界和无效类型', async () => {
  const git = (id: string, action: string, path?: unknown) => call(id, 'read_git', { action, path })
  await using env = await exercise([
    git('branch', 'branches'),
    git('log', 'log'),
    git('index', 'staged'),
    git('status', 'diff'),
    git('change', 'diff', 'item.txt'),
    git('escape', 'diff', '../outside'),
    git('invalid', 'diff', []),
    git('meta', 'diff', '.git/config'),
  ])
  const cwd = env.pathOf(env.rootPath, '.')
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'core.autocrlf', 'false'],
    ['add', 'item.txt'],
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'local receipt'],
  ]) {
    if (args[0] === 'add') writeFileSync(join(cwd, 'item.txt'), '原始\n')
    const proc = Bun.spawnSync(['git', ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, 'no-global'), GIT_CONFIG_NOSYSTEM: '1' },
    })
    if (proc.exitCode) throw Error(proc.stderr.toString())
  }
  writeFileSync(join(cwd, 'item.txt'), '修改\n')
  let opened = 0
  env.host.openTools = async () => ({
    tools: [
      gitTool((root, signal) => {
        opened++
        return {
          signal,
          check(path) {
            if (path.startsWith('.git/')) throw Error('不允许读取内部文件')
          },
          list: (path) => env.host.files.list(root, path, signal),
          async read(path) {
            try {
              return readFileSync(env.pathOf(root, path))
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
              throw e
            }
          },
          hash: (data, width) =>
            createHash(width === 20 ? 'sha1' : 'sha256')
              .update(data)
              .digest('hex'),
        }
      }),
    ],
  })
  await env.send()
  const calls = env.outcomes()
  expect(calls.map((x) => x.errorKind ?? x.status)).toEqual([
    'success',
    'success',
    'success',
    'success',
    'success',
    'permission_denied',
    'permission_denied',
    'failure',
  ])
  expect(calls[0]?.message).toContain('* main')
  expect(calls[1]?.message).toContain('local receipt')
  expect(calls[4]?.message).toContain('-原始\n+修改')
  expect(opened).toBe(6)
})

test('MCP 按宿主注册的工具定义调用本地 HTTP 服务，未注册名称和缺参不发送', async () => {
  const text = crypto.randomUUID()
  const received: unknown[] = []
  using server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response(null, { status: 204 })
      const { method, params, id } = (await req.json()) as {
        method: string
        params: { arguments: { text: string }; protocolVersion: string }
        id?: number
      }
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize')
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'local', version: '1' },
        })
      if (method === 'server/discover') return reply({ capabilities: { tools: {} } })
      if (method === 'tools/list')
        return reply({
          tools: [
            {
              name: 'bytes',
              description: '统计 UTF-8 字节',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
              },
            },
          ],
        })
      if (method === 'tools/call') {
        received.push(params.arguments)
        return reply({
          content: [{ type: 'text', text: `字节数 ${Buffer.byteLength(params.arguments.text)}` }],
        })
      }
      return new Response(null, { status: 202 })
    },
  })
  const key = 'mcp__local__bytes'
  await using env = await exercise([
    call('missing', key, {}),
    call('unknown', 'mcp__other__bytes', { text }),
    call('outside', key, { text, path: '../outside' }),
    call('count', key, { text: `文${text}` }),
  ])
  env.host.openTools = async (_w, _c, signal) => {
    const reg = await loadMcpServers(
      { error: null, servers: { local: { transport: 'http', url: server.url.href } } },
      env.dir,
      { signal },
    )
    return { tools: reg.toolSpecs, release: reg.stopAll }
  }
  await env.send()
  expect(env.outcomes().map((x) => x.errorKind ?? x.status)).toEqual([
    'invalid_tool_arguments',
    'permission_denied',
    'success',
  ])
  expect(
    env.db.query("SELECT COUNT(*) FROM steps WHERE tool_name='mcp__other__bytes'").values(),
  ).toEqual([[0]])
  expect(received).toEqual([{ text: `文${text}` }])
  expect(env.requests.at(-1)).toContain(`字节数 ${Buffer.byteLength(`文${text}`)}`)
})

for (const interrupt of [false, true]) {
  test(`自动摘要${interrupt ? '关闭等待结算且不写投影' : '按原型号记账，重开后从原始历史续查'}`, async () => {
    using f = sample()
    const spec = applyTransportCapabilities(
      lookupModel(model, 'openai_chat_completions', Date.now(), 'deepseek-flash'),
      undefined,
      { contextWindow: 32000, maxOutputTokens: 4096 },
    )
    const options = { model: spec, effort: 'high' as const }
    const summary = crypto.randomUUID()
    const entered = gate(),
      aborted = gate(),
      release = gate()
    const requests: string[] = []
    let messageId = ''
    let page: { resource_id: string; offset: number } | undefined
    let summaries = 0
    const stream: TextStream = async function* (body, headers, signal) {
      const index = requests.push(body)
      const request = JSON.parse(body)
      const tokens = estimateText(body, spec.density)
      const id = headers[REQUEST_PROGRESS_HEADER]!
      if (!request.tools?.length) {
        summaries++
        if (interrupt) {
          yield { status: 200, headers: { 'x-qywork-request-id': id } }
          entered.release()
          await new Promise<void>((resolve) =>
            signal!.addEventListener(
              'abort',
              () => {
                aborted.release()
                resolve()
              },
              { once: true },
            ),
          )
          await release.ready
          signal!.throwIfAborted()
        }
        yield* response(
          {
            content: `## 当前状态与未解决\n核对编号 ${summary}。\n## 关键发现与结论\n以原始记录为准。`,
          },
          id,
          tokens,
        )
      } else if (page && request.messages.at(-1).role === 'user')
        yield* response(call('tail', 'read_resource', page), id, tokens)
      else if (messageId && request.messages.at(-1).role === 'user')
        yield* response(call('recover', 'read_history', { message_id: messageId }), id, tokens)
      else yield* response({ content: `收到第 ${index} 项。` }, id, tokens)
    }
    await using session = f.open(stream, options)
    const { conversationId } = await project(session.app)
    const original = `第一批 ${crypto.randomUUID()}：${'原始数据。'.repeat(1200)}`
    const send = (content: string) =>
      session.app.dispatch({
        type: 'message.send',
        conversationId,
        clientRequestId: crypto.randomUUID(),
        content,
      })
    const ready = entered.ready.then(() => true)
    for (let i = 0; i < 10 && !summaries; i++) {
      const task = send(i ? `批次 ${i}：${'本批内容。'.repeat(1200)}` : original)
      if (await Promise.race([ready, task.then(() => false)])) {
        let closed = false
        const closing = session.app.close().then(() => {
          closed = true
        })
        await aborted.ready
        await Bun.sleep(0)
        expect(closed).toBe(false)
        release.release()
        expect(await task).toMatchObject({ status: 'interrupted' })
        await closing
      } else expect(await task).toMatchObject({ status: 'done' })
    }
    expect(summaries).toBeGreaterThan(0)
    await session.app.close()
    await using next = f.open(stream, options)
    const { db } = next
    const attempts = db
      .query("SELECT status,model FROM provider_requests WHERE purpose='summary'")
      .values()
    expect(attempts).toEqual(
      Array.from({ length: summaries }, () => [interrupt ? 'uncertain' : 'received', model]),
    )
    for (const req of requests)
      expect(JSON.parse(req)).toMatchObject({
        model,
        reasoning_effort: 'high',
        thinking: { type: 'enabled' },
      })
    const manifest = db.query('SELECT compaction_manifest FROM conversations').get()
    if (interrupt) {
      expect(manifest).toEqual({ compaction_manifest: null })
      return
    }
    expect(JSON.stringify(manifest)).toContain(summary)
    expect(requests.at(-1)).toContain(summary)
    expect(requests.at(-1)).not.toContain(original)
    messageId = db
      .query<{ id: string }, [string]>('SELECT id FROM messages WHERE content=?')
      .get(original)!.id
    await next.app.dispatch({
      type: 'message.send',
      conversationId,
      clientRequestId: 'read-again',
      content: '读取第一批原文',
    })
    expect(requests.at(-2)).toContain(summary)
    expect(requests.at(-2)).not.toContain(original)
    const recovered = next.events.find((e) => e.type === 'tool.finished')
    if (!recovered || recovered.type !== 'tool.finished')
      throw Error(`未取得回查结果：${next.events.map((e) => e.type)}`)
    const body = String(recovered.outcome.data?.content ?? '')
    expect(recovered.status).toBe('success')
    if (!recovered.outcome.data?.truncated) {
      expect(body === original).toBe(true)
      return
    }
    const resource_id = recovered.outcome.resources?.[0]?.resourceId
    if (!resource_id) throw Error('没有续读地址')
    page = { resource_id, offset: Buffer.byteLength(body) }
    expect(recovered.outcome.message).toContain(`offset=${page.offset}`)
    await next.app.dispatch({
      type: 'message.send',
      conversationId,
      clientRequestId: 'read-tail',
      content: '继续读取余下原文',
    })
    const last = next.events.findLast((e) => e.type === 'tool.finished')
    expect(last?.type === 'tool.finished' && body + last.outcome.data?.content === original).toBe(
      true,
    )
  }, 20000)
}

function gate() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  return { ready, release }
}

for (const closing of [false, true]) {
  test(`openTools 初始化期间${closing ? '关闭' : '停止'}传递本轮信号并等待清理`, async () => {
    using f = sample()
    await using s = f.open(() => {
      throw Error('不应发起模型请求')
    })
    const { conversationId, workspaceId } = await project(s.app)
    const entered = gate(),
      clean = gate(),
      release = gate()
    let source: string | undefined
    s.host.openTools = async (w, c, signal) => {
      expect([w, c]).toEqual([workspaceId, conversationId])
      entered.release()
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            source = signal.reason.source
            resolve()
          },
          { once: true },
        ),
      )
      return {
        tools: [],
        release: async () => {
          clean.release()
          await release.ready
        },
      }
    }
    const task = Promise.allSettled([
      s.app.dispatch({
        type: 'message.send',
        conversationId,
        clientRequestId: 'init',
        content: '准备',
      }),
    ])
    await entered.ready
    let done = false
    const stop = (
      closing ? s.app.close() : s.app.dispatch({ type: 'conversation.interrupt', conversationId })
    ).then(() => {
      done = true
    })
    await clean.ready
    expect(source).toBe(closing ? 'consumer_closed' : 'user')
    expect(done).toBe(false)
    expect(s.db.query('SELECT count(*) FROM runs').values()).toEqual([[0]])
    release.release()
    await stop
    expect((await task)[0]?.status).toBe('rejected')
    expect(s.events).toHaveLength(0)
  })
}

test('流式停止后不重发请求，同号查询和重开均返回已提交的中断状态', async () => {
  using fixture = sample()
  const receiving = gate()
  let count = 0
  const stream: TextStream = async function* (_body, _headers, signal) {
    count++
    yield { status: 200, headers: { 'x-qywork-request-id': 'in-flight' } }
    receiving.release()
    await new Promise<void>((_, reject) =>
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }),
    )
  }
  await using first = fixture.open(stream)
  const { conversationId } = await project(first.app)
  const send = {
    type: 'message.send',
    conversationId,
    clientRequestId: 'stop',
    content: '测试中断',
  } as const
  const task = first.app.dispatch(send)
  await receiving.ready
  await expect(first.app.dispatch({ ...send, clientRequestId: 'other' })).rejects.toThrow(
    '正在执行',
  )
  await first.app.dispatch({ type: 'conversation.interrupt', conversationId })
  const result = await task
  expect(result).toMatchObject({ status: 'interrupted', stopReason: 'user_interrupt' })
  expect(first.db.query('SELECT status,cloud_request_id FROM provider_requests').values()).toEqual([
    ['uncertain', 'in-flight'],
  ])
  await first.app.close()
  await using second = fixture.open(stream)
  expect(await second.app.dispatch(send)).toEqual(result)
  expect(count).toBe(1)
})

test('建行前停止不产生运行，项目登记失败只撤销本次空目录', async () => {
  using fixture = sample()
  await using session = fixture.open(async function* () {
    yield* response({ content: '不应发送' }, 'unexpected')
  })
  const { app, db } = session
  const { conversationId } = await project(app)
  const task = app.dispatch({
    type: 'message.send',
    conversationId,
    clientRequestId: 'before',
    content: '准备',
  })
  const interrupted = app.dispatch({ type: 'conversation.interrupt', conversationId })
  expect((await Promise.allSettled([task]))[0]?.status).toBe('rejected')
  await interrupted
  expect(
    await app.dispatch({ type: 'run.lookup', conversationId, clientRequestId: 'before' }),
  ).toBeNull()
  expect(db.query('SELECT COUNT(*) FROM messages').values()).toEqual([[0]])
  db.run('PRAGMA query_only = true')
  await expect(project(app)).rejects.toThrow()
  expect(readdirSync(join(fixture.dir, 'projects'))).toHaveLength(1)
})

for (const committed of [false, true]) {
  test(`文件${committed ? '提交后' : '提交前'}关闭须等待宿主确认，不重放写入`, async () => {
    using fixture = sample()
    const entered = gate()
    const finish = gate()
    let requests = 0
    await using session = fixture.open(async function* () {
      requests++
      yield* response(
        call('write', 'write_file', { path: '成品.txt', mode: 'create', content: '提交' }),
        'a',
      )
    })
    const { host, app } = session
    const { conversationId, rootPath } = await project(app)
    const write = host.files.write
    host.files.write = async (...args) => {
      const saved = committed ? await write(...args) : null
      entered.release()
      await finish.ready
      return saved ?? write(...args)
    }
    const task = app.dispatch({
      type: 'message.send',
      conversationId,
      clientRequestId: 'cancel',
      content: '写入',
    })
    await entered.ready
    let closed = false
    const close = app.close().then(() => {
      closed = true
    })
    await Bun.sleep(0)
    expect(closed).toBe(false)
    finish.release()
    expect(await task).toMatchObject({ status: 'interrupted' })
    await close
    expect(readdirSync(join(fixture.dir, rootPath))).toEqual(committed ? ['成品.txt'] : [])
    await using reopened = fixture.open(host.stream)
    expect(reopened.db.query('SELECT COUNT(*) FROM file_reads').values()).toEqual([
      [committed ? 1 : 0],
    ])
    expect(reopened.db.query("SELECT COUNT(*) FROM steps WHERE status='running'").values()).toEqual(
      [[0]],
    )
    expect(
      reopened.db.query("SELECT json_extract(interruption_detail,'$.source') FROM runs").values(),
    ).toEqual([['consumer_closed']])
    expect(requests).toBe(1)
  })
}

test('越界和版本过期不产生写入，新建重名返回实际路径', async () => {
  using fixture = sample()
  const output = '清单.txt'
  const calls = [
    call('r', 'read_file', { path: output }),
    call('w', 'write_file', { path: output, mode: 'overwrite', content: '覆盖' }),
    call('e', 'edit_file', {
      path: output,
      edits: [{ old_string: '乙', new_string: '修改', replace_all: true }],
    }),
    call('outside', 'write_file', { path: '../越界.txt', mode: 'create', content: '越界' }),
    call('conflict', 'write_file', {
      path: output,
      mode: 'create',
      on_conflict: 'error',
      content: '重名',
    }),
    call('create', 'write_file', { path: output, mode: 'create', content: '新文件' }),
    call('list', 'list_dir', {}),
  ]
  let i = 0
  await using session = fixture.open(async function* () {
    if (i === 1) writeFileSync(fixture.pathOf(rootPath, output), '乙')
    yield* response(calls[i++] ?? { content: '结束' }, `request${i}`)
  })
  const { conversationId, rootPath } = await project(session.app)
  writeFileSync(fixture.pathOf(rootPath, output), '甲')
  await session.app.dispatch({
    type: 'message.send',
    conversationId,
    clientRequestId: 'versions',
    content: '逐项核对',
  })
  const results = session.events.flatMap((event) =>
    event.type === 'tool.finished' ? [event.outcome] : [],
  )
  expect(results.map((r) => r.errorKind ?? r.status)).toEqual([
    'success',
    'stale_write',
    'stale_write',
    'permission_denied',
    'file_exists',
    'success',
    'success',
  ])
  expect(results[5]?.data).toEqual({ path: '清单-2.txt' })
  expect(readFileSync(fixture.pathOf(rootPath, output), 'utf8')).toBe('乙')
  expect(readFileSync(fixture.pathOf(rootPath, '清单-2.txt'), 'utf8')).toBe('新文件')
  expect(readdirSync(join(fixture.dir, 'projects'))).toHaveLength(1)
})
