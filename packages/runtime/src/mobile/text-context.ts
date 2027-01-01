/** 纯文本宿主不接受附件，不能把未发送的媒体计作已经读取。 */
import type { TokenDensity } from '@qywork/ai/text'
import { type Attachment, type TodoItem, todoReason } from '@qywork/core'

export function attachmentMediaTokens(
  _root: string,
  files: readonly Attachment[],
  _density: TokenDensity,
): number {
  if (files.length) throw new Error('当前本机执行环境不支持附件')
  return 0
}

export function todoListText(items: readonly TodoItem[]): string {
  return items
    .map((item) => `[${item.status}] ${item.content} ${todoReason(item) ?? ''}`.trim())
    .join('\n')
}
