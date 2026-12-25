import type { ConversationUsageResponse } from '@qywork/core'
import type { JSX } from 'solid-js'
import {
  createComputed,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  Show,
} from 'solid-js'
import {
  ChargeState,
  hasSettledCharges,
  onConversationUsage,
  readConversationUsage,
  SettledRuns,
  UsageScope,
} from '../lib/conversation-usage.ts'
import { delegationStatus } from '../lib/render-items.ts'
import { createHeld, loaded } from '../lib/resource.ts'
import {
  type ConversationView,
  conversationRunClosed,
  isConversationRunning,
  state,
  viewOf,
  workspace,
} from '../lib/store/index.ts'
import { ConversationIndex } from './ConversationIndex.tsx'
import { NoticeCard } from './NoticeCard.tsx'
import { Skeleton } from './settings/LoadState.tsx'
import { ConversationHistoryBoundary } from './transcript/ConversationHistoryBoundary.tsx'
import { createConversationScroll } from './transcript/conversation-scroll.ts'
import { createRunProgress, LiveRunBar } from './transcript/status/LiveRunBar.tsx'
import { failureSummary } from './transcript/status/run-failure.ts'
import { TranscriptRows } from './transcript/TranscriptRows.tsx'

/**
 * 一条会话的完整视口。主会话与右侧子会话只在宽度、留白与附加提示上不同；历史、
 * 正文、流式判定、滚动状态机与运行条都在此渲染，避免两处实现不一致。
 */
export function ConversationStream(props: {
  conversationId: string | null
  view: ConversationView
  live: () => boolean
  closed: () => boolean
  variant: 'main' | 'panel'
  loadingProject?: boolean
  leading?: JSX.Element
  trailing?: JSX.Element
}) {
  const follow = createConversationScroll(() => props.conversationId)
  const items = () => props.view.transcript
  const main = () => props.variant === 'main'
  const switching = () => main() && props.conversationId !== state.activeConversation
  // 慢请求才显示进度条，本机一两帧内完成的切换不闪动。
  const slow = createHeld(switching, () => !switching())
  const [charges, { mutate }] = createResource(
    () => {
      const id = props.conversationId
      if (!id) return false
      const usage = props.view.usage
      const last = items().findLast((item) => item.run)?.run
      if (
        usage?.currency !== 'CREDIT' &&
        !items().some(
          ({ run }) =>
            run &&
            ((run.usage?.currency === 'CREDIT' && !hasSettledCharges(run.usage)) ||
              run.stopReason === 'user_interrupt'),
        )
      )
        return false
      return `${id}:${last?.runId ?? ''}:${usage?.turns.length ?? 0}:${props.view.usageSeq ?? 0}`
    },
    async (key, { value }): Promise<{ id: string; cloud: ConversationUsageResponse['cloud'] }> => {
      const id = key.split(':')[0]!
      // 临时无法取得账本时，仅沿用同一会话上次确认的金额与结算方式。
      const prior = value?.id === id ? value.cloud : undefined
      const data = await readConversationUsage(id).catch(() => undefined)
      return { id, cloud: data?.cloud ?? prior }
    },
  )
  onConversationUsage(
    () => props.conversationId,
    (data) => {
      const id = props.conversationId
      if (id && !charges.loading && data.cloud) mutate({ id, cloud: data.cloud })
    },
  )
  // 切走后视图会卸载。只保留仍在执行的轮次最后显示的云端小计，不能用于收尾结算。
  const subtotals = new Map<string, { runId: string; cost: number }>()
  createComputed(() => {
    for (const id of subtotals.keys()) {
      if (!isConversationRunning(id)) subtotals.delete(id)
    }
    const id = props.conversationId
    const runId = props.view.runId
    const current = loaded(charges)
    if (!id || !runId || !isConversationRunning(id) || current?.id !== id) return
    const cost = current.cloud?.runs[runId]
    if (cost !== undefined) subtotals.set(id, { runId, cost })
  })
  const confirmed = () => {
    const current = loaded(charges)
    const id = props.conversationId
    const cloud = current?.id === id ? current.cloud : undefined
    const prior = id && subtotals.get(id)
    if (!prior || prior.runId !== props.view.runId || cloud?.runs[prior.runId] !== undefined)
      return cloud
    return {
      ...cloud,
      runs: { ...cloud?.runs, [prior.runId]: prior.cost },
      requests: cloud?.requests ?? {},
    }
  }
  /*
   * 换为另一条会话的正文后，第一帧完整渲染全部条目（`.settling` 取消 `content-visibility`），绘制之后恢复。
   * 不要去掉：新条目尚无记住的高度，按 80px 占位参与布局，底部跟随在同一帧内把视口移到底部，
   * 新露出的条目在这一帧被判为屏幕外而不绘制，正文整屏空白一帧（逐帧录制中每次切换都出现）。
   * 第二个 `requestAnimationFrame` 才移除：第一个在该帧渲染之前执行。
   */
  const [settling, setSettling] = createSignal(false)
  let settleFrame = 0
  createComputed(
    on(
      () => (items().length > 0 ? props.conversationId : null),
      (id) => {
        if (id === null) return
        setSettling(true)
        cancelAnimationFrame(settleFrame)
        settleFrame = requestAnimationFrame(() => {
          settleFrame = requestAnimationFrame(() => setSettling(false))
        })
      },
    ),
  )
  onCleanup(() => cancelAnimationFrame(settleFrame))
  const background = createMemo(() =>
    props.live() && props.closed() ? delegationStatus(items()) : null,
  )
  // 末轮在同一位置由实时读数转为收尾读数。追加下一条消息后才进入历史行。
  const finished = createMemo(() => {
    const last = items().at(-1)
    return last?.run && props.closed() ? last : undefined
  })
  const rows = createMemo(() => (finished() ? items().slice(0, -1) : items()))
  const progress = createRunProgress(
    () => props.view,
    () => !finished() && props.live(),
  )
  const showBar = () => {
    const id = props.conversationId
    if (!id) return false
    if (finished() || props.live()) return true
    const view = props.view
    // 重连的空闲快照可能早于末轮收尾事件。保留该轮读数，不再显示执行状态。
    return view.runId !== null && view.runStartedAt !== null && !view.error
  }

  return (
    <>
      <div
        class="conversation-scroll"
        classList={{ transcript: main(), 'child-cv': !main(), 'history-pending': slow() }}
        inert={switching()}
        ref={follow.scrollerRef}
        onScroll={follow.onScroll}
      >
        <div
          class="conversation-stream-inner"
          classList={{
            'transcript-inner': main(),
            'child-cv-inner': !main(),
            settling: settling(),
          }}
          ref={follow.innerRef}
        >
          {props.leading}
          <Show when={props.loadingProject}>
            <Skeleton lines={9} />
          </Show>
          <Show when={!props.loadingProject && props.conversationId}>
            {(id) => (
              <ConversationHistoryBoundary
                conversationId={id()}
                onLoadOlder={follow.loadOlderAnchored}
              />
            )}
          </Show>
          <UsageScope.Provider value={() => props.conversationId}>
            <ChargeState.Provider
              value={() => (charges.loading && !confirmed() ? 'pending' : charges.state)}
            >
              <SettledRuns.Provider value={confirmed}>
                <TranscriptRows
                  items={rows()}
                  live={progress.running}
                  thinking={progress.isThinking}
                />
                <Show when={!finished()}>{props.trailing}</Show>
                <Show when={showBar()}>
                  <LiveRunBar
                    progress={progress}
                    conversationId={props.conversationId!}
                    view={props.view}
                    finished={finished()}
                  />
                </Show>
                <Show when={finished()}>{props.trailing}</Show>
                {/* 本轮用量显示在收尾条中，后台任务只显示节点进度。 */}
                <Show when={background()}>
                  {(status) => <output class="delegation-status">{status()}</output>}
                </Show>
              </SettledRuns.Provider>
            </ChargeState.Provider>
          </UsageScope.Provider>
        </div>
      </div>
      <Show when={slow()}>
        <div
          class="preview-loading history-progress"
          role="progressbar"
          aria-label="正在加载会话"
        />
      </Show>
      {/* 索引按 `.main` 定位，与滚动容器并列，不随正文滚动。 */}
      <Show when={main() && !switching()}>
        <ConversationIndex
          earlier={props.view.history.earlierTurns}
          items={items()}
          scroller={follow.scroller}
          onJump={(id) => void follow.reveal(id)}
        />
      </Show>
    </>
  )
}

/**
 * 会话流。
 *
 * 读数条（`LiveRunBar`）是会话流的最后一项内容，随会话流一起滚动，向上滚动时移出视口，
 * 不固定在底边。它与输入框之间的固定间距由 `.transcript-inner` 的下内边距提供。
 * 内容增长时读数条保持可见，依靠共享的底部跟随实现，而不是 CSS 固定定位。
 */
export function Transcript() {
  const pending = () => {
    const v = viewOf(state.activeConversation)
    const loading = v.history.loading
    return (
      !v.transcript.length &&
      !v.error &&
      !v.history.error &&
      (loading === 'unloaded' || loading === 'initial')
    )
  }
  // 首次切到另一个项目时可能尚未选出会话。从读取列表到历史返回共用一份占位，不展示其他项目的正文。
  const project = createMemo((previous: string | undefined) => {
    const current = workspace()?.id
    return current && previous && pending() ? previous : current
  })
  const loadingProject = () => project() !== workspace()?.id
  // 离开的视图会被移除。新会话就绪前，正文与读数必须来自同一份视图。
  const selected = () => {
    const id = state.activeConversation
    return {
      id,
      view: viewOf(id),
      live: isConversationRunning(id),
      closed: conversationRunClosed(id),
    }
  }
  const shown = createMemo((previous: ReturnType<typeof selected> | undefined) => {
    if (
      state.activeConversation &&
      previous?.view.transcript.length &&
      !loadingProject() &&
      pending()
    )
      return previous
    return selected()
  })
  const id = () => shown().id
  return (
    <ConversationStream
      conversationId={id()}
      view={shown().view}
      live={() => shown().live}
      closed={() => shown().closed}
      variant="main"
      loadingProject={loadingProject()}
      trailing={
        <>
          {/*
           * 没有对应 run 收尾条的错误。
           *
           * 错误正文通常显示在读数条中（`run.finished` 时合并进该轮的条目），每条信息只显示一处。
           * 此处只显示其余情况：`run.error` 之后没有 `run.finished` 的错误，即未配置 key、
           * 档案解析失败、会话已有任务在运行、未找到项目目录。
           * 这些错误没有 run 行，不在此处显示就完全不可见。
           *
           * 不提供引导文案与重试按钮：正文已说明下一步操作
           * （`ai/src/errors.ts` 的分类文案按用户的下一步操作编写），
           * 再加一句即为重复；需要重新发送时使用输入框。
           */}
          <Show when={shown().view.error}>
            {(e) => (
              <div class="error-card" role="alert" data-tip={e().message}>
                {failureSummary(e().message, e().code)}
              </div>
            )}
          </Show>

          <NoticeCard />
        </>
      }
    />
  )
}
