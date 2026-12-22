import { createContext } from 'solid-js'
import { isRunning, type TranscriptItem, transcript } from '../../lib/store/index.ts'

/**
 * 本列正文所属的流，以及该流是否仍在增长。
 *
 * `Prose` 与 `ThinkingFold` 判定某一条是否仍在流式输出时，必须与本列的末项比较。默认是
 * 当前会话的列；右侧子会话页传入子会话自身的列。与当前会话的末项比较时，子会话的每一段
 * 正文都会被判定为已定稿，每到达一批文字就整段重新排版一次。
 */
interface RowStreamState {
  items: () => TranscriptItem[]
  live: () => boolean
  generatingToolCall: () => boolean
}

export const RowStream = createContext<RowStreamState>({
  items: transcript,
  live: isRunning,
  generatingToolCall: () => false,
})

/** 并行工具各自保留运行状态，标题高光只属于本列末项，不回退到更早的工具。 */
export function toolFlow(stream: RowStreamState, item: TranscriptItem): boolean {
  return item.status === 'running' && stream.live() && stream.items().at(-1)?.id === item.id
}
