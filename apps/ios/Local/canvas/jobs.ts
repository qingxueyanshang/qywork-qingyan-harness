/** 云端任务只以本机生成的编号寻址。先保存恢复记录，再占用画布版本，最后才允许提交。 */
import type { ToolContext } from '@qywork/agent/loop'
import {
  addVersions,
  applyCanvasOps,
  type CanvasDoc,
  type CanvasGenerateNode,
  type CanvasResult,
  type CanvasRunRecord,
  type CanvasVersion,
  CLOUD_PROVIDER,
  canvasFileKind,
  type MediaOutput,
  newCanvasId,
  parseCanvas,
  recordRun,
  serializeCanvas,
  settleVersion,
  TASK_SUFFIX,
} from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { file } from '../native.ts'
import { type FileInfo, inspect, localPath, type prepare } from './request.ts'

type Prepared = Awaited<ReturnType<typeof prepare>>
interface Output extends FileInfo {
  path: string
  width?: number
  height?: number
  duration?: number
}
interface RecordData {
  type: MediaOutput
  provider: string
  model: string
  taskId: string
  output: string
  submittedAt: string
  params?: Record<string, unknown>
  canvas?: { node: string; version: string; owner: string; previous?: string }
  received?: Output[]
  landed?: { files: Output[] }
}
export interface Pending {
  card: CanvasGenerateNode
  version: CanvasVersion
  data: RecordData
  hash: string
}
export interface Board {
  root: string
  path: string
  doc: CanvasDoc
  hash: string
  ctx: ToolContext
  changed: string[]
  writes: Promise<void>
}

function stale(): never {
  throw Object.assign(Error('画布或任务记录已变化，请重新读取画布'), { code: 'ESTALE' })
}
function checked(result: CanvasResult) {
  if (!result.ok) throw Error(result.error)
  return result.doc
}
function storage(path: string) {
  if (!localPath(path).startsWith('generated/') || path.split('/').length !== 2)
    throw Error('无效的生成文件路径')
  return path
}
export async function loadBoard(ctx: ToolContext, path: string): Promise<Board> {
  if (!localPath(path).toLowerCase().endsWith('.canvas.json')) throw Error('需要项目中的画布文件')
  const root = ctx.workspaceRoot
  const expected = ctx.port(FileReadPort)!.seen(path)
  const { text, version } = await file<{ version: string; text: string }>(
    'read',
    { root, path },
    ctx.signal,
  )
  if (!expected || expected !== version || !/^[a-f0-9]{64}$/.test(version)) stale()
  const parsed = parseCanvas(text)
  if (!parsed.ok) throw Error(parsed.error)
  return { root, path, doc: parsed.doc, ctx, hash: version, changed: [], writes: Promise.resolve() }
}
async function write(
  root: string,
  path: string,
  text: string,
  expected: string | null,
  signal?: AbortSignal,
) {
  const saved = await file<{ path: string; version: string }>(
    'write',
    { root, path, text, expected },
    signal,
  )
  if (saved?.path !== path || !/^[0-9a-f]{64}$/.test(saved.version))
    throw Object.assign(Error('未能确认文件提交结果'), { code: 'EINPROGRESS' })
  return saved.version
}
/** 批内只有画布写入需要串行；每次变更都基于上次确认的文档，外部编辑仍由原文件版本拦截。 */
function commit(board: Board, change: (doc: CanvasDoc) => CanvasDoc, signal?: AbortSignal) {
  const saved = board.writes.then(async () => {
    signal?.throwIfAborted()
    const doc = change(board.doc)
    board.hash = await write(board.root, board.path, serializeCanvas(doc), board.hash, signal)
    board.doc = doc
    board.ctx.port(FileReadPort)!.mark(board.path, board.hash)
  })
  board.writes = saved.catch(() => {})
  return saved
}
async function checkpoint(board: Board, pending: Pending) {
  const { version, data, hash } = pending
  pending.hash = await write(board.root, version.path, `${JSON.stringify(data, null, 2)}\n`, hash)
}
async function forget(board: Board, pending: Pending) {
  // 已完成的画布写入不能因记录清理失败而变成可重试的生成请求。
  try {
    const result = await file<{ removed: boolean }>('canvas.job', {
      action: 'remove',
      root: board.root,
      path: pending.version.path,
      expected: pending.hash,
    })
    return result?.removed === true
  } catch {
    return false
  }
}
export async function reserve(
  board: Board,
  card: CanvasGenerateNode,
  prepared: Prepared,
  signal: AbortSignal,
): Promise<Pending> {
  const { request, made, type } = prepared
  const output = `generated/${request.id}`
  const version = { id: newCanvasId(), path: `${output}${TASK_SUFFIX}`, made }
  const data: RecordData = {
    type,
    provider: CLOUD_PROVIDER,
    model: request.model,
    params: request.params,
    taskId: request.id,
    output,
    submittedAt: made.at,
    canvas: {
      node: card.id,
      version: version.id,
      owner: board.ctx.conversationId,
      ...(card.current ? { previous: card.current } : {}),
    },
  }
  const hash = await write(
    board.root,
    version.path,
    `${JSON.stringify(data, null, 2)}\n`,
    null,
    signal,
  )
  const pending = { card, version, data, hash }
  try {
    await commit(board, (doc) => checked(addVersions(doc, card.id, [version])), signal)
  } catch (error) {
    if (!['EINPROGRESS', 'closed'].includes((error as { code?: string }).code ?? ''))
      await forget(board, pending)
    throw error
  }
  return pending
}

export async function recover(
  board: Board,
  card: CanvasGenerateNode,
  id: unknown,
  signal: AbortSignal,
): Promise<Pending> {
  const list = card.versions.filter((v) => v.path.endsWith(TASK_SUFFIX))
  const version =
    id === undefined
      ? (list.find((v) => v.id === card.current) ?? list.at(-1))
      : list.find((v) => v.id === id)
  if (!version) throw Error('没有对应的待取回版本')
  const path = storage(version.path)
  const record = await file<{ text: string; version: string }>(
    'read',
    { root: board.root, path },
    signal,
  )
  let data: RecordData
  try {
    data = JSON.parse(record.text)
  } catch {
    throw Error('无法读取任务记录')
  }
  if (
    !data ||
    typeof data.taskId !== 'string' ||
    !/^mj_[0-9a-f]{16}$/.test(data.taskId) ||
    data.provider !== CLOUD_PROVIDER ||
    data.type !== card.output ||
    typeof data.model !== 'string' ||
    !data.model ||
    !['image', 'video', 'audio'].includes(data.type) ||
    !/^[0-9a-f]{64}$/.test(record.version) ||
    (version.made.provider && version.made.provider !== data.provider) ||
    (version.made.model && version.made.model !== data.model) ||
    (data.canvas &&
      (data.canvas.node !== card.id ||
        data.canvas.version !== version.id ||
        path !== `generated/${data.taskId}${TASK_SUFFIX}`)) ||
    (path.startsWith('generated/mj_') &&
      (path !== `generated/${data.taskId}${TASK_SUFFIX}` ||
        data.output !== `generated/${data.taskId}`))
  )
    throw Error('任务记录与原生成卡或任务编号不一致')
  storage(data.output)
  // 旧格式的落盘记录没有原始字节版本，不能直接接收可能已被替换的文件，仍按原编号取回。
  if (Array.isArray(data.landed?.files) && data.landed.files.some((f) => !f.version))
    delete data.landed
  if (board.doc.runs?.some((r) => r.version === version.id && r.task && r.task !== data.taskId))
    stale()
  return { card, version, data, hash: record.version }
}

function dimensions(f: Output) {
  return Number.isSafeInteger(f.width) &&
    Number.isSafeInteger(f.height) &&
    f.width! > 0 &&
    f.height! > 0
    ? { w: f.width!, h: f.height! }
    : undefined
}
function verifyOutput(f: Output) {
  const kind = canvasFileKind(storage(f.path))
  if (
    !kind ||
    !['image', 'video', 'audio'].includes(kind) ||
    !f.mime?.startsWith(`${kind}/`) ||
    !Number.isSafeInteger(f.bytes) ||
    f.bytes <= 0 ||
    !/^[0-9a-f]{64}$/.test(f.version)
  )
    throw Error('无法确认生成产物的格式、路径或版本')
}

/** 每个下载完成后单独登记，避免多文件任务的后续项失败导致已交付项再次下载。 */
export async function download(board: Board, pending: Pending, count: number, signal: AbortSignal) {
  const { data } = pending
  const files = data.landed?.files ?? data.received ?? []
  if (!Array.isArray(files) || files.length > count || (data.landed && files.length !== count))
    throw Error('任务产物数量不一致')
  for (const [i, saved] of files.entries()) {
    verifyOutput(saved)
    const { path, mime, bytes, version, width, height, duration } = saved
    const now = await inspect(board.root, path, signal)
    if (now.version !== version || now.bytes !== bytes || now.mime !== mime) stale()
    // 任务记录可由项目外部编辑，不能把其中附带的地址等字段传回模型。
    files[i] = {
      path,
      mime,
      bytes,
      version,
      ...(width && height ? { width, height } : {}),
      ...(duration !== undefined ? { duration } : {}),
    }
  }
  while (files.length < count) {
    signal.throwIfAborted()
    const index = files.length
    const saved = await file<Output>(
      'canvas.job',
      { root: board.root, action: 'download', taskId: data.taskId, index, output: data.output },
      signal,
    )
    verifyOutput(saved)
    if (files.some((f) => f.path === saved.path)) throw Error('生成产物路径重复')
    const { path, mime, version, bytes, width, height, duration } = saved
    files.push({
      path,
      mime,
      version,
      bytes,
      ...(width && height ? { width, height } : {}),
      ...(duration !== undefined ? { duration } : {}),
    })
    board.changed.push(path)
    if (files.length === count) {
      data.landed = { files }
      delete data.received
    } else data.received = files
    await checkpoint(board, pending)
  }
  return files
}

function attach(doc: CanvasDoc, pending: Pending, files: Output[]) {
  const { card, version, data } = pending
  const target = doc.nodes.find((n) => n.id === card.id)
  if (target?.type !== 'generate' || !target.current) stale()
  const first = files.find((f) => f.mime.startsWith(`${data.type}/`))
  if (!first) throw Error('网关产物与生成卡类型不一致')
  let next = checked(settleVersion(doc, card.id, version.id, first.path, dimensions(first)))
  const rest = files.filter((f) => f !== first)
  if (rest.length) {
    if (data.type === 'video') {
      if (rest.some((f) => !f.mime.startsWith('image/'))) throw Error('视频附带文件不是图片')
      next = checked(
        applyCanvasOps(
          next,
          rest.map((f) => ({
            op: 'add_file' as const,
            path: f.path,
            beside: card.id,
            name: `${card.name}_尾帧`,
            ...(dimensions(f) ? { size: dimensions(f)! } : {}),
          })),
        ),
      )
    } else {
      if (rest.some((f) => !f.mime.startsWith(`${data.type}/`)))
        throw Error('同一任务返回的产物类别不一致')
      next = checked(
        addVersions(
          next,
          card.id,
          rest.map((f) => ({
            id: newCanvasId(),
            made: version.made,
            path: f.path,
            ...(dimensions(f) ? { size: dimensions(f)! } : {}),
          })),
        ),
      )
      next = checked(applyCanvasOps(next, [{ op: 'update', id: card.id, current: target.current }]))
    }
  }
  return { doc: next, output: first.path }
}

export async function finish(
  board: Board,
  pending: Pending,
  action: 'run' | 'retrieve',
  start: string,
  result: CanvasRunRecord['result'],
  message: string,
  files?: Output[],
  credits?: number,
) {
  const { card, version, data } = pending
  const current = await file<{ version: string }>('read', { root: board.root, path: version.path })
  if (current.version !== pending.hash) stale()
  await commit(board, (doc) => {
    let output: string | undefined
    if (files) {
      ;({ doc, output } = attach(doc, pending, files))
    } else if (result === 'failed' || result === 'cancelled') {
      doc = checked(applyCanvasOps(doc, [{ op: 'remove', id: card.id, version: version.id }]))
      const previous = data.canvas?.previous
      if (
        previous &&
        (action === 'run' || card.current === version.id) &&
        card.versions.some((v) => v.id === previous)
      )
        doc = checked(applyCanvasOps(doc, [{ op: 'update', id: card.id, current: previous }]))
    }
    const made = version.made
    const run: CanvasRunRecord = {
      node: card.id,
      action,
      start,
      end: new Date().toISOString(),
      result,
      provider: CLOUD_PROVIDER,
      model: data.model,
      task: data.taskId,
      version: version.id,
      ...(action === 'run'
        ? { prompt: made.prompt, params: made.params, inputs: made.inputs }
        : {}),
      ...(output ? { output } : { message }),
      ...(credits !== undefined &&
      !doc.runs?.some((r) => r.task === data.taskId && r.cost !== undefined)
        ? { cost: credits, currency: 'CREDIT' }
        : {}),
    }
    return checked(recordRun(doc, run))
  })
  return result === 'pending' || result === 'unknown' || (await forget(board, pending))
}
