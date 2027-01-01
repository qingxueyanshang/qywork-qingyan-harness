/** 宿主只提供项目内的普通文本文件。读写通过注册表裁决，版本绑定到会话。 */
import {
  definePort,
  firstPageCap,
  type PortEntry,
  Ports,
  provide,
  type ToolContext,
  type ToolContextBase,
  type ToolOutcome,
  ToolRegistry,
  type ToolSpec,
} from '@qywork/agent/loop'
import type { ConversationId } from '@qywork/core'
import { fileReadHash, recordFileRead, type Store } from '@qywork/store/mobile'
import {
  applyEdits,
  dominantEol,
  FileReadPort,
  fromLf,
  redactByShape,
} from '@qywork/tools/file-reads'
import {
  deliverReadable,
  makeLoadToolTool,
  pauseRunTool,
  readResourceTool,
} from '@qywork/tools/mobile'
import type { MobileFiles } from './host.ts'
import { memoryPath, memoryTools } from './memory.ts'
import { projectPath, searchTool } from './search.ts'

const Files = definePort<MobileFiles>('project-files')
const pathProperty = { type: 'string', description: '项目相对路径' }
const target = (args: Record<string, unknown>) => (typeof args.path === 'string' ? args.path : null)

function projectPermissions(registry: ToolRegistry): ToolContextBase['requestPermission'] {
  return async ({ toolName, args }) => {
    const spec = registry.get(toolName)
    if (!spec) return { allowed: false, reason: '本轮没有注册该工具' }
    // MCP 注册表只接受宿主发现的服务；此处不代替原生端的逐次审批。
    if (toolName.startsWith('mcp__')) {
      if (spec.category !== 'mcp_call') return { allowed: false, reason: '未确认 MCP 服务来源' }
      if (
        (args.path !== undefined && !projectPath(args.path)) ||
        (args.paths !== undefined && (!Array.isArray(args.paths) || !args.paths.every(projectPath)))
      )
        return { allowed: false, reason: '请使用项目内的相对路径' }
      return { allowed: true }
    }
    if (toolName === 'read_git' && args.path === undefined) return { allowed: true }
    if (['list_dir', 'glob', 'grep'].includes(toolName) && (args.path ?? '.') === '.')
      return { allowed: true }
    if (
      [
        'subagent',
        'read_skill',
        'write_skill',
        'web_search',
        'web_fetch',
        'read_office_guide',
        'browser_tabs',
        'browser_navigate',
        'browser_observe',
        'browser_act',
        'browser_wait',
      ].includes(toolName)
    )
      return { allowed: true }
    const paths =
      toolName === 'browser_upload'
        ? args.paths
        : ['read_memory', 'write_memory', 'delete_memory'].includes(toolName)
          ? [memoryPath(args)]
          : [args.path]
    if (!Array.isArray(paths) || !paths.length || paths.some((path) => !projectPath(path))) {
      return { allowed: false, reason: '请使用项目内的相对路径' }
    }
    return { allowed: true }
  }
}

const list: ToolSpec = {
  name: 'list_dir',
  category: 'files',
  facet: '检索',
  verb: '列出',
  permissionEffect: 'read',
  summary: '列出目录条目',
  description: '列出项目内的目录条目，省略 path 时列出项目根目录。',
  parameters: { type: 'object', properties: { path: pathProperty }, additionalProperties: false },
  targetExtractor: (args) => target(args) ?? '.',
  requires: [Files],
  async fn(args, ctx) {
    const path = target(args) ?? '.'
    const rows = await ctx.port(Files)!.list(ctx.workspaceRoot, path, ctx.signal)
    const entries = rows.map((row) => (row.kind === 'dir' ? `${row.name}/` : row.name))
    return { status: 'success', message: `${path}：${entries.length} 项`, data: { entries } }
  },
}

const read: ToolSpec = {
  name: 'read_file',
  category: 'files',
  facet: '读写',
  verb: '读取',
  permissionEffect: 'read',
  summary: '读取文本文件',
  description: '读取项目内的文本文件并登记版本。长文按首段交付，完整内容用 read_resource 续读。',
  parameters: {
    type: 'object',
    properties: { path: pathProperty },
    required: ['path'],
    additionalProperties: false,
  },
  targetExtractor: target,
  requires: [Files, FileReadPort],
  async fn(args, ctx) {
    const path = target(args)!
    const { text, version } = await ctx.port(Files)!.read(ctx.workspaceRoot, path, ctx.signal)
    ctx.signal.throwIfAborted()
    ctx.port(FileReadPort)!.mark(path, version)
    const body = redactByShape(fromLf(text, '\n'))
    const message = `读取 ${path}`
    return deliverReadable(ctx, {
      toolName: 'read_file',
      sourceType: 'file',
      body,
      defaultInlineCap: firstPageCap(ctx),
      whole: { message, data: { content: body } },
      partial: (head, note) => ({
        message: message + note,
        data: { content: head, truncated: true },
      }),
    })
  },
}

function rejected(errorKind: string, message: string): ToolOutcome {
  return { status: 'failure', executed: false, errorKind, message }
}

const write: ToolSpec = {
  name: 'write_file',
  category: 'files',
  facet: '读写',
  permissionEffect: 'write',
  verb: (args) => (args.mode === 'overwrite' ? '覆盖' : '创建'),
  summary: '写入文本文件',
  description:
    'create 新建文本文件，重名时自动追加 -2、-3 等后缀，on_conflict=error 时拒绝重名。overwrite 仅覆盖本会话已读取或创建且版本未变的文件。',
  parameters: {
    type: 'object',
    properties: {
      path: pathProperty,
      content: { type: 'string', description: '文件完整内容' },
      mode: { type: 'string', enum: ['create', 'overwrite'] },
      on_conflict: { type: 'string', enum: ['error', 'rename'] },
    },
    required: ['path', 'mode', 'content'],
    additionalProperties: false,
  },
  targetExtractor: target,
  requires: [Files, FileReadPort],
  async fn(args, ctx) {
    const { mode, content, on_conflict: conflict } = args
    if (
      typeof content !== 'string' ||
      (mode !== 'create' && mode !== 'overwrite') ||
      (conflict !== undefined &&
        conflict !== 'error' &&
        !(mode === 'create' && conflict === 'rename'))
    ) {
      return rejected('invalid_tool_arguments', '请核对文件内容、写入模式和重名处理方式')
    }
    const path = target(args)!
    const versions = ctx.port(FileReadPort)!
    if (mode === 'overwrite') return modify(ctx, path, content)
    const dot = path.lastIndexOf('.')
    const split = dot > path.lastIndexOf('/') + 1 ? dot : path.length
    for (let suffix = 1; ; suffix++) {
      ctx.signal.throwIfAborted()
      const candidate =
        suffix === 1 ? path : `${path.slice(0, split)}-${suffix}${path.slice(split)}`
      let saved: Awaited<ReturnType<MobileFiles['write']>>
      try {
        saved = await ctx
          .port(Files)!
          .write(ctx.workspaceRoot, candidate, content, null, ctx.signal)
      } catch (error) {
        const code = (error as { code?: string })?.code
        if (code !== 'EEXIST') throw error
        if (conflict === 'error') return rejected('file_exists', `${path} 已存在，未覆盖`)
        continue
      }
      // 宿主确认提交后即使已收到取消，也须更新版本。文件提交与 SQLite 事务不能一起回滚。
      versions.mark(saved.path, saved.version)
      return {
        status: 'success',
        message: `创建 ${saved.path}`,
        data: { path: saved.path },
        ...(path !== saved.path ? { subject: saved.path } : {}),
        fileChanges: [{ path: saved.path, changeType: 'created' }],
      }
    }
  },
}

const edit: ToolSpec = {
  name: 'edit_file',
  category: 'files',
  facet: '读写',
  verb: '修改',
  permissionEffect: 'write',
  summary: '按原文修改文本文件',
  description:
    '按顺序替换原文。局部修改须唯一匹配。replace_all=true 时须先读取文件。未匹配或匹配多处时仅跳过该项。',
  parameters: {
    type: 'object',
    properties: {
      path: pathProperty,
      edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' },
          },
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    required: ['path', 'edits'],
    additionalProperties: false,
  },
  targetExtractor: target,
  requires: [Files, FileReadPort],
  async fn(args, ctx) {
    if (!Array.isArray(args.edits) || !args.edits.length)
      return rejected('invalid_tool_arguments', 'edits 不能为空')
    return modify(ctx, target(args)!, args.edits)
  },
}

async function modify(
  ctx: ToolContext,
  path: string,
  update: string | Record<string, unknown>[],
): Promise<ToolOutcome> {
  const files = ctx.port(Files)!
  const versions = ctx.port(FileReadPort)!
  const { text, version } = await files.read(ctx.workspaceRoot, path, ctx.signal)
  const error = versions.seen(path) === version ? null : '请先使用 read_file 核对文件版本'
  if (typeof update === 'string' && error) return rejected('stale_write', error)
  const { next, skipped } =
    typeof update === 'string'
      ? { next: fromLf(update, dominantEol(text)), skipped: [] }
      : applyEdits(text, update, error)
  const notes = skipped.map((item) => `第 ${item.index + 1} 项未写入：${item.message}`).join('\n')
  const first = skipped[0]
  if (first && skipped.length === update.length) return rejected(first.errorKind, notes)
  ctx.signal.throwIfAborted()
  let saved: Awaited<ReturnType<MobileFiles['write']>>
  try {
    saved = await files.write(ctx.workspaceRoot, path, next, version, ctx.signal)
  } catch (err) {
    if ((err as { code?: string })?.code === 'ESTALE')
      return rejected('stale_write', '文件已发生变化，请重新读取并核对')
    throw err
  }
  // 局部定位没有核对全文，不能据此取得覆盖权限。
  if (!error) versions.mark(saved.path, saved.version)
  const fileChanges = [{ path: saved.path, changeType: 'modified' as const }]
  if (first)
    return {
      status: 'failure',
      resultState: 'partial',
      message: `部分写入 ${path}\n${notes}`,
      errorKind: first.errorKind,
      fileChanges,
    }
  return {
    status: 'success',
    message: `写入 ${saved.path}`,
    data: { path: saved.path },
    fileChanges,
  }
}

export function mobileTools(
  files: MobileFiles,
  store: Store,
  conversationId: ConversationId,
  additional: ToolSpec[] = [],
  entries: PortEntry[] = [],
) {
  const ports = new Ports([
    ...entries,
    provide(Files, files),
    provide(FileReadPort, {
      seen: (path) => fileReadHash(store, conversationId, path),
      mark: (path, version) => recordFileRead(store, conversationId, path, version),
    }),
  ])
  const registry = new ToolRegistry()
  const pending = new Set<Promise<ToolOutcome>>()
  const available = [
    list,
    read,
    write,
    edit,
    searchTool('glob', files),
    searchTool('grep', files),
    readResourceTool,
    pauseRunTool,
    ...memoryTools(files),
    ...additional,
  ]
  const enabled = available.filter((spec) => !spec.requires?.some((key) => !ports.has(key)))
  if (enabled.some((s) => s.deferred)) enabled.push(makeLoadToolTool(registry))
  for (const spec of enabled) {
    registry.register({
      ...spec,
      async fn(args, ctx) {
        ctx.signal.throwIfAborted()
        const task = spec.fn(args, ctx)
        pending.add(task)
        try {
          return await task
        } finally {
          pending.delete(task)
        }
      },
    })
  }
  // 循环停止等待工具时，宿主仍可能处于文件提交或清理阶段。
  return {
    registry,
    port: ports.get,
    requestPermission: projectPermissions(registry),
    drain: () => Promise.allSettled(pending),
  }
}
