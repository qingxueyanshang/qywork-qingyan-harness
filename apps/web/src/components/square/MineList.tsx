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
  pushSquareNotice,
  removeSquareItem,
  setMineSummary,
} from '../../lib/store/square.ts'
import { ConfirmDialog } from '../ConfirmDialog.tsx'
import { LoadState } from '../settings/LoadState.tsx'
import { EmptyBox, EntryCard } from '../settings/Page.tsx'

/**
 * 本人发布的条目：按审核状态分层标识（待审核、已上架、双版本并存、已驳回），高亮刚提交的条目。
 * 下架经二次确认并进入禁用「下架中…」态防止连点，完成后刷新并弹全局提示。
 */
export function MineList(props: {
  revision: number
  onPublish: () => void
  onRevise: (id: string, kind: SquareKind, title: string) => void
}) {
  const [items, { refetch }] = createResource(
    () => props.revision,
    () => mySquareItems(),
  )
  suspendUntil(() => !items.loading)
  const [removing, setRemoving] = createSignal<SquareMineItem | null>(null)
  const [removingIds, setRemovingIds] = createSignal<ReadonlySet<string>>(new Set())
  const [error, setError] = createSignal('')

  createEffect(() => {
    const list = loaded(items)
    if (!list) return
    setMineSummary({
      pending: list.filter((i) => i.status === 'pending').length,
      rejected: list.filter((i) => i.status === 'rejected').length,
    })
  })

  const doRemove = (item: SquareMineItem) => {
    if (removingIds().has(item.id)) return
    setError('')
    setRemovingIds((prev) => new Set([...prev, item.id]))
    void removeSquareItem(item.id)
      .then(async () => {
        await refetch()
        pushSquareNotice({
          tone: 'accent',
          title: `已下架「${item.title}」`,
        })
      })
      .catch((e: unknown) => {
        const msg = explainApiError(e, '下架失败')
        setError(msg)
        pushSquareNotice({ tone: 'danger', title: `下架「${item.title}」失败`, detail: msg })
      })
      .finally(() => {
        setRemovingIds((prev) => {
          const next = new Set(prev)
          next.delete(item.id)
          return next
        })
      })
  }

  return (
    <>
      <Show when={error()}>{(m) => <p class="square-error">{m()}</p>}</Show>
      <Show
        when={loaded(items)}
        fallback={<LoadState error={items.error} onRetry={() => void refetch()} />}
      >
        {(list) => (
          <Show
            when={list().length > 0}
            fallback={
              <EmptyBox
                label="暂无发布记录"
                actions={
                  <button type="button" class="btn-primary sm" onClick={props.onPublish}>
                    去发布
                  </button>
                }
              />
            }
          >
            <div class="entry-list">
              <For each={list()}>
                {(item) => {
                  const busy = () => removingIds().has(item.id)
                  const highlighted = () => mineHighlight() === item.id
                  return (
                    <div class="square-mine-item" classList={{ highlighted: highlighted() }}>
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
                                class="btn-ghost sm"
                                disabled={busy()}
                                onClick={() => props.onRevise(item.id, item.kind, item.title)}
                              >
                                发布新版本
                              </button>
                            </Show>
                            <button
                              type="button"
                              class="btn-ghost sm danger-text"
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
            ? '下架后该条目将从创作广场与发布记录中移除，其他用户将无法继续浏览或安装，此操作不可撤销。'
            : '下架后该条目及审核记录将被永久移除，此操作不可撤销。'
        }
        confirmLabel="确认下架"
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
