/**
 * HTTP API 的派发器。
 *
 * 各域路由按一域一文件拆分，与 `server.ts` 同目录的 `files.ts` / `git.ts` / `runs.ts` /
 * `pairing.ts` / `bus.ts` 组织方式一致；`server.ts` 只负责装配。
 *
 * 顺序有意义：先匹配的处理器优先。当前各域路径前缀互不重叠，因此顺序目前只影响性能、
 * 不影响语义；新增会重叠的路由时，由此处的顺序决定优先级，不要让两个模块各自判定后
 * 以先返回者为准。
 */

import type { ConversationId, ProviderRequestId, RunId } from '@qywork/core'
import { type DeviceFeatures, deviceFeatures, remoteOperation } from '@qywork/core'
import type { Store } from '@qywork/store'
import {
  getRun,
  getWorkspace,
  mostRecentWorkspace,
  requestWithPrevious,
  workspaceOf,
} from '@qywork/store'
import { androidTimelineAvailable } from '@qywork/tools'
import { handleMobileBrowserApi } from '../browser/mobile/api.ts'
import { handleAppearanceApi } from './appearance.ts'
import { handleAttachmentsApi } from './attachments.ts'
import { handleBrowserApi } from './browser.ts'
import { handleCanvasApi } from './canvas.ts'
import { handleClientLogApi } from './client-log.ts'
import { handleCloudApi } from './cloud.ts'
import { handleConfigApi } from './config.ts'
import { handleConversationsApi } from './conversations.ts'
import { handleFontsApi } from './fonts.ts'
import { handleGitApi } from './git.ts'
import { handleHostApi } from './host.ts'
import { handleMcpApi } from './mcp.ts'
import { handleMemoryApi } from './memory.ts'
import { handlePairingApi } from './pairing.ts'
import { handlePanelApi } from './panel.ts'
import { handlePluginsApi } from './plugins.ts'
import { handleProbeApi } from './probe.ts'
import { handlePullApi } from './pull.ts'
import { handleRenderApi } from './render.ts'
import { handleSchedulesApi } from './schedules.ts'
import { handleSquareApi } from './square.ts'
import { handleTeamApi } from './team.ts'
import type { ApiDeps, ApiHandler, ApiRequestDeps } from './types.ts'
import { json } from './types.ts'
import { handleUsageApi } from './usage.ts'
import { handleWorkspaceApi } from './workspace.ts'
import { handleWorkspaceFsApi } from './workspace-fs.ts'

export type { ApiDeps } from './types.ts'
export { json } from './types.ts'

/**
 * 本次请求所指的项目。
 *
 * `?ws=<workspaceId>` 显式指定；只有本机未指定时回退到最近打开的项目。回退供 CLI 与
 * 手动输入的 URL 使用；界面始终显式指定，因为界面同时打开多个项目。
 *
 * 指定的 id 不存在时返回 `null`，由派发器返回 404：静默回退到其他项目，
 * 等于在用户选定 A 的位置上读写 B。
 */
function resolveWorkspace(
  store: Store,
  url: URL,
  remote: boolean,
): { id: string; root: string } | null {
  const id = url.searchParams.get('ws')
  if (remote && (!id || url.searchParams.getAll('ws').length !== 1)) return null
  if (id) {
    const w = getWorkspace(store, id as never, 'listed')
    return w ? { id: w.id, root: w.rootPath } : null
  }
  const recent = mostRecentWorkspace(store)
  return recent ? { id: recent.id, root: recent.rootPath } : null
}

/** 资源编号必须指向请求中的项目，不以当前前台会话决定归属。 */
function belongsToWorkspace(store: Store, path: string, workspaceId: string): boolean {
  const [, domain, id] =
    /^\/api\/(workspaces|conversations|requests|runs)\/([^/]+)/.exec(path) ?? []
  if (!id) return true
  if (domain === 'workspaces') return id === workspaceId
  if (domain === 'runs') return getRun(store, id as RunId)?.workspaceId === workspaceId
  const conversation =
    domain === 'requests'
      ? requestWithPrevious(store, id as ProviderRequestId)?.conversationId
      : (id as ConversationId)
  return !!conversation && workspaceOf(store, conversation)?.id === workspaceId
}

const HANDLERS: ApiHandler[] = [
  handleRenderApi,
  handleWorkspaceApi,
  handleConfigApi,
  handleSquareApi,
  handleProbeApi,
  handlePullApi,
  handleSchedulesApi,
  handleMemoryApi,
  handleMcpApi,
  handleHostApi,
  handleAttachmentsApi,
  handlePluginsApi,
  handleAppearanceApi,
  handleTeamApi,
  handleUsageApi,
  handleConversationsApi,
  handleWorkspaceFsApi,
  handleFontsApi,
  handleCanvasApi,
  handleBrowserApi,
  handlePanelApi,
  handleGitApi,
  handleClientLogApi,
]

/** 按执行端限制宿主操作。广场中的具体操作另按条目类型判定。 */
const HOST_ROUTES: [RegExp, keyof DeviceFeatures][] = [
  [/^\/api\/host(?:\/|$)/, 'shell'],
  [/^\/api\/(?:canvas|skills)\/import$/, 'fullAccess'],
  [/^\/api\/mcp\/import$/, 'fullAccess'],
  [/^\/api\/plugins(?:\/|$)/, 'extensions'],
  [/^\/api\/team\/cli$/, 'cli'],

  [/^\/api\/browser(?:\/|$)/, 'browser'],
  [/^\/api\/render(?:\/|$)/, 'office'],
  [/^\/api\/pets(?:\/|$)/, 'pet'],
  [/^\/api\/square(?:\/|$)/, 'square'],
]

/** 返回 `null` 表示没有任何域处理该路径，交给调用方进行静态托管或返回 404。 */
export async function handleApi(url: URL, req: Request, d: ApiDeps): Promise<Response | null> {
  const path = url.pathname
  // 隔离渲染页只能访问队列任务和系统字体，不解析用户项目或预览文件。
  if (d.renderRequest && !d.remoteClient && d.mobileRenderer) {
    const scoped = { ...d, workspaceRoot: '', workspaceId: '' }
    return path.startsWith('/api/render/')
      ? handleRenderApi(url, req, scoped)
      : handleFontsApi(url, req, scoped)
  }
  const features = deviceFeatures(process.platform)
  const required = HOST_ROUTES.find(([pattern]) => pattern.test(path))
  if (path.startsWith('/api/canvas/export/') && !features.mediaExport) {
    // 已经创建的导出可以在编码器失效后清理，远程连接不能接管本机编码。
    if (
      process.platform !== 'android' ||
      d.remoteClient ||
      !process.env.QYWORK_HOST_SOCKET ||
      (path !== '/api/canvas/export/abort' && !(await androidTimelineAvailable()))
    )
      return json({ error: 'forbidden', message: '当前设备不能导出时间线' }, 403)
  }
  if (
    (required &&
      !features[required[1]] &&
      !(path === '/api/browser/show' && d.mobileBrowser && !d.remoteClient)) ||
    (/^\/api\/mcp(?:\/|$)/.test(path) && !features.mcpHttp && !features.mcpStdio) ||
    (/^\/api\/git(?:\/|$)/.test(path) &&
      !features.git &&
      !(features.gitRead && path === '/api/git/branches' && req.method === 'GET'))
  )
    return json({ error: 'forbidden', message: '当前设备不支持此操作' }, 403)
  if (
    path.startsWith('/api/python/') &&
    (process.platform !== 'android' ||
      d.remoteClient !== false ||
      d.renderRequest ||
      !d.pythonTerminal)
  )
    return json({ error: 'forbidden', message: '请在支持隔离 Python 的本机项目中操作' }, 403)
  if (d.remoteClient && !remoteOperation(path, req.method)) {
    return json({ error: 'forbidden', message: '请在项目所在设备操作' }, 403)
  }
  // 账号、设备目录与外观不依赖当前项目。背景图片等资源直链不附带项目号。
  if (
    path === '/api/preferences' ||
    path === '/api/personalization' ||
    path.startsWith('/api/personalization/')
  ) {
    return handleAppearanceApi(url, req, { ...d, workspaceRoot: '', workspaceId: '' })
  }
  if (
    path === '/api/workspaces' ||
    path.startsWith('/api/cloud/') ||
    path.startsWith('/api/pairing')
  ) {
    const host = { ...d, workspaceRoot: '', workspaceId: '' }
    if (path === '/api/workspaces') return handleWorkspaceApi(url, req, host)
    return path.startsWith('/api/cloud/')
      ? handleCloudApi(url, req, host)
      : handlePairingApi(url, req, host)
  }
  // 首次打开只查询项目元数据。会话、文件和配置读写仍必须指定项目。
  if (
    d.remoteClient &&
    path === '/api/workspace' &&
    req.method === 'GET' &&
    !url.searchParams.has('ws')
  ) {
    return handleWorkspaceApi(url, req, { ...d, workspaceRoot: '', workspaceId: '' })
  }
  const ws = resolveWorkspace(d.store, url, d.remoteClient)
  if (!ws) {
    if (d.remoteClient || url.searchParams.get('ws')) return json({ error: '项目不存在' }, 404)
    if (url.pathname === '/api/workspace') return json(null)
    return json({ error: '尚无项目' }, 404)
  }
  if (d.remoteClient && !belongsToWorkspace(d.store, path, ws.id)) {
    return json({ error: 'not_found', message: '项目中没有此记录' }, 404)
  }
  const rd: ApiRequestDeps = { ...d, workspaceRoot: ws.root, workspaceId: ws.id }
  if (path.startsWith('/api/python/') && d.pythonTerminal) return d.pythonTerminal(url, req, rd)
  if (path === '/api/browser/show')
    return handleMobileBrowserApi(url, req, rd, d.mobileBrowser ?? null)
  if (d.remoteClient && d.remotePages && path.startsWith('/api/browser/')) {
    rd.browserPages = d.remotePages(ws.id, ws.root)
  }
  for (const handle of HANDLERS) {
    const res = await handle(url, req, rd)
    if (res) return res
  }
  return null
}
