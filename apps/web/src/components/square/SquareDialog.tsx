import { SQUARE_KIND_LABEL, SQUARE_KINDS, type SquareKind } from '@qywork/core'
import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { holdOverlay } from '../../lib/store/index.ts'
import {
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
import { IconChevron, IconSearch, IconSpinner, IconUpload, IconX } from '../Icons.tsx'
import {
  activeOperations,
  forgetFinishedActions,
  operationPercent,
  operationProgressLabel,
} from './actions.ts'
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
 * 创作广场弹窗：左栏为类型与底部锚定的进行中传输任务、发布记录，右栏为面包屑/标题行与内容。
 * 尺寸固定（B9），内容在右栏内滚动。各项读取经 `loaded` 防外层 Suspense 挂起。
 */
export default function SquareDialog() {
  holdOverlay(() => true)
  onCleanup(enterSquareDialog())
  forgetFinishedActions()
  const [kind, setKind] = createSignal<SquareKind>('work')
  const [query, setQuery] = createSignal('')
  const [view, setView] = createSignal<View>({ type: 'list' })
  const [publishing, setPublishing] = createSignal<Publishing | null>(null)
  const [detailTitle, setDetailTitle] = createSignal('')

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

  const bgPublish = () => {
    const t = publishTask()
    return t && t.phase === 'running' && t.minimized ? t : null
  }
  const bgPublishPct = () => {
    const t = bgPublish()
    if (!t) return 0
    if (t.stage === 'finalize') return 100
    return t.total > 0 ? Math.min(100, Math.round((t.loaded / t.total) * 100)) : 0
  }
  const openBgPublish = () => {
    const t = bgPublish()
    if (!t) return
    reopenSquarePublish()
    setPublishing({
      kind: t.kind,
      ...(t.itemId ? { itemId: t.itemId } : {}),
      initialTitle: t.title,
    })
  }

  const openPublish = () => {
    if (bgPublish()) {
      openBgPublish()
      return
    }
    setPublishing({ kind: kind() })
  }

  return (
    <>
      <button class="backdrop-close" type="button" aria-label="关闭创作广场" onClick={close} />
      <div class="sheet-backdrop pass-through">
        <div class="square-dialog" role="dialog" aria-modal="true" aria-label="创作广场">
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
                          setDetailTitle('')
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
                    class="square-nav-task"
                    onClick={openBgPublish}
                    aria-label={`查看后台上传任务：${t().title}`}
                  >
                    <span class="square-nav-task-top">
                      <IconSpinner size={12} />
                      <span class="square-nav-task-title">{t().title}</span>
                      <Show when={t().stage !== 'prepare'}>
                        <span class="square-nav-task-pct">{bgPublishPct()}%</span>
                      </Show>
                    </span>
                    <div class="square-bar">
                      <div
                        class="square-bar-fill"
                        classList={{ indeterminate: t().stage === 'prepare' || t().total <= 0 }}
                        style={t().total > 0 ? { width: `${bgPublishPct()}%` } : undefined}
                      />
                    </div>
                  </button>
                )}
              </Show>

              <Show when={activeOperations()[0]}>
                {(first) => (
                  <div class="square-nav-task static">
                    <span class="square-nav-task-top">
                      <IconSpinner size={12} />
                      <span class="square-nav-task-title">
                        {activeOperations().length > 1
                          ? `正在处理 ${activeOperations().length} 项`
                          : first().title}
                      </span>
                    </span>
                    <span class="square-desc">{operationProgressLabel(first())}</span>
                    <div class="square-bar">
                      <div
                        class="square-bar-fill"
                        classList={{
                          indeterminate: first().stage === 'fetch' || first().totalBytes <= 0,
                        }}
                        style={
                          first().totalBytes > 0
                            ? { width: `${operationPercent(first())}%` }
                            : undefined
                        }
                      />
                    </div>
                  </div>
                )}
              </Show>

              <ul class="nav-list nav-group-split">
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
                      <span class="square-nav-badge">{mineSummary()!.pending}</span>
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
                  <h2 class="page-title">
                    {view().type === 'mine' ? '发布记录' : SQUARE_KIND_LABEL[kind()]}
                  </h2>
                }
              >
                <div class="square-crumb">
                  <button
                    class="square-crumb-back"
                    type="button"
                    aria-label="返回"
                    onClick={() => setView({ type: 'list' })}
                  >
                    <IconChevron dir="left" size={15} stroke={1.8} />
                    <span>{SQUARE_KIND_LABEL[kind()]}</span>
                  </button>
                  <span class="square-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <h2 class="square-crumb-cur">{detailTitle() || '条目详情'}</h2>
                </div>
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
                <Show when={view().type === 'list' || view().type === 'mine'}>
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
                          onOpen={(id, title) => {
                            setDetailTitle(title)
                            setView({ type: 'item', id })
                          }}
                          onPublish={openPublish}
                          onClearQuery={() => setQuery('')}
                        />
                      )
                    if (b.type === 'item') return <SquareItem id={b.id} onTitle={setDetailTitle} />
                    return (
                      <MineList
                        revision={mineRevision()}
                        onPublish={openPublish}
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
      <Show when={publishing()} keyed>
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
