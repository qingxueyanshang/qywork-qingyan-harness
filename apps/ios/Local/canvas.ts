/** 本机文件菜单与会话工具共用画布解析、编辑和媒体写回。仅原生宿主接触视频字节。 */
import type { ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import {
  applyCanvasOps,
  type CanvasNode,
  type CanvasOp,
  canvasMediaOf,
  cardIdOf,
  displayNameOf,
  emptyCanvas,
  frameLabel,
  parseCanvas,
  parseCanvasOps,
  serializeCanvas,
  TASK_SUFFIX,
} from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { projectPath } from '../../../packages/runtime/src/mobile/search.ts'
import { file } from './native.ts'

export { canvasGenerationTools } from './canvas/generation.ts'

type Args = Record<string, unknown>
type Action =
  | 'create_canvas'
  | 'read_canvas'
  | 'edit_canvas'
  | 'capture_canvas_frame'
  | 'export_timeline'
interface Receipt {
  path: string
  version: string
  nodeId?: string
  time?: number
  width?: number
  height?: number
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid' })
}

function relative(value: unknown): string {
  if (!projectPath(value) || value.includes(':')) invalid('只允许本机项目内的相对路径')
  return value
}

function source(node: CanvasNode) {
  if (node.type === 'timeline' || canvasMediaOf(node) !== 'video') return null
  const path =
    node.type === 'file' ? node.path : node.versions.find((v) => v.id === node.current)?.path
  return path && !path.endsWith(TASK_SUFFIX) ? relative(path) : null
}

function checkSaved(saved: Receipt, path: string) {
  if (saved?.path !== path || !/^[0-9a-f]{64}$/.test(saved.version)) {
    throw Object.assign(new Error('保存结果未确认，请重新读取画布'), { code: 'EINPROGRESS' })
  }
}

async function checkFiles(ops: CanvasOp[], root: string, signal: AbortSignal) {
  const paths = new Set<string>()
  for (const op of ops) {
    if ((op.op === 'add_file' || op.op === 'update') && op.path !== undefined)
      paths.add(relative(op.path))
    if (op.op === 'add_timeline' || op.op === 'update') {
      for (const clip of op.clips ?? []) paths.add(relative(clip.path))
    }
  }
  const folders = new Map<string, Set<string>>()
  for (const path of paths) {
    const split = path.lastIndexOf('/')
    const dir = split < 0 ? '.' : path.slice(0, split)
    if (!folders.has(dir)) {
      const rows = await file<{ name: string; kind: string }[]>('list', { root, path: dir }, signal)
      folders.set(dir, new Set(rows.filter((row) => row.kind === 'file').map((row) => row.name)))
    }
    if (!folders.get(dir)!.has(path.slice(split + 1))) invalid(`项目文件不存在或不可访问：${path}`)
  }
}

async function operate(
  action: Action,
  args: Args,
  root: string,
  expected: string | null,
  signal: AbortSignal,
): Promise<Receipt & Args> {
  signal.throwIfAborted()
  const path = relative(args.path)
  if (!path.toLowerCase().endsWith('.canvas.json')) invalid('画布名称须以 .canvas.json 结尾')
  const save = async (text: string) => {
    signal.throwIfAborted()
    const saved = await file<Receipt>('write', { root, path, text, expected }, signal)
    checkSaved(saved, path)
    return saved
  }
  if (action === 'create_canvas') return { ...(await save(serializeCanvas(emptyCanvas()))) }
  const current = await file<{ text: string; version: string }>('read', { root, path }, signal)
  signal.throwIfAborted()
  const { version } = current
  if (!/^[0-9a-f]{64}$/.test(version) || (action !== 'read_canvas' && version !== expected)) {
    throw Object.assign(new Error('请先用 read_canvas 核对当前画布版本'), { code: 'ESTALE' })
  }
  const parsed = parseCanvas(current.text)
  if (!parsed.ok) invalid(parsed.error)
  const { doc } = parsed
  if (action === 'read_canvas') {
    const cards = doc.nodes.map((node) => ({
      id: node.id,
      name: displayNameOf(node),
      kind:
        node.type === 'timeline' && !node.clips.length
          ? 'empty'
          : source(node)
            ? 'video'
            : node.type,
    }))
    return { path, version, doc, cards }
  }
  if (action === 'edit_canvas') {
    const parsedOps = parseCanvasOps(args.ops)
    if (!parsedOps.ok) invalid(parsedOps.error)
    const change = applyCanvasOps(doc, parsedOps.ops)
    if (!change.ok) invalid(change.error)
    await checkFiles(parsedOps.ops, root, signal)
    return { ...(await save(serializeCanvas(change.doc))), refs: change.refs }
  }
  if (typeof args.node !== 'string' || !args.node.trim()) invalid('缺少卡片名称或编号')
  const found = cardIdOf(doc, args.node)
  if (!found.ok) invalid(found.error)
  const node = doc.nodes.find((n) => n.id === found.id)!
  const frame = action === 'capture_canvas_frame'
  const request: Args = { root, path, expected, action }
  if (frame) {
    const video = source(node)
    if (!video) invalid('该卡没有可读取的视频')
    const at = args.at
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) invalid('取帧时刻须为非负秒数')
    Object.assign(request, { source: video, at, label: frameLabel(at, Infinity) })
  } else {
    if (node.type !== 'timeline' || !node.clips.length) invalid('请选择包含视频片段的时间线')
    for (const clip of node.clips) relative(clip.path)
    Object.assign(request, { clips: node.clips, muted: !!node.muted })
  }
  // 最终文件名由宿主在独占写入时确定。只替换新卡路径中的随机标识，保留画布序列化顺序。
  const token = crypto.randomUUID()
  const template = `generated/${token}.${frame ? 'png' : 'mp4'}`
  const updated = applyCanvasOps(doc, [
    { op: 'add_file', ref: '$media', path: template, beside: node.id },
  ])
  if (!updated.ok) invalid(updated.error)
  const nodeId = updated.refs.$media!
  const name = (displayNameOf(node) || node.id).replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
  const saved = await file<Receipt>(
    'canvas.media',
    { ...request, token, name, text: serializeCanvas(updated.doc) },
    signal,
  )
  if (
    !projectPath(saved?.path) ||
    !saved.path.startsWith('generated/') ||
    saved.path.split('/').length !== 2 ||
    !saved.path.endsWith(frame ? '.png' : '.mp4') ||
    !/^[0-9a-f]{64}$/.test(saved.version)
  ) {
    throw Object.assign(new Error('媒体保存结果未确认，请重新读取画布'), { code: 'EINPROGRESS' })
  }
  return { ...saved, nodeId }
}

const manual = new Map<string, AbortController>()

/** 原生文件菜单只发出读取、取帧、导出和本次请求的取消。项目根来自已绑定的会话。 */
export async function dispatchCanvas(command: Args) {
  const { root, requestId, action, version } = command
  if (typeof root !== 'string' || !root || typeof requestId !== 'string' || !requestId)
    invalid('缺少本机项目或请求编号')
  const key = JSON.stringify([root, requestId])
  if (action === 'cancel') {
    const pending = manual.get(key)
    pending?.abort()
    return { cancelled: !!pending }
  }
  if (action !== 'read_canvas' && action !== 'capture_canvas_frame' && action !== 'export_timeline')
    invalid('不支持该画布操作')
  if (manual.has(key)) invalid('该请求正在执行')
  const controller = new AbortController()
  manual.set(key, controller)
  try {
    const result = await operate(
      action,
      command,
      root,
      typeof version === 'string' ? version : null,
      controller.signal,
    )
    if (action === 'read_canvas') return { version: result.version, cards: result.cards }
    return result
  } finally {
    manual.delete(key)
  }
}

function tool(
  action: Action,
  verb: Extract<ToolSpec['verb'], string>,
  description: string,
  extra: Args = {},
): ToolSpec {
  return {
    name: action,
    verb,
    category: 'canvas',
    facet: '生成',
    summary: description,
    description,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '项目中的 .canvas.json 路径' }, ...extra },
      required: ['path', ...Object.keys(extra)],
      additionalProperties: false,
    },
    targetExtractor: (args) => (typeof args.path === 'string' ? args.path : null),
    permissionEffect: action === 'read_canvas' ? 'read' : 'write',
    requires: [FileReadPort],
    async fn(args, ctx): Promise<ToolOutcome> {
      try {
        const path = relative(args.path)
        const versions = ctx.port(FileReadPort)!
        const expected =
          action === 'create_canvas' || action === 'read_canvas'
            ? null
            : (versions.seen(path) ?? null)
        const data = await operate(action, args, ctx.workspaceRoot, expected, ctx.signal)
        versions.mark(path, data.version)
        if (action === 'read_canvas') return { status: 'success', message: `已读取 ${path}`, data }
        return {
          status: 'success',
          message: `已${verb}：${data.path}`,
          data,
          fileChanges: [
            { path, changeType: action === 'create_canvas' ? 'created' : 'modified' },
            ...(data.nodeId ? [{ path: data.path, changeType: 'created' as const }] : []),
          ],
        }
      } catch (error) {
        const code = (error as { code?: string }).code
        const message = (error as Error).message
        if (code === 'EINPROGRESS') return { status: 'failure', resultState: 'unknown', message }
        return {
          status: 'failure',
          executed: false,
          message,
          ...(code === 'ESTALE'
            ? { errorKind: 'stale_write' }
            : code === 'invalid'
              ? { errorKind: 'invalid_tool_arguments' }
              : {}),
        }
      }
    },
  }
}

const node = { type: 'string', description: '卡片名称或编号' }
export const canvasTools: ToolSpec[] = [
  tool('create_canvas', '创建', '新建空画布，同名不覆盖。'),
  tool('read_canvas', '读取', '读取本机画布的节点、版本、片段和连线，修改、取帧或导出前先读取。'),
  tool(
    'edit_canvas',
    '修改',
    '按顺序编辑画布，不发起生成。用 add_file 添加项目素材，add_timeline 添加时间线，update 修改已有卡片，remove 移除卡片。clips 每段含 path、in、out，单位为秒。',
    {
      ops: {
        type: 'array',
        items: { type: 'object' },
        description:
          '画布操作，例如 [{"op":"add_file","path":"镜头.mp4"},{"op":"add_timeline","name":"成片","clips":[{"path":"镜头.mp4","in":0,"out":1}]}]',
      },
    },
  ),
  tool(
    'capture_canvas_frame',
    '截取',
    '从本机画布视频卡的指定秒数截取 PNG，在原卡右侧添加图片卡。',
    { node, at: { type: 'number', minimum: 0 } },
  ),
  tool(
    'export_timeline',
    '导出',
    '按本机时间线的片段顺序、入点、出点与静音设置导出 MP4，在右侧添加视频卡。',
    { node },
  ),
]
