import { Show } from 'solid-js'
import { useSettledUsage } from '../../../lib/conversation-usage.ts'
import type { ConversationView, TranscriptItem } from '../../../lib/store/index.ts'
import { RunStatusBar } from './RunStatusBar.tsx'

/** 末轮与历史共用同一读数条。收到终态后只取该轮的字段，不借用下一轮的实时数据。 */
export function RunCard(props: {
  item: TranscriptItem | undefined
  view?: ConversationView
  elapsed?: number | null
  running?: boolean
  platform?: boolean
  liveNote?: string | { text: string; tip: string }
}) {
  const run = () => props.item?.run
  const usage = useSettledUsage(
    () => run()?.runId ?? props.view?.runId ?? null,
    () => (run() ?? props.view)?.usage ?? null,
  )
  const elapsed = () => {
    const r = run()
    if (!r) return props.elapsed ?? null
    return r.endedAt == null ? null : (r.endedAt - r.startedAt) / 1000
  }

  return (
    <Show when={run() || props.view}>
      <RunStatusBar
        usage={usage()}
        stopReason={run()?.stopReason ?? null}
        elapsed={elapsed()}
        running={props.running ?? false}
        platform={props.platform ?? false}
        liveNote={props.liveNote ?? ''}
        errorCode={run()?.errorCode ?? null}
        errorMessage={run()?.errorMessage ?? null}
      />
    </Show>
  )
}
