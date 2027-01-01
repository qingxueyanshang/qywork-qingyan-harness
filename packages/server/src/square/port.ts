/**
 * 会话中的创作广场端口（`@qywork/tools` 的 `SquarePort`）：发布经 `publishToSquare`，列出与下架经云端接口
 * `GET /v1/square/mine`、`DELETE /v1/square/items/:id`，与界面的发布窗口、发布记录相同。
 * 云端的拒绝以云端的说明给出，不加账号服务的前缀，与 `/api/square/*` 相同。
 */

import type { SquareMineItem } from '@qywork/core'
import type { SquarePort } from '@qywork/tools'
import { CloudAccountError } from '../cloud/account.ts'
import { canPublish } from './install.ts'
import { type PublishContext, publishToSquare } from './publish.ts'

/** 执行一次云端调用；云端有答复的失败改为以该答复的说明抛出。 */
async function cloudCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof CloudAccountError && err.reply) throw new Error(err.reply.message)
    throw err
  }
}

export function squarePort(ctx: PublishContext): SquarePort {
  return {
    async publish(input) {
      if (!canPublish(input.source, false)) return { ok: false, error: '当前设备不支持此操作' }
      return cloudCall(() => publishToSquare(input, ctx))
    },
    mine: () => cloudCall(() => ctx.account.call<SquareMineItem[]>('/v1/square/mine')),
    remove: async (id) => {
      await cloudCall(() =>
        ctx.account.call(`/v1/square/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      )
    },
  }
}
