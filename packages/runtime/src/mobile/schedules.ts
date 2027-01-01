/** 到期判定、忙态、游标和创建会话均由共享仓储在同一事务中处理。 */
import { provide, type ToolSpec } from '@qywork/agent/loop'
import { transmittableEffortLevels } from '@qywork/ai/text'
import { CLOUD_PROVIDER, type ConversationId, log } from '@qywork/core'
import {
  claimDueSchedules,
  createSchedule,
  deleteSchedule,
  getConversation,
  getWorkspace,
  listSchedules,
  type Store,
} from '@qywork/store/mobile'
import {
  createScheduleTool,
  deleteScheduleTool,
  listSchedulesTool,
  SchedulePort,
} from '@qywork/tools/mobile'
import type { MobileHost, MobileSend } from './host.ts'

const boundary =
  '仅在本机前台联网时触发。发回原会话须打开该会话；每次新建会话须打开原项目，使用当前所选型号和思考档位。'
export const scheduleTools: ToolSpec[] = [
  createScheduleTool,
  listSchedulesTool,
  deleteScheduleTool,
].map((tool) => ({
  ...tool,
  description: tool.description + boundary,
  async fn(...args: Parameters<typeof tool.fn>) {
    const outcome = await tool.fn(...args)
    if (tool === createScheduleTool && outcome.status === 'success')
      return { ...outcome, message: outcome.message + boundary }
    return outcome
  },
}))
export function schedulePort(store: Store, root: string, id: ConversationId) {
  return provide(SchedulePort, {
    list: () => listSchedules(store, root, Date.now()),
    create: (draft) => createSchedule(store, root, draft, id),
    remove: (key) => deleteSchedule(store, key, root),
  })
}

export async function submitDue(
  host: MobileHost,
  store: Store,
  foreground: string,
  busy: (id: string) => boolean,
  send: (input: MobileSend) => unknown,
) {
  const { model, effort } = host
  if (!model || (effort && !transmittableEffortLevels(model).includes(effort))) return
  const source = getConversation(store, foreground as ConversationId)
  if (
    !source ||
    source.source !== null ||
    source.model !== model.id ||
    source.provider !== CLOUD_PROVIDER
  )
    return
  const project = getWorkspace(store, source.workspaceId, 'listed')
  if (!project) return
  const reserved = new Set<string>()
  const due = claimDueSchedules(
    store,
    { now: Date.now(), provider: CLOUD_PROVIDER, model: model.id, mode: 'auto' },
    (s) => {
      if (s.workspaceRoot !== project.rootPath) return false
      const id = s.conversationId as ConversationId | undefined
      if (!s.newConversation && id !== foreground) return false
      if (!id) return true
      if (busy(id) || reserved.has(id)) return false
      if (s.newConversation) return true
      // 同一批的上一条触发仍未建立 run。未认领的任务在下一次检查时仍然到期。
      reserved.add(id)
      return true
    },
  )
  await Promise.all(
    due.map(async ({ schedule, conversationId }) => {
      try {
        await send({
          type: 'message.send',
          conversationId,
          content: schedule.prompt,
          clientRequestId: `schedule:${schedule.id}:${host.randomUUID()}`,
        })
      } catch (err) {
        log.error('scheduler', '定时任务启动失败', {
          scheduleId: schedule.id,
          reason: err instanceof Error ? err.name : 'unknown',
        })
      }
    }),
  )
}
