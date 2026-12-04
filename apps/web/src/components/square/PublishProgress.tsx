/**
 * 发布窗口的进度流与提交成功确认页。进度条、状态点与成功徽标均使用系统强调色变量
 * （`--accent` / `--accent-soft` / `--accent-fg`），与主题保持一致。
 */

import { SQUARE_KIND_LABEL, type SquarePublishStage } from '@qywork/core'
import { Show } from 'solid-js'
import { formatBytes, type SquarePublishTask } from '../../lib/store/square.ts'
import { IconCheck, IconSpinner } from '../Icons.tsx'
import { KIND_VIEW } from './kinds.tsx'

const STAGE_ORDER: Record<SquarePublishStage, number> = {
  prepare: 0,
  upload: 1,
  finalize: 2,
}

/** 步骤圆点：已完成显示勾号，进行中显示旋转指示器，未开始显示序号。 */
function StepDot(props: { index: number; current: number }) {
  const state = () =>
    props.current > props.index ? 'done' : props.current === props.index ? 'active' : 'todo'
  return (
    <span class={`square-step-dot ${state()}`}>
      <Show when={state() === 'done'}>
        <IconCheck size={11} stroke={2.2} />
      </Show>
      <Show when={state() === 'active'}>
        <IconSpinner size={12} />
      </Show>
      <Show when={state() === 'todo'}>{props.index + 1}</Show>
    </span>
  )
}

/** 发布进行中的三步进度视图。 */
export function PublishRunningView(props: { task: SquarePublishTask }) {
  const view = () => KIND_VIEW[props.task.kind]
  const current = () => STAGE_ORDER[props.task.stage]
  const percent = () => {
    if (props.task.stage === 'finalize') return 100
    if (props.task.total <= 0) return 0
    return Math.min(100, Math.round((props.task.loaded / props.task.total) * 100))
  }

  return (
    <div class="square-progress-view">
      <div class="square-progress-summary">
        <span class="square-progress-thumb">
          <Show
            when={props.task.thumb}
            fallback={(() => {
              const V = view().icon
              return <V size={20} {...(view().iconClass ? { class: view().iconClass } : {})} />
            })()}
          >
            {(src) => <img src={src()} alt="" />}
          </Show>
        </span>
        <div class="square-progress-head">
          <span class="square-name">{props.task.title}</span>
          <span class="square-desc">
            {SQUARE_KIND_LABEL[props.task.kind]}
            {props.task.itemId ? ' · 发布新版本' : ''}
          </span>
        </div>
        <Show when={props.task.stage !== 'prepare'}>
          <span class="square-progress-pct">{percent()}%</span>
        </Show>
      </div>

      <ol class="square-steps">
        <li class="square-step" classList={{ active: current() === 0, done: current() > 0 }}>
          <StepDot index={0} current={current()} />
          <div class="square-step-body">
            <div class="square-step-title">整理与校验快照</div>
            <div class="square-step-desc">
              {current() === 0 ? props.task.detail : '快照与封面校验通过'}
            </div>
          </div>
        </li>

        <li class="square-step" classList={{ active: current() === 1, done: current() > 1 }}>
          <StepDot index={1} current={current()} />
          <div class="square-step-body">
            <div class="square-step-row">
              <span class="square-step-title">上传快照文件</span>
              <Show when={props.task.total > 0 && current() >= 1}>
                <span class="square-step-stat">
                  {formatBytes(props.task.loaded)} / {formatBytes(props.task.total)}
                  <Show when={current() === 1 && props.task.speed > 0}>
                    {` · ${formatBytes(props.task.speed)}/s`}
                  </Show>
                </span>
              </Show>
            </div>
            <Show when={current() === 1}>
              <div
                class="square-bar"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent()}
              >
                <div
                  class="square-bar-fill"
                  classList={{ indeterminate: props.task.total <= 0 }}
                  style={props.task.total > 0 ? { width: `${percent()}%` } : undefined}
                />
              </div>
            </Show>
            <Show when={current() !== 1}>
              <div class="square-step-desc">
                {current() > 1 ? '已上传全部文件' : '等待校验完成'}
              </div>
            </Show>
          </div>
        </li>

        <li class="square-step" classList={{ active: current() === 2 }}>
          <StepDot index={2} current={current()} />
          <div class="square-step-body">
            <div class="square-step-title">提交审核</div>
            <div class="square-step-desc">
              {current() === 2 ? '正在核验并写入审核队列' : '等待上传完成'}
            </div>
          </div>
        </li>
      </ol>

      <p class="square-progress-note">可点击「转入后台」继续其他操作，完成后将在右下角通知。</p>
    </div>
  )
}

/** 发布成功确认页：全部主色与勾号徽标均匹配系统强调色。 */
export function PublishDoneView(props: { task: SquarePublishTask }) {
  return (
    <div class="square-done-card">
      <span class="square-done-badge" aria-hidden="true">
        <IconCheck size={20} stroke={2.2} />
      </span>
      <h3 class="square-done-title">已提交审核</h3>
      <p class="square-done-desc">
        「{props.task.title}」（{SQUARE_KIND_LABEL[props.task.kind]} · 版本{' '}
        {props.task.result?.version ?? 1}）已进入审核队列，审核通过后将自动上架创作广场。
      </p>
      <span class="square-done-hint">可在「发布记录」随时查看审核进度</span>
    </div>
  )
}
