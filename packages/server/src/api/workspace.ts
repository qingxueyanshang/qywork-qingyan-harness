/** 项目：本机打开过的项目、添加项目，以及某个项目上安装的扩展。 */

import { mkdir, opendir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { ToolSpec } from '@qywork/agent'
import {
  type ConversationId,
  conversationSummary,
  MEDIA_OUTPUTS,
  TOOL_CATEGORIES,
  type WorkspaceId,
} from '@qywork/core'
import { configDir } from '@qywork/runtime'
import {
  archiveWorkspaceConversations,
  countConversations,
  createConversation,
  getConversation,
  getWorkspace,
  getWorkspaceByPath,
  listConversations,
  listWorkspaces,
  removeWorkspace,
  renameWorkspace,
  setWorkspacePinned,
  upsertWorkspace,
  workspaceOf,
} from '@qywork/store'
import { treeFs } from '@qywork/tools'
import { type ApiHandler, type ApiRequestDeps, json } from './types.ts'

/**
 * 未提供源文件夹时，默认工作区创建在此目录下。
 *
 * 与账本同根（`~/.qywork/`，可由 `QYWORK_HOME` 修改）：二者属于同一类数据，
 * 即本机上 QyWork 自身的数据，卸载时一并移除。放在用户主目录下会多出一个
 * 无法判定能否删除的文件夹。需要打开时使用菜单中的「在资源管理器中打开」。
 */
function defaultWorkspacesRoot(): string {
  return join(configDir(), 'workspaces')
}

/** Windows 文件名中不允许出现的字符。斜杠与 `..` 另行判定。 */
const WINDOWS_RESERVED = '<>:"|?*'

/**
 * 项目名 → 文件夹名。不合法时返回 `null`，由调用方返回 422。
 *
 * 拒绝而不是清洗（CLAUDE.md E）：把 `../../etc` 清洗为 `etc` 时，界面上显示的名称
 * 与实际创建的目录不一致；部分创建后失败比直接拒绝更难排查。
 *
 * 逐字符判定控制字符，不写含控制字符的正则：这种正则要么在源码中放入裸控制字节，
 * 要么需要添加一条 biome-ignore，两者都没有必要。
 */
function folderNameFrom(name: string): string | null {
  if (!name || name === '.' || name === '..') return null
  if (/[/\\]/.test(name) || name.includes('..')) return null
  for (const ch of name) {
    if ((ch.codePointAt(0) ?? 0) < 32 || WINDOWS_RESERVED.includes(ch)) return null
  }
  // Windows 会静默去掉结尾的点与空格，写入磁盘的名称会与用户填写的不一致。
  if (/[. ]$/.test(name)) return null
  return name
}

/** 重名时添加后缀。不复用已有目录：该目录可能是上一个同名项目留下的内容。 */
async function freshDir(root: string, folder: string): Promise<string> {
  await mkdir(root, { recursive: true })
  for (let i = 1; ; i++) {
    const candidate = join(root, i === 1 ? folder : `${folder}-${i}`)
    try {
      await mkdir(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/**
 * 参数清单：只返回名称与是否必填，不下发整份 JSON Schema。
 *
 * MCP 工具的 schema 由第三方 server 决定，大小不受控：整份放入设置页的请求中，
 * 界面不使用这些内容，流量却随已安装的 server 波动。
 */
function paramsOf(schema: Record<string, unknown>): { name: string; required: boolean }[] {
  const props = schema.properties
  if (!props || typeof props !== 'object') return []
  const required = new Set(
    (Array.isArray(schema.required) ? schema.required : []).filter(
      (x): x is string => typeof x === 'string',
    ),
  )
  return Object.keys(props).map((name) => ({ name, required: required.has(name) }))
}

/**
 * 工具清单中的一行。`source` 由调用方给出：它表示工具的来源，规格本身不含这一信息。
 *
 * `permissionEffect` 允许是函数（随参数变化）。不要无参调用它：那会得到一个与实际不符的常量，
 * 因此如实报告「不固定」。
 */
function toolRow(s: Omit<ToolSpec, 'fn'>, source: string) {
  const VARIES = '不固定'
  return {
    name: s.name,
    category: s.category,
    facet: s.facet,
    summary: s.summary,
    permissionEffect: typeof s.permissionEffect === 'function' ? VARIES : s.permissionEffect,
    params: paramsOf(s.parameters),
    source,
  }
}

/** 打开目录但不遍历。目录项存在不代表进程有权读取目录。 */
async function directoryError(path: string): Promise<string | null> {
  if (treeFs.owns(path)) {
    try {
      return (await treeFs.stat(path)).kind === 'dir' ? null : '已授权的文件夹不可用'
    } catch {
      return '文件夹已移走或授权已失效，请在安卓设备重新选择文件夹'
    }
  }
  try {
    const dir = await opendir(path)
    await dir.close()
    return null
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return `目录不存在：${path}`
    if (code === 'ENOTDIR') return `不是目录：${path}`
    if (code === 'EACCES' || code === 'EPERM') return `没有权限访问目录：${path}`
    return `无法打开目录：${path}`
  }
}

/** 由调用方在项目写事务内生成快照，保证切换后至少有一条用户会话。 */
function activate(d: ApiRequestDeps, path: string, name: string) {
  const workspace = upsertWorkspace(d.store, path, name)
  const conversations = listConversations(d.store, workspace.id)
  if (!conversations.length) {
    conversations.push(
      createConversation(d.store, {
        workspaceId: workspace.id,
        provider: d.config.active?.provider ?? '',
        model: d.config.active?.model ?? '',
        mode: d.config.mode ?? 'auto',
      }),
    )
  }
  return {
    workspace: treeFs.owns(path) ? { ...workspace, rootPath: '' } : workspace,
    conversations: conversations.map(conversationSummary),
    seq: d.bus.currentSeq,
  }
}

/** 系统查询可能比页面等待时间长。同一授权的登记、取消和移除按接收顺序处理。 */
const grants = new Map<string, Promise<Response>>()
async function withGrant(path: string, action: () => Promise<Response>): Promise<Response> {
  const previous = grants.get(path) ?? Promise.resolve()
  const next = previous.then(action, action)
  grants.set(path, next)
  try {
    return await next
  } finally {
    if (grants.get(path) === next) grants.delete(path)
  }
}

/** 文件系统检查不占用写锁。提交时重新核对项目和运行状态，不能恢复并发移除的项目。 */
async function removeProject(d: ApiRequestDeps, id: WorkspaceId) {
  const projects = listWorkspaces(d.store, 'recent')
  const project = projects.find((w) => w.id === id)
  if (!project) return json({ error: '项目不存在' }, 404)
  const candidates = projects.filter((w) => w.id !== id)
  const available = new Set<WorkspaceId>()
  await Promise.all(
    candidates.map(async (w) => {
      if (!(await directoryError(w.rootPath))) available.add(w.id)
    }),
  )
  const response = d.store.tx(() => {
    const listed = listWorkspaces(d.store, 'recent')
    const removing = listed.find((w) => w.id === id)
    if (!removing) return json({ error: '项目不存在' }, 404)
    const next = listed.find((w) => available.has(w.id))
    if (!next) return json({ error: '请先添加其他可用项目再移除' }, 409)
    const busy = [...d.runs.busyConversations(), ...d.commands.busyConversations()]
    if (
      d.canvas.runs.busyIn(id) ||
      d.canvas.exports.busyIn(removing.rootPath) ||
      busy.some((cv) => workspaceOf(d.store, cv)?.id === id)
    ) {
      return json({ error: '项目有运行中的任务，请先停止或等待完成' }, 409)
    }
    removeWorkspace(d.store, id)
    return json({
      ok: true,
      next: id === d.workspaceId ? activate(d, next.rootPath, next.name) : null,
    })
  })
  if (response.ok) {
    d.watchGit()
    if (treeFs.owns(project.rootPath)) {
      try {
        await treeFs.release(project.rootPath)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code !== 'EACCES' && code !== 'ENOENT') {
          return json(
            { error: '项目已移除，但未能释放系统授权，请在安卓设置中检查文件夹权限' },
            503,
          )
        }
      }
    }
  }
  return response
}

export const handleWorkspaceApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === '/api/workspaces') {
    // 忙态覆盖整个设备。这里只定位用户会话所属的可见项目，详情和历史仍须在对应项目中读取。
    if (req.method === 'GET' && url.searchParams.has('conversation')) {
      const id = url.searchParams.get('conversation') as ConversationId
      const c = getConversation(d.store, id)
      const listed =
        c && !c.parentConversationId && !c.source && getWorkspace(d.store, c.workspaceId, 'listed')
      return json({ workspaceId: listed ? listed.id : null })
    }
    // 只释放在本机取消选择的授权。重复选择已登记的文件夹时，不改变项目现有的系统权限。
    if (req.method === 'DELETE') {
      if (d.remoteClient || process.platform !== 'android')
        return json({ error: '请在安卓本机取消选择' }, 403)
      const input = (await req.json().catch(() => null)) as { treeId?: unknown } | null
      if (typeof input?.treeId !== 'string' || Object.keys(input).length !== 1)
        return json({ error: '文件夹参数无效' }, 422)
      try {
        const path = treeFs.root(input.treeId)
        return await withGrant(path, async () => {
          if (!listWorkspaces(d.store).some((w) => w.rootPath === path)) await treeFs.release(path)
          return json({ ok: true })
        })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EINVAL')
          return json({ error: '文件夹标识无效' }, 422)
        return json({ error: '未能释放文件夹授权' }, 503)
      }
    }
    /*
     * 添加项目。
     *
     * 同一路径既用于新增也用于切换：`upsertWorkspace` 在项目已存在时更新
     * `last_opened_at`，不存在时插入一行。为切换另设一个端点等于两条路径写同一个
     * 字段，而该字段正是分支监听与缺省 `?ws=` 的判据。
     *
     * 选择已登记项目时只接受仍在列表内的 id。用户主动添加项目时有三种入参：
     *
     * - **提供 `treeId`**：仅限安卓本机。目录身份和读写授权均由系统选择器确定。
     *
     * - **提供 `path`**：只接受本机已存在的目录（CLAUDE.md E）。此处不做
     *   `git clone <URL>`：那等于从网络获取一段代码并在下次加载时运行。
     *   未提供 `name` 时取目录名。
     * - **只提供 `name`**：在 `~/.qywork/workspaces/<name>/` 下创建新目录。
     *   重名时添加后缀，不复用已有目录。
     *
     * 路径已在账本中时复用该行（`root_path` 是 UNIQUE），
     * `upsertWorkspace` 同时清除 `removed_at`：移除过的项目重新添加后，
     * 其会话随之恢复。会话关联的是 id，不是路径。
     *
     * 项目与首个会话在同一个事务中写入。响应同时返回当前会话列表，调用方无需在
     * upsert 之后再发一次列表请求，并为新项目另开一次写事务。
     */
    if (req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as {
        id?: WorkspaceId
        path?: string
        treeId?: string
        name?: string
      }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return json({ error: '项目参数无效' }, 422)
      if ('treeId' in body) {
        if (d.remoteClient || process.platform !== 'android')
          return json({ error: '请在安卓本机选择文件夹' }, 403)
        if (
          typeof body.treeId !== 'string' ||
          ('name' in body && typeof body.name !== 'string') ||
          Object.keys(body).some((k) => k !== 'treeId' && k !== 'name')
        )
          return json({ error: '文件夹参数无效' }, 422)
        let path: string
        try {
          path = treeFs.root(body.treeId)
        } catch {
          return json({ error: '文件夹标识无效' }, 422)
        }
        return withGrant(path, async () => {
          let label: string
          try {
            const entry = await treeFs.stat(path)
            if (entry.kind !== 'dir') return json({ error: '请选择文件夹' }, 422)
            label = entry.name
            // 仅供会话临时目录和项目配置使用。工作文件不导入此处。
            await mkdir(path, { recursive: true, mode: 0o700 })
          } catch {
            return json({ error: '文件夹不可用，请重新选择并授予读写权限' }, 403)
          }
          // 重新授权时选择器自动填入目录名，不能覆盖已有的项目显示名。
          const input = body.name?.trim()
          const name =
            input && input !== label ? input : getWorkspaceByPath(d.store, path)?.name || label
          const result = d.store.tx(() => activate(d, path, name))
          d.watchGit()
          return json(result)
        })
      }
      if (d.remoteClient || process.platform === 'android') {
        if ('path' in body) return json({ error: '不能指定项目路径' }, 403)
        if (Object.keys(body).length !== 1 || (!('id' in body) && !('name' in body))) {
          return json({ error: '请选择已有项目或指定新项目名称' }, 422)
        }
      }
      if (
        ('id' in body && (typeof body.id !== 'string' || !body.id)) ||
        ('name' in body && typeof body.name !== 'string') ||
        ('path' in body && typeof body.path !== 'string')
      ) {
        return json({ error: '项目参数无效' }, 422)
      }
      const rawPath = body.path?.trim()
      const rawName = body.name?.trim()
      const id = body.id
      if (id || rawPath) {
        const path = id ? getWorkspace(d.store, id, 'listed')?.rootPath : resolve(rawPath!)
        if (!path) return json({ error: '项目已移除' }, 404)
        const error = await directoryError(path)
        if (error) return json({ error }, 422)
        const result = d.store.tx(() => {
          const known = id ? getWorkspace(d.store, id, 'listed') : getWorkspaceByPath(d.store, path)
          if (id && !known) return null
          return activate(d, path, rawName || known?.name || basename(path) || path)
        })
        if (!result) return json({ error: '项目已移除' }, 404)
        d.watchGit()
        return json(result)
      }

      if (!rawName) return json({ error: '需提供 path 或 name' }, 422)
      const folder = folderNameFrom(rawName)
      if (!folder) {
        return json({ error: `该名称不能用作文件夹名：${rawName}` }, 422)
      }
      const root = defaultWorkspacesRoot()
      const path = await freshDir(root, folder)
      const result = d.store.tx(() => activate(d, path, rawName))
      d.watchGit()
      return json(result)
    }
    /*
     * 每个项目附带会话数：项目卡片上需要显示。
     */
    return json({
      workspaces: await Promise.all(
        listWorkspaces(d.store).map(async (w) => {
          const unavailable = Boolean(await directoryError(w.rootPath))
          if (d.remoteClient) {
            const { id, name, pinnedAt, createdAt } = w
            return { id, name, pinnedAt, createdAt, unavailable }
          }
          return {
            ...w,
            rootPath: treeFs.owns(w.rootPath) ? '' : w.rootPath,
            conversations: countConversations(d.store, w.id),
            unavailable,
          }
        }),
      ),
    })
  }

  /*
   * 把项目从列表中移除。不删除任何数据，见 `removeWorkspace`：
   * 它只设置 `removed_at` 标记，会话、消息、run 均不改动，重新添加同一路径即可恢复。
   *
   * 路径中的 id 直接作为 SQL 参数，不拼接路径也不拼接 SQL；未查到时返回 404 而不是静默成功。
   */
  const one = /^\/api\/workspaces\/([^/]+)$/.exec(p)
  if (one && req.method === 'DELETE') {
    const id = decodeURIComponent(one[1] as string) as WorkspaceId
    const path = getWorkspace(d.store, id, 'listed')?.rootPath
    if (path && treeFs.owns(path)) return withGrant(path, () => removeProject(d, id))
    return removeProject(d, id)
  }

  /*
   * 按项目编号修改显示名或置顶状态。显示名不参与路径解析，不更改原文件夹。
   *
   * 使用 PATCH 而不是两个 POST（`/pin` + `/unpin`）：修改的是同一行上的同一个字段，
   * 两条路径写同一个字段即形成两本账。目标状态由 body 给出，而不是翻转当前状态：
   * 并发时翻转会得到错误的方向，且客户端无法安全重试。
   */
  if (one && req.method === 'PATCH') {
    const id = decodeURIComponent(one[1] as string) as WorkspaceId
    const body = (await req.json().catch(() => null)) as { pinned?: unknown; name?: unknown } | null
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1)
      return json({ error: '请指定项目名称或置顶状态' }, 422)
    if ('name' in body) {
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name || [...name].some((ch) => (ch.codePointAt(0) ?? 0) < 32))
        return json({ error: '项目名称不能为空或包含控制字符' }, 422)
      if (!renameWorkspace(d.store, id, name)) return json({ error: '项目不存在' }, 404)
      return json({ ok: true, name })
    }
    if (typeof body.pinned !== 'boolean') return json({ error: '缺少 pinned（布尔）' }, 422)
    if (!setWorkspacePinned(d.store, id, body.pinned)) {
      return json({ error: '项目不存在，或已处于该状态' }, 404)
    }
    return json({ ok: true })
  }

  /*
   * 归档该项目当前的全部会话。
   *
   * 不删除数据：只从会话列表中移除，此后新建的会话照常显示（见
   * `archiveWorkspaceConversations`）。返回归档条数而不是 `{ok:true}`：
   * 界面需要显示归档了 N 条，「0 条」与「成功」在界面上必须能够区分。
   */
  const archive = /^\/api\/workspaces\/([^/]+)\/archive$/.exec(p)
  if (archive && req.method === 'POST') {
    const id = decodeURIComponent(archive[1] as string)
    const conversationIds = archiveWorkspaceConversations(d.store, id as WorkspaceId)
    if (conversationIds.length)
      d.bus.publish({ type: 'conversation.archived', workspaceId: id, conversationIds })
    return json({ archived: conversationIds.length })
  }

  // 本次请求所指的项目（`?ws=` 的解析结果，见 api/index.ts）。
  // 统一使用账本中的显示名，刷新、重启或从其他设备打开时均不以目录名覆盖。
  if (p === '/api/workspace') {
    const explicit = url.searchParams.has('ws')
    for (const w of listWorkspaces(d.store, 'recent')) {
      if (explicit && w.id !== d.workspaceId) continue
      if (await directoryError(w.rootPath)) continue
      if (!getWorkspace(d.store, w.id, 'listed')) continue
      if (treeFs.owns(w.rootPath) || (d.remoteClient && !explicit))
        return json({ id: w.id, root: '', name: w.name })
      return json({ id: w.id, root: w.rootPath, name: w.name })
    }
    return explicit ? json({ error: '项目目录不可用' }, 404) : json(null)
  }

  /*
   * 本 agent 的能力清单：全部工具每行一条，附底层名、参数与权限。
   *
   * 本接口是分类维度（`ToolCategory`）的消费者。缺少它时该维度即为 C1 第 1 款所述的
   * 未接通链路：注册时校验、schema 中声明，但没有任何读取方。
   *
   * 三个来源，以 `source` 区分：内置工具取自注册表（无额外开销，即真源本身）；
   * 插件与 MCP 的工具均取自 `toolSpecs`：加载扩展时已连接全部插件进程与 server，
   * 这两份清单是该次连接的产物，列出它们没有额外开销。取的是注册成功的工具，
   * 而不是清单中声明的工具：本页回答当前能调用哪些工具，已安装但无法启动的不计入。
   *
   * 归属按注册名前缀反查，前缀必须由 `pluginToolPrefix` / `toolNamePrefix` 生成：
   * 注册名经过规范化（`my.server` → `mcp__my_server__x`），按原名拼接无法匹配任何工具。
   *
   * 扩展使用引用计数，与 release 配对：直接调用 `loadExtensions` 会为每次请求启动一批新的
   * 插件与 MCP 子进程且无人关闭。异常路径同样需要 release，因此使用 try/finally。
   */
  if (p === '/api/tools') {
    const { ToolRegistry } = await import('@qywork/agent')
    const { androidTimelineAvailable, registerToolCatalog } = await import('@qywork/tools')
    const { acquireExtensions, releaseExtensions, pluginToolPrefix, toolNamePrefix } = await import(
      '@qywork/runtime'
    )

    const registry = new ToolRegistry()
    // 设置页列出各通道的完整工具目录；会话实际可用的工具仍由端口与配置决定。
    registerToolCatalog(registry, MEDIA_OUTPUTS, {
      python: d.remoteClient === false && !d.renderRequest && !!d.pythonTerminal,
      browser: !d.remoteClient && d.mobileBrowser?.capability().connected === true,
      render:
        !d.remoteClient && d.config.officeEnabled !== false && !!(await d.mobileRenderer?.port()),
      timeline:
        !d.remoteClient && process.platform === 'android' && (await androidTimelineAvailable()),
    })
    const rows = registry.list().map((s) => toolRow(s, 'builtin'))

    const ext = await acquireExtensions(d.workspaceRoot)
    try {
      for (const plugin of ext.plugins.plugins) {
        const prefix = pluginToolPrefix(plugin.manifest.id)
        for (const spec of ext.plugins.toolSpecs) {
          if (spec.name.startsWith(prefix)) rows.push(toolRow(spec, `plugin:${plugin.manifest.id}`))
        }
      }
      for (const server of ext.mcp.servers) {
        const prefix = toolNamePrefix(server.name)
        for (const spec of ext.mcp.toolSpecs) {
          if (spec.name.startsWith(prefix)) rows.push(toolRow(spec, `mcp:${server.name}`))
        }
      }

      // 确定性排序：类目按枚举顺序，其后按功能方向与用途字典序。
      rows.sort(
        (a, b) =>
          TOOL_CATEGORIES.indexOf(a.category) - TOOL_CATEGORIES.indexOf(b.category) ||
          a.facet.localeCompare(b.facet, 'zh') ||
          a.summary.localeCompare(b.summary, 'zh'),
      )
      return json({ tools: rows })
    } finally {
      await releaseExtensions(ext)
    }
  }

  return null
}
