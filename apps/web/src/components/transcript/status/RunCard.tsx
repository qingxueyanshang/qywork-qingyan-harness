import { Show } from 'solid-js'
import { useSettledUsage } from '../../../lib/conversation-usage.ts'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { RunStatusBar } from './RunStatusBar.tsx'

/** 执行完毕的轮次条目。耗时按落库的起止时刻计算，与实时条目的含义相同。 */
export function RunCard(props: { item: TranscriptItem }) {
  const run = () => props.item.run
  const usage = useSettledUsage(
    () => run()?.runId ?? null,
    () => run()?.usage ?? null,
  )
  const elapsed = () => {
    const r = run()
    return r?.endedAt == null ? null : (r.endedAt - r.startedAt) / 1000
  }

  return (
    <Show when={run()}>
      {(r) => (
        <RunStatusBar
          usage={usage()}
          stopReason={r().stopReason}
          elapsed={elapsed()}
          running={false}
          errorCode={r().errorCode ?? null}
          errorMessage={r().errorMessage}
        />
      )}
    </Show>
  )
}
