/** 历史与正文库只对产生该记录的会话开放。 */
import type { SinkPort, ToolSpec } from '@qywork/agent/loop'
import type { ConversationId, RunId } from '@qywork/core'
import { type ContentStore, getResource, getRun, type Store } from '@qywork/store/mobile'
import { makeHistoryTool } from '@qywork/tools/mobile'
import { RuntimeSink } from '../sink.ts'

const history = makeHistoryTool(async () => '本机项目无法恢复云端技能正文')
export const historyTool: ToolSpec = {
  ...history,
  description:
    '用 query 检索消息和工具记录，按 message_id 读取消息原文，按 step_id 读取完整参数和结果。长输出用 read_resource 读取。默认读取本会话，传 subagent 编号可读取本会话直接派发的子会话。',
  parameters: {
    ...history.parameters,
    properties: {
      ...(history.parameters.properties as Record<string, unknown>),
      subagent: { type: 'string', description: '本会话直接派发的子会话编号' },
    },
  },
}

export function conversationSink(
  store: Store,
  content: ContentStore,
  runId: RunId,
  conversationId: ConversationId,
): SinkPort {
  const sink = new RuntimeSink(store, content, runId)
  const owns = (id: string) => {
    const resource = getResource(store, id)
    return (
      !!resource &&
      (resource.runId === runId ||
        getRun(store, resource.runId as RunId)?.conversationId === conversationId)
    )
  }
  return {
    land: (input) => sink.land(input),
    stat: (id) => (owns(id) ? sink.stat(id) : null),
    read: (id, offset, length) => (owns(id) ? sink.read(id, offset, length) : null),
  }
}
