/**
 * 内置浏览器的界面投影。
 *
 * 宿主是唯一权威：存活页面、真实地址、页面标题与控制归属都由 `browser:tabs`
 * 事件推送，此处只保存一份镜像。前端不生成 tabId、不修改地址：在前端写入两者会形成
 * 第二份记录，而 AI 操作的是宿主中的那一份。
 *
 * 页签条由 `syncBrowserTabs` 按镜像同步，每个页面按自身的 `workspaceId` 归入对应
 * 工作区的条目，因此整页刷新后各工作区的原生页面仍显示在各自的页签条上。
 *
 * 桌面外壳以外的客户端无法读取宿主的推送：镜像取自服务端的 `browser.tabs` 事件（`projectRemoteTabs`），
 * 新建、关闭与导航经 `/api/browser/pages` 交给宿主，页面经查看连接显示（`RemoteBrowserPanel`）。
 */

import type { BrowserCapability, BrowserTabView } from '@qywork/core'
import { type Accessor, createMemo, createRoot, createSignal } from 'solid-js'
import {
  activateBrowserPage,
  BLANK_PAGE,
  closeBrowserPage,
  listBrowserTabs,
  type NativeTab,
  onBrowserTabs,
  openBrowserPage,
  parkBrowserView,
} from '../browser.ts'
import { isLocalExecution } from '../devices/features.ts'
import { nativeProject } from '../devices/native.ts'
import { androidHost } from '../devices/target.ts'
import { localHtmlUrl } from '../links.ts'
import { client } from './client.ts'
import { targetFeatures } from './devices.ts'
import { setState, state } from './state.ts'
import {
  adoptBrowserTab,
  holdPanelTab,
  openPreviewTab,
  panelTabs,
  restoredBrowserTab,
  showPanelTab,
  syncBrowserTabs,
  workspace,
} from './ui.ts'

type Presentation = NonNullable<BrowserCapability['presentation']>

const [tabs, setTabs] = createSignal<readonly NativeTab[]>([])

/** 宿主当前打开的页面。 */
export const browserTabs = tabs

/** 指定页面的当前状态。无法识别的 id 返回 `undefined`。 */
export function browserTab(tabId: string): NativeTab | undefined {
  return tabs().find((t) => t.tabId === tabId)
}

/**
 * 当前客户端是否可以使用内置浏览器（手动浏览）：服务端报告宿主已连接。桌面外壳经外壳调用宿主，
 * 安卓本机在原生浏览器打开，远程客户端经服务端查看。宿主未连接时不把 iframe 当作内置浏览器。
 */
export function browserReady(): boolean {
  return (
    targetFeatures().browser &&
    state.capabilities?.browser.connected === true &&
    (!localMobileBrowser() || Boolean(workspace()?.id && state.activeConversation))
  )
}

/** 仅安卓自身的项目使用本机原生任务页。手机访问电脑项目仍显示执行设备的远程画面。 */
export function localMobileBrowser(): boolean {
  return androidHost && isLocalExecution()
}

/** 不传 tabId 时显示该会话的浏览器，指定时接管原页。页签与登录资料只在原生宿主管理。 */
export async function showMobileBrowser(tabId?: string, url?: string): Promise<void> {
  const conversationId = state.activeConversation
  const ws = workspace()?.id
  if (!localMobileBrowser() || !browserReady() || !conversationId || !ws)
    throw new Error('本机浏览器不可用')
  await client.api(`/api/browser/show?ws=${encodeURIComponent(ws)}`, {
    method: 'POST',
    body: JSON.stringify({
      conversationId,
      ...(tabId !== undefined ? { tabId } : {}),
      ...(url !== undefined ? { url } : {}),
    }),
  })
}

/**
 * 页面嵌在面板中（`embedded`）还是位于浏览器自身的窗口中（`window`）。只由宿主在握手能力中报告，
 * 不按 UA 或平台推断；宿主首次连接之前为 `null`。
 *
 * 宿主断开后沿用上一次的值：它由外壳的构建目标决定，同一次加载中不会改变。不要改为
 * 断开时重置为 `null`，否则宿主重连期间嵌在面板中的页面会被收起。
 */
export const browserPresentation: Accessor<Presentation | null> = createRoot(() =>
  createMemo<Presentation | null>((last) => state.capabilities?.browser.presentation ?? last, null),
)

/**
 * 宿主已连接但没有可用浏览器时的原因，其余情况为 `null`。设置页的状态行与打开页面失败的提示
 * 使用同一文案。
 */
export function browserUnavailableText(): string | null {
  switch (state.capabilities?.browser.unavailable) {
    case 'not_found':
      return '未找到 Chrome、Edge 或 Chromium'
    case 'exited':
      return '浏览器已退出'
    case 'in_use':
      return '内置浏览器配置目录已被占用'
    default:
      return null
  }
}

/**
 * 页签文字：网页标题；标题尚未取得时使用主机名，空标签页使用「新标签页」。
 * 标题随页面变化，× 的位置由页签的固定宽度保证（`.tab-name.fixed`），不要改为不定宽。
 */
function labelOf(tab: NativeTab): string {
  const title = tab.title.trim()
  if (title && title !== BLANK_PAGE) return title
  try {
    return new URL(tab.url).host || '新标签页'
  } catch {
    return '新标签页'
  }
}

/** 指定页面的页签名，会话流中引用该页面时使用同一名称。无法识别的 id 返回 `undefined`。 */
export function browserTabLabel(tabId: string): string | undefined {
  return panelTabs().find((t) => t.kind === 'browser' && t.id === tabId)?.title
}

/**
 * 隐藏页（文件页的 HTML 预览等）留在镜像中供其打开者读取缩放比例，不进入页签条，也不随页签关闭。
 * `close` 为关闭页签时关闭页面的方式：桌面外壳调用宿主，其他客户端经服务端。
 */
function project(list: NativeTab[], close: (tabId: string) => Promise<unknown>): void {
  setTabs(list)
  const shown = list.filter((t) => !t.hidden)
  syncBrowserTabs(
    shown.map((t) => ({
      id: t.tabId,
      title: labelOf(t),
      url: t.url,
      workspaceId: t.workspaceId,
      ...(t.conversationId ? { conversationId: t.conversationId } : {}),
      createdSeq: t.createdSeq,
      ...(t.openerTabId ? { opener: t.openerTabId } : {}),
    })),
  )
  // 关闭页签时一并关闭原生页面。宿主中已不存在的页面在 `syncBrowserTabs` 中
  // 已先移除登记，不会执行到此处。
  for (const t of shown) holdPanelTab(t.tabId, () => void close(t.tabId).catch(() => {}))
}

/** 经服务端关闭页面（桌面外壳以外的客户端）。 */
export function closeRemotePage(tabId: string): Promise<unknown> {
  return client.api(`/api/browser/pages?tabId=${encodeURIComponent(tabId)}`, { method: 'DELETE' })
}

/** 经服务端导航（桌面外壳以外的客户端）。失败时以宿主的说明拒绝（如地址无法解析）。 */
export function navigateRemotePage(
  tabId: string,
  action: 'goto' | 'back' | 'forward' | 'reload',
  url?: string,
): Promise<unknown> {
  return client.api('/api/browser/pages/navigate', {
    method: 'POST',
    body: JSON.stringify({ tabId, action, ...(url ? { url } : {}) }),
  })
}

/** 新建后待切换到的页：服务端的清单可能先于新建的响应到达，也可能在其后到达，两处都检查。 */
const showWhenListed = new Map<string, { workspaceId: string; conversationId: string | null }>()

/**
 * 服务端推送的页签清单（`browser.tabs`）仅用于远程查看。桌面本机读取外壳推送，手机本机由原生窗口管理。
 * 清单不带创建序号、缩放与历史，按清单顺序编号，其余取默认值；远程查看的界面不使用它们。
 */
export function projectRemoteTabs(list: readonly BrowserTabView[]): void {
  if (nativeProject() || localMobileBrowser()) return
  project(
    list.map((t, i) => ({
      ...t,
      createdSeq: i + 1,
      zoom: 1,
      canGoBack: true,
      canGoForward: true,
      openerTabId: null,
      hidden: false,
    })),
    closeRemotePage,
  )
  for (const tab of list) {
    const pending = showWhenListed.get(tab.tabId)
    if (!pending) continue
    showWhenListed.delete(tab.tabId)
    showPanelTab(pending.workspaceId, tab.tabId, pending.conversationId)
  }
}

/** 经服务端在当前工作区新建页面。`hidden` 的页不列入页签条（文件页的 HTML 预览）。 */
export function createRemotePage(url: string | undefined, hidden = false): Promise<BrowserTabView> {
  const conversationId = state.activeConversation
  return client.api<BrowserTabView>('/api/browser/pages', {
    method: 'POST',
    body: JSON.stringify({
      ...(url ? { url } : {}),
      ...(hidden ? { hidden } : {}),
      ...(conversationId ? { conversationId } : {}),
    }),
  })
}

/**
 * 新建页面并切换到该页面。不提供地址时为空标签页，地址由用户在地址栏中输入。
 *
 * 页签按宿主推送的清单建立，不在此处先建立再等待宿主确认：先建立的页签
 * 会带有前端生成的 id。
 *
 * 归属在第一次 await 之前读取：请求期间用户可能切换工作区，之后读取的当前工作区已不同，
 * 按它写入会把页面记入其他工作区的条目。响应也不合并进镜像，而是按宿主的存活清单对账：
 * 单页回执只表示页面曾被创建，用户在此期间关闭它时，合并回执会恢复一个已不存在的 tabId。
 */
export async function openBrowserTab(url?: string): Promise<void> {
  // 没有当前工作区时页面没有归属，宿主也会拒绝。
  const workspaceId = workspace()?.id
  const conversationId = state.activeConversation
  if (!workspaceId) return
  if (localMobileBrowser()) return showMobileBrowser(undefined, url)
  if (!nativeProject()) {
    const tab = await createRemotePage(url)
    if (tabs().some((t) => t.tabId === tab.tabId))
      showPanelTab(workspaceId, tab.tabId, conversationId)
    else showWhenListed.set(tab.tabId, { workspaceId, conversationId })
    return
  }
  const tab = await openBrowserPage(url, workspaceId, conversationId)
  const list = await listBrowserTabs()
  project(list, closeBrowserPage)
  if (list.some((t) => t.tabId === tab.tabId && t.workspaceId === workspaceId)) {
    showPanelTab(workspaceId, tab.tabId, conversationId)
  }
}

/**
 * 加载应用启动时恢复的页：按记录的地址在该页所属的工作区新建页面，原位换为宿主的页（`adoptBrowserTab`）。
 * 只在该页显示时调用，未显示的页不在后台新建页面。
 *
 * 工作区由调用方在请求之前给出，理由同 `openBrowserTab`。新建期间该页被关闭时关闭新建的页面：
 * 用户关闭的是这一页，保留时该页面作为另一页留在页签条上。
 */
export async function loadRestoredTab(workspaceId: string, id: string): Promise<void> {
  const entry = restoredBrowserTab(workspaceId, id)
  if (!entry) return
  const tab = await openBrowserPage(entry.url, workspaceId, entry.conversationId)
  if (!adoptBrowserTab(workspaceId, id, tab.tabId)) {
    void closeBrowserPage(tab.tabId).catch(() => {})
    return
  }
  project(await listBrowserTabs(), closeBrowserPage)
}

/**
 * 比较用的地址：统一解析后解码。宿主上报的地址与界面生成的地址对同一字符的转义可能不同，
 * 例如一方转义中文与空格而另一方不转义。无法解析时按原文比较。
 */
function comparableUrl(url: string): string {
  try {
    return decodeURI(new URL(url).href)
  } catch {
    return url
  }
}

/**
 * 在右侧面板中打开正文中的链接。
 *
 * 桌面外壳中本地 HTML 与 HTTP 链接都交给内置浏览器，页面嵌在面板中还是位于独立窗口中由宿主决定；
 * 其他客户端在宿主已连接时同样交给内置浏览器（远程查看），否则 HTTP 链接使用网页预览。宿主不可用或打开页面失败时
 * 投递已有的错误通知，不把 file URL 交给远端 iframe。
 *
 * 当前会话已有页显示该地址时切换到该页，不新建第二页（同 `openPreviewTab`）。页面位于独立窗口中时
 * 一并把该页所在的窗口置于前台：只切换页签时，浏览器窗口没有任何变化。应用启动时恢复、尚未加载的页
 * 不在宿主中，按其记录的地址比较，切换到该页后由该页自行加载。
 */
export function openLinkInPanel(url: string): void {
  const ws = workspace()
  const local = localHtmlUrl(url, ws?.root ?? '/')
  const failed = (message: string) => setState('notice', { reason: 'preview_failed', message })
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  if (nativeProject()) {
    if (!ws) {
      failed('请先打开工作区。')
      return
    }
    if (!browserReady()) {
      const reason = browserUnavailableText()
      failed(reason ? `${reason}。` : '内置浏览器尚未连接，请稍后重试。')
      return
    }
  }
  if (ws && browserReady()) {
    if (localMobileBrowser() && local) {
      failed('本机浏览器不支持打开本地文件。')
      return
    }
    const target = local ?? url
    const address = comparableUrl(target)
    const open = panelTabs().find((t) => t.kind === 'browser' && comparableUrl(t.url) === address)
    if (open?.kind === 'browser') {
      showPanelTab(ws.id, open.id)
      if (nativeProject() && open.live && browserPresentation() === 'window') {
        void activateBrowserPage(open.id).catch((error: unknown) => {
          failed(`无法显示窗口：${errorText(error)}`)
        })
      }
      return
    }
    void openBrowserTab(target).catch((error: unknown) => {
      failed(`无法打开预览：${errorText(error)}`)
    })
    return
  }
  if (local) {
    failed('本地网页预览需要桌面端。')
    return
  }
  openPreviewTab(url)
}

/**
 * 模块初始化时与宿主对账一次，之后按事件更新。
 *
 * 先将所有子视图移出可视区。原生子视图是窗口的子 HWND，不受 DOM / Solid 生命周期
 * 管理：页面被硬刷新（dev 协调重载、整页 reload）时，上一个页面的 `onCleanup` 不会执行，
 * 已放置的子视图停留在旧矩形上并覆盖对话区域，而刷新后面板处于收起状态（`sidePanel` 不持久化），
 * 没有任何 `BrowserPanel` 挂载来收起它。因此初始化时无条件 park 一次，之后由 `BrowserPanel`
 * 挂载时按需放置。`parkBrowserView()` 不带 tabId，按宿主的存活页面全部收起，不依赖前端当前
 * 识别的页面数。
 *
 * 不要把这次 park 移到取得 `browserPresentation` 之后：显示位置要等宿主连接服务端后才能取得，
 * sidecar 重启后宿主按重连间隔重连（sidecar 停止 1.5 s 时，实测在其恢复 1.3 s 后才连接），
 * 页面先刷新时，这段时间内子视图持续覆盖对话区域。页面位于独立窗口中的宿主将「全部收起」视为已满足，
 * 此处无需区分。
 *
 * 放在模块顶层，不放在某个组件的 `onMount` 中：镜像随本模块建立，
 * 对账与它位于同一处，不引入执行顺序问题（与 `ui.ts` 中补充终端页签的逻辑相同）。
 */
export function initBrowserProjection(): void {
  if (!nativeProject()) return
  parkBrowserView()
  void onBrowserTabs((list) => project(list, closeBrowserPage)).catch(() => {})
  void listBrowserTabs()
    .then((list) => project(list, closeBrowserPage))
    .catch(() => {})
}

initBrowserProjection()
