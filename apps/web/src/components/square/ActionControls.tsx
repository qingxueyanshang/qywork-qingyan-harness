/**
 * 条目操作的按钮、状态行与进度条，列表行、详情页、左栏任务卡与发布窗口共用。
 *
 * - 按钮：安装（导入、添加、应用）；插件、技能与 MCP 已安装时为「卸载」，经确认后执行。
 * - 状态行：进行中的进度，或本次操作的结果与后续入口（打开画布、前往配置、重试）。
 *   结果只显示在这一处，创作广场打开期间不另发通知。
 */

import type { SquareKind } from '@qywork/core'
import { createSignal, Show } from 'solid-js'
import { squareActionAvailable } from '../../lib/store/square.ts'
import { ConfirmDialog } from '../ConfirmDialog.tsx'
import type { ActionRunner } from './actions.ts'

/** 卸载确认框中的后果说明，按类型。 */
const UNINSTALL_NOTE: Partial<Record<SquareKind, string>> = {
  plugin: '将从全局插件目录删除该插件，重启后生效。',
  skill: '将从全局技能目录删除该技能。',
  mcp: '将从全局 mcp.json 移除该服务的配置。',
}

/** 进度条：`percent` 为 null 时为不确定进度。 */
export function ProgressBar(props: { percent: number | null }) {
  return (
    <div
      class="square-bar"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      {...(props.percent !== null ? { 'aria-valuenow': props.percent } : {})}
    >
      <div
        class="square-bar-fill"
        classList={{ indeterminate: props.percent === null }}
        style={props.percent !== null ? { width: `${props.percent}%` } : undefined}
      />
    </div>
  )
}

/** 条目的操作按钮。`primary` 时安装为主按钮；卸载始终为次要按钮。 */
export function ActionButton(props: {
  runner: ActionRunner
  kind: SquareKind
  title: string
  primary?: boolean
  onRun: () => void
}) {
  const [confirming, setConfirming] = createSignal(false)
  return (
    <Show when={squareActionAvailable(props.kind)}>
      <button
        type="button"
        class={props.primary && !props.runner.canUninstall() ? 'btn-primary' : 'btn-ghost'}
        disabled={props.runner.disabled()}
        onClick={() => (props.runner.canUninstall() ? setConfirming(true) : props.onRun())}
      >
        {props.runner.label()}
      </button>
      <ConfirmDialog
        open={confirming()}
        title={`卸载「${props.title}」？`}
        message={UNINSTALL_NOTE[props.kind]}
        confirmLabel="卸载"
        danger
        onConfirm={() => {
          setConfirming(false)
          void props.runner.uninstall()
        }}
        onCancel={() => setConfirming(false)}
      />
    </Show>
  )
}

/** 操作的状态行：进行中为进度，结束后为结果；没有进行中的操作与结果时不占位。 */
export function ActionStatus(props: { runner: ActionRunner; onRetry: () => void }) {
  const op = () => props.runner.op()
  const retry = () => (op()?.mode === 'uninstall' ? void props.runner.uninstall() : props.onRetry())
  return (
    <Show
      when={props.runner.busy()}
      fallback={
        <Show when={props.runner.result()}>
          {(r) => (
            <output class={`square-status ${r().tone}`}>
              <span class="square-status-dot" aria-hidden="true" />
              <span class="square-status-text">{r().text}</span>
              <Show when={r().actionLabel && r().onAction}>
                <button type="button" class="square-status-link" onClick={() => r().onAction?.()}>
                  {r().actionLabel}
                </button>
              </Show>
              <Show when={!r().ok && squareActionAvailable(op()!.kind)}>
                <button type="button" class="square-status-link" onClick={retry}>
                  重试
                </button>
              </Show>
            </output>
          )}
        </Show>
      }
    >
      <output class="square-status busy">
        <span class="square-status-text">{props.runner.progressLabel()}</span>
        <ProgressBar
          percent={
            op()?.mode === 'install' && (op()?.totalBytes ?? 0) > 0 ? props.runner.percent() : null
          }
        />
      </output>
    </Show>
  )
}
