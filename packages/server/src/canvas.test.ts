/**
 * 覆盖画布服务的 `canvas/docs.ts`（串行写入、改名前重新读取、写入失败不遗留不完整文件、路径边界、撤销与重做、
 * 时间线片段核对）、`canvas/states.ts`（节点状态）、`canvas/assets.ts`（取帧与上传）与 `canvas/exports.ts`（时间线导出的上传会话）。
 * 生成、取回与通知时序由 `canvas-run.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentEvent,
  addVersions,
  applyCanvasOps,
  type CanvasDoc,
  emptyCanvas,
  parseCanvas,
  serializeCanvas,
} from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { CanvasFailure, type CanvasIo } from './canvas/docs.ts'
import { exportBytes } from './canvas/export.test-helper.ts'
import { CanvasService } from './canvas/service.ts'

const PATH = 'board.canvas.json'

async function workspace(doc: CanvasDoc = emptyCanvas()): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qywork-canvas-'))
  await mkdir(join(root, '角色'), { recursive: true })
  for (let i = 0; i < 60; i++) await writeFile(join(root, '角色', `${i}.png`), 'png')
  await writeFile(join(root, PATH), serializeCanvas(doc))
  return root
}

function service(io?: Partial<CanvasIo>): { svc: CanvasService; events: AgentEvent[] } {
  const events: AgentEvent[] = []
  return {
    svc: new CanvasService({ publish: (e) => events.push(e), ...(io ? { io } : {}) }),
    events,
  }
}

async function onDisk(root: string): Promise<CanvasDoc> {
  const r = parseCanvas(await readFile(join(root, PATH), 'utf8'))
  if (!r.ok) throw new Error(r.error)
  return r.doc
}

function withNodes(count: number): CanvasDoc {
  const r = applyCanvasOps(
    emptyCanvas(),
    Array.from({ length: count }, (_, i) => ({ op: 'add_file' as const, path: `角色/${i}.png` })),
  )
  if (!r.ok) throw new Error(r.error)
  return r.doc
}

async function failure(p: Promise<unknown>): Promise<CanvasFailure> {
  try {
    await p
  } catch (err) {
    if (err instanceof CanvasFailure) return err
    throw err
  }
  throw new Error('应当失败')
}

describe('画布服务：写入', () => {
  test('同一画布并发 50 次移动与 50 次新建，100 条全部保留', async () => {
    const seed = withNodes(10)
    const root = await workspace(seed)
    const { svc } = service()
    const moved = seed.nodes.map((n) => n.id)
    await Promise.all([
      ...Array.from({ length: 50 }, (_, i) =>
        svc.docs.apply(root, PATH, [{ op: 'update', id: moved[i % 10]!, x: 1000 + i }]),
      ),
      ...Array.from({ length: 50 }, (_, i) =>
        svc.docs.apply(root, PATH, [{ op: 'add_file', path: `角色/${10 + i}.png`, name: `n${i}` }]),
      ),
    ])
    const doc = await onDisk(root)
    expect(doc.nodes).toHaveLength(60)
    for (let i = 0; i < 50; i++) expect(doc.nodes.some((n) => n.name === `n${i}`)).toBe(true)
    // 每个节点的最后一次移动属于 i = 40..49 这一轮。
    for (const [k, id] of moved.entries()) {
      expect(doc.nodes.find((n) => n.id === id)?.x).toBe(1040 + k)
    }
  })

  test('写入期间读取同一画布，按提交顺序取得完整文档', async () => {
    const root = await workspace()
    const { svc } = service()
    const write = svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/0.png', name: '画面' }])
    const read = svc.docs.read(root, PATH)
    const [saved, view] = await Promise.all([write, read])
    expect(view.doc.nodes).toEqual(saved.doc.nodes)
    expect(view.doc.nodes[0]?.name).toBe('画面')
  })

  test('两次操作之间外部改写文件，第二次基于新内容', async () => {
    const root = await workspace()
    const { svc } = service()
    await svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/0.png', name: '界面' }])
    const outside = applyCanvasOps(await onDisk(root), [
      { op: 'add_file', path: '角色/1.png', name: '外部' },
    ])
    if (!outside.ok) throw new Error(outside.error)
    await writeFile(join(root, PATH), serializeCanvas(outside.doc))
    await svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/2.png', name: '再一次' }])
    expect((await onDisk(root)).nodes.map((n) => n.name)).toEqual(['界面', '外部', '再一次'])
  })

  test('读取后、改名前外部改写文件，外部改动与本次操作均保留', async () => {
    const root = await workspace()
    let injected = false
    const { svc } = service({
      writeFile: async (p, t) => {
        await writeFile(p, t, 'utf8')
        if (injected || !p.endsWith('.part')) return
        injected = true
        const outside = applyCanvasOps(await onDisk(root), [
          { op: 'add_file', path: '角色/1.png', name: '外部' },
        ])
        if (!outside.ok) throw new Error(outside.error)
        await writeFile(join(root, PATH), serializeCanvas(outside.doc))
      },
    })
    await svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/0.png', name: '本次' }])
    expect(injected).toBe(true)
    expect((await onDisk(root)).nodes.map((n) => n.name).sort()).toEqual(['外部', '本次'])
  })

  test('写入中途抛出错误时不遗留 .part，原文件字节不变', async () => {
    const root = await workspace(withNodes(1))
    const before = await readFile(join(root, PATH), 'utf8')
    const { svc, events } = service({
      writeFile: async (p, t) => {
        await writeFile(p, t.slice(0, 10), 'utf8')
        throw new Error('磁盘满')
      },
    })
    await expect(
      svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/1.png' }]),
    ).rejects.toThrow('磁盘满')
    expect(await readFile(join(root, PATH), 'utf8')).toBe(before)
    expect((await readdir(root)).some((f) => f.endsWith('.part'))).toBe(false)
    expect(events).toHaveLength(0)
  })

  test('JSON 无效时操作被拒绝且文件字节不变', async () => {
    const root = await workspace()
    await writeFile(join(root, PATH), '{"version":1,')
    const { svc } = service()
    const err = await failure(svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/0.png' }]))
    expect(err.status).toBe(422)
    expect(err.message).toContain('格式错误')
    expect(await readFile(join(root, PATH), 'utf8')).toBe('{"version":1,')
  })

  test('工作区外、`..`、不存在的路径均被拒绝', async () => {
    const root = await workspace()
    const outside = await mkdtemp(join(tmpdir(), 'qywork-outside-'))
    await writeFile(join(outside, 'x.png'), 'png')
    const { svc } = service()
    expect(
      (
        await failure(
          svc.docs.apply(root, PATH, [{ op: 'add_file', path: join(outside, 'x.png') }]),
        )
      ).status,
    ).toBe(422)
    expect(
      (await failure(svc.docs.apply(root, PATH, [{ op: 'add_file', path: '../x.png' }]))).status,
    ).toBe(422)
    expect(
      (await failure(svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/没有.png' }])))
        .status,
    ).toBe(422)
    expect((await failure(svc.docs.read(root, '../other.canvas.json'))).status).toBe(404)
    expect((await failure(svc.docs.read(root, '角色/0.png'))).status).toBe(422)
  })

  test('反斜杠路径规范化为正斜杠相对路径', async () => {
    const root = await workspace()
    const { svc } = service()
    const { doc } = await svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色\\3.png' }])
    expect(doc.nodes[0]).toMatchObject({ type: 'file', path: '角色/3.png' })
  })

  test('写盘时发送一条 changes 为空的 file.changed；没有变化时不写盘也不发送', async () => {
    const root = await workspace(withNodes(1))
    const { svc, events } = service()
    const id = (await onDisk(root)).nodes[0]!.id
    const { step } = await svc.docs.apply(root, PATH, [{ op: 'update', id, x: 5 }])
    expect(events).toEqual([
      {
        type: 'file.changed',
        runId: null,
        changes: [],
        canvas: { path: PATH, revision: step.after },
      },
    ])
    await svc.docs.apply(root, PATH, [{ op: 'update', id, x: 5 }])
    expect(events).toHaveLength(1)
  })

  test('新建画布：在工作区根按时间命名，重名加序号', async () => {
    const root = await workspace()
    const { svc } = service()
    const now = new Date(2026, 8, 29, 10, 0, 0)
    expect(await svc.docs.create(root, { now })).toBe('canvas-20260929-100000.canvas.json')
    expect(await svc.docs.create(root, { now })).toBe('canvas-20260929-100000-2.canvas.json')
    const view = await svc.docs.read(root, 'canvas-20260929-100000-2.canvas.json')
    expect(view.doc.nodes).toEqual([])
  })

  test('指定名称创建父目录，保留字面百分号；并发创建同名文件仅一次成功，不覆盖内容', async () => {
    const root = await workspace()
    const { svc, events } = service()
    const path = '分镜/完成%20/第1集.canvas.json'
    const results = await Promise.allSettled([
      svc.docs.create(root, { path }),
      svc.docs.create(root, { path }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'file.changed')).toHaveLength(1)
    expect((await svc.docs.read(root, path)).doc.nodes).toEqual([])
    await svc.docs.apply(root, path, [{ op: 'add_generate', output: 'image', prompt: '保留我' }])
    const saved = await readFile(join(root, path), 'utf8')
    await expect(svc.docs.create(root, { path })).rejects.toThrow('已存在')
    expect(await readFile(join(root, path), 'utf8')).toBe(saved)
  })

  test('创建拒绝错误后缀、越界、受保护目录与通向工作区外的目录链接', async () => {
    const root = await workspace()
    const outside = await mkdtemp(join(tmpdir(), 'qywork-canvas-outside-'))
    const { svc } = service()
    await expect(svc.docs.create(root, { path: 'a.json' })).rejects.toThrow('.canvas.json')
    await expect(svc.docs.create(root, { path: join(outside, 'a.canvas.json') })).rejects.toThrow()
    await expect(svc.docs.create(root, { path: '../outside.canvas.json' })).rejects.toThrow()
    await expect(svc.docs.create(root, { path: '.qy/a.canvas.json' })).rejects.toThrow()
    await symlink(outside, join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(svc.docs.create(root, { path: 'outside/a.canvas.json' })).rejects.toThrow()
    expect(await readdir(outside)).toEqual([])
  })
})

describe('画布服务：节点状态', () => {
  test('缺失、空、待取回、正常', async () => {
    let doc = withNodes(1)
    const gen = applyCanvasOps(doc, [{ op: 'add_generate', output: 'video' }])
    if (!gen.ok) throw new Error(gen.error)
    doc = gen.doc
    const video = doc.nodes[1]!.id
    const root = await workspace(doc)
    const { svc } = service()
    const file = doc.nodes[0]!.id

    let view = await svc.docs.read(root, PATH)
    expect(view.states[file]).toEqual({ state: 'normal' })
    expect(view.states[video]).toEqual({ state: 'empty' })

    await rm(join(root, '角色', '0.png'))
    view = await svc.docs.read(root, PATH)
    expect(view.states[file]).toEqual({ state: 'missing' })

    // 替换路径后恢复正常。
    await svc.docs.apply(root, PATH, [{ op: 'update', id: file, path: '角色/1.png' }])
    expect((await svc.docs.read(root, PATH)).states[file]).toEqual({ state: 'normal' })

    // 一版正常的旧产物 + 一版仍在远端的任务记录。
    await writeFile(join(root, 'old.mp4'), 'mp4')
    const made = { prompt: '', provider: 'q', model: 'm', params: {}, inputs: [], at: 't' }
    await svc.docs.mutate(root, PATH, (d) =>
      addVersions(d, video, [{ id: 'old', path: 'old.mp4', made }]),
    )
    await svc.docs.mutate(root, PATH, (d) =>
      addVersions(d, video, [{ id: 'task', path: 'x.task.json', made }]),
    )
    expect((await svc.docs.read(root, PATH)).states[video]).toEqual({
      state: 'pending',
      version: 'task',
    })

    // 当前版本切换到已有成片时正常展示，其他待取回版本不能覆盖成片的状态。
    await svc.docs.apply(root, PATH, [{ op: 'update', id: video, current: 'old' }])
    expect((await svc.docs.read(root, PATH)).states[video]).toEqual({
      state: 'normal',
    })

    await svc.docs.apply(root, PATH, [{ op: 'remove', id: video, version: 'task' }])
    expect((await svc.docs.read(root, PATH)).states[video]).toEqual({ state: 'normal' })
  })

  test('卡片显示内容所依据的文件附带版本：同一路径改写后随之变化，文件不存在时为空', async () => {
    const gen = applyCanvasOps(withNodes(2), [
      { op: 'add_generate', output: 'audio' },
      { op: 'add_timeline', clips: [{ path: 'clip.mp4', in: 0, out: 1 }] },
    ])
    if (!gen.ok) throw new Error(gen.error)
    const made = { prompt: '', provider: 'q', model: 'm', params: {}, inputs: [], at: 't' }
    // 第一个版本成为当前版本；其他版本不显示在卡片上，不列出。
    const versioned = addVersions(gen.doc, gen.doc.nodes[2]!.id, [
      { id: 'a', path: 'voice.mp3', made },
      { id: 'b', path: 'other.mp3', made },
    ])
    if (!versioned.ok) throw new Error(versioned.error)
    const root = await workspace(versioned.doc)
    await writeFile(join(root, 'voice.mp3'), 'mp3')
    await writeFile(join(root, 'other.mp3'), 'mp3')
    await writeFile(join(root, 'clip.mp4'), 'mp4')
    await utimes(join(root, 'voice.mp3'), 1000, 1000)
    await utimes(join(root, 'clip.mp4'), 4000, 4000)
    await utimes(join(root, '角色', '0.png'), 2000, 2000)
    await rm(join(root, '角色', '1.png'))
    const { svc } = service()

    expect((await svc.docs.read(root, PATH)).revisions).toEqual({
      '角色/0.png': '2000000',
      '角色/1.png': '',
      'voice.mp3': '1000000',
      'clip.mp4': '4000000',
    })

    // 原地改写同一路径的文件：路径不变，版本变化。
    await writeFile(join(root, 'voice.mp3'), 'shorter')
    await utimes(join(root, 'voice.mp3'), 3000, 3000)
    expect((await svc.docs.read(root, PATH)).revisions?.['voice.mp3']).toBe('3000000')
  })

  test('Art 页面的版本包含其引用的图片：图片被改写或补齐时页面版本变化，图片同样列出', async () => {
    const r = applyCanvasOps(emptyCanvas(), [{ op: 'add_file', path: '页面/首页.html' }])
    if (!r.ok) throw new Error(r.error)
    const root = await workspace(r.doc)
    await mkdir(join(root, '页面'), { recursive: true })
    await writeFile(
      join(root, '页面', '首页.html'),
      '<img src="../角色/0.png"><img src="缺少.png"><img src="https://example.com/x.png">',
    )
    await utimes(join(root, '页面', '首页.html'), 1000, 1000)
    await utimes(join(root, '角色', '0.png'), 2000, 2000)
    const { svc } = service()

    expect((await svc.docs.read(root, PATH)).revisions).toEqual({
      '页面/首页.html': '1000000|2000000|',
      '角色/0.png': '2000000',
      '页面/缺少.png': '',
    })

    await writeFile(join(root, '角色', '0.png'), 'png2')
    await utimes(join(root, '角色', '0.png'), 3000, 3000)
    await writeFile(join(root, '页面', '缺少.png'), 'png')
    await utimes(join(root, '页面', '缺少.png'), 4000, 4000)
    expect((await svc.docs.read(root, PATH)).revisions?.['页面/首页.html']).toBe(
      '1000000|3000000|4000000',
    )
  })

  /**
   * 键序按卡片顺序、其后按各页面引用的图片顺序，与读取与 stat 的完成先后无关。
   * 原始失败形状：并行读取完成即写入，体积小的页面先读取完成，其引用的图片排在前面，同一份画布两次读取的 JSON 键序可能不同。
   */
  test('版本表的键序按卡片与引用顺序确定', async () => {
    const r = applyCanvasOps(emptyCanvas(), [
      { op: 'add_file', path: '页面/大.html' },
      { op: 'add_file', path: '页面/小.html' },
    ])
    if (!r.ok) throw new Error(r.error)
    const root = await workspace(r.doc)
    await mkdir(join(root, '页面'), { recursive: true })
    // 前一个页面体积大，读取晚于后一个页面完成。
    await writeFile(join(root, '页面', '大.html'), `<img src="甲.png">${' '.repeat(32 << 20)}`)
    await writeFile(join(root, '页面', '小.html'), '<img src="乙.png">')
    const { svc } = service()
    expect(Object.keys((await svc.docs.read(root, PATH)).revisions ?? {})).toEqual([
      '页面/大.html',
      '页面/小.html',
      '页面/甲.png',
      '页面/乙.png',
    ])
  })
})

describe('画布服务：撤销与重做', () => {
  test('撤销恢复编辑前的文档、重做恢复编辑后的文档；已删除的生成卡片连同版本一起恢复', async () => {
    const seeded = applyCanvasOps(emptyCanvas(), [
      { op: 'add_generate', ref: '$g', output: 'image', name: '图片1', x: 0, y: 0 },
    ])
    if (!seeded.ok) throw new Error(seeded.error)
    const withVersion = addVersions(seeded.doc, seeded.refs.$g!, [
      {
        id: 'v1',
        path: 'generated/1.png',
        made: {
          prompt: '猫',
          provider: 'p',
          model: 'm',
          params: {},
          inputs: [],
          at: '2026-09-30T00:00:00Z',
        },
      },
    ])
    if (!withVersion.ok) throw new Error(withVersion.error)
    const root = await workspace(withVersion.doc)
    const { svc } = service()
    const card = seeded.refs.$g!
    const removed = await svc.docs.apply(root, PATH, [{ op: 'remove', id: card }])
    expect((await onDisk(root)).nodes).toHaveLength(0)

    const undone = await svc.docs.restore(root, PATH, removed.step.after, removed.step.before)
    const back = (await onDisk(root)).nodes[0]
    expect(back).toMatchObject({ id: card, current: 'v1' })
    expect(undone.after).toBe(removed.step.before)

    await svc.docs.restore(root, PATH, removed.step.before, removed.step.after)
    expect((await onDisk(root)).nodes).toHaveLength(0)
  })

  test('期间被其他来源修改时拒绝撤销（409），不覆盖；记录中没有的指纹返回 404', async () => {
    const root = await workspace()
    const { svc } = service()
    const first = await svc.docs.apply(root, PATH, [
      { op: 'add_generate', output: 'image', x: 0, y: 0 },
    ])
    await svc.docs.apply(root, PATH, [{ op: 'add_generate', output: 'video', x: 300, y: 0 }])
    await expect(
      svc.docs.restore(root, PATH, first.step.after, first.step.before),
    ).rejects.toMatchObject({ status: 409 })
    expect((await onDisk(root)).nodes).toHaveLength(2)
    await expect(
      svc.docs.restore(root, PATH, first.step.after, '0000000000000000'),
    ).rejects.toMatchObject({
      status: 404,
    })
  })
})

describe('画布服务：上传', () => {
  const BYTES = new Uint8Array([1, 2, 3])

  test('按原名写入 uploads/，重名加 -2；第一个以给定点为中心，第二个排在第一个右侧', async () => {
    const root = await workspace()
    const { svc } = service()
    const first = await svc.assets.upload(root, PATH, '小满 正面.png', BYTES, {
      near: { x: 232.5, y: 164.5 },
    })
    expect(first.path).toBe('uploads/小满 正面.png')
    const second = await svc.assets.upload(root, PATH, '小满 正面.png', BYTES, {
      beside: first.nodeId,
    })
    expect(second.path).toBe('uploads/小满 正面-2.png')
    const doc = await onDisk(root)
    const a = doc.nodes.find((n) => n.id === first.nodeId)!
    const b = doc.nodes.find((n) => n.id === second.nodeId)!
    expect(a).toMatchObject({ type: 'file', x: 120, y: 80, w: 225, h: 169 })
    expect(b.x).toBeGreaterThan(a.x + a.w)
    expect(new Uint8Array(await readFile(join(root, first.path)))).toEqual(BYTES)
  })

  test('节点的框按文件头读取的比例确定：上传与从文件树拖入使用同一条路径', async () => {
    const root = await workspace()
    const { svc } = service()
    const head = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
    head.writeUInt32BE(13, 8)
    head.write('IHDR', 12, 'latin1')
    head.writeUInt32BE(1536, 16)
    head.writeUInt32BE(1024, 20)
    const wide = await svc.assets.upload(root, PATH, '横图.png', new Uint8Array(head), {
      near: { x: 0, y: 0 },
    })
    // 从文件树拖入经由同一条核验路径。
    await writeFile(
      join(root, '竖图.png'),
      (() => {
        const b = Buffer.from(head)
        b.writeUInt32BE(1024, 16)
        b.writeUInt32BE(1536, 20)
        return b
      })(),
    )
    const { refs } = await svc.docs.apply(root, PATH, [
      { op: 'add_file', ref: '$t', path: '竖图.png' },
    ])
    const doc = await onDisk(root)
    const box = (id: string) => {
      const n = doc.nodes.find((x) => x.id === id)!
      return { w: n.w, h: n.h }
    }
    expect(box(wide.nodeId)).toEqual({ w: 254, h: 169 })
    expect(box(refs.$t!)).toEqual({ w: 169, h: 254 })
  })

  test('系统拖入：工作区中的文件直接引用，工作区外的文件复制到 uploads/；不存在时返回 404、目录返回 422', async () => {
    const root = await workspace()
    await mkdir(join(root, '角色'), { recursive: true })
    await writeFile(join(root, '角色', '小满.png'), 'png')
    const outside = await mkdtemp(join(tmpdir(), 'qywork-outside-'))
    await writeFile(join(outside, '街景.png'), 'street')
    const { svc } = service()
    const ids = await svc.assets.importPaths(
      root,
      PATH,
      [join(root, '角色', '小满.png'), join(outside, '街景.png')],
      { x: 0, y: 0 },
    )
    const doc = await onDisk(root)
    const paths = ids.map((id) => (doc.nodes.find((n) => n.id === id) as { path: string }).path)
    expect(paths).toEqual(['角色/小满.png', 'uploads/街景.png'])
    expect(await readFile(join(root, 'uploads', '街景.png'), 'utf8')).toBe('street')
    await expect(
      svc.assets.importPaths(root, PATH, [join(outside, '没有.png')], { x: 0, y: 0 }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      svc.assets.importPaths(root, PATH, [outside], { x: 0, y: 0 }),
    ).rejects.toMatchObject({
      status: 422,
    })
    await rm(outside, { recursive: true, force: true })
  })

  test('未登记的类型保持原扩展名', async () => {
    const root = await workspace()
    const { svc } = service()
    const r = await svc.assets.upload(root, PATH, '剧本.md', BYTES, { near: { x: 0, y: 0 } })
    expect(r.path).toBe('uploads/剧本.md')
  })

  test('文件名含路径分隔符或为 .. 时返回 422，不落盘', async () => {
    const root = await workspace()
    const { svc } = service()
    for (const name of ['../x.png', 'a/b.png', 'a\\b.png', '..']) {
      await expect(
        svc.assets.upload(root, PATH, name, BYTES, { near: { x: 0, y: 0 } }),
      ).rejects.toMatchObject({
        status: 422,
      })
    }
    expect((await onDisk(root)).nodes).toHaveLength(0)
    expect(await readdir(root)).not.toContain('uploads')
  })
})

describe('画布服务：取帧', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])

  async function withVideo(): Promise<{ root: string; video: string }> {
    const r = applyCanvasOps(emptyCanvas(), [
      { op: 'add_file', ref: '$v', path: 'clip.mp4', name: '视频1', x: 100, y: 40, w: 300, h: 169 },
    ])
    if (!r.ok) throw new Error(r.error)
    const root = await workspace(r.doc)
    await writeFile(join(root, 'clip.mp4'), 'mp4')
    return { root, video: r.refs.$v! }
  }

  test('保存为 generated/<视频名>_尾帧.png，重名加 -2；节点位于视频右侧，第二帧在同一行排在第一帧右侧', async () => {
    const { root, video } = await withVideo()
    const { svc } = service()
    const first = await svc.assets.captureFrame(root, PATH, video, '尾帧', PNG)
    expect(first.path).toBe('generated/视频1_尾帧.png')
    const second = await svc.assets.captureFrame(root, PATH, video, '尾帧', PNG)
    expect(second.path).toBe('generated/视频1_尾帧-2.png')
    const doc = await onDisk(root)
    const node = doc.nodes.find((n) => n.id === first.nodeId)!
    expect(node).toMatchObject({ type: 'file', path: 'generated/视频1_尾帧.png', x: 448, y: 40 })
    const next = doc.nodes.find((n) => n.id === second.nodeId)!
    expect(next).toMatchObject({ x: node.x + node.w + 48, y: 40 })
    expect(new Uint8Array(await readFile(join(root, first.path)))).toEqual(PNG)
  })

  test('按时刻截取的帧名称带小数点，仍保存为 .png', async () => {
    const { root, video } = await withVideo()
    const { svc } = service()
    expect((await svc.assets.captureFrame(root, PATH, video, '1.6s', PNG)).path).toBe(
      'generated/视频1_1.6s.png',
    )
  })

  test('Art 节点的截图保存为 generated/<节点名>_截图.png，放在该节点右侧', async () => {
    const root = await workspace()
    await mkdir(join(root, 'generated'), { recursive: true })
    await writeFile(join(root, 'generated', '白模.html'), '<html></html>')
    const { svc } = service()
    const { refs } = await svc.docs.apply(root, PATH, [
      { op: 'add_file', ref: '$p', path: 'generated/白模.html', x: 0, y: 0 },
    ])
    const shot = await svc.assets.captureFrame(root, PATH, refs.$p!, '截图', PNG)
    expect(shot.path).toBe('generated/白模_截图.png')
    const node = (await onDisk(root)).nodes.find((n) => n.id === shot.nodeId)!
    expect(node.x).toBeGreaterThan(0)
  })

  test('不是 PNG 时返回 422；不是视频节点时返回 422，均不落盘', async () => {
    const { root, video } = await withVideo()
    const { svc } = service()
    expect(
      (await failure(svc.assets.captureFrame(root, PATH, video, '首帧', new Uint8Array([1, 2]))))
        .status,
    ).toBe(422)
    const other = await svc.docs.apply(root, PATH, [{ op: 'add_file', path: '角色/0.png' }])
    const image = other.doc.nodes.at(-1)!.id
    expect((await failure(svc.assets.captureFrame(root, PATH, image, '首帧', PNG))).status).toBe(
      422,
    )
    expect((await readdir(root)).includes('generated')).toBe(false)
  })
})

describe('画布服务：时间线导出', () => {
  const MP4 = new Uint8Array(exportBytes())

  async function withTimeline(idleMs?: number) {
    const root = await workspace()
    const svc = new CanvasService({
      publish: () => {},
      ...(idleMs !== undefined ? { exportIdleMs: idleMs } : {}),
    })
    const { refs } = await svc.docs.apply(root, PATH, [
      { op: 'add_timeline', ref: '$t', name: '粗剪', x: 0, y: 400 },
      { op: 'add_file', ref: '$f', path: '角色/0.png', x: 0, y: 0 },
    ])
    return { root, svc, timeline: refs.$t!, file: refs.$f! }
  }

  const parts = async (root: string) =>
    (await readdir(join(root, 'generated')).catch(() => [] as string[])).filter((n) =>
      n.endsWith('.part'),
    )

  test('按位置写入（先写后半、最后回写开头）拼合整个文件，完成后保存为 generated/<时间线名>.mp4，并在时间线右侧添加节点', async () => {
    const { root, svc, timeline } = await withTimeline()
    const id = await svc.exports.exportStart(root, PATH, timeline)
    expect(await parts(root)).toEqual([`.${id}.part`])
    await svc.exports.exportWrite(root, id, 16, MP4.subarray(16))
    await svc.exports.exportWrite(root, id, 0, MP4.subarray(0, 16))
    const landed = await svc.exports.exportFinish(root, id)
    expect(landed.path).toBe('generated/粗剪.mp4')
    expect(new Uint8Array(await readFile(join(root, landed.path)))).toEqual(MP4)
    expect(await parts(root)).toEqual([])
    const node = (await onDisk(root)).nodes.find((n) => n.id === landed.nodeId)!
    expect(node).toMatchObject({ type: 'file', path: 'generated/粗剪.mp4', x: 528, y: 400 })
    // 会话完成即结束，不能再写入。
    expect((await failure(svc.exports.exportWrite(root, id, 0, MP4))).status).toBe(404)
  })

  test('两次导出同时完成：各自保存为一个文件名（重名加 -2），互不覆盖', async () => {
    const { root, svc, timeline } = await withTimeline()
    const first = await svc.exports.exportStart(root, PATH, timeline)
    const second = await svc.exports.exportStart(root, PATH, timeline)
    const other = MP4.slice()
    other[other.length - 1] = 9
    await svc.exports.exportWrite(root, first, 0, MP4)
    await svc.exports.exportWrite(root, second, 0, other)
    const [a, b] = await Promise.all([
      svc.exports.exportFinish(root, first),
      svc.exports.exportFinish(root, second),
    ])
    expect([a.path, b.path].sort()).toEqual(['generated/粗剪-2.mp4', 'generated/粗剪.mp4'])
    expect(new Uint8Array(await readFile(join(root, a.path)))).toEqual(MP4)
    expect(new Uint8Array(await readFile(join(root, b.path)))).toEqual(other)
    expect(await parts(root)).toEqual([])
  })

  test('不是时间线时返回 422；收到的不是 mp4 时返回 422 并删除 .part；放弃时删除 .part；其他项目无法取得该会话', async () => {
    const { root, svc, timeline, file } = await withTimeline()
    expect((await failure(svc.exports.exportStart(root, PATH, file))).status).toBe(422)
    const bad = await svc.exports.exportStart(root, PATH, timeline)
    await svc.exports.exportWrite(root, bad, 0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
    expect((await failure(svc.exports.exportFinish(root, bad))).status).toBe(422)
    expect(await parts(root)).toEqual([])
    const other = await workspace()
    const aborted = await svc.exports.exportStart(root, PATH, timeline)
    expect(svc.exports.busyIn(root)).toBe(true)
    expect(svc.exports.busyIn(other)).toBe(false)
    expect((await failure(svc.exports.exportWrite(other, aborted, 0, MP4))).status).toBe(404)
    await svc.exports.exportAbort(root, aborted)
    expect(svc.exports.busyIn(root)).toBe(false)
    expect(await parts(root)).toEqual([])
    expect((await readdir(join(root, 'generated'))).filter((n) => n.endsWith('.mp4'))).toEqual([])
  })

  test('不接收只有文件头、被截断或中间漏写数据的成片', async () => {
    const { root, svc, timeline } = await withTimeline()
    for (const end of [16, MP4.length - 1, MP4.length]) {
      const upload = await svc.exports.exportStart(root, PATH, timeline)
      if (end === MP4.length) {
        await svc.exports.exportWrite(root, upload, 0, MP4.slice(0, -20))
        await svc.exports.exportWrite(root, upload, end - 2, MP4.slice(-2))
      } else await svc.exports.exportWrite(root, upload, 0, MP4.slice(0, end))
      expect((await failure(svc.exports.exportFinish(root, upload))).status).toBe(422)
    }
    expect(await readdir(join(root, 'generated'))).toEqual([])
  })

  test('Art 节点录制的视频保存为 generated/<节点名>.mp4，放在该节点右侧', async () => {
    const { root, svc } = await withTimeline()
    const { refs } = await svc.docs.apply(root, PATH, [
      { op: 'add_generate', ref: '$a', output: 'art', name: '街口', x: 0, y: 800 },
    ])
    const id = await svc.exports.exportStart(root, PATH, refs.$a!)
    await svc.exports.exportWrite(root, id, 0, MP4)
    const landed = await svc.exports.exportFinish(root, id)
    expect(landed.path).toBe('generated/街口.mp4')
    const node = (await onDisk(root)).nodes.find((n) => n.id === landed.nodeId)!
    expect(node).toMatchObject({ type: 'file', y: 800 })
  })

  test('会话超过空闲上限未写入：作废并删除 .part', async () => {
    const { root, svc, timeline } = await withTimeline(30)
    const id = await svc.exports.exportStart(root, PATH, timeline)
    await svc.exports.exportWrite(root, id, 0, MP4)
    await until(async () => (await parts(root)).length === 0, '空闲会话被作废')
    expect((await failure(svc.exports.exportFinish(root, id))).status).toBe(404)
  })

  test('停止服务时结束进行中的导出并删除临时文件', async () => {
    const { root, svc, timeline } = await withTimeline()
    const id = await svc.exports.exportStart(root, PATH, timeline)
    await svc.exports.exportWrite(root, id, 0, MP4)
    await svc.stop()
    expect(await parts(root)).toEqual([])
    expect((await failure(svc.exports.exportFinish(root, id))).status).toBe(404)
  })

  /**
   * 原始失败形状：用户要求「合并时间线并导出」，画布工具写明「本工具无法完成」，模型操控 qywork 自身的界面点击导出，
   * 期间误点击「取消导出」。大模型发起的导出由界面以现有的导出会话完成。
   */
  test('大模型请求导出：向界面发出 canvas.export，界面的导出会话完成即返回成片；重复请求等待同一次，另一界面不能再认领', async () => {
    const root = await workspace()
    const events: AgentEvent[] = []
    const svc = new CanvasService({ publish: (e) => events.push(e) })
    await mkdir(join(root, 'generated'), { recursive: true })
    await writeFile(join(root, 'generated', 'a.mp4'), MP4)
    const { refs } = await svc.docs.apply(root, PATH, [
      { op: 'add_timeline', ref: '$t', name: '粗剪', x: 0, y: 400, clips: [] },
      { op: 'add_file', ref: '$v', path: 'generated/a.mp4', x: 0, y: 0 },
    ])
    const ws = { id: 'w1', root, ownerConversationId: 'cv_export' }
    expect((await failure(svc.exports.requestExport(ws, PATH, refs.$t!))).message).toBe(
      '时间线中没有片段',
    )
    expect((await failure(svc.exports.requestExport(ws, PATH, refs.$v!))).status).toBe(422)
    await svc.docs.apply(root, PATH, [
      { op: 'update', id: refs.$t!, clips: [{ path: 'generated/a.mp4', in: 0, out: 2 }] },
    ])
    const asked = svc.exports.requestExport(ws, PATH, refs.$t!)
    const again = svc.exports.requestExport(ws, PATH, refs.$t!)
    const requests = () => events.filter((e) => e.type === 'canvas.export')
    await until(() => requests().length > 0, '向界面发出导出请求')
    expect(requests()).toEqual([
      {
        type: 'canvas.export',
        workspaceId: 'w1',
        ownerConversationId: 'cv_export',
        path: PATH,
        nodeId: refs.$t!,
      },
    ])
    const id = await svc.exports.exportStart(root, PATH, refs.$t!)
    expect((await failure(svc.exports.exportStart(root, PATH, refs.$t!))).status).toBe(409)
    await svc.exports.exportWrite(root, id, 0, MP4)
    const landed = await svc.exports.exportFinish(root, id)
    expect(await asked).toEqual(landed)
    expect(await again).toEqual(landed)
    // 两次请求均已结束：重复请求若另发一次，此时也已发出。
    expect(requests()).toHaveLength(1)
    expect(landed.path).toBe('generated/粗剪.mp4')
    // 请求已结束：界面之后自行导出不受影响。
    await svc.exports.exportAbort(root, await svc.exports.exportStart(root, PATH, refs.$t!))
  })

  test('大模型请求导出：没有界面开始导出时超时失败；界面放弃导出时失败；停止时结束界面的导出', async () => {
    const root = await workspace()
    const svc = new CanvasService({ publish: () => {}, exportClaimMs: 30 })
    await mkdir(join(root, 'generated'), { recursive: true })
    await writeFile(join(root, 'generated', 'a.mp4'), MP4)
    const { refs } = await svc.docs.apply(root, PATH, [
      {
        op: 'add_timeline',
        ref: '$t',
        name: '粗剪',
        x: 0,
        y: 400,
        clips: [{ path: 'generated/a.mp4', in: 0, out: 2 }],
      },
    ])
    const ws = { id: 'w1', root }
    expect((await failure(svc.exports.requestExport(ws, PATH, refs.$t!))).message).toContain(
      '没有界面开始导出',
    )

    // 以下两段由界面认领请求：认领期限放宽，避免负载高时认领之前即已超时；
    // 请求在向界面发出事件之后才可认领，按事件等待。
    const events: AgentEvent[] = []
    const claiming = new CanvasService({ publish: (e) => events.push(e) })
    const asked = async (count: number) =>
      until(
        () => events.filter((e) => e.type === 'canvas.export').length === count,
        '向界面发出导出请求',
      )
    const dropped = failure(claiming.exports.requestExport(ws, PATH, refs.$t!))
    await asked(1)
    await claiming.exports.exportAbort(
      root,
      await claiming.exports.exportStart(root, PATH, refs.$t!),
    )
    expect((await dropped).message).toContain('导出失败或被取消')

    /*
     * 原始失败形状：停止只结束等待，界面中的导出照常完成。转入后台的导出被停止后任务表已移除该任务，
     * 成片仍出现在画布上，且没有回执。
     */
    const stop = new AbortController()
    const left = failure(claiming.exports.requestExport(ws, PATH, refs.$t!, stop.signal))
    await asked(2)
    const id = await claiming.exports.exportStart(root, PATH, refs.$t!, true)
    stop.abort()
    expect((await left).message).toBe('已停止导出')
    expect((await failure(claiming.exports.exportWrite(root, id, 0, MP4))).status).toBe(404)
    await until(async () => (await parts(root)).length === 0, '导出临时文件被删除')

    // 界面开始之前停止：请求撤销，界面随后按请求开始时被拒绝，不另导出一份。
    const early = new AbortController()
    const withdrawn = failure(claiming.exports.requestExport(ws, PATH, refs.$t!, early.signal))
    await asked(3)
    early.abort()
    expect((await withdrawn).message).toBe('已停止导出')
    expect((await failure(claiming.exports.exportStart(root, PATH, refs.$t!, true))).status).toBe(
      409,
    )
    expect(await parts(root)).toEqual([])
  })

  /** 原始失败形状：一个界面完成导出之后，另一个界面才按同一请求开始导出，同一条时间线另导出一份「粗剪-2.mp4」。 */
  test('请求已由另一界面完成后，按该请求开始导出被拒绝；用户自行导出不受影响', async () => {
    const root = await workspace()
    const events: AgentEvent[] = []
    const svc = new CanvasService({ publish: (e) => events.push(e) })
    await mkdir(join(root, 'generated'), { recursive: true })
    await writeFile(join(root, 'generated', 'a.mp4'), MP4)
    const { refs } = await svc.docs.apply(root, PATH, [
      {
        op: 'add_timeline',
        ref: '$t',
        name: '粗剪',
        x: 0,
        y: 400,
        clips: [{ path: 'generated/a.mp4', in: 0, out: 2 }],
      },
    ])
    const asked = svc.exports.requestExport({ id: 'w1', root }, PATH, refs.$t!)
    await until(() => events.some((e) => e.type === 'canvas.export'), '向界面发出导出请求')
    const id = await svc.exports.exportStart(root, PATH, refs.$t!, true)
    await svc.exports.exportWrite(root, id, 0, MP4)
    await svc.exports.exportFinish(root, id)
    await asked
    expect((await failure(svc.exports.exportStart(root, PATH, refs.$t!, true))).status).toBe(409)
    await svc.exports.exportAbort(root, await svc.exports.exportStart(root, PATH, refs.$t!))
  })

  test('启动时删除上一个进程被结束时遗留的导出临时文件；进行中会话的与生成落盘的 .part 保留', async () => {
    const { root, svc, timeline } = await withTimeline()
    const live = await svc.exports.exportStart(root, PATH, timeline)
    const dir = join(root, 'generated')
    await writeFile(join(dir, `.${randomUUID()}.part`), MP4)
    await writeFile(join(dir, '视频.mp4.part'), MP4)
    await svc.runs.recover([{ id: 'w', root }], () => undefined)
    expect((await parts(root)).sort()).toEqual([`.${live}.part`, '视频.mp4.part'])
    await svc.exports.exportAbort(root, live)
  })
})

describe('画布服务：时间线片段', () => {
  /** 只有 `moov/mvhd` 的 mp4：时长 = duration / 1000 秒。 */
  function mp4Of(ms: number): Buffer {
    const box = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(body.length + 8, 0)
      head.write(type, 4, 'latin1')
      return Buffer.concat([head, body])
    }
    const mvhd = Buffer.alloc(100)
    mvhd.writeUInt32BE(1000, 12)
    mvhd.writeUInt32BE(ms, 16)
    return Buffer.concat([
      box('ftyp', Buffer.from('isom0000', 'latin1')),
      box('moov', box('mvhd', mvhd)),
    ])
  }

  test('片段路径按工作区核实并写成正斜杠；文件不存在、出点超过视频时长时返回 422，不落盘', async () => {
    const root = await workspace()
    await mkdir(join(root, '素材'))
    await writeFile(join(root, '素材', 'a.mp4'), mp4Of(5000))
    const { svc } = service()
    const before = await readFile(join(root, PATH), 'utf8')
    const missing = await failure(
      svc.docs.apply(root, PATH, [
        { op: 'add_timeline', clips: [{ path: '素材/没有.mp4', in: 0, out: 1 }] },
      ]),
    )
    expect(missing.status).toBe(422)
    const over = await failure(
      svc.docs.apply(root, PATH, [
        { op: 'add_timeline', clips: [{ path: '素材/a.mp4', in: 0, out: 6 }] },
      ]),
    )
    expect([over.status, over.message]).toEqual([
      422,
      '片段超出视频时长：素材/a.mp4 时长为 5 秒，出点为 6 秒',
    ])
    expect(await readFile(join(root, PATH), 'utf8')).toBe(before)
    const { doc } = await svc.docs.apply(root, PATH, [
      { op: 'add_timeline', clips: [{ path: '素材\\a.mp4', in: 1, out: 5 }] },
    ])
    expect(doc.nodes[0]).toMatchObject({
      type: 'timeline',
      clips: [{ path: '素材/a.mp4', in: 1, out: 5 }],
    })
  })

  test('片段的文件已删除时，时间线标记为缺失', async () => {
    const root = await workspace()
    await writeFile(join(root, 'a.mp4'), mp4Of(3000))
    const { svc } = service()
    await svc.docs.apply(root, PATH, [
      { op: 'add_timeline', clips: [{ path: 'a.mp4', in: 0, out: 2 }] },
    ])
    const id = (await onDisk(root)).nodes[0]!.id
    expect((await svc.docs.read(root, PATH)).states[id]).toEqual({ state: 'normal' })
    await rm(join(root, 'a.mp4'))
    expect((await svc.docs.read(root, PATH)).states[id]).toEqual({ state: 'missing' })
  })
})
