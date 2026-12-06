/** 覆盖整树预分配、跨会话派发关系、工作流检查点、目标暂停与删除原树后的续接。 */
import { expect, test } from 'bun:test'
import { type ConversationId, foldWorkflow, newConversationId } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  createConversation,
  createGoal,
  createRun,
  currentGoal,
  deleteConversation,
  finishRun,
  forkConversation,
  getConversation,
  latestTodos,
  listChildConversations,
  listConversationAttachmentPaths,
  listConversationTreeIds,
  listMessages,
  listRuns,
  listSteps,
  listWorkflowRecords,
  Store,
  setCompactionManifest,
  setStepNodeState,
  settleToolStep,
  updateGoal,
  upsertWorkspace,
} from '../index.ts'

test('删除原树后按名称与新 id 续接子会话，并在分支批准原检查点、恢复目标', () => {
  const s = new Store({ path: ':memory:' })
  try {
    const w = upsertWorkspace(s, '/work', 'w')
    const base = { workspaceId: w.id, provider: 'p', model: 'm' }
    const root = createConversation(s, { ...base, title: '根' })
    const role = createConversation(s, {
      ...base,
      parentConversationId: root.id,
      source: 'role',
      sourceRef: 'reviewer',
      title: '审查',
      model: 'm-role',
    })
    const temp = createConversation(s, {
      ...base,
      parentConversationId: root.id,
      source: 'temp',
      title: '校对',
    })
    const cli = createConversation(s, {
      ...base,
      parentConversationId: temp.id,
      source: 'cli',
      sourceRef: 'cli-tool',
      externalSession: 'external-original',
      title: '终端',
    })
    const ids = listConversationTreeIds(s, root.id)
    expect(ids).toEqual([root.id, role.id, temp.id, cli.id])
    const map = new Map(ids.map((id) => [id, newConversationId()]))
    const id = (source: ConversationId) => map.get(source)!
    const m = appendMessage(s, { conversationId: root.id, role: 'user', content: '分配任务' })
    const r = createRun(s, {
      ...base,
      conversationId: root.id,
      userMessageId: m.id,
      messageIdUpperBound: m.id,
      contextSnapshot: [],
      clientRequestId: 'parent',
    })
    const args = {
      goal: '审查并确认',
      nodes: [
        { id: 'a', subagent: role.id, task: '审查' },
        { id: 'cp', kind: 'checkpoint', needs: ['a'] },
      ],
    }
    const start = appendStep(s, {
      runId: r.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'call_start',
      providerBatchId: 'batch',
      status: 'running',
      payload: { kind: 'tool_call', args },
    })
    settleToolStep(s, start.id, 'success', {
      kind: 'tool_result',
      args,
      outcome: {
        status: 'success',
        executed: true,
        message: `workflowId=${start.id}`,
        data: { workflowId: start.id, dispatched: ['a'] },
      },
    })
    setStepNodeState(s, start.id, 'a', {
      phase: 'done',
      label: '审查',
      subagentId: role.id,
      output: '准予提交',
    })
    const childMessage = appendMessage(s, {
      conversationId: role.id,
      role: 'user',
      content: '核对原文',
      attachments: [
        { type: 'file', name: '子附件', size: 1, mime: 'text/plain', path: 'source/child.txt' },
      ],
    })
    const rr = createRun(s, {
      ...base,
      conversationId: role.id,
      userMessageId: childMessage.id,
      messageIdUpperBound: childMessage.id,
      contextSnapshot: [],
      clientRequestId: 'child',
      dispatch: { stepId: start.id, nodeId: 'a' },
    })
    const result = appendStep(s, {
      runId: rr.id,
      seq: 1,
      kind: 'text',
      content: '子会话的原始回复',
    })
    finishRun(s, rr.id, { status: 'done', stopReason: 'completed' })
    const address = `${rr.id}:${result.id}`
    setCompactionManifest(s, root.id, {
      revision: 1,
      summaries: [
        { text: `subagentId ${role.id}，原文 [message:${address}]`, through: { messageId: m.id } },
      ],
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: Date.now(),
    })
    appendStep(s, {
      runId: r.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'read_history',
      providerBatchId: 'b2',
      toolCallId: 'history',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { subagent: role.id, message_id: address },
        outcome: { status: 'success', executed: true, message: '原文' },
      },
    })
    appendStep(s, {
      runId: r.id,
      seq: 3,
      kind: 'tool_action',
      toolName: 'write_todos',
      providerBatchId: 'b3',
      toolCallId: 'todo',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { todos: [{ id: 'a', content: '确认审查', status: 'pending' }] },
        outcome: { status: 'success', executed: true, message: '已记录' },
      },
    })
    appendMessage(s, {
      conversationId: root.id,
      role: 'user',
      origin: 'workflow',
      content: `workflowId=${start.id}`,
    })
    createGoal(s, { conversationId: root.id, objective: '完成审查' })
    const originalGoal = currentGoal(s, root.id)!
    const copy = forkConversation(s, root.id, '分支', {
      conversationIds: map,
      mapAttachmentPath: (p) => p.replace('source/', 'copy/'),
    })
    expect(copy.id).toBe(id(root.id))
    expect(currentGoal(s, root.id)).toEqual(originalGoal)
    deleteConversation(s, root.id)
    expect(ids.every((old) => getConversation(s, old) === null)).toBe(true)
    expect(listConversationTreeIds(s, copy.id)).toEqual(ids.map(id))
    const children = listChildConversations(s, copy.id)
    expect(children.find((c) => c.title === '审查')).toMatchObject({
      id: id(role.id),
      source: 'role',
      sourceRef: 'reviewer',
      model: 'm-role',
      parentConversationId: copy.id,
    })
    expect(children.find((c) => c.title === '校对')).toMatchObject({
      id: id(temp.id),
      source: 'temp',
    })
    expect(getConversation(s, id(cli.id))).toMatchObject({
      parentConversationId: id(temp.id),
      source: 'cli',
      sourceRef: 'cli-tool',
      externalSession: null,
    })
    const [parentRun] = listRuns(s, copy.id),
      [childRun] = listRuns(s, id(role.id))
    const [workflow, history] = listSteps(s, parentRun!.id)
    expect(childRun).toMatchObject({ dispatchStepId: workflow!.id, dispatchNodeId: 'a' })
    const childStep = listSteps(s, childRun!.id)[0]!
    const lookup = `${childRun!.id}:${childStep.id}`
    expect(copy.compactionManifest!.summaries[0]?.text).toBe(
      `subagentId ${id(role.id)}，原文 [message:${lookup}]`,
    )
    expect(history?.payload).toMatchObject({ args: { subagent: id(role.id), message_id: lookup } })
    expect(childStep.content).toBe('子会话的原始回复')
    expect(listMessages(s, copy.id).at(-1)?.content).toBe(`workflowId=${workflow!.id}`)
    expect(listConversationAttachmentPaths(s, id(role.id))).toEqual(['copy/child.txt'])
    expect(latestTodos(s, copy.id)?.[0]?.content).toBe('确认审查')
    expect(foldWorkflow(listWorkflowRecords(s, copy.id), workflow!.id)).toMatchObject({
      ok: true,
      projection: {
        phase: 'waiting_review',
        checkpointId: 'cp',
        results: { a: { subagentId: id(role.id), output: '准予提交' } },
      },
    })
    const resume = appendMessage(s, {
      conversationId: id(role.id),
      role: 'user',
      content: '继续核查',
    })
    const next = createRun(s, {
      ...base,
      conversationId: id(role.id),
      userMessageId: resume.id,
      messageIdUpperBound: resume.id,
      contextSnapshot: [],
      clientRequestId: 'resume',
    })
    expect(next.inherited).toBeUndefined()
    expect(listMessages(s, id(role.id)).map((m) => m.content)).toEqual(['核对原文', '继续核查'])
    const parentNext = createRun(s, {
      ...base,
      conversationId: copy.id,
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
      clientRequestId: 'review',
    })
    const review = { checkpointId: 'cp', decision: 'approve', note: '确认' }
    appendStep(s, {
      runId: parentNext.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      providerBatchId: 'b4',
      toolCallId: 'call_review',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { workflowId: workflow!.id, ...review },
        outcome: {
          status: 'success',
          executed: true,
          message: '已批准',
          data: { workflowId: workflow!.id, dispatched: [], review },
        },
      },
    })
    expect(foldWorkflow(listWorkflowRecords(s, copy.id), workflow!.id)).toMatchObject({
      ok: true,
      projection: { phase: 'completed' },
    })
    const goal = currentGoal(s, copy.id)!
    expect(goal.id).not.toBe(originalGoal.id)
    expect(goal).toMatchObject({
      status: 'paused',
      revision: originalGoal.revision + 1,
      objective: originalGoal.objective,
    })
    expect(
      updateGoal(s, {
        conversationId: copy.id,
        goalId: goal.id,
        revision: goal.revision,
        action: 'resume',
      }),
    ).toMatchObject({ ok: true, goal: { status: 'active' } })
  } finally {
    s.close()
  }
})

test('附件准备期间新增子会话或目标 id 冲突时不留下部分会话树', () => {
  const s = new Store({ path: ':memory:' })
  try {
    const w = upsertWorkspace(s, '/work', 'w'),
      base = { workspaceId: w.id, model: 'm', provider: 'p' }
    const root = createConversation(s, base),
      ids = new Map([[root.id, newConversationId()]])
    const child = createConversation(s, { ...base, source: 'temp', parentConversationId: root.id })
    expect(() => forkConversation(s, root.id, '失败', { conversationIds: ids })).toThrow(
      '会话树已变更',
    )
    expect(getConversation(s, ids.get(root.id)!)).toBeNull()
    ids.set(child.id, root.id)
    expect(() => forkConversation(s, root.id, '失败', { conversationIds: ids })).toThrow()
    expect(getConversation(s, ids.get(root.id)!)).toBeNull()
  } finally {
    s.close()
  }
})
