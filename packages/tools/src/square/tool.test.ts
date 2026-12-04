/**
 * 覆盖范围：`square/tool.ts`（`square`）。端口由夹具记录收到的请求：
 * 发布时按类型组成发布来源（技能按名称查找）、读取封面图片、视频作品没有封面且本机无法解码时不发布、端口的拒绝原因原样返回；
 * 列出发布记录的状态与驳回原因；下架需要条目 id；不合法的操作不调用端口。
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { SquareMineItem } from '@qywork/core'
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

function setup(reply: Reply = { ok: true, id: 'sq_1', version: 1, status: 'pending' }) {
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
    workspaceRoot,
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
