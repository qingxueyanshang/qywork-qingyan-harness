import { createMemo, useContext } from 'solid-js'
import { toolStatus } from '../../../lib/command/status.ts'
import { firstString } from '../../../lib/step-view.ts'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { RowStream } from '../row-stream.ts'
import { StepBody } from './StepBody.tsx'

/**
 * workflow 审查调用的折叠行。
 *
 * 审查调用不含节点图，不渲染为派发卡片；它留在发生的位置，使审批前后的两条思考之间
 * 有一条独立的条目。派发卡片仍锚定在最后一次派发节点的位置，不随审查调用移动。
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
      label="任务派发"
      statusWord={status().word}
      statusTip={status().tip}
      target={`${verb()} ${checkpoint()}`.trim()}
    >
      <StepBody item={props.item} failed={status().failed} />
    </Fold>
  )
}
