/** 单轮装配。工具排序、重发、回执和停止判断归 AgentLoop，事件只在同步提交后交给宿主。 */
import { AgentLoop, type CompactionPort, provide, runDensity, TodoPort } from '@qywork/agent/loop'
import { buildTextAdapter, modelContextPolicy, transmittableEffortLevels } from '@qywork/ai/text'
import {
  type AgentEvent,
  CLOUD_PROVIDER,
  type ConversationId,
  compactPercentOf,
  type MediaSpend,
  type Run,
  type RunContextSegment,
  SUBAGENT_NODE_ID,
} from '@qywork/core'
import {
  finishRun,
  getConversation,
  getRun,
  getWorkspace,
  latestTodos,
  type openMobileStore,
  recordMediaUsage,
  recordUsage,
  rememberMediaTask,
  settledToolEvents,
  settleRunningSteps,
  stepInExecution,
  touchRun,
  workspaceOf,
} from '@qywork/store/mobile'
import { redactByShape } from '@qywork/tools/file-reads'
import { HistoryPort, TodoBroadcast, writeTodosTool } from '@qywork/tools/mobile'
import { settleRunCharges } from '../billing/charges.ts'
import { RuntimeCompaction } from '../compaction.ts'
import { historyPortFor } from '../session/history-port.ts'
import { makePersistence } from '../session/persistence.ts'
import { openRunRecord } from '../session/turn/open-run.ts'
import { buildHistory } from '../transcript.ts'
import { type ChildDispatch, childTool } from './child.ts'
import { mobileTools } from './files.ts'
import { conversationSink, historyTool } from './history.ts'
import type { MobileHost, MobileSend } from './host.ts'
import { memoryIndex } from './memory.ts'
import { resumeHistory } from './resume.ts'
import { schedulePort, scheduleTools } from './schedules.ts'
import { summarizeWith } from './summarize.ts'
import { todoListText } from './text-context.ts'

export function runResult(run: Run) {
  const { id: runId, status, stopReason, errorMessage, errorCode, stepCount } = run
  return { runId, status, stopReason, errorMessage, errorCode, stepCount }
}

export async function runMobileTurn(
  host: MobileHost,
  storage: ReturnType<typeof openMobileStore>,
  command: MobileSend,
  startedAt: number,
  signal: AbortSignal,
  dispatch?: ChildDispatch,
): Promise<ReturnType<typeof runResult>> {
  const { store, content } = storage
  signal.throwIfAborted()
  const conversationId = command.conversationId as ConversationId
  const workspace = workspaceOf(store, conversationId)
  const conversation = getConversation(store, conversationId)
  if (!workspace || !conversation || !getWorkspace(store, workspace.id, 'listed'))
    throw new Error('会话未关联有效的本机项目')
  if (
    dispatch
      ? conversation.parentConversationId !== dispatch.parent.id ||
        conversation.workspaceId !== dispatch.parent.workspaceId ||
        conversation.source !== 'temp' ||
        !host.emitSubagent
      : conversation.source !== null || conversation.parentConversationId !== null
  )
    throw new Error('子会话只能由所属会话派发')
  const emit = dispatch
    ? (event: AgentEvent) => host.emitSubagent!(dispatch.parent.id, conversationId, event)
    : host.emit.bind(host)
  const { model, provider } = conversation
  if (!host.model) throw new Error('未选择模型')
  if (model !== host.model.id || provider !== CLOUD_PROVIDER)
    throw new Error('当前模型与会话不一致')
  const effort = host.effort
  if (effort !== undefined && !transmittableEffortLevels(host.model).includes(effort))
    throw new Error('当前模型不支持所选思考档位')
  const adapter = buildTextAdapter(host.model, host.stream.bind(host))
  const workspaceRoot = store.host.normalizeWorkspaceRoot(workspace.rootPath)
  const memory = await memoryIndex(host.files, workspaceRoot, signal)
  const skills = dispatch ? undefined : await host.projectSkillIndex?.(workspaceRoot, signal)
  signal.throwIfAborted()
  await using cleanup = new AsyncDisposableStack()
  const spends: MediaSpend[] = []
  const extra = dispatch
    ? undefined
    : await host.openTools?.(workspace.id, conversationId, signal, {
        remember(ctx, model, taskId) {
          if (ctx.runId !== run.id || ctx.conversationId !== conversationId)
            throw new Error('生成任务归属不一致')
          rememberMediaTask(
            store,
            { workspaceId: workspace.id, conversationId, runId: run.id },
            { provider: CLOUD_PROVIDER, model, taskId },
          )
        },
        spend(ctx, spend, taskId) {
          if (ctx.runId !== run.id || ctx.conversationId !== conversationId)
            throw new Error('费用归属不一致')
          const owner = { workspaceId: workspace.id, conversationId, runId: run.id }
          if (recordMediaUsage(store, owner, spend, taskId) === run.id) spends.push(spend)
        },
      })
  if (extra?.release) cleanup.defer(extra.release)
  signal.throwIfAborted()
  const contextSnapshot: RunContextSegment[] = []
  if (skills) contextSnapshot.push({ group: 'skills', content: skills })
  if (memory) contextSnapshot.push({ group: 'memory', content: memory })
  const prior = latestTodos(store, conversationId)
  if (prior?.some((item) => item.status !== 'completed')) {
    const list = todoListText(prior)
    contextSnapshot.push({
      group: 'workspaceState',
      content: `## 上一轮待办清单\n${list}\n继续原任务时，用 write_todos 提交完整清单并认领本次执行项。`,
    })
  }
  let todosChanged = false
  // 渲染器就绪只代表宿主能生成页面，能否查看仍取决于本轮实际发送的型号。
  const available = [historyTool, writeTodosTool, ...(extra?.tools ?? [])].filter(
    (tool) => tool.name !== 'view_office' || adapter.spec.vision === true,
  )
  if (!dispatch && host.emitSubagent)
    available.push(
      childTool(store, conversation, emit, async (child, task, stepId) => {
        const result = await runMobileTurn(
          host,
          storage,
          {
            type: 'message.send',
            conversationId: child.id,
            clientRequestId: `subagent:${stepId}`,
            content: task,
          },
          Date.now(),
          signal,
          { parent: conversation, stepId },
        )
        return getRun(store, result.runId)!
      }),
    )
  const scheduling = !dispatch && host.onScheduleTick
  if (scheduling) available.push(...scheduleTools)
  const tools = mobileTools(host.files, store, conversationId, available, [
    ...(scheduling ? [schedulePort(store, workspaceRoot, conversationId)] : []),
    provide(HistoryPort, historyPortFor(store, content, conversationId)),
    provide(TodoPort, { read: (runId) => latestTodos(store, conversationId, runId) }),
    provide(TodoBroadcast, () => {
      todosChanged = true
    }),
  ])
  const { clientRequestId, content: prompt } = command
  const run = openRunRecord(
    store,
    workspace.id,
    {
      contextSnapshot,
      conversation,
      conversationId,
      model,
      resolvedTarget: { provider },
      startedAt,
    },
    prompt,
    {
      clientRequestId,
      ...(dispatch
        ? { origin: 'subagent', dispatch: { stepId: dispatch.stepId, nodeId: SUBAGENT_NODE_ID } }
        : {}),
    },
  )
  let failure: Extract<AgentEvent, { type: 'run.error' }> | undefined
  // 停止可先结束循环的等待。摘要的尝试记录和用量仍须在关闭账本之前结算。
  let pendingCompaction: ReturnType<CompactionPort['run']> | undefined
  const drain = () => Promise.allSettled([pendingCompaction, tools.drain()])
  const heartbeat = setInterval(() => touchRun(store, run.id), 10_000)
  try {
    emit({
      type: 'run.started',
      runId: run.id,
      conversationId,
      model,
      userMessageId: run.userMessageId,
      clientRequestId,
      startedAt: run.createdAt,
      userMessage: { content: prompt, ...(dispatch ? { origin: 'subagent' } : {}) },
    })
    const preserveAssistantReasoning = adapter.spec.chatReasoningProtocol !== 'standard'
    const compaction = new RuntimeCompaction({
      store,
      conversationId,
      workspaceRoot,
      messageIdUpperBound: run.messageIdUpperBound,
      summarySink: conversationSink(store, content, run.id, conversationId),
      summarize: summarizeWith(() => adapter, { effort: () => effort, signal }),
      preserveAssistantReasoning,
      pruneOldTurnReasoning: modelContextPolicy(adapter.spec).reasoning.prunableOnRebuild,
      route: { providerName: provider, providerKind: adapter.kind },
    })
    const loop = new AgentLoop({
      adapter,
      providerName: provider,
      compaction: {
        project: (messages) => compaction.project(messages),
        run: (input) => {
          pendingCompaction = compaction.run(input)
          return pendingCompaction
        },
      },
      sha256: (text) => host.sha256(text),
      registry: tools.registry,
      systemPrompt:
        '你是 QyWork 中的 agent，在 iOS 本机项目中执行任务。使用项目相对路径，以工具回执为准。',
      persist: makePersistence({ opts: { store, content }, seqCounter: new Map() }, redactByShape),
      makeToolContext: (runId) => ({
        workspaceRoot,
        conversationId,
        runId,
        model,
        contextWindow: adapter.spec.contextWindow,
        density: runDensity(adapter),
        vision: adapter.spec.vision,
        state: new Map(),
        sink: conversationSink(store, content, runId, conversationId),
        port: tools.port,
        requestPermission: tools.requestPermission,
        signal,
      }),
    })
    const { anchor, compacted, pendingFirstAfterCompaction, previousWirePrefix } = resumeHistory(
      store,
      conversationId,
      adapter,
      provider,
    )
    const history = await buildHistory(
      store,
      conversationId,
      run.messageIdUpperBound,
      async () => {
        throw new Error('当前本机执行环境不支持附件')
      },
      { preserveAssistantReasoning },
    )
    for await (const event of loop.run({
      runId: run.id,
      history,
      cacheKey: conversationId,
      ...(anchor ? { anchor } : {}),
      ...(compacted ? { contextEstimate: compacted, pendingFirstAfterCompaction } : {}),
      ...(previousWirePrefix ? { previousWirePrefix } : {}),
      signal,
      ...(run.userMessageId ? { userMessageId: run.userMessageId } : {}),
      ...(effort ? { effort } : {}),
      compactPercent: compactPercentOf(adapter.spec.contextWindow, undefined),
    })) {
      if (event.type === 'run.error') failure = event
      // 工具发出变更信号时步骤仍在执行，提交后只从生效步骤投影清单。
      if (
        todosChanged &&
        event.type === 'tool.finished' &&
        event.status === 'success' &&
        event.outcome.data?.todos
      ) {
        todosChanged = false
        const todos = latestTodos(store, conversationId, run.id)
        if (todos) emit({ type: 'todos', runId: run.id, todos })
      }
      if (event.type === 'run.finished') {
        await drain()
        const { status, stopReason, usage } = event
        if (host.charges) await settleRunCharges(store, run.id, host.charges, usage)
        store.tx(() => {
          const interrupted = status === 'interrupted'
          finishRun(store, run.id, {
            status,
            stopReason,
            errorMessage: failure ? redactByShape(failure.message) : (event.stopDetail ?? null),
            errorCode: failure?.code ?? null,
            interruption: interrupted
              ? {
                  source: signal.reason?.source === 'consumer_closed' ? 'consumer_closed' : 'user',
                  observedAt: signal.reason?.observedAt ?? Date.now(),
                  recordedAt: Date.now(),
                  ambiguousToolExecution: stepInExecution(store, run.id),
                }
              : null,
          })
          settleRunningSteps(store, run.id)
          recordUsage(store, {
            kind: 'run',
            runId: run.id,
            conversationId,
            workspaceId: workspace.id,
            model,
            provider: adapter.kind,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedTokens: usage.cachedTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            reasoningTokens: usage.reasoningTokens,
            cost: usage.cost,
            currency: usage.currency,
          })
        })
        if (status === 'interrupted') {
          for (const settled of settledToolEvents(store, run.id)) emit(settled)
        }
      }
      emit(
        spends.length && (event.type === 'run.finished' || event.type === 'usage')
          ? { ...event, usage: { ...event.usage, media: [...spends] } }
          : event,
      )
    }
  } catch (error) {
    await drain()
    if (getRun(store, run.id)?.status === 'running') {
      store.tx(() => {
        finishRun(store, run.id, {
          status: 'failed',
          stopReason: 'internal_guard',
          errorCode: 'internal_error',
          errorMessage: redactByShape(error instanceof Error ? error.message : String(error)),
        })
        settleRunningSteps(store, run.id)
      })
    }
    throw error
  } finally {
    clearInterval(heartbeat)
  }
  return runResult(getRun(store, run.id)!)
}
