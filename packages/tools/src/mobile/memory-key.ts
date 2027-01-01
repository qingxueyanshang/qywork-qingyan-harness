/** 各层根目录下存放记忆的子目录名。 */
export const MEMORY_SUBDIR = 'memory'
/** 项目层记忆目录相对工作区的路径，用于写入与 `fileChanges`。 */
export const MEMORY_DIR = `.agents/${MEMORY_SUBDIR}`

/**
 * 单条记忆的字符上限。超过上限的内容应写成文档而不是记忆。
 *
 * 导出供 HTTP 接口（`server/api/memory.ts`）共用：两处写入同一批文件，各自定义会产生
 * 不一致的上限（同类问题见 ARCHITECTURE §5.7 的 `estimateTokens`）。
 */
export const MAX_ENTRY_CHARS = 4000
/** 记忆条数上限。无上限时上下文末尾的索引会持续占用上下文。导出原因同上。 */
export const MAX_ENTRIES = 200

/** 把 key 规范化为安全文件名：key 由模型提供，必须防止写入记忆目录之外。 */
export function safeName(key: string): string | null {
  const cleaned = key
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return cleaned || null
}
