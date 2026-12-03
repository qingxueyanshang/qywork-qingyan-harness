import type { SquareCard } from '@qywork/core'
import { createResource, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { openLinkInPanel } from '../../lib/store/index.ts'
import { setSquareOpen, squareDetail } from '../../lib/store/square.ts'
import { LoadState } from '../settings/LoadState.tsx'
import { ACTIONS, createActionRunner } from './actions.ts'
import { SquareIcon } from './kinds.tsx'
import { PREVIEWS } from './previews.tsx'

/**
 * 条目详情：信息区（图标、标题、来源、该类型的操作与简介）与其下的内容预览，两区之间只以间距区分。返回入口在弹窗的标题行。
 * 详情经 `loaded` 读取，不要改为 `detail()`：读取中的 resource 会使外层的 Suspense 挂起，整个弹窗被移出文档再重新挂载。
 */
export function SquareItem(props: { id: string }) {
  const [detail, { refetch }] = createResource(() => squareDetail(props.id))
  suspendUntil(() => !detail.loading)

  return (
    <Show
      when={loaded(detail)}
      fallback={<LoadState error={detail.error} onRetry={() => void refetch()} />}
    >
      {(d) => {
        const action = ACTIONS[d().kind]
        const runner = createActionRunner(d().id, action, () => d().installed)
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
              <Show when={runner.result()}>
                {(r) => <p class={r().ok ? 'square-result' : 'square-error'}>{r().text}</p>}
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
 * 上传的条目只显示发布者名称。
 * 链接在右侧面板打开并关闭创作广场：弹窗打开期间内置浏览器让位于弹窗，不关闭时打开的页面不可见。
 */
function SourceLine(props: { card: SquareCard }) {
  const official = () => props.card.source !== 'upload'
  const name = () => (official() ? (props.card.repo ?? props.card.author) : props.card.author)
  const link = () => (official() ? props.card.homepage : null)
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
    </div>
  )
}
