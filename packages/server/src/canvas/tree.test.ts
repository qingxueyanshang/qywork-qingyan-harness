/** 画布服务、HTTP 入口与工具共用授权目录。只替代安卓宿主，保留 treeFs 的真实字节交接。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import {
  type AgentEvent,
  applyCanvasOps,
  type CanvasView,
  emptyCanvas,
  serializeCanvas,
} from '@qywork/core'
import { Store, upsertWorkspace } from '@qywork/store'
import { CanvasPort, registerBuiltinTools, treeFs } from '@qywork/tools'
import { type ApiDeps, handleApi } from '../api/index.ts'
import { canvasPort } from './port.ts'
import { CanvasService } from './service.ts'

const id = 'a'.repeat(64)
const path = '画板.canvas.json'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const home = process.env.QYWORK_HOME
const socket = process.env.QYWORK_HOST_SOCKET
const originalFetch = globalThis.fetch
let root: string
let original: string
let dir: string
let store: Store
let workspaceId: string
let service: CanvasService
let events: AgentEvent[]
let beforeWrite: (() => Promise<void>) | undefined
let revoked = false

async function entry(abs: string) {
  const info = await stat(abs)
  return {
    name: basename(abs),
    kind: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    mtimeMs: info.mtimeMs,
  }
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'qy-canvas-tree-')))
  original = join(dir, 'original')
  await mkdir(original)
  store = new Store({ path: ':memory:' })
  Object.defineProperty(process, 'platform', { value: 'android' })
  process.env.QYWORK_HOME = dir
  process.env.QYWORK_HOST_SOCKET = join(dir, 'socket')
  root = treeFs.root(id)
  workspaceId = upsertWorkspace(store, root, '分镜').id
  await mkdir(root, { recursive: true })
  await writeFile(join(root, path), '内部文件')
  events = []
  beforeWrite = undefined
  revoked = false
  service = new CanvasService({ publish: (e) => events.push(e) })
  globalThis.fetch = (async (url, init) => {
    expect(url).toBe('http://host/tree')
    const req = JSON.parse(String(init?.body))
    expect(req.id).toBe(id)
    expect(req.path).not.toMatch(/(?:^|\/)\.\.(?:\/|$)|^\/|\\/)
    const fail = (code: string) => Response.json({ code, message: code }, { status: 403 })
    if (revoked) return fail('EACCES')
    const abs = join(original, req.path)
    try {
      if (req.op === 'stat') return Response.json(await entry(abs))
      if (req.op === 'list')
        return Response.json(
          await Promise.all((await readdir(abs)).map((n) => entry(join(abs, n)))),
        )
      if (req.op === 'mkdir') await mkdir(abs)
      else if (req.op === 'delete') {
        if (!req.path || !abs.startsWith(join(dir, 'original') + sep))
          throw new Error('删除路径无效')
        await rm(abs, { recursive: true })
      } else {
        const transfer = join(dir, 'tree-transfer', req.file)
        if (req.op === 'read') {
          const bytes = await readFile(abs)
          const start = req.offset ?? 0
          await writeFile(transfer, bytes.subarray(start, start + (req.length ?? bytes.length)), {
            flag: 'wx',
          })
        } else if (req.op === 'write') {
          await beforeWrite?.()
          if (
            req.expected &&
            req.expected !==
              createHash('sha256')
                .update(await readFile(abs))
                .digest('hex')
          )
            return fail('ESTALE')
          await writeFile(abs, await readFile(transfer), { flag: req.expected ? 'w' : 'wx' })
        } else throw new Error(req.op)
      }
      return Response.json({})
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!code) throw err
      return fail(code)
    }
  }) as typeof fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.defineProperty(process, 'platform', platform)
  if (home === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = home
  if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
  else process.env.QYWORK_HOST_SOCKET = socket
  await service.stop()
  store.close()
  expect(await readdir(root)).toEqual([path])
  expect(await readFile(join(root, path), 'utf8')).toBe('内部文件')
  expect(await readdir(join(dir, 'tree-transfer')).catch(() => [])).toEqual([])
})

async function api(action: string, body?: unknown) {
  const url = new URL(`http://localhost/api/canvas${action}`)
  url.searchParams.set('ws', workspaceId)
  const request = new Request(
    url.href,
    body === undefined
      ? {}
      : { method: 'POST', body: body instanceof Uint8Array ? body : JSON.stringify(body) },
  )
  return (await handleApi(url, request, { store, canvas: service } as ApiDeps))!
}

test('新建和列表以原目录为准，内部同名文件不参与重名判断', async () => {
  const made = await api('/new', { path })
  expect(made.status).toBe(200)
  expect(await readFile(join(original, path), 'utf8')).toBe(serializeCanvas(emptyCanvas()))
  expect((await api('/new', { path })).status).toBe(409)
  const port = canvasPort(service, { root, id: 'ws' })
  const nested = await port.create('资料/100%20.canvas.json')
  expect(nested).toBe('资料/100%20.canvas.json')
  expect((await port.list()).sort()).toEqual([nested, path].sort())
  const list = (await (await api('/list')).json()) as {
    canvases: { path: string; modifiedAt: number }[]
  }
  expect(list.canvases).toHaveLength(2)
  expect(list.canvases).toContainEqual({
    path,
    modifiedAt: (await stat(join(original, path))).mtimeMs,
  })
  expect((await port.read(nested)).path).toBe(nested)
  const now = new Date(2026, 0, 1)
  await service.docs.create(root, { now })
  expect(await service.docs.create(root, { now })).toEndWith('-2.canvas.json')
})

test('原件在提交前发生变化时重新应用编辑，撤销不覆盖外部修改', async () => {
  const file = join(original, path)
  await writeFile(file, JSON.stringify(emptyCanvas()))
  const outside = applyCanvasOps(emptyCanvas(), [
    { op: 'add_generate', output: 'image', name: '外部' },
  ])
  if (!outside.ok) throw new Error(outside.error)
  beforeWrite = async () => {
    beforeWrite = undefined
    await writeFile(file, serializeCanvas(outside.doc))
  }
  const res = await api('/ops', {
    path,
    ops: [{ op: 'add_generate', output: 'image', name: '本次' }],
  })
  expect(res.status).toBe(200)
  const { step } = (await res.json()) as { step: { before: string; after: string } }
  expect((await service.docs.read(root, path)).doc.nodes.map((n) => n.name)).toEqual([
    '外部',
    '本次',
  ])
  expect((await api('/restore', { path, from: step.after, to: step.before })).status).toBe(200)
  expect(await readFile(file, 'utf8')).toBe(serializeCanvas(outside.doc))
  expect((await api('/restore', { path, from: step.after, to: step.before })).status).toBe(409)
  expect(events.filter((e) => e.type === 'file.changed')).toHaveLength(2)
  revoked = true
  expect((await api('/new', { path: '拒绝.canvas.json' })).status).toBe(403)
  expect((await api('/list')).status).toBe(403)
  expect((await api(`?path=${path}`)).status).toBe(403)
  expect((await api('/ops', { path, ops: [{ op: 'add_generate', output: 'image' }] })).status).toBe(
    403,
  )
  expect(await readFile(file, 'utf8')).toBe(serializeCanvas(outside.doc))
  expect(await readdir(original)).toEqual([path])
})

function tools() {
  const registry = new ToolRegistry()
  const ports = new Ports([provide(CanvasPort, canvasPort(service, { root, id: workspaceId }))])
  registerBuiltinTools(registry, ports)
  const context: ToolContext = {
    workspaceRoot: root,
    conversationId: 'cv_canvas',
    runId: 'rn_canvas',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: ports.get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
  return (name: string, args: Record<string, unknown>) => registry.execute(name, args, context)
}

test('画布工具从原目录读取操作文件和摘录，外部修改与删除反映在引用中', async () => {
  const run = tools()
  expect((await run('create_canvas', { path })).status).toBe('success')
  expect((await run('read_canvas', {})).data).toEqual({ canvases: [path] })
  const source = join(original, '台词.md')
  await writeFile(source, '对白：你好。')
  await writeFile(
    join(original, '操作.json'),
    JSON.stringify([
      { op: 'add_file', path: '台词.md', name: '开场', excerpt: { start: '你好', end: '。' } },
      { op: 'add_generate', output: 'image', name: '镜头', prompt: '@[开场]' },
    ]),
  )
  const edit = await run('edit_canvas', { path, ops_path: '操作.json' })
  expect(edit.status).toBe('success')
  expect((await run('read_canvas', { path })).message).toContain('开场')
  const view = await service.docs.read(root, path)
  expect(view.doc.nodes).toHaveLength(2)
  expect(await readFile(join(original, path), 'utf8')).toBe(serializeCanvas(view.doc))
  const card = view.doc.nodes[0]!.id
  expect(view.states[card]?.state).toBe('normal')
  expect(view.references).toBeUndefined()
  expect((await service.docs.textsOf(root, view.doc, card)).get(card)).toBe('对白：你好。')
  await writeFile(source, '对白：再见。')
  expect((await service.docs.read(root, path)).references?.[card]).toBeDefined()
  expect((await service.docs.textReferences(root, '台词.md')).join('')).toContain('引用失效')
  await rm(source)
  expect((await service.docs.read(root, path)).states[card]?.state).toBe('missing')
})

const png = Buffer.from('89504e470d0a1a0a0000000d494844520000028000000168000000000000000000', 'hex')

test('上传、重复上传与页面截图只在原目录保存，引用随资源变化更新', async () => {
  await writeFile(join(original, path), serializeCanvas(emptyCanvas()))
  const upload = () => api(`/upload?path=${path}&name=图.png&x=3&y=4`, png)
  const response = await upload()
  expect(response.status).toBe(200)
  const first = (await response.json()) as { path: string; nodeId: string }
  expect(first.path).toBe('uploads/图.png')
  expect(await readFile(join(original, first.path))).toEqual(png)
  expect(await (await upload()).json()).toMatchObject({ path: 'uploads/图-2.png' })
  await writeFile(join(original, '页.html'), '<img src="uploads/图.png">')
  const result = await api('/ops', { path, ops: [{ op: 'add_file', path: '页.html' }] })
  expect(result.status).toBe(200)
  const view = (await result.json()) as CanvasView
  const card = view.doc.nodes[0]!
  expect(card).toMatchObject({ path: first.path, h: Math.round((card.w * 360) / 640) })
  expect(view.states[first.nodeId]?.state).toBe('normal')
  expect(view.revisions?.[first.path]).toBe(
    String((await stat(join(original, first.path))).mtimeMs),
  )
  expect(view.revisions?.['页.html']).toEndWith(`|${view.revisions?.[first.path]}`)
  const pageId = view.doc.nodes.at(-1)!.id
  const frame = await api(`/frame?path=${path}&nodeId=${pageId}&label=截图`, png)
  expect(frame.status).toBe(200)
  const shot = (await frame.json()) as { path: string; nodeId: string }
  expect(shot.path).toStartWith('generated/')
  expect(await readFile(join(original, shot.path))).toEqual(png)
  await rm(join(original, first.path))
  const updated = (await (await api(`?path=${path}`)).json()) as CanvasView
  expect(updated.states[first.nodeId]?.state).toBe('missing')
  expect(updated.states[shot.nodeId]?.state).toBe('normal')
  expect(updated.revisions?.['页.html']).toEndWith('|')
  expect(
    (await api('/import', { path, files: [join(root, path)], near: { x: 0, y: 0 } })).status,
  ).toBe(403)
  expect((await api('/export/start', { path, nodeId: pageId })).status).toBe(403)
})

test('导入画布在原目录选择新目录并保留同名文件，失败只清理本次创建的内容', async () => {
  const source = join(dir, '素材.png')
  await writeFile(source, png)
  await writeFile(join(original, '作品'), '旧文件')
  const files = [{ source, path: '图/素材.png' }]
  const imported = await service.docs.importDoc(root, '作品', files, (folder) => {
    const result = applyCanvasOps(emptyCanvas(), [
      { op: 'add_file', path: `${folder}/图/素材.png` },
    ])
    if (!result.ok) throw new Error(result.error)
    return result.doc
  })
  expect(imported).toBe('作品-2/作品.canvas.json')
  expect(await readFile(join(original, '作品-2/图/素材.png'))).toEqual(png)
  const view = await service.docs.read(root, imported)
  expect(view.states[view.doc.nodes[0]!.id]?.state).toBe('normal')
  await expect(
    service.docs.importDoc(root, '作品', files, () => {
      throw new Error('拒绝导入')
    }),
  ).rejects.toThrow('拒绝导入')
  expect(await readFile(join(original, '作品'), 'utf8')).toBe('旧文件')
  expect((await readdir(original)).sort()).toEqual(['作品', '作品-2'])
})

test('时间线校验原视频的时长，越界操作不改原件，视频移除后显示缺失', async () => {
  const bytes = Buffer.alloc(116)
  bytes.writeUInt32BE(116, 0)
  bytes.write('moov', 4)
  bytes.writeUInt32BE(108, 8)
  bytes.write('mvhd', 12)
  bytes.writeUInt32BE(1000, 28)
  bytes.writeUInt32BE(5000, 32)
  await writeFile(join(original, '片段.mp4'), bytes)
  await service.docs.create(root, { path })
  const timeline = (out: number) =>
    api('/ops', { path, ops: [{ op: 'add_timeline', clips: [{ path: '片段.mp4', in: 0, out }] }] })
  const over = await timeline(6)
  expect(over.status).toBe(422)
  expect(await over.text()).toContain('时长为 5 秒')
  expect(await readFile(join(original, path), 'utf8')).toBe(serializeCanvas(emptyCanvas()))
  const result = await timeline(5)
  expect(result.status).toBe(200)
  const view = (await result.json()) as CanvasView
  const timelineId = view.doc.nodes[0]!.id
  expect(view.states[timelineId]?.state).toBe('normal')
  await rm(join(original, '片段.mp4'))
  expect((await service.docs.read(root, path)).states[timelineId]?.state).toBe('missing')
})

test('生成端口桩收到原件的图片和最新文本，任务记录与结果只写入原目录', async () => {
  const port = canvasPort(service, { id: workspaceId, root })
  await port.create(path)
  await writeFile(join(original, '素材.png'), png)
  await writeFile(join(original, '旁白.md'), '原稿')
  const { refs } = await service.docs.apply(root, path, [
    { op: 'add_file', path: '素材.png', ref: '$p' },
    { op: 'add_file', path: '旁白.md', ref: '$t' },
    { op: 'add_generate', output: 'image', prompt: '@[$t] @[$p]', ref: '$g' },
  ])
  await writeFile(join(original, '旁白.md'), '修改后的旁白')
  const result = await port.run(
    path,
    refs.$g!,
    {
      displayName: () => undefined,
      parameterTable: () => '',
      generate: async (call) => {
        expect(call.prompt).toContain('修改后的旁白')
        expect(call.inputs).toHaveLength(1)
        expect(Buffer.from(call.inputs[0]!.bytes)).toEqual(png)
        await call.onTask?.({ provider: 'test', model: 'stub', taskId: 'task-a' })
        const view = await port.read(path)
        const [task] = Object.values(view.tasks ?? {})
        expect(task?.taskId).toBe('task-a')
        expect(await readFile(join(original, task!.record), 'utf8')).toContain('task-a')
        return {
          ok: true,
          provider: 'test',
          model: 'stub',
          files: [{ bytes: png, mime: 'image/png' }],
        }
      },
    },
    new AbortController().signal,
  )
  if (!result.ok) throw new Error(result.message)
  const out = result.outputs[0]!
  expect(await readFile(join(original, out.path))).toEqual(png)
  expect(await readdir(join(original, 'generated'))).toEqual([basename(out.path)])
  const saved = await service.docs.read(root, path)
  expect(saved.states[refs.$g!]?.state).toBe('normal')
  expect(saved.tasks).toBeUndefined()
  expect(await readFile(join(original, path), 'utf8')).toBe(serializeCanvas(saved.doc))
})

test('任务等待期间撤权，结束运行状态并保留原件中待取回的任务记录', async () => {
  const port = canvasPort(service, { id: workspaceId, root })
  await port.create(path)
  const { refs } = await port.edit(path, [
    { op: 'add_generate', output: 'video', prompt: '测试', ref: '$v' },
  ])
  const result = await port.run(
    path,
    refs.$v!,
    {
      displayName: () => undefined,
      parameterTable: () => '',
      generate: async (call) => {
        await call.onTask?.({ provider: 'test', model: 'stub', taskId: 'task-b' })
        revoked = true
        return { ok: false, message: '本地等待结束', pendingTaskId: 'task-b' }
      },
    },
    new AbortController().signal,
  )
  revoked = false
  expect(result.ok).toBe(false)
  expect(service.runs.busyIn(workspaceId)).toBe(false)
  expect(Object.values((await port.read(path)).tasks ?? {}).map((task) => task.taskId)).toEqual([
    'task-b',
  ])
})

test('写入授权被撤回不覆盖原件，不发布成功事件，也不在内部目录建立副本', async () => {
  const before = serializeCanvas(emptyCanvas())
  await writeFile(join(original, path), before)
  beforeWrite = async () => {
    throw Object.assign(new Error('访问被拒绝'), { code: 'EACCES' })
  }
  expect((await api('/ops', { path, ops: [{ op: 'add_generate', output: 'image' }] })).status).toBe(
    403,
  )
  expect((await api(`/upload?path=${path}&name=图.png&x=1&y=1`, png)).status).toBe(403)
  expect(await readFile(join(original, path), 'utf8')).toBe(before)
  expect(await readdir(join(original, 'uploads'))).toEqual([])
  expect(events).toEqual([])
})
