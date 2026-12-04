import type { SquareDetail, SquareMetaByKind } from '@qywork/core'
import { createResource, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { openLinkInPanel } from '../../lib/store/index.ts'
import { formatBytes, setSquareOpen, squareDetail } from '../../lib/store/square.ts'
import { LoadState } from '../settings/LoadState.tsx'
import { ActionButton, ActionStatus } from './ActionControls.tsx'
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

/** 详情占位：与信息区同形（图标、标题与来源行、简介），读取完成时信息区不发生位移。 */
function DetailSkeleton() {
  return (
    <output class="square-detail square-skeleton" aria-label="读取中">
      <div class="square-detail-top">
        <span class="square-icon square-skel" />
        <div class="square-detail-id">
          <span class="square-skel line title" />
          <span class="square-skel line short" />
        </div>
      </div>
      <span class="square-skel line" />
      <span class="square-skel block" />
    </output>
  )
}

/**
 * 条目详情：信息区、操作的状态行与内容预览。条目名称只在信息区显示一次，标题行只有返回。
 * 详情经 `loaded` 读取，避免外层 Suspense 挂起。
 */
export function SquareItem(props: { id: string }) {
  const [detail, { refetch }] = createResource(() => squareDetail(props.id))
  suspendUntil(() => !detail.loading)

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
        const run = () => void runner.run(() => Promise.resolve(d()))
        return (
          <div class="square-detail">
            <div class="square-detail-top">
              <SquareIcon card={d()} size={22} />
              <div class="square-detail-id">
                <h3 class="square-detail-title">{d().title}</h3>
                <SourceLine card={d()} />
              </div>
              <Show when={!action.when || action.when(d())}>
                <ActionButton
                  runner={runner}
                  kind={d().kind}
                  title={d().title}
                  primary
                  onRun={run}
                />
              </Show>
            </div>
            <ActionStatus runner={runner} onRetry={run} />
            <Show when={d().summary}>
              <p class="square-summary">{d().summary}</p>
            </Show>
            {PREVIEWS[d().kind](d())}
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
