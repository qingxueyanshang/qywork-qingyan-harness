import type { ConversationId } from '@qywork/core'
import type { Store } from '../db.ts'

/** 根会话在前，同层按 id 排序。只枚举归属关系，不读取消息、步骤或摘要。 */
export function listConversationTreeIds(store: Store, sourceId: ConversationId): ConversationId[] {
  return store.db
    .query<{ id: ConversationId }, [string]>(`WITH RECURSIVE tree(id,depth) AS (
    SELECT id, 0 FROM conversations WHERE id = ?
    UNION ALL SELECT c.id, t.depth+1 FROM conversations c JOIN tree t ON c.parent_conversation_id=t.id
  ) SELECT id FROM tree ORDER BY depth, id`)
    .all(sourceId)
    .map((r) => r.id)
}
