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
import { ACTIONS, createActionRunner } from './actions.ts'
import { KIND_VIEW, SquareIcon } from './kinds.tsx'

/**
 * 一种类型的条目，按通过审核的时间倒序，版式取 `KIND_VIEW`；末尾的哨兵进入滚动区 `scroll` 的可见范围时读取下一页。
 * 类型与搜索词在一个实例中不变：切换时 `HoldSwitch` 换为新实例，新一页读取完成前保留上一页。
 * 首页经 `loaded` 读取，不要改为 `first()`：读取中的 resource 会使外层的 Suspense 挂起，整个弹窗被移出文档再重新挂载。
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
  /**
   * 读取下一页失败的原因；没有失败时为 undefined。失败期间哨兵卸载。
   * 重试只清除原因：重新挂载的哨兵取得初始通知，位于可见范围内时随即读取。
   */
  const [moreError, setMoreError] = createSignal<unknown>()
  let loadingMore = false

  const items = () => [...(loaded(first)?.items ?? []), ...more().flatMap((p) => p.items)]
  const next = () => {
    const last = more().at(-1)
    return last ? last.next : (loaded(first)?.next ?? null)
  }
  /** 读取下一页，返回是否读取了一页。读取进行中时不再发起：哨兵在一页返回之前可能再次进入可见范围。 */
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
          <EmptyBox label={props.query ? '无匹配的条目' : `暂无${SQUARE_KIND_LABEL[props.kind]}`} />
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

/**
 * 列表末尾的哨兵：进入 `root` 的可见范围时调用 `onVisible`。
 * 读取了一页之后哨兵可能仍在可见范围内，观察器不会再次通知：重新观察一次以取得初始通知。
 * 最后一页返回时哨兵随即卸载，此后不得再观察：已卸载的元素不会再进入可见范围。
 */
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

/** 封面网格中的一项：封面、标题与发布者。没有封面时显示类型图标。 */
function SquareTile(props: { card: SquareCard; onOpen: (id: string) => void }) {
  const view = KIND_VIEW[props.card.kind]
  return (
    <button type="button" class="square-tile" onClick={() => props.onOpen(props.card.id)}>
      <div class="square-cover" classList={{ contain: view.contain === true }}>
        <Show when={props.card.cover} fallback={<view.icon size={22} />}>
          {(hash) => <img src={squareFileUrl(hash())} alt="" loading="lazy" />}
        </Show>
      </div>
      <div class="square-tile-text">
        <span class="square-name">{props.card.title}</span>
        <span class="square-desc">{props.card.author}</span>
      </div>
    </button>
  )
}

/**
 * 双列行中的一项：图标、标题与来源名、至多两行的简介，右侧为该类型的操作。
 * 操作的结果显示在本行，替换简介。需要详情才能判定的操作（`when`）只在详情页显示。
 */
function SquareRow(props: { card: SquareLocal; onOpen: (id: string) => void }) {
  const action = ACTIONS[props.card.kind]
  const runner = createActionRunner(props.card.id, action, () => props.card.installed)
  return (
    <div class="square-row">
      <button type="button" class="square-row-main" onClick={() => props.onOpen(props.card.id)}>
        <SquareIcon card={props.card} size={18} />
        <span class="square-row-text">
          <span class="square-row-title">
            <span class="square-name">{props.card.title}</span>
            <span class="square-source">{props.card.author}</span>
          </span>
          <Switch>
            <Match when={runner.result()}>
              {(r) => (
                <span class="square-desc" classList={{ bad: !r().ok }}>
                  {r().text}
                </span>
              )}
            </Match>
            <Match when={props.card.summary}>
              <span class="square-desc">{props.card.summary}</span>
            </Match>
          </Switch>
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
  )
}
