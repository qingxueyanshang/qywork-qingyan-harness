/**
 * 覆盖范围：`compaction.ts`（选界 / 收纳 / 摘要接入 / 三区投影 / 落库守卫，含附带文本块按声明大小计量），
 * 以及压缩记录不进入历史投影（`transcript.ts`）。
 * 压缩算法本身由 `agent/compaction.test.ts` 覆盖，与主循环的接入由
 * `agent/src/loop/compact.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { CompactionRunInput, Summarizer } from '@qywork/agent'
import {
  AgentLoop,
  assembleMessages,
  COMPACTION_HARD_CAP_TOKENS,
  COMPACTION_PROJECTION_FLOOR_TOKENS,
  COMPACTION_TARGET_TOKENS,
  compactionRecordOf,
  deliveryCap,
  openBatchBudget,
  softLimit,
  ToolRegistry,
  tailRetain,
} from '@qywork/agent'
import { baseCtx, fakeAdapter } from '@qywork/agent/fixtures.test-helper'
import type { WireMessage } from '@qywork/ai'
import {
  buildAdapter,
  DEFAULT_DENSITY,
  estimateMessages,
  estimateText,
  textFeatures,
} from '@qywork/ai'
import type { MessageId } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  ContentStore,
  createConversation,
  createRun,
  getConversation,
  listProviderRequests,
  listSteps,
  recordCompactionStep,
  Store,
  setCompactionManifest,
  settleToolStep,
  upsertWorkspace,
} from '@qywork/store'
import { RuntimeCompaction } from './compaction.ts'
import { historyPortFor } from './session/history-port.ts'
import { makePersistence } from './session/persistence.ts'
import { RuntimeSink } from './sink.ts'
import { buildHistory } from './transcript.ts'

const blobs = new ContentStore(':memory:')

/** 加长助手回复，使单元之间存在体积差异，选界不会把全部单元划到同一侧。 */
const PAD = 'x'.repeat(1000)

/**
 * 按真实形状落库一轮对话：用户消息写入 `messages`，助手回复是该消息所属 run 中的 text step。
 * 返回用户消息 id。
 */
function turn(
  store: Store,
  workspaceId: string,
  conversationId: string,
  user: string,
  reply: string | null,
): MessageId {
  const message = appendMessage(store, {
    conversationId: conversationId as never,
    role: 'user',
    content: user,
  })
  if (reply !== null) {
    const run = createRun(store, {
      conversationId: conversationId as never,
      workspaceId: workspaceId as never,
      provider: 'p',
      model: 'm',
      clientRequestId: `reply-${message.id}`,
      userMessageId: message.id,
      messageIdUpperBound: message.id,
      contextSnapshot: [],
    })
    appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'text',
      content: reply,
      providerBatchId: `bt_reply_${message.id}`,
    })
  }
  return message.id
}

/** `messageCount` 条对话：偶数位是用户消息，奇数位是上一条消息的助手回复。`ids` 只含用户消息。 */
function fresh(messageCount = 8) {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const conv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: 't',
  })
  const ids: MessageId[] = []
  for (let i = 0; i < messageCount; i += 2) {
    ids.push(
      turn(
        store,
        ws.id,
        conv.id,
        i === 0 ? '重构认证模块，不要动 legacy/' : `第 ${i} 条消息`,
        i + 1 < messageCount ? `第 ${i + 1} 条 ${PAD}` : null,
      ),
    )
  }
  return { store, ws, conv, ids }
}

const summary: Summarizer = async () => '模型写的摘要'

function port(store: Store, conversationId: string, summarize: Summarizer = summary) {
  return new RuntimeCompaction({
    store,
    conversationId: conversationId as never,
    workspaceRoot: process.cwd(),
    messageIdUpperBound: null,
    summarize,
  })
}

/** 端口计量回收量的装配（`CompactionRunInput.measure`）。夹具没有媒体缩小与推理裁剪，结果即投影的估算。 */
function measureOf(history: WireMessage[]): CompactionRunInput['measure'] {
  return (project) => estimateMessages(project(history), DEFAULT_DENSITY)
}

/**
 * 构造刚越过阈值的占用：占用取会话装配后的真实估算，窗口取同一数值。
 *
 * 因此软阈值（窗口的 80%）必定低于占用，保留预算（窗口的 1/4）保留尾部：
 * 无需推测某个模型的具体数值，估算系数微调时也不会导致大量用例失败。
 */
async function pressure(store: Store, conversationId: string): Promise<CompactionRunInput> {
  const history = await buildHistory(store, conversationId as never, null, async (c) => c)
  const total = estimateMessages(history, DEFAULT_DENSITY)
  return {
    trigger: 'automatic',
    model: 'm',
    latestUnitSeen: false,
    occupancy: total,
    estimatedOccupancy: total,
    measure: measureOf(history),
    contextWindow: total,
    compactPercent: 80,
    density: DEFAULT_DENSITY,
  }
}

async function history(store: Store, conversationId: string): Promise<WireMessage[]> {
  return buildHistory(store, conversationId as never, null, async (c) => c)
}

/** 为一条 run 添加 n 个工具批次，每个批次一条调用，结果正文按 payloadChars 填充。 */
function addToolWaves(
  store: Store,
  runId: string,
  waves: number,
  payloadChars: number,
  startSeq = 1,
): void {
  for (let w = 0; w < waves; w++) {
    const step = appendStep(store, {
      runId: runId as never,
      seq: startSeq + w,
      kind: 'tool_action',
      toolName: 'run_command',
      toolCallId: `call_${w}`,
      providerBatchId: `bt_${w}`,
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: {},
      outcome: {
        status: 'success',
        executed: true,
        message: `第 ${w} 波跑完`,
        data: { stdout: 'y'.repeat(payloadChars) },
        resources: [
          {
            resourceId: `rs_${w}` as never,
            status: 'partial',
            contentHash: null,
            sizeBytes: payloadChars,
            mimeType: 'text/plain',
            coverage: { deliveredBytes: 100, totalBytes: payloadChars, truncated: true },
          },
        ],
      },
      action: {
        kind: 'run',
        head: '命令执行',
        verb: '运行',
        object: `npm test --scope=pkg${w}`,
        target: `npm test --scope=pkg${w}`,
      },
    })
  }
}

describe('压缩是投影，不销毁数据', () => {
  test('压缩后原始消息完整保留', async () => {
    const { store, conv } = fresh()
    const before = store.db
      .query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?',
      )
      .get(conv.id)!.n

    const r = await port(store, conv.id).run(await pressure(store, conv.id))
    expect(r.status).toBe('compacted')

    const after = store.db
      .query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?',
      )
      .get(conv.id)!.n
    expect(after).toBe(before)
    store.close()
  })

  test('manifest 保存在 conversations 上，可跨进程恢复', async () => {
    const { store, conv } = fresh()
    await port(store, conv.id).run(await pressure(store, conv.id))

    const reloaded = getConversation(store, conv.id)!.compactionManifest
    expect(reloaded).not.toBeNull()
    expect(reloaded!.revision).toBe(1)
    expect(reloaded!.condensedThrough).toBeDefined()
    expect(reloaded!.contextAfter?.model).toBe('m')
    expect(reloaded!.contextAfter?.measured).toBeLessThan(
      (await pressure(store, conv.id)).estimatedOccupancy,
    )
    store.close()
  })
})

/**
 * 压缩记录只供界面显示，不进入模型可见的历史。请求体中读取步骤表的只有历史投影，
 * 因此投影的指纹不变即请求体不变。
 */
describe('压缩记录不进入历史投影', () => {
  test('增加压缩记录、记录补上压缩后占用与边界，前后装配出的历史投影指纹相同', async () => {
    const { store, ws, conv } = fresh()
    const outcome = await port(store, conv.id).run(await pressure(store, conv.id))
    if (outcome.status !== 'compacted') throw new Error(`压缩未写入 manifest：${outcome.status}`)
    // 压缩之后的一轮：两次生成之间写入压缩记录，与发送前压缩的位置相同。
    const message = appendMessage(store, { conversationId: conv.id, role: 'user', content: '继续' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'after-compaction',
      userMessageId: message.id,
      messageIdUpperBound: message.id,
      contextSnapshot: [],
    })
    appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'text',
      content: '第一段',
      providerBatchId: 'bt_1',
    })
    appendStep(store, {
      runId: run.id,
      seq: 3,
      kind: 'text',
      content: '第二段',
      providerBatchId: 'bt_2',
    })
    const fingerprint = async () =>
      createHash('sha256')
        .update(JSON.stringify(port(store, conv.id).project(await history(store, conv.id))))
        .digest('hex')
    const without = await fingerprint()

    const payload = {
      kind: 'compaction' as const,
      phase: 'done' as const,
      manifestRevision: outcome.manifest.revision,
      compactedMessages: outcome.manifest.compactedMessageCount,
      summarized: outcome.summarized,
      trigger: 'automatic' as const,
      occupancy: 900_000,
      estimatedOccupancy: 900_000,
      contextWindow: 1_000_000,
    }
    recordCompactionStep(store, run.id, 2, payload)
    const before = await fingerprint()
    recordCompactionStep(store, run.id, 2, { ...payload, ...compactionRecordOf(outcome.manifest) })
    const after = await fingerprint()

    expect(listSteps(store, run.id).find((s) => s.seq === 2)?.payload).toMatchObject({
      occupancyAfter: getConversation(store, conv.id)!.compactionManifest!.contextAfter!.total,
      condenseCut: getConversation(store, conv.id)!.compactionManifest!.condensedThrough,
    })
    expect(before).toBe(without)
    expect(after).toBe(without)
    store.close()
  })
})

describe('投影三区', () => {
  test('未压缩时原样返回', async () => {
    const { store, conv } = fresh()
    const h = await history(store, conv.id)
    expect(port(store, conv.id).project(h)).toHaveLength(h.length)
    store.close()
  })

  test('摘要线以内替换为摘要与事实清单两条消息，尾部保持原样', async () => {
    const { store, conv } = fresh()
    const p = port(store, conv.id)
    await p.run(await pressure(store, conv.id))

    const h = await history(store, conv.id)
    const projected = p.project(h)
    expect(projected.length).toBeLessThan(h.length)
    expect(projected[0]!.content).toContain('被压缩的早期对话摘要')
    expect(projected[1]!.content).toContain('事实清单')
    // 最后一条始终保留：压缩该条会使模型丢失当前的提问。
    expect(projected[projected.length - 1]!.content).toBe(h[h.length - 1]!.content as string)
    store.close()
  })

  test('最新运行上下文跨过摘要线时只保留一份，并紧邻摘要用户消息', async () => {
    // 8 条消息时投影预算小于投影的固定部分，摘要作废，投影中没有摘要消息。
    const { store, ws, conv, ids } = fresh(12)
    createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'context-pin',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [
        { content: '工作区：C:/ws', group: 'workspaceState' },
        { content: '## 记忆索引\n- no-repeat', group: 'memory' },
      ],
    })
    const p = port(store, conv.id)
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')

    const projected = p.project(await history(store, conv.id))
    expect(projected.slice(0, 3).map((message) => message.role)).toEqual([
      'context',
      'context',
      'user',
    ])
    expect(projected.filter((message) => message.role === 'context')).toHaveLength(2)
    expect(projected[0]!.content).toBe('工作区：C:/ws')
    expect(projected[2]!.content).toContain('被压缩的早期对话摘要')
    store.close()
  })

  test('与上一轮相同的段只回放一次；被摘要线折叠后从最新快照补回，段既不丢失也不重复', async () => {
    const { store, ws, conv, ids } = fresh(8)
    const segments = [
      { content: '工作区：C:/ws', group: 'workspaceState' as const },
      { content: '## 记忆索引\n- no-repeat', group: 'memory' as const },
    ]
    for (const [i, userMessageId] of [ids[0]!, ids[1]!, ids[2]!].entries()) {
      createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `dedupe-${i}`,
        userMessageId,
        messageIdUpperBound: userMessageId,
        contextSnapshot: segments,
      })
    }
    const raw = await history(store, conv.id)
    expect(raw.filter((message) => message.role === 'context').map((m) => m.content)).toEqual([
      '工作区：C:/ws',
      '## 记忆索引\n- no-repeat',
    ])

    const p = port(store, conv.id)
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')
    const projected = p.project(await history(store, conv.id))
    expect(projected.filter((message) => message.role === 'context').map((m) => m.content)).toEqual(
      ['工作区：C:/ws', '## 记忆索引\n- no-repeat'],
    )
    expect(projected.slice(0, 3).map((message) => message.role)).toEqual([
      'context',
      'context',
      'user',
    ])
    store.close()
  })

  test('旧 manifest 在消息上界内重建前缀，不补入排队轮次的快照', async () => {
    const { store, ws, conv } = fresh(0)
    try {
      const snapshot = (content: string) => {
        const id = turn(store, ws.id, conv.id, content, null)
        createRun(store, {
          workspaceId: ws.id,
          conversationId: conv.id,
          provider: 'p',
          model: 'm',
          clientRequestId: id,
          userMessageId: id,
          messageIdUpperBound: id,
          contextSnapshot: [{ group: 'workspaceState', content }],
        })
        return id
      }
      const bound = snapshot('本轮快照')
      setCompactionManifest(store, conv.id, {
        revision: 1,
        summaries: [{ text: '此前摘要', through: { messageId: bound } }],
        compactedMessageCount: 1,
        facts: { filesTouched: [], openItems: [], userConstraints: [] },
        createdAt: 1,
      })
      const project = async () =>
        new RuntimeCompaction({
          store,
          workspaceRoot: process.cwd(),
          conversationId: conv.id,
          messageIdUpperBound: bound,
          summarize: summary,
        }).project(await buildHistory(store, conv.id, bound, async (c) => c))
      const before = await project()
      expect(before[0]?.content).toBe('本轮快照')
      snapshot('排队轮次的快照')
      expect(await project()).toEqual(before)
    } finally {
      store.close()
    }
  })

  test('折叠区的附件保留在已有前缀中，后续工具批次不改变该前缀，未读工具批次也不改写已保存的用户正文', () => {
    const { store, conv, ids } = fresh(2)
    try {
      const id = ids[0]!
      setCompactionManifest(store, conv.id, {
        revision: 1,
        summaries: [{ text: '摘要', through: { messageId: id } }],
        recentDialogueKeys: [`${id}|`],
        compactedMessageCount: 1,
        facts: { filesTouched: [], openItems: [], userConstraints: [] },
        createdAt: 1,
      })
      const image = (bytes: number) => ({
        type: 'image' as const,
        mimeType: 'image/png',
        source: { kind: 'resource' as const, resourceId: `rs_${bytes}`, bytes, size: null },
      })
      const p = port(store, conv.id)
      const assemble = (rows: WireMessage[]) =>
        assembleMessages(rows, (rows) => p.project(rows), {
          caps: { image: true, video: null },
          envelope: 'test',
          replay: { text: 'none', opaque: false },
          definitions: null,
        }).messages
      const raw: WireMessage[] = [
        {
          role: 'user',
          _messageId: id,
          content: [image(7 * 1024 ** 2), { type: 'text', text: '请核对附件。' }],
        },
      ]
      const prefix = assemble(raw)
      const batch: WireMessage[] = [
        {
          role: 'assistant',
          content: '',
          toolCalls: ['a', 'b'].map((id) => ({ id, name: 'read_file', arguments: {} })),
        },
        ...['a', 'b'].map((id) => ({
          role: 'tool' as const,
          toolCallId: id,
          content: [{ type: 'text' as const, text: '{}' }, image(2 * 1024 ** 2)],
        })),
      ]
      const after = assemble([...raw, ...batch])
      expect(after.slice(-3)).toEqual(batch)
      expect(after.slice(0, -3)).toEqual(prefix)
    } finally {
      store.close()
    }
  })

  test('最后一次成功 write_todos 跨摘要与收纳仍保留完整调用和结果', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-pin',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_1',
      providerBatchId: 'todo_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '检查缓存', status: 'completed' },
          { content: '验证重启', status: 'in_progress' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '待办已更新' },
    })
    addToolWaves(store, run.id, 24, 3000, 2)
    const p = port(store, conv.id)
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')

    const projected = p.project(await history(store, conv.id))
    const assistant = projected.find((message) =>
      message.toolCalls?.some((call) => call.name === 'write_todos'),
    )
    expect(assistant).toBeDefined()
    const call = assistant!.toolCalls!.find((item) => item.name === 'write_todos')!
    expect(call.arguments).toEqual({
      todos: [
        { content: '检查缓存', status: 'completed' },
        { content: '验证重启', status: 'in_progress' },
      ],
    })
    const result = projected.find(
      (message) => message.role === 'tool' && message.toolCallId === call.id,
    )
    expect(JSON.parse(String(result?.content)).status).toBe('success')
    expect(projected.filter((message) => message.toolCallId === call.id)).toHaveLength(1)
    store.close()
  })

  test('权限拒绝后按受阻回执置顶清单，压缩不改写模型误报完成的原始参数', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-permission',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_permission',
      providerBatchId: 'permission_batch',
      callIndex: 0,
      status: 'running',
    })
    const args = { todos: [{ content: '保存副本', status: 'completed' }] }
    const todos = [
      {
        id: 'todo_1',
        content: '保存副本',
        status: 'blocked',
        blocker: 'user_only',
        need: '授权写入',
      },
    ]
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args,
      outcome: { status: 'success', executed: true, message: '已标为受阻', data: { todos } },
    })
    addToolWaves(store, run.id, 24, 3000, 2)
    const p = port(store, conv.id)
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')
    const projected = p.project(await history(store, conv.id))
    const call = projected.flatMap((m) => m.toolCalls ?? []).find((c) => c.id === 'todo_permission')
    expect(call?.arguments).toEqual(args)
    const reply = projected.find((m) => m.toolCallId === call?.id && m.role === 'tool')
    expect(JSON.parse(String(reply?.content)).result.todos).toEqual(todos)
    store.close()
  })

  test('执行记录按动作发生时进行中的待办归属', async () => {
    const { store, ws, conv, ids } = fresh(8)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-attribution',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_1',
      providerBatchId: 'todo_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '检查缓存', status: 'completed' },
          { content: '验证重启', status: 'in_progress' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '待办已更新' },
    })
    addToolWaves(store, run.id, 2, 400, 2)
    // 手动整理与 1M 窗口：摘要投影预算充足，事实清单不因夹具窗口过小而裁掉执行记录。
    const outcome = await port(store, conv.id).run({
      ...(await pressure(store, conv.id)),
      trigger: 'manual',
      latestUnitSeen: true,
      contextWindow: 1_000_000,
    })
    if (outcome.status !== 'compacted' || !outcome.summarized)
      throw new Error(JSON.stringify(outcome))
    expect(outcome.manifest.facts.completed?.map((s) => [s.todo, s.label])).toEqual([
      ['验证重启', 'run_command npm test --scope=pkg0'],
      ['验证重启', 'run_command npm test --scope=pkg1'],
    ])
    store.close()
  })

  /** 摘要器据此只把待办清单中没有的目标写入「未完成的目标」；写法与工作区状态中的待办快照相同。 */
  test('当前待办清单按工作区状态的写法传入摘要器', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-summary',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_1',
      providerBatchId: 'todo_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '检查缓存', status: 'completed' },
          { content: '验证重启', status: 'in_progress' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '待办已更新' },
    })
    addToolWaves(store, run.id, 24, 3000, 2)
    let prompt = ''
    const p = port(store, conv.id, async (text) => {
      prompt = text
      return '摘要'
    })
    const r = await p.run({ ...(await pressure(store, conv.id)), trigger: 'manual' })
    expect(r.status === 'compacted' && r.summarized).toBe(true)
    expect(prompt).toContain('当前待办清单：\n1. [已完成] 检查缓存\n2. [进行中] 验证重启')
    store.close()
  })

  test('没有待办清单时摘要器收到「无」', async () => {
    const { store, conv } = fresh()
    let prompt = ''
    const p = port(store, conv.id, async (text) => {
      prompt = text
      return '摘要'
    })
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')
    expect(prompt).toContain('当前待办清单：无。')
    store.close()
  })

  test('整表之后的待验收子任务回执跨摘要仍保留，但大输出照常收纳', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-subagent-pin',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_parent',
      providerBatchId: 'todo_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '子任务审计', status: 'in_progress' },
          { content: '主会话收尾', status: 'pending' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '第 1/2 步' },
    })
    const child = appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: 'child_1',
      providerBatchId: 'child_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, child.id, 'success', {
      kind: 'tool_result',
      args: { task: '完成独立审计', parentTodo: '子任务审计' },
      outcome: {
        status: 'success',
        executed: true,
        message: '临时子 agent 已返回；父待办仍待验收：子任务审计',
        data: { output: 'z'.repeat(12_000), conversationId: 'cv_child' },
      },
    })
    addToolWaves(store, run.id, 24, 3000, 3)
    const p = port(store, conv.id)
    expect((await p.run(await pressure(store, conv.id))).status).toBe('compacted')

    const projected = p.project(await history(store, conv.id))
    const assistant = projected.find((message) =>
      message.toolCalls?.some((call) => call.id === 'child_1'),
    )
    const call = assistant?.toolCalls?.find((item) => item.id === 'child_1')
    expect(call?.arguments.parentTodo).toBe('子任务审计')
    const result = projected.find(
      (message) => message.role === 'tool' && message.toolCallId === 'child_1',
    )
    const envelope = JSON.parse(String(result?.content)) as {
      status: string
      summary: string
      result_omitted?: boolean
    }
    expect(envelope.status).toBe('success')
    expect(envelope.summary).toContain('父待办仍待验收：子任务审计')
    expect(envelope.result_omitted).toBe(true)
    expect(String(result?.content)).not.toContain('z'.repeat(100))
    store.close()
  })

  /**
   * 待办表与大回执位于同一执行批次时的保留粒度。
   *
   * 保留粒度取单元时，同批的子 agent 回执随之固定在窗口中：收纳线前移，
   * 投影却没有减少任何 token，此后每轮都判定 `nothing_to_fold`，直到触及上下文窗口上限。
   */
  test('待办表与大回执同批时只保留整表对应的调用与结果', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-same-batch',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_same_batch',
      providerBatchId: 'mixed_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '派外部 CLI 审查 game.js', status: 'in_progress' },
          { content: '汇总审查结论', status: 'pending' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '第 1/2 步' },
    })
    // 同一个 providerBatchId：`stepsToUnits` 把两条调用合并到同一个可折单元。
    const receipt = appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: 'cli_same_batch',
      providerBatchId: 'mixed_batch',
      callIndex: 1,
      status: 'running',
    })
    settleToolStep(store, receipt.id, 'success', {
      kind: 'tool_result',
      args: { task: '审查 game.js', kind: 'cli' },
      outcome: {
        status: 'success',
        executed: true,
        message: '外部 CLI claude 已返回',
        data: { output: 'z'.repeat(300_000), conversationId: 'cv_cli' },
      },
    })
    // 尾部必须累积足够的保留预算，否则该大单元本身位于收纳线之后，无法测试粒度。
    addToolWaves(store, run.id, 24, 12_000, 3)

    const p = port(store, conv.id)
    const before = await history(store, conv.id)
    const outcome = await p.run(await pressure(store, conv.id))
    expect(outcome.status).toBe('compacted')

    const projected = p.project(before)
    const assistant = projected.find((message) =>
      message.toolCalls?.some((call) => call.id === 'todo_same_batch'),
    )
    expect(assistant).toBeDefined()
    // 整表逐字保留：调用参数不做任何修改。
    expect(assistant!.toolCalls!.find((call) => call.id === 'todo_same_batch')!.arguments).toEqual({
      todos: [
        { content: '派外部 CLI 审查 game.js', status: 'in_progress' },
        { content: '汇总审查结论', status: 'pending' },
      ],
    })
    const table = projected.find(
      (message) => message.role === 'tool' && message.toolCallId === 'todo_same_batch',
    )
    expect(JSON.parse(String(table?.content)).status).toBe('success')

    // 同批的大回执替换为信封：正文不再发送。
    const envelope = JSON.parse(
      String(
        projected.find(
          (message) => message.role === 'tool' && message.toolCallId === 'cli_same_batch',
        )?.content,
      ),
    ) as { status: string; summary: string; result_omitted?: boolean }
    expect(envelope.status).toBe('success')
    expect(envelope.summary).toBe('外部 CLI claude 已返回')
    expect(envelope.result_omitted).toBe(true)
    expect(projected.every((message) => !String(message.content).includes('z'.repeat(100)))).toBe(
      true,
    )

    // 同批大输出已收纳，保留的后续批次仍在完整请求目标内。
    expect(estimateMessages(projected, DEFAULT_DENSITY)).toBeLessThanOrEqual(
      softLimit(await pressure(store, conv.id)),
    )
    store.close()
  })

  /**
   * 落库的读数与投影必须基于同一份内容计量。
   *
   * `contextAfter.measured` 由端口按压缩后的 manifest 投影计量，模型取得的内容由 `project` 组装；
   * 两处对逐字保留条目的判定不一致时，面板报告的回收量无法达到，且两处都不报错。
   */
  test('落库读数与投影口径一致', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-estimate',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const todo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_estimate',
      providerBatchId: 'mixed_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, todo.id, 'success', {
      kind: 'tool_result',
      args: { todos: [{ content: '派外部 CLI 审查', status: 'in_progress' }] },
      outcome: { status: 'success', executed: true, message: '第 1/1 步' },
    })
    const receipt = appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: 'cli_estimate',
      providerBatchId: 'mixed_batch',
      callIndex: 1,
      status: 'running',
    })
    settleToolStep(store, receipt.id, 'success', {
      kind: 'tool_result',
      args: { task: '审查 game.js', kind: 'cli' },
      outcome: {
        status: 'success',
        executed: true,
        message: '外部 CLI claude 已返回',
        data: { output: 'z'.repeat(300_000) },
      },
    })
    addToolWaves(store, run.id, 24, 12_000, 3)

    const p = port(store, conv.id)
    const before = await history(store, conv.id)
    const outcome = await p.run(await pressure(store, conv.id))
    expect(outcome.status).toBe('compacted')

    const measured = getConversation(store, conv.id)!.compactionManifest!.contextAfter!.measured
    expect(measured).toBe(estimateMessages(p.project(before), DEFAULT_DENSITY))
    store.close()
  })

  test('没有 _messageId 的投影消息一律保留', async () => {
    const { store, conv } = fresh()
    const p = port(store, conv.id)
    await p.run(await pressure(store, conv.id))

    const h = [
      ...(await history(store, conv.id)),
      { role: 'assistant' as const, content: '投影摘要' },
    ]
    expect(p.project(h).some((m) => String(m.content).includes('投影摘要'))).toBe(true)
    store.close()
  })

  test('manifest 与当前历史不一致时不额外插入两条消息', async () => {
    const { store, conv } = fresh()
    const p = port(store, conv.id)
    await p.run(await pressure(store, conv.id))

    const alien = [{ role: 'user' as const, content: 'x', _messageId: 'ms_zzzzzzzz' }]
    expect(p.project(alien)).toHaveLength(1)
    store.close()
  })

  /**
   * 带图的工具结果必须能被收纳。
   *
   * 本用例针对一种完全静默的失败形状：收纳一旦原样放行非字符串 content
   * （`agent/compaction.ts` 的 `condenseToolResult`），一张数 MB 的截图
   * 会在此后每一轮完整重放，直到触及窗口上限，而压缩机制对其不做任何处理。
   *
   * 两部分都必须断言：图片被丢弃，信封被保留。只丢弃不保留时，模型无从得知
   * 该轮读取过一张图片，也无法重新取得。
   */
  test('收纳区带图的工具结果丢弃图片、保留信封', async () => {
    const { store, ws, conv, ids } = fresh(4)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    // 每一批带一张图片：内容无关紧要，体积必须足以影响选界。
    for (let w = 0; w < 12; w++) {
      const step = appendStep(store, {
        runId: run.id,
        seq: 1 + w,
        kind: 'tool_action',
        toolName: 'read_file',
        toolCallId: `call_${w}`,
        providerBatchId: `bt_${w}`,
        callIndex: 0,
        status: 'running',
      })
      settleToolStep(
        store,
        step.id,
        'success',
        {
          kind: 'tool_result',
          args: { path: `shot_${w}.png` },
          outcome: {
            status: 'success',
            executed: true,
            message: `读取 shot_${w}.png（图片）`,
            data: { images: [{ data: 'A'.repeat(4000), mime: 'image/png' }] },
          },
        } as never,
        undefined,
        blobs,
      )
    }

    const p = port(store, conv.id)
    const before = await history(store, conv.id)
    const imagesIn = (msgs: WireMessage[]) =>
      msgs
        .filter((m) => typeof m.content !== 'string')
        .flatMap((m) => (m.content as { type: string }[]).filter((b) => b.type === 'image')).length

    expect(imagesIn(before)).toBe(12)
    // 直接固定收纳线，检查投影不依赖何时触发压缩。
    const through = p.collectUnits(DEFAULT_DENSITY).filter((u) => u.actions.length)[5]!.cut
    setCompactionManifest(store, conv.id, {
      revision: 1,
      summaries: [],
      condensedThrough: through,
      compactedMessageCount: 0,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    })
    const projected = port(store, conv.id).project(before)

    // 收纳段中的图片已移除，保留区的图片仍在。
    expect(imagesIn(projected)).toBeGreaterThan(0)
    expect(imagesIn(projected)).toBeLessThan(12)

    // 被收纳的条目：信封完整，模型仍可知道该轮读取了哪个文件以及是否成功。
    const condensed = projected.filter((m) => m.role === 'tool' && typeof m.content === 'string')
    expect(condensed.length).toBeGreaterThan(0)
    const env = JSON.parse(condensed[0]!.content as string) as Record<string, unknown>
    expect(env.tool).toBe('read_file')
    expect(env.status).toBe('success')
    expect(String(env.summary)).toContain('.png')
    // 信封中不得保留任何图片字节。
    expect(condensed.every((m) => !(m.content as string).includes('AAAA'))).toBe(true)
    store.close()
  })

  test.each([false, true])(
    '冻结步骤清单随历史到达四种协议的 HTTP 接收端：摘要=%s',
    async (summarized) => {
      const { store, ws, conv, ids } = fresh(4)
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: crypto.randomUUID(),
        userMessageId: ids[1]!,
        messageIdUpperBound: ids[1]!,
        contextSnapshot: [],
      })
      addToolWaves(store, run.id, 2, 30, 2)
      const cut = port(store, conv.id)
        .collectUnits(DEFAULT_DENSITY)
        .filter((u) => u.actions.length)
        .at(-1)!.cut
      const marker = '冻结步骤校验样本'
      const manifest = {
        revision: 42,
        createdAt: 0,
        summaries: summarized ? [{ text: '早期历史', through: { messageId: ids[0]! } }] : [],
        condensedThrough: cut,
        condensedSteps: marker,
        compactedMessageCount: summarized ? 1 : 0,
        facts: { filesTouched: [], openItems: [], userConstraints: [] },
      }
      setCompactionManifest(store, conv.id, manifest)
      const h = await history(store, conv.id)
      const projected = port(store, conv.id).project([...h, { role: 'user', content: '接续任务' }])
      const bodies: string[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          bodies.push(await req.text())
          return Response.json({ error: { message: '请求体已收到' } }, { status: 400 })
        },
      })
      try {
        for (const [kind, model] of [
          ['gemini_generate_content', 'gemini-2.5-pro'],
          ['anthropic_messages', 'claude-opus-5'],
          ['openai_responses', 'deepseek-flash'],
          ['openai_chat_completions', 'deepseek-chat'],
        ] as const) {
          const before = bodies.length
          const adapter = buildAdapter({
            kind,
            model,
            apiKey: 'test-key',
            baseUrl: `http://127.0.0.1:${server.port}`,
          })
          try {
            for await (const _ of adapter.stream({
              model,
              system: [],
              tools: [],
              messages: projected,
              maxOutputTokens: 64,
            })) {
            }
          } catch {
            /* 本地端点在接收请求体后返回 400。 */
          }
          expect(bodies.length).toBe(before + 1)
          expect(bodies[before]!.split(marker)).toHaveLength(2)
          expect(bodies[before]).toContain('接续任务')
        }
      } finally {
        await server.stop(true)
        store.close()
      }
    },
  )

  test('收纳区的工具结果只保留信封与定位符，正文不再发送', async () => {
    const { store, ws, conv, ids } = fresh(4)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 12, 4000)

    const p = port(store, conv.id)
    const before = await history(store, conv.id)
    await p.run(await pressure(store, conv.id))
    const projected = p.project(before)

    const tools = projected.filter((m) => m.role === 'tool')
    expect(tools.length).toBeGreaterThan(0)
    const condensed = tools.filter((m) => (m.content as string).includes('result_omitted'))
    expect(condensed.length).toBeGreaterThan(0)
    // 定位符必须保留，否则 sink 中的正文将无法再取回。
    expect(condensed.some((m) => (m.content as string).includes('rs_'))).toBe(true)
    expect(condensed.length).toBeLessThan(tools.length)
    expect(estimateMessages(projected, DEFAULT_DENSITY)).toBeLessThanOrEqual(
      softLimit(await pressure(store, conv.id)),
    )
    store.close()
  })
})

/**
 * 复现原始失败形状。
 *
 * 账本中的会话是 2 条 user 消息与 287 条工具 step：按 user 消息条数判定门槛
 * 时恒返回 `too_few_messages`，无法压缩，而实际占用 66 万字符的正是这些
 * 工具结果。压缩单元为执行批次时，该会话有数十个可折单元。
 */
describe('长 run 少消息的会话必须可以压缩', () => {
  test('2 条用户消息 + 大量工具批次：可以折叠，不返回跳过', async () => {
    const store = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
    const conv = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      title: 't',
    })
    const m1 = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '把这个仓库过一遍',
    }).id
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: m1,
      messageIdUpperBound: m1,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 60, 2000)
    appendMessage(store, { conversationId: conv.id, role: 'user', content: '继续' })

    const r = await port(store, conv.id).run(await pressure(store, conv.id))
    expect(r.status).toBe('compacted')
    store.close()
  })
})

describe('切分边界不会分开 tool_call 与 tool_result', () => {
  test('任意保留预算下投影中都没有孤立的工具消息', async () => {
    const { store, ws, conv, ids } = fresh(4)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 20, 800)

    const before = await history(store, conv.id)
    const total = estimateMessages(before, DEFAULT_DENSITY)
    // 从几乎全部折叠到几乎全部保留遍历窗口，每一档都要求配对完整。
    for (let window = 400; window <= total * 2; window += Math.max(1, Math.floor(total / 8))) {
      const p = port(store, conv.id)
      await p.run({
        compactPercent: 80,
        trigger: 'automatic',
        model: 'm',
        latestUnitSeen: false,
        occupancy: total,
        estimatedOccupancy: total,
        measure: measureOf(before),
        contextWindow: window,
        density: DEFAULT_DENSITY,
      })
      const projected = p.project(before)

      const declared = new Set<string>()
      for (const m of projected) for (const c of m.toolCalls ?? []) declared.add(c.id)
      const answered = new Set<string>()
      for (const m of projected) {
        if (m.role !== 'tool') continue
        expect(declared.has(m.toolCallId ?? '')).toBe(true)
        answered.add(m.toolCallId ?? '')
      }
      expect(answered.size).toBe(declared.size)
    }
    store.close()
  })
})

describe('仅收纳段即足够时不调用模型', () => {
  test('收纳仅裁剪已结束用户轮次的思考，不改活动轮、尾部与原记录', () => {
    const { store, conv, ids } = fresh(4)
    const [old, active] = ids as [MessageId, MessageId]
    setCompactionManifest(store, conv.id, {
      revision: 1,
      createdAt: 1,
      summaries: [],
      compactedMessageCount: 0,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      condensedThrough: { messageId: active, step: 'b' },
    })
    const thought = {
      role: 'assistant' as const,
      content: '答案',
      reasoningContent: '原文',
      responseReasoning: {
        tokens: 70,
        items: [{ type: 'reasoning', encrypted_content: 'cipher' }],
      },
    }
    const raw: WireMessage[] = [
      { role: 'user', content: '旧问题', _messageId: old },
      { ...thought, _messageId: old, _step: 'a' },
      { role: 'user', content: '当前问题', _messageId: active },
      { ...thought, _messageId: active, _step: 'a' },
      { ...thought, _messageId: active, _step: 'z' },
    ]
    const p = new RuntimeCompaction({
      store,
      conversationId: conv.id,
      workspaceRoot: '.',
      messageIdUpperBound: active,
      summarize: summary,
      pruneOldTurnReasoning: true,
    })
    const projected = p.project(raw)
    expect(projected[1]!.reasoningContent).toBeUndefined()
    expect(projected[1]!.responseReasoning).toBeUndefined()
    expect(raw[1]).toMatchObject(thought)
    expect(projected.slice(2)).toEqual(raw.slice(2))
    // 新的一轮不会使同一份 manifest 在普通请求之间继续裁剪旧前缀。
    expect(
      p.project([...raw, { role: 'user', content: '后续', _messageId: 'zz' }]).slice(0, raw.length),
    ).toEqual(projected)
    expect(port(store, conv.id).project(raw)).toEqual(raw)
    store.close()
  })

  test('工具正文占多数：不调用摘要器，占用同样下降', async () => {
    const { store, ws, conv, ids } = fresh(4)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 10, 18_000)

    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '不该被调用'
    })
    const before = await history(store, conv.id)
    const r = await p.run(await pressure(store, conv.id))

    expect(r.status).toBe('compacted')
    expect(r.status === 'compacted' && r.summarized).toBe(false)
    // 没有失败码表示未执行摘要段，而不是摘要段失败后的回退处理。
    expect(r.status === 'compacted' && r.reasonCode).toBeUndefined()
    expect(calls).toBe(0)
    // 折叠区的工具正文全部替换为信封；其余是保留预算内的尾部。
    const target = softLimit(await pressure(store, conv.id))
    expect(estimateMessages(p.project(before), DEFAULT_DENSITY)).toBeLessThan(target)
    expect(
      p
        .project(before)
        .some((m) => m.role === 'tool' && String(m.content).includes('y'.repeat(1000))),
    ).toBe(true)
    store.close()
  })

  test('手动触发在低占用时仍选出旧段并尝试摘要', async () => {
    const { store, conv } = fresh()
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '用户手动触发的摘要'
    })
    const input = await pressure(store, conv.id)
    const r = await p.run({
      ...input,
      trigger: 'manual',
      // 占用仅为模型窗口的 10%：若按窗口的 1/4 保留尾部，整段历史均无可折叠的内容。
      contextWindow: input.contextWindow * 10,
    })

    expect(r.status).toBe('compacted')
    expect(r.status === 'compacted' && r.summarized).toBe(true)
    expect(calls).toBe(1)
    expect(r.status === 'compacted' && r.manifest.summaries.map((block) => block.text)).toEqual([
      '用户手动触发的摘要',
    ])
    store.close()
  })
})

describe('事实提取', () => {
  test('文件类动作的 target 列入清单，命令字符串不列入', async () => {
    const { store, ws, conv, ids } = fresh()
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const edit = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'edit_file',
      toolCallId: 'c_edit',
      providerBatchId: 'bt_edit',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, edit.id, 'success', {
      kind: 'tool_result',
      args: {},
      outcome: { status: 'success', executed: true, message: '改了 3 处' },
      action: {
        kind: 'edit',
        head: '文件读写',
        verb: '修改',
        object: 'src/auth/token.ts',
        target: 'src/auth/token.ts',
      },
    })
    // 正文较小，仅依靠收纳段不足以回收，摘要段必定执行，事实包因此有产出。
    addToolWaves(store, run.id, 4, 100, 2)

    const input = await pressure(store, conv.id)
    const r = await port(store, conv.id).run({
      ...input,
      contextWindow: 256_000,
      trigger: 'manual',
    })
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.facts.filesTouched).toContain('src/auth/token.ts')
    expect(r.manifest.facts.filesTouched.join('')).not.toContain('npm test')
    store.close()
  })

  test('仍在 running 的批次不列入事实包：结果未知，不能视为已完成', async () => {
    const { store, ws, conv, ids } = fresh()
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_file',
      toolCallId: 'c_run',
      providerBatchId: 'bt_run',
      callIndex: 0,
      status: 'running',
      payload: {
        kind: 'tool_call',
        args: {},
        action: {
          kind: 'read',
          head: '文件读写',
          verb: '读取',
          object: '还没读完.ts',
          target: '还没读完.ts',
        },
      },
    })

    const r = await port(store, conv.id).run(await pressure(store, conv.id))
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.filesTouched).not.toContain('还没读完.ts')
    store.close()
  })
})

/**
 * 一段数十万 token 的续读投递本身即超过保留量。模型已查看后若整段留在保留尾部，
 * 压缩后占用仍接近软阈值，下一段只剩一份保留量的空间；模型未查看时必须整段保留。
 */
describe('模型已查看的超大单元在压缩时一并收纳', () => {
  async function withHugeLastUnit() {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'huge-read',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 1, 40_000)
    return { store, conv }
  }
  const lastTool = (messages: WireMessage[]) =>
    String([...messages].reverse().find((m) => m.role === 'tool')?.content ?? '')

  test('已查看：收纳该单元，只收纳不摘要', async () => {
    const { store, conv } = await withHugeLastUnit()
    const p = port(store, conv.id)
    const outcome = await p.run({ ...(await pressure(store, conv.id)), latestUnitSeen: true })
    expect(outcome.status === 'compacted' && outcome.summarized).toBe(false)
    const tool = lastTool(p.project(await history(store, conv.id)))
    expect(tool).toContain('result_omitted')
    expect(tool).not.toContain('y'.repeat(1000))
    store.close()
  })

  test('未查看：整段保留', async () => {
    const { store, conv } = await withHugeLastUnit()
    const p = port(store, conv.id)
    await p.run({ ...(await pressure(store, conv.id)), latestUnitSeen: false })
    expect(lastTool(p.project(await history(store, conv.id)))).toContain('y'.repeat(1000))
    store.close()
  })
})

/**
 * 附带文本块（`outcome.data.texts`）的正文在请求经过网关时才替换进来，账本中只有数十个字符的标记。
 * 单元体积、选界与回收量必须按声明的特征计数计，与请求侧的估算一致：只按标记计时，
 * 一段十万 token 的资料被当作一行处理，既不会被选入收纳区，收纳后也不计回收。
 */
describe('附带文本块按声明的大小选界与回收', () => {
  const body = '技能参考资料的正文。Reference text for the skill, section 7.\n'.repeat(3000)
  const marker = '[[cloud:pkg/references/a.md#sha256:9c1d]]'

  test('模型已查看的附带文本块单元被选入收纳区，标记移除，回收量包含声明的大小，读数与投影一致', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'declared-read',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_skill',
      toolCallId: 'call_declared',
      providerBatchId: 'bt_declared',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: { name: 'pkg' },
      outcome: {
        status: 'success',
        executed: true,
        message: '读取 references/a.md',
        data: { path: 'references/a.md', texts: [{ text: marker, features: textFeatures(body) }] },
      },
    })

    const before = await history(store, conv.id)
    expect(JSON.stringify(before)).toContain(marker)
    const declared = estimateText(body, DEFAULT_DENSITY)
    const load = await pressure(store, conv.id)
    expect(load.occupancy).toBeGreaterThan(declared)

    const p = port(store, conv.id)
    const outcome = await p.run({ ...load, latestUnitSeen: true })
    expect(outcome.status === 'compacted' && outcome.summarized).toBe(false)
    const after = p.project(before)
    expect(JSON.stringify(after)).not.toContain(marker)
    const recovered =
      estimateMessages(before, DEFAULT_DENSITY) - estimateMessages(after, DEFAULT_DENSITY)
    // 收纳后的信封写入执行记录地址，回收量为移除的内容减去该地址。
    const address = estimateText(
      JSON.stringify({ step_id: `${run.id}:${step.id}` }),
      DEFAULT_DENSITY,
    )
    expect(recovered).toBeGreaterThan(declared - address)
    expect(getConversation(store, conv.id)!.compactionManifest!.contextAfter!.measured).toBe(
      estimateMessages(after, DEFAULT_DENSITY),
    )
    store.close()
  })
})

test('模型正常返回超长摘要：仅发送一次，重建会话后按引用读取全文，不改变原始消息', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    const old = turn(store, ws.id, conv.id, '不要重复执行已验收任务。', '原始记录。'.repeat(5000))
    turn(store, ws.id, conv.id, '目前状态？', '检查已结束。')
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'archive',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const sink = new RuntimeSink(store, blobs, run.id)
    const draft = `## 当前状态与未解决\n- 不重复执行，待复核 [message:${old}]。\n## 关键发现与结论\n- ${'超长明细'.repeat(30000)}`
    let calls = 0
    const portWithSink = new RuntimeCompaction({
      store,
      conversationId: conv.id,
      workspaceRoot: process.cwd(),
      messageIdUpperBound: null,
      summarySink: sink,
      summarize: async () => {
        calls++
        return draft
      },
    })
    const r = await portWithSink.run({
      ...(await pressure(store, conv.id)),
      trigger: 'manual',
      contextWindow: 1048576,
      compactPercent: 40,
    })
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(calls).toBe(1)
    expect(r.manifest.contextAfter!.total).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
    const replay = port(store, conv.id).project(await history(store, conv.id))
    const shown = String(replay.find((m) => m._group === 'summary')?.content)
    const ref = shown.match(/read_resource (rs_\w+)/)?.[1]
    expect(ref).toBeTruthy()
    expect(shown).toContain('不重复执行，待复核')
    expect(shown).not.toContain('超长明细')
    expect(new TextDecoder().decode(sink.read(ref!, 0, sink.stat(ref!)!.sizeBytes)!)).toBe(draft)
    expect((await historyPortFor(store, blobs, conv.id).message(old))?.content).toBe(
      '不要重复执行已验收任务。',
    )
  } finally {
    store.close()
  }
})

test('闲时按总量停止：默认 20 万以内不读取历史，超出后按 10 万目标验收，并支持自定义阈值', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    for (let i = 0; i < 6; i++)
      turn(store, ws.id, conv.id, `第 ${i} 问`, '先前的调查记录。'.repeat(8000))
    turn(store, ws.id, conv.id, '最近修改了什么？', '已修改接口，测试通过。')
    const h = await history(store, conv.id)
    const load = {
      ...(await pressure(store, conv.id)),
      trigger: 'idle' as const,
      contextWindow: 1048576,
      compactPercent: 40,
      latestUnitSeen: true,
    }
    const noRead = port(store, conv.id, async () => {
      throw new Error('达标时不应调用模型')
    })
    noRead.collectUnits = () => {
      throw new Error('达标时不应读取历史')
    }
    for (const occupancy of [33_844, 100_000, 199_999, 200_000])
      expect((await noRead.run({ ...load, occupancy })).status).toBe('skipped')
    // 显式提高闲时阈值时，处于自定义阈值以内同样跳过。
    expect((await noRead.run({ ...load, occupancy: 250_000, idleMinTokens: 300_000 })).status).toBe(
      'skipped',
    )
    const total = 3000 + estimateMessages(h, DEFAULT_DENSITY)
    expect(total).toBeGreaterThan(200_000)
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '调查已完成，保留最近问答。'
    })
    const out = await p.run({ ...load, occupancy: total, estimatedOccupancy: total })
    if (out.status !== 'compacted') throw new Error(JSON.stringify(out))
    expect(out.summarized).toBe(true)
    expect(calls).toBe(1)
    expect(out.manifest.contextAfter!.target!).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
    expect(out.manifest.contextAfter!.total).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
    expect((await p.run({ ...load, occupancy: out.manifest.contextAfter!.total })).status).toBe(
      'skipped',
    )
    expect(calls).toBe(1)
  } finally {
    store.close()
  }
})

test('最近两条本人指令按时间而非长度保留：跨工具、附件和非本人回执，历史可超过 10 万 token', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    for (let i = 0; i < 4; i++)
      turn(store, ws.id, conv.id, `已结束的旧指令 ${i}`, '旧记录。'.repeat(4000))
    const first = `第一条，需要保留具体理由：${'原始要求。'.repeat(25000)}末尾限定甲`
    const second = `第二条，替代先前条件：${'复核前文。'.repeat(26000)}末尾限定乙`
    const u = turn(store, ws.id, conv.id, first, null)
    const r = createRun(store, {
      workspaceId: ws.id,
      conversationId: conv.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'long-recent',
      userMessageId: u,
      messageIdUpperBound: u,
      contextSnapshot: [],
    })
    appendStep(store, {
      runId: r.id,
      seq: 1,
      kind: 'user',
      content: second,
      payload: {
        kind: 'user',
        attachments: [
          { type: 'image', mime: 'image/png', name: '附件', path: 'missing.png', size: 0 },
        ],
      },
    })
    appendStep(store, {
      runId: r.id,
      seq: 2,
      kind: 'user',
      content: '执行通知',
      payload: { kind: 'user', notice: true },
    })
    appendStep(store, {
      runId: r.id,
      seq: 3,
      kind: 'user',
      content: '后台命令回执',
      payload: { kind: 'user', origin: 'command' },
    })
    for (const origin of ['workflow', 'subagent'] as const)
      appendMessage(store, {
        conversationId: conv.id,
        role: 'user',
        content: `${origin} 回执`,
        origin,
      })
    const h = await buildHistory(store, conv.id, null, async (c, files) =>
      files.length ? [{ type: 'text', text: c }] : c,
    )
    const n = estimateMessages(h, DEFAULT_DENSITY)
    const p = port(store, conv.id, async () => '仅概括其他旧记录。')
    const outcome = await p.run({
      ...(await pressure(store, conv.id)),
      trigger: 'manual',
      contextWindow: 1048576,
      compactPercent: 40,
      occupancy: n,
      estimatedOccupancy: n,
      measure: measureOf(h),
      latestUnitSeen: true,
    })
    if (outcome.status !== 'compacted' || !outcome.summarized)
      throw new Error(JSON.stringify(outcome))
    const projected = port(store, conv.id).project(h)
    const texts = projected
      .filter((m) => m.role === 'user' && m._group !== 'summary')
      .map((m) =>
        typeof m.content === 'string'
          ? m.content
          : m.content
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(''),
      )
    expect(texts.filter((t) => t === first)).toHaveLength(1)
    expect(texts.filter((t) => t === second)).toHaveLength(1)
    expect(texts.indexOf(second)).toBeGreaterThan(texts.indexOf(first))
    expect(texts).not.toContain('已结束的旧指令 3')
    expect(outcome.manifest.contextAfter!.total).toBeGreaterThan(COMPACTION_TARGET_TOKENS)
    const after = outcome.manifest.contextAfter!
    expect('protectedMessages' in after && after.protectedMessages).toBeGreaterThan(
      COMPACTION_TARGET_TOKENS,
    )
  } finally {
    store.close()
  }
})

test('输入骤降后重发：被丢弃的正文和思考留作诊断，不进入重建历史或下次摘要', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    for (let i = 0; i < 6; i++)
      turn(store, ws.id, conv.id, `第 ${i} 条`, '之前的答复。'.repeat(6000))
    const id = turn(store, ws.id, conv.id, '请继续。', null)
    const r = createRun(store, {
      workspaceId: ws.id,
      conversationId: conv.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'recover',
      userMessageId: id,
      messageIdUpperBound: id,
      contextSnapshot: [],
    })
    const h = await history(store, conv.id)
    const signal = new AbortController().signal
    const persist = makePersistence({
      opts: {
        store,
        content: blobs,
        workspaceRoot: process.cwd(),
        config: { active: { provider: 'p', model: 'm' }, providers: {} },
        signal,
      },
      seqCounter: new Map(),
    })
    const good = '已恢复的有效答复'
    const partial = '基于缺失历史的答复'
    const thought = '基于缺失历史的思考'
    const adapter = fakeAdapter([])
    let calls = 0
    adapter.stream = async function* (req) {
      const bad = ++calls === 1
      if (bad) yield { type: 'thinking_delta', delta: thought, at: Date.now() }
      yield { type: 'text_delta', delta: bad ? partial : good, at: Date.now() }
      yield {
        type: 'usage',
        usage: {
          inputTokens: bad ? 1 : estimateMessages(req.messages, DEFAULT_DENSITY),
          outputTokens: 4,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          source: 'provider',
        },
      }
      yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'stop' }
    }
    const p = port(store, conv.id, async (prompt, budget, trace) => {
      if (!trace) throw new Error('缺少摘要请求记录')
      const summaryId = trace.open({
        model: adapter.spec.id,
        system: [],
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        maxOutputTokens: budget,
      })
      trace.sent(summaryId)
      trace.settle(summaryId, 'received', null, null, 'stop')
      return '此前的检查已完成。'
    })
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      persist,
      compaction: p,
      makeToolContext: baseCtx,
      systemPrompt: 'sys',
    })
    const events = []
    for await (const e of loop.run({
      runId: r.id,
      userMessageId: id,
      history: h,
      compactPercent: 90,
      signal,
    }))
      events.push(e)
    expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'done' })
    expect(calls).toBe(2)
    expect(listProviderRequests(store, r.id).map((row) => [row.purpose, row.turnIndex])).toEqual([
      ['turn', 0],
      ['summary', 1],
      ['turn', 2],
    ])
    expect(listSteps(store, r.id).map((s) => s.content)).toContain(partial)
    const replay = await buildHistory(store, conv.id, null, async (c) => c, {
      preserveAssistantReasoning: true,
    })
    expect(replay.some((m) => m.content === good)).toBe(true)
    expect(replay.some((m) => m.content === partial || m.reasoningContent === thought)).toBe(false)
    expect(
      p.collectUnits(DEFAULT_DENSITY).some((u) => u.messages.some((m) => m.content === partial)),
    ).toBe(false)
  } finally {
    store.close()
  }
})

test('摘要按账本来源区分本人原话和回执，不依据正文前缀判断', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    const quoted = '[后台任务回执] 是文件标题，不要修改。'
    const first = turn(store, ws.id, conv.id, quoted, null)
    const run = createRun(store, {
      workspaceId: ws.id,
      conversationId: conv.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'receipt',
      userMessageId: first,
      messageIdUpperBound: first,
      contextSnapshot: [],
    })
    const injected = '子任务建议更换输出目录。'
    appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'user',
      content: injected,
      payload: { kind: 'user', origin: 'subagent' },
    })
    const delivered = '工作流建议保留第二份副本。'
    appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      origin: 'workflow',
      content: delivered,
    })
    for (let i = 0; i < 5; i++) turn(store, ws.id, conv.id, `要求 ${i}`, '答复。'.repeat(2000))
    let prompt = ''
    const p = port(store, conv.id, async (text) => {
      prompt = text
      return '已有进展。'
    })
    const outcome = await p.run({
      ...(await pressure(store, conv.id)),
      trigger: 'manual',
      contextWindow: 256000,
    })
    if (outcome.status !== 'compacted' || !outcome.summarized)
      throw new Error(JSON.stringify(outcome))
    const facts = outcome.manifest.facts.userConstraints
    expect(facts).toContain(quoted)
    for (const receipt of [injected, delivered]) {
      expect(facts).not.toContain(receipt)
      expect(prompt).toContain(`回执：${receipt}`)
    }
  } finally {
    store.close()
  }
})

test('线下截断恢复：已读历史超目标则调用模型，原问答可见、执行记录可取回', async () => {
  const { store, ws, conv } = fresh(0)
  try {
    for (let i = 0; i < 5; i++)
      turn(store, ws.id, conv.id, `旧要求${i}`, '已核对原文。'.repeat(3500))
    const ask = '不要重新执行已经完成的检查。'
    const reply = '检查结果为通过，后续只需核对交付物。'
    const id = turn(store, ws.id, conv.id, ask, null)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'recent',
      userMessageId: id,
      messageIdUpperBound: id,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 4, 22000)
    appendStep(store, {
      runId: run.id,
      seq: 90,
      kind: 'text',
      content: reply,
      providerBatchId: 'reply',
    })
    const latestInstruction = '可以开始实施；以后请按这种方式答复。'
    const latestId = turn(store, ws.id, conv.id, latestInstruction, null)
    const interrupted = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'unanswered',
      userMessageId: latestId,
      messageIdUpperBound: latestId,
      contextSnapshot: [],
    })
    addToolWaves(store, interrupted.id, 4, 22000)
    const all = await history(store, conv.id)
    const portForHistory = historyPortFor(store, blobs, conv.id)
    const address = `${run.id}:${listSteps(store, run.id).find((s) => s.kind === 'tool_action')!.id}`
    const original = await portForHistory.step(address)
    expect(original).not.toBeNull()
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '前序核对已完成。'
    })
    const load = {
      ...(await pressure(store, conv.id)),
      occupancy: 268438,
      estimatedOccupancy: 201195,
      contextWindow: 1048576,
      compactPercent: 40,
    }
    expect((await p.run(load)).status).toBe('skipped')
    expect(calls).toBe(0)
    const r = await p.run({ ...load, trigger: 'recovery' })
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(calls).toBe(1)
    const current = port(store, conv.id).project(all)
    expect(current.filter((m) => m.role === 'user' && m.content === ask)).toHaveLength(1)
    expect(
      current.filter((m) => m.role === 'user' && m.content === latestInstruction),
    ).toHaveLength(1)
    expect(current.filter((m) => m.role === 'assistant' && m.content === reply)).toHaveLength(1)
    expect(estimateMessages(current, DEFAULT_DENSITY)).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
    expect(await portForHistory.step(address)).toEqual(original)
    expect(await portForHistory.message(id)).toEqual({ role: 'user', content: ask })
  } finally {
    store.close()
  }
})

describe('软阈值以下没有普通自动压缩', () => {
  /** 占用低于软阈值：窗口取占用的 1.3 倍，软阈值 = 1.04 × 占用。 */
  async function belowLine(store: Store, conversationId: string): Promise<CompactionRunInput> {
    const load = await pressure(store, conversationId)
    return { ...load, contextWindow: Math.round(load.occupancy * 1.3) }
  }

  test('回收量不足半份保留量：跳过，不调用摘要器，manifest 不变', async () => {
    const { store, conv } = fresh(8)
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '摘要'
    })
    const outcome = await p.run(await belowLine(store, conv.id))
    expect(outcome).toEqual({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    expect(calls).toBe(0)
    expect(getConversation(store, conv.id)?.compactionManifest ?? null).toBeNull()
    store.close()
  })

  test('即使能够大量收纳也跳过，不改写投影', async () => {
    const { store, ws, conv, ids } = fresh(8)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'bulky-tools',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 3, 20_000)
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '摘要'
    })
    const outcome = await p.run(await belowLine(store, conv.id))
    expect(outcome).toEqual({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    expect(getConversation(store, conv.id)?.compactionManifest ?? null).toBeNull()
    expect(calls).toBe(0)
    store.close()
  })
})

describe('增量压缩', () => {
  test('第二次只处理新增部分，revision 递增', async () => {
    const { store, conv } = fresh()
    const p = port(store, conv.id)
    const first = await p.run(await pressure(store, conv.id))
    expect(first.status === 'compacted' && first.manifest.revision).toBe(1)

    for (let i = 0; i < 2; i++) {
      turn(store, conv.workspaceId, conv.id, `新消息 ${i}`, `新回复 ${i} ${PAD}`)
    }

    const second = await p.run(await pressure(store, conv.id))
    expect(second.status === 'compacted' && second.manifest.revision).toBe(2)
    store.close()
  })

  /** 摘要器只为新区段写摘要时，第一次摘要的内容不得随第二次摘要从投影中消失。 */
  test('第二次摘要追加新块，第一次摘要的内容仍在投影中', async () => {
    // 8 条消息时第一次压缩的投影预算小于投影的固定部分，第一次摘要作废。
    const { store, conv } = fresh(12)
    let calls = 0
    const p = port(store, conv.id, async () =>
      ++calls === 1 ? '第一段：问题编号 QX-48213' : '第二段：新区段的结论',
    )
    const first = await p.run(await pressure(store, conv.id))
    expect(first.status === 'compacted' && first.summarized).toBe(true)
    for (let i = 0; i < 4; i++) {
      turn(store, conv.workspaceId, conv.id, `新消息 ${i}`, `新回复 ${i} ${PAD}`)
    }
    const second = await p.run(await pressure(store, conv.id))
    expect(second.status === 'compacted' && second.summarized).toBe(true)

    const summary = p
      .project(await history(store, conv.id))
      .find((message) => message._group === 'summary' && message.role === 'user')
    expect(String(summary?.content)).toContain('第一段：问题编号 QX-48213')
    expect(String(summary?.content)).toContain('第二段：新区段的结论')
    expect(getConversation(store, conv.id)!.compactionManifest!.summaries).toHaveLength(2)
    store.close()
  })

  test('没有新单元时跳过，不产生无效的摘要调用', async () => {
    const { store, conv } = fresh()
    let calls = 0
    const p = port(store, conv.id, async () => {
      calls++
      return '摘要'
    })
    const load = await pressure(store, conv.id)
    await p.run(load)
    expect(calls).toBe(1)

    const again = await p.run(load)
    expect(again.status).toBe('skipped')
    expect(again.status === 'skipped' && again.reasonCode).toBe('nothing_to_fold')
    expect(calls).toBe(1)
    store.close()
  })
})

describe('摘要段失败不回退收纳段', () => {
  test('摘要器抛出异常：收纳正常落库，结果对用户可见', async () => {
    const { store, conv } = fresh()
    const r = await port(store, conv.id, async () => {
      throw new Error('上下文超限')
    }).run(await pressure(store, conv.id))

    expect(r.status).toBe('compacted')
    expect(r.status === 'compacted' && r.summarized).toBe(false)
    expect(r.status === 'compacted' && r.reasonCode).toBe('summary_error')
    const landed = getConversation(store, conv.id)!.compactionManifest
    expect(landed).not.toBeNull()
    // 摘要线不动，收纳线前移。
    expect(landed!.summaries).toEqual([])
    expect(landed!.condensedThrough).toBeDefined()
    store.close()
  })
})

/**
 * 中断安全。
 *
 * 复现的原始失败形状：用户点击停止 8 毫秒后，一份机械截取的 manifest 被写入数据库，
 * 32 万 token 的上下文在下一轮变为 4.5 万；该变化不可逆，界面上也没有任何提示。
 */
describe('中断即丢弃', () => {
  test('摘要已生成但中断信号已触发：manifest 未变更', async () => {
    const { store, conv } = fresh()
    const ac = new AbortController()
    const before = getConversation(store, conv.id)!.compactionManifest
    const r = await port(store, conv.id, async () => {
      ac.abort()
      return '一份没人等到的摘要'
    }).run({ ...(await pressure(store, conv.id)), signal: ac.signal })

    expect(r.status).toBe('aborted')
    expect(getConversation(store, conv.id)!.compactionManifest).toEqual(before)
    store.close()
  })

  test('摘要调用被中断时不写入任何行', async () => {
    const { store, conv } = fresh()
    const ac = new AbortController()
    const r = await port(store, conv.id, async () => {
      throw new DOMException('已中断', 'AbortError')
    }).run({ ...(await pressure(store, conv.id)), signal: ac.signal })

    expect(r.status).toBe('aborted')
    expect(getConversation(store, conv.id)!.compactionManifest).toBeNull()
    store.close()
  })

  /** 中断之后投影必须与中断前逐条相等：占用骤降正是在此处发生。 */
  test('中断之后投影不变，历史完整保留', async () => {
    const { store, conv } = fresh()
    const ac = new AbortController()
    const p = port(store, conv.id, async () => {
      ac.abort()
      return '摘要'
    })
    const h = await history(store, conv.id)

    await p.run({ ...(await pressure(store, conv.id)), signal: ac.signal })
    expect(p.project(h)).toHaveLength(h.length)
    store.close()
  })
})

/**
 * run 内注入的用户消息折叠进摘要线之后，必须得到保留并可取回。
 *
 * 折叠区组装摘要段时只收录 `row` 与 assistant 正文，不包含 user 角色的单元消息，
 * 而注入单元的 `actions` 为空：不为其设置 `row` 时，用户调整方向的消息
 * 在一次压缩后完全丢失，模型继续按调整之前的判断执行，界面上没有任何提示。
 */
describe('注入的用户消息与压缩', () => {
  test('可进入摘要段，地址为 <runId>:<stepId>', async () => {
    const { store, conv, ids } = fresh(8)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: 'ws' as never,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: ids[0] ?? null,
      messageIdUpperBound: ids[0] ?? null,
      contextSnapshot: [],
    })
    addToolWaves(store, run.id, 2, 400)
    const injected = appendStep(store, {
      runId: run.id,
      seq: 9,
      kind: 'user',
      content: '所有路径都用正斜杠',
      payload: { kind: 'user' },
    })

    // 摘要器收到的提示词包含折叠区的全部段落，断言直接读取该提示词。
    let prompt = ''
    const spy: Summarizer = async (text) => {
      prompt = text
      return text.match(/(\[来源#\d+\]) 用户：所有路径都用正斜杠/u)?.[1] ?? null
    }
    const result = await port(store, conv.id, spy).run(await pressure(store, conv.id))

    if (result.status !== 'compacted' || !result.summarized) throw new Error('未完成摘要')
    expect(prompt).toContain('所有路径都用正斜杠')
    expect(result.manifest.summaries.at(-1)?.text).toBe(`[message:${run.id}:${injected.id}]`)
    store.close()
  })

  /** 助手正文的地址是其自身的 text step，不是所属用户消息的 id。 */
  test('助手正文进入摘要段时，地址为其自身的 <runId>:<stepId>', async () => {
    const { store, conv, ids } = fresh(8)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: 'ws' as never,
      provider: 'p',
      model: 'm',
      clientRequestId: 'c1',
      userMessageId: ids[0] ?? null,
      messageIdUpperBound: ids[0] ?? null,
      contextSnapshot: [],
    })
    const text = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'text',
      content: '结论：签名算法定为 RS256',
      providerBatchId: 'bt_answer',
    })
    addToolWaves(store, run.id, 2, 400, 2)

    let prompt = ''
    const spy: Summarizer = async (p) => {
      prompt = p
      return p.match(/(\[来源#\d+\]) 助手：结论：签名算法定为 RS256/u)?.[1] ?? null
    }
    const result = await port(store, conv.id, spy).run(await pressure(store, conv.id))

    if (result.status !== 'compacted' || !result.summarized) throw new Error('未完成摘要')
    expect(result.manifest.summaries.at(-1)?.text).toBe(`[message:${run.id}:${text.id}]`)
    expect(prompt).not.toContain(`[message:${ids[0]}] 助手：结论`)
    store.close()
  })
})

/**
 * 占用取 provider 真值、回收量取本地估算时，两种口径不得直接相减。
 *
 * 复现的形状：未收录模型的估算实测偏高 1.47 倍，因此收纳回收量虚高同样的倍数，
 * `condenseOnly` 判定「仅收纳即可」而实际不足：摘要线不前移，此后每一轮都判定
 * `nothing_to_fold`，占用只增不减，直到触及上下文窗口上限。直接相减时实测压缩后真值为 2179，软阈值为 2177。
 *
 * 断言写为压缩之后真值必须低于软阈值，不断言摘要是否执行：后者是实现细节，
 * 前者是压缩这一步应交付的结果。真值按同一倍率反推：该倍率是这条会话实测得到的
 * 常数（六次请求恒为 1.470），不是假设。
 */
describe('两种计量口径不得直接相减', () => {
  test('回收量按实测比值折算后再相减，压缩后真值低于软阈值', async () => {
    const K = 1.47
    // 三档窗口都处于收纳恰好不足的区间：直接相减时三档全部越过阈值，折算后全部达标。
    for (const contextWindow of [2722, 2400, 2000]) {
      const { store, ws, conv, ids } = fresh()
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `req-${contextWindow}`,
        userMessageId: ids[0]!,
        messageIdUpperBound: ids[0]!,
        contextSnapshot: [],
      })
      addToolWaves(store, run.id, 20, 800)

      const before = await history(store, conv.id)
      const estimated = estimateMessages(before, DEFAULT_DENSITY)
      const occupancy = Math.round(estimated / K)
      const limit = softLimit({ contextWindow, compactPercent: 80 })
      // 前提：真值确实越过阈值，否则本轮不应压缩，用例即不针对该问题。
      expect(occupancy).toBeGreaterThan(limit)

      const p = port(store, conv.id)
      const outcome = await p.run({
        compactPercent: 80,
        trigger: 'automatic',
        model: 'm',
        latestUnitSeen: false,
        occupancy,
        estimatedOccupancy: estimated,
        measure: measureOf(before),
        contextWindow,
        density: DEFAULT_DENSITY,
      })
      expect(outcome.status).toBe('compacted')

      const after = estimateMessages(p.project(before), DEFAULT_DENSITY) / K
      expect(after).toBeLessThanOrEqual(limit)
      store.close()
    }
  })
})

/**
 * 最低触发线的最差情形：触发线 15 万（50 万窗口、比例 30）、固定开销 5.5 万或 5.3 万、
 * 倒数第二个已查看单元达到正常投递预留量（46,875 token），最后一个未查看单元略小于该值。
 *
 * 保留尾部与正常投递预留量分开计量。
 * 倒数第二个已查看大单元始终折叠，仅保留尚未查看的最后一个单元；不可压缩下限超支时
 * 如实记录 `target` 与 `floor`，并按最低可行投影预算保住摘要与后续投递额度。
 */
describe('最低触发线的最差情形', () => {
  const threshold = { contextWindow: 500_000, compactPercent: 30 }
  const limit = softLimit(threshold)
  const retain = tailRetain(threshold)

  /** 正文长度使 `measure` 的估算恰不超过 `target`；缺省按单条助手消息估算。 */
  function textOf(
    target: number,
    measure = (text: string) =>
      estimateMessages([{ role: 'assistant', content: text }], DEFAULT_DENSITY),
  ): string {
    let lo = 0
    let hi = target * 8
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (measure('z'.repeat(mid)) <= target) lo = mid
      else hi = mid - 1
    }
    return 'z'.repeat(lo)
  }

  /** 折叠区是助手正文，收纳不回收空间，必须生成摘要。`write` 按所给预算返回摘要正文。 */
  async function compactWorstCase(envelope: number, write: (granted: number) => string) {
    const store = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    for (let i = 0; i < 8; i++) turn(store, ws.id, conv.id, `第 ${i} 个问题`, textOf(2500))
    turn(store, ws.id, conv.id, '跨过压后尾部上限的问题', textOf(retain))
    turn(store, ws.id, conv.id, textOf(retain - 1), null)

    const all = await history(store, conv.id)
    const occupancy = envelope + estimateMessages(all, DEFAULT_DENSITY)
    let granted = 0
    const p = port(store, conv.id, async (_prompt, budget) => {
      granted = budget
      return write(budget)
    })
    const outcome = await p.run({
      trigger: 'automatic',
      model: 'm',
      latestUnitSeen: false,
      occupancy,
      estimatedOccupancy: occupancy,
      measure: measureOf(all),
      ...threshold,
      density: DEFAULT_DENSITY,
    })
    const manifest = getConversation(store, conv.id)!.compactionManifest
    store.close()
    return { all, p, outcome, granted, manifest }
  }

  test('已查看的超大前序单元折叠，未查看的最后单元完整保留，压缩之后不越线且投递额度大于 0', async () => {
    expect([limit, retain]).toEqual([150_000, 46_875])
    const { all, p, outcome, granted, manifest } = await compactWorstCase(55_000, () =>
      textOf(1_000, (text) => estimateText(text, DEFAULT_DENSITY)),
    )

    expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
    expect(granted).toBeGreaterThan(2_000)
    // 两条近期本人指令均逐字保留；已查看的大段助手回复不随指令固定。
    const kept = p.project(all).filter((m) => m._group !== 'summary')
    const lastTwo = all.filter((m) => m.role === 'user').slice(-2)
    expect(kept.map((m) => m.content)).toEqual(lastTwo.map((m) => m.content))

    const after = manifest!.contextAfter!.total
    expect(manifest!.contextAfter!.target).toBe(
      55_000 + estimateMessages(lastTwo, DEFAULT_DENSITY) + COMPACTION_PROJECTION_FLOOR_TOKENS,
    )
    expect(manifest!.contextAfter!.floor).toBe(55_000 + estimateMessages(lastTwo, DEFAULT_DENSITY))
    expect(after).toBeLessThanOrEqual(limit)
    const reserve = Math.floor(retain / 2)
    const cap = deliveryCap({ state: openBatchBudget(new Map(), limit - after, reserve) })
    expect(cap).toBeGreaterThan(0)
  })

  test('固定开销略低时同样按压后绝对尾部上限折叠已查看大单元，不再保留近两倍投递预留量', async () => {
    const { all, p, outcome, granted, manifest } = await compactWorstCase(53_000, () => textOf(500))

    expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
    expect(granted).toBeGreaterThanOrEqual(2_000)
    const kept = p.project(all).filter((m) => m._group !== 'summary')
    const lastTwo = all.filter((m) => m.role === 'user').slice(-2)
    expect(kept.map((m) => m.content)).toEqual(lastTwo.map((m) => m.content))
    expect(manifest!.contextAfter!.total).toBeLessThanOrEqual(limit)
  })

  test('固定头增加 2000 token 不挤占交接预算', async () => {
    const a = await compactWorstCase(53_000, () => '交接')
    const b = await compactWorstCase(55_000, () => '交接')
    expect(a.granted).toBeGreaterThan(0)
    expect(a.granted).toBe(b.granted)
    expect(b.manifest!.contextAfter!.total - a.manifest!.contextAfter!.total).toBe(2000)
  })

  test('摘要恰好写满所给预算时压缩之后不越线', async () => {
    const { outcome, granted, manifest } = await compactWorstCase(53_000, (budget) =>
      textOf(budget, (text) => estimateText(text, DEFAULT_DENSITY)),
    )

    expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
    expect(estimateText(manifest!.summaries.at(-1)!.text, DEFAULT_DENSITY)).toBe(granted)
    expect(manifest!.contextAfter!.total).toBeLessThanOrEqual(limit)
  })
})

describe('完整首请求的 10 万 token 目标、投递预算分离与超支保底', () => {
  /** 生成估算值恰不超过目标 token 的纯文本。 */
  function fillTokens(target: number): string {
    let lo = 0
    let hi = target * 8
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (estimateText('a '.repeat(mid), DEFAULT_DENSITY) <= target) lo = mid
      else hi = mid - 1
    }
    return 'a '.repeat(lo)
  }

  test('三档窗口的已读历史和交接共用预算，不包含固定开销与须补回的环境', async () => {
    const fixedOverhead = 4_000
    const dynamicEnv = '工作区状态与技能索引：'.repeat(30)
    for (const [contextWindow, compactPercent] of [
      [256_000, 80],
      [500_000, 50],
      [1_048_576, 40],
    ] as const) {
      const store = new Store({ path: ':memory:' })
      const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
      const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
      const m0 = appendMessage(store, {
        conversationId: conv.id,
        role: 'user',
        content: '排查鉴权链路，不要修改公开接口',
      })
      const run0 = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `ctx-${contextWindow}`,
        userMessageId: m0.id,
        messageIdUpperBound: m0.id,
        contextSnapshot: [{ group: 'workspaceState', content: dynamicEnv }],
      })
      appendStep(store, {
        runId: run0.id,
        seq: 1,
        kind: 'text',
        content: fillTokens(2_500),
        providerBatchId: 'bt_0',
      })
      for (let i = 1; i <= 10; i++) {
        turn(store, ws.id, conv.id, `第 ${i} 轮讨论`, fillTokens(2_500))
      }
      turn(store, ws.id, conv.id, '请继续下一步处理', null)

      const limit = softLimit({ contextWindow, compactPercent })
      const bigMsg = appendMessage(store, {
        conversationId: conv.id,
        role: 'user',
        content: '补充大型日志分析',
      })
      const bigRun = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `big-${contextWindow}`,
        userMessageId: bigMsg.id,
        messageIdUpperBound: bigMsg.id,
        contextSnapshot: [{ group: 'workspaceState', content: dynamicEnv }],
      })
      appendStep(store, {
        runId: bigRun.id,
        seq: 1,
        kind: 'text',
        content: fillTokens(limit),
        providerBatchId: `bt_big_${contextWindow}`,
      })
      turn(store, ws.id, conv.id, '基于日志继续修复', null)
      const p = port(store, conv.id, async () => '已完成阶段排查并确认下一步修改方案。')
      const fullHistory = await history(store, conv.id)
      const fullEstimated = fixedOverhead + estimateMessages(fullHistory, DEFAULT_DENSITY)
      expect(fullEstimated).toBeGreaterThan(limit)

      const outcome = await p.run({
        trigger: 'automatic',
        model: 'm',
        latestUnitSeen: false,
        occupancy: fullEstimated,
        estimatedOccupancy: fullEstimated,
        measure: measureOf(fullHistory),
        contextWindow,
        compactPercent,
        density: DEFAULT_DENSITY,
      })
      expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
      const manifest = getConversation(store, conv.id)!.compactionManifest!
      const projected = p.project(fullHistory)
      // 动态环境段随投影完整补回，不因折叠丢失。
      expect(projected.some((m) => m.role === 'context' && m.content === dynamicEnv)).toBe(true)
      // 完整首请求（固定开销 + 动态环境 + 摘要与事实投影 + 保留尾部）收敛在 10 万 token 以内。
      const completeFirstRequest = fixedOverhead + estimateMessages(projected, DEFAULT_DENSITY)
      expect(manifest.contextAfter!.total).toBe(completeFirstRequest)
      const ctxAfter = manifest.contextAfter as typeof manifest.contextAfter & {
        historyMeasured: number
        fixedHead: number
        protectedMessages: number
        historyTarget: number
      }
      expect(ctxAfter.fixedHead).toBe(fixedOverhead)
      expect(ctxAfter.historyMeasured).toBeLessThanOrEqual(ctxAfter.historyTarget)
      expect(ctxAfter.fixedHead + ctxAfter.protectedMessages + ctxAfter.historyMeasured).toBe(
        completeFirstRequest,
      )
      expect(completeFirstRequest).toBeLessThanOrEqual(100_000)
      expect(manifest.contextAfter!.target).toBeGreaterThanOrEqual(completeFirstRequest)
      expect(tailRetain({ contextWindow, compactPercent })).toBe(
        Math.floor((contextWindow * compactPercent * 5) / 1600),
      )
      store.close()
    }
  })

  test('固定开销与未消费大批次合计超过 10 万、不超过硬顶时如实报告超支，保住摘要能力、不拆工具配对且不重复压缩', async () => {
    const fixedOverhead = 105_000
    const s2 = new Store({ path: ':memory:' })
    const ws2 = upsertWorkspace(s2, '/tmp/ws2', 'ws2')
    const conv2 = createConversation(s2, { workspaceId: ws2.id, provider: 'p', model: 'm' })
    for (let i = 0; i < 6; i++) {
      turn(s2, ws2.id, conv2.id, `前序第 ${i} 轮`, fillTokens(35_000))
    }
    const latest = appendMessage(s2, {
      conversationId: conv2.id,
      role: 'user',
      content: '读取最新未消费批次',
    })
    const run2 = createRun(s2, {
      conversationId: conv2.id,
      workspaceId: ws2.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'unconsumed-batch-2',
      userMessageId: latest.id,
      messageIdUpperBound: latest.id,
      contextSnapshot: [],
    })
    addToolWaves(s2, run2.id, 1, 56_000)

    const h2 = await history(s2, conv2.id)
    const occ2 = fixedOverhead + estimateMessages(h2, DEFAULT_DENSITY)
    const smallWin = 256_000
    const smallLimit = softLimit({ contextWindow: smallWin, compactPercent: 80 })
    expect(occ2).toBeGreaterThan(smallLimit)

    let grantedBudget = 0
    const p2 = port(s2, conv2.id, async (_prompt, budget) => {
      grantedBudget = budget
      return '前序排查结论摘要。'
    })
    const outcome = await p2.run({
      trigger: 'automatic',
      model: 'm',
      latestUnitSeen: false,
      occupancy: occ2,
      estimatedOccupancy: occ2,
      measure: measureOf(h2),
      contextWindow: smallWin,
      compactPercent: 80,
      density: DEFAULT_DENSITY,
    })
    expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
    expect(grantedBudget).toBeGreaterThan(1_000)
    expect(grantedBudget).toBeLessThanOrEqual(Math.floor(smallWin / 64))

    const manifest = getConversation(s2, conv2.id)!.compactionManifest!
    const projected = p2.project(h2)
    const completeAfter = fixedOverhead + estimateMessages(projected, DEFAULT_DENSITY)
    // 如实报告目标与超支下限，不剥离固定开销与未消费批次；超出 10 万但不超过硬顶。
    expect(manifest.contextAfter!.target).toBeGreaterThan(fixedOverhead + 10_000)
    expect(manifest.contextAfter!.floor).toBeGreaterThan(fixedOverhead + 10_000)
    expect(manifest.contextAfter!.total).toBe(completeAfter)
    expect(completeAfter).toBeGreaterThan(COMPACTION_TARGET_TOKENS)
    expect(completeAfter).toBeLessThanOrEqual(COMPACTION_HARD_CAP_TOKENS)
    expect(completeAfter).toBeLessThan(
      manifest.contextAfter!.floor! + COMPACTION_PROJECTION_FLOOR_TOKENS,
    )

    // 最新未消费工具批次保持完整且 assistant toolCalls 与 tool result 严格配对。
    const calls = projected.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []))
    const results = projected.filter((m) => m.role === 'tool')
    expect(calls.map((c) => c.id)).toEqual(['call_0'])
    expect(results.map((r) => r.toolCallId)).toEqual(['call_0'])
    expect(String(results[0]!.content)).toContain('y'.repeat(1000))

    // 立即再次触发压缩必须跳过，避免陷入重复压缩循环。
    const second = await p2.run({
      trigger: 'automatic',
      model: 'm',
      latestUnitSeen: false,
      occupancy: completeAfter,
      estimatedOccupancy: completeAfter,
      measure: measureOf(h2),
      contextWindow: smallWin,
      compactPercent: 80,
      density: DEFAULT_DENSITY,
    })
    expect(second).toEqual({ status: 'skipped', reasonCode: 'nothing_to_fold' })
    s2.close()
  })

  test('保留未消费批次会使压后请求超过硬顶时，该批同样收纳，压后不超过 15 万', async () => {
    const fixedOverhead = 145_000
    const s2 = new Store({ path: ':memory:' })
    const ws2 = upsertWorkspace(s2, '/tmp/ws2', 'ws2')
    const conv2 = createConversation(s2, { workspaceId: ws2.id, provider: 'p', model: 'm' })
    for (let i = 0; i < 6; i++) {
      turn(s2, ws2.id, conv2.id, `前序第 ${i} 轮`, fillTokens(35_000))
    }
    const latest = appendMessage(s2, {
      conversationId: conv2.id,
      role: 'user',
      content: '读取最新未消费批次',
    })
    const run2 = createRun(s2, {
      conversationId: conv2.id,
      workspaceId: ws2.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'unconsumed-batch-cap',
      userMessageId: latest.id,
      messageIdUpperBound: latest.id,
      contextSnapshot: [],
    })
    addToolWaves(s2, run2.id, 1, 56_000)

    const h2 = await history(s2, conv2.id)
    const occ2 = fixedOverhead + estimateMessages(h2, DEFAULT_DENSITY)
    const p2 = port(s2, conv2.id, async () => '前序排查结论摘要。')
    const outcome = await p2.run({
      trigger: 'automatic',
      model: 'm',
      latestUnitSeen: false,
      occupancy: occ2,
      estimatedOccupancy: occ2,
      measure: measureOf(h2),
      contextWindow: 256_000,
      compactPercent: 80,
      density: DEFAULT_DENSITY,
    })
    expect(outcome.status).toBe('compacted')
    const completeAfter = fixedOverhead + estimateMessages(p2.project(h2), DEFAULT_DENSITY)
    expect(completeAfter).toBeLessThanOrEqual(COMPACTION_HARD_CAP_TOKENS)
    // 未消费批次不再逐字保留：固定开销已超过目标，该批与已读单元一样折入摘要或收纳。
    const projected = p2.project(h2)
    expect(projected.some((m) => String(m.content).includes('y'.repeat(1000)))).toBe(false)
    s2.close()
  })

  /**
   * 原始失败形状：摘要因无法连接接口未完成，只收纳了工具正文，压后仍超过硬顶而低于软阈值。
   * 主循环在压后首个请求超过硬顶时按 `recovery` 再压缩：`automatic` 在软阈值以下不压缩。
   */
  test('摘要未完成、压后超过硬顶而低于软阈值时，按 recovery 再压缩补做摘要并压到硬顶以内', async () => {
    const fixedOverhead = 15_000
    const contextWindow = 400_000
    const compactPercent = 60
    const limit = softLimit({ contextWindow, compactPercent })
    const s = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(s, '/tmp/ws-shortfall', 'ws')
    const conv = createConversation(s, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const reading = appendMessage(s, {
      conversationId: conv.id,
      role: 'user',
      content: '读取各模块的测试输出',
    })
    const run = createRun(s, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'summary-shortfall',
      userMessageId: reading.id,
      messageIdUpperBound: reading.id,
      contextSnapshot: [],
    })
    addToolWaves(s, run.id, 4, 150_000)
    for (let i = 0; i < 5; i++) turn(s, ws.id, conv.id, `第 ${i} 轮讨论`, fillTokens(32_000))
    appendMessage(s, { conversationId: conv.id, role: 'user', content: '继续' })

    const h = await history(s, conv.id)
    const total = (projected: WireMessage[]) =>
      fixedOverhead + estimateMessages(projected, DEFAULT_DENSITY)
    const input = (
      trigger: CompactionRunInput['trigger'],
      occupancy: number,
    ): CompactionRunInput => ({
      trigger,
      model: 'm',
      latestUnitSeen: false,
      occupancy,
      estimatedOccupancy: occupancy,
      measure: measureOf(h),
      contextWindow,
      compactPercent,
      density: DEFAULT_DENSITY,
    })
    const before = total(h)
    expect(before).toBeGreaterThan(limit)

    const offline = await port(s, conv.id, async () => {
      throw new Error('无法连接接口：检查接口地址与代理')
    }).run(input('automatic', before))
    expect(offline).toMatchObject({
      status: 'compacted',
      summarized: false,
      reasonCode: 'summary_error',
    })
    const p = port(s, conv.id)
    const shortfall = total(p.project(h))
    expect(shortfall).toBeGreaterThan(COMPACTION_HARD_CAP_TOKENS)
    expect(shortfall).toBeLessThan(limit)

    expect(await p.run(input('automatic', shortfall))).toEqual({
      status: 'skipped',
      reasonCode: 'nothing_to_fold',
    })
    const recovered = await p.run(input('recovery', shortfall))
    expect(recovered.status === 'compacted' && recovered.summarized).toBe(true)
    expect(total(p.project(h))).toBeLessThanOrEqual(COMPACTION_HARD_CAP_TOKENS)
    s.close()
  })

  for (const dialogueSize of [30_000, 55_000])
    test(`旧工具结果可收纳时按完整请求总量决定是否摘要：两段各 ${dialogueSize} token 的对话`, async () => {
      const fixedOverhead = 4_000
      const contextWindow = 256_000
      const compactPercent = 80
      const limit = softLimit({ contextWindow, compactPercent })
      const store = new Store({ path: ':memory:' })
      const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
      const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
      const first = `最早的分析：${fillTokens(dialogueSize)}`
      const m0 = turn(store, ws.id, conv.id, '开始分析系统', first)
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: 'escalate-summary',
        userMessageId: m0,
        messageIdUpperBound: m0,
        contextSnapshot: [],
      })
      addToolWaves(store, run.id, 10, 80_000)
      const recentReply = `近期结论：${fillTokens(12_000)}`
      const detail = `中间步骤明细：${fillTokens(6_000)}`
      turn(store, ws.id, conv.id, '补充结论', fillTokens(dialogueSize))
      turn(store, ws.id, conv.id, '保留修订细节', detail)
      turn(store, ws.id, conv.id, '复核结论', recentReply)
      turn(store, ws.id, conv.id, '继续执行', null)

      const all = await history(store, conv.id)
      const occ = fixedOverhead + estimateMessages(all, DEFAULT_DENSITY)
      expect(occ).toBeGreaterThan(limit)

      let calls = 0
      const p = port(store, conv.id, async () => {
        calls++
        return '升级摘要正文。'
      })
      const outcome = await p.run({
        trigger: 'automatic',
        model: 'm',
        latestUnitSeen: false,
        occupancy: occ,
        estimatedOccupancy: occ,
        measure: measureOf(all),
        contextWindow,
        compactPercent,
        density: DEFAULT_DENSITY,
      })
      const needsSummary = dialogueSize === 55_000
      expect(outcome).toMatchObject({ status: 'compacted', summarized: needsSummary })
      expect(calls).toBe(needsSummary ? 1 : 0)
      const projected = p.project(all)
      expect(projected.some((m) => m.content === recentReply)).toBe(true)
      expect(projected.some((m) => m.content === detail)).toBe(true)
      if (!needsSummary) expect(projected.some((m) => m.content === first)).toBe(true)
      const completeAfter = fixedOverhead + estimateMessages(projected, DEFAULT_DENSITY)
      expect(completeAfter).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
      store.close()
    })

  for (const scenario of ['只收纳旧输出', '摘要旧答复', '摘要旧答复并收纳较新的大输出']) {
    const needsSummary = scenario !== '只收纳旧输出'
    const laterOutput = scenario === '摘要旧答复并收纳较新的大输出'
    test(`预算内保留已加载参数和六轮问答：${scenario}`, async () => {
      const { store, ws, conv } = fresh(0)
      try {
        const first = turn(
          store,
          ws.id,
          conv.id,
          '先核查旧资料',
          needsSummary ? fillTokens(140_000) : null,
        )
        const options = {
          conversationId: conv.id,
          workspaceId: ws.id,
          provider: 'p',
          model: 'm',
          contextSnapshot: [],
        }
        if (!needsSummary) {
          const run = createRun(store, {
            ...options,
            clientRequestId: 'old-output',
            userMessageId: first,
            messageIdUpperBound: first,
          })
          addToolWaves(store, run.id, 1, 680_000)
        }
        const id = turn(store, ws.id, conv.id, '加载导出参数', null)
        const run = createRun(store, {
          ...options,
          clientRequestId: 'loaded-parameters',
          userMessageId: id,
          messageIdUpperBound: id,
        })
        const step = appendStep(store, {
          runId: run.id,
          seq: 1,
          kind: 'tool_action',
          toolName: 'load_tool',
          toolCallId: 'load_export',
          providerBatchId: 'bt_load',
          callIndex: 0,
          status: 'running',
        })
        settleToolStep(store, step.id, 'success', {
          kind: 'tool_result',
          args: { names: ['export_timeline'] },
          outcome: {
            status: 'success',
            executed: true,
            message: '导出参数：帧率为整数。',
            data: { loaded: ['export_timeline'] },
          },
        })
        if (laterOutput) addToolWaves(store, run.id, 1, 580_000, 2)
        const answers = Array.from(
          { length: 6 },
          (_, i) => `第 ${i} 份核验结果：${fillTokens(10_000)}`,
        )
        for (const [i, answer] of answers.entries())
          turn(store, ws.id, conv.id, `核验 ${i}`, answer)
        const raw = await history(store, conv.id)
        const fixed = 20_000
        const total = fixed + estimateMessages(raw, DEFAULT_DENSITY)
        const params = raw.filter(
          (m) => m.toolCallId === 'load_export' || m.toolCalls?.some((c) => c.id === 'load_export'),
        )
        expect(params).toHaveLength(2)
        expect(total).toBeGreaterThan(200_000)
        let calls = 0
        const p = port(store, conv.id, async () => {
          calls++
          return '旧资料已经核查。'
        })
        const req = {
          ...(await pressure(store, conv.id)),
          trigger: 'idle' as const,
          latestUnitSeen: true,
          contextWindow: 1_048_576,
          compactPercent: 40,
          occupancy: total,
          estimatedOccupancy: total,
        }
        const result = await p.run(req)
        if (result.status !== 'compacted') throw new Error(JSON.stringify(result))
        expect(calls).toBe(needsSummary ? 1 : 0)
        const visible = p.project(raw)
        const loaded = visible.filter(
          (m) => m.toolCallId === 'load_export' || m.toolCalls?.some((c) => c.id === 'load_export'),
        )
        expect(loaded).toHaveLength(2)
        expect(loaded[0]?.toolCalls).toEqual(params[0]?.toolCalls)
        expect(JSON.parse(String(loaded[1]?.content)).summary).toBe('导出参数：帧率为整数。')
        if (!laterOutput) expect(loaded).toEqual(params)
        else
          expect(result.manifest.condensedThrough).not.toEqual(
            result.manifest.summaries.at(-1)?.through,
          )
        expect(answers.filter((a) => visible.some((m) => m.content === a))).toHaveLength(6)
        const after = fixed + estimateMessages(visible, DEFAULT_DENSITY)
        expect(result.manifest.contextAfter!.total).toBe(after)
        expect(after).toBeLessThanOrEqual(100_000)
        expect(port(store, conv.id).project(raw)).toEqual(visible)
        expect((await p.run({ ...req, occupancy: after, estimatedOccupancy: after })).status).toBe(
          'skipped',
        )
      } finally {
        store.close()
      }
    })
  }

  test('近期指令接近目标时优先保留本人原文，助手长回复可以摘要', async () => {
    const { store, ws, conv } = fresh(0)
    try {
      const large = fillTokens(91_000)
      const reply = `助手长回复：${fillTokens(16_000)}`
      turn(store, ws.id, conv.id, '已完成的分析', fillTokens(100_000))
      turn(store, ws.id, conv.id, large, reply)
      turn(store, ws.id, conv.id, '按此要求继续', null)
      const h = await history(store, conv.id)
      const p = port(store, conv.id, async () => '前序分析已完成。')
      const out = await p.run({
        ...(await pressure(store, conv.id)),
        trigger: 'idle',
        contextWindow: 1_048_576,
        compactPercent: 40,
      })
      if (out.status !== 'compacted' || !out.summarized) throw new Error(JSON.stringify(out))
      const texts = p.project(h).map((m) => m.content)
      expect(texts).toContain(large)
      expect(texts).toContain('按此要求继续')
      expect(texts).not.toContain(reply)
      expect(out.manifest.contextAfter!.total).toBeLessThanOrEqual(100_000)
    } finally {
      store.close()
    }
  })

  test('连续三次压缩后仍保留更正条件、活动任务编号与已完成文件改动，结束回执抵达后自动核销', async () => {
    const store = new Store({ path: ':memory:' })
    const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const m0 = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '只改 src/a.ts，不要提交',
    })
    const run0 = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'task-cont-0',
      userMessageId: m0.id,
      messageIdUpperBound: m0.id,
      contextSnapshot: [],
    })
    const editStep = appendStep(store, {
      runId: run0.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'edit_file',
      toolCallId: 'c_edit_a',
      providerBatchId: 'bt_edit_a',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, editStep.id, 'success', {
      kind: 'tool_result',
      args: { path: 'src/a.ts' },
      outcome: { status: 'success', executed: true, message: '已修改 src/a.ts' },
      action: {
        kind: 'edit',
        head: '文件读写',
        verb: '修改',
        object: 'src/a.ts',
        target: 'src/a.ts',
      },
    })
    const cmdStep = appendStep(store, {
      runId: run0.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'run_command',
      toolCallId: 'c_cmd_t1',
      providerBatchId: 'bt_cmd_t1',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, cmdStep.id, 'success', {
      kind: 'tool_result',
      args: { command: 'bun test src/a.test.ts' },
      outcome: {
        status: 'success',
        executed: true,
        message: '命令已转入后台运行（任务编号 cmd_t1）',
        data: { taskId: 'cmd_t1' },
      },
      action: {
        kind: 'run',
        head: '命令执行',
        verb: '运行',
        object: 'bun test src/a.test.ts',
        target: 'bun test src/a.test.ts',
      },
    })
    turn(store, ws.id, conv.id, '改为：测试通过后提交', fillTokens(3_000))
    turn(store, ws.id, conv.id, '继续等待测试并排查下一处', fillTokens(3_000))
    turn(store, ws.id, conv.id, '核对当前状态', null)

    const prompts: string[] = []
    let seq = 0
    const p = port(store, conv.id, async (prompt) => {
      prompts.push(prompt)
      return `第 ${++seq} 次摘要：已改 src/a.ts，cmd_t1 运行中，改为测试通过后提交。`
    })

    // 连续三次压缩。
    for (let round = 1; round <= 3; round++) {
      if (round > 1) {
        turn(store, ws.id, conv.id, `第 ${round} 阶段补充检查`, fillTokens(3_000))
        turn(store, ws.id, conv.id, `第 ${round} 阶段确认`, null)
      }
      const h = await history(store, conv.id)
      const occ = 4_000 + estimateMessages(h, DEFAULT_DENSITY)
      const outcome = await p.run({
        trigger: 'manual',
        model: 'm',
        latestUnitSeen: true,
        occupancy: occ,
        estimatedOccupancy: occ,
        measure: measureOf(h),
        contextWindow: 256_000,
        compactPercent: 80,
        density: DEFAULT_DENSITY,
      })
      if (outcome.status !== 'compacted' || !outcome.summarized)
        throw new Error(`第 ${round} 次：${JSON.stringify(outcome)}`)
    }

    const afterThree = getConversation(store, conv.id)!.compactionManifest!
    expect(afterThree.facts.filesTouched).toContain('src/a.ts')
    expect(afterThree.facts.activeTasks).toEqual(['cmd_t1（run_command）'])
    expect(afterThree.facts.userConstraints).toContain('改为：测试通过后提交')
    expect(afterThree.facts.userConstraints.indexOf('只改 src/a.ts，不要提交')).toBeLessThan(
      afterThree.facts.userConstraints.indexOf('改为：测试通过后提交'),
    )
    expect(afterThree.facts.completed?.some((s) => s.address === `${run0.id}:${editStep.id}`)).toBe(
      true,
    )
    expect(prompts[0]).not.toContain(`[action:${run0.id}:${cmdStep.id}]`)
    const record = prompts[0]!.split('执行记录：\n').at(-1)!
    expect(record.indexOf('后台任务=cmd_t1')).toBeLessThan(record.indexOf('改为：测试通过后提交'))
    expect(prompts[0]).toContain('后台任务=cmd_t1（进行中，尚未结束）')

    // 后台测试回执抵达并进入下一轮压缩后，活动任务核销。
    appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      origin: 'command',
      content: '[后台任务回执] 任务 cmd_t1 已结束：命令执行成功',
    })
    turn(store, ws.id, conv.id, '测试已通过，准备按约定提交', fillTokens(3_000))
    const h4 = await history(store, conv.id)
    const occ4 = 4_000 + estimateMessages(h4, DEFAULT_DENSITY)
    const fourth = await p.run({
      trigger: 'manual',
      model: 'm',
      latestUnitSeen: true,
      occupancy: occ4,
      estimatedOccupancy: occ4,
      measure: measureOf(h4),
      contextWindow: 256_000,
      compactPercent: 80,
      density: DEFAULT_DENSITY,
    })
    expect(fourth.status === 'compacted' && fourth.summarized).toBe(true)
    const afterFour = getConversation(store, conv.id)!.compactionManifest!
    expect(afterFour.facts.activeTasks).toBeUndefined()
    store.close()
  })

  test('全部已完成的旧待办跨摘要不再置顶，且压后新增 write_todos 不改写已发送前缀', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-done-no-pin',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const doneTodo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_done',
      providerBatchId: 'todo_done_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, doneTodo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '审阅账号页', status: 'completed' },
          { content: '审阅充值页', status: 'completed' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '2 步全部完成' },
    })
    addToolWaves(store, run.id, 24, 3000, 2)

    let prompt = ''
    const p = port(store, conv.id, async (text) => {
      prompt = text
      return '已归档旧审阅'
    })
    const r = await p.run({ ...(await pressure(store, conv.id)), trigger: 'manual' })
    expect(r.status === 'compacted' && r.summarized).toBe(true)
    expect(prompt).toContain('当前待办清单：\n1. [已完成] 审阅账号页\n2. [已完成] 审阅充值页')

    const msg2 = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '继续更新画布',
    })
    const proj1 = p.project(await history(store, conv.id))
    expect(proj1.some((m) => m.toolCalls?.some((c) => c.id === 'todo_done'))).toBe(false)

    const run2 = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-after-compact',
      userMessageId: msg2.id,
      messageIdUpperBound: msg2.id,
      contextSnapshot: [],
    })
    const newTodo = appendStep(store, {
      runId: run2.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_new',
      providerBatchId: 'todo_new_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, newTodo.id, 'success', {
      kind: 'tool_result',
      args: { todos: [{ content: '更新画布', status: 'in_progress' }] },
      outcome: { status: 'success', executed: true, message: '第 1/1 步' },
    })
    const proj2 = p.project(await history(store, conv.id))
    expect(proj2.slice(0, proj1.length)).toEqual(proj1)
    expect(proj2.some((m) => m.toolCalls?.some((c) => c.id === 'todo_new'))).toBe(true)
    store.close()
  })

  test('摘要内置顶的未完成待办在压后追加新 write_todos 时保持前缀只追加', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-open-stable',
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const openTodo = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_open',
      providerBatchId: 'todo_open_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, openTodo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '检查缓存', status: 'completed' },
          { content: '验证重启', status: 'in_progress' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '第 2/2 步' },
    })
    addToolWaves(store, run.id, 24, 3000, 2)

    const p = port(store, conv.id)
    const r = await p.run({ ...(await pressure(store, conv.id)), trigger: 'manual' })
    expect(r.status === 'compacted' && r.summarized).toBe(true)

    const msg2 = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '继续验证重启',
    })
    const proj1 = p.project(await history(store, conv.id))
    expect(proj1.some((m) => m.toolCalls?.some((c) => c.id === 'todo_open'))).toBe(true)

    // 压后模型推进新待办：先前已置顶的旧待办单元留在原位，不改写已发送前缀
    const run2 = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'todo-next-step',
      userMessageId: msg2.id,
      messageIdUpperBound: msg2.id,
      contextSnapshot: [],
    })
    const nextTodo = appendStep(store, {
      runId: run2.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_todos',
      toolCallId: 'todo_next',
      providerBatchId: 'todo_next_batch',
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, nextTodo.id, 'success', {
      kind: 'tool_result',
      args: {
        todos: [
          { content: '检查缓存', status: 'completed' },
          { content: '验证重启', status: 'completed' },
        ],
      },
      outcome: { status: 'success', executed: true, message: '2 步全部完成' },
    })
    const proj2 = p.project(await history(store, conv.id))
    expect(proj2.slice(0, proj1.length)).toEqual(proj1)
    expect(proj2.some((m) => m.toolCalls?.some((c) => c.id === 'todo_next'))).toBe(true)
    store.close()
  })

  test('自动收纳仍高于 40% 时，软阈值仅余一个 token 不应阻止摘要，真实窗口余量仍是上限', async () => {
    const threshold = { contextWindow: 1_048_576, compactPercent: 40 }
    const limit = softLimit(threshold)
    expect(limit).toBe(419_430)
    for (const base of [limit - 1, limit, threshold.contextWindow - 1]) {
      const { store, ws, conv } = fresh(0)
      try {
        turn(store, ws.id, conv.id, '保留已确认的要求', fillTokens(1_600))
        turn(store, ws.id, conv.id, fillTokens(3_000), null)
        const all = await history(store, conv.id)
        const latest = all.at(-1)!
        const fixed = base - estimateMessages([latest], DEFAULT_DENSITY)
        const occupancy = fixed + estimateMessages(all, DEFAULT_DENSITY)
        let granted = 0
        const p = port(store, conv.id, async (_prompt, budget) => {
          granted = budget
          return '已确认的要求见原文。'
        })
        const outcome = await p.run({
          ...threshold,
          trigger: 'automatic',
          model: 'm',
          latestUnitSeen: false,
          occupancy,
          estimatedOccupancy: occupancy,
          measure: measureOf(all),
          density: DEFAULT_DENSITY,
        })
        expect(occupancy).toBeGreaterThan(limit)
        if (base === threshold.contextWindow - 1) {
          expect(outcome).toMatchObject({ summarized: false, reasonCode: 'no_headroom' })
          expect(granted).toBe(0)
        } else {
          expect(outcome).toMatchObject({ status: 'compacted', summarized: true })
          expect(granted).toBeGreaterThan(0)
          expect(p.project(all).at(-1)?.content).toEqual(latest.content)
          expect(
            getConversation(store, conv.id)!.compactionManifest!.contextAfter!.total,
          ).toBeLessThan(occupancy)
        }
      } finally {
        store.close()
      }
    }
  })

  test('保留尾部较大超过 historyTarget 且窗口仍有余量时，投影预算仍保留保底空间，避免摘要报 no_headroom', async () => {
    const { store, ws, conv } = fresh(2)
    for (let i = 0; i < 6; i++) {
      turn(store, ws.id, conv.id, `前序第 ${i} 轮`, fillTokens(25_000))
    }
    // 最后一轮的已查看单元体积大于 10,000 token（单次大编辑留作尾部）
    turn(store, ws.id, conv.id, '大文件改造', fillTokens(14_000))
    const h = await history(store, conv.id)
    const occ = estimateMessages(h, DEFAULT_DENSITY)
    let grantedBudget = 0
    const p = port(store, conv.id, async (_prompt, budget) => {
      grantedBudget = budget
      return '前序工作结论摘要。'
    })
    const outcome = await p.run({
      trigger: 'manual',
      model: 'm',
      latestUnitSeen: true,
      occupancy: occ,
      estimatedOccupancy: occ,
      measure: measureOf(h),
      contextWindow: 1_000_000,
      compactPercent: 40,
      density: DEFAULT_DENSITY,
    })
    expect(outcome.status === 'compacted' && outcome.summarized).toBe(true)
    expect(grantedBudget).toBeGreaterThanOrEqual(1_000)
    store.close()
  })

  test('大窗口常规压缩保留可行投影预算上限，不因保底钳制逼出多余旧摘要合并', async () => {
    const { store, ws, conv } = fresh(0)
    try {
      const m0 = turn(store, ws.id, conv.id, '阶段一任务', fillTokens(25_000))
      const m1 = turn(store, ws.id, conv.id, '阶段二任务', fillTokens(25_000))
      for (let i = 0; i < 8; i++) {
        turn(store, ws.id, conv.id, `后续核对 ${i}`, fillTokens(20_000))
      }
      setCompactionManifest(store, conv.id, {
        revision: 2,
        summaries: [
          {
            text: `阶段一总结：${'已核实结论与产出路径。'.repeat(160)}`,
            through: { messageId: m0 },
          },
          {
            text: `阶段二总结：${'已完成方案与边界确认。'.repeat(120)}`,
            through: { messageId: m1 },
          },
        ],
        condensedThrough: { messageId: m1 },
        compactedMessageCount: 2,
        facts: {
          filesTouched: [],
          openItems: [],
          userConstraints: Array.from(
            { length: 10 },
            (_, i) => `约束 ${i}：${'严格保持原有接口与格式规范。'.repeat(8)}`,
          ),
        },
        createdAt: Date.now(),
      })
      const h = await history(store, conv.id)
      const prompts: string[] = []
      const budgets: number[] = []
      const p = port(store, conv.id, async (prompt, budget) => {
        prompts.push(prompt)
        budgets.push(budget)
        return '阶段三新增摘要。'
      })
      const occ = 25_000 + estimateMessages(p.project(h), DEFAULT_DENSITY)
      const out = await p.run({
        trigger: 'idle',
        model: 'm',
        latestUnitSeen: true,
        occupancy: occ,
        estimatedOccupancy: occ,
        measure: measureOf(h),
        contextWindow: 1_048_576,
        compactPercent: 40,
        density: DEFAULT_DENSITY,
      })
      if (out.status !== 'compacted' || !out.summarized) throw new Error(JSON.stringify(out))
      // 1M 窗口保留了完整 summaryRoom（16,384）而不是被 3,000 钳制，旧摘要得以原样保留，只追加新段。
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('本次只为以下执行记录写新的一段')
      expect(budgets[0]!).toBeGreaterThan(3_000)
      expect(out.manifest.summaries).toHaveLength(3)
      expect(out.manifest.contextAfter!.total).toBeLessThanOrEqual(COMPACTION_TARGET_TOKENS)
    } finally {
      store.close()
    }
  })
})

/**
 * 定向保留：压后空转中的重读多数是本会话写过的文件与反复读取的文件。收纳时在压后目标以内优先保留
 * 它们最近一次读取的正文，不按硬顶填充；分段顺序读完的大文件不算重复读取。
 */
describe('定向保留', () => {
  function step(
    store: Store,
    runId: string,
    seq: number,
    name: string,
    args: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    const s = appendStep(store, {
      runId: runId as never,
      seq,
      kind: 'tool_action',
      toolName: name,
      toolCallId: `c_${seq}`,
      providerBatchId: `bt_${seq}`,
      callIndex: 0,
      status: 'running',
    })
    settleToolStep(store, s.id, 'success', {
      kind: 'tool_result',
      args,
      outcome: { status: 'success', executed: true, message: `${name} ${String(args.path)}`, data },
    } as never)
  }

  test('本会话写过的文件与重复读取的文件优先逐字保留，分段顺序读取不作为候选，压后不超过 10 万', async () => {
    const { store, ws, conv, ids } = fresh(2)
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: ids[0]!,
      messageIdUpperBound: ids[0]!,
      contextSnapshot: [],
    })
    const lines = (text: string, startLine: number, endLine: number) => ({
      content: text,
      startLine,
      endLine,
      totalLines: 400,
    })
    step(store, run.id, 1, 'edit_file', { path: 'src/app.ts' }, {})
    step(store, run.id, 2, 'read_file', { path: 'src/app.ts' }, lines('W'.repeat(8_000), 1, 200))
    step(store, run.id, 3, 'read_file', { path: 'skill.md' }, lines('R'.repeat(8_000), 1, 200))
    step(store, run.id, 4, 'read_file', { path: 'skill.md' }, lines('R'.repeat(8_000), 1, 200))
    step(store, run.id, 5, 'read_file', { path: 'seq.md' }, lines('S'.repeat(8_000), 1, 200))
    step(store, run.id, 6, 'read_file', { path: 'seq.md' }, lines('S'.repeat(8_000), 201, 400))
    // 搜索并列候选也是成功回执，但不含正文，不能覆盖之前真正交付的工作集原文。
    step(
      store,
      run.id,
      7,
      'read_file',
      { path: 'skill.md' },
      { preview: true, matches: ['1:标题', '42:标题'], total: 2 },
    )
    addToolWaves(store, run.id, 20, 60_000, 8)

    const h = await history(store, conv.id)
    const total = estimateMessages(h, DEFAULT_DENSITY)
    expect(total).toBeGreaterThan(COMPACTION_TARGET_TOKENS * 1.5)
    const p = port(store, conv.id)
    const outcome = await p.run({
      trigger: 'automatic',
      model: 'm',
      latestUnitSeen: true,
      occupancy: total,
      estimatedOccupancy: total,
      measure: measureOf(h),
      contextWindow: 1_000_000,
      compactPercent: 10,
      density: DEFAULT_DENSITY,
    })
    expect(outcome).toMatchObject({ status: 'compacted', summarized: false })
    const frozen = port(store, conv.id)
      .project(h)
      .filter((m) => m._group === 'summary' && String(m.content).startsWith('已完成（步骤记录）'))
    expect(frozen).toHaveLength(1)
    expect(String(frozen[0]!.content)).toContain('run_command npm test')
    expect(String(frozen[0]!.content)).toContain(`[action:${run.id}:`)
    expect(
      port(store, conv.id)
        .project([...h, { role: 'assistant', content: '普通续接' }])
        .slice(0, -1),
    ).toEqual(p.project(h))
    const manifest = getConversation(store, conv.id)!.compactionManifest as {
      keptCalls?: string[]
    }
    const kept = manifest.keptCalls ?? []
    // 写过的文件先于重复读取的文件；同一文件只保留最近一次读取。
    expect(kept.slice(0, 2)).toEqual(['c_2', 'c_4'])
    // 分段顺序读取不是候选：只在余量内按时间由近及远补回，排在更新的结果之后。
    const newest = kept.findIndex((id) => id.startsWith('call_'))
    expect(newest).toBeGreaterThan(1)
    for (const id of ['c_3', 'c_5', 'c_6']) {
      if (kept.includes(id)) expect(kept.indexOf(id)).toBeGreaterThan(newest)
    }

    const projected = p.project(h)
    const body = (id: string) =>
      String(projected.find((m) => m.role === 'tool' && m.toolCallId === id)?.content ?? '')
    expect(body('c_2')).toContain('W'.repeat(1_000))
    expect(body('c_4')).toContain('R'.repeat(1_000))
    // 只在目标以内选取，不向硬顶填充。
    expect(estimateMessages(projected, DEFAULT_DENSITY)).toBeLessThanOrEqual(
      COMPACTION_TARGET_TOKENS,
    )
    store.close()
  })
})
