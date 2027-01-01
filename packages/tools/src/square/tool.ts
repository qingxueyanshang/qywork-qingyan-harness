/**
 * 创作广场中本人的条目：发布、列出与下架，经 `SquarePort` 执行，与界面的发布窗口、发布记录相同。
 * 发布的版本待审核，审核通过后上架。
 *
 * - 技能按名称在项目技能与全局技能中查找，与发布窗口列出的范围相同；同名时取生效的一个。
 * - 视频作品没有给出封面时截取首帧，与发布窗口相同；本机没有视频解码时返回原因，由模型给出封面。
 * - 各操作在 `ACTIONS` 中各一个处理函数，新增操作时补一项，不修改 `fn`。
 */

import type { ToolContext, ToolOutcome, ToolSpec } from '@qywork/agent'
import {
  deviceFeatures,
  SQUARE_KIND_LABEL,
  SQUARE_KINDS,
  SQUARE_LIMITS,
  SQUARE_STATUS_LABEL,
  type SquareKind,
  type SquareMineItem,
  type SquarePublishSource,
} from '@qywork/core'
import { treeFs } from '../files/tree-fs.ts'
import { OfficePort } from '../office/port.ts'
import { grabVideoFrame } from '../office-worker.ts'
import { resolveInWorkspace, rootsOf } from '../paths.ts'
import { scopeRoots } from '../scopes.ts'
import { scanAllSkills } from '../skills.ts'
import { SquarePort } from './port.ts'

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

const failure = (message: string, errorKind?: string): ToolOutcome => ({
  status: 'failure',
  message,
  ...(errorKind ? { errorKind } : {}),
})

const VIDEO = /\.(mp4|webm)$/i

function publishKinds() {
  const features = deviceFeatures(process.platform)
  return SQUARE_KINDS.filter((kind) => {
    if (kind === 'plugin') return features.extensions
    if (kind === 'mcp') return features.mcpHttp && features.mcpStdio
    if (kind === 'pet') return features.pet
    return true
  })
}

/** 由类型与对象组成发布来源；对象缺失或未找到时返回原因。 */
async function sourceOf(
  kind: SquareKind,
  target: string | null,
  prompt: string | null,
  ctx: ToolContext,
): Promise<SquarePublishSource | string> {
  if (kind === 'skin') return { kind }
  if (!target) return `发布${SQUARE_KIND_LABEL[kind]}需要 target`
  switch (kind) {
    case 'work':
      return { kind, path: target, ...(prompt ? { prompt } : {}) }
    case 'canvas':
      return { kind, path: target }
    case 'plugin':
    case 'pet':
      return { kind, id: target }
    case 'mcp':
      return { kind, name: target }
    case 'skill': {
      const found = (await scanAllSkills(scopeRoots(ctx.workspaceRoot), [])).find(
        (s) =>
          s.item.name === target &&
          s.shadowedBy === null &&
          (s.item.scope === 'project' || s.item.scope === 'global'),
      )
      return found ? { kind, dir: found.item.dir } : `没有名为 ${target} 的项目技能或全局技能`
    }
  }
}

/** 工作区中的封面图片；超过图片的上限时返回原因。 */
async function readCover(ctx: ToolContext, path: string): Promise<Uint8Array | string> {
  const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true, literal: true })
  if (treeFs.owns(abs)) {
    const info = await treeFs.stat(abs)
    if (info.size > SQUARE_LIMITS.image) return `${path} 超过图片的大小上限`
    const bytes = await treeFs.read(abs, 0, undefined, info)
    return bytes.byteLength > SQUARE_LIMITS.image ? `${path} 超过图片的大小上限` : bytes
  }
  const file = Bun.file(abs)
  if (file.size > SQUARE_LIMITS.image) return `${path} 超过图片的大小上限`
  return new Uint8Array(await file.arrayBuffer())
}

/** 视频作品的首帧（PNG）；本机没有视频解码时返回原因。 */
async function firstFrame(ctx: ToolContext, path: string): Promise<Uint8Array | ToolOutcome> {
  const office = ctx.port(OfficePort)
  if (!office?.videoDecoder || !office.enabled()) {
    return failure(
      '本机无法解码视频，无法截取封面；用 cover 给出封面图片',
      'invalid_tool_arguments',
    )
  }
  const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true, literal: true })
  const frame = await grabVideoFrame(ctx, office, abs, path, 0)
  return 'status' in frame ? frame : frame.png
}

/** 发布本机内容；`item_id` 给出时发布该条目的新版本。 */
async function publish(
  args: Record<string, unknown>,
  ctx: ToolContext,
  port: SquarePort,
): Promise<ToolOutcome> {
  const kind = args.kind
  if (!(SQUARE_KINDS as readonly unknown[]).includes(kind)) {
    return failure('发布需要合法的 kind', 'invalid_tool_arguments')
  }
  const target = text(args.target)
  if (
    !publishKinds().includes(kind as SquareKind) ||
    (kind === 'work' && /\.pptx$/i.test(target ?? '') && !deviceFeatures(process.platform).office)
  )
    return failure('当前设备不支持此操作', 'invalid_tool_arguments')
  const source = await sourceOf(kind as SquareKind, target, text(args.prompt), ctx)
  if (typeof source === 'string') return failure(source, 'invalid_tool_arguments')
  const coverPath = text(args.cover)
  let cover: Uint8Array | undefined
  if (coverPath) {
    const read = await readCover(ctx, coverPath)
    if (typeof read === 'string') return failure(read, 'invalid_tool_arguments')
    cover = read
  } else if (source.kind === 'work' && VIDEO.test(source.path)) {
    const frame = await firstFrame(ctx, source.path)
    if ('status' in frame) return frame
    cover = frame
  }
  const itemId = text(args.item_id)
  ctx.signal.throwIfAborted()
  const result = await port.publish({
    title: typeof args.title === 'string' ? args.title : '',
    summary: typeof args.summary === 'string' ? args.summary : '',
    source,
    ...(itemId ? { itemId } : {}),
    ...(cover ? { cover } : {}),
  })
  if (!result.ok) return failure(result.error)
  return {
    status: 'success',
    message: `已发布到创作广场：条目 ${result.id}，版本 ${result.version}，待审核，审核通过后上架`,
    data: { id: result.id, version: result.version, status: result.status },
  }
}

/** 发布记录中的一行：编号、类型、标题、最新版本与审核状态。 */
function mineLine(item: SquareMineItem): string {
  const note = item.status === 'rejected' && item.note ? `：${item.note}` : ''
  const listed = item.status !== 'approved' && item.listed ? '，已上架的版本照常提供' : ''
  return (
    `${item.id} · ${SQUARE_KIND_LABEL[item.kind]} · ${item.title} · 版本 ${item.version} · ` +
    `${SQUARE_STATUS_LABEL[item.status]}${note}${listed}`
  )
}

const ACTION_NAMES = ['publish', 'list', 'remove'] as const
type Action = (typeof ACTION_NAMES)[number]

const ACTIONS: Record<
  Action,
  (args: Record<string, unknown>, ctx: ToolContext, port: SquarePort) => Promise<ToolOutcome>
> = {
  publish,
  async list(_args, _ctx, port) {
    const items = await port.mine()
    return {
      status: 'success',
      message: items.length ? items.map(mineLine).join('\n') : '暂无发布记录',
      data: { items },
    }
  },
  async remove(args, _ctx, port) {
    const id = text(args.item_id)
    if (!id) return failure('下架需要 item_id', 'invalid_tool_arguments')
    await port.remove(id)
    return { status: 'success', message: `已下架条目 ${id}` }
  },
}

/** 参数中的操作；不合法时为 null。 */
const actionOf = (args: Record<string, unknown>): Action | null =>
  (ACTION_NAMES as readonly unknown[]).includes(args.action) ? (args.action as Action) : null

const VERBS = { publish: '发布', list: '列出', remove: '下架' } as const

export const squareTool: ToolSpec = {
  name: 'square',
  deferred: { brief: '在创作广场发布本机内容，或列出、下架本人发布的条目' },
  get description() {
    const kinds = publishKinds()
    return (
      '以用户登录的账号管理创作广场中本人的条目。' +
      'action=publish 发布本机内容，发布的版本经审核后上架，返回条目 id。' +
      `target 按 kind 填写：work 与 canvas 为工作区中的文件路径（作品为图片、mp4 或 webm 视频${deviceFeatures(process.platform).office ? '、PPTX' : ''}），` +
      (kinds.includes('plugin') ? 'plugin 为已安装插件的 id，' : '') +
      (kinds.includes('mcp') ? 'mcp 为 MCP 服务的名称，' : '') +
      (kinds.includes('pet') ? 'pet 为宠物 id，' : '') +
      'skill 为项目技能或全局技能的名称，skin 不填写（发布当前皮肤）。' +
      'cover 为封面图片的工作区路径：work 与 canvas 使用自定义封面，视频作品没有解码器时须提供封面。' +
      `可用作列表图标的类型：${kinds.filter((k) => k === 'plugin' || k === 'mcp' || k === 'skill').join('、')}。` +
      'item_id 给出时发布该条目的新版本，类型须与条目相同；条目有待审核的版本时，新版本在该版本审核通过或驳回之后才能发布，' +
      '审核由创作广场的管理员进行，没有固定时间。' +
      'action=list 列出本人发布的条目：id、类型、标题、最新版本与审核状态，与发布记录相同。' +
      'action=remove 下架 item_id 指定的条目，下架后不再出现在创作广场与发布记录中。'
    )
  },
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTION_NAMES] },
      kind: {
        type: 'string',
        get enum() {
          return publishKinds()
        },
        description: '发布的类型，publish 时必填',
      },
      target: { type: 'string', description: '发布的对象，按 kind 填写，skin 不填写' },
      title: {
        type: 'string',
        description: `标题，至多 ${SQUARE_LIMITS.title} 个字符，publish 时必填`,
      },
      summary: { type: 'string', description: `简介，至多 ${SQUARE_LIMITS.summary} 个字符` },
      prompt: { type: 'string', description: '作品的提示词，只用于 work' },
      cover: { type: 'string', description: '封面图片的工作区路径' },
      item_id: {
        type: 'string',
        description: '本人发布的条目 id：publish 时为发布新版本，remove 时为下架的条目',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  verb: (args) => VERBS[actionOf(args) ?? 'publish'],
  object: (args) => {
    const action = actionOf(args)
    if (action === 'list') return '发布记录'
    if (action === 'remove') return text(args.item_id)
    return text(args.title) ?? text(args.target)
  },
  category: 'square',
  facet: '管理',
  summary: '在创作广场发布、列出与下架本人的条目',
  targetExtractor: (args) => {
    const action = actionOf(args)
    return action === 'remove'
      ? text(args.item_id)
      : action === 'publish'
        ? text(args.target)
        : null
  },
  permissionEffect: 'network',
  parallelSafe: false,
  requires: [SquarePort],
  async fn(args, ctx) {
    const port = ctx.port(SquarePort)
    if (!port) return failure('本次执行无法访问创作广场')
    const action = actionOf(args)
    if (!action) return failure('action 须为 publish、list 或 remove', 'invalid_tool_arguments')
    try {
      return await ACTIONS[action](args, ctx, port)
    } catch (err) {
      return failure((err as Error).message)
    }
  },
}
