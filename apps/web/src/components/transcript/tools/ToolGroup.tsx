import { createMemo, For, Show, useContext } from 'solid-js'
import { groupTitle } from '../../../lib/render-items.ts'
import { seedFoldOpen, type TranscriptItem, userFoldOpen } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { RowStream } from '../row-stream.ts'
import { ThinkingFold } from '../ThinkingFold.tsx'
import { ToolCard } from './ToolCard.tsx'

export function ToolGroup(props: { id: string; members: TranscriptItem[] }) {
  const row = useContext(RowStream)
  // 标题按工具执行记录统计失败总数，具体结果只在展开后的调用行显示。
  const failures = createMemo(() =>
    props.members.reduce((n, m) => n + Number(m.kind === 'tool' && m.status === 'failure'), 0),
  )
  /*
   * 分组卡片创建时的展开状态取决于其成员在创建时是否由用户展开。用户正在查看一个展开的单条
   * 工具时，下一个工具启动会把它合并进分组卡片；分组卡片以收起状态创建会隐藏正在查看的
   * 内容。该值只写入一次，此后分组卡片与成员的展开状态均由用户控制。
   * 只看用户的手动记录：成员因运行中自动展开时，组卡本身按运行状态自动展开（`live`），
   * 不写成用户记录；没有用户展开的成员时也不写「收起」记录，否则自动展开会被它挡住。
   */
  const seeded = props.members.some(
    (m) =>
      (m.kind === 'tool' || m.kind === 'thinking') && userFoldOpen(foldKey(m.kind, m.id)) === true,
  )
  if (seeded) seedFoldOpen(foldKey('group', props.id), true)

  /*
   * 自动展开条件：有成员在运行，或本轮仍在进行且本组还是流尾的一行（下一条还没到）。
   * 本轮结束或后续内容出现后条件变假，延迟自动收起。不按「最后一个成员已结束」判定：
   * 同组的下一个工具启动前有一个空档，按它判定会在空档里收起再展开。
   */
  const live = () => {
    if (props.members.some((m) => m.kind === 'tool' && m.status === 'running')) return true
    if (!row.live()) return false
    const last = row.items().at(-1)
    return last !== undefined && props.members.some((m) => m.id === last.id)
  }

  // 标题行不显示组内合计的增删行数：增删行数只在展开后的各文件行显示。
  return (
    <Fold
      id={foldKey('group', props.id)}
      live={live()}
      flow={live()}
      label={
        <>
          {groupTitle(props.members)}
          <Show when={failures() > 0}>
            ，<span class="fold-failure-count">失败 {failures()} 次</span>
          </Show>
        </>
      }
    >
      <div class="fold-group">
        <For each={props.members}>
          {(m) => (
            <Show when={m.kind === 'tool'} fallback={<ThinkingFold item={m} />}>
              <ToolCard item={m} />
            </Show>
          )}
        </For>
      </div>
    </Fold>
  )
}
