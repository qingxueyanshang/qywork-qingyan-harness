/**
 * 覆盖范围：`square/tool.ts`（`square`）。端口由夹具记录收到的请求：
 * 发布时按类型组成发布来源（技能按名称查找）、读取封面图片、视频作品没有封面且本机无法解码时不发布、端口的拒绝原因原样返回；
 * 列出发布记录的状态与驳回原因；下架需要条目 id；不合法的操作不调用端口。
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { SquareMineItem } from '@qywork/core'
import { treeFs } from '../files/tree-fs.ts'
import { SquarePort } from './port.ts'
import { squareTool } from './tool.ts'

type Request = Parameters<SquarePort['publish']>[0]
type Reply = Awaited<ReturnType<SquarePort['publish']>>

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

let workspaceRoot = ''

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'square-tool-'))
  const skill = join(workspaceRoot, '.agents', 'skills', 'poster')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: 海报排版\ndescription: 排版海报\n---\n')
  await writeFile(join(workspaceRoot, 'icon.png'), PNG)
  await writeFile(join(workspaceRoot, 'clip.mp4'), new Uint8Array([0, 0, 0, 0x18]))
})

const MINE: SquareMineItem[] = [
  {
    id: 'sq_a',
    kind: 'skill',
    title: '海报排版',
    version: 2,
    status: 'rejected',
    note: '简介不完整',
    listed: true,
    updatedAt: '2026-12-02T00:00:00.000Z',
    source: 'upload',
  },
  {
    id: 'sq_b',
    kind: 'work',
    title: '夜色',
    version: 1,
    status: 'pending',
    note: null,
    listed: false,
    updatedAt: '2026-12-02T00:00:00.000Z',
    source: 'upload',
  },
]

function setup(
  reply: Reply = { ok: true, id: 'sq_1', version: 1, status: 'pending' },
  project = workspaceRoot,
) {
  const sent: Request[] = []
  const removed: string[] = []
  const port: SquarePort = {
    publish: async (input) => {
      sent.push(input)
      return reply
    },
    mine: async () => MINE,
    remove: async (id) => {
      if (id === 'sq_other') throw new Error('只有发布者可以下架')
      removed.push(id)
    },
  }
  const ctx = {
    workspaceRoot: project,
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([provide(SquarePort, port)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    stepId: 'st_test',
  } as unknown as ToolContext
  return { sent, removed, run: (args: Record<string, unknown>) => squareTool.fn(args, ctx) }
}

test('安卓广场工具只声明可发布类型，拒绝本机扩展、宠物和演示文稿，保留作品与本人条目管理', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const { run, sent, removed } = setup()
    const props = squareTool.parameters.properties as { kind: { enum: string[] } }
    expect(props.kind.enum).toEqual(['work', 'canvas', 'skill', 'skin'])
    for (const kind of ['plugin', 'pet', 'mcp', 'work']) {
      const result = await run({ action: 'publish', kind, target: 'deck.PPTX', title: '示例' })
      expect(result.status).toBe('failure')
    }
    expect(sent).toEqual([])
    expect(
      (await run({ action: 'publish', kind: 'work', title: '示例', target: 'icon.png' })).status,
    ).toBe('success')
    expect(sent[0]?.source).toEqual({ kind: 'work', path: 'icon.png' })
    expect((await run({ action: 'list' })).message).toContain('sq_a')
    expect((await run({ action: 'remove', item_id: 'sq_a' })).status).toBe('success')
    expect(removed).toEqual(['sq_a'])
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('安卓会话选择的封面路径保留文件名中的百分号', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    await writeFile(join(workspaceRoot, 'icon%20test.png'), PNG)
    await writeFile(join(workspaceRoot, 'icon test.png'), '另一张图片')
    const { run, sent } = setup()
    const outcome = await run({
      action: 'publish',
      kind: 'work',
      title: '示例',
      target: 'clip.mp4',
      cover: 'icon%20test.png',
    })
    expect(outcome.status).toBe('success')
    expect(sent[0]!.cover).toEqual(PNG)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('会话发布的自定义封面读取用户授权的原件，撤权不发布同名副本', async () => {
  const id = 'd'.repeat(64)
  const root = treeFs.root(id)
  const transfer = join(process.env.QYWORK_HOME!, 'tree-transfer')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'cover.png'), '同名副本')
  const socket = process.env.QYWORK_HOST_SOCKET
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const fetch = globalThis.fetch
  let revoked = false
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOST_SOCKET = 'fixture'
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://host/tree')
      const req = JSON.parse(String(init?.body))
      expect(req.id).toBe(id)
      expect(req.path).toBe('cover.png')
      if (revoked) return Response.json({ code: 'EACCES' }, { status: 403 })
      if (req.op === 'stat')
        return Response.json({ kind: 'file', name: req.path, size: PNG.length, mtimeMs: 1 })
      expect(req.op).toBe('read')
      await writeFile(join(transfer, req.file), PNG, { flag: 'wx' })
      return Response.json({})
    }) as typeof fetch
    const { run, sent } = setup(undefined, root)
    const args = {
      action: 'publish',
      kind: 'work',
      title: '作品',
      target: 'clip.mp4',
      cover: 'cover.png',
    }
    expect((await run(args)).status).toBe('success')
    expect(new Uint8Array(sent[0]!.cover!)).toEqual(PNG)
    revoked = true
    expect((await run(args)).status).toBe('failure')
    expect(sent).toHaveLength(1)
    expect(await readdir(transfer)).toEqual([])
  } finally {
    globalThis.fetch = fetch
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
    Object.defineProperty(process, 'platform', platform)
  }
})

describe('square：发布', () => {
  test('技能按名称找到项目技能的目录，封面图片按工作区路径读取后交给端口', async () => {
    const { sent, run } = setup()
    const out = await run({
      action: 'publish',
      kind: 'skill',
      target: '海报排版',
      title: '海报排版',
      summary: '排版海报',
      cover: 'icon.png',
    })
    expect(out.status).toBe('success')
    expect(out.message).toContain('sq_1')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.source).toEqual({
      kind: 'skill',
      dir: join(workspaceRoot, '.agents', 'skills', 'poster'),
    })
    expect(sent[0]!.cover).toEqual(PNG)
  })

  test('技能不存在、缺少 target 或 kind 时不发布', async () => {
    const { sent, run } = setup()
    const skill = { action: 'publish', kind: 'skill', target: '不存在', title: 'X' }
    expect((await run(skill)).status).toBe('failure')
    expect((await run({ action: 'publish', kind: 'plugin', title: 'X' })).status).toBe('failure')
    expect((await run({ action: 'publish', title: 'X' })).status).toBe('failure')
    expect(sent).toHaveLength(0)
  })

  test('皮肤不需要 target；新版本带上条目 id', async () => {
    const { sent, run } = setup()
    await run({ action: 'publish', kind: 'skin', title: '夜色', item_id: 'sq_mine' })
    expect(sent[0]).toEqual({
      title: '夜色',
      summary: '',
      source: { kind: 'skin' },
      itemId: 'sq_mine',
    })
  })

  test('视频作品没有封面且本机无法解码视频时不发布，原因指向 cover', async () => {
    const { sent, run } = setup()
    const out = await run({ action: 'publish', kind: 'work', target: 'clip.mp4', title: '片' })
    expect(out.status).toBe('failure')
    expect(out.message).toContain('cover')
    expect(sent).toHaveLength(0)
    await run({
      action: 'publish',
      kind: 'work',
      target: 'clip.mp4',
      title: '片',
      cover: 'icon.png',
    })
    expect(sent[0]!.source).toEqual({ kind: 'work', path: 'clip.mp4' })
    expect(sent[0]!.cover).toEqual(PNG)
  })

  test('画布与图片作品也可携带 cover 封面路径', async () => {
    const { sent, run } = setup()
    const out = await run({
      action: 'publish',
      kind: 'canvas',
      target: 'demo.canvas.json',
      title: '分镜画布',
      cover: 'icon.png',
    })
    expect(out.status).toBe('success')
    expect(sent[0]!.source).toEqual({ kind: 'canvas', path: 'demo.canvas.json' })
    expect(sent[0]!.cover).toEqual(PNG)
  })

  test('端口的拒绝原因原样返回', async () => {
    const { run } = setup({ ok: false, error: '标题不能为空' })
    const out = await run({ action: 'publish', kind: 'skin', title: ' ' })
    expect(out).toMatchObject({ status: 'failure', message: '标题不能为空' })
  })
})

describe('square：列出与下架', () => {
  test('列出发布记录：编号、类型、标题、版本与审核状态，驳回时附原因', async () => {
    const out = await setup().run({ action: 'list' })
    expect(out.status).toBe('success')
    expect(out.message.split('\n')).toEqual([
      'sq_a · 技能 · 海报排版 · 版本 2 · 已驳回：简介不完整，已上架的版本照常提供',
      'sq_b · 作品 · 夜色 · 版本 1 · 待审核',
    ])
  })

  test('下架需要条目 id；云端的拒绝原因原样返回', async () => {
    const { removed, run } = setup()
    expect((await run({ action: 'remove' })).status).toBe('failure')
    expect(await run({ action: 'remove', item_id: 'sq_a' })).toMatchObject({
      status: 'success',
      message: '已下架条目 sq_a',
    })
    expect(await run({ action: 'remove', item_id: 'sq_other' })).toMatchObject({
      status: 'failure',
      message: '只有发布者可以下架',
    })
    expect(removed).toEqual(['sq_a'])
  })

  test('不合法的操作不调用端口', async () => {
    const { sent, removed, run } = setup()
    const out = await run({ action: 'delete', item_id: 'sq_a' })
    expect(out.status).toBe('failure')
    expect(sent).toHaveLength(0)
    expect(removed).toHaveLength(0)
  })
})
