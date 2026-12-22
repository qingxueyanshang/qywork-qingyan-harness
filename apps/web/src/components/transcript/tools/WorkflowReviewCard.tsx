import { createMemo, useContext } from 'solid-js'
import { toolStatus } from '../../../lib/command/status.ts'
import { firstString } from '../../../lib/step-view.ts'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { RowStream, toolFlow } from '../row-stream.ts'
import { StepBody } from './StepBody.tsx'

/**
 * workflow 审查调用的折叠行。
 *
 * 审查调用不含节点图，保留操作顺序并参与普通分组。派发图仍位于最后一次派发节点的位置。
 */
export function WorkflowReviewCard(props: { item: TranscriptItem }) {
  const stream = useContext(RowStream)
  const status = createMemo(() => toolStatus(props.item))
  const verb = () => (props.item.args?.decision === 'revise' ? '修订' : '批准')
  const checkpoint = () => {
    const id = firstString(props.item.args ?? {}, 'checkpointId')
    if (!id) return ''
    const workflowId = firstString(props.item.args ?? {}, 'workflowId')
    const start = stream.items().find((it) => it.id === workflowId && it.kind === 'tool')
    const nodes = start?.args?.nodes
    if (Array.isArray(nodes)) {
      for (const raw of nodes) {
        if (!raw || typeof raw !== 'object') continue
        const node = raw as Record<string, unknown>
        if (node.kind !== 'checkpoint' || node.id !== id) continue
        const label = typeof node.label === 'string' ? node.label.trim() : ''
        if (label) return label
      }
    }
    return id
  }
  return (
    <Fold
      id={foldKey('tool', props.item.id)}
      failed={status().failed}
      flow={toolFlow(stream, props.item)}
      label="任务派发"
      statusWord={status().word}
      statusTip={status().tip}
      target={`${verb()} ${checkpoint()}`.trim()}
    >
      <StepBody item={props.item} failed={status().failed} />
    </Fold>
  )
}
