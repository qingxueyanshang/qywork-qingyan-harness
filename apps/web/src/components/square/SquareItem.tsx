import type { SquareDetail, SquareMetaByKind } from '@qywork/core'
import { createEffect, createResource, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { openLinkInPanel } from '../../lib/store/index.ts'
import { formatBytes, setSquareOpen, squareDetail } from '../../lib/store/square.ts'
import { LoadState } from '../settings/LoadState.tsx'
import { ACTIONS, createActionRunner } from './actions.ts'
import { SquareIcon } from './kinds.tsx'
import { PREVIEWS } from './previews.tsx'

const WORK_FORMAT_LABEL: Record<SquareMetaByKind['work']['format'], string> = {
  image: '图片',
  video: '视频',
  pptx: '演示文稿',
}

/** 详情页中展示的内容摘要角标（格式、页数、文件数与总大小）。 */
function contentMetaChip(d: SquareDetail): string | null {
  if (d.kind === 'work') {
    const fmt = (d.meta as SquareMetaByKind['work']).format
    if (fmt === 'pptx') {
      const pages = d.files.filter((f) => f.path.startsWith('pages/')).length
      return pages > 0 ? `PPT · ${pages} 页` : 'PPT'
    }
    return WORK_FORMAT_LABEL[fmt]
  }
  if (d.kind === 'pet') {
    const frames = d.files.filter((f) => f.path !== 'pet.json').length
    return frames > 0 ? `${frames} 帧动画` : null
  }
  if (d.files.length > 0) {
    const total = d.files.reduce((sum, f) => sum + f.size, 0)
    return total > 0
      ? `${d.files.length} 个文件 · ${formatBytes(total)}`
      : `${d.files.length} 个文件`
  }
  return null
}

/** 详情骨架屏：包含图标位、标题行与内容区占位。 */
function DetailSkeleton() {
  return (
    <output class="square-detail-skeleton" aria-label="读取详情">
      <div class="square-detail-skeleton-head">
        <span class="square-skeleton-avatar" />
        <div class="square-skeleton-lines">
          <span class="skeleton-line" />
          <span class="skeleton-line short" />
        </div>
      </div>
      <span class="square-skeleton-media" />
    </output>
  )
}

/**
 * 条目详情：信息区、操作进度/结果状态带与内容预览。
 * 详情经 `loaded` 读取，避免外层 Suspense 挂起。
 */
export function SquareItem(props: { id: string; onTitle?: (title: string) => void }) {
  const [detail, { refetch }] = createResource(() => squareDetail(props.id))
  suspendUntil(() => !detail.loading)

  createEffect(() => {
    const d = loaded(detail)
    if (d) props.onTitle?.(d.title)
  })

  return (
    <Show
      when={loaded(detail)}
      fallback={
        detail.error ? (
          <LoadState error={detail.error} onRetry={() => void refetch()} />
        ) : (
          <DetailSkeleton />
        )
      }
    >
      {(d) => {
        const action = ACTIONS[d().kind]
        const runner = createActionRunner(d().id, d().kind, d().title, action, () => d().installed)
        return (
          <div class="square-detail">
            <div class="square-detail-head">
              <div class="square-detail-top">
                <SquareIcon card={d()} size={22} />
                <div class="square-detail-id">
                  <h3 class="square-detail-title">{d().title}</h3>
                  <SourceLine card={d()} />
                </div>
                <Show when={!action.when || action.when(d())}>
                  <button
                    type="button"
                    class="btn-primary sm"
                    disabled={runner.disabled()}
                    onClick={() => void runner.run(() => Promise.resolve(d()))}
                  >
                    {runner.label()}
                  </button>
                </Show>
              </div>

              <Show when={runner.busy()}>
                <div class="square-detail-status busy">
                  <span>{runner.progressLabel()}</span>
                  <div class="square-bar">
                    <div
                      class="square-bar-fill"
                      classList={{ indeterminate: (runner.op()?.totalBytes ?? 0) <= 0 }}
                      style={
                        (runner.op()?.totalBytes ?? 0) > 0
                          ? { width: `${runner.percent()}%` }
                          : undefined
                      }
                    />
                  </div>
                </div>
              </Show>

              <Show when={!runner.busy() && runner.result()}>
                {(r) => (
                  <output class={`square-detail-status ${r().tone}`}>
                    <div class="square-row-status-line">
                      <span class="square-row-status-text">{r().text}</span>
                      <Show when={r().actionLabel && r().onAction}>
                        <button
                          type="button"
                          class="square-status-link"
                          onClick={() => r().onAction?.()}
                        >
                          {r().actionLabel}
                        </button>
                      </Show>
                      <Show when={!r().ok}>
                        <button
                          type="button"
                          class="square-status-link"
                          onClick={() => void runner.run(() => Promise.resolve(d()))}
                        >
                          重试
                        </button>
                      </Show>
                    </div>
                  </output>
                )}
              </Show>

              <Show when={d().summary}>
                <p class="square-summary">{d().summary}</p>
              </Show>
            </div>
            <div class="square-detail-body">{PREVIEWS[d().kind](d())}</div>
          </div>
        )
      }}
    </Show>
  )
}

/**
 * 来源行。官方收录（`source` 不是 `upload`）显示「官方收录」与来源（仓库或来源名称，有地址时为链接）；
 * 上传的条目只显示发布者名称。链接在右侧面板打开并关闭创作广场。
 */
function SourceLine(props: { card: SquareDetail }) {
  const official = () => props.card.source !== 'upload'
  const name = () => (official() ? (props.card.repo ?? props.card.author) : props.card.author)
  const link = () => (official() ? props.card.homepage : null)
  const chip = () => contentMetaChip(props.card)
  return (
    <div class="square-detail-meta">
      <Show when={official()}>
        <span class="square-official">官方收录</span>
      </Show>
      <Show when={link()} fallback={<span>{name()}</span>}>
        {(href) => (
          <a
            href={href()}
            onClick={(e) => {
              e.preventDefault()
              openLinkInPanel(href())
              setSquareOpen(false)
            }}
          >
            {name()}
          </a>
        )}
      </Show>
      <Show when={props.card.license}>{(license) => <span>· {license()}</span>}</Show>
      <span>· 版本 {props.card.version}</span>
      <Show when={chip()}>{(c) => <span class="square-meta-chip">{c()}</span>}</Show>
    </div>
  )
}
