import type { ToolCallTotal } from '@qywork/core'
import { createSignal, For } from 'solid-js'
import { IconWrench } from '../Icons.tsx'
import { duration } from './format.ts'

type Sort = 'calls' | 'time'

/**
 * 工具调用：本会话各工具的调用次数与累计执行时长，按次数或时长排序。范围是本会话自身的轮次，不含子会话。
 *
 * 累计时长把同一波次的并行调用分别计入，各工具之和可以大于「耗时构成」中的工具执行时长，后者按波次合并。
 * 条形长度相对排在第一的工具，颜色与「耗时构成」中的工具执行相同。
 */
export function ToolsCard(props: { tools: ToolCallTotal[] }) {
  const [sort, setSort] = createSignal<Sort>('calls')
  const measure = (t: ToolCallTotal) => (sort() === 'calls' ? t.calls : t.durationMs)
  const rows = () => [...props.tools].sort((a, b) => measure(b) - measure(a))
  const max = () => Math.max(1, ...props.tools.map(measure))

  return (
    <section class="run-card run-a-tools">
      <header class="run-card-head">
        <IconWrench size={14} />
        <span class="run-card-title">工具调用</span>
        <span class="run-card-right seg">
          <button
            type="button"
            class="seg-item"
            classList={{ active: sort() === 'calls' }}
            onClick={() => setSort('calls')}
          >
            次数
          </button>
          <button
            type="button"
            class="seg-item"
            classList={{ active: sort() === 'time' }}
            onClick={() => setSort('time')}
          >
            时长
          </button>
        </span>
      </header>
      <ul class="run-tools">
        <For each={rows()}>
          {(t) => (
            <li>
              <span class="run-tool-name truncate" data-tip={t.toolName}>
                {t.toolName}
              </span>
              <span class="run-cause-track">
                <i
                  style={{
                    width: `${(measure(t) / max()) * 100}%`,
                    background: 'var(--ctx-tools)',
                  }}
                />
              </span>
              <span class="run-tool-calls">{t.calls} 次</span>
              <span class="run-tool-time">{duration(t.durationMs)}</span>
            </li>
          )}
        </For>
      </ul>
    </section>
  )
}
