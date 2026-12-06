import type { ConversationId } from '@qywork/core'
import type { Store } from '../db.ts'

/** 只枚举本会话的附件路径，不向调用方传递消息正文或工具结果。 */
export function listConversationAttachmentPaths(store: Store, sourceId: ConversationId): string[] {
  return store.db
    .query<{ path: string }, [string, string]>(
      `SELECT a.value ->> '$.path' AS path FROM messages m, json_each(m.attachments) a
       WHERE m.conversation_id = ?
       UNION
       SELECT a.value ->> '$.path' FROM runs r JOIN steps s ON s.run_id = r.id,
         json_each(s.payload, '$.attachments') a
       WHERE r.conversation_id = ? AND s.kind = 'user'
       ORDER BY path`,
    )
    .all(sourceId, sourceId)
    .map((row) => row.path)
}
