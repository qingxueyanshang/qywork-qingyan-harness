import {
  SQUARE_KIND_LABEL,
  SQUARE_STATUS_LABEL,
  type SquareKind,
  type SquareMineItem,
} from '@qywork/core'
import { createEffect, createResource, createSignal, For, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { explainApiError } from '../../lib/store/index.ts'
import {
  mineHighlight,
  mySquareItems,
  removeSquareItem,
  setMineSummary,
} from '../../lib/store/square.ts'
import { ConfirmDialog } from '../ConfirmDialog.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import { EmptyBox, EntryCard } from '../settings/Page.tsx'

/** 读取中的占位行数：与常见的记录条数相近，读取完成时不发生位移。 */
const SKELETON_ROWS = 3

/**
 * 本人发布的条目：按审核状态分层标识（待审核、已上架、已有上架版本、已驳回），高亮刚提交的条目。
 * 下架经确认后该行进入「下架中…」禁用态，完成后从列表移除；失败原因显示在该行。
 * 结果只显示在该行，不另发通知；发布入口只有标题行右侧的「发布」一处。
 */
export function MineList(props: {
  revision: number
  onRevise: (id: string, kind: SquareKind, title: string) => void
}) {
  const [items, { refetch }] = createResource(
    () => props.revision,
    () => mySquareItems(),
  )
  suspendUntil(() => !items.loading)
  const [removing, setRemoving] = createSignal<SquareMineItem | null>(null)
  const [busyIds, setBusyIds] = createSignal<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = createSignal<Readonly<Record<string, string>>>({})

  createEffect(() => {
    const list = loaded(items)
    if (!list) return
    setMineSummary({
      pending: list.filter((i) => i.status === 'pending').length,
      rejected: list.filter((i) => i.status === 'rejected').length,
    })
  })

  const setBusy = (id: string, on: boolean) =>
    setBusyIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const doRemove = (item: SquareMineItem) => {
    if (busyIds().has(item.id)) return
    setErrors(({ [item.id]: _, ...rest }) => rest)
    setBusy(item.id, true)
    void removeSquareItem(item.id)
      .then(() => refetch())
      .catch((e: unknown) =>
        setErrors((all) => ({ ...all, [item.id]: explainApiError(e, '下架失败') })),
      )
      .finally(() => setBusy(item.id, false))
  }

  return (
    <>
      <Show
        when={loaded(items)}
        fallback={
          <Show when={items.error} fallback={<MineSkeleton />}>
            <LoadState error={items.error} onRetry={() => void refetch()} />
          </Show>
        }
      >
        {(list) => (
          <Show when={list().length > 0} fallback={<EmptyBox label="暂无发布记录" />}>
            <div class="entry-list">
              <For each={list()}>
                {(item) => {
                  const busy = () => busyIds().has(item.id)
                  return (
                    <div
                      class="square-mine-item"
                      classList={{ highlighted: mineHighlight() === item.id }}
                    >
                      <EntryCard
                        name={item.title}
                        badge={
                          <span class="square-mine-tags">
                            <span class={`square-status-pill ${item.status}`}>
                              {SQUARE_STATUS_LABEL[item.status]}
                            </span>
                            <Show when={item.listed && item.status !== 'approved'}>
                              <span class="square-status-pill listed">已有上架版本</span>
                            </Show>
                          </span>
                        }
                        desc={`${SQUARE_KIND_LABEL[item.kind]} · 版本 ${item.version}`}
                        actions={
                          <span class="square-mine-actions">
                            <Show when={item.status !== 'pending'}>
                              <button
                                type="button"
                                class="btn-ghost"
                                disabled={busy()}
                                onClick={() => props.onRevise(item.id, item.kind, item.title)}
                              >
                                发布新版本
                              </button>
                            </Show>
                            <button
                              type="button"
                              class="btn-ghost danger-text"
                              disabled={busy()}
                              onClick={() => setRemoving(item)}
                            >
                              {busy() ? '下架中…' : '下架'}
                            </button>
                          </span>
                        }
                      >
                        <Show when={item.note}>
                          {(note) => <div class="entry-extra bad">{note()}</div>}
                        </Show>
                        <Show when={errors()[item.id]}>
                          {(msg) => <div class="entry-extra bad">{msg()}</div>}
                        </Show>
                      </EntryCard>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
        )}
      </Show>
      <ConfirmDialog
        open={removing() !== null}
        title={`下架「${removing()?.title ?? ''}」？`}
        message={
          removing()?.listed
            ? '该条目将从创作广场与发布记录中移除，其他用户无法再浏览或安装，此操作不可撤销。'
            : '该条目及审核记录将被永久移除，此操作不可撤销。'
        }
        confirmLabel="下架"
        danger
        onConfirm={() => {
          const item = removing()
          setRemoving(null)
          if (item) doRemove(item)
        }}
        onCancel={() => setRemoving(null)}
      />
    </>
  )
}

/** 与记录行同形的占位。 */
function MineSkeleton() {
  return (
    <output class="entry-list square-skeleton" aria-label="读取中">
      <For each={Array.from({ length: SKELETON_ROWS })}>
        {() => (
          <div class="entry-card square-mine-skel">
            <span class="square-skel line" />
            <span class="square-skel line short" />
          </div>
        )}
      </For>
    </output>
  )
}
