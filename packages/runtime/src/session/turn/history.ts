/** 历史阶段：对话循环的输入历史、上下文读数的基准与媒体缩减级别。 */

import type {
  CompactionPort,
  CompactionRunInput,
  DeclaredText,
  ToolDefinitions,
} from '@qywork/agent'
import { assembleMessages, mediaCapabilitiesOf, runDensity } from '@qywork/agent'
import type { LlmAdapter, WireMessage } from '@qywork/ai'
import { diagnosticEndpoint, estimateMessages, reasoningReplay } from '@qywork/ai'
import type { Attachment, ConversationId, MessageId } from '@qywork/core'
import {
  latestMediaRecovery,
  latestSentProviderRequest,
  replaceSkillMarker,
  type Store,
} from '@qywork/store'
import { CloudSkillPort, replaySkillText } from '@qywork/tools'
import { resumeHistory } from '../../mobile/resume.ts'
import { buildHistory } from '../../transcript.ts'
import { withAttachments } from '../attachments.ts'
import type { SessionState } from '../types.ts'
import type { AskState, RunHistory } from './state.ts'

/**
 * 对话循环的输入历史与媒体缩减级别。轮次启动（`buildRunHistory`）与两轮之间的读数（`nextRequestMeasure`）
 * 共用本函数：两处取法不同时，压缩后的读数与下一次请求的估算不一致。
 *
 * 历史 = 消息 + 由 steps 投影出的 assistant/tool 回合。只映射 `listMessages` 不够：该表只有 user 行
 * （全项目唯一的 `appendMessage` 位于建行阶段（`open-run.ts`），写入的是 `role:'user'`），因此从第二轮起模型取得的
 * 输入中只有用户消息、没有任何助手回复，跨轮次的上下文在结构上丢失。
 *
 * 每轮按适配器能力发送媒体，不从历史拒绝记录推断本轮能力。
 */
async function requestHistory(
  store: Store,
  workspaceRoot: string,
  conversationId: ConversationId,
  upperBound: MessageId | null,
  adapter: LlmAdapter,
  provider: string,
): Promise<{
  preserveAssistantReasoning: boolean
  history: WireMessage[]
  mediaRecovery: RunHistory['mediaRecovery']
}> {
  const preserveAssistantReasoning = adapter.spec.chatReasoningProtocol !== 'standard'
  const history = await buildHistory(
    store,
    conversationId,
    upperBound,
    (content, list) => withAttachments(workspaceRoot, content, list as Attachment[]),
    { preserveAssistantReasoning },
  )
  return {
    preserveAssistantReasoning,
    history,
    mediaRecovery: latestMediaRecovery(store, conversationId, {
      providerName: provider,
      providerKind: adapter.kind,
      model: adapter.spec.id,
      endpoint: diagnosticEndpoint(adapter.endpoint),
    }),
  }
}

/**
 * 两轮之间（手动压缩）的 `CompactionRunInput.measure`：按下一轮请求的同一装配（`assembleMessages`）估算消息部分。
 *
 * 历史、媒体发送能力与本轮密度的取法与轮次启动相同（`requestHistory`、`RunState`）。信封指纹取最近一次已发送请求的值：
 * 下一轮的系统提示词与工具表在轮次启动时才装配，信封不变时两者相同。
 * `definitions` 取自与下一轮同源的工具表（`toolDefinitionsFor`），加载回执之后附带的定义按它计入。
 */
export async function nextRequestMeasure(
  store: Store,
  workspaceRoot: string,
  conversationId: ConversationId,
  adapter: LlmAdapter,
  provider: string,
  definitions: ToolDefinitions,
): Promise<CompactionRunInput['measure']> {
  const { history, mediaRecovery } = await requestHistory(
    store,
    workspaceRoot,
    conversationId,
    null,
    adapter,
    provider,
  )
  const density = runDensity(adapter)
  const rules = {
    caps: mediaCapabilitiesOf(adapter, { density, mediaRecovery }),
    replay: reasoningReplay(adapter.spec),
    envelope: latestSentProviderRequest(store, conversationId)?.cacheRouteFingerprint ?? '',
    definitions,
  }
  return (project) => estimateMessages(assembleMessages(history, project, rules).messages, density)
}

/**
 * 仅处理投影中保留的技能正文。未收纳的工具结果沿用历史中的内容块，后续请求与压缩估算共用修改后的内容。
 * 读取失败只影响本轮投影，保留原记录供恢复权限后使用。
 */
export async function restoreSkillHistory(
  session: SessionState,
  history: WireMessage[],
  compaction: CompactionPort,
): Promise<string> {
  const port = session.ports.get(CloudSkillPort)
  if (!port) return ''
  const needsRead = history.some(
    (m) =>
      m.role === 'tool' &&
      Array.isArray(m.content) &&
      m.content.some(
        (b) => b.type === 'text' && b.features && (b as DeclaredText).skill?.scope !== port.scope,
      ),
  )
  if (!needsRead) return ''
  const notices = new Set<string>()
  const refreshed = new Map<string, DeclaredText | string>()
  for (const msg of compaction.project(history)) {
    if (msg.role !== 'tool' || !msg._record || !Array.isArray(msg.content)) continue
    for (const [i, part] of msg.content.entries()) {
      if (part.type !== 'text' || !part.features) continue
      if (session.opts.signal.aborted) return ''
      const block = part as DeclaredText
      const next = refreshed.get(block.text) ?? (await replaySkillText(port, block))
      if (next === block) continue
      refreshed.set(block.text, next)
      if (typeof next === 'string') {
        notices.add(next)
        msg.content[i] = { type: 'text', text: next }
      } else {
        // 首块为信封，附带文本从第二块起按原顺序排列。
        replaceSkillMarker(session.opts.store, msg._record, i - 1, block.text, next)
        msg.content[i] = next
      }
    }
  }
  return [...notices].join('；')
}

export async function buildRunHistory(session: SessionState, ask: AskState): Promise<RunHistory> {
  const { store } = session.opts
  const { adapter, conversationId, resolvedTarget, run } = ask
  const inputs = await requestHistory(
    store,
    session.opts.workspaceRoot,
    conversationId,
    run.messageIdUpperBound,
    adapter,
    resolvedTarget?.provider ?? '',
  )

  return {
    ...inputs,
    ...resumeHistory(store, conversationId, adapter, resolvedTarget?.provider ?? ''),
  }
}
