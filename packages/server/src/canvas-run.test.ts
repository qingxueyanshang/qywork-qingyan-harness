/**
 * 覆盖 `canvas/runs.ts` 的运行、取回与取消、`canvas.run` 与 `file.changed` 的时序，
 * 以及 `canvas/port.ts` 经 `canvas/service.ts` 转发的工具进度。
 *
 * 生成端口为模拟实现：每次调用返回一个可从外部推进的句柄（任务号回调、完成、失败），
 * 测试据此控制「生成进行到一半」的时刻。中止信号到达时调用以中止原因拒绝，与真实端口一致。
 */

import { describe, expect, setSystemTime, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { findMediaModel } from '@qywork/ai'
import {
  type AgentEvent,
  ART_SIZE_PARAM,
  applyCanvasOps,
  type CanvasDoc,
  type CanvasGenerateNode,
  type CanvasOp,
  canvasRunLabel,
  emptyCanvas,
  parseCanvas,
  serializeCanvas,
} from '@qywork/core'
import type { MediaCall, MediaCallResult, MediaPort } from '@qywork/tools'
import { CanvasFailure, type CanvasWorkspace } from './canvas/docs.ts'
import { canvasPort } from './canvas/port.ts'
import { CanvasService } from './canvas/service.ts'

const PATH = 'board.canvas.json'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const MP4 = new Uint8Array([0, 0, 0, 24])

/** 带真实 IHDR 的 PNG 头：服务端从这 24 字节读取宽高。 */
function pngHead(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return new Uint8Array(b)
}

/** 一次端口调用：`submit` 触发任务号回调，`finish` 使调用返回。 */
interface Pending {
  call: MediaCall
  submit(taskId?: string): Promise<void>
  finish(result: MediaCallResult): void
}

function fakePort(): { port: MediaPort; calls: Pending[]; next(): Promise<Pending> } {
  const calls: Pending[] = []
  const waiters: ((p: Pending) => void)[] = []
  const port: MediaPort = {
    displayName: () => undefined,
    parameterTable: () => '',
    generate(call, signal) {
      if (!call.resumeTaskId) call.onSubmit?.()
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        const p: Pending = {
          call,
          submit: async (taskId = `task-${calls.length}`) => {
            await call.onTask?.({ taskId, provider: 'ark', model: 'seedance' })
          },
          finish: resolve,
        }
        calls.push(p)
        waiters.shift()?.(p)
      })
    },
  }
  const next = () =>
    new Promise<Pending>((resolve) => {
      const unclaimed = calls.find((c) => !(c as { claimed?: boolean }).claimed)
      if (unclaimed) {
        ;(unclaimed as { claimed?: boolean }).claimed = true
        resolve(unclaimed)
        return
      }
      waiters.push((p) => {
        ;(p as { claimed?: boolean }).claimed = true
        resolve(p)
      })
    })
  return { port, calls, next }
}

async function setup(ops: CanvasOp[]): Promise<{
  ws: CanvasWorkspace
  svc: CanvasService
  events: AgentEvent[]
  ids: Record<string, string>
}> {
  const root = await mkdtemp(join(tmpdir(), 'qywork-canvas-run-'))
  await writeFile(join(root, 'a.png'), PNG)
  await writeFile(join(root, 'b.png'), PNG)
  const r = applyCanvasOps(emptyCanvas(), ops)
  if (!r.ok) throw new Error(r.error)
  await writeFile(join(root, PATH), serializeCanvas(r.doc))
  const events: AgentEvent[] = []
  const svc = new CanvasService({ publish: (e) => events.push(e) })
  return { ws: { id: 'ws1', root }, svc, events, ids: r.refs }
}

async function onDisk(root: string): Promise<CanvasDoc> {
  const r = parseCanvas(await readFile(join(root, PATH), 'utf8'))
  if (!r.ok) throw new Error(r.error)
  return r.doc
}

async function node(root: string, id: string): Promise<CanvasGenerateNode> {
  const n = (await onDisk(root)).nodes.find((x) => x.id === id)
  if (n?.type !== 'generate') throw new Error(`${id} 不是生成节点`)
  return n
}

/** 等待条件成立；生成在另一个服务实例中进行时，测试只能按画布文件的状态判断进度。 */
async function until(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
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

const IMAGE_CARD: CanvasOp[] = [
  { op: 'add_file', ref: '$a', path: 'a.png', name: '小满' },
  { op: 'add_generate', ref: '$g', output: 'image', prompt: '@[$a] 戴一顶帽子' },
]
const VIDEO_CARD: CanvasOp[] = [
  { op: 'add_file', ref: '$a', path: 'a.png', name: '小满' },
  { op: 'add_generate', ref: '$v', output: 'video', prompt: '@[$a] 走出校门' },
]

describe('画布批量运行', () => {
  const success: MediaCallResult = {
    ok: true,
    provider: 'q',
    model: 'm',
    files: [{ bytes: PNG, mime: 'image/png' }],
  }
  const ops: CanvasOp[] = [
    { op: 'add_generate', ref: '$a', output: 'image', prompt: 'parent' },
    { op: 'add_generate', ref: '$b', output: 'image', prompt: 'child @[$a]' },
    { op: 'add_generate', ref: '$c', output: 'image', prompt: 'independent' },
  ]

  test('独立节点并行；批内依赖等待上游落盘后运行，重复 id 不重复生成', async () => {
    const { ws, svc, ids } = await setup(ops)
    const fake = fakePort()
    const batch = svc.runs.runBatch(ws, PATH, [ids.$b!, ids.$a!, ids.$c!, ids.$a!], {
      media: fake.port,
    })
    const started = await Promise.all([fake.next(), fake.next()])
    expect(started.map((p) => p.call.prompt).sort()).toEqual(['independent', 'parent'])
    expect(fake.calls).toHaveLength(2)
    started.find((p) => p.call.prompt === 'parent')!.finish(success)
    const child = await fake.next()
    const parent = await node(ws.root, ids.$a!)
    expect(child.call.inputs.map((i) => i.path)).toEqual([join(ws.root, parent.versions[0]!.path)])
    child.finish(success)
    started.find((p) => p.call.prompt === 'independent')!.finish(success)
    const results = await batch
    expect(results.map((r) => r.node)).toEqual([ids.$b!, ids.$a!, ids.$c!])
    expect(results.filter((r) => !r.result.ok)).toEqual([])
    expect(fake.calls).toHaveLength(3)
    expect((await onDisk(ws.root)).runs).toHaveLength(3)
  })

  /** 原始失败形状：一次批量最多同时提交 4 个节点，第 5 个起等待前面的节点结束。 */
  test('互不依赖的节点全部同时提交，不设数量上限；所有结果回写均保留', async () => {
    const { ws, svc, ids } = await setup(
      Array.from({ length: 6 }, (_, i) => ({
        op: 'add_generate',
        ref: `$${i}`,
        output: 'image',
        prompt: `p${i}`,
      })),
    )
    const fake = fakePort()
    const batch = svc.runs.runBatch(ws, PATH, Object.values(ids), { media: fake.port })
    // 六个调用都到达生成端口时没有任何一个已结束。
    const all = await Promise.all(Array.from({ length: 6 }, () => fake.next()))
    expect(fake.calls).toHaveLength(6)
    for (const p of all) p.finish(success)
    expect((await batch).every((r) => r.result.ok)).toBe(true)
    expect((await onDisk(ws.root)).runs).toHaveLength(6)
    for (const id of Object.values(ids)) expect((await node(ws.root, id)).versions).toHaveLength(1)
  })

  test('上游本次失败时下游不使用旧版本继续运行；独立节点不受影响', async () => {
    const { ws, svc, ids } = await setup(ops)
    const first = await svc.runs.run(ws, PATH, ids.$a!, {
      media: {
        displayName: () => undefined,
        parameterTable: () => '',
        generate: async () => success,
      },
    })
    await first.done
    const fake = fakePort()
    const batch = svc.runs.runBatch(ws, PATH, [ids.$b!, ids.$a!, ids.$c!], { media: fake.port })
    const started = await Promise.all([fake.next(), fake.next()])
    started.find((p) => p.call.prompt === 'parent')!.finish({ ok: false, message: '上游拒绝' })
    started.find((p) => p.call.prompt === 'independent')!.finish(success)
    const results = await batch
    expect(results[0]).toMatchObject({ node: ids.$b, skipped: true, result: { ok: false } })
    expect(results[1]).toMatchObject({ result: { ok: false, message: '上游拒绝' } })
    expect(results[2]).toMatchObject({ node: ids.$c, result: { ok: true } })
    expect(fake.calls).toHaveLength(2)
    expect((await node(ws.root, ids.$a!)).versions).toHaveLength(1)
    expect((await node(ws.root, ids.$b!)).versions).toHaveLength(0)
    const independent = await node(ws.root, ids.$c!)
    expect(independent.versions).toHaveLength(1)
    expect(independent.versions[0]!.path).toEndWith('.png')
  })

  test('未指定的上游不自动生成；有已有结果时允许复用', async () => {
    const { ws, svc, ids } = await setup(ops)
    const fake = fakePort()
    const absent = await svc.runs.runBatch(ws, PATH, [ids.$b!], { media: fake.port })
    expect(absent[0]).toMatchObject({ skipped: true, result: { ok: false } })
    expect(fake.calls).toHaveLength(0)
    await (
      await svc.runs.run(ws, PATH, ids.$a!, {
        media: {
          displayName: () => undefined,
          parameterTable: () => '',
          generate: async () => success,
        },
      })
    ).done
    const batch = svc.runs.runBatch(ws, PATH, [ids.$b!], { media: fake.port })
    ;(await fake.next()).finish(success)
    expect((await batch)[0]!.result.ok).toBe(true)
    expect((await node(ws.root, ids.$a!)).versions).toHaveLength(1)
  })

  test('循环、无效 id、文件节点或空数组在任何生成提交之前拒绝', async () => {
    const { ws, svc, ids } = await setup([
      ...ops,
      { op: 'connect', from: '$b', to: '$a', role: 'reference' },
      { op: 'add_file', path: 'a.png', ref: '$f' },
    ])
    const fake = fakePort()
    for (const selected of [
      [],
      [ids.$c!, 'missing'],
      [ids.$c!, ids.$f!],
      [ids.$c!, ids.$a!, ids.$b!],
    ]) {
      await expect(svc.runs.runBatch(ws, PATH, selected, { media: fake.port })).rejects.toThrow()
    }
    expect(fake.calls).toHaveLength(0)
  })

  test('中止会停止在运行的等待，不再提交等待上游的节点；预先中止时无调用', async () => {
    // 后两个节点以第一个节点为输入，上游结束之前不提交；其余四个互不依赖，同时提交。
    const { ws, svc, ids } = await setup([
      ...Array.from({ length: 6 }, (_, i) => ({
        op: 'add_generate' as const,
        ref: `$${i}`,
        output: 'image' as const,
        prompt: `p${i}`,
      })),
      { op: 'connect' as const, from: '$0', to: '$4', role: 'reference' as const },
      { op: 'connect' as const, from: '$0', to: '$5', role: 'reference' as const },
    ])
    const fake = fakePort()
    const stop = new AbortController()
    const selected = Object.values(ids)
    const batch = svc.runs.runBatch(ws, PATH, selected, { media: fake.port, signal: stop.signal })
    await Promise.all(Array.from({ length: 4 }, () => fake.next()))
    stop.abort(new Error('用户停止'))
    const results = await batch
    expect(fake.calls).toHaveLength(4)
    expect(results.filter((r) => r.skipped)).toHaveLength(2)
    expect(results.every((r) => !r.result.ok)).toBe(true)
    const again = await svc.runs.runBatch(ws, PATH, selected, {
      media: fake.port,
      signal: stop.signal,
    })
    expect(again.every((r) => r.skipped)).toBe(true)
    expect(fake.calls).toHaveLength(4)
  })

  test('已有待取回版本时批量不再次提交生成', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const call = await fake.next()
    await call.submit('existing-task')
    call.finish({ ok: false, message: '等待超时', pendingTaskId: 'existing-task' })
    await first.done
    const results = await svc.runs.runBatch(ws, PATH, [ids.$v!], { media: fake.port })
    expect(results[0]).toMatchObject({ skipped: true, result: { ok: false, pending: true } })
    expect(fake.calls).toHaveLength(1)
    expect((await node(ws.root, ids.$v!)).versions).toHaveLength(1)
  })

  /**
   * 原始失败形状：提交被接口以 429 拒绝后系统在等待重试，卡片显示「提交中」，与请求已发出时相同。
   */
  test('提交被拒绝后的重试等待显示为第几次重试并带上次失败的原因，等待结束后恢复原状态', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const call = await fake.next()
    const state = async () => {
      const s = (await svc.docs.read(ws.root, PATH)).states[ids.$v!]
      if (s?.state !== 'running') throw new Error('卡片不在运行中')
      return s
    }
    expect(canvasRunLabel('video', await state())).toBe('提交中')
    const retry = { attempt: 2, max: 5, reason: 'HTTP 429 请求过多：Requests rate limit exceeded' }
    call.call.onRetry?.(retry)
    expect((await state()).retry).toEqual(retry)
    expect(canvasRunLabel('video', await state())).toBe('第 2/5 次重试')
    call.call.onRetry?.(null)
    await call.call.onSubmit?.()
    expect((await state()).retry).toBeUndefined()
    expect(canvasRunLabel('video', await state())).toBe('提交中')
    call.finish({ ok: false, message: '上游拒绝' })
    await run.done
  })

  /**
   * 经由云端的任务在云端一侧被上游拒绝后重试，取回时由云端任务的查询返回重试信息，卡片与生成时同样显示重试。
   * 原始失败形状：取回不接收重试信息，卡片在云端重试期间显示「取回中」。
   */
  test('取回时远端一侧的重试等待显示为第几次重试，等待结束后恢复原状态', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const made = await fake.next()
    await made.submit('cloud-task')
    made.finish({ ok: false, message: '等待超时', pendingTaskId: 'cloud-task' })
    await first.done
    const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    const resumed = await fake.next()
    const state = async () => {
      const s = (await svc.docs.read(ws.root, PATH)).states[ids.$v!]
      if (s?.state !== 'running') throw new Error('卡片不在运行中')
      return s
    }
    const retry = { attempt: 1, max: 5, reason: '上游请求过多' }
    resumed.call.onRetry?.(retry)
    expect((await state()).retry).toEqual(retry)
    expect(canvasRunLabel('video', await state())).toBe('第 1/5 次重试')
    resumed.call.onRetry?.(null)
    expect((await state()).retry).toBeUndefined()
    resumed.finish({ ok: false, message: '上游拒绝' })
    await again.done
  })

  /**
   * 原始失败形状：重试日志无法对应到画布卡片，运行记录中没有失败码。
   * 生成与取回的调用带画布路径、节点与任务记录的路径（`MediaCall.logFields`）；请求诊断中的失败码随运行记录写入画布文件。
   */
  test('生成与取回的调用带画布、节点与任务记录的日志标识；运行记录的诊断保留失败码', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const made = await fake.next()
    const record = (await node(ws.root, ids.$v!)).versions[0]!.path
    expect(made.call.logFields).toEqual({ canvas: PATH, node: ids.$v!, record })
    await made.submit('task-fields')
    made.finish({ ok: false, message: '等待超时', pendingTaskId: 'task-fields' })
    await first.done
    const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    const resumed = await fake.next()
    expect(resumed.call.logFields).toEqual({ canvas: PATH, node: ids.$v!, record })
    const diagnostic = {
      stage: 'generate',
      kind: 'http',
      outcome: 'rejected',
      host: 'relay.test',
      elapsedMs: 1,
      status: 429,
      errorCode: 'rate_limited',
    } as const
    resumed.finish({
      ok: false,
      message: 'HTTP 429 请求过多：busy；已自动重试 5 次，仍失败',
      diagnostic,
    })
    await again.done
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({ result: 'failed', diagnostic })
  })

  /**
   * 经由云端的出图与音频返回任务号：写入任务记录，停止时与视频相同按任务号向云端撤销。
   * 原始失败形状：只有视频按任务号撤销，停止经由云端的出图或音频时只结束本地等待，云端任务照常执行并扣费。
   * 云端撤销成功（请求尚未发往上游，积分已退回）时删除该版本与任务记录；云端答复已开始时保留记录，之后取回结果。
   */
  test.each([
    ['image', 'cancelled'],
    ['audio', 'cancelled'],
    ['image', 'started'],
  ] as const)('经由云端的%s：停止时按任务号向云端撤销，云端答复 %s', async (output, remote) => {
    const { ws, svc, ids } = await setup([{ op: 'add_generate', ref: '$g', output, prompt: '猫' }])
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const call = await fake.next()
    await call.submit('mj_0123456789abcdef')
    const asked: unknown[] = []
    const outcome = await svc.runs.cancel(ws.root, PATH, ids.$g!, async (task) => {
      asked.push(task)
      return remote
    })
    expect(asked).toEqual([
      expect.objectContaining({ taskId: 'mj_0123456789abcdef', type: output }),
    ])
    if (remote === 'cancelled') {
      expect(outcome).toBe('cancelled')
      expect(await run.done).toEqual({ ok: false, message: '已取消生成', pending: false })
      expect((await node(ws.root, ids.$g!)).versions).toEqual([])
      expect(await readdir(join(ws.root, 'generated'))).toEqual([])
      expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({ result: 'cancelled' })
      return
    }
    expect(outcome).toBe('stopped')
    expect(await run.done).toMatchObject({ ok: false, pending: true })
    const version = (await node(ws.root, ids.$g!)).versions[0]!
    expect(JSON.parse(await readFile(join(ws.root, version.path), 'utf8'))).toMatchObject({
      type: output,
      taskId: 'mj_0123456789abcdef',
    })
    const again = await svc.runs.retrieve(ws, PATH, ids.$g!, undefined, { media: fake.port })
    const resumed = await fake.next()
    expect(resumed.call).toMatchObject({ type: output, resumeTaskId: 'mj_0123456789abcdef' })
    resumed.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    expect(await again.done).toMatchObject({ ok: true })
  })

  /**
   * 原始失败形状：重试等待期间停止视频卡，结果写为「已停止等待；远端结果未知」，而卡片显示的是第几次重试，
   * 接口没有受理请求。
   */
  test('在重试等待中停止视频卡：记为已取消、未提交，不报告远端结果未知', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const call = await fake.next()
    call.call.onRetry?.({ attempt: 1, max: 5, reason: 'HTTP 429 请求过多' })
    await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => 'unsupported')
    expect(await run.done).toEqual({
      ok: false,
      message: '已取消，未提交生成，不产生生成费用',
      pending: false,
    })
  })

  test('批量运行读取画布期间已有生成结束，返回该次结果，不再次提交', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const call = await fake.next()
    const read = svc.docs.read.bind(svc.docs)
    svc.docs.read = async (...args) => {
      const view = await read(...args)
      call.finish(success)
      await first.done
      return view
    }
    const results = await svc.runs.runBatch(ws, PATH, [ids.$g!], {
      media: {
        ...fake.port,
        generate: async () => {
          throw new Error('不应再次提交')
        },
      },
    })
    expect(results).toEqual([{ node: ids.$g!, result: await first.done }])
    expect((await node(ws.root, ids.$g!)).versions).toHaveLength(1)
  })

  /**
   * 原始失败形状：视频卡由上一轮发起、本轮需要等待结果时，run_canvas 只返回「该卡片正在生成，未重复提交」，
   * 画布工具没有等待的途径，模型改为操控界面等待。
   */
  test('指定的卡片正在生成时不重复提交，等待该次生成并返回其结果；中止只结束等待，不停止生成', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const call = await fake.next()
    await call.submit('t-1')
    const batch = svc.runs.runBatch(ws, PATH, [ids.$v!], { media: fake.port })
    const single = (await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port, join: true })).done
    const stop = new AbortController()
    const left = (
      await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port, join: true, signal: stop.signal })
    ).done
    stop.abort()
    expect(await left).toMatchObject({ ok: false, pending: false })
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ state: 'running' })
    call.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    const results = await batch
    expect(results[0]).toMatchObject({ result: { ok: true } })
    expect(results[0]!.skipped).toBeUndefined()
    expect(await single).toEqual(await first.done)
    expect(fake.calls).toHaveLength(1)
    expect((await node(ws.root, ids.$v!)).versions).toHaveLength(1)
  })
})

describe('画布运行：图像', () => {
  test('隐藏参数不写入请求或历史记录，原选择保留并在恢复模式后重新发送', async () => {
    const model = findMediaModel('wan2.7-image-pro')!
    const prefs = { size: '4K', thinking_mode: true, seed: 42 }
    const { ws, ids } = await setup([
      { op: 'add_file', ref: '$i', path: 'a.png' },
      {
        op: 'add_generate',
        ref: '$g',
        output: 'image',
        prompt: '一只猫',
        provider: 'qwen',
        model: model.id,
        params: prefs,
      },
      { op: 'connect', ref: '$e', from: '$i', to: '$g', role: 'reference' },
    ])
    const svc = new CanvasService({ publish: () => {}, paramSpecsOf: () => model.params })
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const first = await fake.next()
    expect(first.call.params).toEqual({ seed: 42 })
    first.finish({
      ok: true,
      provider: 'qwen',
      model: model.id,
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    // 结果中的参数是实际发送的值，不是卡片上保存的偏好。
    expect(await run.done).toMatchObject({ ok: true, params: { seed: 42 } })
    const saved = await node(ws.root, ids.$g!)
    expect(saved.params).toEqual(prefs)
    expect(saved.versions[0]!.made.params).toEqual({ seed: 42 })
    await svc.docs.apply(ws.root, PATH, [{ op: 'remove', id: ids.$e! }])
    const again = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const second = await fake.next()
    expect(second.call.params).toEqual(prefs)
    second.finish({
      ok: true,
      provider: 'qwen',
      model: model.id,
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    expect(await again.done).toMatchObject({ ok: true })
  })
  test('成功后追加版本；made 记录编译后的提示词，之后修改提示词不影响它', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p = await fake.next()
    expect(p.call.prompt).toBe('小满 戴一顶帽子')
    expect(p.call.inputs.map((i) => i.role)).toEqual(['reference'])
    p.finish({
      ok: true,
      provider: 'qwen',
      model: 'img',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    expect(await done).toMatchObject({ ok: true })
    await svc.docs.apply(ws.root, PATH, [{ op: 'update', id: ids.$g!, prompt: '换一个' }])
    const g = await node(ws.root, ids.$g!)
    expect(g.versions).toHaveLength(1)
    expect(g.current).toBe(g.versions[0]!.id)
    expect(g.versions[0]!.made).toMatchObject({
      prompt: '小满 戴一顶帽子',
      provider: 'qwen',
      model: 'img',
      inputs: [{ role: 'reference', path: 'a.png' }],
    })
    expect(g.versions[0]!.path).toMatch(/^generated\/\d{8}-\d{6}\.png$/)
  })

  test('落盘的图片带像素宽高，卡片的框改为图片的比例、短边不变', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({
      ok: true,
      provider: 'q',
      model: 'm',
      files: [{ bytes: pngHead(1024, 1536), mime: 'image/png' }],
    })
    expect(await done).toMatchObject({ ok: true })
    const g = await node(ws.root, ids.$g!)
    expect(g.versions[0]!.size).toEqual({ w: 1024, h: 1536 })
    expect({ w: g.w, h: g.h }).toEqual({ w: 169, h: 254 })
  })

  test('事件依次是 running → file.changed（占位版本、产物、生成记录各一次）→ done', async () => {
    const { ws, svc, ids, events } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({
      ok: true,
      provider: 'q',
      model: 'm',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    await done
    expect(events.map((e) => (e.type === 'canvas.run' ? `run:${e.state}` : e.type))).toEqual([
      'run:running',
      'file.changed',
      'run:running',
      'file.changed',
      'file.changed',
      'run:done',
    ])
    expect(events[0]).toMatchObject({ workspaceId: 'ws1', path: PATH, nodeId: ids.$g })
  })

  /**
   * 原始失败形状：同步出图进行中画布被改名，而工作区中早有一份含同一卡片 id 的副本；回写只能按卡片 id 查找，两张画布都含该卡片，
   * 无法确定写回哪一张。同步生成也在提交之前登记引用任务记录的占位版本后，归属按记录判定：副本不引用该记录。
   */
  test('同步生成期间画布被改名、另有含同一卡片的旧副本：按任务记录写回改名后的画布，副本不受影响', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    await writeFile(
      join(ws.root, '旧副本.canvas.json'),
      await readFile(join(ws.root, PATH), 'utf8'),
    )
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p = await fake.next()
    const placeholder = (await node(ws.root, ids.$g!)).versions
    expect(placeholder.map((v) => v.path)).toEqual([expect.stringMatching(/\.task\.json$/)])
    await rename(join(ws.root, PATH), join(ws.root, '改名.canvas.json'))
    p.finish({ ok: true, provider: 'q', model: 'm', files: [{ bytes: PNG, mime: 'image/png' }] })
    expect(await run.done).toMatchObject({ ok: true, canvas: '改名.canvas.json' })
    const card = async (path: string) => {
      const r = parseCanvas(await readFile(join(ws.root, path), 'utf8'))
      if (!r.ok) throw new Error(r.error)
      const n = r.doc.nodes.find((x) => x.id === ids.$g)
      if (n?.type !== 'generate') throw new Error('不是生成节点')
      return n
    }
    const renamed = await card('改名.canvas.json')
    expect(renamed.versions.map((v) => v.path)).toEqual([expect.stringMatching(/\.png$/)])
    expect(renamed.versions[0]!.made).toMatchObject({ provider: 'q', model: 'm' })
    expect((await card('旧副本.canvas.json')).versions).toEqual([])
    expect(
      (await readdir(join(ws.root, 'generated'))).filter((f) => f.endsWith('.task.json')),
    ).toEqual([])
  })

  test('同步生成的占位版本在停止等待、提交前被拒绝、应用退出后都不残留', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const stopped = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    await fake.next()
    expect(await svc.runs.cancel(ws.root, PATH, ids.$g!, async () => 'unsupported')).toBe('stopped')
    await stopped.done
    expect((await node(ws.root, ids.$g!)).versions).toEqual([])

    const refused = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({ ok: false, executed: false, message: '参数不合法' })
    expect(await refused.done).toMatchObject({ ok: false, pending: false })
    expect((await node(ws.root, ids.$g!)).versions).toEqual([])
    expect(await readdir(join(ws.root, 'generated'))).toEqual([])

    // 应用在同步生成返回之前退出：占位版本与提交前写入的任务记录留在磁盘上，下次启动恢复时删除。
    const exiting = new CanvasService({ publish: () => {} })
    void exiting.runs.run(ws, PATH, ids.$g!, { media: fakePort().port })
    await until(async () => (await node(ws.root, ids.$g!)).versions.length === 1)
    await new CanvasService({ publish: () => {} }).runs.recover([ws], () => fake.port)
    expect((await node(ws.root, ids.$g!)).versions).toEqual([])
    expect(await readdir(join(ws.root, 'generated'))).toEqual([])
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({
      action: 'retrieve',
      result: 'unknown',
      message: expect.stringContaining('没有可取回的结果'),
    })
  })

  test('生成图片失败：failed 带原文，状态显示原文；画布只增加一条生成记录', async () => {
    const { ws, svc, ids, events } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({ ok: false, message: '内容审核未通过' })
    expect(await done).toEqual({ ok: false, message: '内容审核未通过', pending: false })
    // 占位版本写入、删除各一次，生成记录一次；占位版本与任务记录都不残留。
    expect(events.map((e) => e.type)).toEqual([
      'canvas.run',
      'file.changed',
      'canvas.run',
      'file.changed',
      'file.changed',
      'canvas.run',
    ])
    expect(events[5]).toMatchObject({ state: 'failed', message: '内容审核未通过' })
    expect((await node(ws.root, ids.$g!)).versions).toEqual([])
    expect(await readdir(join(ws.root, 'generated'))).toEqual([])
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$g!]).toEqual({
      state: 'failed',
      message: '内容审核未通过',
    })
  })

  test('提示词为空、输入的生成节点尚无结果时不调用端口', async () => {
    const { ws, svc, ids } = await setup([
      ...IMAGE_CARD,
      { op: 'add_generate', ref: '$e', output: 'image' },
      { op: 'add_generate', ref: '$h', output: 'image', prompt: '以 @[$g] 为参考' },
    ])
    const fake = fakePort()
    expect(
      (await failure(svc.runs.run(ws, PATH, ids.$e!, { media: fake.port }))).message,
    ).toContain('提示词为空')
    expect(
      (await failure(svc.runs.run(ws, PATH, ids.$h!, { media: fake.port }))).message,
    ).toContain('尚无结果')
    expect(fake.calls).toHaveLength(0)
  })

  test('输入来自另一个生成节点时取其当前版本', async () => {
    const { ws, svc, ids } = await setup([
      ...IMAGE_CARD,
      { op: 'add_generate', ref: '$h', output: 'image', prompt: '以 @[$g] 为参考' },
    ])
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({
      ok: true,
      provider: 'q',
      model: 'm',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    await first.done
    const made = (await node(ws.root, ids.$g!)).versions[0]!.path
    const second = await svc.runs.run(ws, PATH, ids.$h!, { media: fake.port })
    const p = await fake.next()
    expect(p.call.inputs.map((i) => i.path)).toEqual([join(ws.root, made)])
    expect(p.call.prompt).toBe('以 图片1 为参考')
    p.finish({ ok: false, message: 'x' })
    await second.done
  })
})

/** 原始失败形状：音色卡的运行结果只有路径没有秒数，模型无法据此验收音色长度。 */
describe('画布运行：音频', () => {
  test('结果带产物的实际时长', async () => {
    const { ws, svc, ids } = await setup([
      { op: 'add_generate', ref: '$s', output: 'audio', prompt: '你好，我是林禾' },
    ])
    const fake = fakePort()
    const pcm = 22050 * 2 * 3
    const wav = Buffer.alloc(44 + pcm)
    wav.write('RIFF', 0, 'latin1')
    wav.writeUInt32LE(36 + pcm, 4)
    wav.write('WAVEfmt ', 8, 'latin1')
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(22050, 24)
    wav.writeUInt32LE(44100, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36, 'latin1')
    wav.writeUInt32LE(pcm, 40)
    const run = await svc.runs.run(ws, PATH, ids.$s!, { media: fake.port })
    const p = await fake.next()
    p.finish({
      ok: true,
      provider: 'qwen',
      model: 'qwen-audio-3.1-tts-flash',
      files: [{ bytes: new Uint8Array(wav), mime: 'audio/wav' }],
    })
    const result = await run.done
    if (!result.ok) throw new Error(result.message)
    expect(result.outputs).toEqual([
      { path: expect.stringMatching(/^generated\/.+\.wav$/), duration: 3 },
    ])
  })
})

describe('画布运行：Art', () => {
  const page = (w: number, h: number, body: string) =>
    new TextEncoder().encode(
      `<!doctype html><html><head><meta name="viewport" content="width=${w}, height=${h}"></head><body>${body}</body></html>`,
    )

  test('再次运行时当前页面作为第一项参考输入；参考图按「图n」编号；产物尺寸取自 viewport，框随之调整', async () => {
    const { ws, ids } = await setup([
      { op: 'add_file', ref: '$a', path: 'a.png', name: '街口' },
      { op: 'add_generate', ref: '$g', output: 'art', prompt: '按 @[$a] 搭白模' },
      { op: 'update', id: '$g', params: { size: '720x1280', n: 4 } },
    ])
    // 与 server.ts 的装配相同：art 的参数表与指代写法固定。
    const svc = new CanvasService({
      publish: () => {},
      paramSpecsOf: (o) => (o === 'art' ? [ART_SIZE_PARAM] : undefined),
    })
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p1 = await fake.next()
    expect(p1.call.type).toBe('art')
    expect(p1.call.prompt).toBe('按 图1 搭白模')
    expect(p1.call.params).toEqual({ size: '720x1280' })
    // 端口收到的是绝对路径。
    const rel = (abs: string) => relative(ws.root, abs).replaceAll('\\', '/')
    expect(p1.call.inputs.map((i) => rel(i.path))).toEqual(['a.png'])
    p1.finish({
      ok: true,
      provider: 'relay',
      model: 'chat',
      files: [{ bytes: page(720, 1280, '一'), mime: 'text/html' }],
    })
    expect(await first.done).toMatchObject({ ok: true })
    const g1 = await node(ws.root, ids.$g!)
    const v1 = g1.versions[0]!
    expect(v1.path).toMatch(/^generated\/\d{8}-\d{6}\.html$/)
    expect(v1.size).toEqual({ w: 720, h: 1280 })
    expect({ w: g1.w, h: g1.h }).toEqual({ w: 169, h: 300 })

    const second = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p2 = await fake.next()
    expect(p2.call.inputs.map((i) => [rel(i.path), i.mime])).toEqual([
      [v1.path, 'text/html'],
      ['a.png', 'image/png'],
    ])
    p2.finish({
      ok: true,
      provider: 'relay',
      model: 'chat',
      files: [{ bytes: page(720, 1280, '二'), mime: 'text/html' }],
    })
    expect(await second.done).toMatchObject({ ok: true })
    const g2 = await node(ws.root, ids.$g!)
    expect(g2.versions).toHaveLength(2)
    expect(g2.versions[1]!.made.inputs[0]).toEqual({ role: 'reference', path: v1.path })
  })

  /**
   * 原始失败形状：设计稿页面无法读取工作区图片，模型每次生成后用脚本把图片 base64 内嵌进 HTML，
   * 再次运行时整页发回模型（一次 $1.415）。改为向模型提供参考图相对页面的路径，页面按路径引用。
   */
  test('参考图附带相对页面的路径；页面引用的工作区图片与视频自动连线，不存在的写入回执', async () => {
    const { ws, ids } = await setup([
      { op: 'add_file', ref: '$a', path: 'a.png', name: '横幅' },
      { op: 'add_generate', ref: '$g', output: 'art', prompt: '首页用 @[$a] 做横幅' },
    ])
    await writeFile(join(ws.root, 'clip.mp4'), MP4)
    const svc = new CanvasService({ publish: () => {} })
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p = await fake.next()
    expect(relative(p.call.outputDir!, join(ws.root, 'a.png')).replaceAll('\\', '/')).toBe(
      '../a.png',
    )
    p.finish({
      ok: true,
      provider: 'relay',
      model: 'chat',
      files: [
        {
          bytes: page(
            720,
            1280,
            '<img src="../a.png"><div style="background:url(../b.png)"></div><img src="../缺失.jpg">' +
              '<video src="../clip.mp4" autoplay muted></video>',
          ),
          mime: 'text/html',
        },
      ],
    })
    const done = await run.done
    expect(done).toMatchObject({ ok: true, warning: '页面引用的文件不存在：../缺失.jpg' })
    const doc = await onDisk(ws.root)
    const placed = (path: string) => doc.nodes.find((n) => n.type === 'file' && n.path === path)
    expect(placed('b.png')).toBeDefined()
    expect(placed('clip.mp4')).toBeDefined()
    expect(doc.edges.filter((e) => e.to === ids.$g).map((e) => [e.from, e.role])).toEqual([
      [ids.$a!, 'reference'],
      [placed('b.png')!.id, 'reference'],
      [placed('clip.mp4')!.id, 'video'],
    ])
  })
})

/** 原始需求：生成的文本接到图片生成。文本生成卡的结果为 .md 版本，下游卡片运行时把引用展开为该版本的全文。 */
describe('画布运行：文本生成', () => {
  test('文本生成卡的结果为 .md 版本；同一批中下游卡片在它落盘后运行，提示词展开为其全文，文本不作为素材发送', async () => {
    const { ws, svc, ids } = await setup([
      { op: 'add_file', ref: '$a', path: 'a.png', name: '小满' },
      { op: 'add_generate', ref: '$t', output: 'text', name: '分镜', prompt: '按 @[$a] 写画面' },
      { op: 'add_generate', ref: '$p', output: 'image', prompt: '画出：@[$t]' },
    ])
    const fake = fakePort()
    const batch = svc.runs.runBatch(ws, PATH, [ids.$p!, ids.$t!], { media: fake.port })
    const text = await fake.next()
    expect(text.call.type).toBe('text')
    expect(text.call.inputs.map((i) => i.mime)).toEqual(['image/png'])
    expect(fake.calls).toHaveLength(1)
    text.finish({
      ok: true,
      provider: 'relay',
      model: 'chat',
      files: [{ bytes: new TextEncoder().encode('小满站在雨里。\n'), mime: 'text/markdown' }],
    })
    const image = await fake.next()
    expect(image.call.type).toBe('image')
    expect(image.call.prompt).toStartWith('画出：小满站在雨里。')
    expect(image.call.inputs).toEqual([])
    image.finish({
      ok: true,
      provider: 'q',
      model: 'm',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    expect((await batch).map((r) => r.result.ok)).toEqual([true, true])
    const version = (await node(ws.root, ids.$t!)).versions[0]!
    expect(version.path).toMatch(/^generated\/\d{8}-\d{6}(-\d+)?\.md$/)
    expect(await readFile(join(ws.root, version.path), 'utf8')).toBe('小满站在雨里。\n')
  })

  test('参考视频以 video 用途发送，提示词中的引用按「视频n」编号', async () => {
    const { ws, ids } = await setup([
      { op: 'add_file', ref: '$m', path: 'clip.mp4', name: '走位' },
      { op: 'add_generate', ref: '$t', output: 'text', prompt: '描述 @[$m] 的走位' },
    ])
    await writeFile(join(ws.root, 'clip.mp4'), MP4)
    const svc = new CanvasService({
      publish: () => {},
    })
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$t!, { media: fake.port })
    const p = await fake.next()
    expect(p.call.prompt).toBe('描述 视频1 的走位')
    expect(p.call.inputs.map((i) => [i.role, i.mime])).toEqual([['video', 'video/mp4']])
    expect(p.call.workspaceRoot).toBe(ws.root)
    p.finish({
      ok: true,
      provider: 'relay',
      model: 'chat',
      files: [{ bytes: new TextEncoder().encode('由左向右。\n'), mime: 'text/markdown' }],
    })
    expect(await run.done).toMatchObject({ ok: true })
  })

  test('引用的文本生成卡尚无结果时不提交生成；读取画布时不标为引用失效', async () => {
    const { ws, svc, ids } = await setup([
      { op: 'add_generate', ref: '$t', output: 'text', name: '分镜', prompt: '写一句' },
      { op: 'add_generate', ref: '$p', output: 'image', prompt: '画出：@[$t]' },
    ])
    const fake = fakePort()
    expect((await failure(svc.runs.run(ws, PATH, ids.$p!, { media: fake.port }))).message).toBe(
      '「分镜」尚无结果',
    )
    expect(fake.calls).toHaveLength(0)
    expect((await svc.docs.read(ws.root, PATH)).references).toBeUndefined()
  })
})

describe('画布运行：文本卡引用', () => {
  const SCRIPT = '## 1-1 修车铺\n阿七推门：“又做梦了？”\n\n## 1-2 入梦\n阿七说：“手给我。”\n'

  /** 制作脚本中「1-2 入梦」一段的摘录卡。 */
  const EXCERPT: CanvasOp = {
    op: 'add_file',
    ref: '$md',
    path: '制作脚本.md',
    name: '1-2 段',
    excerpt: { after: '## 1-2 入梦', start: '阿七说', end: '”' },
  }

  test('运行时把引用展开为文件当前内容中的摘录，版本记录展开后的提示词；文本卡不作为素材发送', async () => {
    const { ws, svc, ids } = await setup([
      EXCERPT,
      { op: 'add_file', ref: '$a', path: 'a.png', name: '阿七' },
      { op: 'add_generate', ref: '$v', output: 'video', prompt: '@[$md]\n@[$a]' },
    ])
    await writeFile(join(ws.root, '制作脚本.md'), SCRIPT)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    expect(p.call.prompt).toBe('阿七说：“手给我。”\n阿七')
    expect(p.call.inputs.map((i) => relative(ws.root, i.path))).toEqual(['a.png'])
    await p.submit()
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await run.done
    expect((await node(ws.root, ids.$v!)).versions[0]!.made.prompt).toBe('阿七说：“手给我。”\n阿七')

    // 修改文件即改变下次发送的内容，不需要修改卡片。
    await writeFile(join(ws.root, '制作脚本.md'), SCRIPT.replace('手给我', '握三秒'))
    const again = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p2 = await fake.next()
    expect(p2.call.prompt).toContain('握三秒')
    await p2.submit()
    p2.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await again.done
  })

  test('摘录无法定位或文件不存在时不提交生成；读取画布标出失效的摘录卡与引用它的卡片；修改文件时报告二者', async () => {
    const { ws, svc, ids } = await setup([
      EXCERPT,
      { op: 'add_file', ref: '$whole', path: '制作脚本.md', name: '制作脚本' },
      {
        op: 'add_generate',
        ref: '$v',
        output: 'video',
        name: '1-2 入梦',
        prompt: '@[$md]',
      },
    ])
    const fake = fakePort()
    const missing = await failure(svc.runs.run(ws, PATH, ids.$v!, { media: fake.port }))
    expect(missing.message).toBe('「1-2 入梦」的提示词引用不成立：@[1-2 段]：文件不存在')
    await writeFile(join(ws.root, '制作脚本.md'), '## 1-1 修车铺\n阿七推门。\n')
    const refused = await failure(svc.runs.run(ws, PATH, ids.$v!, { media: fake.port }))
    expect(refused.message).toBe(
      '「1-2 入梦」的提示词引用不成立：@[1-2 段]：文中没有 after 「## 1-2 入梦」',
    )
    expect(fake.calls).toHaveLength(0)
    const view = await svc.docs.read(ws.root, PATH)
    expect(view.references).toEqual({
      [ids.$md!]: ['文中没有 after 「## 1-2 入梦」'],
      [ids.$v!]: ['@[1-2 段]：文中没有 after 「## 1-2 入梦」'],
    })
    expect(await svc.docs.textReferences(ws.root, '制作脚本.md')).toEqual([
      `画布 ${PATH} 中 1 张卡引用此文件（1-2 入梦），下次运行时发送修改后的内容。`,
      `引用失效：画布 ${PATH} 的「1-2 段」文中没有 after 「## 1-2 入梦」；用 edit_canvas 的 update 给出新的 excerpt。`,
    ])
    expect(await svc.docs.textReferences(ws.root, '其他.md')).toEqual([])
  })

  test('换型号后按最终提示词核对三类素材，切回可选引用时解除限制，运行前复查文本卡', async () => {
    const { ws, ids } = await setup([
      { op: 'add_file', ref: '$m', path: 'clip.mp4' },
      { op: 'add_file', ref: '$a', path: 'a.png' },
      { op: 'add_file', ref: '$b', path: 'b.png' },
      { op: 'add_file', ref: '$t', path: 't.md' },
      { op: 'add_generate', ref: '$v', output: 'video', name: '镜头', prompt: '@[$t]' },
      { op: 'connect', from: '$m', to: '$v', role: 'video' },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
      { op: 'connect', from: '$b', to: '$v', role: 'reference' },
    ])
    const id = ids.$v!
    const text = join(ws.root, 't.md')
    await writeFile(join(ws.root, 'clip.mp4'), MP4)
    await writeFile(text, '图二，图三')
    const svc = new CanvasService({
      publish: () => {},
      mediaSpecOf: (_o, pick) => ({
        ...findMediaModel('wan3.0-video')!,
        operations: ['video_to_video'],
        inputs: {
          maxImages: 2,
          maxVideos: 1,
          transport: 'json',
          ...(pick?.model === 'strict' ? { requiredMentions: ['image', 'video'] as const } : {}),
          ...(pick?.model === 'small' ? { maxVideoBytes: 1 } : {}),
        },
        mention: { image: '@image{n}', video: '@video{n}' },
      }),
    })
    const change = async (model: string) => {
      await svc.docs.apply(ws.root, PATH, [{ op: 'update', id, provider: 'p', model }])
      return (await svc.docs.read(ws.root, PATH)).references?.[id]
    }
    const fake = fakePort()
    const run = () => svc.runs.run(ws, PATH, id, { media: fake.port })
    expect(await change('optional')).toBeUndefined()
    expect((await change('strict'))?.join()).toContain('@image1、@image2、@video1')
    expect((await failure(run())).message).toContain('@image1、@image2、@video1')
    expect(await change('optional')).toBeUndefined()
    expect((await change('small'))?.join()).toContain('参考视频 1 不得超过')
    await writeFile(text, '@video2 @image2')
    expect((await change('optional'))?.join()).toContain('@video2')
    await writeFile(text, '@视频1 图片2 图片1')
    expect(await change('strict')).toBeUndefined()
    const view = await svc.docs.read(ws.root, PATH, true)
    expect(view.relabels?.[id]).toContain('图片2→@image2')
    expect(view.requiredMentions?.[id]).toEqual(['image', 'video'])
    await writeFile(text, '@视频1 图片2')
    expect((await failure(run())).message).toContain('@image1')
    expect(fake.calls).toHaveLength(0)
    await writeFile(text, '@视频1 图片2 图片1')
    const active = await run()
    const p = await fake.next()
    expect(p.call.prompt).toBe('@video1 @image2 @image1')
    expect(await readFile(text, 'utf8')).toBe('@视频1 图片2 图片1')
    p.finish({ ok: false, message: '结束测试' })
    await active.done
  })

  test('提示词中的图片编号与连线数量不一致时不提交生成', async () => {
    const { ws, svc, ids } = await setup([
      { op: 'add_file', ref: '$a', path: 'a.png', name: '阿七' },
      {
        op: 'add_generate',
        ref: '$v',
        output: 'video',
        name: '1-1',
        prompt: '@图片1 用于阿七的脸。@图片2 用于院子。',
      },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    await writeFile(join(ws.root, 'a.png'), PNG)
    const fake = fakePort()
    const refused = await failure(svc.runs.run(ws, PATH, ids.$v!, { media: fake.port }))
    expect(refused.message).toBe(
      '「1-1」提示词引用了 @图片2，仅提供了 1 张参考图片；请按类别从 1 编号',
    )
    expect(fake.calls).toHaveLength(0)
  })

  /**
   * 原始失败形状：视频卡改用声明 @ImageN 的模型后，提示词与文本卡中仍是 @图片N、参照图片N，
   * 编号与连线一致，每张卡片须逐处改写后才能运行。更换模型后读取画布不标记问题，发送时按新模型的写法改写，卡片与文件不改写。
   */
  test('更换模型后手写的素材编号按新模型的写法发送：读取画布不标记问题，卡片与文本卡不改写', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qywork-canvas-run-'))
    await writeFile(join(root, 'a.png'), PNG)
    await writeFile(
      join(root, '制作脚本.md'),
      '## 1-1\n@图片1用于阿七的脸。参照图片1的阿七推门。\n',
    )
    const r = applyCanvasOps(emptyCanvas(), [
      { op: 'add_file', ref: '$a', path: 'a.png', name: '阿七' },
      {
        op: 'add_file',
        ref: '$t',
        path: '制作脚本.md',
        name: '1-1 段',
        excerpt: { after: '## 1-1', start: '@图片1', end: '推门。' },
      },
      { op: 'add_generate', ref: '$v', output: 'video', name: '1-1', prompt: '@[$t]' },
      { op: 'connect', from: '$a', to: '$v', role: 'reference' },
    ])
    if (!r.ok) throw new Error(r.error)
    await writeFile(join(root, PATH), serializeCanvas(r.doc))
    const svc = new CanvasService({
      publish: () => {},
      mediaSpecOf: (_o, pick) => ({
        ...findMediaModel('wan3.0-video')!,
        mention: pick?.provider === 'relay' ? { image: '@Image{n}' } : { image: '@图片{n}' },
      }),
    })
    const ws = { id: 'ws1', root }
    const v = r.refs.$v!
    const before = await svc.docs.read(root, PATH)
    expect(before.relabels).toBeUndefined()
    expect(before.mentions).toEqual({ [v]: { image: '@图片{n}' } })
    await svc.docs.apply(root, PATH, [{ op: 'update', id: v, provider: 'relay', model: 'video-a' }])
    const after = await svc.docs.read(root, PATH)
    expect(after.references).toBeUndefined()
    expect(after.relabels).toEqual({ [v]: ['@图片1→@Image1', '图片1→Image1'] })
    expect(after.mentions).toEqual({ [v]: { image: '@Image{n}' } })
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, v, { media: fake.port })
    const p = await fake.next()
    expect(p.call.prompt).toBe('@Image1用于阿七的脸。参照Image1的阿七推门。')
    p.finish({ ok: false, message: 'x' })
    await run.done
    expect((await node(root, v)).prompt).toBe(`@[${r.refs.$t!}]`)
    expect(await readFile(join(root, '制作脚本.md'), 'utf8')).toContain('@图片1用于阿七的脸。')
  })
})

describe('画布运行：视频', () => {
  test('取得任务号即追加一版指向任务记录，状态为生成中；成功后改为指向产物并删除记录', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    const during = await node(ws.root, ids.$v!)
    expect(during.versions).toHaveLength(1)
    expect(during.versions[0]!.path).toMatch(/\.task\.json$/)
    expect(during.versions[0]!.made).toMatchObject({ provider: 'ark', model: 'seedance' })
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ state: 'running' })
    // 运行中再次运行、删除节点、删除该版本均被拒绝；取回同一任务记录并入本次等待，不再发出请求。
    expect((await failure(svc.runs.run(ws, PATH, ids.$v!, { media: fake.port }))).status).toBe(409)
    const joined = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    expect(fake.calls).toHaveLength(1)
    expect(
      (await failure(svc.docs.apply(ws.root, PATH, [{ op: 'remove', id: ids.$v! }]))).status,
    ).toBe(409)
    expect(
      (
        await failure(
          svc.docs.apply(ws.root, PATH, [
            { op: 'remove', id: ids.$v!, version: during.versions[0]!.id },
          ]),
        )
      ).status,
    ).toBe(409)
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    expect(await done).toMatchObject({ ok: true })
    expect(await joined.done).toMatchObject({ ok: true })
    const after = await node(ws.root, ids.$v!)
    expect(after.versions.map((v) => v.id)).toEqual([during.versions[0]!.id])
    expect(after.versions[0]!.path).toMatch(/^generated\/\d{8}-\d{6}\.mp4$/)
    expect((await readdir(join(ws.root, 'generated'))).some((f) => f.endsWith('.task.json'))).toBe(
      false,
    )
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({ state: 'normal' })
  })

  test('视频成功时结果带产物从文件头读取的时长与实际发送的参数；未设置参数时为空对象', async () => {
    const box = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(body.length + 8, 0)
      head.write(type, 4, 'latin1')
      return Buffer.concat([head, body])
    }
    // 只有 `moov/mvhd` 的 mp4：时间刻度 1000，时长 5040，即 5.04 秒。
    const mvhd = Buffer.alloc(100)
    mvhd.writeUInt32BE(1000, 12)
    mvhd.writeUInt32BE(5040, 16)
    const mp4 = Buffer.concat([
      box('ftyp', Buffer.from('isom0000', 'latin1')),
      box('moov', box('mvhd', mvhd)),
    ])
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit()
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: new Uint8Array(mp4), mime: 'video/mp4' }],
    })
    const result = await run.done
    if (!result.ok) throw new Error(result.message)
    expect(result.params).toEqual({})
    expect(result.outputs).toEqual([
      { path: expect.stringMatching(/^generated\/.+\.mp4$/), duration: 5.04 },
    ])
  })

  test('模型返回尾帧：视频写入版本，尾帧图增加一个节点，名称为 <卡片名>_尾帧，位于卡片右侧', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit()
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [
        { bytes: MP4, mime: 'video/mp4' },
        { bytes: new Uint8Array([0xff, 0xd8, 0xff]), mime: 'image/jpeg' },
      ],
    })
    expect(await run.done).toMatchObject({ ok: true })
    const doc = await onDisk(ws.root)
    const video = doc.nodes.find((n) => n.id === ids.$v)!
    const frame = doc.nodes.find((n) => n.type === 'file' && n.name === '视频1_尾帧')
    expect(frame).toMatchObject({ type: 'file', path: expect.stringMatching(/\.jpg$/) })
    expect(frame!.x).toBeGreaterThan(video.x + video.w)
    expect((await node(ws.root, ids.$v!)).versions[0]!.path).toMatch(/\.mp4$/)
  })

  test('查询任务被拒绝：该版本保留，状态为待取回；取回后改为指向产物', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    p.finish({ ok: false, message: '查询任务被拒绝：HTTP 404', pendingTaskId: 't-1' })
    expect(await run.done).toEqual({
      ok: false,
      message: '查询任务被拒绝：HTTP 404',
      pending: true,
    })
    const v = (await node(ws.root, ids.$v!)).versions[0]!
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({
      state: 'pending',
      version: v.id,
    })

    const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    const r = await fake.next()
    expect(r.call).toMatchObject({ resumeTaskId: 't-1', provider: 'ark', model: 'seedance' })
    r.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    expect(await again.done).toMatchObject({ ok: true })
    expect((await node(ws.root, ids.$v!)).versions[0]!.path).toMatch(/\.mp4$/)
  })

  test.each([false, true])(
    '远端明确失败后重启仍显示原文（已有成片=%s），再次成功后清除失败状态',
    async (hasVideo) => {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const fake = fakePort()
      const finished: MediaCallResult = {
        ok: true,
        provider: 'ark',
        model: 'seedance',
        files: [{ bytes: MP4, mime: 'video/mp4' }],
      }
      if (hasVideo) {
        const previous = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
        const p = await fake.next()
        await p.submit('completed-task')
        p.finish(finished)
        await previous.done
      }
      const previous = await node(ws.root, ids.$v!)
      const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
      const p = await fake.next()
      await p.submit('rejected-task')
      const message =
        '远端任务失败：The request failed because the output video may be related to copyright restrictions.'
      p.finish({ ok: false, message })
      await run.done
      const after = await node(ws.root, ids.$v!)
      expect(after.versions).toEqual(previous.versions)
      expect(after.current).toBe(previous.current)
      expect(
        (await readdir(join(ws.root, 'generated'))).filter((f) => f.endsWith('.task.json')),
      ).toEqual([])
      const expected = { state: 'failed', message } as const
      expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual(expected)
      const fresh = new CanvasService({ publish: () => {} })
      const restored = await fresh.docs.read(ws.root, PATH)
      expect(restored.states[ids.$v!]).toEqual(expected)
      expect(restored.doc.runs?.at(-1)).toMatchObject({
        result: 'failed',
        task: 'rejected-task',
        message,
      })
      const retry = await fresh.runs.run(ws, PATH, ids.$v!, { media: fake.port })
      const next = await fake.next()
      expect((await fresh.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({
        state: 'running',
      })
      await next.submit('retry-task')
      next.finish(finished)
      await retry.done
      expect((await fresh.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({ state: 'normal' })
      const restarted = new CanvasService({ publish: () => {} })
      expect((await restarted.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({
        state: 'normal',
      })
    },
  )

  test('生成期间删除同一卡片的另一个旧版本，成功后回写的仍是正确的版本', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const first = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const a = await fake.next()
    await a.submit()
    a.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await first.done
    const old = (await node(ws.root, ids.$v!)).versions[0]!

    const second = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const b = await fake.next()
    await b.submit()
    await svc.docs.apply(ws.root, PATH, [{ op: 'remove', id: ids.$v!, version: old.id }])
    b.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    expect(await second.done).toMatchObject({ ok: true })
    const after = await node(ws.root, ids.$v!)
    expect(after.versions).toHaveLength(1)
    expect(after.versions[0]!.path).toMatch(/\.mp4$/)
    expect(after.current).toBe(after.versions[0]!.id)
  })

  test('生成期间画布被外部改写、节点已删除：产物照常落盘，结果写明产物路径，不留下任务记录', async () => {
    const { ws, svc, ids, events } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit()
    await writeFile(join(ws.root, PATH), serializeCanvas(emptyCanvas()))
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    const result = await run.done
    expect(result).toMatchObject({ ok: false, pending: false })
    const generated = await readdir(join(ws.root, 'generated'))
    const product = generated.find((f) => f.endsWith('.mp4'))
    expect(product).toBeDefined()
    expect(result.ok ? '' : result.message).toContain(`generated/${product}，任务记录已删除`)
    expect(generated.filter((f) => f.endsWith('.task.json'))).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'canvas.run', state: 'failed' })
  })

  /** 改名后的画布。 */
  async function movedDoc(root: string, path: string): Promise<CanvasDoc> {
    const r = parseCanvas(await readFile(join(root, path), 'utf8'))
    if (!r.ok) throw new Error(r.error)
    return r.doc
  }
  const MOVED = '留给屋檐的信/留给屋檐的信.canvas.json'
  const finished: MediaCallResult = {
    ok: true,
    provider: 'ark',
    model: 'seedance',
    files: [{ bytes: MP4, mime: 'video/mp4' }],
  }

  /**
   * 原始失败形状：《留给屋檐的信》8 个视频任务提交后，画布文件与所在目录先后被改名；6 个任务完成后产物已落盘，
   * 而改名后的画布中这些卡片仍指向已删除的任务记录，结果与任务号一并无法取回。
   */
  test('提交后画布被改名并移动、远端完成：结果自动写回改名后的画布，不需要取回，不留下任务记录', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    await mkdir(join(ws.root, '留给屋檐的信'))
    await rename(join(ws.root, PATH), join(ws.root, MOVED))
    p.finish(finished)
    const result = await run.done
    expect(result).toMatchObject({ ok: true, canvas: MOVED })
    const generated = await readdir(join(ws.root, 'generated'))
    expect(generated.filter((f) => f.endsWith('.task.json'))).toEqual([])
    const doc = await movedDoc(ws.root, MOVED)
    const card = doc.nodes.find((n) => n.id === ids.$v)
    expect(card?.type === 'generate' && card.versions.map((v) => v.path)).toEqual([
      `generated/${generated.find((f) => f.endsWith('.mp4'))}`,
    ])
    expect(doc.runs?.at(-1)).toMatchObject({ node: ids.$v, result: 'done', task: 't-1' })
    expect((await svc.docs.read(ws.root, MOVED)).states[ids.$v!]).toEqual({ state: 'normal' })
  })

  test('改名后在新路径取回并入原等待：显示生成中，只查询、下载一次，两处都得到结果', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    await mkdir(join(ws.root, '留给屋檐的信'))
    await rename(join(ws.root, PATH), join(ws.root, MOVED))
    expect((await svc.docs.read(ws.root, MOVED)).states[ids.$v!]).toMatchObject({
      state: 'running',
    })
    const again = await svc.runs.retrieve(ws, MOVED, ids.$v!, undefined, { media: fake.port })
    expect(fake.calls).toHaveLength(1)
    p.finish(finished)
    expect(await run.done).toMatchObject({ ok: true, canvas: MOVED })
    expect(await again.done).toMatchObject({ ok: true, canvas: MOVED })
    expect(fake.calls).toHaveLength(1)
    const generated = await readdir(join(ws.root, 'generated'))
    expect(generated.filter((f) => f.endsWith('.mp4'))).toHaveLength(1)
    expect(generated.filter((f) => f.endsWith('.task.json'))).toEqual([])
  })

  test('画布在完成时无法读取：任务记录保留并写明产物；画布恢复后取回直接使用记录中的产物，不再查询与下载', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    const intact = await readFile(join(ws.root, PATH), 'utf8')
    await writeFile(join(ws.root, PATH), '{')
    p.finish(finished)
    const result = await run.done
    expect(result).toMatchObject({ ok: false, pending: true })
    expect(result.ok ? '' : result.message).toContain(`无法读取 ${PATH}`)
    const generated = await readdir(join(ws.root, 'generated'))
    const product = generated.find((f) => f.endsWith('.mp4'))!
    expect(generated.filter((f) => f.endsWith('.task.json'))).toHaveLength(1)

    await writeFile(join(ws.root, PATH), intact)
    const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    expect(await again.done).toMatchObject({ ok: true })
    expect(fake.calls).toHaveLength(1)
    expect((await node(ws.root, ids.$v!)).versions.map((v) => v.path)).toEqual([
      `generated/${product}`,
    ])
    expect(await readdir(join(ws.root, 'generated'))).toEqual([product])
  })

  test('画布被复制后两张都引用同一任务：完成时两张都写回', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    const copy = '副本.canvas.json'
    await writeFile(join(ws.root, copy), await readFile(join(ws.root, PATH), 'utf8'))
    p.finish(finished)
    const result = await run.done
    expect(result.ok).toBe(true)
    expect('canvas' in result).toBe(false)
    for (const path of [PATH, copy]) {
      const card = (await movedDoc(ws.root, path)).nodes.find((n) => n.id === ids.$v)
      expect(card?.type === 'generate' && card.versions[0]!.path).toMatch(/\.mp4$/)
    }
  })

  test('一张卡片有两个待取回版本时按版本 id 分别取回', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    for (const task of ['t-1', 't-2']) {
      const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
      const p = await fake.next()
      await p.submit(task)
      p.finish({ ok: false, message: '超时', pendingTaskId: task })
      await run.done
    }
    const [v1, v2] = (await node(ws.root, ids.$v!)).versions
    const got = await svc.runs.retrieve(ws, PATH, ids.$v!, v1!.id, { media: fake.port })
    const r = await fake.next()
    expect(r.call.resumeTaskId).toBe('t-1')
    r.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await got.done
    // 当前版本指向 t-2；取回第一版后仍为待取回，指向 t-2。
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({
      state: 'pending',
      version: v2!.id,
    })
  })

  test('两个工作区根下同名画布、同一个节点 id 同时运行互不影响', async () => {
    const one = await setup(VIDEO_CARD)
    const two = await setup([])
    await writeFile(join(two.ws.root, PATH), await readFile(join(one.ws.root, PATH), 'utf8'))
    const svc = one.svc
    const id = one.ids.$v!
    const fake = fakePort()
    const a = await svc.runs.run(one.ws, PATH, id, { media: fake.port })
    const b = await svc.runs.run({ id: 'ws2', root: two.ws.root }, PATH, id, { media: fake.port })
    // 两次调用各自异步到达端口，并发负载下第二个工作区的调用可能先到：按输出目录所在的工作区认领，不按到达顺序。
    const first = [await fake.next(), await fake.next()]
    const inRoot = (root: string) =>
      first.find((p) => !relative(root, p.call.outputDir!).startsWith('..'))!
    const [pa, pb] = [inRoot(one.ws.root), inRoot(two.ws.root)]
    expect(pa).not.toBe(pb)
    pa.finish({ ok: false, message: 'a' })
    await a.done
    expect((await svc.docs.read(two.ws.root, PATH)).states[id]).toMatchObject({ state: 'running' })
    pb.finish({ ok: false, message: 'b' })
    expect(await b.done).toMatchObject({ message: 'b' })
    expect((await svc.docs.read(one.ws.root, PATH)).states[id]).toEqual({
      state: 'failed',
      message: 'a',
    })
    expect((await svc.docs.read(two.ws.root, PATH)).states[id]).toEqual({
      state: 'failed',
      message: 'b',
    })
  })
})

describe('画布运行：取消', () => {
  const finished = {
    ok: true as const,
    provider: 'ark',
    model: 'seedance',
    files: [{ bytes: MP4, mime: 'video/mp4' }],
  }

  test('远端撤销成功：停止本地等待，删除该版本与任务记录，不记录失败，卡片恢复到生成之前', async () => {
    const { ws, svc, events, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    const asked: unknown[] = []
    const outcome = await svc.runs.cancel(ws.root, PATH, ids.$v!, async (task) => {
      asked.push(task)
      return 'cancelled'
    })
    expect(outcome).toBe('cancelled')
    expect(asked).toEqual([
      {
        taskId: 't-1',
        provider: 'ark',
        model: 'seedance',
        type: 'video',
        record: expect.any(String),
        versionId: expect.any(String),
      },
    ])
    expect(await done).toEqual({ ok: false, message: '已取消生成', pending: false })
    expect((await node(ws.root, ids.$v!)).versions).toEqual([])
    expect(await readdir(join(ws.root, 'generated'))).toEqual([])
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toEqual({ state: 'empty' })
    expect(events.at(-1)).toMatchObject({ type: 'canvas.run', state: 'done' })
  })

  test.each(['started', 'unsupported'] as const)(
    '远端 %s 无法撤销：暂停本地等待，原任务可取回',
    async (outcome) => {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const fake = fakePort()
      const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
      const p = await fake.next()
      await p.submit('t-1')
      expect(await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => outcome)).toBe('stopped')
      expect(await done).toMatchObject({
        ok: false,
        pending: true,
        message: expect.stringContaining('可能继续生成并计费'),
      })
      const view = await svc.docs.read(ws.root, PATH)
      expect(view.states[ids.$v!]).toMatchObject({ state: 'pending' })
      const v = (await node(ws.root, ids.$v!)).versions[0]!
      expect(view.tasks?.[v.id]).toMatchObject({
        taskId: 't-1',
        output: expect.stringMatching(/^generated[\\/]/),
      })
      const retrieved = await svc.runs.retrieve(ws, PATH, ids.$v!, v.id, { media: fake.port })
      const resume = await fake.next()
      expect(resume.call.resumeTaskId).toBe('t-1')
      resume.finish(finished)
      expect(await retrieved.done).toMatchObject({ ok: true })
      expect((await node(ws.root, ids.$v!)).versions[0]!.path).toMatch(/\.mp4$/)
    },
  )

  test('撤销接口失败仍暂停，保留失败原因与任务号供后续查询', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    await (await fake.next()).submit('cancel-error')
    expect(
      await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => {
        throw new Error('HTTP 503')
      }),
    ).toBe('stopped')
    expect(await run.done).toMatchObject({
      pending: true,
      message: expect.stringContaining('HTTP 503'),
    })
    expect(svc.runs.busyCount).toBe(0)
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({
      task: 'cancel-error',
      result: 'pending',
    })
  })

  test.each([true, false])(
    '暂停旧任务后再次生成，再取回旧任务（成功=%s）不覆盖新成片或丢失任务记录',
    async (success) => {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const fake = fakePort()
      const id = ids.$v!
      const old = await svc.runs.run(ws, PATH, id, { media: fake.port })
      await (await fake.next()).submit('old-task')
      await svc.runs.cancel(ws.root, PATH, id, async () => 'unsupported')
      await old.done
      const oldVersion = (await node(ws.root, id)).current!
      const newer = await svc.runs.run(ws, PATH, id, { media: fake.port })
      const next = await fake.next()
      await next.submit('new-task')
      next.finish(finished)
      await newer.done
      const afterNew = await svc.docs.read(ws.root, PATH)
      expect(afterNew.states[id]).toEqual({ state: 'normal' })
      expect(afterNew.tasks?.[oldVersion]?.taskId).toBe('old-task')
      const current = (await node(ws.root, id)).current!
      const newPath = (await node(ws.root, id)).versions.find((v) => v.id === current)!.path
      const retrieve = await svc.runs.retrieve(ws, PATH, id, oldVersion, { media: fake.port })
      const resuming = await fake.next()
      expect(resuming.call.resumeTaskId).toBe('old-task')
      expect((await svc.docs.read(ws.root, PATH)).states[id]).toMatchObject({
        action: 'retrieve',
        version: oldVersion,
        taskId: 'old-task',
      })
      resuming.finish(success ? finished : { ok: false, message: '远端任务失败：余额不足' })
      await retrieve.done
      const final = await svc.docs.read(ws.root, PATH)
      expect(final.states[id]).toEqual({ state: 'normal' })
      const fresh = new CanvasService({ publish: () => {} })
      expect((await fresh.docs.read(ws.root, PATH)).states[id]).toEqual({ state: 'normal' })
      const finalNode = await node(ws.root, id)
      expect(finalNode.current).toBe(current)
      expect(finalNode.versions.find((v) => v.id === current)?.path).toBe(newPath)
      expect(finalNode.versions).toHaveLength(success ? 2 : 1)
      expect(final.doc.runs?.map((r) => [r.action, r.task, r.version, r.result])).toEqual([
        ['run', 'old-task', oldVersion, 'pending'],
        ['run', 'new-task', current, 'done'],
        ['retrieve', 'old-task', oldVersion, success ? 'done' : 'failed'],
      ])
      if (success)
        expect(final.doc.runs?.at(-1)?.output).toBe(
          finalNode.versions.find((v) => v.id === oldVersion)?.path,
        )
      else expect(final.doc.runs?.at(-1)?.message).toContain('余额不足')
      expect(fake.calls.filter((c) => !c.call.resumeTaskId)).toHaveLength(2)
    },
  )

  /**
   * 原始失败形状：同卡正在等待一个任务时取回另一个待取回版本，答复「该卡片正在生成」；界面禁用取回并提示先暂停，
   * 用户点停止即向远端发出撤销，远端已成功的任务被判为已撤销而删除记录。
   */
  test('等待一个任务时取回另一版本：只结束本地等待，不向远端撤销，两个任务都可取回', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const id = ids.$v!
    const old = await svc.runs.run(ws, PATH, id, { media: fake.port })
    await (await fake.next()).submit('old-task')
    await svc.runs.cancel(ws.root, PATH, id, async () => 'unsupported')
    await old.done
    const oldVersion = (await node(ws.root, id)).current!
    const newer = await svc.runs.run(ws, PATH, id, { media: fake.port })
    await (await fake.next()).submit('new-task')
    const newVersion = (await node(ws.root, id)).current!
    const retrieve = await svc.runs.retrieve(ws, PATH, id, oldVersion, { media: fake.port })
    expect(await newer.done).toMatchObject({
      ok: false,
      pending: true,
      message: expect.stringContaining(`改为取回版本 ${oldVersion}`),
    })
    const resuming = await fake.next()
    expect(resuming.call.resumeTaskId).toBe('old-task')
    resuming.finish(finished)
    await retrieve.done
    const final = await svc.docs.read(ws.root, PATH)
    expect(final.tasks?.[newVersion]?.taskId).toBe('new-task')
    expect(final.doc.runs?.map((r) => [r.action, r.task, r.result])).toEqual([
      ['run', 'old-task', 'pending'],
      ['run', 'new-task', 'pending'],
      ['retrieve', 'old-task', 'done'],
    ])
  })

  test('等待的任务尚未取得任务号时不切换取回：答复 409，提交照常进行', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const id = ids.$v!
    const old = await svc.runs.run(ws, PATH, id, { media: fake.port })
    await (await fake.next()).submit('old-task')
    await svc.runs.cancel(ws.root, PATH, id, async () => 'unsupported')
    await old.done
    const oldVersion = (await node(ws.root, id)).current!
    const newer = await svc.runs.run(ws, PATH, id, { media: fake.port })
    const submitting = await fake.next()
    const refused = await failure(svc.runs.retrieve(ws, PATH, id, oldVersion, { media: fake.port }))
    expect(refused.status).toBe(409)
    expect(refused.message).toContain('取得任务号之后')
    await submitting.submit('new-task')
    submitting.finish(finished)
    expect((await newer.done).ok).toBe(true)
  })

  /**
   * 原始失败形状：云端对已成功任务的撤销答复 200，被判为已撤销，任务记录与版本被删除，卡片上没有取回入口，
   * 已扣费的视频只能由用户请 agent 按任务号取回。
   */
  test('启动恢复：误判为已撤销的云端任务补回版本并取回；确已撤销的只查询一次，不重复', async () => {
    setSystemTime(new Date('2026-11-23T06:00:00Z'))
    try {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const id = ids.$v!
      const doc = await onDisk(ws.root)
      const at = (t: string) => `2026-11-23T05:${t}.000Z`
      const base = { node: id, provider: 'qywork', model: 'qy-0000000000000001' }
      doc.runs = [
        {
          ...base,
          action: 'run',
          start: at('11:45'),
          end: at('12:02'),
          result: 'pending',
          task: 'mj_00000000000000a1',
          version: 'v1',
          prompt: '走出校门',
          params: { seconds: '17' },
          inputs: [],
        },
        {
          ...base,
          action: 'retrieve',
          start: at('16:33'),
          end: at('29:13'),
          result: 'cancelled',
          task: 'mj_00000000000000a1',
          version: 'v1',
        },
        {
          ...base,
          action: 'run',
          start: at('11:00'),
          end: at('11:05'),
          result: 'cancelled',
          task: 'mj_00000000000000a2',
          version: 'v2',
        },
        {
          ...base,
          action: 'run',
          start: at('10:00'),
          end: at('10:05'),
          result: 'cancelled',
          task: 'remote-direct',
          version: 'v3',
        },
        {
          ...base,
          action: 'run',
          start: '2026-11-10T00:00:00.000Z',
          end: '2026-11-10T00:01:00.000Z',
          result: 'cancelled',
          task: 'mj_00000000000000a3',
          version: 'v4',
        },
      ]
      await writeFile(join(ws.root, PATH), serializeCanvas(doc))
      const fake = fakePort()
      const recovering = svc.runs.recover([ws], () => fake.port)
      const answers: Record<string, MediaCallResult> = {
        mj_00000000000000a1: finished,
        mj_00000000000000a2: { ok: false, message: '任务已撤销' },
      }
      for (let i = 0; i < 2; i++) {
        const call = await fake.next()
        call.finish(answers[call.call.resumeTaskId!]!)
      }
      await recovering
      expect(fake.calls.map((c) => c.call.resumeTaskId).sort()).toEqual([
        'mj_00000000000000a1',
        'mj_00000000000000a2',
      ])
      const restored = await node(ws.root, id)
      expect(restored.versions).toHaveLength(1)
      expect(restored.versions[0]!.path).toEndWith('.mp4')
      expect(restored.versions[0]!.made).toMatchObject({
        prompt: '走出校门',
        params: { seconds: '17' },
      })
      const runs = (await onDisk(ws.root)).runs ?? []
      expect(
        runs
          .slice(-2)
          .map((r) => [r.task, r.result])
          .sort(),
      ).toEqual([
        ['mj_00000000000000a1', 'done'],
        ['mj_00000000000000a2', 'failed'],
      ])
      await new CanvasService({ publish: () => {} }).runs.recover([ws], () => fake.port)
      expect(fake.calls).toHaveLength(2)
    } finally {
      setSystemTime()
    }
  })

  test('启动恢复：补回的版本未能取回（接口未配置）时保留为待取回，再次启动不重复补回', async () => {
    setSystemTime(new Date('2026-11-23T06:00:00Z'))
    try {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const id = ids.$v!
      const doc = await onDisk(ws.root)
      doc.runs = [
        {
          node: id,
          provider: 'qywork',
          model: 'qy-0000000000000001',
          action: 'run',
          start: '2026-11-23T05:11:45.000Z',
          end: '2026-11-23T05:29:13.000Z',
          result: 'cancelled',
          task: 'mj_00000000000000b1',
          version: 'v1',
        },
      ]
      await writeFile(join(ws.root, PATH), serializeCanvas(doc))
      await svc.runs.recover([ws], () => undefined)
      await new CanvasService({ publish: () => {} }).runs.recover([ws], () => undefined)
      const after = await node(ws.root, id)
      expect(after.versions).toHaveLength(1)
      expect(after.versions[0]!.path).toEndWith('.task.json')
      const fake = fakePort()
      const third = new CanvasService({ publish: () => {} }).runs.recover([ws], () => fake.port)
      const call = await fake.next()
      expect(call.call.resumeTaskId).toBe('mj_00000000000000b1')
      call.finish(finished)
      await third
      expect((await node(ws.root, id)).versions.map((v) => v.path.endsWith('.mp4'))).toEqual([true])
    } finally {
      setSystemTime()
    }
  })

  test('已有成片的卡片再次生成后暂停，取回失败时显示失败原因并保留原成片', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const id = ids.$v!
    const first = await svc.runs.run(ws, PATH, id, { media: fake.port })
    const made = await fake.next()
    await made.submit('first-task')
    made.finish(finished)
    await first.done
    const kept = (await node(ws.root, id)).current!
    const again = await svc.runs.run(ws, PATH, id, { media: fake.port })
    await (await fake.next()).submit('second-task')
    await svc.runs.cancel(ws.root, PATH, id, async () => 'unsupported')
    await again.done
    const paused = (await node(ws.root, id)).current!
    const retrieve = await svc.runs.retrieve(ws, PATH, id, paused, { media: fake.port })
    ;(await fake.next()).finish({ ok: false, message: '任务未建立，未扣费' })
    await retrieve.done
    const failed = { state: 'failed', message: expect.stringContaining('任务未建立，未扣费') }
    expect((await svc.docs.read(ws.root, PATH)).states[id]).toMatchObject(failed)
    const fresh = new CanvasService({ publish: () => {} })
    expect((await fresh.docs.read(ws.root, PATH)).states[id]).toMatchObject(failed)
    const after = await node(ws.root, id)
    expect([after.current, after.versions.map((v) => v.id)]).toEqual([kept, [kept]])
  })

  test('视频尚未取得任务号时停止本地等待，不等待任务号、不调用远端撤销；未在生成时返回 409', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    await fake.next()
    let asked = 0
    const outcome = await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => {
      asked++
      return 'cancelled'
    })
    expect(outcome).toBe('stopped')
    expect(asked).toBe(0)
    expect(await done).toEqual({ ok: false, message: '已停止等待；远端结果未知', pending: false })
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ state: 'unknown' })
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({ result: 'unknown' })
    expect(fake.calls).toHaveLength(1)
    expect(
      (await failure(svc.runs.cancel(ws.root, PATH, ids.$v!, async () => 'cancelled'))).status,
    ).toBe(409)
  })

  test('停止期间到达的任务号仍落盘并留待取回，不把已有任务报告为未知或重新提交', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    let entered = () => {}
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const media: MediaPort = {
      displayName: () => undefined,
      parameterTable: () => '',
      async generate(call, signal) {
        const aborted = new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        entered()
        await aborted
        await call.onTask?.({ taskId: 'late-task', provider: 'ark', model: 'seedance' })
        throw signal.reason
      },
    }
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media })
    await ready
    expect(
      await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => {
        throw new Error('不应撤销')
      }),
    ).toBe('stopped')
    expect(await run.done).toEqual({
      ok: false,
      message: '已暂停等待；未确认取消，远端可能继续生成并计费，请按原编号查询，勿重复提交',
      pending: true,
    })
    const version = (await node(ws.root, ids.$v!)).versions[0]!
    expect(JSON.parse(await readFile(join(ws.root, version.path), 'utf8')).taskId).toBe('late-task')
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ state: 'pending' })
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({
      result: 'pending',
      task: 'late-task',
    })
    const fake = fakePort()
    const resumed = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    const p = await fake.next()
    expect(p.call.resumeTaskId).toBe('late-task')
    p.finish(finished)
    expect(await resumed.done).toMatchObject({ ok: true })
  })

  test('图像等单次请求远端始终不返回时，停止即结束本地等待：记为结果未知，卡片可以再次运行', async () => {
    const { ws, svc, events, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    await fake.next()
    let asked = 0
    const outcome = await svc.runs.cancel(ws.root, PATH, ids.$g!, async () => {
      asked++
      return 'cancelled'
    })
    expect(outcome).toBe('stopped')
    expect(asked).toBe(0)
    const message = '已停止等待；远端结果未知'
    expect(await run.done).toEqual({ ok: false, message, pending: false })
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$g!]).toEqual({
      state: 'unknown',
      message,
    })
    expect((await onDisk(ws.root)).runs?.at(-1)).toMatchObject({ result: 'unknown', message })
    expect(events.at(-1)).toMatchObject({ type: 'canvas.run', state: 'failed', message })

    const again = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({
      ok: true,
      provider: 'ark',
      model: 'img',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    expect(await again.done).toMatchObject({ ok: true })
  })

  test.each(['cancelled', 'started', 'unsupported'] as const)(
    '取回期间停止按原任务的取消能力处理：%s',
    async (remote) => {
      const { ws, svc, ids } = await setup(VIDEO_CARD)
      const fake = fakePort()
      const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
      const p = await fake.next()
      await p.submit('t-9')
      p.finish({ ok: false, message: '等待超时', pendingTaskId: 't-9' })
      await run.done
      const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
      await fake.next()
      const asked: { taskId: string }[] = []
      const outcome = await svc.runs.cancel(ws.root, PATH, ids.$v!, async (task) => {
        asked.push(task)
        return remote
      })
      expect(outcome).toBe(remote === 'cancelled' ? 'cancelled' : 'stopped')
      expect(asked[0]?.taskId).toBe('t-9')
      expect(await again.done).toMatchObject({ ok: false, pending: remote !== 'cancelled' })
      expect((await node(ws.root, ids.$v!)).versions).toHaveLength(remote === 'cancelled' ? 0 : 1)
    },
  )
})

describe('画布运行：排队中与生成中', () => {
  test('视频首条进度为准备中，提交后随素材上传更新阶段', async () => {
    const { ws, svc, events, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const id = ids.$v!
    const toolLabels: string[] = []
    const done = canvasPort(svc, ws).run(
      PATH,
      id,
      fake.port,
      new AbortController().signal,
      (_, s) => toolLabels.push(canvasRunLabel('video', s)),
    )
    const p = await fake.next()
    p.call.onStatus?.('uploading')
    p.finish({ ok: false, message: '上传失败' })
    await done
    const labels = events.flatMap((e) =>
      e.type === 'canvas.run' && e.nodeId === id && e.progress
        ? [canvasRunLabel('video', e.progress)]
        : [],
    )
    expect(labels).toEqual(['准备中', '提交中', '上传中'])
    expect(toolLabels).toEqual(labels)
  })

  test('平台报告的状态写入卡片状态，变化时才发送 canvas.run；无法识别的状态词不修改状态', async () => {
    const { ws, svc, events, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).not.toHaveProperty('taskId')
    await p.submit('t-1')
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ taskId: 't-1' })
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).not.toHaveProperty('phase')
    const runningEvents = () =>
      events.filter((e) => e.type === 'canvas.run' && e.state === 'running').length
    const before = runningEvents()
    p.call.onStatus?.('PENDING')
    p.call.onStatus?.('PENDING')
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({
      state: 'running',
      phase: 'queued',
    })
    expect(runningEvents()).toBe(before + 1)
    p.call.onStatus?.('RUNNING')
    p.call.onStatus?.('WHATEVER')
    expect((await svc.docs.read(ws.root, PATH)).states[ids.$v!]).toMatchObject({ phase: 'running' })
    expect(runningEvents()).toBe(before + 2)
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await done
  })

  /**
   * 原始失败形状：成片下载期间卡片一直显示「生成中」，无法判断是否仍在下载。下载进度写入卡片状态；
   * 每次进度都发送 canvas.run 时界面每 0.5 秒重新读取整张画布，因此按 5 个百分点或 3 秒发送，下载完成时必发送。
   */
  test('下载进度写入卡片状态，canvas.run 按进度间隔发送，下载完成时必发送', async () => {
    const { ws, svc, events, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-1')
    const runningEvents = () =>
      events.filter((e) => e.type === 'canvas.run' && e.state === 'running').length
    const before = runningEvents()
    const total = 1000
    for (const received of [0, 10, 30, 49, 51, 52, 990]) p.call.onDownload?.(received, total)
    // 进度 0%、5.1%、99% 各发送一次；1%、3%、4.9%、5.2% 不发送。
    expect(runningEvents()).toBe(before + 3)
    const live = (await svc.docs.read(ws.root, PATH)).states[ids.$v!]
    expect(events.at(-1)).toMatchObject({
      type: 'canvas.run',
      path: PATH,
      nodeId: ids.$v!,
      progress: live,
    })
    expect(live).toMatchObject({
      state: 'running',
      download: { received: 990, total },
    })
    p.call.onDownload?.(total, total)
    expect(runningEvents()).toBe(before + 4)
    p.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await done
  })
})

describe('画布运行：生成记录', () => {
  const spend = (cost: number) => ({
    kind: 'ark_videos' as const,
    provider: 'ark',
    model: 'seedance',
    output: 'video' as const,
    quantity: 5,
    cost,
    currency: 'CNY' as const,
    at: Date.now(),
  })

  test('文本生成的多次视频读取按本次生成累计实扣', async () => {
    const { ws, svc, ids } = await setup([
      { op: 'add_generate', ref: '$t', output: 'text', prompt: '写画面' },
    ])
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$t!, { media: fake.port })
    const p = await fake.next()
    for (const cost of [0.1, 0.2]) {
      p.call.onSpend?.({
        ...spend(cost),
        kind: 'openai_responses',
        provider: 'qywork',
        output: 'text',
        currency: 'CREDIT',
      })
    }
    p.finish({
      ok: true,
      provider: 'qywork',
      model: 'm',
      files: [{ bytes: new TextEncoder().encode('画面'), mime: 'text/markdown' }],
    })
    await done
    expect((await onDisk(ws.root)).runs?.[0]).toMatchObject({ cost: 0.3, currency: 'CREDIT' })
  })

  test('成功：一条 done，记录发出的提示词、参数、输入、接口、模型与花费', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    const p = await fake.next()
    p.call.onSpend?.({ ...spend(0.2), kind: 'dashscope_images', output: 'image', quantity: 1 })
    p.finish({
      ok: true,
      provider: 'qwen',
      model: 'img',
      files: [{ bytes: PNG, mime: 'image/png' }],
    })
    await done
    const runs = (await onDisk(ws.root)).runs ?? []
    expect(runs).toEqual([
      {
        node: ids.$g!,
        action: 'run',
        start: expect.any(String),
        end: expect.any(String),
        result: 'done',
        provider: 'qwen',
        model: 'img',
        prompt: '小满 戴一顶帽子',
        params: {},
        inputs: [{ role: 'reference', path: 'a.png' }],
        cost: 0.2,
        currency: 'CNY',
        output: expect.stringMatching(/\.png$/),
        version: (await node(ws.root, ids.$g!)).versions[0]!.id,
      },
    ])
    expect(Date.parse(runs[0]!.end)).toBeGreaterThanOrEqual(Date.parse(runs[0]!.start))
  })

  test('失败：一条 failed，带失败原文、没有花费；重启后状态仍显示原文', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({ ok: false, message: 'qwen / img：内容审核未通过' })
    await done
    const fresh = new CanvasService({ publish: () => {} })
    const view = await fresh.docs.read(ws.root, PATH)
    expect(view.states[ids.$g!]).toEqual({ state: 'failed', message: 'qwen / img：内容审核未通过' })
    const runs = view.doc.runs ?? []
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ result: 'failed', message: 'qwen / img：内容审核未通过' })
    expect(runs[0]).not.toHaveProperty('cost')
  })

  test('视频超时留待取回、之后取回成功：两条记录，任务号相同，花费记在取回的记录上', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const run = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    const p = await fake.next()
    await p.submit('t-9')
    p.finish({ ok: false, message: '查询任务被拒绝：HTTP 404', pendingTaskId: 't-9' })
    await run.done
    const again = await svc.runs.retrieve(ws, PATH, ids.$v!, undefined, { media: fake.port })
    const r = await fake.next()
    r.call.onSpend?.(spend(1.5))
    r.finish({
      ok: true,
      provider: 'ark',
      model: 'seedance',
      files: [{ bytes: MP4, mime: 'video/mp4' }],
    })
    await again.done
    const runs = (await onDisk(ws.root)).runs ?? []
    expect(runs.map((x) => [x.action, x.result, x.task, x.provider, x.model, x.cost])).toEqual([
      ['run', 'pending', 't-9', 'ark', 'seedance', undefined],
      ['retrieve', 'done', 't-9', 'ark', 'seedance', 1.5],
    ])
    expect(runs[0]!.message).toBe('查询任务被拒绝：HTTP 404')
    expect(runs[1]).not.toHaveProperty('prompt')
  })

  test('排队中撤销：一条 cancelled，不记录失败原文', async () => {
    const { ws, svc, ids } = await setup(VIDEO_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$v!, { media: fake.port })
    await (await fake.next()).submit('t-1')
    await svc.runs.cancel(ws.root, PATH, ids.$v!, async () => 'cancelled')
    await done
    const runs = (await onDisk(ws.root)).runs ?? []
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ result: 'cancelled', task: 't-1' })
    expect(runs[0]).not.toHaveProperty('message')
  })

  test('删除生成卡片之后记录仍保留', async () => {
    const { ws, svc, ids } = await setup(IMAGE_CARD)
    const fake = fakePort()
    const { done } = await svc.runs.run(ws, PATH, ids.$g!, { media: fake.port })
    ;(await fake.next()).finish({ ok: false, message: '失败' })
    await done
    await svc.docs.apply(ws.root, PATH, [{ op: 'remove', id: ids.$g! }])
    const doc = await onDisk(ws.root)
    expect(doc.nodes.some((n) => n.id === ids.$g)).toBe(false)
    expect(doc.runs?.map((x) => x.node)).toEqual([ids.$g!])
  })
})
