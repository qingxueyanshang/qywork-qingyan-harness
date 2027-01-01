import { createEffect, createMemo, createResource, createSignal, For, Show } from 'solid-js'
import { canPickFolder } from '../lib/devices/folder.ts'
import { embedded, postBack } from '../lib/embed.ts'
import { createHeld, loaded } from '../lib/resource.ts'
import { sessionSignal } from '../lib/session.ts'
import {
  devices,
  hasOwnProjects,
  reachable,
  refreshDevices,
  switchingDevice,
} from '../lib/store/devices.ts'
import {
  canvasPickerOpen,
  explainApiError,
  loadConversations,
  loadKnownWorkspaces,
  newConversation,
  selectConversation,
  setCanvasPickerOpen,
  state,
  toggleSidebar,
  workspace,
} from '../lib/store/index.ts'
import {
  createProject,
  isCurrentProject,
  onCurrentDevice,
  openingProject,
  openProject,
  type ProjectEntry,
  projectEntries,
  stayInProject,
} from '../lib/store/projects.ts'
import { ConversationRow } from './ConversationRow.tsx'
import { IconCanvas, IconChevron, IconPanel, IconPlus } from './Icons.tsx'
import { NewProjectDialog } from './NewProjectDialog.tsx'
import { ProjectRow } from './ProjectRow.tsx'
import { SettingsEntry } from './SettingsEntry.tsx'
import { SquareEntry } from './square/SquareEntry.tsx'

/**
 * 左侧导航。
 *
 * 文案只保留标签本身：不写「暂无会话，点击上方新建开始对话」
 * 之类的引导句。空列表保持空白，控件本身已说明可执行的操作。
 *
 * **结构：项目 → 会话，没有分组标题。** 不要添加「工作区」「最近」等分组标题：它们不提供信息（下方
 * 内容已由图标与条目说明），还会让工作区与会话看起来是两类并列的条目，而实际上**会话从属于工作区**
 * （server 的 listConversations 接受 workspaceId，不同根目录对应不同列表）。因此直接列出项目，
 * 会话缩进显示在当前项目下方。
 *
 * **「新建 work」不是「新对话」。** 它打开一个弹窗：项目名称 + 源文件夹（可留空，留空时在数据目录下
 * 新建）。新建会话是另一项操作，因此该按钮位于项目名旁边，位置本身即说明会话所属的项目。
 *
 * **切换项目不重启服务。** 切换只是更换 `?ws=`（见 `activateWorkspace`），因为服务端不保存进程级的
 * 「当前根目录」，而是按会话 / 按请求查表。若把根目录保存为进程级常量，切换项目就需要替换整个
 * sidecar：重启服务、断开连接、中断正在运行的轮次。
 *
 * **单一列表，顺序稳定。** 项目按「置顶 > 添加顺序」排列，**当前项目不移到最上方**：否则每次切换
 * 都会移到顶部，位置跳动比定位当前项目更影响使用。当前项目在原位置展开会话，由高亮与缩进标明当前
 * 所在的项目。
 *
 * **其他设备上的项目与本机项目在同一列表中**，不按设备分组，不合并同名项目；操作发往项目所属的设备
 * （`store/projects.ts`）。选择其他设备上的项目会重新加载本页，见 `store/devices.ts`。
 *
 * 只有当前项目可以展开会话：服务端每次只返回一个项目的会话列表；点击当前项目行可收起，再次点击可展开。
 *
 * **不要在此处添加没有目标的入口。** 判据：**每个可见入口被点击后都必须产生可观察的状态变化**。
 * 没有 `onClick` 的 `<button>` 比没有入口更糟：点击后没有任何反馈，用户只会反复点击。
 *
 * 按此判据不设「分支 / 站点 / 已安装 / 通知」入口：分支属于右侧面板的变更视图（它回答本次
 * 修改了什么，不是导航目标），已安装归入插件页，站点与通知没有数据源。
 */
export function Sidebar(props: { needsProject?: boolean; onClose?: () => void }) {
  // 返回入口随侧栏渲染，此时告知云端网页（约定见 `embed.ts`）。
  if (embedded) postBack('available')
  const [known, { refetch: refetchWorkspaces }] = createResource(hasOwnProjects, () =>
    loadKnownWorkspaces(),
  )
  const [error, setError] = createSignal<string | null>(null)
  const [collapsedId, setCollapsedId] = sessionSignal<string | null>(
    'qywork.sidebar.collapsedProject',
    null,
  )

  /*
   * 连接恢复后立即重新获取项目清单。
   *
   * `createResource` 只在挂载时获取一次，而**这一次获取容易失败**：桌面端由外壳先
   * 启动 WebView 再启动 sidecar，首屏的 REST 请求可能发生在服务开始监听之前；
   * 开发时 sidecar 热重载同样会中断进行中的请求。获取失败后不会再次获取：
   * WebSocket 自行重连、界面其他部分正常，只有项目列表始终为空，
   * 而数据库中的记录完好（实测：`workspaces` 表 5 行）。
   *
   * 判定的是**从断开到连通的状态切换**，不是「当前已连通」：后者在连接状态每次波动时都会重新获取。
   * 第二个参数提供初值，避免挂载时已是 ready 仍多获取一次。
   */
  /**
   * 项目清单。**使用 `loaded()` 读取，不要改为 `known()`**：`createResource` 的获取
   * 函数抛出后，读取 `known()` 会再次抛出该错误，且抛出位置在 `<For>` 的响应式计算中：
   * 整个左栏的更新链随之中断，连加载失败的提示也无法渲染（实测：请求被拦截
   * 后，页面只显示 `Failed to fetch`，侧栏不再更新）。
   */
  const workspaces = createMemo(() => projectEntries(loaded(known)?.workspaces ?? []))
  /** 本机清单与其他设备的目录一并刷新。没有其他设备时不请求目录。 */
  const refreshProjects = () => {
    if (hasOwnProjects()) void refetchWorkspaces()
    if (devices().length > 0) void refreshDevices()
  }
  /**
   * 项目行按设备与项目 id 匹配，不按对象：每次重新获取的清单都是新对象，按对象匹配时切换项目后全部行重建，
   * 光标下的行先失去悬停底色，再按过渡重新淡入。
   */
  const workspaceByKey = createMemo(() => new Map(workspaces().map((w) => [w.key, w])))

  let connected = state.connection === 'ready'
  createEffect((wasReady: boolean) => {
    const ready = state.connection === 'ready'
    if (ready && !wasReady) {
      // 首次握手与清单请求并行。等首次请求结束，只重试失败的请求；断线重连仍须刷新。
      if (!connected && known.loading) return false
      setError(null)
      if (connected || known.error) void refetchWorkspaces()
      connected = true
    }
    return ready
  }, connected)

  /**
   * 左栏显示的当前项目、会话列表与当前会话。切换项目时新项目的列表在 upsert 返回前为空，
   * 此时保留上一个项目的展开与列表，新列表到达后在同一次更新中替换，不先收起再展开。
   * 服务端保证每个项目至少有一条会话，换了项目而列表为空即尚未取得。同一项目内的变化（删除、归档后列表为空）
   * 立即显示。
   */
  const shownList = createHeld(
    () => ({
      id: workspace()?.id,
      conversations: state.conversations,
      active: state.activeConversation,
    }),
    (current) =>
      !workspace() ||
      current.id === workspace()?.id ||
      current.conversations.length === 0 ||
      state.conversations.length > 0,
  )

  const go = async (target: ProjectEntry) => {
    setError(null)
    try {
      await openProject(target)
      setCollapsedId(null)
    } catch (e) {
      setError(explainApiError(e, '请求失败'))
    } finally {
      // 目录可能在两次选择之间移走或恢复。
      refreshProjects()
    }
  }

  /**
   * 新建 work 使用弹窗，不直接打开目录选择器。
   *
   * 直接打开选择器时，项目只能对应一个已存在的目录：名称只能取目录名，
   * 也无法先新建空目录。弹窗将两者分开：名称属于项目，路径是项目所在的位置。
   */
  const [creating, setCreating] = createSignal(false)
  /** 没有本机的网页工作区须选择一台设备；其他情况下新建在本机。 */
  const targets = () => (hasOwnProjects() ? null : devices().filter(reachable))
  const canCreate = createMemo(() => targets()?.length !== 0)
  createEffect(() => {
    if (props.needsProject && canCreate()) setCreating(true)
  })

  return (
    <nav class="sidebar">
      <header class="sidebar-head">
        {/* 品牌标识是静态的，不要添加下拉箭头：箭头表示存在菜单，
            提示一个不存在的交互比没有交互更糟。 */}
        <span class="brand">QyWork</span>
        <div class="head-actions">
          <Show when={embedded || !hasOwnProjects()}>
            <button
              class="sidebar-back"
              type="button"
              onClick={() => (embedded ? postBack('requested') : location.assign('/cloud/devices'))}
            >
              返回
              <IconChevron size={14} dir="right" />
            </button>
          </Show>
          {/* 收起左栏的按钮放在此处：该操作只适合位于左栏内部。 */}
          <button
            class="icon-btn sidebar-collapse"
            type="button"
            aria-label="收起会话面板"
            data-tip="收起会话面板"
            onClick={toggleSidebar}
          >
            <IconPanel size={15} />
          </button>
        </div>
      </header>

      {/* 头部下方的固定区域，不进入滚动区。
          「新建 work」是左栏中唯一的新建项目入口，放入滚动区时，会话增多后
          它会移出视野，用户会误认为该功能已移除。
          切换失败的提示同理：它对应刚点击的按钮，必须与按钮放在一起。 */}
      <div class="sidebar-lead">
        <button
          class="new-work"
          type="button"
          disabled={!canCreate()}
          onClick={() => setCreating(true)}
        >
          <IconPlus size={14} />
          新建 work
        </button>

        {/* 失败要有终态：选择目录被拒绝、切换失败都在此处显示，不静默丢弃。 */}
        <Show when={error()}>
          {(e) => (
            <div class="side-error truncate" data-tip={e()}>
              {e()}
            </div>
          )}
        </Show>
        {/* 项目清单获取失败时必须显示。**获取失败的空列表与没有任何项目时外观相同**，
            而两者的后续操作完全不同：不显示错误时，用户会认为项目已全部丢失。 */}
        <Show when={known.error}>
          <div class="side-error">
            无法加载项目列表
            <button class="btn-ghost sm" type="button" onClick={() => void refetchWorkspaces()}>
              重试
            </button>
          </div>
        </Show>
      </div>

      {/* **单一列表，顺序稳定。** 当前项目不移到最上方：否则每次切换都会移到
          顶部，位置跳动比定位当前项目更影响使用。当前项目在原位置展开或收起会话，
          由高亮与缩进标明当前所在的项目。 */}
      <div class="sidebar-scroll">
        <For each={workspaces().map((w) => w.key)}>
          {(key) => {
            const w = () => workspaceByKey().get(key)!
            // 展开与高亮按显示中的项目（`shownList`），点击按当前项目判定。
            const isCurrent = () => isCurrentProject(w())
            const shownCurrent = () => onCurrentDevice(w()) && w().id === shownList().id
            const expanded = () => shownCurrent() && collapsedId() !== w().id
            return (
              <div class="project">
                <ProjectRow
                  workspace={w()}
                  current={shownCurrent()}
                  expanded={expanded()}
                  opening={openingProject() === key}
                  onOpen={() => {
                    if (isCurrent()) {
                      // 正在打开其他设备时，点击当前项目表示留下，不改变展开状态。
                      if (!stayInProject()) setCollapsedId((id) => (id === w().id ? null : w().id))
                    } else {
                      void go(w())
                    }
                  }}
                  onNewChat={() => {
                    // 保留显示的项目可能已不是请求所属的项目。
                    if (!isCurrent() || switchingDevice()) return
                    setCollapsedId(null)
                    void newConversation().catch((e: unknown) =>
                      setError(`无法新建会话：${explainApiError(e, '请求失败')}`),
                    )
                    props.onClose?.()
                  }}
                  onChanged={(change) => {
                    setError(null)
                    if (change === 'switch') setCollapsedId(null)
                    refreshProjects()
                    if (change === 'archive' && isCurrent()) {
                      void loadConversations().catch((e: unknown) =>
                        setError(`无法读取会话列表：${explainApiError(e, '请求失败')}`),
                      )
                    }
                  }}
                  onError={(message) => {
                    setError(message)
                    refreshProjects()
                  }}
                />

                {/* 收起只改变左栏的显示，不取消当前会话，也不停止正在运行的任务。 */}
                <Show when={expanded()}>
                  <ul class="nav-list" inert={!isCurrent() || switchingDevice()}>
                    <For each={shownList().conversations}>
                      {(c) => (
                        <li>
                          <ConversationRow
                            conversation={c}
                            active={c.id === shownList().active}
                            running={state.busyConversations.includes(c.id)}
                            onOpen={() => {
                              void selectConversation(c.id)
                              props.onClose?.()
                            }}
                            onError={setError}
                          />
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            )
          }}
        </For>
      </div>

      <footer class="sidebar-foot">
        {/* **设置只保留一个入口。**
            不要把定时任务 / 记忆与技能 / 插件 / Agent 团队 / 手机接入并列放在此处：
            它们是「设置」的子项，每增加一项能力就多一行，配置项最终会挤占会话
            列表的空间，而左栏的主要职责是会话。它们是设置弹窗中的五个类目。
            无限画布与创作广场各占一行；最底部一行并排账号与只有图标的系统设置（`SettingsEntry`）。
            都常驻，不按账号状态显示或隐藏。 */}
        <ul class="nav-list">
          <li>
            <button
              class="nav-item"
              classList={{ active: canvasPickerOpen() }}
              disabled={props.needsProject}
              type="button"
              onClick={() => setCanvasPickerOpen(true)}
            >
              <IconCanvas size={15} />
              无限画布
            </button>
          </li>
          <SquareEntry />
          <SettingsEntry />
        </ul>
      </footer>

      {/* 新建 work：项目名称 + 源文件夹（可留空，留空时新建默认工作区）。 */}
      <NewProjectDialog
        open={creating()}
        canPickFolder={canPickFolder()}
        devices={targets()}
        onCreate={async (input, deviceId) => {
          await createProject(deviceId, input)
          props.onClose?.()
          setError(null)
          setCollapsedId(null)
          refreshProjects()
        }}
        onClose={() => setCreating(false)}
      />
    </nav>
  )
}
