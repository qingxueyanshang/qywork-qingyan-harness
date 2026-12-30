import { SQUARE_KIND_LABEL, SQUARE_KINDS, type SquareKind } from '@qywork/core'
import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { closeOnBack } from '../../lib/back-stack.ts'
import { holdOverlay } from '../../lib/store/index.ts'
import {
  canPublishSquare,
  dismissSquarePublish,
  enterSquareDialog,
  mineRevision,
  mineSummary,
  mySquareItems,
  pendingSquareView,
  publishTask,
  reopenSquarePublish,
  setMineSummary,
  setPendingSquareView,
  setSquareOpen,
} from '../../lib/store/square.ts'
import { HoldSwitch } from '../HoldSwitch.tsx'
import { IconCheck, IconChevron, IconSearch, IconSpinner, IconUpload, IconX } from '../Icons.tsx'
import { ProgressBar } from './ActionControls.tsx'
import { forgetFinishedActions } from './actions.ts'
import { KIND_VIEW } from './kinds.tsx'
import { MineList } from './MineList.tsx'
import { PublishDialog } from './PublishDialog.tsx'
import { SquareGrid } from './SquareGrid.tsx'
import { SquareItem } from './SquareItem.tsx'

const close = () => setSquareOpen(false)

/** 右栏显示的内容：当前类型的列表、条目详情或发布记录。 */
type View = { type: 'list' } | { type: 'item'; id: string } | { type: 'mine' }

/** 正文的一项。`HoldSwitch` 的键须为字符串（按 `Object.is` 比较），因此以 JSON 编码，渲染时解码。 */
type Body =
  | { type: 'list'; kind: SquareKind; query: string }
  | { type: 'item'; id: string }
  | { type: 'mine' }

/** 发布窗口的对象：新条目的类型，或本人已有条目的新版本。 */
interface Publishing {
  kind: SquareKind
  itemId?: string
  initialTitle?: string
}

/** 搜索框停止输入超过此时长后才读取：每次读取都经云端。 */
const SEARCH_DELAY_MS = 250

/**
 * 创作广场弹窗：左栏为类型与底部的发布记录（转入后台的发布任务显示在其上方），右栏为标题行与内容。
 * 尺寸固定（B9），标题行高度固定，内容在右栏内滚动。
 *
 * 每个功能在界面上只有一个入口：发布只在标题行右侧；宽屏由右上角按钮关闭，窄屏铺满全屏并由左上角返回按钮退出；
 * 条目名称只在详情的信息区。安装进度与结果显示在发起操作的行或详情中，不在左栏重复。
 */
export default function SquareDialog() {
  holdOverlay(() => true)
  onCleanup(enterSquareDialog())
  forgetFinishedActions()
  const [kind, setKind] = createSignal<SquareKind>('work')
  const [query, setQuery] = createSignal('')
  const [view, setView] = createSignal<View>({ type: 'list' })
  const [publishing, setPublishing] = createSignal<Publishing | null>(null)
  const publishTarget = () => {
    const target = publishing()
    return target && canPublishSquare(target.kind) ? target : null
  }
  closeOnBack(
    () => view().type === 'item',
    () => setView({ type: 'list' }),
  )

  let searchTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(searchTimer))
  let scroll!: HTMLDivElement

  const body = (): string => {
    const v = view()
    const b: Body = v.type === 'list' ? { type: 'list', kind: kind(), query: query().trim() } : v
    return JSON.stringify(b)
  }

  // 响应从全局通知点击「查看发布记录」带来的视图切换。
  createEffect(() => {
    if (pendingSquareView() === 'mine') {
      setPendingSquareView(null)
      setView({ type: 'mine' })
    }
  })

  // 已转入后台且已提交的发布，在打开发布记录后即已看到结果，左栏不再保留。
  createEffect(() => {
    if (view().type === 'mine' && publishTask()?.phase === 'done' && !publishing()) {
      dismissSquarePublish()
    }
  })

  // 仅当发布记录摘要尚未拉取过时，打开弹窗静默刷新一次以显示驳回红标。
  onMount(() => {
    if (mineSummary() !== null) return
    void mySquareItems()
      .then((list) => {
        setMineSummary({
          pending: list.filter((i) => i.status === 'pending').length,
          rejected: list.filter((i) => i.status === 'rejected').length,
        })
      })
      .catch(() => {})
  })

  createEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 发布窗口与确认框打开时由它们处理 Escape。
      if (e.key !== 'Escape' || document.querySelector('dialog[open], [role="alertdialog"]')) return
      e.preventDefault()
      if (view().type === 'item') setView({ type: 'list' })
      else close()
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => window.removeEventListener('keydown', onKey))
  })

  /** 转入后台的发布任务：发布窗口关闭期间显示在左栏，含进行中、已提交与失败。 */
  const bgPublish = () => {
    const t = publishTask()
    return t?.minimized && !publishing() ? t : null
  }
  const bgPublishPct = () => {
    const t = bgPublish()
    if (!t || t.stage === 'prepare' || t.total <= 0) return null
    if (t.stage === 'finalize') return 100
    return Math.min(100, Math.round((t.loaded / t.total) * 100))
  }
  /** 已提交时进入发布记录，进行中与失败时回到发布窗口（失败时窗口保留表单，可直接重试）。 */
  const openBgPublish = () => {
    const t = bgPublish()
    if (!t) return
    if (t.phase === 'done') {
      setView({ type: 'mine' })
      return
    }
    reopenSquarePublish()
    setPublishing({
      kind: t.kind,
      ...(t.itemId ? { itemId: t.itemId } : {}),
      initialTitle: t.title,
    })
  }

  const openPublish = () => {
    if (bgPublish()?.phase === 'running') {
      openBgPublish()
      return
    }
    dismissSquarePublish()
    setPublishing({ kind: kind() })
  }

  return (
    <>
      <button class="backdrop-close" type="button" aria-label="关闭创作广场" onClick={close} />
      <div class="sheet-backdrop pass-through">
        <div
          class="square-dialog"
          classList={{ 'in-item': view().type === 'item', 'in-mine': view().type === 'mine' }}
          role="dialog"
          aria-modal="true"
          aria-label="创作广场"
        >
          <nav class="square-nav" aria-label="类型">
            <ul class="nav-list">
              <For each={SQUARE_KINDS}>
                {(k) => {
                  const kv = KIND_VIEW[k]
                  return (
                    <li>
                      <button
                        class="nav-item"
                        classList={{ active: view().type !== 'mine' && kind() === k }}
                        type="button"
                        onClick={() => {
                          setKind(k)
                          setView({ type: 'list' })
                        }}
                      >
                        <kv.icon size={15} {...(kv.iconClass ? { class: kv.iconClass } : {})} />
                        {SQUARE_KIND_LABEL[k]}
                      </button>
                    </li>
                  )
                }}
              </For>
            </ul>

            <div class="square-nav-footer">
              <Show when={bgPublish()}>
                {(t) => (
                  <button
                    type="button"
                    class={`square-nav-task ${t().phase}`}
                    onClick={openBgPublish}
                    aria-label={`发布任务：${t().title}`}
                  >
                    <span class="square-nav-task-top">
                      <Show when={t().phase === 'running'}>
                        <IconSpinner size={12} />
                      </Show>
                      <Show when={t().phase === 'done'}>
                        <IconCheck size={12} stroke={2} />
                      </Show>
                      <Show when={t().phase === 'error'}>
                        <IconX size={12} stroke={2} />
                      </Show>
                      <span class="square-nav-task-title">{t().title}</span>
                      <Show when={t().phase === 'running' && bgPublishPct() !== null}>
                        <span class="square-nav-task-pct">{bgPublishPct()}%</span>
                      </Show>
                    </span>
                    <Show
                      when={t().phase === 'running'}
                      fallback={
                        <span class="square-nav-task-note">
                          {t().phase === 'done' ? '已提交审核' : '发布失败，点击查看'}
                        </span>
                      }
                    >
                      <ProgressBar percent={bgPublishPct()} />
                    </Show>
                  </button>
                )}
              </Show>

              <ul class="nav-list">
                <li>
                  <button
                    class="nav-item"
                    classList={{ active: view().type === 'mine' }}
                    type="button"
                    onClick={() => setView({ type: 'mine' })}
                  >
                    <IconUpload size={15} />
                    <span>发布记录</span>
                    <Show when={(mineSummary()?.rejected ?? 0) > 0}>
                      <span class="square-nav-badge danger" data-tip="有已驳回的条目">
                        {mineSummary()!.rejected}
                      </span>
                    </Show>
                    <Show
                      when={
                        (mineSummary()?.rejected ?? 0) === 0 && (mineSummary()?.pending ?? 0) > 0
                      }
                    >
                      <span class="square-nav-badge" data-tip="待审核">
                        {mineSummary()!.pending}
                      </span>
                    </Show>
                  </button>
                </li>
              </ul>
            </div>
          </nav>

          <div class="square-pane">
            <button class="icon-btn square-close" type="button" aria-label="关闭" onClick={close}>
              <IconX size={15} />
            </button>
            <header class="square-head">
              <Show
                when={view().type === 'item'}
                fallback={
                  <>
                    <button
                      class="icon-btn square-mobile-back"
                      type="button"
                      aria-label="返回"
                      onClick={close}
                    >
                      <IconChevron dir="left" size={16} stroke={1.8} />
                    </button>
                    <h2 class="page-title">
                      {view().type === 'mine' ? '发布记录' : SQUARE_KIND_LABEL[kind()]}
                    </h2>
                  </>
                }
              >
                <button
                  class="square-crumb-back"
                  type="button"
                  onClick={() => setView({ type: 'list' })}
                >
                  <IconChevron dir="left" size={15} stroke={1.8} />
                  <span>{SQUARE_KIND_LABEL[kind()]}</span>
                </button>
              </Show>

              <div class="square-head-actions">
                <Show when={view().type === 'list'}>
                  <label class="square-search">
                    <IconSearch size={14} />
                    <input
                      type="search"
                      aria-label="搜索"
                      placeholder="搜索"
                      spellcheck={false}
                      value={query()}
                      onInput={(e) => {
                        const text = e.currentTarget.value
                        clearTimeout(searchTimer)
                        searchTimer = setTimeout(() => setQuery(text), SEARCH_DELAY_MS)
                      }}
                    />
                  </label>
                </Show>
                <Show when={view().type !== 'item' && canPublishSquare(kind())}>
                  <button
                    class="btn-primary square-publish-button"
                    type="button"
                    onClick={openPublish}
                  >
                    发布
                  </button>
                </Show>
              </div>
            </header>
            <div class="square-scroll" ref={scroll}>
              <div class="square-inner">
                <HoldSwitch key={body()}>
                  {(key) => {
                    const b = JSON.parse(key) as Body
                    if (b.type === 'list')
                      return (
                        <SquareGrid
                          kind={b.kind}
                          query={b.query}
                          scroll={scroll}
                          onOpen={(id) => setView({ type: 'item', id })}
                        />
                      )
                    if (b.type === 'item') return <SquareItem id={b.id} />
                    return (
                      <MineList
                        revision={mineRevision()}
                        onRevise={(itemId, k, title) =>
                          setPublishing({ kind: k, itemId, initialTitle: title })
                        }
                      />
                    )
                  }}
                </HoldSwitch>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Show when={publishTarget()} keyed>
        {(p) => (
          <PublishDialog
            kind={p.kind}
            {...(p.itemId ? { itemId: p.itemId } : {})}
            {...(p.initialTitle ? { initialTitle: p.initialTitle } : {})}
            onClose={() => setPublishing(null)}
            onDone={() => {
              setPublishing(null)
              setView({ type: 'mine' })
            }}
          />
        )}
      </Show>
    </>
  )
}
