import {
  createEffect,
  createMemo,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from 'solid-js'
import { AppPet } from './components/appearance/AppPet.tsx'
import { activePet } from './components/appearance/active-pet.ts'
import { PersonalBackdrop } from './components/appearance/PersonalBackdrop.tsx'
import { Composer } from './components/Composer.tsx'
import { Sidebar } from './components/Sidebar.tsx'
import { SquareNotices } from './components/square/SquareNotices.tsx'
import { Tooltip } from './components/Tooltip.tsx'
import { Transcript } from './components/Transcript.tsx'
import { closeOnBack } from './lib/back-stack.ts'
import { ApiError } from './lib/client.ts'
import {
  androidActionTarget,
  createAndroidActions,
  watchAndroidInteraction,
} from './lib/devices/android-actions.ts'
import { absoluteFilePath, fileLinkTarget, localHtmlUrl } from './lib/links.ts'
import { appUpdate, observeAppUpdate } from './lib/store/app-update.ts'

// 懒加载：该模块包含 CodeMirror 核心，约 300 kB。
// 只使用聊天功能的用户不应为文件预览承担首屏加载成本。
const SidePanel = lazy(() => import('./components/SidePanel.tsx'))

// 设置弹窗仅在打开设置时下载。其中多数类目另行懒加载，见 SettingsDialog 中的说明。
const SettingsDialog = lazy(() =>
  import('./components/settings/SettingsDialog.tsx').then((m) => ({ default: m.SettingsDialog })),
)
// 账号弹窗同样仅在打开时下载。
const AccountDialog = lazy(() => import('./components/account/AccountDialog.tsx'))
const SquareDialog = lazy(() => import('./components/square/SquareDialog.tsx'))
const CanvasPicker = lazy(() =>
  import('./components/canvas/CanvasPicker.tsx').then((m) => ({ default: m.CanvasPicker })),
)
const ReleaseNotesDialog = lazy(() => import('./components/ReleaseNotesDialog.tsx'))
const AnnouncementsDialog = lazy(() => import('./components/AnnouncementsDialog.tsx'))

import {
  IconCheck,
  IconDownload,
  IconMenu,
  IconPanel,
  IconPhone,
  IconSpinner,
} from './components/Icons.tsx'
import { LoginGate } from './components/LoginGate.tsx'
import { WindowControls } from './components/WindowControls.tsx'
import {
  announcementsOpen,
  loadAnnouncements,
  popupUnreadAnnouncements,
} from './lib/store/announcements.ts'
import { screenReady } from './lib/store/appearance/preferences.ts'
import { observeClientErrors, report } from './lib/store/client-log.ts'
import { cloudState, refreshCloudState } from './lib/store/cloud.ts'
import {
  awaitingDevice,
  connectWorkspace,
  hasLocalHost,
  isRemoteWorkspace,
  watchDevices,
} from './lib/store/devices.ts'
import {
  accountOpen,
  canvasPickerOpen,
  client,
  closePanel,
  closeSettings,
  composerSeed,
  exportActiveConversation,
  holdOverlay,
  inAppPet,
  isDesktopShell,
  narrowScreen,
  observeModelCatalog,
  observePersonalization,
  observePet,
  observePetWindow,
  observePreferences,
  openFileInPanel,
  openFileTab,
  openLinkInPanel,
  PANEL_MIN,
  panelMaximized,
  panelWidth,
  petPrefs,
  restoreWorkspaceSession,
  setAccountOpen,
  setCanvasPickerOpen,
  setState,
  settingsPage,
  sidebarCollapsed,
  sidePanel,
  state,
  togglePanel,
  toggleSidebar,
  view,
  watchViewing,
  workspace,
} from './lib/store/index.ts'
import { releaseNotesShown, showReleaseNotesOnce } from './lib/store/release-notes.ts'
import { setSquareOpen, squareAvailable, squareOpen } from './lib/store/square.ts'

/**
 * 正文中的链接在右侧面板打开：有内置浏览器时打开真实网页，否则打开网页预览；
 * 当前工作区的文件在文件页中定位，其他已登记工作区的文件在独立预览页签中打开。
 *
 * **注册在根节点上，不在每个渲染位置分别绑定**：应用中的 `<a>` 全部由 markdown 渲染产出
 * （模型正文、配置提醒），没有手写的锚点。
 *
 * 桌面外壳中 `target="_blank"` 不产生任何效果：WebView 不支持打开新窗口。
 * 本地 HTML 链接按工作区解析后交给同一个浏览器入口。
 *
 * **网页预览无法保证嵌入外部站点**：`X-Frame-Options` / `frame-ancestors`
 * 拒绝时该页显示空白，而跨源 iframe 的加载结果无法读取，本侧无法判断是否被拒。
 * 内置浏览器不受此限，它是真实的浏览器页。
 */
export function openLink(e: MouseEvent): void {
  const link = (e.target as Element).closest('a')
  const href = link?.getAttribute('href') ?? ''
  if (!link || e.defaultPrevented) return
  const file = fileLinkTarget(href, workspace()?.root ?? '')
  if (file && !absoluteFilePath(file.path)) {
    e.preventDefault()
    openFileInPanel(file.path, file.kind)
    return
  }
  if (/^https?:\/\//i.test(href) || localHtmlUrl(href, '/')) {
    e.preventDefault()
    openLinkInPanel(href)
    return
  }
  if (file) {
    e.preventDefault()
    openFileTab(file.path)
  }
}

/** 完成状态的停留时长。短于此值时图标切换难以察觉，过长则会延续到下一次点击。 */
const COPY_DONE_MS = 1200
const RESTORE_NOTICE_MS = 5_000

/**
 * 代码块右上角的复制按钮。
 *
 * 注册在根节点上，理由同 openLink：按钮由 markdown 渲染产出，正文与配置提醒两处的 HTML
 * 均为整段替换，逐处绑定需要在每次重新渲染后重新绑定。
 *
 * 取 textContent 而不取 innerHTML：高亮会把代码拆分为多个 span。
 */
export function copyCode(e: MouseEvent): void {
  const btn = (e.target as Element).closest('.code-copy')
  const code = btn?.closest('.code-block')?.querySelector('code')
  if (!btn || !code) return
  void navigator.clipboard?.writeText(code.textContent ?? '').then(() => {
    btn.classList.add('done')
    setTimeout(() => btn.classList.remove('done'), COPY_DONE_MS)
  })
}

function AndroidActions(props: { owner: string }) {
  const actions = createAndroidActions(props.owner)
  holdOverlay(actions.opened)
  closeOnBack(actions.opened, actions.close)
  return (
    <>
      <button
        class="icon-btn"
        type="button"
        aria-label="手机操作"
        data-tip="手机操作"
        aria-expanded={actions.opened()}
        onClick={actions.open}
      >
        <IconPhone size={16} />
      </button>
      <Show when={actions.opened()}>
        <button
          class="backdrop-close"
          type="button"
          aria-label="关闭手机操作"
          onClick={actions.close}
        />
        <div class="sheet-backdrop pass-through">
          <div
            class="confirm-dialog"
            style={{ 'max-height': '100%', 'overflow-y': 'auto' }}
            role="dialog"
            aria-modal="true"
            aria-label="手机操作"
          >
            <h2 class="confirm-title">手机操作</h2>
            <select
              class="np-input"
              aria-label="操作"
              disabled={!!actions.pending()}
              value={actions.kind()}
              onChange={(e) => actions.choose(e.currentTarget.value)}
            >
              <option value="open">打开链接</option>
              <option value="shareText">分享文字</option>
              <option value="shareFile">选择文件分享</option>
            </select>
            <div class="np-field">
              <Show
                when={actions.kind() !== 'shareFile'}
                fallback={<div class="np-folder">由安卓系统选择文件</div>}
              >
                <textarea
                  class="np-input"
                  style={{ height: '88px', resize: 'none' }}
                  aria-label={actions.kind() === 'open' ? '链接' : '分享文字'}
                  placeholder={
                    actions.kind() === 'open' ? 'https:// 或 geo:0,0?q=地点' : '输入分享文字'
                  }
                  disabled={!!actions.pending()}
                  value={actions.value()}
                  onInput={(e) => actions.edit(e.currentTarget.value)}
                />
              </Show>
            </div>
            <output
              class="confirm-message truncate"
              style={{ display: 'block', 'min-height': '1.6em' }}
              data-tip={actions.status()}
            >
              {actions.status()}
            </output>
            <div class="confirm-actions">
              <button type="button" class="btn-ghost" onClick={actions.close}>
                {actions.pending() ? '撤销请求' : '关闭'}
              </button>
              <button
                type="button"
                class="btn-primary"
                disabled={!!actions.pending()}
                onClick={() => void actions.submit()}
              >
                {actions.kind() === 'open'
                  ? '打开'
                  : actions.kind() === 'shareText'
                    ? '分享'
                    : '选择文件'}
              </button>
            </div>
          </div>
        </div>
      </Show>
    </>
  )
}

export function App() {
  watchAndroidInteraction()
  // 尚未读取、加载中与加载失败都不能证明会话为空，保持最近一次已确认的布局。
  // 没有当前会话同属尚未读取：切换项目时新项目的会话在 upsert 返回前为空。
  const emptyLayout = createMemo((previous: boolean) => {
    if (!state.activeConversation) return previous
    const current = view()
    if (current.transcript.length > 0) return false
    if (current.history.loading !== null || current.history.error !== null) return previous
    return true
  }, true)
  // 切换项目时可能先恢复会话编号，再取得所属项目的列表。列表与正文都就绪后才能编辑。
  const selected = createMemo(() =>
    state.conversations.find((c) => c.id === state.activeConversation),
  )
  const loadingHistory = () => {
    const loading = view().history.loading
    return loading === 'unloaded' || loading === 'initial'
  }
  const waitingForConversation = () =>
    !selected() ||
    (!view().transcript.length && (loadingHistory() || view().history.error?.phase === 'initial'))

  // 各入口均在首批历史或失败提示可展示时结束首屏加载，不等待上下文等辅助请求。
  const [booted, setBooted] = createSignal(false)
  const [restored, setRestored] = createSignal(false)
  const needsProject = () => awaitingDevice() || (restored() && !workspace())
  createEffect(() => {
    // 另一台设备无法打开时仍须显示侧栏，用户可以改选其他项目。
    const unreachable =
      state.connection === 'offline' || (isRemoteWorkspace() && state.connection === 'reconnecting')
    if (!booted() && (awaitingDevice() || unreachable)) setBooted(true)
    if (booted() || state.connection !== 'ready' || !screenReady()) return
    if (
      loadingHistory() &&
      !view().error &&
      !needsProject() &&
      state.notice?.reason !== 'restore_failed' &&
      state.notice?.reason !== 'workspace_restore_failed'
    )
      return
    if (window.parent !== window)
      window.parent.postMessage({ type: 'qywork.connection', state: 'ready' }, '*')
    setBooted(true)
  })

  // 抽屉只在窄屏出现；宽屏下侧栏常驻，该状态不参与布局。
  const [drawer, setDrawer] = createSignal(false)
  // 窄屏上返回手势依次关闭设置、账号、全屏面板与抽屉（`back-stack.ts`），按打开顺序后开先关。
  closeOnBack(drawer, () => setDrawer(false))
  closeOnBack(() => sidePanel() !== null, closePanel)
  closeOnBack(() => settingsPage() !== null, closeSettings)
  closeOnBack(accountOpen, () => setAccountOpen(false))
  closeOnBack(squareOpen, () => setSquareOpen(false))
  // 同步本会话最近查看的文件，供其他客户端发送消息时查询。
  watchViewing()
  // 设置页或插件工作台把指令送入输入框时（`askInChat`），窄屏上收起遮挡输入框的抽屉与覆盖全屏的面板，
  // 否则文字写入被遮挡的输入框，获得焦点后弹出的键盘也覆盖在面板上。
  createEffect(
    on(composerSeed, (seed) => {
      if (seed === null || !narrowScreen()) return
      setDrawer(false)
      closePanel()
    }),
  )
  const [exportState, setExportState] = createSignal<'idle' | 'working' | 'done'>('idle')
  let exportReceipt: ReturnType<typeof setTimeout> | undefined

  const exportConversation = async () => {
    if (exportState() === 'working') return
    setExportState('working')
    try {
      const result = await exportActiveConversation()
      if (result === 'cancelled') {
        setExportState('idle')
        return
      }
      setExportState('done')
      exportReceipt = setTimeout(() => setExportState('idle'), COPY_DONE_MS)
    } catch (error) {
      setExportState('idle')
      setState('notice', {
        reason: 'export_failed',
        message: `导出失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  onCleanup(() => {
    if (exportReceipt) clearTimeout(exportReceipt)
  })

  // 仅收起本次恢复的提示，不清除撤权通知或用户操作失败的回执。
  let restoreReceipt: ReturnType<typeof setTimeout> | undefined
  const clearRestoreFailure = () => {
    clearTimeout(restoreReceipt)
    if (state.notice?.reason === 'workspace_restore_failed') setState('notice', null)
  }
  onCleanup(() => clearTimeout(restoreReceipt))

  /*
   * 每次连接进入可用状态时，从服务端恢复当前项目与会话。
   *
   * 不能只在 `onMount` 中发起这两次 REST 请求：刷新恰好遇到 sidecar 重启时，首次请求会
   * 失败；即使 WebSocket 随后成功重连，页面仍停留在空的「新对话」。此处以
   * `reconnecting -> ready` 的状态变化为触发条件，因此首次握手与异常恢复使用同一条路径。
   *
   * 先获取项目再获取会话。`client.api` 会按当前项目自动附加 `ws=`；顺序相反时，重连后
   * 的第一份会话可能仍按上一个项目查询。失败由下一次连接状态变化重试，不在此处另建
   * 一套定时器：连接是否可用只以 WebSocket 为唯一权威。
   */
  createEffect(
    on(
      () => state.connection === 'ready',
      (ready) => {
        if (!ready) return
        let current = true
        onCleanup(() => {
          current = false
        })
        setRestored(false)
        void restoreWorkspaceSession()
          .then(() => {
            if (!current) return
            clearRestoreFailure()
            setRestored(true)
            if (!workspace()) {
              if (sidebarCollapsed()) toggleSidebar()
              if (narrowScreen()) setDrawer(true)
            }
          })
          .catch((error) => {
            const message = `恢复项目与会话失败：${error instanceof Error ? error.message : String(error)}`
            report('warn', message)
            if (!current) return
            clearTimeout(restoreReceipt)
            setState('notice', { reason: 'workspace_restore_failed', message })
            // 已打开会话时，临时网络提示不应持续遮挡正文。首次加载失败仍需保留原因。
            if (state.activeConversation && error instanceof ApiError && error.status === 0)
              restoreReceipt = setTimeout(clearRestoreFailure, RESTORE_NOTICE_MS)
          })
        // 侧栏的账号入口与首次启动的登录页依据账号状态显示，同样在每次连接可用时读取。
        void refreshCloudState().catch(() => {})
        void loadAnnouncements()
      },
    ),
  )

  // 本版说明：当前版本取自更新状态，连接可用后读取一次（`release-notes.ts`）。读取后不再订阅。
  createEffect((done: boolean) => {
    if (done) return true
    const version = appUpdate()?.currentVersion
    if (!version || state.connection !== 'ready') return false
    void showReleaseNotesOnce(version)
    return true
  }, false)

  // 紧急公告：每次开启弹窗后自动展示一次。
  popupUnreadAnnouncements()

  const pet = isDesktopShell() ? observePetWindow(activePet) : undefined
  if (pet) onCleanup(pet.dispose)

  onMount(() => {
    connectWorkspace()
    onCleanup(watchDevices())
    // 账号属于本机，不等待另一台设备连通。
    if (hasLocalHost() && isRemoteWorkspace()) {
      void refreshCloudState().catch(() => {})
      void loadAnnouncements()
    }
    // 公告的已读位置与余额可能已在另一端改变（官网、另一台设备上打开的本界面），窗口重新可见或获得焦点时重新读取。
    const refreshAccount = () => {
      if (document.visibilityState !== 'visible' || state.connection !== 'ready') return
      void refreshCloudState().catch(() => {})
      void loadAnnouncements()
      // 窗口不在前台期间其他程序可能改动了工作区文件，这类改动没有 `file.changed`；按无明细的失效处理，文件树与画布重新读取。
      setState('fileVersion', (n) => n + 1)
      setState('fileTouched', null)
    }
    window.addEventListener('focus', refreshAccount)
    document.addEventListener('visibilitychange', refreshAccount)
    // 页面回到前台或网络恢复时立即重连，不等待在后台期间增长的退避。
    const resumeConnection = () => {
      if (document.visibilityState === 'visible') client.reconnectNow()
    }
    document.addEventListener('visibilitychange', resumeConnection)
    window.addEventListener('online', resumeConnection)
    onCleanup(() => {
      window.removeEventListener('focus', refreshAccount)
      document.removeEventListener('visibilitychange', refreshAccount)
      document.removeEventListener('visibilitychange', resumeConnection)
      window.removeEventListener('online', resumeConnection)
    })
    const stopUpdates = observeAppUpdate()
    onCleanup(stopUpdates)
    onCleanup(observePersonalization())
    onCleanup(observePreferences())
    onCleanup(observeModelCatalog())
    onCleanup(observeClientErrors())
    if (pet || inAppPet) onCleanup(observePet())

    /*
     * 空闲时预先加载面板模块的代码。
     *
     * 它是首屏之外最可能被打开的模块，而打开它时主线程最繁忙：用户通常
     * 在模型输出期间查看文件或改动，此时主线程被 markdown 重新解析占用，
     * 这一次动态导入会从数十毫秒延长到可察觉的程度。空闲时预先加载可消除这段延迟。
     *
     * 使用 `requestIdleCallback`，不支持时回退到定时器：预加载的时机不限，
     * 但不能与首屏渲染争用主线程。
     */
    const idle =
      window.requestIdleCallback?.bind(window) ?? ((cb: () => void) => setTimeout(cb, 2000))
    idle(() => void SidePanel.preload())
  })

  return (
    <div
      class="app"
      classList={{
        'drawer-open': drawer(),
        'with-panel': sidePanel() !== null,
        'panel-max': panelMaximized(),
        'sidebar-collapsed': sidebarCollapsed(),
      }}
      // 面板宽度的真源是 `panelWidth`（由用户拖动设定，保存在 localStorage）。
      // 写成 `.app` 上的行内变量：网格对应列本身就是 `var(--panel-w)`，
      // tokens.css 中的定义只作为默认值，布局规则无需修改。
      // 此处不限制取值范围：窗口宽度不足时由网格自行收缩（`.app.with-panel` 的 minmax），
      // 在此再限制一次等于把布局规则复制进 JS，布局调整后两者会不一致。
      style={{ '--panel-w': `${panelWidth()}px`, '--panel-min-w': `${PANEL_MIN}px` }}
      on:click={(e) => {
        openLink(e)
        copyCode(e)
      }}
    >
      <PersonalBackdrop />
      <Show when={state.connection !== 'ready' && booted() && !awaitingDevice()}>
        <div class="conn-bar" classList={{ bad: state.connection === 'unauthorized' }}>
          {connLabel()}
        </div>
      </Show>
      <Show
        when={!booted() && state.connection !== 'unauthorized' && state.connection !== 'closed'}
      >
        <output class="boot-screen">
          <IconSpinner size={18} />
          <span>{connLabel()}</span>
        </output>
      </Show>

      <aside class="sidebar-slot">
        <Sidebar needsProject={needsProject()} onClose={() => setDrawer(false)} />
      </aside>

      {/* 窄屏下点击遮罩关闭抽屉。宽屏时遮罩由 CSS 隐藏，不遮挡内容。
          使用 button 而不是 div：只有 onClick 的 div 无法通过键盘访问，
          而「关闭」是此处唯一的操作，与 button 的语义一致。 */}
      <button
        class="drawer-scrim"
        type="button"
        aria-label="关闭侧栏"
        onClick={() => setDrawer(false)}
      />

      {/* 顶栏是 .app 网格的第一行，横跨会话区与右侧面板，不属于会话区。
          放在 .main 中时，打开右侧面板会使顶栏随之缩短，窗口按钮移到
          窗口中部，右上角被面板的标签页占据。窗口按钮必须固定在窗口右上角。

          整条顶栏是拖拽区。Tauri 判定的是事件目标自身是否带有该属性，
          因此其中的按钮（均不带该属性）可正常点击，无需额外声明「取消拖拽」。
          双击最大化由拖拽区自带，无需另行实现。 */}
      <header class="topbar" data-tauri-drag-region>
        <button
          class="icon-btn drawer-toggle"
          type="button"
          aria-label="打开侧栏"
          onClick={() => setDrawer(true)}
        >
          <IconMenu size={18} />
        </button>
        {/* 左栏收起后其自身的开关随之隐藏，展开入口只能放在顶栏。
            仅在收起时显示：左栏已展开时「展开」按钮没有作用。 */}
        <Show when={sidebarCollapsed()}>
          <button
            class="icon-btn sidebar-expand"
            type="button"
            aria-label="展开会话面板"
            data-tip="展开会话面板"
            onClick={toggleSidebar}
          >
            <IconPanel size={15} />
          </button>
        </Show>
        <h1 class="title truncate">
          {needsProject()
            ? '未选择工作区'
            : selected()?.title || (waitingForConversation() ? '' : '新对话')}
        </h1>
        <span class="spacer" />
        <div class="topbar-tools">
          <Show when={androidActionTarget()} keyed>
            {(owner) => <AndroidActions owner={owner} />}
          </Show>
          <button
            class="icon-btn"
            type="button"
            aria-label={exportState() === 'working' ? '正在导出当前会话' : '导出当前会话'}
            data-tip={exportState() === 'done' ? '已导出' : '导出当前会话'}
            disabled={!state.activeConversation || exportState() === 'working'}
            onClick={() => void exportConversation()}
          >
            <Show when={exportState() === 'done'} fallback={<IconDownload size={16} />}>
              <IconCheck size={16} />
            </Show>
          </button>
          {/* 右侧面板只设一个开关：顶栏负责开关，tab 负责选择视图。
              不要在顶栏为每个视图各设一个按钮：它与面板内的 tab 构成两套并列且不等价的
              机制，顶栏无法打开「协作」，tab 无法关闭面板。 */}
          <button
            class="icon-btn"
            type="button"
            aria-label={sidePanel() ? '收起侧面板' : '展开侧面板'}
            aria-expanded={sidePanel() !== null}
            disabled={needsProject()}
            data-tip={sidePanel() ? '收起侧面板' : '展开侧面板'}
            onClick={togglePanel}
          >
            <IconPanel size={15} />
          </button>
        </div>
        <WindowControls />
      </header>

      <main class="main" classList={{ empty: emptyLayout() }}>
        {/* 面板放大时正文整块卸载，而不是用 CSS 隐藏：`display: none` 会把
            滚动容器的 scrollTop 重置为 0，还原时滚动位置回到会话开头；而
            重新挂载会执行「滚动到底部」的初始化，还原后定位到最新一条。 */}
        <Show when={!panelMaximized()}>
          <Transcript />
        </Show>
        <Show when={booted() && !needsProject()}>
          <Composer empty={emptyLayout()} waiting={waitingForConversation()} pet={pet} />
          <Show when={inAppPet && petPrefs().place === 'app' && !panelMaximized()}>
            <AppPet />
          </Show>
        </Show>
      </main>

      {/*
       * 每个懒加载组件都需要自己的 `Suspense`。
       *
       * 没有边界时，挂起会逐层传递到根：打开面板时不只面板为空，整棵组件树
       * 都被挂起，正文随之消失，chunk 到达后才恢复。平时数十毫秒的空白难以察觉，
       * 流式输出时主线程被 markdown 重新解析占满，这段空白会延长到可察觉的程度。
       *
       * fallback 是同样尺寸的空占位元素，不是加载动画也不是文案：网格已经按
       * `with-panel` 为该列预留位置，占位元素只需占据该位置，
       * 否则栏宽会先收缩再恢复。
       */}
      <Show when={sidePanel()}>
        <Suspense fallback={<aside class="side-panel" />}>
          <SidePanel />
        </Suspense>
      </Show>
      <Tooltip />
      <SquareNotices />
      {/* 设置以弹窗形式打开：修改一项后即可关闭，无需替换整个会话视图。 */}
      <Show when={settingsPage()}>
        <Suspense>
          <SettingsDialog />
        </Suspense>
      </Show>
      {/* 未配置云端服务时不打开：刷新前打开过的弹窗会经 sessionSignal 恢复。 */}
      <Show when={accountOpen() && cloudState() && cloudState()?.state !== 'unavailable'}>
        <Suspense>
          <AccountDialog />
        </Suspense>
      </Show>
      <Show when={squareOpen() && squareAvailable()}>
        <Suspense>
          <SquareDialog />
        </Suspense>
      </Show>
      <Show when={canvasPickerOpen()}>
        <Suspense>
          <CanvasPicker onClose={() => setCanvasPickerOpen(false)} />
        </Suspense>
      </Show>
      <Show when={releaseNotesShown()}>
        {(n) => (
          <Suspense>
            <ReleaseNotesDialog notes={n()} />
          </Suspense>
        )}
      </Show>
      <Show when={announcementsOpen()}>
        <Suspense>
          <AnnouncementsDialog />
        </Suspense>
      </Show>
      <LoginGate />
    </div>
  )
}

function connLabel(): string {
  switch (state.connection) {
    // 首次连接显示正在连接，断线后显示重新连接中；等待重试时带上剩余时间。
    case 'ready':
    case 'connecting':
      return '正在连接服务器…'
    case 'reconnecting':
      return state.connectionDetail ? `重新连接中 · ${state.connectionDetail}` : '重新连接中…'
    case 'offline':
      return state.connectionDetail
    case 'unauthorized':
      return state.connectionDetail || '未配对'
    case 'closed':
      return '已断开'
    default:
      return ''
  }
}
