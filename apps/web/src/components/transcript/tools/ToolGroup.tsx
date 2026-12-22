import { createMemo, For, Show } from 'solid-js'
import { groupTitle } from '../../../lib/render-items.ts'
import { seedFoldOpen, type TranscriptItem, userFoldOpen } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { ThinkingFold } from '../ThinkingFold.tsx'
import { ToolCard } from './ToolCard.tsx'

export function ToolGroup(props: { id: string; members: TranscriptItem[] }) {
  // 标题按工具执行记录统计失败总数，具体结果只在展开后的调用行显示。
  const failures = createMemo(() =>
    props.members.reduce((n, m) => n + Number(m.kind === 'tool' && m.status === 'failure'), 0),
  )
  /*
   * 分组卡片创建时的展开状态取决于其成员在创建时是否由用户展开。用户正在查看一个展开的单条
   * 工具时，下一个工具启动会把它合并进分组卡片；分组卡片以收起状态创建会隐藏正在查看的
   * 内容。该值只写入一次，此后分组卡片与成员的展开状态均由用户控制。
   * 只看用户的手动记录（运行中的条目不再自动展开，这里无须避开自动状态）；
   * 没有用户展开的成员时也不写「展开」记录。
   */
  const seeded = props.members.some(
    (m) =>
      (m.kind === 'tool' || m.kind === 'thinking') && userFoldOpen(foldKey(m.kind, m.id)) === true,
  )
  if (seeded) seedFoldOpen(foldKey('group', props.id), true)

  // 标题行不显示组内合计的增删行数：增删行数只在展开后的各文件行显示。
  return (
    <Fold
      id={foldKey('group', props.id)}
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
