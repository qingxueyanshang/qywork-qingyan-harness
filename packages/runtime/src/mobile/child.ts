/** 本机一次执行一项子任务。父工具等待子轮结算，共用停止信号，不启动独立的后台进程。 */
import { outcomeTokens, recordBatchSpent, TodoPort, type ToolSpec } from '@qywork/agent/loop'
import {
  type AgentEvent,
  type Conversation,
  type NodeState,
  type Run,
  type RunId,
  type StepId,
  SUBAGENT_NODE_ID,
} from '@qywork/core'
import {
  createConversation,
  listChildConversations,
  listSteps,
  type Store,
  setStepNodeState,
} from '@qywork/store/mobile'
import { redactByShape } from '@qywork/tools/file-reads'
import { deliverAgentOutput } from '@qywork/tools/mobile'

export type ChildDispatch = { parent: Conversation; stepId: StepId }

export function childTool(
  store: Store,
  parent: Conversation,
  emit: (event: AgentEvent) => void,
  execute: (
    child: Conversation,
    task: string,
    stepId: StepId,
  ) => Promise<Pick<Run, 'id' | 'status' | 'stopReason' | 'errorMessage'>>,
): ToolSpec {
  return {
    name: 'subagent',
    category: 'collab',
    facet: '协作',
    verb: '派发',
    permissionEffect: 'execute',
    parallelSafe: false,
    summary: '由同项目临时子会话执行并等待结果',
    description:
      '使用当前型号和思考档位，在本机项目中独立执行 task，等待结束后返回结果。另计用量。新建填 name，续接填 subagent 编号。存在未完成待办时，parentTodo 须与其中一项逐字一致。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        subagent: { type: 'string' },
        task: { type: 'string' },
        parentTodo: { type: 'string' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    targetExtractor: (args) => String(args.name ?? args.subagent ?? ''),
    async fn(args, ctx) {
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const ref = typeof args.subagent === 'string' ? args.subagent.trim() : ''
      if (
        !task ||
        !ctx.stepId ||
        !!ref === !!name ||
        Object.entries(args).some(
          ([key, value]) =>
            value != null && !['name', 'task', 'subagent', 'parentTodo'].includes(key),
        )
      )
        return {
          status: 'failure',
          executed: false,
          message: '请填写任务，并仅指定新名称或已有子会话编号',
        }
      const unfinished =
        ctx
          .port(TodoPort)
          ?.read()
          ?.filter((t) => t.status !== 'completed') ?? []
      if (
        (unfinished.length || args.parentTodo) &&
        unfinished.filter((t) => t.content === args.parentTodo).length !== 1
      )
        return {
          status: 'failure',
          executed: false,
          errorKind: 'invalid_plan',
          message: '请将 parentTodo 绑定到唯一的未完成待办',
        }
      ctx.signal.throwIfAborted()
      const stepId = ctx.stepId as StepId
      const children = listChildConversations(store, parent.id)
      if (name && children.some((c) => c.title === name))
        return {
          status: 'failure',
          executed: false,
          message: '子会话已存在，请用编号续接',
          data: { ids: children.filter((c) => c.title === name).map((c) => c.id) },
        }
      const child = ref
        ? children.find(
            (c) =>
              c.id === ref &&
              c.workspaceId === parent.workspaceId &&
              c.source === 'temp' &&
              c.model === parent.model &&
              c.provider === parent.provider,
          )
        : createConversation(store, {
            workspaceId: parent.workspaceId,
            parentConversationId: parent.id,
            source: 'temp',
            model: parent.model,
            provider: parent.provider,
            title: name,
          })
      if (!child)
        return { status: 'failure', executed: false, message: '本会话没有该型号的指定临时子会话' }
      const start = Date.now()
      const update = (fields: Pick<NodeState, 'phase' | 'error' | 'output'>) => {
        const state: NodeState = {
          label: child.title,
          subagentId: child.id,
          kind: 'temp',
          durationMs: Date.now() - start,
          ...fields,
        }
        setStepNodeState(store, stepId, SUBAGENT_NODE_ID, state)
        emit({
          type: 'team.member',
          runId: ctx.runId as RunId,
          stepId,
          nodeId: SUBAGENT_NODE_ID,
          state,
        })
      }
      update({ phase: 'working' })
      try {
        const result = await execute(child, task, stepId)
        const steps = listSteps(store, result.id)
        const batch = steps.findLast((s) => s.kind === 'text')
        const body = batch
          ? steps
              .filter(
                (s) =>
                  s.kind === 'text' &&
                  (s.id === batch.id ||
                    (batch.providerBatchId && s.providerBatchId === batch.providerBatchId)),
              )
              .map((s) => s.content)
              .join('')
          : ''
        const receipt = deliverAgentOutput(ctx, {
          toolName: 'subagent',
          sourceType: 'subagent',
          body: redactByShape(body),
        })
        const phase =
          result.status === 'done'
            ? result.stopReason === 'awaiting_user'
              ? 'awaiting_user'
              : 'done'
            : result.status === 'interrupted'
              ? 'interrupted'
              : 'failed'
        const error = result.errorMessage ?? undefined
        update({ phase, output: receipt.text, ...(error ? { error } : {}) })
        const outcome = {
          message: error ?? `子会话 ${child.title}：${phase}`,
          data: {
            subagentId: child.id,
            name: child.title,
            kind: 'temp',
            phase,
            runId: result.id,
            output: receipt.text,
          },
          ...(receipt.resource ? { resources: [receipt.resource] } : {}),
        }
        recordBatchSpent(ctx, outcomeTokens(outcome, ctx.density))
        return { status: phase === 'done' ? 'success' : 'failure', ...outcome }
      } catch (e) {
        const error = redactByShape(e instanceof Error ? e.message : String(e))
        update({ phase: ctx.signal.aborted ? 'interrupted' : 'failed', error })
        return { status: 'failure', message: error, data: { subagentId: child.id } }
      }
    },
  }
}
