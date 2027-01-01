/** 本机画布通过原文件桥调用；模拟文件与媒体宿主，画布解析、编辑和取消均使用生产实现。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { ToolContext } from '@qywork/agent/loop'
import {
  addVersions,
  applyCanvasOps,
  emptyCanvas,
  parseCanvas,
  serializeCanvas,
} from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { canvasTools, dispatchCanvas } from '../Local/canvas.ts'
import { deliver } from '../Local/native.ts'

const root = '/projects/13ce826d-9960-4e15-bb11-f65203956b30'
const path = '镜头.canvas.json'
const files = new Map<string, string>()
const versions = new Map<string, string>()
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const bridge = globalThis as typeof globalThis & { __qyNative?: (raw: string) => string }
const prev = bridge.__qyNative
let hold: (() => void) | undefined
let request: Record<string, unknown>
const media: Record<string, unknown>[] = []
const ctx = {
  workspaceRoot: root,
  signal: new AbortController().signal,
  port: (key: unknown) =>
    key === FileReadPort
      ? {
          mark: (name: string, v: string) => versions.set(name, v),
          seen: (name: string) => versions.get(name),
        }
      : null,
} as unknown as ToolContext
const run = (name: string, args: Record<string, unknown> = {}) =>
  canvasTools.find((t) => t.name === name)!.fn({ path, ...args }, ctx)
const manual = (action: string, args: Record<string, unknown> = {}) =>
  dispatchCanvas({ type: 'canvas', action, root, path, requestId: 'manual', ...args })
function current() {
  const parsed = parseCanvas(files.get(path)!)
  if (!parsed.ok) throw Error(parsed.error)
  return parsed.doc
}
beforeEach(() => {
  hold = undefined
  media.length = 0
  files.clear()
  versions.clear()
  files.set('镜头.mp4', 'video')
  bridge.__qyNative = (raw) => {
    const input = JSON.parse(raw)
    queueMicrotask(() => {
      const { id, op } = input
      const reply = (value: unknown) => deliver(id, JSON.stringify({ value, done: true }))
      const fail = (code: string) =>
        deliver(id, JSON.stringify({ failure: { code, message: code } }))
      if (op === 'cancel') {
        fail('ECANCELED')
        return
      }
      expect(input.root).toBe(root)
      if (op === 'list') return reply([...files.keys()].map((name) => ({ name, kind: 'file' })))
      const original = files.get(input.path)
      if (op === 'read')
        return original === undefined
          ? fail('ENOENT')
          : reply({ text: original, version: sha(original) })
      if (input.expected !== null && (original === undefined || input.expected !== sha(original)))
        return fail('ESTALE')
      if (op === 'write') {
        if (original !== undefined && input.expected === null) return fail('EEXIST')
        files.set(input.path, input.text)
        return reply({ path: input.path, version: sha(input.text) })
      }
      expect(op).toBe('canvas.media')
      media.push(input)
      request = input
      if (hold) return hold()
      const dest =
        input.action === 'capture_canvas_frame' ? 'generated/镜头_1s.png' : 'generated/成片.mp4'
      const doc = input.text.replace(`generated/${input.token}.${dest.split('.').at(-1)}`, dest)
      files.set(input.path, doc)
      files.set(dest, 'bytes')
      reply({ path: dest, version: sha(doc) })
    })
    return '{}'
  }
})
afterEach(() => {
  if (prev) bridge.__qyNative = prev
  else delete bridge.__qyNative
})
const ops = [
  { op: 'add_file', path: '镜头.mp4', ref: '$video' },
  {
    op: 'add_timeline',
    name: '成片',
    clips: [
      { path: '镜头.mp4', in: 1, out: 2 },
      { path: '镜头.mp4', in: 0, out: 1 },
    ],
  },
]
async function seed() {
  expect((await run('create_canvas')).status).toBe('success')
  expect((await run('edit_canvas', { ops })).status).toBe('success')
}
test('画布版本与本机文件版本共用，重名不覆盖，手动与 Agent 读写同一格式', async () => {
  await seed()
  const original = files.get(path)!
  expect((await run('create_canvas')).status).toBe('failure')
  expect(files.get(path)).toBe(original)
  expect(versions.get(path)).toBe(sha(original))
  const menu = await manual('read_canvas')
  expect(menu).toMatchObject({
    version: sha(original),
    cards: [
      { name: '镜头', kind: 'video' },
      { name: '成片', kind: 'timeline' },
    ],
  })
  const frame = await manual('capture_canvas_frame', { node: '镜头', at: 1, version: menu.version })
  if (!('nodeId' in frame)) throw Error('取帧没有返回新卡编号')
  expect(current().nodes.at(-1)).toMatchObject({ id: frame.nodeId, path: 'generated/镜头_1s.png' })
  expect(request).toMatchObject({ source: '镜头.mp4', at: 1, label: '1s', expected: sha(original) })
  expect((await run('export_timeline', { node: '成片' })).errorKind).toBe('stale_write')
  await run('read_canvas')
  const movie = await run('export_timeline', { node: '成片' })
  expect(movie.status).toBe('success')
  expect(current().nodes.at(-1)).toMatchObject({
    id: movie.data?.nodeId,
    path: 'generated/成片.mp4',
  })
  expect(request).toMatchObject({ muted: false, clips: ops[1]!.clips })
  expect(versions.get(path)).toBe(sha(files.get(path)!))
  await expect(manual('export_timeline', { node: '成片', version: menu.version })).rejects.toThrow(
    '当前画布版本',
  )
  expect(media).toHaveLength(2)
})
test('拒绝越界、失效版本、无视频结果、无效时刻与不存在的素材，不改变画布', async () => {
  await seed()
  const original = files.get(path)!
  for (const item of ['../跨项目.mp4', '/设备.mp4', 'a\\b.mp4', '.qy/a.mp4', '丢失.mp4']) {
    expect((await run('edit_canvas', { ops: [{ op: 'add_file', path: item }] })).status).toBe(
      'failure',
    )
  }
  for (const at of [-1, Number.NaN, null])
    expect((await run('capture_canvas_frame', { node: '镜头', at })).status).toBe('failure')
  expect((await run('export_timeline', { node: '镜头' })).status).toBe('failure')
  await expect(manual('read_canvas', { path: `../${path}` })).rejects.toThrow()
  expect(files.get(path)).toBe(original)
  const change = applyCanvasOps(emptyCanvas(), [
    { op: 'add_generate', output: 'video', name: '尚未生成' },
  ])
  if (!change.ok) throw Error(change.error)
  files.set(path, serializeCanvas(change.doc))
  expect((await run('edit_canvas', { ops })).errorKind).toBe('stale_write')
  await run('read_canvas')
  expect((await run('capture_canvas_frame', { node: '尚未生成', at: 0 })).status).toBe('failure')
  expect(media).toEqual([])
})
test('重开已有画布只截取当前视频版本；切换到待取回版本后禁止使用旧片', async () => {
  const initial = applyCanvasOps(
    emptyCanvas(),
    [{ op: 'add_generate', name: '镜头', output: 'video' }],
    () => 'card',
  )
  if (!initial.ok) throw Error(initial.error)
  const made = {
    prompt: '镜头',
    provider: 'test',
    model: 'video',
    params: {},
    inputs: [],
    at: '2026-12-31T00:00:00Z',
  }
  const versions = [
    { id: 'now', path: 'generated/新片.mp4', made },
    { id: 'old', path: 'generated/旧片.mp4', made },
    { id: 'pending', path: 'generated/新片.task.json', made },
  ]
  const existing = addVersions(initial.doc, 'card', versions)
  if (!existing.ok) throw Error(existing.error)
  files.set(path, serializeCanvas(existing.doc))
  expect((await run('read_canvas')).status).toBe('success')
  expect((await run('capture_canvas_frame', { node: 'card', at: 0 })).status).toBe('success')
  expect(request).toMatchObject({ source: 'generated/新片.mp4', at: 0, label: '首帧' })
  expect(current().nodes[0]).toMatchObject({ current: 'now', versions })
  const board = current()
  const node = board.nodes[0]!
  if (node.type !== 'generate') throw Error('原卡被替换')
  node.current = 'pending'
  files.set(path, serializeCanvas(board))
  const menu = await manual('read_canvas')
  await expect(
    manual('capture_canvas_frame', { version: menu.version, node: 'card', at: 1 }),
  ).rejects.toThrow('没有可读取的视频')
  expect(media).toHaveLength(1)
})

test('菜单和 Agent 按同一版时间线交付静音与片段，不接受模型指定项目根或输出地址', async () => {
  await seed()
  const timeline = current().nodes.find((node) => node.type === 'timeline')!
  const update = await run('edit_canvas', { ops: [{ op: 'update', id: timeline.id, muted: true }] })
  expect(update.status).toBe('success')
  const original = files.get(path)!
  const result = await run('export_timeline', {
    node: timeline.id,
    root: '/projects/other',
    destination: '../改写.mp4',
  })
  expect(result.status).toBe('success')
  expect(request).toMatchObject({
    root,
    path,
    expected: sha(original),
    muted: true,
    clips: ops[1]!.clips,
  })
  expect(request).not.toHaveProperty('destination')
  files.set(path, original)
  await manual('export_timeline', { node: timeline.id, version: sha(original) })
  expect(request).toMatchObject({
    root,
    path,
    expected: sha(original),
    muted: true,
    clips: ops[1]!.clips,
  })
  expect(media).toHaveLength(2)
})

test('菜单取消仅撤销原项目本次请求，晚到结果不能发布', async () => {
  await seed()
  const original = files.get(path)!
  const { version } = await manual('read_canvas')
  const started = new Promise<void>((resolve) => {
    hold = resolve
  })
  const outcome = manual('export_timeline', { version, node: '成片' }).catch(
    (e: Error) => e.message,
  )
  await started
  expect(await manual('cancel', { root: 'other' })).toEqual({ cancelled: false })
  expect(await manual('cancel')).toEqual({ cancelled: true })
  expect(await outcome).toBe('ECANCELED')
  deliver(Number(request.id), JSON.stringify({ done: true, value: { path: 'generated/成片.mp4' } }))
  expect(files.get(path)).toBe(original)
  expect(await manual('cancel')).toEqual({ cancelled: false })
})
