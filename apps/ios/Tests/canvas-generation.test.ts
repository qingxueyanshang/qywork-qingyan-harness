/** 覆盖 iOS 画布生成、原任务取回、取消、并发和写回冲突。只用本地桥回执，不发网络请求。 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { ToolContext } from '@qywork/agent/loop'
import {
  applyCanvasOps,
  type CanvasOp,
  emptyCanvas,
  parseCanvas,
  serializeCanvas,
} from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { canvasGenerationTools, canvasTools } from '../Local/canvas.ts'
import { deliver } from '../Local/native.ts'

const catalog = ['image', 'video', 'audio'].map((output) => ({
  id: `model-${output}`,
  displayName: `本机${output}`,
  output,
  unit: 'request',
  unitPrice: 1,
  cloudSpec: {
    meter: {},
    operations:
      output === 'image'
        ? ['generate', 'edit']
        : output === 'video'
          ? ['text_to_video', 'reference_to_video']
          : ['speech'],
    inputs: { maxImages: 2, maxVideos: 0, transport: 'multipart' },
    mention: { image: '图{n}' },
    params: [
      { name: 'n', type: 'integer', min: 1, max: 2, default: 1, description: '数量' },
      { name: 'source_url', type: 'string', inputUrl: true, description: '链接' },
    ],
  },
}))
const path = '镜头.canvas.json',
  root = '/projects/3ae0e697-0d4f-4331-a007-b87159813a16'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const bridge = globalThis as typeof globalThis & { __qyNative?: (text: string) => string }
const original = bridge.__qyNative
const files = new Map<string, string>()
const versions = new Map<string, string>()
interface Call {
  id: number
  op: string
  root: string
  path: string
  text: string
  expected: string | null
  action: string
  taskId: string
  request: { id: string; model: string; prompt: string }
  inputs: unknown[]
  output: string
  index: number
}
const calls: Call[] = []
const sent = () => calls.filter((c) => c.action === 'submit')
const downloads = () => calls.filter((c) => c.action === 'download')
const records = () => [...files.keys()].filter((p) => p.endsWith('.task.json'))
const info = (path: string) => ({
  mime: path.endsWith('.png') ? 'image/png' : path.endsWith('.mp4') ? 'video/mp4' : 'audio/wav',
  bytes: files.get(path)!.length,
  version: sha(files.get(path)!),
})
const reply = (c: Call, value: unknown) => deliver(c.id, JSON.stringify({ done: true, value }))
const fail = (c: Call, code: string) =>
  deliver(c.id, JSON.stringify({ failure: { code, message: code } }))
let intercept: (c: Call) => boolean
let types: string[]
let abort: AbortController
const state = () => {
  const doc = parseCanvas(files.get(path)!)
  if (!doc.ok) throw Error(doc.error)
  return doc.doc
}
const card = (name = '海报') => {
  const node = state().nodes.find((n) => n.name === name)
  if (node?.type !== 'generate') throw Error('缺少卡片')
  return node
}
function setup(ops: CanvasOp[]) {
  const r = applyCanvasOps(emptyCanvas(), ops)
  if (!r.ok) throw Error(r.error)
  const text = serializeCanvas(r.doc)
  files.set(path, text)
  versions.set(path, sha(text))
}
function generate(name = '海报', output: 'video' | 'audio' | 'image' = 'image') {
  return {
    op: 'add_generate' as const,
    name,
    output,
    provider: 'qywork',
    model: `model-${output}`,
    prompt: '晴朗的海边',
  }
}
function call(
  name: string,
  params: Record<string, unknown> = {},
  owner = 'owner',
  rows: unknown = catalog,
  accounting?: Parameters<typeof canvasGenerationTools>[1],
) {
  const ctx = {
    workspaceRoot: root,
    conversationId: owner,
    signal: abort.signal,
    emit() {},
    port: (port: unknown) =>
      port === FileReadPort
        ? {
            mark: (p: string, v: string) => versions.set(p, v),
            seen: (p: string) => versions.get(p),
          }
        : null,
  } as unknown as ToolContext
  const tool = [...canvasGenerationTools(rows, accounting), ...canvasTools].find(
    (t) => t.name === name,
  )!
  return tool.fn({ path, ...params }, ctx)
}
const run = (...node: string[]) => call('run_canvas', { node: node.length ? node : ['海报'] })
const retrieve = (node = '海报') => call('retrieve_canvas', { node }, 'owner', [])
const cancel = (node = '海报') => call('cancel_canvas', { node })
function server(c: Call) {
  if (c.op === 'cancel') return fail(c, 'ECANCELED')
  expect(c.root).toBe(root)
  calls.push(c)
  if (intercept(c)) return
  const text = files.get(c.path)
  if (c.op === 'read')
    return text === undefined ? fail(c, 'ENOENT') : reply(c, { text, version: sha(text) })
  if (c.op === 'write' || c.action === 'remove') {
    if (c.expected === null ? text !== undefined : text === undefined || c.expected !== sha(text))
      return fail(c, 'ESTALE')
    if (c.action === 'remove') {
      files.delete(c.path)
      return reply(c, { removed: true })
    }
    files.set(c.path, c.text)
    return reply(c, { path: c.path, version: sha(c.text) })
  }
  expect(c.op).toBe('canvas.job')
  if (c.action === 'inspect') return text ? reply(c, info(c.path)) : fail(c, 'ENOENT')
  if (c.action === 'submit') {
    const record = `generated/${c.request.id}.task.json`
    expect(JSON.parse(files.get(record)!).taskId).toBe(c.request.id)
    expect(files.get(path)).toContain(record)
    return reply(c, { id: c.request.id })
  }
  if (c.action === 'cancel') return reply(c, { status: 'cancelled', credits: 0, files: 0 })
  if (c.action === 'status')
    return reply(c, { status: 'succeeded', credits: 1.25, files: types.length })
  expect(c.action).toBe('download')
  const output = `${c.output}-${c.index + 1}.${types[c.index]}`
  if (files.has(output)) return fail(c, 'EEXIST')
  files.set(output, 'media')
  return reply(c, { path: output, ...info(output), width: 320, height: 180 })
}
beforeEach(() => {
  abort = new AbortController()
  types = ['png']
  calls.length = 0
  versions.clear()
  files.clear()
  intercept = () => false
  setup([generate()])
  bridge.__qyNative = (raw) => {
    const c = JSON.parse(raw)
    queueMicrotask(() => server(c))
    return '{}'
  }
})
afterEach(() => {
  if (original) bridge.__qyNative = original
  else delete bridge.__qyNative
})

test('无授权不注册；空目录只允许处理原任务，拒绝自报型号、网址和非法参数', async () => {
  expect(canvasGenerationTools()).toHaveLength(0)
  for (const rows of [[], [{ ...catalog[0], cloudSpec: null }]])
    expect(canvasGenerationTools(rows).map((t) => t.name)).toEqual([
      'retrieve_canvas',
      'cancel_canvas',
    ])
  for (const fields of [
    { provider: 'another' },
    { model: 'model-video' },
    { model: 'unknown' },
    { params: { n: 3 } },
    { params: { source_url: 'https://example.invalid/video.mp4' } },
    { params: { bogus: 1 } },
  ]) {
    setup([{ ...generate(), ...fields }])
    expect((await run()).status).toBe('failure')
  }
  expect(sent()).toEqual([])
  expect(records()).toEqual([])
})
test('账本先登记再提交，网关确认费用后才下载；原任务续取复用同一费用标识', async () => {
  const order: string[] = []
  const accounting: NonNullable<Parameters<typeof canvasGenerationTools>[1]> = {
    remember(ctx, model, id) {
      expect(ctx.conversationId).toBe('owner')
      expect(model).toBe('model-image')
      expect(files.get(path)).toContain(id)
      order.push(`remember:${id}`)
    },
    spend(ctx, value, id) {
      expect(ctx.workspaceRoot).toBe(root)
      expect(value).toMatchObject({
        provider: 'qywork',
        kind: 'qywork_images',
        output: 'image',
        model: 'model-image',
        quantity: 1,
        cost: 1.25,
        currency: 'CREDIT',
      })
      order.push(`spend:${id}`)
    },
  }
  intercept = (c) => {
    if (c.action === 'submit') order.push(`submit:${c.request.id}`)
    if (c.action === 'download') {
      order.push(`download:${c.taskId}`)
      fail(c, 'offline')
      return true
    }
    return false
  }
  const out = await call('run_canvas', { node: ['海报'] }, 'owner', catalog, accounting)
  const id = sent()[0]!.request.id
  expect(out.resultState).toBe('unknown')
  expect(order).toEqual([`remember:${id}`, `submit:${id}`, `spend:${id}`, `download:${id}`])
  intercept = () => false
  expect((await call('retrieve_canvas', { node: '海报' }, 'owner', [], accounting)).status).toBe(
    'success',
  )
  expect(order.at(-1)).toBe(`spend:${id}`)
  expect(order).toHaveLength(5)
  expect(sent()).toHaveLength(1)
})
test('登记失败不能提交，结算登记失败不能下载，未确认的网关回执不记费用', async () => {
  let block = true,
    spends = 0
  const accounting = {
    remember() {
      if (block) throw Error('任务登记失败')
    },
    spend() {
      spends++
      throw Error('费用登记失败')
    },
  }
  const start = () => call('run_canvas', { node: ['海报'] }, 'owner', catalog, accounting)
  expect((await start()).message).toContain('任务登记失败')
  expect(sent()).toHaveLength(0)
  expect(records()).toHaveLength(0)
  block = false
  expect((await start()).message).toContain('费用登记失败')
  expect(downloads()).toHaveLength(0)
  expect(records()).toHaveLength(1)
  intercept = (c) => {
    if (c.action === 'status') {
      reply(c, { status: 'unknown', credits: 99, files: 0 })
      return true
    }
    return false
  }
  expect((await call('retrieve_canvas', { node: '海报' }, 'owner', [], accounting)).status).toBe(
    'failure',
  )
  expect(spends).toBe(1)
})

test('同卡仅提交一次，模板、参考文件顺序和目录默认值沿用画布规格，费用只登记一次', async () => {
  files.set('参考.png', 'pixels')
  files.set('内容.txt', '春日')
  setup([
    { op: 'add_file', path: '参考.png', ref: '$a' },
    { op: 'add_file', path: '内容.txt', ref: '$b' },
    { ...generate(), ref: '$c', prompt: '@[$a] @[$b]' },
    { op: 'connect', from: '$a', to: '$c', role: 'reference' },
    { op: 'connect', from: '$b', to: '$c', role: 'text' },
  ])
  const result = await run('海报', '海报')
  expect(result.status).toBe('success')
  expect(sent()).toHaveLength(1)
  const task = sent()[0]!.request.id
  expect(task).toMatch(/^mj_[0-9a-f]{16}$/)
  expect(sent()[0]).toMatchObject({
    request: {
      model: 'model-image',
      prompt: '图1 春日',
      operation: 'edit',
      params: { n: 1 },
      mimes: ['image/png'],
    },
    inputs: [{ role: 'reference', path: '参考.png', version: sha('pixels') }],
  })
  expect(card().versions).toMatchObject([
    { path: `generated/${task}-1.png`, size: { w: 320, h: 180 } },
  ])
  expect(records()).toEqual([])
  expect(state().runs).toMatchObject([{ result: 'done', cost: 1.25, currency: 'CREDIT', task }])
  expect(versions.get(path)).toBe(sha(files.get(path)!))
})
test('按依赖处理批内卡片，视频主片与尾帧分别写回，未指定的卡不运行', async () => {
  setup([
    { ...generate(), ref: '$up' },
    { ...generate('片尾', 'video'), ref: '$down' },
    { op: 'connect', from: '$up', to: '$down', role: 'reference' },
    generate('旁白', 'audio'),
  ])
  intercept = (c) => {
    if (c.action === 'submit' && c.request.model === 'model-video') types = ['png', 'mp4']
    return false
  }
  const outcome = await run('片尾', '海报')
  expect(outcome.status).toBe('success')
  expect(sent().map((c) => c.request.model)).toEqual(['model-image', 'model-video'])
  expect(card('片尾').versions[0]!.path).toEndWith('.mp4')
  expect(state().nodes.at(-1)).toMatchObject({ type: 'file', name: '片尾_尾帧' })
  expect(card('旁白').versions).toHaveLength(0)
})

function unavailable(c: Call) {
  if (c.action === 'status') {
    fail(c, 'offline')
    return true
  }
  return false
}
async function pendingTask() {
  intercept = unavailable
  const pending = await run()
  expect(pending.resultState).toBe('unknown')
  intercept = () => false
  return sent()[0]!.request.id
}

test('提交丢失应答时只查原任务，未确认时跨轮保留占位；下架后仍能取回且不重复结算', async () => {
  intercept = (c) => {
    if (c.action === 'submit' || c.action === 'status') {
      fail(c, 'offline')
      return true
    }
    return false
  }
  const pending = await run()
  expect(pending.resultState).toBe('unknown')
  const taskId = sent()[0]!.request.id
  expect(card().versions[0]!.path).toBe(records()[0]!)
  const version = card().current
  expect(state().runs?.[0]).toMatchObject({ result: 'pending', task: taskId, version })
  expect((await run()).status).toBe('failure')
  expect(sent()).toHaveLength(1)
  versions.clear()
  intercept = () => false
  expect((await retrieve()).errorKind).toBe('stale_write')
  await call('read_canvas')
  const output = await retrieve()
  expect(output.status).toBe('success')
  expect(card().current).toBe(version)
  expect(records()).toHaveLength(0)
  expect(calls.filter((c) => c.action === 'status').map((c) => c.taskId)).toEqual([taskId, taskId])
  expect(downloads().map((c) => c.taskId)).toEqual([taskId])
  expect(sent()).toHaveLength(1)
  expect(state().runs?.map((r) => r.cost)).toEqual([undefined, 1.25])
  expect((await retrieve()).status).toBe('failure')
})
test('已有原件时多图交付选中本次首图，不改历史；音频从 speech 操作交付', async () => {
  await run()
  const last = card().current
  types = ['png', 'png']
  expect((await run()).status).toBe('success')
  const image = card()
  expect(image.versions).toHaveLength(3)
  expect(image.current).toBe(image.versions[1]!.id)
  expect(image.current).not.toBe(last)
  setup([generate('旁白', 'audio')])
  types = ['wav']
  expect((await run('旁白')).status).toBe('success')
  expect(sent().at(-1)?.request).toMatchObject({ operation: 'speech' })
  expect(card('旁白').versions[0]!.path).toEndWith('.wav')
})
test('第二个文件传输中断后按记录续取；不会追加第二个任务或重复下载第一张图', async () => {
  types = ['png', 'png']
  intercept = (c) => {
    if (c.action === 'download' && c.index === 1) {
      fail(c, 'offline')
      return true
    }
    return false
  }
  expect((await run()).resultState).toBe('unknown')
  intercept = () => false
  expect((await retrieve()).status).toBe('success')
  expect(downloads().map((c) => c.index)).toEqual([0, 1, 1])
  expect(sent()).toHaveLength(1)
  expect(card().versions).toHaveLength(2)
})
test('预占画布版本冲突只移除本次任务记录，不提交；交付冲突保留原件，重读后复用落盘产物', async () => {
  const initial = files.get(path)!
  intercept = (c) => {
    if (c.op === 'write' && c.path === path) files.set(path, `${initial} `)
    return false
  }
  expect((await run()).errorKind).toBe('stale_write')
  expect(sent()).toHaveLength(0)
  expect(records()).toHaveLength(0)
  await call('read_canvas')
  intercept = (c) => {
    if (c.action === 'download')
      files.set(path, files.get(path)!.replace('晴朗的海边', '傍晚的海边'))
    return false
  }
  expect((await run()).errorKind).toBe('stale_write')
  expect(card().prompt).toBe('傍晚的海边')
  expect(records()).toHaveLength(1)
  const record = JSON.parse(files.get(records()[0]!)!)
  expect(record.landed.files).toHaveLength(1)
  await call('read_canvas')
  intercept = unavailable
  expect((await retrieve()).status).toBe('success')
  expect(sent()).toHaveLength(1)
  expect(downloads()).toHaveLength(1)
  expect(calls.filter((c) => c.action === 'status')).toHaveLength(1)
  expect(card().prompt).toBe('傍晚的海边')
  expect(card().versions[0]!.made.prompt).toBe('晴朗的海边')
})
test('并发同卡只发布一次，任务进行中取消按原编号执行，跨会话拒绝撤销', async () => {
  const started = Promise.withResolvers<void>()
  intercept = (c) => {
    if (c.action === 'status') {
      started.resolve()
      return true
    }
    return false
  }
  const first = run()
  await started.promise
  expect((await call('cancel_canvas', { node: '海报' }, 'other')).status).toBe('failure')
  const second = run()
  const stopped = await cancel()
  expect(stopped.status).toBe('success')
  expect((await first).status).toBe('failure')
  expect((await second).status).toBe('failure')
  expect(sent()).toHaveLength(1)
  expect(calls.filter((c) => c.action === 'cancel').map((c) => c.taskId)).toEqual([
    sent()[0]!.request.id,
  ])
  expect(records()).toHaveLength(0)
  expect(card().versions).toHaveLength(0)
  expect(state().runs?.at(-1)?.result).toBe('cancelled')
})
test('原生预检发现同名素材已换版时不查询或下载，也不覆盖原有结果', async () => {
  await run()
  const current = card().current
  const queries = calls.filter((c) => c.action === 'status').length
  intercept = (c) => {
    if (c.action === 'submit') {
      fail(c, 'ESTALE')
      return true
    }
    return false
  }
  const response = await run()
  expect(response.errorKind).toBe('stale_write')
  expect(card().current).toBe(current)
  expect(records()).toEqual([])
  expect(downloads()).toHaveLength(1)
  expect(calls.filter((c) => c.action === 'status')).toHaveLength(queries)
})

test('网关答复成功不是取消成功；已生成的结果保留到按原编号取回', async () => {
  const taskId = await pendingTask()
  intercept = (c) => {
    if (c.action === 'cancel') {
      reply(c, { status: 'succeeded', files: 1, credits: 2 })
      return true
    }
    return false
  }
  expect((await cancel()).status).toBe('failure')
  expect(records()).toHaveLength(1)
  expect((await retrieve()).status).toBe('success')
  expect(downloads()[0]!.taskId).toBe(taskId)
  expect(sent()).toHaveLength(1)
})
test('拒绝被改写的任务号、跨目录输出、外部网址和网关伪造的下载路径', async () => {
  await pendingTask()
  const record = records()[0]!,
    original = JSON.parse(files.get(record)!)
  for (const fields of [
    { taskId: 'mj_0123456789abcdef' },
    { taskId: 'https://example.invalid' },
    { output: 'generated/../xx' },
    { output: '/a.png' },
    { provider: 'other' },
  ]) {
    files.set(record, JSON.stringify({ ...original, ...fields }))
    expect((await retrieve()).status).toBe('failure')
    expect((await cancel()).status).toBe('failure')
  }
  expect(calls.filter((c) => c.action === 'cancel')).toHaveLength(0)
  expect(downloads()).toHaveLength(0)
  files.set(record, JSON.stringify(original))
  intercept = (c) => {
    if (c.action === 'download') {
      reply(c, {
        path: 'https://example.invalid/1.png',
        mime: 'image/png',
        version: sha('a'),
        bytes: 1,
      })
      return true
    }
    return false
  }
  expect((await retrieve()).status).toBe('failure')
  expect(card().versions[0]!.path).toBe(record)
  expect(records()).toHaveLength(1)
})
test('整批在收费前排除循环；独立卡可同时提交并合并两次版本写回', async () => {
  setup([
    generate('独立'),
    { ...generate('甲'), ref: '$a' },
    { ...generate('乙'), ref: '$b' },
    { op: 'connect', from: '$a', to: '$b', role: 'reference' },
    { op: 'connect', from: '$b', to: '$a', role: 'reference' },
  ])
  expect((await run('独立', '甲', '乙')).message).toContain('循环依赖')
  expect(sent()).toHaveLength(0)
  setup([generate('甲'), generate('乙')])
  let first: Call | undefined
  intercept = (c) => {
    if (c.action !== 'status') return false
    if (!first) {
      first = c
      return true
    }
    reply(first, { status: 'succeeded', files: 1, credits: 1 })
    return false
  }
  const result = await run('甲', '乙')
  expect(result.status).toBe('success')
  expect(sent()).toHaveLength(2)
  expect(card('甲').versions).toHaveLength(1)
  expect(card('乙').versions).toHaveLength(1)
  expect(state().runs).toHaveLength(2)
  expect(records()).toEqual([])
})

test('下游不使用失败上游的历史产物；发送前停止不触发提交', async () => {
  setup([
    { ...generate(), ref: '$up' },
    { ...generate('片尾', 'video'), ref: '$down' },
    { op: 'connect', from: '$up', to: '$down', role: 'reference' },
  ])
  await run()
  intercept = (c) => {
    if (c.action === 'status') {
      reply(c, { status: 'failed', error: '测试失败' })
      return true
    }
    return false
  }
  const result = await run('片尾', '海报')
  expect(result.message).toContain('上游未完成')
  expect(sent()).toHaveLength(2)
  expect(card().versions).toHaveLength(1)
  intercept = (c) => {
    if (c.op === 'write' && c.path === path) abort.abort()
    return false
  }
  expect((await run()).status).toBe('failure')
  expect(sent()).toHaveLength(2)
  expect(records()).toHaveLength(0)
})
