import type { JSX } from 'solid-js'
import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import { sanitizeTarget } from '../../lib/step-view.ts'
import { foldOpen, setAutoFold, setFoldOpen } from '../../lib/store/index.ts'
import { followsBottom } from './conversation-scroll.ts'

/** 运行结束后延迟自动收起：终态内容短暂露出，同组的下一个工具在这段时间内启动时不收起。 */
const SETTLE_MS = 400
/** 展开与收起过渡的时长，与 CSS 中 `.fold-clip` 的过渡时长一致；收起过渡结束后才卸载正文。 */
const FOLD_MS = 260

/** 折叠条目在 `foldOpen` 中的 key：分组卡片与其首个成员的 id 相同，以 kind 区分。 */
export function foldKey(kind: 'tool' | 'thinking' | 'group', id: string): string {
  return `${kind}:${id}`
}

/**
 * 折叠条目：思考、工具与工具组共用同一种样式。
 *
 * 不要分成三种样式（思考使用左边框、工具使用卡片、工具组使用更大的卡片）：
 * 三种样式会在同一列中交替出现，而它们在语义上属于同一类条目，即本轮中发生的、
 * 可以展开查看的事件。
 *
 * 使用原生 `<details>` 而不是自行管理 open 状态：键盘语义、`Enter` / `Space` 展开、
 * 屏幕阅读器的展开状态播报都由元素提供，自行实现 button + signal 时每一项都需补齐。
 */
export function Fold(props: {
  id: string
  label: JSX.Element
  /** 终态文字。成功时不显示：一屏数十行都显示「成功」不提供任何信息。 */
  statusWord?: string
  statusTip?: string | undefined
  target?: string
  /**
   * 增删的行数。不放入文本槽：文本槽负责单行省略，
   * 目标较长时这两个数会被一并截断，而它们是定宽信息。
   */
  changes?: { additions: number; deletions: number }
  /** 思考等背景信息降低一级亮度，hover 时恢复。 */
  dim?: boolean
  failed?: boolean
  /**
   * 是否正在进行（运行中的工具、含运行中成员的工具组）。为真时自动展开，变假后延迟自动收起；
   * 不传时没有自动行为（思考不自动展开）。
   */
  live?: boolean
  /** 标签上的流动高光：正在执行的工具与流式输出中的思考（不传时没有）。 */
  flow?: boolean
  /** 首次或再次展开且 DOM 挂载完成后调用；用于把仍在增长的内层内容滚动到最新位置。 */
  onOpen?: () => void
  /**
   * 双击标题行。提供时按下第二次阻止默认行为，双击不选中标题中的文字。
   * 双击中的两次单击各切换一次折叠，结果与双击前相同。
   */
  onHeadDblClick?: () => void
  children: JSX.Element
}) {
  /*
   * 展开与收起：用户的点击始终直接生效；`live` 的条目（正在运行的工具与工具组）运行时自动展开、
   * 结束后自动收起。
   *
   * 自动开合曾会使会话流跳动：一轮四步实测高度降低 5 次（58 / 82 / 122 / 146 / 191px）。那是高度
   * 瞬时改变造成的。现在高度变化经 `.fold-clip` 的 grid 行高过渡完成，过渡的每一帧都参与布局：
   * - 跟随底部时，`createConversationScroll` 的 ResizeObserver 每帧把底边固定（`stickToBottom`）；
   * - 未跟随底部（用户回看）时，`holdHead` 每帧把标题行固定在屏幕上的原位置，下方内容随高度变化移动。
   * 自动状态记在 `autoFolds`（不落本机会话）：刷新或重新打开会话时历史条目不自动展开；
   * 用户对某个条目有过手动记录后，自动展开与收起对它不再生效。
   *
   * 思考条目不自动展开：折叠状态的标签实时显示末尾一段正文（`ThinkingFold`），能看出仍在输出。
   *
   * 展开状态的权威是 `foldOpen(id)`：`open` 绑定它，`toggle` 写回它。不要改为不绑定、
   * 由 `<details>` 自行记录：节点的生命周期由渲染投影决定，单条工具合并进分组卡片时
   * 节点被替换，记录在节点上的展开状态随之丢失。程序改写 `open` 同样会派发 `toggle`：
   * 只有元素的实际状态与 `open || closing` 不一致时才写回用户记录。
   *
   * 正文只在展开期间与收起过渡期间挂载，过渡结束即卸载。不要改为「展开过一次就一直保留」：
   * 上千个成员的工具组展开后创建数千个元素，收起后仍留在 DOM 中参与每次布局，用户收起也无法恢复流畅。
   * 内层条目的展开状态记在 `foldOpen` 中，重新展开时按原状恢复。
   */
  // 卸载时 props 已不可读（清理阶段），提前取出 id。
  const id = props.id
  const open = () => foldOpen(id)
  // 展开过渡：挂载后下一帧再把行高切到 1fr，初始已是 1fr 时没有可过渡的起点。
  const [expanded, setExpanded] = createSignal(false)
  // 收起过渡进行中：`<details>` 仍保持 open、正文仍挂载，过渡结束才收起卸载。
  const [closing, setClosing] = createSignal(false)
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let openFrame = 0
  let holdFrame = 0
  let details: HTMLDetailsElement | undefined

  /**
   * 未跟随底部时，过渡期间每帧把标题行固定在屏幕上的原位置：展开时下方内容下移，收起时上移。
   * 跟随底部时不做补偿（按 `conversation-scroll` 的 `pinned` 判定，不看距底的像素值：
   * 自动展开使高度先于 `stickToBottom` 变大，当时读到的距底距离大于 2px，按它判定会把
   * 读数条（运行状态）挤出视口下方）：底边由每帧的 `stickToBottom` 固定。
   */
  const holdHead = () => {
    const el = details
    const scroller = el?.closest<HTMLElement>('.conversation-scroll')
    const head = el?.querySelector('summary')
    if (!scroller || !head) return
    if (followsBottom(scroller)) return
    cancelAnimationFrame(holdFrame)
    const start = head.getBoundingClientRect().top
    const until = performance.now() + FOLD_MS + 80
    const step = () => {
      const dy = head.getBoundingClientRect().top - start
      if (Math.abs(dy) > 0.5) scroller.scrollTop += dy
      if (performance.now() < until) holdFrame = requestAnimationFrame(step)
    }
    holdFrame = requestAnimationFrame(step)
  }

  createEffect(() => {
    if (open()) {
      if (closeTimer) {
        clearTimeout(closeTimer)
        closeTimer = undefined
      }
      setClosing(false)
      if (!expanded()) {
        cancelAnimationFrame(openFrame)
        openFrame = requestAnimationFrame(() => {
          setExpanded(true)
          holdHead()
        })
      }
      return
    }
    cancelAnimationFrame(openFrame)
    if (!expanded() && !closing()) return
    setExpanded(false)
    setClosing(true)
    holdHead()
    if (closeTimer) clearTimeout(closeTimer)
    closeTimer = setTimeout(() => {
      closeTimer = undefined
      setClosing(false)
    }, FOLD_MS)
  })

  // 自动展开与收起。只对没有手动记录的条目生效（`setAutoFold`）。
  createEffect(() => {
    const live = props.live
    if (live === undefined) return
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = undefined
    }
    if (live) setAutoFold(id, true)
    else settleTimer = setTimeout(() => setAutoFold(id, false), SETTLE_MS)
  })

  // 正文在本次更新中挂载；等待 Solid 完成 DOM 更新后再交给调用方定位。
  createEffect(() => {
    if (!open()) return
    queueMicrotask(() => props.onOpen?.())
  })

  onCleanup(() => {
    if (closeTimer) clearTimeout(closeTimer)
    if (settleTimer) clearTimeout(settleTimer)
    cancelAnimationFrame(openFrame)
    cancelAnimationFrame(holdFrame)
    // 卸载后不保留自动展开状态：重新挂载时按运行状态重新判定，仍在运行的条目会重新展开。
    setAutoFold(id, false)
  })

  return (
    <details
      ref={details}
      class="fold"
      classList={{ 'fold-dim': props.dim, failed: props.failed, 'fold-flow': props.flow }}
      open={open() || closing()}
      onToggle={(e) => {
        // 程序改写 open 属性同样派发 toggle，那时的取值与期望一致，不记作按户操作。
        if (e.currentTarget.open !== (open() || closing())) {
          setFoldOpen(id, e.currentTarget.open)
        }
      }}
    >
      {/* 整行不换行：文本槽负责省略，右侧的标记不收缩。 */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: summary 是可聚焦、可由键盘操作的原生交互元素，该规则未将其识别为交互元素 */}
      <summary
        class="fold-head"
        onMouseDown={(e) => {
          if (props.onHeadDblClick && e.detail > 1) e.preventDefault()
        }}
        onDblClick={() => props.onHeadDblClick?.()}
      >
        <span class="fold-summary">
          <span class="fold-label">{props.label}</span>
          <Show when={props.target}>
            <span class="fold-target" data-tip={props.target}>
              · {sanitizeTarget(props.target!)}
            </span>
          </Show>
          {/* 增删行数紧跟在文件名之后，不固定在行尾：它描述的是该文件，
              隔着半行空白放在最右侧时，需要横向扫视才能把两者对应起来。
              路径较长时截断的是路径（`.fold-target` 自身收缩），这两个数不收缩。 */}
          <Show when={props.changes}>
            {(c) => (
              <span class="fold-delta">
                <span class="fold-add">+{c().additions}</span>
                <span class="fold-del">−{c().deletions}</span>
              </span>
            )}
          </Show>
          {/* 状态词紧跟在对象与增删行数之后，理由同上：它描述的是这一次调用。 */}
          <Show when={props.statusWord}>
            <span class="fold-word" data-tip={props.statusTip}>
              {props.statusWord}
            </span>
          </Show>
        </span>
      </summary>
      <Show when={open() || closing()}>
        <div class="fold-clip" classList={{ open: expanded() }}>
          <div class="fold-clip-inner">
            <div class="fold-body">{props.children}</div>
          </div>
        </div>
      </Show>
    </details>
  )
}
