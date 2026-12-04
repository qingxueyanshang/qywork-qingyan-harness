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
import { ACTIONS, createActionRunner, operationOf, operationProgressLabel } from './actions.ts'
import { KIND_VIEW, SquareIcon } from './kinds.tsx'

/**
 * 一种类型的条目，按通过审核的时间倒序，版式取 `KIND_VIEW`；末尾的哨兵进入滚动区 `scroll` 的可见范围时读取下一页。
 * 首页经 `loaded` 读取，避免使外层的 Suspense 挂起。
 */
export function SquareGrid(props: {
  kind: SquareKind
  query: string
  scroll: HTMLElement
  onOpen: (id: string, title: string) => void
  onPublish: () => void
  onClearQuery: () => void
}) {
  const [first, { refetch }] = createResource(() => listSquare(props.kind, props.query, null))
  suspendUntil(() => !first.loading)
  const [more, setMore] = createSignal<SquarePage[]>([])
  const [moreError, setMoreError] = createSignal<unknown>()
  let loadingMore = false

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
      fallback={<LoadState error={first.error} onRetry={() => void refetch()} />}
    >
      <Show
        when={items().length > 0}
        fallback={
          <EmptyBox
            label={props.query ? '无匹配的条目' : `暂无${SQUARE_KIND_LABEL[props.kind]}`}
            actions={
              props.query ? (
                <button type="button" class="btn-ghost sm" onClick={props.onClearQuery}>
                  清除搜索
                </button>
              ) : (
                <button type="button" class="btn-primary sm" onClick={props.onPublish}>
                  发布{SQUARE_KIND_LABEL[props.kind]}
                </button>
              )
            }
          />
        }
      >
        <Show
          when={KIND_VIEW[props.kind].layout === 'gallery'}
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

/** 封面网格中的一项：16:10 封面、状态角标、标题与发布者。 */
function SquareTile(props: { card: SquareCard; onOpen: (id: string, title: string) => void }) {
  const view = KIND_VIEW[props.card.kind]
  const op = () => operationOf(props.card.id)
  return (
    <button
      type="button"
      class="square-tile"
      onClick={() => props.onOpen(props.card.id, props.card.title)}
    >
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
        <span class="square-tile-meta">
          <span class="square-desc">{props.card.author}</span>
        </span>
      </div>
      <Show when={op()?.busy}>
        <div class="square-tile-status">{operationProgressLabel(op()!)}</div>
      </Show>
      <Show when={!op()?.busy && op()?.result?.ok}>
        <div class="square-tile-status">{op()!.result!.text}</div>
      </Show>
    </button>
  )
}

/**
 * 双列行中的一项：图标、标题与来源名、保留的简介，右侧为紧凑操作；
 * 进行中的下载进度与安装结果展示在底缘状态带中，不覆盖简介。
 */
function SquareRow(props: { card: SquareLocal; onOpen: (id: string, title: string) => void }) {
  const action = ACTIONS[props.card.kind]
  const runner = createActionRunner(
    props.card.id,
    props.card.kind,
    props.card.title,
    action,
    () => props.card.installed,
  )
  return (
    <div class="square-row">
      <div class="square-row-body">
        <button
          type="button"
          class="square-row-main"
          onClick={() => props.onOpen(props.card.id, props.card.title)}
        >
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
          <button
            type="button"
            class="btn-ghost sm"
            disabled={runner.disabled()}
            onClick={() => void runner.run(() => squareDetail(props.card.id))}
          >
            {runner.label()}
          </button>
        </Show>
      </div>

      <Show when={runner.busy()}>
        <div class="square-row-status busy">
          <span class="square-row-status-text">{runner.progressLabel()}</span>
          <div class="square-bar">
            <div
              class="square-bar-fill"
              classList={{ indeterminate: (runner.op()?.totalBytes ?? 0) <= 0 }}
              style={
                (runner.op()?.totalBytes ?? 0) > 0 ? { width: `${runner.percent()}%` } : undefined
              }
            />
          </div>
        </div>
      </Show>

      <Show when={!runner.busy() && runner.result()}>
        {(r) => (
          <div class={`square-row-status ${r().tone}`}>
            <div class="square-row-status-line">
              <span class="square-row-status-text">{r().text}</span>
              <Show when={r().actionLabel && r().onAction}>
                <button type="button" class="square-status-link" onClick={() => r().onAction?.()}>
                  {r().actionLabel}
                </button>
              </Show>
              <Show when={!r().ok}>
                <button
                  type="button"
                  class="square-status-link"
                  onClick={() => void runner.run(() => squareDetail(props.card.id))}
                >
                  重试
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
