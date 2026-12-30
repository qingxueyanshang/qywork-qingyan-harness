/** 会话订阅与权限模式。 */

import { deviceFeatures } from '@qywork/core'
import { setConversationMode } from '@qywork/store'
import { handlers } from './handler.ts'
import { reject } from './reject.ts'

export const conversationCommands = handlers({
  subscribe: {
    handle(cmd, deps) {
      deps.bus.setSubscription(deps.ws.data.id, cmd.conversationIds, cmd.canvas)
    },
  },

  'conversation.setMode': {
    handle(cmd, deps) {
      if (cmd.mode === 'full' && !deviceFeatures(process.platform).fullAccess) {
        reject(deps.ws, cmd.type, 'invalid_payload', '仅可访问当前项目和已授权的文件')
        return
      }
      // 取值在写入前校验：账本列的 CHECK 约束会使非法值在 UPDATE 时抛出，指令没有回执。
      if (cmd.mode !== 'auto' && cmd.mode !== 'full') {
        reject(deps.ws, cmd.type, 'invalid_payload', `未知的权限模式 "${String(cmd.mode)}"`)
        return
      }
      const updated = setConversationMode(deps.store, cmd.conversationId, cmd.mode)
      if (!updated) {
        reject(deps.ws, cmd.type, 'invalid_payload', '会话不存在')
        return
      }
      deps.bus.publish(
        {
          type: 'conversation.updated',
          conversationId: updated.id,
          provider: updated.provider,
          model: updated.model,
          title: updated.title,
          mode: updated.mode,
          updatedAt: updated.updatedAt,
        },
        cmd.conversationId,
      )
    },
  },
})
