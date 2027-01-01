/**
 * 覆盖 `canvas.ts` 的读取、编辑、运行、取回、取消与取帧工具，`index.ts` 中按端口注册的逻辑，
 * 以及 `files.ts` 写入文本文件后附上的画布引用说明。取帧的 worker 由 `office-worker.test-helper.ts` 代替 Python，
 * `office-worker.ts` 的 `grabVideoFrame` 经此覆盖。
 *
 * 端口使用假实现：此处验证工具一侧的行为，包括按端口是否提供决定注册、按动作声明权限、参数解析、
 * 运行时使用本轮的生成端口与中止信号、结果写为回执。端口背后的画布服务由 server 包的测试覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openBatchBudget,
  Ports,
  provide,
  resolveAction,
  type ToolContext,
  ToolRegistry,
} from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import {
  addVersions,
  applyCanvasOps,
  type CanvasOp,
  type CanvasView,
  emptyCanvas,
} from '@qywork/core'
import { CanvasPort } from './canvas/port.ts'
import {
  androidTimelineAvailable,
  androidVideoDecoder,
  desktopVideoDecoder,
  TimelineExportPort,
  VideoDecoderPort,
} from './canvas/video.ts'
import {
  cancelCanvasTool,
  captureCanvasFrameTool,
  createCanvasTool,
  editCanvasTool,
  exportTimelineTool,
  readCanvasTool,
  retrieveCanvasTool,
  runCanvasTool,
} from './canvas.ts'
import { editFileTool, readFileTool, writeFileTool } from './files.ts'
import { MediaPort } from './generate/port.ts'
import { registerBuiltinTools } from './index.ts'
import { OfficePort } from './office/port.ts'

function view(): CanvasView {
  const r = applyCanvasOps(
    emptyCanvas(),
    [
      { op: 'add_file', ref: '$a', path: '角色/小满.png' },
      { op: 'add_generate', ref: '$v', output: 'video', prompt: '@[$a] 走出校门' },
    ],
    (() => {
      let n = 0
      return () => `id${++n}`
    })(),
  )
  if (!r.ok) throw new Error(r.error)
  return {
    path: 'board.canvas.json',
    doc: r.doc,
    states: { id1: { state: 'normal' }, id2: { state: 'failed', message: '内容审核未通过' } },
  }
}

interface Seen {
  creates: string[]
  edits: CanvasOp[][]
  batches: { nodes: string[]; media: MediaPort; signal: AbortSignal }[]
  runs: { media: MediaPort; signal: AbortSignal }[]
  retrieves: {
    path: string
    node: string
    version: string | undefined
    media: MediaPort
    signal: AbortSignal
  }[]
  cancels: { path: string; node: string }[]
}

function ctx(port: CanvasPort | undefined, media?: MediaPort): ToolContext {
  return {
    workspaceRoot: '/w',
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([
      ...(port ? [provide(CanvasPort, port)] : []),
      ...(media ? [provide(MediaPort, media)] : []),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

/** 有三张生成卡的画布：id 为 a、b、c，名称为 镜头A、镜头B、镜头C。 */
function cards(): CanvasView {
  const order = ['a', 'b', 'c']
  const r = applyCanvasOps(
    emptyCanvas(),
    order.map((id) => ({ op: 'add_generate', output: 'image', name: `镜头${id.toUpperCase()}` })),
    () => order.shift()!,
  )
  if (!r.ok) throw new Error(r.error)
  return { path: 'board.canvas.json', doc: r.doc, states: {} }
}

function fakePort(result: Awaited<ReturnType<CanvasPort['run']>>): {
  port: CanvasPort
  seen: Seen
} {
  const seen: Seen = { creates: [], edits: [], batches: [], runs: [], retrieves: [], cancels: [] }
  return {
    seen,
    port: {
      create: async (path) => {
        seen.creates.push(path)
        return path
      },
      list: async () => ['board.canvas.json', '分镜/第二集.canvas.json'],
      textReferences: async () => [],
      read: async () => view(),
      edit: async (_path, ops) => {
        seen.edits.push(ops)
        return {
          view: view(),
          refs: { $x: 'id9' },
          skipped: [],
          changed: ['id2'],
          moved: [],
          removed: [],
          replaced: [],
        }
      },
      run: async (_path, _node, media, signal) => {
        seen.runs.push({ media, signal })
        return result
      },
      runBatch: async (_path, nodes, media, signal) => {
        seen.batches.push({ nodes, media, signal })
        return nodes.map((node) => ({ node, result }))
      },
      retrieve: async (path, node, version, media, signal) => {
        seen.retrieves.push({ path, node, version, media, signal })
        return result
      },
      cancel: async (path, node) => {
        seen.cancels.push({ path, node })
        return 'cancelled'
      },
      captureFrame: async () => {
        throw new Error('不应调用取帧')
      },
      exportTimeline: async () => {
        throw new Error('不应调用导出')
      },
    },
  }
}

const media: MediaPort = {
  displayName: () => undefined,
  parameterTable: () => '',
  generate: async () => ({ ok: false, message: '不应直接调用' }),
}

const DONE: Awaited<ReturnType<CanvasPort['run']>> = { ok: true, outputs: [], params: {} }

describe('canvas 工具', () => {
  test('没有画布通道时不注册', () => {
    const none = new ToolRegistry()
    registerBuiltinTools(none)
    expect(none.has('canvas')).toBe(false)
    expect(none.has('read_canvas')).toBe(false)
    const withPort = new ToolRegistry()
    registerBuiltinTools(withPort, new Ports([provide(CanvasPort, fakePort(DONE).port)]))
    expect(withPort.has('canvas')).toBe(false)
    for (const name of [
      'create_canvas',
      'edit_canvas',
      'run_canvas',
      'retrieve_canvas',
      'cancel_canvas',
    ]) {
      expect(none.has(name)).toBe(false)
      expect(withPort.has(name)).toBe(true)
    }
    expect(withPort.has('read_canvas')).toBe(true)
  })

  /**
   * 原始失败形状：重试一次仍不符合时，模型按「由用户决定」停止，其余卡片未生成；
   * 用户要求更换模型重新生成时，模型按「先询问用户」停止并询问已有结果的卡。
   * 重新运行的上限与系统提示中的 retry_limit 相同：图片 3 次，视频 2 次。
   * 用尽后记为失败而不是完成：「说明差异后按完成处理」使不符合要求的结果以完成结束本轮。
   */
  test('运行说明不把重试上限与更换模型作为停止并询问用户的理由，用尽上限记为失败', () => {
    expect(runCanvasTool.description).toContain(
      '同一张卡片的图片最多重新运行 3 次，视频最多 2 次；用尽后把最接近要求的版本设为当前版本，继续其余节点，该节点按系统提示中的 retry_limit 记为失败。',
    )
    expect(runCanvasTool.description).toContain(
      '只运行尚无可用结果的卡，在最终回复中列出未重新生成的卡。',
    )
    expect(runCanvasTool.description).not.toContain('按完成处理')
    expect(runCanvasTool.description).not.toContain('由用户决定')
    expect(runCanvasTool.description).not.toContain('询问用户')
  })

  test('画布工具分别声明动作，编辑、运行、取回与取消均需要写权限', () => {
    expect(resolveAction(readCanvasTool, { path: 'a.canvas.json' }).kind).toBe('read')
    expect(readCanvasTool.permissionEffect).toBe('read')
    expect(resolveAction(editCanvasTool, {}).kind).toBe('edit')
    expect(resolveAction(createCanvasTool, {}).kind).toBe('write')
    expect(resolveAction(runCanvasTool, {}).kind).toBe('run')
    expect(resolveAction(cancelCanvasTool, {}).kind).toBe('edit')
    const writers = [
      createCanvasTool,
      editCanvasTool,
      runCanvasTool,
      retrieveCanvasTool,
      cancelCanvasTool,
    ]
    for (const tool of writers) expect(tool.permissionEffect).toBe('write')
    expect(editCanvasTool.requireOneOf).toEqual([['ops_json', 'ops_path']])
    for (const tool of writers) expect(tool.parameters.properties).not.toHaveProperty('action')
  })

  test('创建返回文件改动；缺参、非画布路径或权限拒绝不创建', async () => {
    const { port, seen } = fakePort(DONE)
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(CanvasPort, port)]))
    const c = ctx(port)
    expect(await registry.execute('create_canvas', {}, c)).toMatchObject({
      errorKind: 'invalid_tool_arguments',
    })
    expect(await registry.execute('create_canvas', { path: 'a.json' }, c)).toMatchObject({
      executed: false,
    })
    const path = '分镜/第一集.canvas.json'
    const out = await registry.execute('create_canvas', { path }, c)
    expect(out.status).toBe('success')
    expect(out.data).toEqual({ path })
    expect(out.fileChanges).toEqual([{ path, changeType: 'created' }])
    c.requestPermission = async () => ({ allowed: false, reason: '用户拒绝' })
    expect(await registry.execute('create_canvas', { path: 'b.canvas.json' }, c)).toMatchObject({
      errorKind: 'permission_denied',
    })
    expect(seen.creates).toEqual([path])
  })

  test('批量按卡片名称或 id 运行并去重，仍使用本轮生成端口与中止信号；非法数组或不存在的卡不派发', async () => {
    const { port, seen } = fakePort({ ok: true, outputs: [{ path: 'a.png' }], params: {} })
    port.read = async () => cards()
    const c = ctx(port, media)
    const args = { path: 'board.canvas.json', node: ['a', '镜头B', 'a'] }
    expect((await runCanvasTool.fn(args, c)).status).toBe('success')
    expect(seen.batches).toEqual([{ nodes: ['a', 'b'], media, signal: c.signal }])
    const missing = await runCanvasTool.fn({ ...args, node: ['镜头Z'] }, c)
    expect(missing.message).toBe('未找到卡片「镜头Z」：引用卡片时写画布上已有的卡片名称或 id')
    for (const node of [[], ['a', ''], ['a', 1], { id: 'a' }, null, 'a', '["a","b"]', ['镜头Z']]) {
      expect(await runCanvasTool.fn({ ...args, node }, c)).toMatchObject({
        executed: false,
        errorKind: 'invalid_tool_arguments',
      })
    }
    expect(seen.batches).toHaveLength(1)
    expect(seen.runs).toHaveLength(0)
  })

  test('批量部分失败仍返回成功文件与逐节点结果，不把整批报告为成功', async () => {
    const { port } = fakePort(DONE)
    port.read = async () => cards()
    port.runBatch = async () => [
      { node: 'a', result: { ok: true, outputs: [{ path: 'generated/a.png' }], params: {} } },
      { node: 'b', result: { ok: false, message: '等待超时', pending: true } },
      { node: 'c', skipped: true, result: { ok: false, message: '上游失败', pending: false } },
    ]
    const out = await runCanvasTool.fn(
      { path: 'board.canvas.json', node: ['a', 'b', 'c'] },
      ctx(port, media),
    )
    expect(out.status).toBe('failure')
    expect(out.executed).toBe(true)
    expect(out.message).toContain('1 个成功，1 个失败，1 个未运行')
    expect(out.message).toContain('retrieve_canvas')
    expect(out.message).toContain('不要整批重新运行')
    expect(out.message.match(/核对画面：用 read_file/g)).toHaveLength(1)
    expect(out.fileChanges).toEqual([{ path: 'generated/a.png', changeType: 'created' }])
    expect(out.data?.results).toHaveLength(3)
    expect(out.data?.paths).toBeUndefined()
  })

  /**
   * 原始失败形状：读取回执列出每张卡的提示词全文，二十张卡达数万字，模型改用脚本读取画布文件。
   * 概况每张卡一行，只写提示词字数；全文按卡片名称读取。
   */
  test('read 不提供路径时列出画布；提供路径时为概况，提示词只写字数；node 给出时为这些卡的全文', async () => {
    const { port } = fakePort(DONE)
    const list = await readCanvasTool.fn({}, ctx(port))
    expect(list.data?.canvases).toContain('分镜/第二集.canvas.json')
    expect(list.message).not.toContain('分镜/第二集.canvas.json')
    const one = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(one.message).toContain('- id1 文件「小满」（组：图片）角色/小满.png（正常）')
    expect(one.message).toContain(
      '- id2 video 生成卡「视频1」（组：视频）默认模型，0 版（失败：内容审核未通过）；参数：未设置，按模型缺省值生成；输入：小满（reference）；提示词 11 字',
    )
    expect(one.message).not.toContain('走出校门')
    expect(one.message).toContain('小满 → 视频1（reference）')
    const full = await readCanvasTool.fn({ path: 'board.canvas.json', node: ['视频1'] }, ctx(port))
    expect(full.message).toContain('提示词：@[id1] 走出校门')
    expect(full.message).toContain('  输入：小满（reference）')
    expect(full.message).not.toContain('文件「小满」')
    const missing = await readCanvasTool.fn(
      { path: 'board.canvas.json', node: ['镜头9'] },
      ctx(port),
    )
    expect(missing.status).toBe('failure')
    // 结构化结果随回执进入模型上下文：只写路径与所读的卡，不含画布正文，概况不写提示词的约定因此成立。
    expect(one.data).toEqual({ path: 'board.canvas.json' })
    expect(full.data).toEqual({ path: 'board.canvas.json', nodes: ['id2'] })
    expect(JSON.stringify(one.data)).not.toContain('走出校门')
    port.read = async () => {
      const v = view()
      return { ...v, doc: { ...v.doc, edges: [] } }
    }
    const lone = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(lone.message).toContain('输入：无，只按提示词生成')
  })

  /**
   * 原始失败形状：概况写「qywork / <型号 id>」，大模型向用户转述卡片所用模型时照抄型号 id。
   * 生成端口给出显示名称时只写该名称；没有显示名称或没有生成端口时为「接口 / 型号」。
   */
  test('read 的概况中，卡片所选模型有显示名称时只写该名称', async () => {
    const { port } = fakePort(DONE)
    port.read = async () => {
      const v = view()
      const nodes = v.doc.nodes.map((n) =>
        n.type === 'generate' ? { ...n, provider: 'qywork', model: 'vid-x1' } : n,
      )
      return { ...v, doc: { ...v.doc, nodes } }
    }
    const plain = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(plain.message).toContain('生成卡「视频1」（组：视频）qywork / vid-x1，0 版')
    const named: MediaPort = {
      ...media,
      displayName: (type, provider, model) =>
        type === 'video' && provider === 'qywork' && model === 'vid-x1' ? '云端视频' : undefined,
    }
    const one = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port, named))
    expect(one.message).toContain('生成卡「视频1」（组：视频）云端视频，0 版')
    expect(one.message).not.toContain('vid-x1')
  })

  test('read 列出摘录卡的摘录，并在概况与全文中标出失效的摘录卡与引用它的卡', async () => {
    const { port } = fakePort(DONE)
    const excerpt = { after: '## 1-2 入梦', start: '阿七说', end: '。' }
    const card = { id: 'id3', type: 'file' as const, path: '脚本.md', name: '1-2 段', excerpt }
    const own = '文中没有 after 「## 1-2 入梦」'
    const broken = `@[1-2 段]：${own}`
    port.read = async () => {
      const v = view()
      const doc = { ...v.doc, nodes: [...v.doc.nodes, { ...card, x: 0, y: 0, w: 300, h: 169 }] }
      return { ...v, doc, references: { id2: [broken], id3: [own] } }
    }
    const one = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(one.message).toContain(`提示词 11 字；运行前须修正：${broken}`)
    expect(one.message).toContain(
      `- id3 文件「1-2 段」脚本.md，摘录 ${JSON.stringify(excerpt)}（正常）\n  引用失效（运行前须修正）：${own}`,
    )
    const full = await readCanvasTool.fn({ path: 'board.canvas.json', node: ['视频1'] }, ctx(port))
    expect(full.message).toContain(`  运行前须修正：${broken}`)
  })

  test('read 在概况与全文中列出生成卡发送时改写的素材写法', async () => {
    const { port } = fakePort(DONE)
    const relabels = ['@图片1→@Image1', '图片1→Image1', '@音频1→@Audio1', '@图片2→@Image2']
    port.read = async () => ({ ...view(), relabels: { id2: relabels } })
    const one = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(one.message).toContain(
      '提示词 11 字；发送时改写 4 种写法：@图片1→@Image1、图片1→Image1、@音频1→@Audio1 等',
    )
    const full = await readCanvasTool.fn({ path: 'board.canvas.json', node: ['视频1'] }, ctx(port))
    expect(full.message).toContain(`  发送时改写：${relabels.join('、')}`)
  })

  test('read 的 render：截图作为图片附上，回执写明尺寸、截图序号、页面脚本报错与无法渲染的原因', async () => {
    const { port } = fakePort(DONE)
    const asked: string[][] = []
    port.render = async (_path, nodes) => {
      asked.push(nodes)
      return [
        {
          name: '首页',
          size: { w: 960, h: 1280 },
          png: 'iVBORw0KGgo=',
          errors: ['TypeError: x is null'],
        },
        { name: '小满', failure: '不是设计稿卡' },
      ]
    }
    const out = await readCanvasTool.fn(
      { path: 'board.canvas.json', render: ['首页', '小满'] },
      ctx(port),
    )
    expect(out.status).toBe('success')
    expect(asked).toEqual([['首页', '小满']])
    expect(out.message).toContain(
      '\n截图 1：「首页」按 960×1280 渲染\n  页面脚本报错：TypeError: x is null\n「小满」无法渲染：不是设计稿卡',
    )
    expect(out.data?.images).toEqual([{ data: 'iVBORw0KGgo=', mime: 'image/png' }])

    delete port.render
    const none = await readCanvasTool.fn({ path: 'board.canvas.json', render: ['首页'] }, ctx(port))
    expect(none).toMatchObject({ status: 'failure', message: '内置浏览器不可用，无法渲染设计稿' })
  })

  test('写入或编辑文本文件后，回执附上画布中引用它的卡与失效的引用；其他类型的文件不查询', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-canvas-note-'))
    const { port } = fakePort(DONE)
    const asked: string[] = []
    port.textReferences = async (path) => {
      asked.push(path)
      return ['画布 board.canvas.json 中 1 张卡引用此文件（视频1），下次运行时发送修改后的内容。']
    }
    const c = {
      ...ctx(port),
      workspaceRoot: dir,
      state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    }
    const created = await writeFileTool.fn(
      { path: '脚本.md', mode: 'create', content: '## 1-1\n推门。\n' },
      c,
    )
    expect(created.message).toBe(
      '创建 脚本.md\n画布 board.canvas.json 中 1 张卡引用此文件（视频1），下次运行时发送修改后的内容。',
    )
    await readFileTool.fn({ path: '脚本.md' }, c)
    const edited = await editFileTool.fn(
      { path: '脚本.md', edits: [{ old_string: '推门', new_string: '敲门' }] },
      c,
    )
    expect(edited.message).toContain('（1/1 项已写入）\n画布 board.canvas.json 中 1 张卡')
    await writeFileTool.fn({ path: 'a.json', mode: 'create', content: '{}' }, c)
    expect(asked).toEqual(['脚本.md', '脚本.md'])
  })

  test('读取运行中的视频：无任务号明确未确认受理，已有任务号立即展示并区分平台阶段', async () => {
    const { port } = fakePort(DONE)
    const v = view()
    port.read = async () => v
    const card = { path: v.path, node: ['视频1'] }
    v.states.id2 = { state: 'running', startedAt: 1 }
    expect((await readCanvasTool.fn({ path: v.path }, ctx(port))).message).toContain('提交中')
    const pending = await readCanvasTool.fn(card, ctx(port))
    expect(pending.message).toContain('提交中')
    expect(pending.message).toContain('尚未取得远端任务号，不能确认平台已受理')
    expect(pending.message).not.toContain('排队中')
    v.states.id2 = { state: 'running', startedAt: 1, taskId: 'remote-task' }
    const submitted = await readCanvasTool.fn(card, ctx(port))
    expect(submitted.message).not.toContain('已提交')
    expect(submitted.message).toContain('查询编号：remote-task')
    v.states.id2.phase = 'checking'
    const checking = await readCanvasTool.fn(card, ctx(port))
    expect(checking.message).toContain('核对提交记录中')
    expect(checking.message).toContain('请勿重复提交')
    v.states.id2.phase = 'created'
    expect((await readCanvasTool.fn(card, ctx(port))).message).toContain('任务已创建，等待生成')
    v.states.id2.phase = 'queued'
    const queued = await readCanvasTool.fn(card, ctx(port))
    expect(queued.message).toContain('排队中')
    expect(queued.message).not.toContain('不能确认平台已受理')
    v.states.id2.phase = 'running'
    expect((await readCanvasTool.fn(card, ctx(port))).message).toContain('生成中')
  })

  /**
   * 原始失败形状：同一张卡有多个任务，全文只给出卡片状态（最近一次失败的原文），
   * 模型把一个任务的「任务未建立」当作全部任务的结果。
   */
  test('读取卡片全文时逐条列出最近的生成记录：任务号、版本与该次结果', async () => {
    const { port } = fakePort(DONE)
    const v = view()
    port.read = async () => v
    const at = (s: string) => `2026-11-23T05:${s}.000Z`
    v.doc.runs = [
      {
        node: 'id2',
        action: 'run',
        start: at('11:38'),
        end: at('11:41'),
        result: 'pending',
        task: 'mj_a',
        version: 'va',
        message: '已暂停等待',
      },
      {
        node: 'id2',
        action: 'run',
        start: at('11:45'),
        end: at('12:02'),
        result: 'pending',
        task: 'mj_b',
        version: 'vb',
      },
      {
        node: 'id2',
        action: 'retrieve',
        start: at('16:33'),
        end: at('29:13'),
        result: 'done',
        task: 'mj_b',
        version: 'vb',
      },
      {
        node: 'id2',
        action: 'retrieve',
        start: at('29:15'),
        end: at('29:16'),
        result: 'failed',
        task: 'mj_a',
        version: 'va',
        message: '任务未建立，未扣费',
      },
    ]
    v.states.id2 = { state: 'failed', message: '任务未建立，未扣费' }
    const out = (await readCanvasTool.fn({ path: v.path, node: ['视频1'] }, ctx(port))).message
    expect(out).toContain(`- ${at('29:13')} 取回 任务 mj_b（版本 vb）：已取得结果`)
    expect(out).toContain(`- ${at('29:16')} 取回 任务 mj_a（版本 va）：失败；任务未建立，未扣费`)
  })

  test('edit 解析 ops_json 后交给端口；不是 JSON 数组或操作不合法时不调用端口', async () => {
    const { port, seen } = fakePort(DONE)
    const ok = await editCanvasTool.fn(
      {
        path: 'board.canvas.json',
        ops_json: '[{"op":"add_generate","ref":"$x","output":"image"}]',
      },
      ctx(port),
    )
    expect(ok.status).toBe('success')
    expect(ok.data?.refs).toEqual({ $x: 'id9' })
    expect(seen.edits).toEqual([[{ op: 'add_generate', ref: '$x', output: 'image' }]])
    const bad = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: '{"op":"remove"}' },
      ctx(port),
    )
    expect(bad.errorKind).toBe('invalid_tool_arguments')
    const versions = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: '[{"op":"update","id":"id2","versions":[]}]' },
      ctx(port),
    )
    expect(versions.errorKind).toBe('invalid_tool_arguments')
    expect(seen.edits).toHaveLength(1)
  })

  /**
   * 原始失败形状：一批 8 张卡中的一条夹带未知字段 `_x`，整批被拒绝，模型重发约 1.3 万字；
   * 同一处修改需要应用于 10 张卡时只能逐张编写，模型改用脚本改写画布文件。
   */
  test('edit 逐条生效：不成立的条目跳过并写明原因，其余照常交给端口；ids 与 group 展开为逐卡操作', async () => {
    const { port, seen } = fakePort(DONE)
    const out = await editCanvasTool.fn(
      {
        path: 'board.canvas.json',
        ops_json: [
          { op: 'update', id: '视频1', model: 'm', _x: 0 },
          { op: 'replace_text', ids: ['视频1', '镜头B'], old: '校门', new: '操场' },
          { op: 'update', group: '视频', provider: 'p', model: 'm' },
          { op: 'update', group: '道具', model: 'm' },
          { op: 'replace_text', id: '视频1', ids: ['视频1'], old: 'a', new: 'b' },
        ],
      },
      ctx(port),
    )
    expect(seen.edits).toEqual([
      [
        { op: 'replace_text', id: '视频1', old: '校门', new: '操场' },
        { op: 'replace_text', id: '镜头B', old: '校门', new: '操场' },
        { op: 'update', id: '视频1', provider: 'p', model: 'm' },
      ],
    ])
    expect(out.status).toBe('success')
    expect(out.message).toContain('本批 6 项操作，执行 3 项，跳过 3 项')
    expect(out.message).toContain('- 第 1 条（update「视频1」）：含有未知字段：_x')
    expect(out.message).toContain('- 第 4 条（update）：组「道具」中没有生成卡')
    expect(out.message).toContain(
      '- 第 5 条（replace_text「视频1」）：id 与 ids、group 只能给出其中一个',
    )
  })

  /** 原始失败形状：模型用 update 把卡移到另一组时被拒绝，只能用脚本改写画布文件。 */
  test('update 给出 id 或 ids 时 group 是卡片的新组；arrange 原样交给端口', async () => {
    const { port, seen } = fakePort(DONE)
    const out = await editCanvasTool.fn(
      {
        path: 'board.canvas.json',
        ops_json: [
          { op: 'update', id: '视频1', group: '幻灯片' },
          { op: 'update', ids: ['视频1', '小满'], group: '幻灯片' },
          { op: 'update', id: '视频1', ids: ['视频1'], group: '幻灯片' },
          { op: 'arrange', group: '幻灯片', perRow: 4 },
        ],
      },
      ctx(port),
    )
    expect(seen.edits).toEqual([
      [
        { op: 'update', id: '视频1', group: '幻灯片' },
        { op: 'update', id: '视频1', group: '幻灯片' },
        { op: 'update', id: '小满', group: '幻灯片' },
        { op: 'arrange', group: '幻灯片', perRow: 4 },
      ],
    ])
    expect(out.message).toContain('- 第 3 条（update「视频1」）：id 与 ids、group 只能给出其中一个')
  })

  test('edit 回执只列改动的卡与端口跳过的条目，未改动的卡不写入，移动的卡只写名称', async () => {
    const { port } = fakePort(DONE)
    const changed = view()
    const card = changed.doc.nodes.find((n) => n.id === 'id2')!
    if (card.type !== 'generate') throw new Error('缺少生成卡')
    card.prompt = '操场'.repeat(20_000)
    port.edit = async () => ({
      view: changed,
      refs: {},
      skipped: [{ at: 1, error: '「镜头9」不存在' }],
      changed: ['id2'],
      moved: ['id1'],
      removed: ['旧卡'],
      replaced: [{ at: 0, count: 2 }],
    })
    const out = await editCanvasTool.fn(
      {
        path: 'board.canvas.json',
        ops_json: [
          { op: 'replace_text', id: '视频1', old: '校门', new: '操场' },
          { op: 'remove', id: '镜头9' },
        ],
      },
      ctx(port),
    )
    expect(out.message).toContain('- 第 2 条（remove「镜头9」）：「镜头9」不存在')
    expect(out.message).toContain('替换：第 1 条（replace_text「视频1」） 2 处')
    expect(out.message).toContain('id2：prompt')
    expect(out.message).not.toContain('操场')
    expect(out.message).not.toContain('文件「小满」')
    expect(out.message).toContain('位置或尺寸改变：「小满」')
    expect(out.message).toContain('删除：「旧卡」')
    expect(out.message).not.toContain('布局')
    port.edit = async () => ({
      view: view(),
      refs: {},
      skipped: [{ at: 0, error: '原因' }],
      changed: [],
      moved: [],
      removed: [],
      replaced: [],
    })
    const none = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: [{ op: 'remove', id: '镜头9' }] },
      ctx(port),
    )
    expect(none.status).toBe('failure')
  })

  /**
   * 原始失败形状：回执不含坐标，模型在列间距为 1481、同列两栏重叠时仍声称「已回读坐标核对」「未发现重叠」。
   */
  test('读取概况与修改回执写明各列位置与列间距；间距不是 48 与卡片重叠单独写明，时间线单独成列', async () => {
    let n = 0
    const next = () => `L${++n}`
    const step = (doc: CanvasView['doc'], ops: CanvasOp[]) => {
      const r = applyCanvasOps(doc, ops, next)
      if (!r.ok) throw new Error(r.error)
      return r.doc
    }
    const base = step(emptyCanvas(), [
      { op: 'add_generate', output: 'image', name: '林远', group: '角色/林远', w: 300, h: 169 },
      { op: 'add_generate', output: 'video', name: '1-1', group: '镜头/1-1', w: 300, h: 169 },
      { op: 'add_timeline', name: '成片' },
    ])
    const at = (doc: CanvasView['doc']): CanvasView => ({
      path: 'board.canvas.json',
      doc,
      states: {},
    })
    const { port } = fakePort(DONE)
    port.read = async () => at(base)
    const read = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(read.message).toContain('- 列「角色」：x 0–300，1 栏（x=0），1 张卡')
    expect(read.message).toContain(
      '- 列「镜头」：x 348–648，1 栏（x=348），1 张卡；与左侧「角色」相距 48',
    )
    expect(read.message).not.toContain('应为 48')
    expect(read.message).toContain(
      '- 列「时间线 成片」：x 696–1176，1 栏（x=696），1 张卡；与左侧「镜头」相距 48',
    )

    const far = step(base, [{ op: 'update', id: '1-1', x: 2000 }])
    port.edit = async () => ({
      view: at(far),
      refs: {},
      skipped: [],
      changed: [],
      moved: ['L2'],
      removed: [],
      replaced: [],
    })
    const moved = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: [{ op: 'update', id: '1-1', x: 2000 }] },
      ctx(port),
    )
    expect(moved.message).toContain(
      '列「镜头」：x 2000–2300，1 栏（x=2000），1 张卡；与左侧「时间线 成片」相距 824，应为 48',
    )

    port.read = async () => at(step(base, [{ op: 'update', id: '1-1', x: 100 }]))
    const crossed = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(crossed.message).toContain('- 重叠 1 处：「林远」与「1-1」')
  })

  test('ops_json 直接传数组时与 JSON 文本同样生效', async () => {
    const { port, seen } = fakePort(DONE)
    const ok = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: [{ op: 'add_generate', ref: '$x', output: 'image' }] },
      ctx(port),
    )
    expect(ok.status).toBe('success')
    expect(seen.edits).toEqual([[{ op: 'add_generate', ref: '$x', output: 'image' }]])
  })

  test('ops_path 读取工作区中的操作文件；与 ops_json 同时给出、文件不存在或不在工作区时不调用端口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-canvas-ops-'))
    await writeFile(join(dir, 'canvas-ops.json'), '[\r\n{"op": "remove", "id": "镜头A"}\r\n]\r\n')
    const { port, seen } = fakePort(DONE)
    const c = { ...ctx(port), workspaceRoot: dir }
    const ok = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_path: 'canvas-ops.json' },
      c,
    )
    expect(ok.status).toBe('success')
    expect(seen.edits).toEqual([[{ op: 'remove', id: '镜头A' }]])
    const both = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_path: 'canvas-ops.json', ops_json: '[]' },
      c,
    )
    expect(both.errorKind).toBe('invalid_tool_arguments')
    const missing = await editCanvasTool.fn({ path: 'board.canvas.json', ops_path: 'none.json' }, c)
    expect(missing.status).toBe('failure')
    const outside = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_path: join(tmpdir(), 'elsewhere.json') },
      c,
    )
    expect(outside.status).toBe('failure')
    expect(seen.edits).toHaveLength(1)
  })

  test('edit 的新增操作不接受坐标、尺寸与相邻节点，该条跳过，其余照常执行；移动已有节点不受影响', async () => {
    const { port, seen } = fakePort(DONE)
    for (const extra of [
      '"x":0,"y":950',
      '"w":1536,"h":1024',
      '"near":{"x":0,"y":0}',
      '"beside":"id1"',
    ]) {
      const out = await editCanvasTool.fn(
        {
          path: 'board.canvas.json',
          ops_json: `[{"op":"add_file","path":"a.png","group":"素材"},{"op":"add_generate","output":"image",${extra}}]`,
        },
        ctx(port),
      )
      expect(out.status).toBe('success')
      expect(out.message).toContain('本批 2 项操作，执行 1 项，跳过 1 项')
      expect(out.message).toContain('- 第 2 条（add_generate）：')
      expect(out.message).toContain('由画布按 group 排列')
    }
    expect(seen.edits).toEqual(Array(4).fill([{ op: 'add_file', path: 'a.png', group: '素材' }]))
    seen.edits.length = 0
    const moved = await editCanvasTool.fn(
      { path: 'board.canvas.json', ops_json: '[{"op":"update","id":"id1","x":10,"y":20}]' },
      ctx(port),
    )
    expect(moved.status).toBe('success')
    expect(seen.edits).toEqual([[{ op: 'update', id: 'id1', x: 10, y: 20 }]])
  })

  test('run 使用本轮的生成端口与中止信号，产物写入改动清单', async () => {
    const { port, seen } = fakePort({
      ok: true,
      outputs: [{ path: 'generated/a.mp4' }],
      params: {},
    })
    const c = ctx(port, media)
    const out = await runCanvasTool.fn({ path: 'board.canvas.json', node: ['id2'] }, c)
    expect(seen.runs[0]!.media).toBe(media)
    expect(seen.runs[0]!.signal).toBe(c.signal)
    expect(out.fileChanges).toEqual([{ path: 'generated/a.mp4', changeType: 'created' }])
  })

  test('运行回执写出产物实测的宽高与时长和实际发送的参数；未设置参数时写明按缺省值生成', async () => {
    const { port } = fakePort({
      ok: true,
      outputs: [{ path: 'generated/a.mp4', size: { w: 1920, h: 1080 }, duration: 5.041 }],
      params: {},
    })
    const out = await runCanvasTool.fn(
      { path: 'board.canvas.json', node: ['id2'] },
      ctx(port, media),
    )
    expect(out.message).toBe(
      '已取得结果：\n  generated/a.mp4（1920×1080，5.04 秒）\n  发送的参数：未设置，按模型缺省值生成' +
        '\n核对画面：用 read_file 查看上述图片与视频是否符合提示词。',
    )
    port.run = async () => ({
      ok: true,
      outputs: [{ path: 'generated/b.mp4', size: { w: 854, h: 480 }, duration: 15 }],
      params: { resolution: '480P', duration: 15 },
    })
    const sent = await runCanvasTool.fn(
      { path: 'board.canvas.json', node: ['id2'] },
      ctx(port, media),
    )
    expect(sent.message).toContain('generated/b.mp4（854×480，15 秒）')
    expect(sent.message).toContain('发送的参数：{"resolution":"480P","duration":15}')
    const read = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(read.message).toContain('参数：未设置，按模型缺省值生成')
  })

  /** 原始失败形状：n=1 的生成卡得到两张图，回执只列出两个路径，没有写明哪一张是卡片的当前版本。 */
  test('同类产物不止一个或取回的不是当前版本时，回执写明卡片的当前版本；图片多于请求的张数时写明', async () => {
    const { port } = fakePort({
      ok: true,
      outputs: [
        { path: 'generated/20261020-033247.png' },
        { path: 'generated/20261020-033247-5.png' },
      ],
      params: { n: 1 },
      current: 'generated/20261020-033247.png',
    })
    const c = ctx(port, media)
    const out = await runCanvasTool.fn({ path: 'board.canvas.json', node: ['id2'] }, c)
    expect(out.message).toContain(
      '卡片的当前版本：generated/20261020-033247.png；本次其余 1 个结果保存为该卡的其他版本；请求 1 张，接口返回 2 张',
    )
    port.retrieve = async () => ({
      ok: true,
      outputs: [{ path: 'generated/b.mp4' }],
      params: {},
      current: 'generated/a.mp4',
    })
    const late = await retrieveCanvasTool.fn(
      { path: 'board.canvas.json', node: 'id2', version: 'v1' },
      c,
    )
    expect(late.message).toContain(
      '卡片的当前版本仍为 generated/a.mp4；本次结果保存为该卡的其他版本',
    )
    // 视频随附的尾帧图是另一张卡；只有一个视频时不写当前版本。
    port.run = async () => ({
      ok: true,
      outputs: [{ path: 'generated/a.mp4' }, { path: 'generated/a.jpg' }],
      params: {},
      current: 'generated/a.mp4',
    })
    const tail = await runCanvasTool.fn({ path: 'board.canvas.json', node: ['id2'] }, c)
    expect(tail.message).not.toContain('当前版本')
  })

  test('远端任务未结束时回执说明取回方式；没有生成通道时不调用端口', async () => {
    const { port, seen } = fakePort({ ok: false, message: '等待超时', pending: true })
    const pending = await runCanvasTool.fn(
      { path: 'board.canvas.json', node: ['id2'] },
      ctx(port, media),
    )
    expect(pending.message).toContain('retrieve_canvas')
    const noMedia = await runCanvasTool.fn({ path: 'board.canvas.json', node: ['id2'] }, ctx(port))
    expect(noMedia.message).toContain('当前执行不支持生成')
    expect(seen.runs).toHaveLength(1)
  })

  test('端口抛出的错误原文交给模型', async () => {
    const { port } = fakePort(DONE)
    port.read = async () => {
      throw new Error('board.canvas.json 不存在或不在当前项目中')
    }
    const out = await readCanvasTool.fn({ path: 'board.canvas.json' }, ctx(port))
    expect(out).toMatchObject({
      status: 'failure',
      message: 'board.canvas.json 不存在或不在当前项目中',
    })
  })

  test('取回指定版本只调用 retrieve，保留本轮端口、信号与文件回执', async () => {
    const { port, seen } = fakePort({
      ok: true,
      outputs: [{ path: 'generated/a.mp4' }],
      params: {},
      warning: '部分结果可用',
    })
    const c = ctx(port, media)
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(CanvasPort, port)]))
    const out = await registry.execute(
      'retrieve_canvas',
      {
        path: 'board.canvas.json',
        node: 'id2',
        version: 'v1',
      },
      c,
    )
    expect(out.status).toBe('success')
    expect(out.message).toContain('部分结果可用')
    expect(out.fileChanges).toEqual([{ path: 'generated/a.mp4', changeType: 'created' }])
    expect(seen.retrieves).toEqual([
      { path: 'board.canvas.json', node: 'id2', version: 'v1', media, signal: c.signal },
    ])
    expect(seen.runs).toEqual([])
    expect(seen.edits).toEqual([])
    await registry.execute('retrieve_canvas', { path: 'board.canvas.json', node: 'id2' }, c)
    expect(seen.retrieves[1]?.version).toBeUndefined()
    expect(seen.runs).toEqual([])
  })

  test('缺少编辑操作或生成节点时在权限检查前拒绝，端口不执行', async () => {
    const { port, seen } = fakePort(DONE)
    const c = ctx(port, media)
    const permissions: string[] = []
    c.requestPermission = async ({ toolName }) => {
      permissions.push(toolName)
      return { allowed: true }
    }
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, new Ports([provide(CanvasPort, port)]))
    for (const name of ['edit_canvas', 'run_canvas', 'retrieve_canvas', 'cancel_canvas']) {
      for (const args of [{}, { path: 'board.canvas.json' }]) {
        expect(await registry.execute(name, args, c)).toMatchObject({
          status: 'failure',
          executed: false,
          errorKind: 'invalid_tool_arguments',
        })
      }
    }
    expect(permissions).toEqual([])
    expect(seen).toEqual({
      creates: [],
      edits: [],
      batches: [],
      runs: [],
      retrieves: [],
      cancels: [],
    })
  })

  /**
   * 回执按端口返回的结果写明撤销、未发出、已结束；`stopped` 按收尾后的卡片状态区分任务可取回与结果未知。
   * 卡片未在生成时端口抛出，回执为未执行的失败。
   */
  test('cancel_canvas 按卡片名称取消，回执按结果写明；未在生成时为未执行的失败', async () => {
    const { port, seen } = fakePort(DONE)
    const c = ctx(port)
    const args = { path: 'board.canvas.json', node: 'id2' }
    const cancel = async (
      outcome: Awaited<ReturnType<CanvasPort['cancel']>>,
      after?: CanvasView['states'][string],
    ) => {
      port.cancel = async (path, node) => {
        seen.cancels.push({ path, node })
        return outcome
      }
      port.read = async () => (after ? { ...view(), states: { id2: after } } : view())
      return cancelCanvasTool.fn(args, c)
    }

    const cancelled = await cancel('cancelled')
    expect(cancelled).toMatchObject({ status: 'success', data: { outcome: 'cancelled' } })
    expect(cancelled.message).toContain('服务商已确认撤销，本次的占位版本与任务记录已删除')
    expect(seen.cancels).toEqual([{ path: 'board.canvas.json', node: 'id2' }])
    expect((await cancel('not_submitted')).message).toContain('请求尚未发给服务商，不产生生成费用')
    expect((await cancel('ended')).message).toContain('在取消之前已结束，结果已写回画布')
    expect((await cancel('stopped', { state: 'pending', version: 'v1' })).message).toContain(
      '远端任务未能撤销，可能继续生成并计费；任务记录已保留（版本 v1），用 retrieve_canvas 取回结果',
    )
    expect(
      (await cancel('stopped', { state: 'unknown', message: '已停止等待；远端结果未知' })).message,
    ).toContain('没有可撤销的远端任务，远端结果未知')

    port.cancel = async () => {
      throw new Error('该卡片未在生成')
    }
    port.read = async () => view()
    expect(await cancelCanvasTool.fn(args, c)).toMatchObject({
      status: 'failure',
      executed: false,
      message: '该卡片未在生成',
    })
    const missing = await cancelCanvasTool.fn({ ...args, node: '镜头Z' }, c)
    expect(missing).toMatchObject({ executed: false, errorKind: 'invalid_tool_arguments' })
    expect(seen.cancels).toHaveLength(5)
  })
})

async function inAndroidHost(
  test: (home: string) => Promise<void>,
  answer: (op: string, body: Record<string, unknown>, home: string) => Promise<Response>,
) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const socket = process.env.QYWORK_HOST_SOCKET
  const home = process.env.QYWORK_HOME
  const fetch = globalThis.fetch
  const dir = await mkdtemp(join(tmpdir(), 'qy-video-'))
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOST_SOCKET = join(dir, 'host.sock')
    process.env.QYWORK_HOME = dir
    globalThis.fetch = (async (url, init) => {
      expect(url).toBe('http://host/video')
      const body = JSON.parse(String(init?.body))
      return answer(body.op, body, dir)
    }) as typeof globalThis.fetch
    await test(dir)
  } finally {
    globalThis.fetch = fetch
    Object.defineProperty(process, 'platform', platform)
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
    if (home === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = home
  }
}

describe('export_timeline', () => {
  /** 两段片段的时间线「成片」（id tl）与一张生成卡「镜头」；导出后右侧多一张视频卡。 */
  const board = (exported: boolean): CanvasView => {
    const order = ['tl', 'g', 'out']
    const r = applyCanvasOps(
      emptyCanvas(),
      [
        {
          op: 'add_timeline',
          name: '成片',
          clips: [
            { path: 'generated/a.mp4', in: 0, out: 5 },
            { path: 'generated/b.mp4', in: 1, out: 3.5 },
          ],
        },
        { op: 'add_generate', output: 'video', name: '镜头' },
        ...(exported ? [{ op: 'add_file', path: 'generated/成片.mp4' } as CanvasOp] : []),
      ],
      () => order.shift()!,
    )
    if (!r.ok) throw new Error(r.error)
    return { path: 'board.canvas.json', doc: r.doc, states: {} }
  }

  test('按名称找到时间线交给端口导出，使用本轮的中止信号；回执写明段数、时长、成片路径与新卡，并计入文件改动', async () => {
    const { port } = fakePort(DONE)
    const calls: { path: string; nodeId: string; signal: AbortSignal }[] = []
    let done = false
    port.read = async () => board(done)
    port.exportTimeline = async (path, nodeId, signal) => {
      calls.push({ path, nodeId, signal })
      done = true
      return { nodeId: 'out', path: 'generated/成片.mp4' }
    }
    const c = ctx(port)
    const out = await exportTimelineTool.fn({ path: 'board.canvas.json', node: '成片' }, c)
    expect(calls).toEqual([{ path: 'board.canvas.json', nodeId: 'tl', signal: c.signal }])
    expect(out.status).toBe('success')
    expect(out.message).toContain('已导出「成片」（2 段，共 7.5 秒）')
    expect(out.message).toContain('成片保存为 generated/成片.mp4')
    expect(out.fileChanges).toEqual([{ path: 'generated/成片.mp4', changeType: 'created' }])
  })

  test('安卓本机页面与解码器分别探测，未注入、能力丢失或页面未确认时不发起导出', async () => {
    const { port } = fakePort(DONE)
    port.read = async () => board(false)
    port.exportTimeline = async () => ({ nodeId: 'out', path: 'generated/成片.mp4' })
    const args = { path: 'board.canvas.json', node: '成片' }
    let ready = false
    await inAndroidHost(
      async () => {
        const c = ctx(port)
        expect((await exportTimelineTool.fn(args, c)).status).toBe('failure')
        const ports = new Ports([
          provide(CanvasPort, port),
          provide(TimelineExportPort, { available: androidTimelineAvailable }),
        ])
        const run = () => exportTimelineTool.fn(args, { ...c, port: ports.get })
        expect((await run()).status).toBe('failure')
        ready = true
        expect((await run()).data?.path).toBe('generated/成片.mp4')
        ready = false
        expect((await run()).status).toBe('failure')
        expect(await androidVideoDecoder()).toBeUndefined()
      },
      async (op) => new Response(op === 'timeline' && ready ? 'timeline' : ''),
    )
  })

  test('不是时间线或名称不存在时不调用端口；端口报错时原文交给模型', async () => {
    const { port } = fakePort(DONE)
    let calls = 0
    port.read = async () => board(false)
    port.exportTimeline = async () => {
      calls++
      throw new Error('没有界面开始导出')
    }
    const card = await exportTimelineTool.fn({ path: 'board.canvas.json', node: '镜头' }, ctx(port))
    expect(card).toMatchObject({ status: 'failure', message: '「镜头」不是时间线' })
    const missing = await exportTimelineTool.fn(
      { path: 'board.canvas.json', node: '不存在' },
      ctx(port),
    )
    expect(missing.status).toBe('failure')
    expect(calls).toBe(0)
    const failed = await exportTimelineTool.fn(
      { path: 'board.canvas.json', node: '成片' },
      ctx(port),
    )
    expect(failed).toMatchObject({ status: 'failure', message: '没有界面开始导出' })
  })
})

describe('capture_canvas_frame', () => {
  const OFFICE: OfficePort = {
    python: process.execPath,
    worker: join(import.meta.dir, 'office-worker.test-helper.ts'),
    apps: {
      docx: { available: true, reason: '' },
      xlsx: { available: true, reason: '' },
      pptx: { available: true, reason: '' },
    },
    videoDecoder: true,
    enabled: () => true,
  }
  const MADE = {
    prompt: '',
    provider: 'p',
    model: 'm',
    params: {},
    inputs: [],
    at: '2026-10-27T00:00:00.000Z',
  }
  const PATH = 'board.canvas.json'

  /**
   * 画布：图片卡「小满」（id1）、当前版本为 generated/clip.mp4 的视频卡「1-1 视频」（id2）、
   * 只有待取回版本的视频卡「1-2 视频」（id3）、视频文件卡「坏视频」（id4，模拟 worker 对它报告无法打开）。
   */
  async function board(): Promise<{ root: string; view: CanvasView }> {
    const root = await mkdtemp(join(tmpdir(), 'qywork-canvas-frame-'))
    await mkdir(join(root, 'generated'), { recursive: true })
    await writeFile(join(root, 'generated', 'clip.mp4'), 'mp4')
    await writeFile(join(root, 'broken.mp4'), 'mp4')
    let n = 0
    const r = applyCanvasOps(
      emptyCanvas(),
      [
        { op: 'add_file', path: '角色/小满.png', name: '小满' },
        { op: 'add_generate', output: 'video', name: '1-1 视频' },
        { op: 'add_generate', output: 'video', name: '1-2 视频' },
        { op: 'add_file', path: 'broken.mp4', name: '坏视频' },
      ],
      () => `id${++n}`,
    )
    if (!r.ok) throw new Error(r.error)
    const a = addVersions(r.doc, 'id2', [{ id: 'v1', path: 'generated/clip.mp4', made: MADE }])
    if (!a.ok) throw new Error(a.error)
    const b = addVersions(a.doc, 'id3', [{ id: 'v2', path: 'generated/1-2.task.json', made: MADE }])
    if (!b.ok) throw new Error(b.error)
    return { root, view: { path: PATH, doc: b.doc, states: {} } }
  }

  const decoder = desktopVideoDecoder(OFFICE)

  function frameCtx(root: string, port: CanvasPort, video: VideoDecoderPort | null = decoder) {
    return {
      ...ctx(port),
      workspaceRoot: root,
      state: openBatchBudget(new Map(), 100_000, 25_000),
      port: new Ports([
        provide(CanvasPort, port),
        ...(video ? [provide(VideoDecoderPort, video)] : []),
      ]).get,
    }
  }

  /** 端口记录每次取帧，并在取帧后的读取中带上新卡（id9），与服务端的落盘结果一致。 */
  function capturing(view: CanvasView) {
    const { port } = fakePort(DONE)
    const captures: { path: string; nodeId: string; label: string; png: Uint8Array }[] = []
    let landed: string | null = null
    port.read = async () => {
      if (!landed) return view
      const r = applyCanvasOps(view.doc, [{ op: 'add_file', path: landed }], () => 'id9')
      if (!r.ok) throw new Error(r.error)
      return { ...view, doc: r.doc }
    }
    port.captureFrame = async (path, nodeId, label, png) => {
      captures.push({ path, nodeId, label, png })
      landed = `generated/1-1 视频_${label}.png`
      return { nodeId: 'id9', path: landed }
    }
    return { port, captures }
  }

  test('只要求画布通道与视频解码器，文档端口不能替代解码器，需要写权限', () => {
    const has = (ports: Ports) => {
      const registry = new ToolRegistry()
      registerBuiltinTools(registry, ports)
      return registry.has('capture_canvas_frame')
    }
    const canvas = provide(CanvasPort, fakePort(DONE).port)
    const office = provide(OfficePort, OFFICE)
    const video = provide(VideoDecoderPort, decoder)
    expect(has(new Ports([canvas, video]))).toBe(true)
    expect(has(new Ports([canvas, office]))).toBe(false)
    expect(has(new Ports([video]))).toBe(false)
    expect(has(new Ports([canvas]))).toBe(false)
    expect(has(new Ports([office]))).toBe(false)
    expect(resolveAction(captureCanvasFrameTool, {}).kind).toBe('write')
    expect(captureCanvasFrameTool.permissionEffect).toBe('write')
  })

  test('截取当前版本视频的一帧交给端口落盘：名称按时刻，回执写明新卡并附上画面', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    const c = frameCtx(root, port)
    const out = await captureCanvasFrameTool.fn({ path: PATH, node: '1-1 视频', at: 2.5 }, c)
    expect(out.status).toBe('success')
    expect(captures).toHaveLength(1)
    expect(captures[0]).toMatchObject({ path: PATH, nodeId: 'id2', label: '2.5s' })
    expect([...captures[0]!.png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(out.message).toContain('已截取「1-1 视频」2.5 秒处的一帧')
    expect(out.message).toContain('保存为 generated/1-1 视频_2.5s.png')
    expect(out.message).toContain('新卡「1-1 视频_2.5s」位于该视频卡右侧')
    expect(out.data).toMatchObject({ nodeId: 'id9', path: 'generated/1-1 视频_2.5s.png' })
    expect((out.data?.images as unknown[]).length).toBe(1)
    expect(out.fileChanges).toEqual([
      { path: 'generated/1-1 视频_2.5s.png', changeType: 'created' },
    ])
  })

  test('时刻为 0 时名称为首帧，不小于视频时长时为尾帧且回执写实际截取的时间', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    const c = frameCtx(root, port)
    await captureCanvasFrameTool.fn({ path: PATH, node: '1-1 视频', at: 0 }, c)
    const tail = await captureCanvasFrameTool.fn({ path: PATH, node: 'id2', at: 99 }, c)
    expect(captures.map((x) => x.label)).toEqual(['首帧', '尾帧'])
    expect(tail.message).toContain('5.96 秒处的一帧')
  })

  test('关闭文档功能不应禁用已提供的视频解码器', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    const c = frameCtx(root, port)
    c.port = new Ports([
      provide(CanvasPort, port),
      provide(VideoDecoderPort, decoder),
      provide(OfficePort, { ...OFFICE, enabled: () => false }),
    ]).get
    const result = await captureCanvasFrameTool.fn({ path: PATH, node: 'id2', at: 1 }, c)
    expect(result.status).toBe('success')
    expect(captures.map((x) => x.label)).toEqual(['1s'])
  })

  test('安卓普通项目按次交接实体文件，解码失败不留交接副本或图片卡', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    await inAndroidHost(
      async (home) => {
        const video = await androidVideoDecoder()
        expect(video).toBeDefined()
        const out = await captureCanvasFrameTool.fn(
          { path: PATH, node: 'id2', at: 0 },
          frameCtx(root, port, video!),
        )
        expect(out.message).toContain('本机无法解码')
        expect(await readdir(join(home, 'tree-transfer'))).toEqual([])
        expect(captures).toEqual([])
      },
      async (op, body, home) => {
        if (op === 'probe') return new Response('frame')
        expect(body.file).toMatch(/^[a-f0-9-]{36}$/)
        expect(await readFile(join(home, 'tree-transfer', String(body.file)), 'utf8')).toBe('mp4')
        return new Response('', { status: 422 })
      },
    )
  })

  test('解码完成时已经停止，迟到的帧不保存也不添加新卡', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    const ac = new AbortController()
    const c = frameCtx(root, port, {
      async capture(...args) {
        const frame = await decoder.capture(...args)
        ac.abort()
        return frame
      },
    })
    const result = await captureCanvasFrameTool.fn(
      { path: PATH, node: 'id2', at: 1 },
      { ...c, signal: ac.signal },
    )
    expect(result.status).toBe('failure')
    expect(ac.signal.aborted).toBe(true)
    expect(captures).toEqual([])
  })

  test('不是视频卡、只有待取回版本、时刻不合法或没有解码器时不取帧；解码失败时返回原因', async () => {
    const { root, view } = await board()
    const { port, captures } = capturing(view)
    const c = frameCtx(root, port)
    const run = (args: Record<string, unknown>, context = c) =>
      captureCanvasFrameTool.fn({ path: PATH, node: '1-1 视频', at: 1, ...args }, context)
    expect(await run({ node: '小满' })).toMatchObject({
      status: 'failure',
      message: '「小满」不是视频卡',
      errorKind: 'invalid_tool_arguments',
    })
    expect((await run({ node: '1-2 视频' })).message).toBe('「1-2 视频」尚无视频结果')
    for (const at of [-1, '3', Number.NaN, null]) {
      expect(await run({ at })).toMatchObject({ errorKind: 'invalid_tool_arguments' })
    }
    expect((await run({}, frameCtx(root, port, null))).message).toContain('没有可用的视频解码器')
    const broken = await run({ node: '坏视频' })
    expect(broken.status).toBe('failure')
    expect(broken.message).toContain('broken.mp4 无法打开')
    expect(captures).toEqual([])
  })
})
