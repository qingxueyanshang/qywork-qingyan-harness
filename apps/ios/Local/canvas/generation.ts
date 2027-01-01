/** 本机生成、取回与撤销同用云端任务记录。提交只出现一次，失联或中断后只按原编号查询。 */
import type { ToolContext, ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import {
  type CanvasGenerateNode,
  CLOUD_MEDIA_KIND,
  CLOUD_PROVIDER,
  cardIdOf,
  inputsOf,
  type MediaSpend,
  TASK_SUFFIX,
} from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { file } from '../native.ts'
import { type Board, download, finish, loadBoard, type Pending, recover, reserve } from './jobs.ts'
import { catalogOf, describeModels, prepare } from './request.ts'

type Action = 'run_canvas' | 'retrieve_canvas' | 'cancel_canvas'
interface Accounting {
  remember(ctx: ToolContext, model: string, taskId: string): void
  spend(ctx: ToolContext, spend: MediaSpend, taskId: string): void
}
interface Models {
  catalog: ReturnType<typeof catalogOf>
  accounting: Accounting | undefined
}
interface Job {
  status: string
  files: number
  credits: number
  refunded?: boolean
  error?: string
  id?: string
}
interface Result {
  node: string
  ok: boolean
  message: string
  pending?: boolean
  version?: string
  taskId?: string
  files?: Awaited<ReturnType<typeof download>>
  credits?: number
  cancelled?: boolean
  stale?: boolean
}
interface Active {
  owner: string
  stop: AbortController
  done: Promise<Result>
  version?: string
  action: Action
}
const active = new Map<string, Active>()
const keyOf = (board: Board, id: string) => JSON.stringify([board.root, board.path, id])
const codeOf = (e: unknown) => (e as { code?: string })?.code
const detail = (e: unknown) => (e instanceof Error ? e.message : '无法确认任务结果')

function cardOf(board: Board, ref: unknown) {
  if (typeof ref !== 'string' || !ref.trim()) throw Error('缺少生成卡名称或编号')
  const found = cardIdOf(board.doc, ref)
  if (!found.ok) throw Error(found.error)
  const card = board.doc.nodes.find((n) => n.id === found.id)
  if (card?.type !== 'generate') throw Error('只能操作画布上的生成卡')
  return card
}

async function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(id)
      reject(signal.reason)
    }
    const id = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

async function jobState(board: Board, pending: Pending, signal: AbortSignal) {
  const taskId = pending.data.taskId
  let ms = 5000
  let previous = ''
  for (;;) {
    const job = await file<Job>(
      'canvas.job',
      { action: 'status', root: board.root, taskId },
      signal,
    )
    if (job?.id !== undefined && job.id !== taskId) throw Error('网关返回了不同的任务编号')
    if (job.status !== 'queued' && job.status !== 'running') return job
    if (previous !== job.status)
      board.ctx.emit(
        'progress',
        `「${pending.card.name}」${job.status === 'queued' ? '排队中' : '生成中'}，查询编号：${taskId}\n`,
      )
    previous = job.status
    await pause(ms, signal)
    ms = Math.min(15000, Math.round(ms * 1.5))
  }
}

function cancelRemote(board: Board, pending: Pending, signal: AbortSignal) {
  const taskId = pending.data.taskId
  return file<Job>('canvas.job', { action: 'cancel', root: board.root, taskId }, signal)
}

async function execute(
  board: Board,
  card: CanvasGenerateNode,
  action: Action,
  models: Models,
  id: unknown,
  entry: Active,
): Promise<Result> {
  const ctx = board.ctx
  const start = new Date().toISOString()
  const signal = AbortSignal.any([ctx.signal, entry.stop.signal])
  const node = card.id
  let pending: Pending | undefined
  let submitted = false
  let writing = false
  const operation = action === 'run_canvas' ? 'run' : 'retrieve'
  try {
    if (action === 'run_canvas') {
      if (card.versions.some((v) => v.path.endsWith(TASK_SUFFIX)))
        throw Error('已有待取回版本，请使用 retrieve_canvas，不要重复提交生成')
      const prepared = await prepare(models.catalog, board.root, board.doc, card, signal)
      pending = await reserve(board, card, prepared, signal)
      entry.version = pending.version.id
      signal.throwIfAborted()
      const { request, inputs } = prepared
      models.accounting?.remember(ctx, request.model, request.id)
      signal.throwIfAborted()
      submitted = true
      try {
        const receipt = await file<{ id: string }>(
          'canvas.job',
          { root: board.root, action: 'submit', request, inputs },
          signal,
        )
        if (receipt?.id !== request.id) throw Error('提交回执编号不一致')
      } catch (error) {
        signal.throwIfAborted()
        const code = codeOf(error)
        if (['rejected', 'ESTALE', 'EACCES', 'ENOENT', 'EFBIG', 'invalid'].includes(code ?? '')) {
          writing = true
          await finish(board, pending, operation, start, 'failed', detail(error))
          return {
            node,
            ok: false,
            taskId: request.id,
            message: detail(error),
            stale: code === 'ESTALE',
          }
        }
        ctx.emit('progress', `提交未确认，只按原编号查询：${request.id}\n`)
      }
    } else {
      pending = await recover(board, card, id, signal)
      entry.version = pending.version.id
      submitted = true
    }
    const { data, version } = pending
    const info = { node, version: version.id, taskId: data.taskId }
    if (
      action === 'cancel_canvas' &&
      data.canvas?.owner &&
      data.canvas.owner !== ctx.conversationId
    )
      throw Error('只能由发起会话取消生成')
    // 下载完成而画布发生冲突时，原任务可能已过保留期。只校验本机产物并补写，不从项目文件推断扣费。
    if (action === 'retrieve_canvas' && data.landed?.files?.length) {
      const files = await download(board, pending, data.landed.files.length, signal)
      signal.throwIfAborted()
      writing = true
      const cleaned = await finish(board, pending, operation, start, 'done', '', files)
      return {
        ...info,
        ok: true,
        files,
        message: `已补写 ${files.map((f) => f.path).join('、')}${cleaned ? '' : '；任务记录未清理'}`,
      }
    }
    let job: Job
    try {
      job =
        action === 'cancel_canvas'
          ? await cancelRemote(board, pending, signal)
          : await jobState(board, pending, signal)
    } catch (error) {
      if (codeOf(error) !== 'not_found' || action === 'cancel_canvas') throw error
      job = { status: 'failed', files: 0, credits: 0, error: '网关未找到原任务' }
    }
    if (job.id !== undefined && job.id !== data.taskId) throw Error('网关返回了不同的任务编号')
    if (job.status === 'cancelled' || job.status === 'failed') {
      const cancelled = job.status === 'cancelled'
      const message = cancelled ? '网关已确认撤销' : job.error || '生成失败'
      writing = true
      const cleaned = await finish(
        board,
        pending,
        operation,
        start,
        cancelled ? 'cancelled' : 'failed',
        message,
      )
      return {
        ...info,
        ok: cancelled && action === 'cancel_canvas',
        cancelled,
        message: message + (cleaned ? '' : '；任务记录未清理'),
      }
    }
    // 即使随后下载中断，已确认的扣费仍须交给原任务账本；不能以报价、预扣或本机记录代替。
    if (job.status === 'succeeded' && Number.isFinite(job.credits) && job.credits >= 0) {
      models.accounting?.spend(
        ctx,
        {
          kind: CLOUD_MEDIA_KIND[data.type],
          provider: CLOUD_PROVIDER,
          model: data.model,
          output: data.type,
          quantity:
            data.type === 'image' && Number.isSafeInteger(job.files) && job.files > 0
              ? job.files
              : null,
          cost: job.credits,
          currency: 'CREDIT',
          at: Date.now(),
        },
        data.taskId,
      )
    }
    signal.throwIfAborted()
    if (action === 'cancel_canvas') throw Error('网关没有确认撤销，任务可能继续执行或已结束')
    if (
      job.status !== 'succeeded' ||
      !Number.isSafeInteger(job.files) ||
      job.files < 1 ||
      !Number.isFinite(job.credits) ||
      job.credits < 0
    )
      throw Error('网关未返回可核实的完成回执')
    const files = await download(board, pending, job.files, signal)
    signal.throwIfAborted()
    writing = true
    const cleaned = await finish(board, pending, operation, start, 'done', '', files, job.credits)
    return {
      ...info,
      ok: true,
      credits: job.credits,
      files,
      message: `已写入 ${files.map((f) => f.path).join('、')}${cleaned ? '' : '；任务记录未清理'}`,
    }
  } catch (error) {
    let message = detail(error)
    const stale = codeOf(error) === 'ESTALE'
    if (!pending) return { node, ok: false, message, stale, cancelled: entry.stop.signal.aborted }
    const { data, version } = pending
    const info = { node, taskId: data.taskId, version: version.id }
    if (!writing && !submitted) {
      try {
        const cancelled = signal.aborted
        message = cancelled ? '已停止，未提交生成' : `未提交生成：${message}`
        await finish(board, pending, operation, start, cancelled ? 'cancelled' : 'failed', message)
        return { ...info, ok: false, cancelled, message }
      } catch (e) {
        message = detail(e)
      }
    }
    if (!writing && submitted && action !== 'cancel_canvas' && !stale) {
      try {
        await finish(board, pending, operation, start, 'pending', message)
      } catch (e) {
        message = detail(e)
      }
    }
    return {
      ...info,
      ok: false,
      pending: true,
      stale,
      message: `${message}；请读取画布后使用 retrieve_canvas 核对原任务 ${data.taskId}，不要重复提交`,
    }
  }
}

async function one(
  board: Board,
  card: CanvasGenerateNode,
  action: Action,
  models: Models,
  version: unknown,
): Promise<Result> {
  const key = keyOf(board, card.id)
  const current = active.get(key)
  if (current) {
    if (current.owner !== board.ctx.conversationId) throw Error('该卡片正由其他会话操作')
    if (version !== undefined && version !== current.version) throw Error('正在操作的不是该版本')
    if (current.action === 'cancel_canvas') {
      if (action === 'cancel_canvas') return current.done
      throw Error('该卡正在撤销，未提交生成')
    }
    if (action !== 'cancel_canvas') return current.done
    current.stop.abort()
    const result = await current.done
    if (result.cancelled) return { ...result, ok: true }
    if (!result.pending) return { node: card.id, ok: false, message: '原操作已结束，未撤销' }
    const refreshed = await loadBoard(board.ctx, board.path)
    const reply = await one(refreshed, cardOf(refreshed, card.id), action, models, result.version)
    board.hash = refreshed.hash
    return reply
  }
  const entry: Active = {
    action,
    owner: board.ctx.conversationId,
    stop: new AbortController(),
    done: Promise.resolve().then(() => execute(board, card, action, models, version, entry)),
  }
  active.set(key, entry)
  try {
    return await entry.done
  } finally {
    active.delete(key)
  }
}

async function perform(
  action: Action,
  args: Record<string, unknown>,
  ctx: ToolContext,
  models: Models,
): Promise<ToolOutcome> {
  try {
    if (typeof args.path !== 'string') throw Error('缺少画布路径')
    const board = await loadBoard(ctx, args.path)
    const before = board.hash
    const refs = action === 'run_canvas' ? args.node : [args.node]
    if (!Array.isArray(refs) || !refs.length) throw Error('node 必须为非空生成卡名称数组')
    const ids = [...new Set(refs.map((ref) => cardOf(board, ref).id))]
    // 在任意收费操作之前检查整批循环。仅等待被指定的上游，其他连线沿用现有版本。
    const waiting = new Set(ids)
    const ordered = new Map<string, string[]>()
    while (waiting.size) {
      const start = waiting.size
      for (const id of waiting) {
        const upstream =
          action === 'run_canvas'
            ? inputsOf(board.doc, id)
                .map((e) => e.from)
                .filter((from) => ids.includes(from))
            : []
        if (upstream.some((from) => waiting.has(from))) continue
        ordered.set(id, upstream)
        waiting.delete(id)
      }
      if (start === waiting.size) throw Error('所选卡片之间存在循环依赖，未提交生成')
    }
    const results = new Map<string, Promise<Result>>()
    for (const [node, upstream] of ordered) {
      results.set(
        node,
        Promise.all(upstream.map((id) => results.get(id)!))
          .then(async (ready) => {
            if (ready.some((r) => !r.ok))
              return { node, ok: false, message: '上游未完成，未提交生成' }
            if (ctx.signal.aborted) return { node, ok: false, message: '已停止，未提交生成' }
            return one(board, cardOf(board, node), action, models, args.version)
          })
          .catch((error) => ({
            node,
            ok: false,
            message: detail(error),
            stale: codeOf(error) === 'ESTALE',
          })),
      )
    }
    const rows = await Promise.all(ids.map((id) => results.get(id)!))
    const ok = rows.every((row) => row.ok)
    return {
      status: ok ? 'success' : 'failure',
      message: rows.map((r) => `「${cardOf(board, r.node).name}」${r.message}`).join('\n'),
      data: { path: board.path, results: rows },
      ...(rows.some((r) => r.stale) ? { errorKind: 'stale_write' } : {}),
      ...(rows.some((r) => r.pending)
        ? { resultState: 'unknown' as const }
        : !ok && rows.some((r) => r.ok)
          ? { resultState: 'partial' as const }
          : {}),
      fileChanges: [
        ...(board.hash !== before ? [{ path: board.path, changeType: 'modified' as const }] : []),
        ...board.changed.map((path) => ({ path, changeType: 'created' as const })),
      ],
    }
  } catch (e) {
    return {
      status: 'failure',
      executed: false,
      message: detail(e),
      ...(codeOf(e) === 'ESTALE' ? { errorKind: 'stale_write' } : {}),
    }
  }
}

/** 目录缺省表示本机会话没有媒体权限。目录为空时仍可按原编号取回已下架型号的任务。 */
export function canvasGenerationTools(rows?: unknown, accounting?: Accounting): ToolSpec[] {
  if (!Array.isArray(rows)) return []
  const models = catalogOf(rows)
  function tool(
    name: Action,
    verb: '运行' | '取回' | '取消',
    summary: string,
    description: string,
  ): ToolSpec {
    const node = { type: 'string', description: '生成卡名称或编号' }
    return {
      name,
      verb,
      summary,
      description,
      category: 'canvas',
      facet: '生成',
      permissionEffect: 'write',
      requires: [FileReadPort],
      targetExtractor: (args) => (typeof args.path === 'string' ? args.path : null),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目中的 .canvas.json 路径' },
          node: name === 'run_canvas' ? { type: 'array', minItems: 1, items: node } : node,
          ...(name === 'run_canvas'
            ? {}
            : {
                version: {
                  type: 'string',
                  description: '待取回版本编号，省略时使用当前或最近的待取回版本',
                },
              }),
        },
        required: ['path', 'node'],
        additionalProperties: false,
      },
      fn: (args, ctx) => perform(name, args, ctx, { catalog: models, accounting }),
    }
  }
  return [
    ...(models.size
      ? [
          tool(
            'run_canvas',
            '运行',
            '运行本机画布生成卡',
            `只运行 node 数组中指定的卡，每张提交一次，按次计费。先读取画布，已有任务使用 retrieve_canvas。用 edit_canvas 的 add_generate 或 update 选择 provider: qywork、model、prompt、params。仅使用项目内连线素材。可用型号：\n${describeModels(models)}`,
          ),
        ]
      : []),
    tool(
      'retrieve_canvas',
      '取回',
      '按原编号取回画布任务',
      '先读取画布，按卡片上的任务记录取回，不重新提交。',
    ),
    tool(
      'cancel_canvas',
      '取消',
      '取消画布生成任务',
      '按卡片上的任务编号请求撤销。未确认撤销时保留任务，远端仍可能计费。',
    ),
  ]
}
