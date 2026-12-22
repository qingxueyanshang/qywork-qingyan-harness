/** 生成卡的内容区：生成中、待取回、失败、缺失与结果各状态，以及切换版本的角标。 */

import {
  type CanvasGenerateNode,
  CHECK_SUBMISSION_NOTICE,
  canvasRunLabel,
  retryCauseText,
} from '@qywork/core'
import { Match, Show, Switch } from 'solid-js'
import { IconChevron } from '../../Icons.tsx'
import { useCanvas } from '../board/context.ts'
import { KindIcon } from '../kinds.tsx'
import { clock } from '../Player.tsx'
import { Media } from './Media.tsx'

export const currentOf = (n: CanvasGenerateNode) => n.versions.find((v) => v.id === n.current)

function TaskNotice(p: { nodeId: string; version?: string | undefined; retrieving?: boolean }) {
  const canvas = useCanvas()
  const message = () => p.version && canvas.taskInfo(p.nodeId, p.version).message
  return (
    <output class="canvas-task-notice" onPointerDown={(e) => e.stopPropagation()}>
      <strong>
        {p.retrieving ? '上次等待结束原因' : message() ? '本次等待已结束' : '原任务待取回'}
      </strong>
      <span>{message() || '已保留原任务，取回会继续查询结果。'}</span>
    </output>
  )
}

export function GenerateBody(p: { node: CanvasGenerateNode; selected: boolean }) {
  const canvas = useCanvas()
  const st = () => canvas.view()?.states[p.node.id]
  const running = () => {
    const s = st()
    if (s?.state !== 'running') return null
    if (!s.version || s.version === p.node.current) return s
    // 新生成的进度可能先于占位版本到达；版本已在列表中时以用户选择为准。
    return s.action === 'run' && !p.node.versions.some((v) => v.id === s.version) ? s : null
  }
  const pending = () => {
    const s = st()
    if (s?.state === 'pending') return s
    const v = currentOf(p.node)
    return v?.path.endsWith('.task.json') ? { version: v.id } : null
  }
  const failed = () => {
    const s = st()
    return (s?.state === 'failed' || s?.state === 'unknown') && !p.node.versions.length ? s : null
  }
  const current = () => currentOf(p.node)
  const retryFailure = () => {
    const state = st()
    const version = current()
    return (state?.state === 'failed' || state?.state === 'unknown') &&
      version &&
      !version.path.endsWith('.task.json')
      ? state
      : null
  }
  const retrievalMessage = () => {
    const s = running()
    const version = s?.version ?? p.node.current
    return s?.action === 'retrieve' && version
      ? canvas.taskInfo(p.node.id, version).message
      : undefined
  }
  const index = () => p.node.versions.findIndex((v) => v.id === p.node.current) + 1
  return (
    <div class="canvas-generate-body">
      <Switch
        fallback={
          <div class="canvas-media canvas-slot empty">
            <KindIcon kind={p.node.output} size={22} stroke={1.6} />
          </div>
        }
      >
        <Match when={running()}>
          {(s) => (
            <div
              class="canvas-media canvas-slot"
              classList={{ 'with-task-notice': !!retrievalMessage() }}
            >
              <div class="canvas-task-progress">
                <div class="canvas-live">
                  <span class="canvas-snake">
                    <span />
                    <span />
                    <span />
                    <span />
                    <span />
                  </span>
                  <span
                    class="phase"
                    data-tip={
                      s().retry
                        ? retryCauseText(s().retry!.reason)
                        : s().phase === 'checking'
                          ? CHECK_SUBMISSION_NOTICE
                          : s().taskId
                            ? `查询编号：${s().taskId}`
                            : undefined
                    }
                  >
                    {canvasRunLabel(p.node.output, s())}
                  </span>
                  <span class="time" data-tip="本次等待用时">
                    {clock(canvas.now() - s().startedAt)}
                  </span>
                </div>
              </div>
              <Show when={retrievalMessage()}>
                <TaskNotice nodeId={p.node.id} version={s().version ?? p.node.current} retrieving />
              </Show>
            </div>
          )}
        </Match>
        <Match when={pending()}>
          {(s) => (
            <div class="canvas-media canvas-slot with-task-notice">
              <div class="canvas-task-progress">
                <button
                  class="canvas-ghost"
                  type="button"
                  data-tip={canvas.taskInfo(p.node.id, s().version).details}
                  onClick={() => canvas.retrieve(p.node.id, s().version)}
                >
                  取回
                </button>
              </div>
              <TaskNotice nodeId={p.node.id} version={s().version} />
            </div>
          )}
        </Match>
        <Match when={failed()}>
          {(s) => (
            <div class="canvas-media canvas-slot">
              <KindIcon kind={p.node.output} size={22} />
              <span
                class="error"
                classList={{ unknown: s().state === 'unknown' }}
                role={s().state === 'unknown' ? 'status' : 'alert'}
              >
                {s().message}
              </span>
            </div>
          )}
        </Match>
        <Match when={st()?.state === 'missing'}>
          <div class="canvas-missing">
            <span class="label">缺失</span>
          </div>
        </Match>
        <Match when={current()}>
          {(v) => (
            <div class="canvas-media" style={{ overflow: 'hidden' }}>
              <Media
                nodeId={p.node.id}
                path={v().path}
                kind={p.node.output}
                w={p.node.w}
                h={p.node.h}
                controls={p.selected}
              />
            </div>
          )}
        </Match>
      </Switch>
      <Show when={retryFailure()}>
        {(failure) => (
          <details
            class="canvas-badge canvas-retry-failure"
            on:pointerdown={(e) => e.stopPropagation()}
            on:dblclick={(e) => e.stopPropagation()}
            on:click={(e) => e.stopPropagation()}
          >
            <summary>{failure().state === 'unknown' ? '本次结果未知' : '本次生成失败'}</summary>
            <div>{failure().message}</div>
          </details>
        )}
      </Show>
      <Show when={p.node.versions.length > 1}>
        <button
          class="canvas-badge version"
          type="button"
          aria-label={`切换版本（${index()} / ${p.node.versions.length}）`}
          onClick={(e) =>
            canvas.setMenu({ kind: 'version', anchor: e.currentTarget, nodeId: p.node.id })
          }
        >
          {index()} / {p.node.versions.length}
          <IconChevron size={10} />
        </button>
      </Show>
    </div>
  )
}
