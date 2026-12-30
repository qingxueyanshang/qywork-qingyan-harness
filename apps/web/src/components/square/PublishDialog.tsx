import type { SquareKind } from '@qywork/core'
import { For, type JSX, Match, onCleanup, onMount, Show, Switch } from 'solid-js'
import { closeOnBack } from '../../lib/back-stack.ts'
import { loaded } from '../../lib/resource.ts'
import { targetFeatures } from '../../lib/store/devices.ts'
import { explainApiError } from '../../lib/store/index.ts'
import {
  cancelSquarePublish,
  dismissSquarePublish,
  enterPublishDialog,
  minimizeSquarePublish,
  publishTask,
} from '../../lib/store/square.ts'
import { ConfirmDialog } from '../ConfirmDialog.tsx'
import { IconCheck, IconChevron, IconSearch, IconX } from '../Icons.tsx'
import { Skeleton } from '../settings/LoadState.tsx'
import { EmptyBox } from '../settings/Page.tsx'
import { KIND_VIEW } from './kinds.tsx'
import { FileThumb, PublishCover, SkinPreview } from './PublishCover.tsx'
import { PublishDoneView, PublishRunningView } from './PublishProgress.tsx'
import {
  createPublishController,
  FORMS,
  fileOption,
  type Option,
  titleOf,
} from './publish-state.ts'

/**
 * 发布窗口，打开在创作广场之上。固定尺寸（B9），依次承接填写、上传进度与提交成功确认三种状态。
 * - 作品与画布支持自定义封面；视频作品支持拖动选帧或上传自定义封面；插件、技能与 MCP 支持上传图标。
 * - 宽屏关闭使用右上角的叉（与 Escape），窄屏铺满全屏并由左上角返回按钮退出；底栏不再放「取消」「继续浏览」「转入后台」：
 *   上传期间关闭即转入后台继续上传，底栏只保留不同于关闭的「取消上传」（经确认后中止请求并保留表单）。
 * - 校验或云端拒绝时保留表单内容，并在窗口内完整显示多行错误说明。
 */
export function PublishDialog(props: {
  kind: SquareKind
  itemId?: string
  initialTitle?: string
  onDone: () => void
  onClose: () => void
}): JSX.Element {
  let dialog!: HTMLDialogElement
  const ctrl = createPublishController({
    kind: props.kind,
    ...(props.itemId ? { itemId: props.itemId } : {}),
    ...(props.initialTitle ? { initialTitle: props.initialTitle } : {}),
  })

  const activeTask = () => {
    const t = publishTask()
    if (!t || t.minimized) return null
    return t.phase === 'running' || t.phase === 'done' ? t : null
  }
  const isRunning = () => activeTask()?.phase === 'running'
  const isDone = () => activeTask()?.phase === 'done'

  const heading = () => {
    if (isRunning()) return `正在${titleOf(activeTask()!.kind)}`
    if (isDone()) return titleOf(activeTask()!.kind)
    return props.itemId ? '发布新版本' : titleOf(props.kind)
  }

  const closeSafely = () => {
    if (isRunning()) {
      minimizeSquarePublish()
      props.onClose()
      return
    }
    dismissSquarePublish()
    props.onClose()
  }

  /** 进入发布记录：刚提交的条目在记录中高亮，不再另发通知。 */
  const goMine = () => {
    dismissSquarePublish()
    props.onDone()
  }

  closeOnBack(
    () => true,
    () => closeSafely(),
  )
  onCleanup(enterPublishDialog())
  onMount(() => {
    dialog.showModal()
    if (props.kind === 'work') ctrl.searchWork('')
  })
  onCleanup(() => {
    dismissSquarePublish()
    dialog.close()
  })

  const workHits = () =>
    targetFeatures().office ? [...ctrl.media.hits(), ...ctrl.decks.hits()] : ctrl.media.hits()
  const workTypes = () => (targetFeatures().office ? '图片、视频或 PPTX' : '图片或视频')

  return (
    <dialog
      ref={dialog}
      class="square-publish-dialog"
      aria-label={heading()}
      onCancel={(e) => {
        e.preventDefault()
        if (ctrl.confirmCancel()) {
          ctrl.setConfirmCancel(false)
          return
        }
        closeSafely()
      }}
      onKeyDown={(e) => {
        // Escape 只关闭本窗口（上传期间转入后台），不关闭下层的创作广场。
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <header class="square-publish-head">
        <button
          class="icon-btn square-publish-back"
          type="button"
          aria-label="返回"
          onClick={closeSafely}
        >
          <IconChevron dir="left" size={16} stroke={1.8} />
        </button>
        <h2 class="square-publish-title">{heading()}</h2>
        <button
          class="icon-btn square-publish-close"
          type="button"
          aria-label={isRunning() ? '转入后台' : '关闭'}
          onClick={closeSafely}
        >
          <IconX size={15} />
        </button>
      </header>

      <Switch
        fallback={
          <form class="square-publish" onSubmit={(e) => void ctrl.submit(e)}>
            <div class="square-publish-body">
              <PublishCover kind={props.kind} ctrl={ctrl} />

              <section class="square-block">
                <h3 class="square-block-title">{ctrl.spec.label}</h3>
                <Switch
                  fallback={
                    <Choices
                      kind={props.kind}
                      options={loaded(ctrl.options)}
                      error={ctrl.options.error}
                      empty={`暂无${ctrl.spec.label}`}
                      picked={ctrl.form.picked}
                      onPick={ctrl.pickSource}
                    />
                  }
                >
                  <Match when={props.kind === 'skin'}>
                    <SkinPreview />
                  </Match>
                  <Match when={props.kind === 'work'}>
                    <label class="square-search square-publish-search">
                      <IconSearch size={14} />
                      <input
                        type="search"
                        aria-label="搜索文件"
                        placeholder={`搜索工作区中的${workTypes()}`}
                        spellcheck={false}
                        onInput={(e) => {
                          ctrl.pickSource('')
                          ctrl.searchWork(e.currentTarget.value)
                        }}
                      />
                    </label>
                    <Show
                      when={workHits().length > 0}
                      fallback={
                        <Show when={ctrl.workReady()} fallback={<Skeleton lines={2} />}>
                          <EmptyBox
                            label={
                              ctrl.workQuery().trim()
                                ? '未找到匹配的作品文件'
                                : `工作区暂无${workTypes()}文件`
                            }
                          />
                        </Show>
                      }
                    >
                      <div class="square-thumbs" role="listbox" aria-label="文件">
                        <For each={workHits()}>
                          {(path) => (
                            <button
                              type="button"
                              role="option"
                              class="square-thumb"
                              classList={{ selected: ctrl.form.picked === path }}
                              aria-selected={ctrl.form.picked === path}
                              onClick={() => ctrl.pickSource(path)}
                            >
                              <span class="square-thumb-img">
                                <FileThumb path={path} width={240} />
                              </span>
                              <span class="square-thumb-name">{fileOption(path).label}</span>
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </Match>
                </Switch>
              </section>

              <Show when={props.kind === 'work'}>
                <section class="square-block">
                  <h3 class="square-block-title">提示词（可选）</h3>
                  <textarea
                    class="square-editor"
                    aria-label="提示词"
                    placeholder="填写创作该作品使用的提示词，他人可在详情中一键复用"
                    rows={3}
                    value={ctrl.form.prompt}
                    onInput={(e) => ctrl.setForm('prompt', e.currentTarget.value)}
                  />
                </section>
              </Show>

              <Show when={ctrl.activeError()}>
                {(err) => (
                  <p class="square-publish-error" role="alert">
                    {err()}
                  </p>
                )}
              </Show>
            </div>

            <footer class="square-publish-foot">
              <span class="square-publish-meta">{ctrl.uploadSummary() ?? ctrl.missingHint()}</span>
              <button
                type="submit"
                class="btn-primary"
                disabled={ctrl.preparingCover() || Boolean(ctrl.inspectError())}
              >
                {ctrl.preparingCover() ? '准备中…' : props.itemId ? '发布新版本' : '发布'}
              </button>
            </footer>
          </form>
        }
      >
        <Match when={isRunning()}>
          <div class="square-publish">
            <div class="square-publish-body">
              <PublishRunningView task={activeTask()!} />
            </div>
            <footer class="square-publish-foot">
              <span class="square-publish-meta">关闭窗口后在后台继续上传</span>
              <button type="button" class="btn-ghost" onClick={() => ctrl.setConfirmCancel(true)}>
                取消上传
              </button>
            </footer>
          </div>
        </Match>

        <Match when={isDone()}>
          <div class="square-publish">
            <div class="square-publish-body center">
              <PublishDoneView task={activeTask()!} />
            </div>
            <footer class="square-publish-foot">
              <span class="square-publish-meta" />
              <button type="button" class="btn-primary" onClick={goMine}>
                查看发布记录
              </button>
            </footer>
          </div>
        </Match>
      </Switch>
      <ConfirmDialog
        open={ctrl.confirmCancel()}
        title="取消本次发布？"
        message="将立即中止上传并丢弃已传输的数据，已填写的表单内容会保留。"
        confirmLabel="中止上传"
        danger
        onConfirm={() => {
          ctrl.setConfirmCancel(false)
          cancelSquarePublish()
        }}
        onCancel={() => ctrl.setConfirmCancel(false)}
      />
    </dialog>
  )
}

/**
 * 本机内容的选择卡片：单选，选中的一张以强调色描边并带勾选标记。
 * `options` 为 undefined 时为读取中，`error` 为读取失败的原因。
 */
function Choices(props: {
  kind: SquareKind
  options: Option[] | undefined
  error?: unknown
  empty: string
  picked: string
  onPick: (value: string) => void
}) {
  const view = KIND_VIEW[props.kind]
  return (
    <Show
      when={props.options}
      fallback={
        props.error ? (
          <p class="square-error">{explainApiError(props.error, '读取失败')}</p>
        ) : (
          <Skeleton lines={2} />
        )
      }
    >
      {(list) => (
        <Show when={list().length > 0} fallback={<EmptyBox label={props.empty} />}>
          <div class="square-choices" role="listbox" aria-label={FORMS[props.kind].label}>
            <For each={list()}>
              {(o) => (
                <button
                  type="button"
                  role="option"
                  class="square-choice"
                  classList={{ selected: props.picked === o.value }}
                  aria-selected={props.picked === o.value}
                  onClick={() => props.onPick(o.value)}
                >
                  <span class="square-icon" classList={{ contain: view.contain === true }}>
                    <Show
                      when={o.cover}
                      fallback={
                        <view.icon
                          size={16}
                          {...(view.iconClass ? { class: view.iconClass } : {})}
                        />
                      }
                    >
                      {(src) => <img src={src()} alt="" loading="lazy" />}
                    </Show>
                  </span>
                  <span class="square-row-text">
                    <span class="square-name">{o.label}</span>
                    <Show when={o.detail}>{(d) => <span class="square-desc">{d()}</span>}</Show>
                  </span>
                  <Show when={props.picked === o.value}>
                    <IconCheck size={16} class="square-choice-check" />
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
      )}
    </Show>
  )
}
