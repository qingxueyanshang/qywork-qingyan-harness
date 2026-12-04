import { SQUARE_KIND_LABEL, type SquareCard, type SquareKind, type SquareLocal } from '@qywork/core'
import {
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { listSquare, type SquarePage, squareDetail, squareFileUrl } from '../../lib/store/square.ts'
import { LoadState } from '../settings/LoadState.tsx'
import { EmptyBox } from '../settings/Page.tsx'
import { ActionButton, ActionStatus, ProgressBar } from './ActionControls.tsx'
import {
  ACTIONS,
  createActionRunner,
  operationOf,
  operationPercent,
  operationProgressLabel,
} from './actions.ts'
import { KIND_VIEW, SquareIcon } from './kinds.tsx'

/** 读取中的占位数量：约为一屏内容，占位与内容的版式相同，读取完成时不发生位移。 */
const SKELETON_TILES = 8
const SKELETON_ROWS = 6

/**
 * 一种类型的条目，按通过审核的时间倒序，版式取 `KIND_VIEW`；末尾的哨兵进入滚动区 `scroll` 的可见范围时读取下一页。
 * 首页经 `loaded` 读取，避免使外层的 Suspense 挂起；读取中显示与内容同形的占位。
 * 空态只说明没有条目：发布入口只有标题行右侧的「发布」一处。
 */
export function SquareGrid(props: {
  kind: SquareKind
  query: string
  scroll: HTMLElement
  onOpen: (id: string) => void
}) {
  const [first, { refetch }] = createResource(() => listSquare(props.kind, props.query, null))
  suspendUntil(() => !first.loading)
  const [more, setMore] = createSignal<SquarePage[]>([])
  const [moreError, setMoreError] = createSignal<unknown>()
  let loadingMore = false
  const gallery = KIND_VIEW[props.kind].layout === 'gallery'

  const items = () => [...(loaded(first)?.items ?? []), ...more().flatMap((p) => p.items)]
  const next = () => {
    const last = more().at(-1)
    return last ? last.next : (loaded(first)?.next ?? null)
  }
  const loadMore = async (): Promise<boolean> => {
    const before = next()
    if (!before || loadingMore) return false
    loadingMore = true
    try {
      const page = await listSquare(props.kind, props.query, before)
      setMore((pages) => [...pages, page])
      return true
    } catch (e) {
      setMoreError(() => e)
      return false
    } finally {
      loadingMore = false
    }
  }

  return (
    <Show
      when={loaded(first)}
      fallback={
        <Show when={first.error} fallback={<GridSkeleton gallery={gallery} />}>
          <LoadState error={first.error} onRetry={() => void refetch()} />
        </Show>
      }
    >
      <Show
        when={items().length > 0}
        fallback={
          <EmptyBox
            label={props.query ? '没有匹配的条目' : `暂无${SQUARE_KIND_LABEL[props.kind]}`}
          />
        }
      >
        <Show
          when={gallery}
          fallback={
            <div class="square-list">
              <For each={items()}>{(card) => <SquareRow card={card} onOpen={props.onOpen} />}</For>
            </div>
          }
        >
          <div class="square-gallery">
            <For each={items()}>{(card) => <SquareTile card={card} onOpen={props.onOpen} />}</For>
          </div>
        </Show>
        <Switch>
          <Match when={moreError() !== undefined}>
            <LoadState error={moreError()} onRetry={() => setMoreError(undefined)} />
          </Match>
          <Match when={next()}>
            <Sentinel root={props.scroll} onVisible={loadMore} />
          </Match>
        </Switch>
      </Show>
    </Show>
  )
}

/** 与内容同形的占位：封面网格或双列行。 */
function GridSkeleton(props: { gallery: boolean }) {
  return (
    <output class="square-skeleton" aria-label="读取中">
      <Show
        when={props.gallery}
        fallback={
          <div class="square-list">
            <For each={Array.from({ length: SKELETON_ROWS })}>
              {() => (
                <div class="square-row">
                  <div class="square-row-main">
                    <span class="square-icon square-skel" />
                    <span class="square-row-text">
                      <span class="square-skel line" />
                      <span class="square-skel line short" />
                    </span>
                  </div>
                </div>
              )}
            </For>
          </div>
        }
      >
        <div class="square-gallery">
          <For each={Array.from({ length: SKELETON_TILES })}>
            {() => (
              <div class="square-tile">
                <div class="square-cover square-skel" />
                <div class="square-tile-text">
                  <span class="square-skel line" />
                  <span class="square-skel line short" />
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
    </output>
  )
}

/** 列表末尾的哨兵：进入 `root` 的可见范围时调用 `onVisible`。 */
function Sentinel(props: { root: HTMLElement; onVisible: () => Promise<boolean> }) {
  let el!: HTMLDivElement
  onMount(() => {
    let live = true
    const io = new IntersectionObserver(
      async (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        if (!(await props.onVisible()) || !live) return
        io.unobserve(el)
        io.observe(el)
      },
      { root: props.root },
    )
    io.observe(el)
    onCleanup(() => {
      live = false
      io.disconnect()
    })
  })
  return <div ref={el} aria-hidden="true" />
}

/** 封面网格中的一项：16:10 封面、角标、标题与发布者；导入或添加进行中时在底部显示进度。 */
function SquareTile(props: { card: SquareCard; onOpen: (id: string) => void }) {
  const view = KIND_VIEW[props.card.kind]
  const op = () => operationOf(props.card.id)
  return (
    <button type="button" class="square-tile" onClick={() => props.onOpen(props.card.id)}>
      <div class="square-cover" classList={{ contain: view.contain === true }}>
        <Show when={props.card.cover} fallback={<view.icon size={22} />}>
          {(hash) => <img src={squareFileUrl(hash())} alt="" loading="lazy" />}
        </Show>
        <Show when={props.card.source !== 'upload'}>
          <span class="square-tile-badge official">官方收录</span>
        </Show>
        <Show when={props.card.source === 'upload' && props.card.version > 1}>
          <span class="square-tile-badge">v{props.card.version}</span>
        </Show>
      </div>
      <div class="square-tile-text">
        <span class="square-name">{props.card.title}</span>
        <Show
          when={op()?.busy ? op() : undefined}
          fallback={<span class="square-desc">{props.card.author}</span>}
        >
          {(o) => (
            <span class="square-tile-progress">
              <span class="square-desc">{operationProgressLabel(o())}</span>
              <ProgressBar percent={o().totalBytes > 0 ? operationPercent(o()) : null} />
            </span>
          )}
        </Show>
      </div>
    </button>
  )
}

/**
 * 双列行中的一项：图标、标题与来源名、简介，右侧为操作按钮；
 * 进行中的进度与本次操作的结果显示在行内状态行中，不覆盖简介。
 */
function SquareRow(props: { card: SquareLocal; onOpen: (id: string) => void }) {
  const action = ACTIONS[props.card.kind]
  const runner = createActionRunner(
    props.card.id,
    props.card.kind,
    props.card.title,
    action,
    () => props.card.installed,
  )
  const run = () => void runner.run(() => squareDetail(props.card.id))
  return (
    <div class="square-row">
      <div class="square-row-body">
        <button type="button" class="square-row-main" onClick={() => props.onOpen(props.card.id)}>
          <SquareIcon card={props.card} size={18} />
          <span class="square-row-text">
            <span class="square-row-title">
              <span class="square-name">{props.card.title}</span>
              <span class="square-source">{props.card.author}</span>
            </span>
            <Show when={props.card.summary}>
              <span class="square-desc">{props.card.summary}</span>
            </Show>
          </span>
        </button>
        <Show when={!action.when}>
          <ActionButton
            runner={runner}
            kind={props.card.kind}
            title={props.card.title}
            onRun={run}
          />
        </Show>
      </div>
      <ActionStatus runner={runner} onRetry={run} />
    </div>
  )
}
