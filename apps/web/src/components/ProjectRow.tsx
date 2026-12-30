import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { deviceKind } from '../lib/devices/directory.ts'
import { composing } from '../lib/input/composing.ts'
import { isDesktopShell, revealWorkspace } from '../lib/store/index.ts'
import {
  archiveProject,
  type ProjectEntry,
  pinProject,
  removeProjectEntry,
  renameProject,
} from '../lib/store/projects.ts'
import { AnchoredMenu } from './AnchoredMenu.tsx'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import {
  IconArchive,
  IconComputer,
  IconFolder,
  IconFolderOpen,
  IconGlobe,
  IconMore,
  IconNewChat,
  IconPencil,
  IconPhone,
  IconPin,
  IconSpinner,
  IconX,
} from './Icons.tsx'

/** 项目所属的其他设备的图标。 */
function DeviceIcon(props: { platform: string }) {
  const kind = () => deviceKind(props.platform)
  return (
    <Show when={kind() !== 'unknown'} fallback={<IconGlobe size={14} />}>
      <Show when={kind() === 'phone'} fallback={<IconComputer size={14} />}>
        <IconPhone size={14} />
      </Show>
    </Show>
  )
}

/**
 * 项目行：文件夹图标 + 名称 + `⋯` 菜单（当前项目另有「新建会话」）。
 *
 * **菜单卡片由 `AnchoredMenu` 定位，菜单项与开合状态写在本组件中。** 与 `ConversationRow` 的菜单项完全不同，
 * 不共用菜单项。
 *
 * **每一项都必须产生可观察的变化。** 「在资源管理器中打开」只有桌面外壳具备该能力，浏览器和手机端
 * **不渲染该项**，而不是渲染后点击报错（B5）。「移除」对当前项目同样显示：服务端会指定接下来切换到哪个
 * 项目；没有可用目标或项目有运行中的任务时，由服务端给出拒绝理由。
 *
 * **两个破坏性操作都需要确认。** 移除和归档都不删除数据，但都会使条目从界面上消失，而恢复方式并不
 * 直观：移除后需重新添加同一路径，归档后在界面上无法恢复（这是用户明确要求的语义）。因此确认文字中完整写明边界（B7）。
 *
 * **其他设备上的项目在名称之后显示设备图标，本机项目不加标识。** 具体设备名在悬停提示、读屏名称与 `⋯` 菜单首行中：
 * 触屏没有悬停，菜单首行是其查看设备名的入口。设备离线时不能打开，也不能执行菜单中的操作。
 */
export function ProjectRow(props: {
  workspace: ProjectEntry
  /** 当前正在使用的项目；移除后会自动切换到服务端指定的下一个项目。 */
  current?: boolean
  /** 当前项目的会话列表是否展开。 */
  expanded?: boolean
  /** 正在打开所属的设备。 */
  opening?: boolean
  onOpen?: () => void
  onNewChat?: () => void
  /** 列表或会话有变动时重新获取：顺序、计数、会话列表都可能已经变化。 */
  onChanged?: (change: 'archive' | 'switch' | 'list') => void
  onError?: (message: string) => void
}) {
  const [menuOpen, setMenuOpen] = createSignal(false)
  const [renaming, setRenaming] = createSignal(false)
  /** 等待确认的操作。null 表示没有。同一时刻最多一个。 */
  const [armed, setArmed] = createSignal<'remove' | 'archive' | null>(null)

  const [pending, setPending] = createSignal(false)
  const close = () => {
    if (pending()) return
    setMenuOpen(false)
    setArmed(null)
  }

  /** 菜单卡片固定在本行的 `⋯` 按钮上，收起判断也以本行的容器为准。 */
  let wrapEl: HTMLDivElement | undefined
  let moreEl!: HTMLButtonElement

  /*
   * 点击本行之外时收起菜单。在捕获阶段监听，否则会被内部的 stopPropagation 拦截。
   *
   * **按本行的容器判定，不使用类选择器**：`closest('.project-menu-wrap')` 对其他项目行
   * 同样成立，点击另一行的 `⋯` 时本行的菜单不会关闭，两张卡片重叠。
   *
   * **确认弹窗打开时一律不处理**：弹窗渲染在 `.project-menu-wrap` 之外，
   * 按下「移除项目」时的 mousedown 会先命中此处并清除 `armed`，
   * 弹窗随之卸载，click 不会触发，按钮点击后没有响应。
   * 弹窗自身有遮罩和 Esc，打开期间由弹窗负责关闭。
   */
  const onDocDown = (e: MouseEvent) => {
    if (armed() !== null) return
    const t = e.target as Node | null
    if (!t || !wrapEl?.contains(t)) close()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close()
  }
  /*
   * 卡片使用 fixed 定位，坐标只在展开时计算一次：列表滚动或窗口尺寸改变后它会停留在
   * 原位置，与对应行错位，因此收起菜单，由用户重新打开。确认弹窗显示时不收起：此时菜单在
   * 弹窗后方。scroll 不冒泡，容器内的滚动只能在捕获阶段接收。只处理包含本行的容器的滚动：会话流在回复生成期间
   * 持续滚动到底部，按任意滚动收起时菜单在回复生成期间打开即被收起。
   */
  const onReflow = (e: Event) => {
    const t = e.target
    if (t instanceof Element && !t.contains(moreEl)) return
    if (armed() === null) setMenuOpen(false)
  }
  document.addEventListener('mousedown', onDocDown, true)
  document.addEventListener('keydown', onKey)
  document.addEventListener('scroll', onReflow, true)
  window.addEventListener('resize', onReflow)
  onCleanup(() => {
    document.removeEventListener('mousedown', onDocDown, true)
    document.removeEventListener('keydown', onKey)
    document.removeEventListener('scroll', onReflow, true)
    window.removeEventListener('resize', onReflow)
  })

  /** 确认后保持遮罩，防止重复提交或在移除完成前再次切换项目。 */
  const run = async (fn: () => Promise<unknown>) => {
    if (pending()) return
    const action = armed()
    setPending(true)
    try {
      const result = await fn()
      props.onChanged?.(
        action === 'archive' ? 'archive' : action === 'remove' && result ? 'switch' : 'list',
      )
    } catch (e) {
      props.onError?.(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
      close()
    }
  }

  // 手机键盘的「完成」可能只触发失焦。回车或 Esc 已经结束编辑时，不再处理失焦。
  const finishRename = (value: string) => {
    if (!renaming()) return
    setRenaming(false)
    const name = value.trim()
    if (name && name !== props.workspace.name) void run(() => renameProject(props.workspace, name))
  }

  const pinned = () => props.workspace.pinnedAt != null
  const device = () => props.workspace.device
  const offline = () => !props.workspace.online
  const fullName = () => {
    const owner = device()
    const name = props.workspace.name
    return owner ? `${name}，${owner.name}${offline() ? '，离线' : ''}` : name
  }

  return (
    <div class="project-head">
      <Show when={renaming()}>
        <input
          class="project-rename conv-rename"
          style={{ 'font-size': 'inherit', 'padding-block': '3px' }}
          aria-label="项目名称"
          enterkeyhint="done"
          ref={(el) => {
            el.value = props.workspace.name
            onMount(() => {
              el.focus()
              el.select()
            })
          }}
          onKeyDown={(e) => {
            if (composing(e)) return
            if (e.key === 'Escape') setRenaming(false)
            if (e.key === 'Enter') finishRename(e.currentTarget.value)
          }}
          onBlur={(e) => finishRename(e.currentTarget.value)}
        />
      </Show>
      <button
        class="project-open"
        style={{ display: renaming() ? 'none' : undefined }}
        type="button"
        // 不使用 disabled：禁用的按钮不派发指针事件，离线项目的设备名无法经悬停查看。
        aria-disabled={offline() && !props.current}
        aria-busy={props.opening}
        onClick={() => {
          if (!offline() || props.current) props.onOpen?.()
        }}
        aria-expanded={props.current ? Boolean(props.expanded) : false}
        aria-label={
          props.current
            ? `${fullName()}，${props.expanded ? '收起会话' : '展开会话'}`
            : `${fullName()}，切换项目`
        }
      >
        <Show when={!props.opening} fallback={<IconSpinner size={15} />}>
          <Show when={pinned()} fallback={<IconFolder size={15} />}>
            {/* 置顶的项目替换图标，而不是在名称后添加「已置顶」标签：
                标签会挤占本已不足的名称宽度。 */}
            <IconPin size={15} class="pinned-mark" />
          </Show>
        </Show>
        <span class="project-name truncate" data-tip={props.workspace.rootPath}>
          {props.workspace.name}
        </span>
        <Show when={offline()}>
          <span class="project-unavailable">离线</span>
        </Show>
        <Show when={!offline() && props.workspace.unavailable}>
          <span class="project-unavailable">目录不可用</span>
        </Show>
        <Show when={device()}>
          {(d) => (
            <span class="project-device" data-tip={d().name}>
              <DeviceIcon platform={d().platform} />
            </span>
          )}
        </Show>
      </button>

      {/* 始终显示，不在悬停时才显示：手机端没有 hover，悬停才显示的按钮在手机端无法使用。 */}
      <Show when={props.current}>
        <button
          class="icon-btn project-new"
          type="button"
          aria-label="新建对话"
          data-tip="在此项目中新建对话"
          onClick={() => props.onNewChat?.()}
        >
          <IconNewChat size={14} />
        </button>
      </Show>

      <div
        class="project-menu-wrap"
        ref={(el) => {
          wrapEl = el
        }}
      >
        <button
          class="icon-btn project-more"
          ref={moreEl}
          type="button"
          aria-label={`${props.workspace.name} 的更多操作`}
          aria-expanded={menuOpen()}
          disabled={pending()}
          onClick={() => {
            setMenuOpen(!menuOpen())
            setArmed(null)
          }}
        >
          <IconMore size={14} />
        </button>

        <Show when={menuOpen()}>
          <AnchoredMenu class="anchored-menu project-menu" anchor={moreEl}>
            <Show when={device()}>
              {(d) => (
                <div class="project-menu-device">
                  <DeviceIcon platform={d().platform} />
                  <span class="truncate">{d().name}</span>
                </div>
              )}
            </Show>
            <button
              type="button"
              role="menuitem"
              disabled={offline()}
              onClick={() => void run(() => pinProject(props.workspace, !pinned()))}
            >
              <IconPin size={14} class="project-menu-pin" />
              {pinned() ? '取消置顶' : '置顶项目'}
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={offline()}
              onClick={() => {
                setMenuOpen(false)
                setRenaming(true)
              }}
            >
              <IconPencil size={14} class="project-menu-pencil" />
              重命名项目
            </button>

            {/* 只有桌面外壳能调用系统文件管理器，且只能打开本机的目录。 */}
            <Show when={isDesktopShell() && !device() && props.workspace.rootPath}>
              {(path) => (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void run(() => revealWorkspace(path()))}
                >
                  <IconFolderOpen size={14} />
                  在资源管理器中打开
                </button>
              )}
            </Show>

            <button
              type="button"
              role="menuitem"
              disabled={offline()}
              onClick={() => setArmed('archive')}
            >
              <IconArchive size={14} />
              归档聊天
            </button>

            <button
              class="danger"
              type="button"
              role="menuitem"
              disabled={offline()}
              onClick={() => setArmed('remove')}
            >
              <IconX size={14} />
              移除
            </button>
          </AnchoredMenu>
        </Show>
      </div>

      {/* 确认使用弹窗，不在列表中就地展开：232px 宽的侧栏无法容纳一句带边界声明的文字。 */}
      <ConfirmDialog
        open={armed() !== null}
        title={armed() === 'remove' ? `移除 ${props.workspace.name}？` : '归档现有会话？'}
        message={
          armed() === 'remove'
            ? device()
              ? `从「${device()?.name}」的项目列表中移除，不改动文件。`
              : '仅从列表中移除，不改动本机文件。'
            : '现有会话将不再显示，数据不会删除。'
        }
        confirmLabel={armed() === 'remove' ? '移除项目' : '归档'}
        danger={armed() === 'remove'}
        pending={pending()}
        onConfirm={() =>
          void run(() =>
            armed() === 'archive'
              ? archiveProject(props.workspace)
              : removeProjectEntry(props.workspace),
          )
        }
        onCancel={close}
      />
    </div>
  )
}
