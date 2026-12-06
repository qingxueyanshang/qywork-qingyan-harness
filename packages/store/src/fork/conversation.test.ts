/** 覆盖会话分支的历史投影、摘要与资源回查、运行中快照、附件枚举与账目隔离。 */
import { afterEach, expect, test } from 'bun:test'
import {
  type Attachment,
  emptyBreakdown,
  emptyOmitted,
  newConversationId,
  type StepPayload,
} from '@qywork/core'
import {
  appendMessage,
  appendStep,
  appendTextToStep,
  ContentStore,
  compactionRecords,
  conversationRequests,
  createConversation,
  createGoal,
  createRun,
  currentGoal,
  deleteConversation,
  forkConversation,
  getConversation,
  getConversationStep,
  getResource,
  latestSubagentPhases,
  latestTodos,
  listChildConversations,
  listConversationAttachmentPaths,
  listConversationHistoryPage,
  listMessages,
  listResourcesForRun,
  listRunContextSnapshots,
  listRuns,
  listSteps,
  listWorkflowRecords,
  loadToolImages,
  markRunRunning,
  markStepExecuting,
  openProviderRequest,
  recordUsage,
  referencedContentHashes,
  registerResource,
  Store,
  setCompactionManifest,
  setStepNodeState,
  settleToolStep,
  updateRunUsage,
  upsertWorkspace,
  usageTotals,
} from '../index.ts'

const opened: { close(): void }[] = []
afterEach(() => {
  for (const item of opened.splice(0)) item.close()
})
function fixture() {
  const s = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  opened.push(s, content)
  const w = upsertWorkspace(s, '/work', '副本测试')
  const c = createConversation(s, {
    workspaceId: w.id,
    model: 'm',
    provider: 'p',
    mode: 'full',
    title: '原件',
  })
  const file: Attachment = {
    type: 'file',
    name: `${c.id}.txt`,
    path: `.tmp/${c.id}/a.txt`,
    mime: 'text/plain',
    size: 7,
  }
  const m = appendMessage(s, {
    conversationId: c.id,
    role: 'user',
    content: `保留文件路径 ${file.path}`,
    attachments: [file],
  })
  const run = createRun(s, {
    workspaceId: w.id,
    conversationId: c.id,
    userMessageId: m.id,
    messageIdUpperBound: m.id,
    provider: 'p',
    model: 'm',
    clientRequestId: 'req',
    contextSnapshot: [{ group: 'workspaceState', content: `临时目录：.tmp/${c.id}` }],
  })
  const add = (
    seq: number,
    toolName: string,
    payload: StepPayload,
    status: 'success' | 'running' = 'success',
  ) =>
    appendStep(s, {
      runId: run.id,
      seq,
      kind: 'tool_action',
      toolName,
      toolCallId: `call_${seq}`,
      providerBatchId: `batch_${seq}`,
      payload,
      status,
    })
  return { s, w, c, m, run, content, file, add }
}

test('压缩边界、摘要全文、历史步骤与图片资源在原会话删除后仍可读取', () => {
  const { s, c, m, run, content, file, add } = fixture()
  const text = appendStep(s, { runId: run.id, seq: 0, kind: 'text', content: '完整答复' })
  const image = add(1, 'read_file', { kind: 'tool_call', args: { path: file.path } })
  settleToolStep(
    s,
    image.id,
    'success',
    {
      kind: 'tool_result',
      args: { path: file.path },
      outcome: {
        status: 'success',
        executed: true,
        message: '读取完成',
        data: { raw: m.id, images: [{ data: 'YWJj', mime: 'image/png' }] },
      },
    },
    4,
    content,
  )
  const [bytes] = listResourcesForRun(s, run.id)
  const address = `${run.id}:${image.id}`
  const summary = `按 [message:${m.id}] 读取 [action:${address}]；文件路径 ${file.path}`
  const blob = content.put(Buffer.from(summary))
  const full = registerResource(s, {
    runId: run.id,
    toolName: 'compaction',
    sourceType: 'summary',
    status: 'complete',
    contentHash: blob.contentHash,
    sizeBytes: blob.originalBytes,
  })
  const cut = { messageId: m.id, step: `${run.id}:000000001` }
  setCompactionManifest(s, c.id, {
    revision: 3,
    createdAt: 5,
    compactedMessageCount: 1,
    summaries: [{ text: `完整摘要：read_resource ${full.id}`, through: cut }],
    condensedThrough: cut,
    recentDialogueKeys: [`${m.id}|${cut.step}`],
    facts: {
      filesTouched: [file.path],
      openItems: [],
      userConstraints: [`原文 [message:${m.id}]`],
      resources: [`截图 [action:${address}] → ${bytes!.id}`],
      activeTasks: ['cmd_1'],
    },
  })
  appendStep(s, {
    runId: run.id,
    seq: 2,
    kind: 'compaction',
    status: 'success',
    payload: {
      kind: 'compaction',
      phase: 'done',
      manifestRevision: 3,
      compactedMessages: 1,
      summaryCut: cut,
      condenseCut: cut,
    },
  })
  add(3, 'read_history', {
    kind: 'tool_result',
    args: { step_id: address },
    outcome: {
      status: 'success',
      executed: true,
      message: '读取执行记录',
      data: { hits: [`[action:${address}] 查询`] },
    },
  })
  const copy = forkConversation(s, c.id, '分支', { content })
  const [cm] = listMessages(s, copy.id)
  const [cr] = listRuns(s, copy.id)
  const [ct, ci, , history] = listSteps(s, cr!.id)
  const resources = listResourcesForRun(s, cr!.id)
  const summaryRef = resources.find((r) => r.sourceType === 'summary')!
  const imageRef = resources.find((r) => r.sourceType === 'tool_image')!
  const copyAddress = `${cr!.id}:${ci!.id}`
  const copyCut = { messageId: cm!.id, step: `${cr!.id}:000000001` }
  expect(cr!.id).not.toBe(run.id)
  expect(cm!.id).not.toBe(m.id)
  expect(ct!.id).not.toBe(text.id)
  expect(ci!.id).not.toBe(image.id)
  expect(imageRef.id).not.toBe(bytes!.id)
  expect(imageRef.contentHash).toBe(bytes!.contentHash)
  expect(summaryRef.contentHash).not.toBe(full.contentHash)
  expect(copy.compactionManifest).toMatchObject({
    summaries: [{ text: `完整摘要：read_resource ${summaryRef.id}`, through: copyCut }],
    condensedThrough: copyCut,
    recentDialogueKeys: [`${cm!.id}|${copyCut.step}`],
    facts: {
      resources: [`截图 [action:${copyAddress}] → ${imageRef.id}`],
      filesTouched: [file.path],
    },
  })
  expect(copy.compactionManifest?.facts.activeTasks).toBeUndefined()
  expect(compactionRecords(s, copy.id)[0]?.condenseCut).toEqual(copyCut)
  expect(conversationRequests(s, copy.id, null)).toMatchObject({
    requests: [],
    compactions: [],
    tools: [],
  })
  expect(getConversationStep(s, copy.id, image.id)).toBeNull()
  expect(history?.payload).toMatchObject({
    args: { step_id: copyAddress },
    outcome: { data: { hits: [`[action:${copyAddress}] 查询`] } },
  })
  expect(getConversation(s, c.id)?.compactionManifest?.condensedThrough).toEqual(cut)
  deleteConversation(s, c.id)
  content.collectGarbage(referencedContentHashes(s))
  expect(getResource(s, bytes!.id)).toBeNull()
  expect(Buffer.from(content.readAll(summaryRef.contentHash!)!).toString()).toBe(
    `按 [message:${cm!.id}] 读取 [action:${copyAddress}]；文件路径 ${file.path}`,
  )
  expect(loadToolImages(s, content, [ci!])[0]?.payload).toMatchObject({
    args: { path: file.path },
    outcome: { data: { raw: m.id, images: [{ data: 'YWJj', mime: 'image/png' }] } },
  })
  expect(listRunContextSnapshots(s, copy.id)).toEqual([
    {
      runId: cr!.id,
      userMessageId: cm!.id,
      segments: [{ group: 'workspaceState', content: `临时目录：.tmp/${c.id}` }],
    },
  ])
})

test('主会话运行中也可分支，已完成的子任务、后续回执与账目相互独立', () => {
  const { s, w, c, m, run, add } = fixture()
  const child = createConversation(s, {
    workspaceId: w.id,
    provider: 'p',
    model: 'b',
    source: 'temp',
    parentConversationId: c.id,
  })
  markRunRunning(s, run.id)
  createGoal(s, { conversationId: c.id, objective: '完成检查' })
  const req = openProviderRequest(s, {
    runId: run.id,
    purpose: 'turn',
    turnIndex: 1,
    retryIndex: 0,
    model: 'm',
    measuredInputTokens: 10,
    sentCategories: emptyBreakdown(),
    omittedCategories: emptyOmitted(),
    payloadHash: 'payload',
    cacheRouteFingerprint: null,
  })
  const tool = add(1, 'workflow', {
    kind: 'tool_result',
    args: { task: '检查输出' },
    outcome: { status: 'success', executed: true, message: '已派发' },
    nodes: {
      a: { label: '审查', phase: 'done', output: '返回审查结果', subagentId: child.id },
      b: { label: '测试', phase: 'done', output: '已通过' },
    },
  })
  const ongoing = add(2, 'run_command', { kind: 'tool_call', args: { command: 'test' } }, 'running')
  markStepExecuting(s, ongoing.id)
  add(3, 'write_todos', {
    kind: 'tool_result',
    args: { todos: [{ id: 't', content: '检查', status: 'in_progress' }] },
    outcome: { status: 'success', executed: true, message: '已记录' },
  })
  const output = appendStep(s, { runId: run.id, seq: 4, kind: 'text', content: '部分答复' })
  appendMessage(s, { conversationId: c.id, role: 'user', origin: 'subagent', content: '首份回执' })
  recordUsage(s, {
    kind: 'run',
    conversationId: c.id,
    workspaceId: w.id,
    runId: run.id,
    model: 'm',
    provider: 'p',
    cost: 8,
    currency: 'CREDIT',
    inputTokens: 30,
    outputTokens: 7,
  })
  updateRunUsage(s, run.id, {
    inputTokens: 30,
    outputTokens: 7,
    reasoningTokens: 2,
    cost: 8,
    currency: 'CREDIT',
    cachedTokens: 3,
    cacheWriteTokens: 4,
    turns: [],
  })
  const before = usageTotals(s)
  const copied = forkConversation(s, c.id, '独立分支')
  const page = listConversationHistoryPage(s, copied.id, { limit: 100 })
  expect(copied).toMatchObject({
    parentConversationId: null,
    source: null,
    sourceRef: null,
    externalSession: null,
    mode: 'full',
    provider: 'p',
    model: 'm',
  })
  expect(page.messages.map((x) => x.content)).toEqual([m.content, '首份回执'])
  expect(page.runs[0]).toMatchObject({
    status: 'interrupted',
    inherited: true,
    userMessageId: page.messages[0]!.id,
    messageIdUpperBound: page.messages[0]!.id,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      reasoningTokens: 0,
      cachedTokens: null,
      cacheWriteTokens: null,
      turns: [],
    },
    dispatchStepId: null,
    dispatchNodeId: null,
  })
  expect(page.runs[0]!.clientRequestId).not.toBe(run.clientRequestId)
  expect(page.steps[0]!.payload).toMatchObject({
    args: { task: '检查输出' },
    nodes: {
      a: { phase: 'done', label: '审查', subagentId: listChildConversations(s, copied.id)[0]!.id },
      b: { phase: 'done', output: '已通过' },
    },
  })
  expect(JSON.stringify(page.steps[0]!.payload)).not.toContain(child.id)
  expect(page.steps[1]).toMatchObject({
    status: 'failure',
    executionStartedAt: null,
    payload: { args: { command: 'test' }, outcome: { executed: true, resultState: 'unknown' } },
  })
  expect(page.todos).toEqual(latestTodos(s, c.id)!)
  expect(currentGoal(s, copied.id)?.status).toBe('paused')
  expect(currentGoal(s, c.id)?.status).toBe('active')
  expect(latestTodos(s, c.id)).toHaveLength(1)
  expect(listWorkflowRecords(s, copied.id)).toHaveLength(1)
  expect(latestSubagentPhases(s, copied.id).get(listChildConversations(s, copied.id)[0]!.id)).toBe(
    'done',
  )
  expect(listChildConversations(s, copied.id)).toHaveLength(1)
  expect(conversationRequests(s, c.id, null)?.requests[0]?.id).toBe(req.id)
  expect(conversationRequests(s, copied.id, null)?.requests).toEqual([])
  expect(usageTotals(s)).toEqual(before)
  expect(usageTotals(s, { conversationId: copied.id })).toMatchObject({
    entries: 0,
    inputTokens: 0,
    outputTokens: 0,
    cost: {},
  })
  appendTextToStep(s, output.id, '，后续答复')
  setStepNodeState(s, tool.id, 'a', {
    label: '审查',
    phase: 'done',
    subagentId: child.id,
    output: '后续结果',
  })
  appendMessage(s, { conversationId: c.id, role: 'user', origin: 'subagent', content: '后续结果' })
  expect(listConversationHistoryPage(s, copied.id, { limit: 100 })).toEqual(page)
  expect(getConversationStep(s, c.id, ongoing.id)?.status).toBe('running')
  const own = createRun(s, {
    workspaceId: w.id,
    conversationId: copied.id,
    userMessageId: null,
    messageIdUpperBound: null,
    clientRequestId: 'req',
    provider: 'p',
    model: 'm',
    contextSnapshot: [],
  })
  recordUsage(s, {
    kind: 'run',
    conversationId: copied.id,
    workspaceId: w.id,
    runId: own.id,
    model: 'm',
    provider: 'p',
    cost: 2,
    currency: 'CREDIT',
    inputTokens: 11,
    outputTokens: 3,
  })
  expect(
    listRuns(s, copied.id)
      .filter((r) => !r.inherited)
      .map((r) => r.id),
  ).toEqual([own.id])
  expect(usageTotals(s, { conversationId: copied.id })).toMatchObject({
    entries: 1,
    inputTokens: 11,
    outputTokens: 3,
    cost: { CREDIT: 2 },
  })
  expect(usageTotals(s)).toMatchObject({
    entries: 2,
    inputTokens: 41,
    outputTokens: 10,
    cost: { CREDIT: 10 },
  })
})

test('附件枚举只包含本会话两类用户输入；预分配 ID、路径改写和事务回滚', () => {
  const { s, w, c, m, run, file } = fixture()
  const second = { ...file, path: '用户文件.txt' }
  appendStep(s, {
    runId: run.id,
    seq: 0,
    kind: 'user',
    content: `[message:${m.id}] ${file.path}`,
    payload: { kind: 'user', attachments: [file, second] },
  })
  const child = createConversation(s, {
    workspaceId: w.id,
    provider: 'p',
    model: 'm',
    source: 'temp',
    parentConversationId: c.id,
  })
  appendMessage(s, {
    conversationId: child.id,
    role: 'user',
    content: '独立子会话',
    attachments: [{ ...file, path: '子会话.txt' }],
  })
  expect(listConversationAttachmentPaths(s, c.id)).toEqual([file.path, second.path].sort())
  const id = newConversationId()
  expect(() =>
    forkConversation(s, c.id, '失败', {
      id,
      mapAttachmentPath: (path) => {
        if (path === second.path) throw new Error('尚未准备')
        return path
      },
    }),
  ).toThrow('尚未准备')
  expect(getConversation(s, id)).toBeNull()
  expect(listMessages(s, id)).toEqual([])
  const mapped = forkConversation(s, c.id, '分支', {
    id,
    mapAttachmentPath: (path) => (path === file.path ? '分支附件/1.txt' : path),
  })
  expect(mapped.id).toBe(id)
  expect(listConversationAttachmentPaths(s, id)).toEqual(['分支附件/1.txt', second.path].sort())
  const page = listConversationHistoryPage(s, id, { limit: 1 })
  expect(page.messages[0]).toMatchObject({
    content: m.content,
    attachments: [{ name: file.name, path: '分支附件/1.txt' }],
  })
  expect(page.steps[0]).toMatchObject({
    content: `[message:${m.id}] ${file.path}`,
    payload: { attachments: [{ ...file, path: '分支附件/1.txt' }, second] },
  })
  expect(() => forkConversation(s, c.id, '重名', { id })).toThrow()
  expect(() => forkConversation(s, newConversationId(), '不存在')).toThrow('会话不存在')
  expect(getConversation(s, id)?.title).toBe('分支')
  expect(listConversationAttachmentPaths(s, c.id)).toContain(file.path)
})
