import { For, Show } from 'solid-js'
import { toolStatus } from '../../../lib/command/status.ts'
import { groupTitle } from '../../../lib/render-items.ts'
import { foldOpen, seedFoldOpen, type TranscriptItem } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { ThinkingFold } from '../ThinkingFold.tsx'
import { ToolCard } from './ToolCard.tsx'

export function ToolGroup(props: { id: string; members: TranscriptItem[] }) {
  /**
   * 搜索无匹配与执行失败分别计数。部分完成只在该调用的明细中显示。
   */
  const states = () => {
    const counts = new Map<string, { n: number; failed: boolean }>()
    for (const m of props.members) {
      if (m.kind !== 'tool') continue
      const { failed, word } = toolStatus(m, true)
      if (!word) continue
      const c = counts.get(word) ?? { n: 0, failed }
      c.n += 1
      counts.set(word, c)
    }
    return [...counts]
  }
  /*
   * 分组卡片创建时的展开状态取决于其成员在创建时是否已展开。用户正在查看一个展开的单条
   * 工具时，下一个工具启动会把它合并进分组卡片；分组卡片以收起状态创建会隐藏正在查看的
   * 内容。该值只写入一次，此后分组卡片与成员的展开状态均由用户控制。
   */
  seedFoldOpen(
    foldKey('group', props.id),
    props.members.some(
      (m) => (m.kind === 'tool' || m.kind === 'thinking') && foldOpen(foldKey(m.kind, m.id)),
    ),
  )

  // 标题行不显示组内合计的增删行数：增删行数只在展开后的各文件行显示。
  return (
    <Fold
      id={foldKey('group', props.id)}
      label={
        <>
          {groupTitle(props.members)}
          <For each={states()}>
            {([word, c]) => (
              <>
                ，<span classList={{ 'fold-failure-count': c.failed }}>{`${word} ${c.n} 次`}</span>
              </>
            )}
          </For>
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
