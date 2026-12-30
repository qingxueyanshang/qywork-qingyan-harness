/**
 * 账本读写的回归测试。覆盖范围：`repos/` 下的 `workspaces.ts`、`conversations.ts`、`messages.ts`、
 * `runs.ts`、`steps.ts` 与 `provider-requests.ts`。`file-reads.ts` 与启动时回收由 `recovery.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { resolve, sep } from 'node:path'
import type { FileChange, MessageId } from '@qywork/core'
import { Store } from './db.ts'
import {
  archiveConversation,
  createConversation,
  deleteConversation,
  getConversation,
  listChildConversations,
  listConversations,
  setConversationTitle,
} from './repos/conversations.ts'
import {
  appendMessage,
  listConversationChangesPage,
  listConversationHistoryPage,
  listMessages,
} from './repos/messages.ts'
import {
  latestAnchoredProviderRequest,
  latestMediaRecovery,
  latestSentProviderRequest,
  listProviderRequests,
  markProviderRequestContent,
  markProviderRequestFirstEvent,
  markProviderRequestHeaders,
  markProviderRequestSent,
  openProviderRequest,
  providerFinishRates,
  settleProviderRequest,
} from './repos/provider-requests.ts'
import {
  createRun,
  findRunByClientRequest,
  finishRun,
  getRun,
  listRunContextSnapshots,
  updateRunUsage,
} from './repos/runs.ts'
import {
  appendStep,
  appendStepFileChanges,
  conversationRejectsImages,
  failThinkingSteps,
  interruptRunningNodes,
  listSteps,
  markImagesUndelivered,
  recordCompactionStep,
  setStepNodeState,
  settleRunningSteps,
  settleToolStep,
} from './repos/steps.ts'
import {
  getWorkspaceByPath,
  listWorkspaces,
  upsertWorkspace,
  workspaceOf,
} from './repos/workspaces.ts'
import { recordUsage, usageTotals } from './usage.ts'

function fresh() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  return { store, ws }
}

/** 等待 `Date.now()` 越过 `at`：存储层以 `Date.now()` 取时刻，同一毫秒内的两次写入无法区分先后。 */
async function clockPast(at: number): Promise<void> {
  while (Date.now() <= at) await Bun.sleep(1)
}

/**
 * 原始失败形状：JSON 列损坏时 `readJson` 静默返回默认值，附件显示为空，且没有任何记录指向损坏的位置。
 */
test('JSON 列损坏时读取抛出带列名的错误，NULL 仍取默认值', () => {
  const { store, ws } = fresh()
  try {
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    appendMessage(store, { conversationId: cv.id, role: 'user', content: '问' })
    store.db.query('UPDATE messages SET attachments = NULL WHERE conversation_id = ?').run(cv.id)
    expect(listMessages(store, cv.id)[0]?.attachments).toEqual([])
    store.db
      .query('UPDATE messages SET attachments = ? WHERE conversation_id = ?')
      .run('[{"name":', cv.id)
    expect(() => listMessages(store, cv.id)).toThrow('JSON 列 messages.attachments 无法解析')
  } finally {
    store.close()
  }
})

test('压缩进度在空会话中也可恢复，中断收尾保留压缩类型', () => {
  const { store, ws } = fresh()
  try {
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'compact',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    recordCompactionStep(store, run.id, 1, {
      kind: 'compaction',
      phase: 'started',
      stage: 'summarizing',
      manifestRevision: 0,
      compactedMessages: 0,
    })
    expect(
      listConversationHistoryPage(store, cv.id, { limit: 10 }).steps[0]?.payload,
    ).toMatchObject({ phase: 'started', stage: 'summarizing' })
    settleRunningSteps(store, run.id)
    expect(listSteps(store, run.id)[0]).toMatchObject({
      kind: 'compaction',
      status: 'failure',
      payload: { kind: 'compaction', phase: 'failed', reasonCode: 'aborted' },
    })
  } finally {
    store.close()
  }
})

test('历史页带上早于本页的全部用户输入：含运行中途追加的输入与各自的第一段回复，不含回执与执行事实', () => {
  const { store, ws } = fresh()
  try {
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const first = appendMessage(store, { conversationId: cv.id, role: 'user', content: '第一问' })
    appendMessage(store, {
      conversationId: cv.id,
      role: 'user',
      content: '子任务回执',
      origin: 'subagent',
    })
    const second = appendMessage(store, {
      conversationId: cv.id,
      role: 'user',
      content: '',
      attachments: [{ path: '/tmp/ws/a.png', name: 'a.png' }] as never,
    })
    const third = appendMessage(store, { conversationId: cv.id, role: 'user', content: '第三问' })
    appendMessage(store, { conversationId: cv.id, role: 'user', content: '第四问' })
    // 第一问的 run 中途追加一条用户输入，另有一条回执与一条执行事实。
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'turns',
      userMessageId: first.id,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    appendStep(store, { runId: run.id, seq: 0, kind: 'text', content: '第一段回复' })
    const injected = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'user',
      content: '中途追加',
      payload: { kind: 'user' },
    })
    appendStep(store, {
      runId: run.id,
      seq: 2,
      kind: 'user',
      content: '回执',
      payload: { kind: 'user', origin: 'subagent' },
    })
    appendStep(store, {
      runId: run.id,
      seq: 3,
      kind: 'user',
      content: '执行事实',
      payload: { kind: 'user', notice: true },
    })
    appendStep(store, { runId: run.id, seq: 4, kind: 'text', content: '追加后的回复' })
    appendStep(store, { runId: run.id, seq: 5, kind: 'text', content: '后续回复' })

    const latest = listConversationHistoryPage(store, cv.id, { limit: 1 })
    expect(latest.earlierTurns).toEqual([
      { id: first.id, text: '第一问', reply: '第一段回复' },
      { id: injected.id, text: '中途追加', reply: '追加后的回复' },
      { id: second.id, text: 'a.png', reply: '' },
      { id: third.id, text: '第三问', reply: '' },
    ])
    const older = listConversationHistoryPage(store, cv.id, { limit: 2, before: third.id })
    expect(older.earlierTurns).toEqual([
      { id: first.id, text: '第一问', reply: '第一段回复' },
      { id: injected.id, text: '中途追加', reply: '追加后的回复' },
    ])
    expect(listConversationHistoryPage(store, cv.id, { limit: 10 }).earlierTurns).toEqual([])
  } finally {
    store.close()
  }
})

test('手动压缩随历史分页恢复，每条记录只属于一页', () => {
  const { store, ws } = fresh()
  try {
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const messages = [100, 200, 300].map((at) => {
      const message = appendMessage(store, {
        conversationId: cv.id,
        role: 'user',
        content: `${at}`,
      })
      store.db.query('UPDATE messages SET created_at = ? WHERE id = ?').run(at, message.id)
      return message
    })
    const runs = [50, 150, 250, 350].map((at) => {
      const run = createRun(store, {
        conversationId: cv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `${at}`,
        userMessageId: null,
        messageIdUpperBound: null,
        contextSnapshot: [],
      })
      store.db.query('UPDATE runs SET created_at = ? WHERE id = ?').run(at, run.id)
      recordCompactionStep(store, run.id, 1, {
        kind: 'compaction',
        phase: 'done',
        manifestRevision: 1,
        compactedMessages: 1,
      })
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
      return run
    })
    const latest = listConversationHistoryPage(store, cv.id, { limit: 1 })
    const middle = listConversationHistoryPage(store, cv.id, { limit: 1, before: messages[2]!.id })
    const oldest = listConversationHistoryPage(store, cv.id, { limit: 1, before: messages[1]!.id })
    expect(latest.runs.map((r) => r.id)).toEqual([runs[3]!.id])
    expect(middle.runs.map((r) => r.id)).toEqual([runs[2]!.id])
    expect(oldest.runs.map((r) => r.id)).toEqual([runs[0]!.id, runs[1]!.id])
  } finally {
    store.close()
  }
})

describe('逐请求传输证据', () => {
  test('路由、体积、响应头、首事件、首内容与终态逐项写入账本', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'relay', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'transport-evidence',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const request = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 0,
      retryIndex: 0,
      providerName: 'relay',
      providerKind: 'openai_responses',
      model: 'm',
      measuredInputTokens: 123,
      sentCategories: {} as never,
      omittedCategories: {} as never,
      payloadHash: 'h',
      requestBytes: 4096,
    })
    markProviderRequestSent(store, request.id)
    markProviderRequestHeaders(store, request.id, 1_700_000_000_000)
    // 观察时刻由调用方提供，重复写入时保留第一次：后写入的值不是响应头的到达时刻。
    markProviderRequestHeaders(store, request.id, 1_700_000_009_000)
    markProviderRequestFirstEvent(store, request.id)
    // 每一段内容都写入一次：首值保留在 first_content_at，末值覆盖 last_content_at。
    markProviderRequestContent(store, request.id, 1_700_000_010_000)
    markProviderRequestContent(store, request.id, 1_700_000_012_000)
    settleProviderRequest(store, request.id, 'received', null, null, 'completed')

    const found = listProviderRequests(store, run.id)[0]!
    expect(found).toMatchObject({
      providerName: 'relay',
      providerKind: 'openai_responses',
      requestBytes: 4096,
      status: 'received',
      finishReason: 'completed',
    })
    expect(found.sentAt).toBeNumber()
    expect(found.headersAt).toBe(1_700_000_000_000)
    expect(found.firstEventAt).toBeNumber()
    expect(found.firstContentAt).toBe(1_700_000_010_000)
    expect(found.lastContentAt).toBe(1_700_000_012_000)
    expect(found.completedAt).toBeNumber()
    store.close()
  })

  /**
   * 回归用例：同一毫秒创建的多个会话，updated_at 全部相等。
   * 只按 updated_at DESC 排序时 SQLite 回退为插入顺序，列表顺序完全相反；
   * 已在种子数据上实测。
   */
  test('updated_at 并列时仍按创建倒序', () => {
    const { store, ws } = fresh()
    const titles = ['第一个', '第二个', '第三个', '第四个']
    for (const title of titles) {
      createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm', title })
    }
    const listed = listConversations(store, ws.id).map((c) => c.title)
    expect(listed).toEqual([...titles].reverse())
    store.close()
  })

  test('机器会话不进入列表', () => {
    const { store, ws } = fresh()
    createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm', title: '用户的' })
    createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      title: '子代理的',
      source: 'temp',
    })
    expect(listConversations(store, ws.id).map((c) => c.title)).toEqual(['用户的'])
    store.close()
  })
})

describe('run 幂等', () => {
  test('同一 clientRequestId 只对应一个 run', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const key = 'req-1'
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: key,
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    expect(findRunByClientRequest(store, conv.id, key)?.id).toBe(run.id)
    // 重复创建必须被唯一索引拒绝，而不是静默创建第二个 run。
    expect(() =>
      createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: key,
        userMessageId: null,
        messageIdUpperBound: null,
        contextSnapshot: [],
      }),
    ).toThrow()
    store.close()
  })
})

describe('run 上下文快照', () => {
  test('内部快照原样写入账本，公开的 Run 不出现第二份可编辑状态', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const user = appendMessage(store, { conversationId: conv.id, role: 'user', content: '继续' })
    const segments = [
      { content: '工作区：C:/ws', group: 'workspaceState' as const },
      { content: '## 记忆索引\n- cache-rule', group: 'memory' as const },
    ]
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'snapshot',
      userMessageId: user.id,
      messageIdUpperBound: user.id,
      contextSnapshot: segments,
    })

    expect(listRunContextSnapshots(store, conv.id)).toEqual([
      { runId: run.id, userMessageId: user.id, segments },
    ])
    expect(Object.hasOwn(getRun(store, run.id) as object, 'contextSnapshot')).toBe(false)
    store.close()
  })
})

/** 界面按「接口 × 模型」取得模型名称：轮次只保存模型时只能按 id 推测接口。 */
test('轮次保存所用的接口，读取时与模型成对返回', () => {
  const { store, ws } = fresh()
  try {
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'qywork', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'qywork',
      model: 'vid-x1',
      clientRequestId: 'provider',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    expect(getRun(store, run.id)).toMatchObject({ provider: 'qywork', model: 'vid-x1' })
  } finally {
    store.close()
  }
})

describe('消息来源', () => {
  /**
   * 回执与用户本人的消息都以 user 角色写入账本，只能依靠该列区分。读取时丢失该列，
   * 界面会把回执渲染为用户气泡，账本会把回执计为用户的发言。
   */
  test('带来源写入时读取到原值，不带来源时读取到 null', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const mine = appendMessage(store, { conversationId: conv.id, role: 'user', content: '开工' })
    const sub = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '[子 agent 回执] 已返回',
      origin: 'subagent',
    })
    const flow = appendMessage(store, {
      conversationId: conv.id,
      role: 'user',
      content: '[检查点回执] 上游已齐',
      origin: 'workflow',
    })

    expect([mine.origin, sub.origin, flow.origin]).toEqual([null, 'subagent', 'workflow'])
    expect(listMessages(store, conv.id).map((m) => m.origin)).toEqual([
      null,
      'subagent',
      'workflow',
    ])
    expect(
      listConversationHistoryPage(store, conv.id, { limit: 10 }).messages.map((m) => m.origin),
    ).toEqual([null, 'subagent', 'workflow'])
    store.close()
  })

  test('列上有约束：来源只接受这两个值', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    expect(() =>
      store.db
        .query(
          'INSERT INTO messages (id, conversation_id, role, content, origin, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run('ms_bad', conv.id, 'user', '正文', 'human', 0),
    ).toThrow()
    store.close()
  })
})

describe('消息高水位', () => {
  /**
   * run 创建后、取得执行锁前，用户可能又发送了消息。这些消息不属于本 run 的历史，
   * 放入历史会使模型取得在本 run 之后发送的消息。
   */
  test('upperBound 之后的消息不进入历史', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const m1 = appendMessage(store, { conversationId: conv.id, role: 'user', content: '第一条' })
    const m2 = appendMessage(store, { conversationId: conv.id, role: 'user', content: '第二条' })
    appendMessage(store, { conversationId: conv.id, role: 'user', content: '排队期间发的' })

    const scoped = listMessages(store, conv.id, m2.id).map((m) => m.content)
    expect(scoped).toEqual(['第一条', '第二条'])
    expect(listMessages(store, conv.id, m1.id).map((m) => m.content)).toEqual(['第一条'])
    store.close()
  })
})

describe('会话历史分页', () => {
  test('步骤密集的轮次收缩分页，超出预算的单轮仍完整保留且逐页无遗漏', () => {
    const { store, ws } = fresh()
    try {
      const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
      const expected: string[] = []
      for (const [index, count] of [10, 250, 110, 110].entries()) {
        const user = appendMessage(store, {
          conversationId: conv.id,
          role: 'user',
          content: `轮次 ${index}`,
        })
        const run = createRun(store, {
          conversationId: conv.id,
          workspaceId: ws.id,
          provider: 'p',
          model: 'm',
          clientRequestId: `dense-${index}`,
          userMessageId: user.id,
          messageIdUpperBound: user.id,
          contextSnapshot: [],
        })
        for (let seq = 1; seq <= count; seq++) {
          expected.push(
            appendStep(store, { runId: run.id, seq, kind: 'text', content: `${index}:${seq}` }).id,
          )
        }
      }
      const seen: string[] = []
      const sizes: number[] = []
      let before: MessageId | null = null
      do {
        const page = listConversationHistoryPage(store, conv.id, { limit: 10, before })
        sizes.push(page.steps.length)
        seen.unshift(...page.steps.map((step) => step.id))
        before = page.nextCursor
      } while (before)
      expect(sizes).toEqual([110, 110, 250, 10])
      expect(seen).toEqual(expected)
    } finally {
      store.close()
    }
  })

  test('按完整用户轮次分页并批量返回 run/step，页间不重复不遗漏', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const users: MessageId[] = []
    for (let i = 1; i <= 5; i++) {
      const user = appendMessage(store, {
        conversationId: conv.id,
        role: 'user',
        content: `用户 ${i}`,
      })
      users.push(user.id)
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `page-${i}`,
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
      })
      appendStep(store, { runId: run.id, seq: 1, kind: 'text', content: `回答 ${i}` })
      if (i === 1) {
        appendStep(store, {
          runId: run.id,
          seq: 2,
          kind: 'tool_action',
          toolName: 'write_todos',
          status: 'success',
          payload: {
            kind: 'tool_result',
            args: { todos: [{ content: '跨页待办', status: 'pending' }] },
          } as never,
        })
      }
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
    }

    const newest = listConversationHistoryPage(store, conv.id, { limit: 2 })
    expect(newest.messages.map((m) => m.content)).toEqual(['用户 4', '用户 5'])
    expect(newest.runs).toHaveLength(2)
    expect(newest.steps.map((s) => s.content)).toEqual(['回答 4', '回答 5'])
    expect(newest.todos.map((t) => t.content)).toEqual(['跨页待办'])
    expect(newest.nextCursor).toBe(users[3]!)

    const older = listConversationHistoryPage(store, conv.id, {
      limit: 2,
      before: newest.nextCursor,
    })
    expect(older.messages.map((m) => m.content)).toEqual(['用户 2', '用户 3'])
    expect(older.runs).toHaveLength(2)
    expect(older.steps.map((s) => s.content)).toEqual(['回答 2', '回答 3'])
    expect(older.nextCursor).toBe(users[1]!)

    const oldest = listConversationHistoryPage(store, conv.id, {
      limit: 2,
      before: older.nextCursor,
    })
    expect(oldest.messages.map((m) => m.content)).toEqual(['用户 1'])
    expect(oldest.steps.map((s) => s.content)).toEqual(['回答 1', null])
    expect(oldest.nextCursor).toBeNull()
    store.close()
  })
})

describe('历史页返回被引用的工作流前缀', () => {
  test('跨页补齐首次派发与中间修订，排除未引用的图、当前页与后续页', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const round = (content: string) => {
      const user = appendMessage(store, { conversationId: conv.id, role: 'user', content })
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `wf-${content}`,
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
      })
      return run
    }
    const first = round('派')
    const start = appendStep(store, {
      runId: first.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { goal: '目标', nodes: [{ id: 'a', kind: 'temp', name: 'a', task: '做' }] },
        outcome: { status: 'success', executed: true, message: '到检查点' },
      },
    })
    finishRun(store, first.id, { status: 'done', stopReason: 'completed' })
    const middle = round('修订')
    const revision = appendStep(store, {
      runId: middle.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { workflowId: start.id, checkpointId: 'cp', decision: 'revise', note: '修改' },
        outcome: { status: 'success', executed: true, message: '已派发' },
        nodes: { a: { phase: 'done', label: 'a', durationMs: 1500 } },
      },
    })
    appendStep(store, {
      runId: middle.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'workflow',
      payload: { kind: 'tool_call', args: { goal: '其他工作流' } },
    })
    finishRun(store, middle.id, { status: 'done', stopReason: 'completed' })
    const second = round('批准')
    appendStep(store, {
      runId: second.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { workflowId: start.id, checkpointId: 'cp', decision: 'approve', note: '好' },
        outcome: { status: 'success', executed: true, message: '完成' },
      },
    })
    finishRun(store, second.id, { status: 'done', stopReason: 'completed' })

    const latest = listConversationHistoryPage(store, conv.id, { limit: 1 })
    expect(latest.steps.map((step) => step.runId)).toEqual([second.id])
    expect(latest.workflowStarts.map((step) => step.id)).toEqual([start.id, revision.id])
    expect(latest.workflowStarts[1]?.payload).toMatchObject({
      nodes: { a: { phase: 'done', durationMs: 1500 } },
    })
    const prior = listConversationHistoryPage(store, conv.id, {
      limit: 1,
      before: latest.nextCursor,
    })
    expect(prior.workflowStarts.map((step) => step.id)).toEqual([start.id])
    expect(listConversationHistoryPage(store, conv.id, { limit: 3 }).workflowStarts).toEqual([])
    store.close()
  })
})

describe('工具 step 原地更新', () => {
  test('一次调用只有一行，从 running 更新到终态', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'r',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_file',
      toolCallId: 'c1',
      status: 'running',
      payload: { kind: 'tool_call', args: { path: 'a.ts' } },
    })

    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: { path: 'a.ts' },
      outcome: { status: 'success', executed: true, message: 'ok' },
    })

    const steps = listSteps(store, run.id)
    expect(steps).toHaveLength(1)
    expect(steps[0]?.status).toBe('success')
    expect(steps[0]?.payload?.kind).toBe('tool_result')
    store.close()
  })

  test('子会话入口随原行进入终态，不依赖从 outcome 读取', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'child-entry',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: 'c1',
      providerBatchId: 'bt1',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    setStepNodeState(store, step.id, 'child', {
      phase: 'working',
      label: '子',
      subagentId: 'cv_child' as never,
    })

    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: {},
      outcome: { status: 'success', executed: true, message: 'ok' },
    })

    expect(listSteps(store, run.id)[0]?.payload).toMatchObject({
      kind: 'tool_result',
      nodes: { child: { phase: 'working', label: '子', subagentId: 'cv_child' } },
    })
    store.close()
  })

  /**
   * 原始失败形状：执行完毕时界面上显示耗时（`tool.finished` 事件携带该值），
   * 刷新之后消失：该值从未写入账本，只存在于连接期间。
   */
  test('耗时随终态写入账本，可以读取', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'r',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'subagent',
      toolCallId: 'c1',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    // 创建行时尚未执行，该字段必须为空。
    expect(listSteps(store, run.id)[0]?.durationMs).toBeNull()

    settleToolStep(
      store,
      step.id,
      'success',
      {
        kind: 'tool_result',
        args: {},
        outcome: { status: 'success', executed: true, message: 'ok' },
      },
      8712,
    )

    expect(listSteps(store, run.id)[0]?.durationMs).toBe(8712)
    store.close()
  })

  /** 不提供耗时的调用方仍然合法：写入 null，界面按「无值则不显示」处理。 */
  test('未提供耗时时写入 null，不编造数值', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'r',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'read_file',
      toolCallId: 'c1',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    settleToolStep(store, step.id, 'success', {
      kind: 'tool_result',
      args: {},
      outcome: { status: 'success', executed: true, message: 'ok' },
    })
    expect(listSteps(store, run.id)[0]?.durationMs).toBeNull()
    store.close()
  })
})

describe('run 结束', () => {
  test('stopReason 必须写入账本，不存在静默完成', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'r',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
    const found = findRunByClientRequest(store, conv.id, 'r')
    expect(found?.status).toBe('done')
    expect(found?.stopReason).toBe('completed')
    expect(found?.finishedAt).toBeGreaterThan(0)
    store.close()
  })

  test('cachedTokens 为 null 表示未回报，不被改写为 0', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'r',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const found = findRunByClientRequest(store, conv.id, 'r')
    expect(found?.usage.cachedTokens).toBeNull()
    expect(run.usage.cachedTokens).toBeNull()
    store.close()
  })
})

/*
 * 会话运行目录的权威。
 *
 * 所有解析都经由此处（服务进程不得自行持有一个 `workspaceRoot` 常量），因此它必须在
 * 同时存在多个项目时也返回正确结果，而不只是在只有一个项目时恰好正确。
 */
describe('会话所属项目', () => {
  test('两个项目并存时，各自的会话解析到各自的根目录', () => {
    const store = new Store({ path: ':memory:' })
    const a = upsertWorkspace(store, '/tmp/a', 'a')
    const b = upsertWorkspace(store, '/tmp/b', 'b')
    const ca = createConversation(store, { workspaceId: a.id, provider: 'p', model: 'm' })
    const cb = createConversation(store, { workspaceId: b.id, provider: 'p', model: 'm' })

    expect(workspaceOf(store, ca.id)?.rootPath).toBe(a.rootPath)
    expect(workspaceOf(store, cb.id)?.rootPath).toBe(b.rootPath)
    expect(a.rootPath).not.toBe(b.rootPath)
    store.close()
  })

  /* 未查到时必须返回 null，使调用方停止。回退到某个默认根目录等于用 A 项目的
     会话在 B 项目的目录中运行命令，而工具的路径约束正是以该根目录为边界。 */
  test('会话不存在时返回 null，不回退到任何项目', () => {
    const store = new Store({ path: ':memory:' })
    upsertWorkspace(store, '/tmp/a', 'a')
    expect(workspaceOf(store, 'cv_nope' as never)).toBeNull()
    store.close()
  })
})

/*
 * `root_path` 是 UNIQUE，但按字符串比较：同一目录的两种写法各自创建一行时，
 * 同一目录下的会话会分散在两个项目中，侧栏出现两个同名项目。
 */
describe('工作区根路径归一', () => {
  test('同一目录的两种写法只产生一行，第二次是更新而非新建', () => {
    const store = new Store({ path: ':memory:' })
    const root = resolve('/ws/demo')
    // 分隔符改为 `/` 并追加末尾分隔符：Windows 上两处都需归一，POSIX 上只需归一末尾分隔符。
    const unnormalized = `${root.replaceAll(sep, '/')}/`
    const first = upsertWorkspace(store, unnormalized, '未归一')
    const second = upsertWorkspace(store, root, '已归一')

    expect(second.id).toBe(first.id)
    expect(second.rootPath).toBe(root)
    expect(listWorkspaces(store).length).toBe(1)
    expect(getWorkspaceByPath(store, unnormalized)?.id).toBe(first.id)
    expect(getWorkspaceByPath(store, root)?.id).toBe(first.id)
    store.close()
  })
})

/*
 * 「最近修改」列的计算口径。
 *
 * 它是侧栏中会话行显示的时间，也是 `listConversations` 的排序键：写错时不会报错，
 * 只会静默显示一个错误的时间（例如发送消息不更新该列时，显示的是会话创建时间）。
 */
describe('会话的最近修改时间', () => {
  test('发送一条消息即更新 updated_at', async () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    await clockPast(conv.updatedAt)
    appendMessage(store, { conversationId: conv.id, role: 'user', content: '在吗' })
    const after = getConversation(store, conv.id)
    expect(after?.updatedAt).toBeGreaterThan(conv.updatedAt)
    store.close()
  })

  /* 重命名不代表会话有新内容。更新该列会使列表重新排序，
     且该行显示的时间会与实际内容的更新时间不符。 */
  test('重命名不更新 updated_at', async () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    await clockPast(conv.updatedAt)
    const renamed = setConversationTitle(store, conv.id, '改过的名字')
    expect(renamed?.title).toBe('改过的名字')
    expect(renamed?.updatedAt).toBe(conv.updatedAt)
    store.close()
  })

  test('会话不存在时重命名返回 null，不静默成功', () => {
    const { store } = fresh()
    expect(setConversationTitle(store, 'cv_nope' as never, 'x')).toBeNull()
    store.close()
  })
})

/**
 * 派发任务创建的子会话属于父会话。删除父会话时子会话一并删除，否则库中留下无法打开的孤儿会话；
 * 账目不随之删除：`usage_ledger` 没有外键，按设计这些行的生命周期长于业务数据。
 */
describe('子会话归属', () => {
  test('删除父会话时子会话随之删除，账本行保留', () => {
    const { store, ws } = fresh()
    const parent = createConversation(store, {
      workspaceId: ws.id,
      provider: 'openai',
      model: 'm',
    })
    const child = createConversation(store, {
      workspaceId: ws.id,
      provider: 'openai',
      model: 'm',
      source: 'temp',
      sourceRef: 'build-glm',
      parentConversationId: parent.id,
    })
    expect(getConversation(store, child.id)?.parentConversationId).toBe(parent.id)
    expect(listChildConversations(store, parent.id).map((c) => c.id)).toEqual([child.id])
    recordUsage(store, {
      kind: 'run',
      conversationId: child.id,
      model: 'm',
      provider: 'openai',
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: null,
      reasoningTokens: 0,
      cost: 0.5,
    })

    expect(deleteConversation(store, parent.id)).toBe(true)
    expect(getConversation(store, child.id)).toBeNull()
    expect(usageTotals(store).entries).toBe(1)
    store.close()
  })
})

describe('归档与硬删除', () => {
  /* 归档只改变是否显示：列表中不再出现，按 id 仍能读取。 */
  test('归档之后不进入列表，但数据仍保留', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      title: '要归档的',
    })
    expect(archiveConversation(store, conv.id)).toBe(true)
    expect(listConversations(store, ws.id).map((c) => c.id)).not.toContain(conv.id)
    expect(getConversation(store, conv.id)?.title).toBe('要归档的')
    // 重复归档返回 false：调用方必须能区分「未修改任何行」与「成功」。
    expect(archiveConversation(store, conv.id)).toBe(false)
    store.close()
  })

  /*
   * 硬删除是真实删除。本用例锁定级联行为：消息与 run 随之一并删除。
   * 只断言 conversations 表少了一行时，一条失效的外键会使残留数据永久留在库中，
   * 而界面上完全无法察觉。
   */
  test('删除会话后，消息与 run 一并删除', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const msg = appendMessage(store, { conversationId: conv.id, role: 'user', content: '喂' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'req-del',
      userMessageId: msg.id,
      messageIdUpperBound: msg.id,
      contextSnapshot: [],
    })

    expect(deleteConversation(store, conv.id)).toBe(true)
    expect(getConversation(store, conv.id)).toBeNull()
    expect(listMessages(store, conv.id)).toEqual([])
    expect(getRun(store, run.id)).toBeNull()
    store.close()
  })

  test('删除不存在的会话返回 false，不抛出异常', () => {
    const { store } = fresh()
    expect(deleteConversation(store, 'cv_nope' as never)).toBe(false)
    store.close()
  })
})

describe('思考 step 写入失败终态', () => {
  /**
   * 用于轮内自动重发。锁定两点：只修改思考（同一批 id 中的工具行不得被一并修改），
   * 以及不删除内容（这些 step 已渲染给用户，删除会使它们从界面上消失）。
   */
  test('只把 thinking 标为失败，内容保留', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: `req_${cv.id}`,
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const think = appendStep(store, { runId: run.id, seq: 1, kind: 'thinking', content: '半截' })
    const tool = appendStep(store, { runId: run.id, seq: 2, kind: 'tool_action' })

    failThinkingSteps(store, [think.id, tool.id])

    const rows = listSteps(store, run.id)
    expect(rows[0]?.status).toBe('failure')
    expect(rows[0]?.content).toBe('半截')
    // 工具行的终态由 settleToolStep 负责，本函数不得修改。
    expect(rows[1]?.status).toBe('done')
    store.close()
  })

  test('空列表不执行语句', () => {
    const { store } = fresh()
    expect(() => failThinkingSteps(store, [])).not.toThrow()
    store.close()
  })
})

describe('接口拒绝图片的记录', () => {
  function conversationWithRuns() {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'relay', model: 'm' })
    const other = createConversation(store, { workspaceId: ws.id, provider: 'relay', model: 'm' })
    const newRun = (conversationId: typeof cv.id, key: string) =>
      createRun(store, {
        conversationId,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: key,
        userMessageId: null,
        messageIdUpperBound: null,
        contextSnapshot: [],
      })
    return { store, cv, other, newRun }
  }

  /** 未送达的图片可能来自上一个 run 的历史：按会话查找调用，其他会话的同名调用不受影响。 */
  test('标记同一会话中的工具结果，跳过没有结果的行与其他会话', () => {
    const { store, cv, other, newRun } = conversationWithRuns()
    const earlier = newRun(cv.id, 'r1')
    const current = newRun(cv.id, 'r2')
    const elsewhere = newRun(other.id, 'r3')
    const result = (runId: typeof earlier.id, seq: number, toolCallId: string) =>
      appendStep(store, {
        runId,
        seq,
        kind: 'tool_action',
        toolCallId,
        payload: {
          kind: 'tool_result',
          outcome: { status: 'success', executed: true, message: '读取 a.png' },
        },
      })
    const shot = result(earlier.id, 1, 'call_1')
    const running = appendStep(store, {
      runId: earlier.id,
      seq: 2,
      kind: 'tool_action',
      toolCallId: 'call_2',
      payload: { kind: 'tool_call', args: {} },
    })
    const foreign = result(elsewhere.id, 1, 'call_1')

    expect(markImagesUndelivered(store, current.id, ['call_1', 'call_2'])).toEqual([shot.id])
    const steps = listSteps(store, earlier.id)
    expect(steps.find((s) => s.id === shot.id)?.payload).toMatchObject({ imagesUndelivered: true })
    expect(steps.find((s) => s.id === running.id)?.payload).not.toHaveProperty('imagesUndelivered')
    expect(listSteps(store, elsewhere.id)[0]?.id).toBe(foreign.id)
    expect(listSteps(store, elsewhere.id)[0]?.payload).not.toHaveProperty('imagesUndelivered')
    expect(markImagesUndelivered(store, current.id, [])).toEqual([])
    store.close()
  })

  /** 记录按「接口名 × 模型」匹配：换用其他接口或模型后照常发送图片。 */
  test('只对同一会话中相同的接口与模型成立', () => {
    const { store, cv, other, newRun } = conversationWithRuns()
    const run = newRun(cv.id, 'r1')
    appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'user',
      content: '包含图片的请求被接口拒绝，接口返回 ECHO_MARKER_0412。',
      payload: { kind: 'user', notice: true, imagesRejected: { provider: 'relay', model: 'm' } },
    })
    const notice = listSteps(store, run.id)[0]!.content
    expect(notice).toContain('包含图片的请求被接口拒绝')
    expect(notice).not.toContain('ECHO_MARKER_0412')
    expect(conversationRejectsImages(store, cv.id, 'relay', 'm')).toBe(true)
    expect(conversationRejectsImages(store, cv.id, 'official', 'm')).toBe(false)
    expect(conversationRejectsImages(store, cv.id, 'relay', 'm2')).toBe(false)
    expect(conversationRejectsImages(store, other.id, 'relay', 'm')).toBe(false)
    store.close()
  })
})

describe('按模型统计的请求完成率', () => {
  /**
   * 用于判断该端点在本机是否稳定。分母是该时段内创建的全部账本行，
   * 分子只有 `received`：`uncertain` 表示连接未正常结束，正是需要统计的一类。
   */
  test('按状态计数，并报告出现最多的错误码', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: `req_${cv.id}`,
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const open = (turnIndex: number, model: string) =>
      openProviderRequest(store, {
        runId: run.id,
        turnIndex,
        retryIndex: 0,
        model,
        measuredInputTokens: 1,
        sentCategories: {} as never,
        omittedCategories: {} as never,
        payloadHash: 'h',
      })
    settleProviderRequest(store, open(0, 'ox').id, 'received', null)
    settleProviderRequest(store, open(1, 'ox').id, 'uncertain', null, 'network_error')
    settleProviderRequest(store, open(2, 'ox').id, 'uncertain', null, 'network_error')
    settleProviderRequest(store, open(3, 'glm').id, 'received', null)

    const rows = providerFinishRates(store, 0)
    const ox = rows.find((r) => r.model === 'ox')
    expect(ox).toMatchObject({ total: 3, received: 1, uncertain: 2, topErrorCode: 'network_error' })
    expect(rows.find((r) => r.model === 'glm')).toMatchObject({
      total: 1,
      received: 1,
      topErrorCode: null,
    })
    store.close()
  })

  test('窗口之外的行不计入', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: `req_${cv.id}`,
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    openProviderRequest(store, {
      runId: run.id,
      turnIndex: 0,
      retryIndex: 0,
      model: 'ox',
      measuredInputTokens: 1,
      sentCategories: {} as never,
      omittedCategories: {} as never,
      payloadHash: 'h',
    })
    expect(providerFinishRates(store, Date.now() + 60_000)).toHaveLength(0)
    store.close()
  })
})

describe('卡片返回后节点仍可写入终态', () => {
  /** 一张已写入终态的派发任务卡。一个节点失败并先行返回后，其余节点的终态仍写在该卡片上。 */
  function returnedCard() {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'returned-card',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'workflow',
      toolCallId: 'c1',
      providerBatchId: 'bt1',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    setStepNodeState(store, step.id, 'fast', { phase: 'failed', label: '快', error: '连不上' })
    setStepNodeState(store, step.id, 'slow', { phase: 'working', label: '慢' })
    settleToolStep(store, step.id, 'failure', {
      kind: 'tool_result',
      args: {},
      outcome: { status: 'failure', executed: true, message: '先交回' },
    })
    const nodes = () =>
      (
        listSteps(store, run.id)[0]?.payload as {
          nodes?: Record<string, { phase: string; error?: string }>
        }
      ).nodes
    return { store, run, step, nodes }
  }

  test('已返回的卡片上仍能写入节点', () => {
    const { store, run, step, nodes } = returnedCard()
    setStepNodeState(store, step.id, 'slow', { phase: 'done', label: '慢', durationMs: 9 })
    expect(nodes()?.slow?.phase).toBe('done')
    expect(listSteps(store, run.id)[0]?.status).toBe('failure')
    store.close()
  })

  /** 原始失败形状：节点先被写为中断，执行完毕后写入 done，卡片上的完成节点仍带着「调用中断」。 */
  test('写入节点状态整条替换，不保留上一状态的字段', () => {
    const { store, step, nodes } = returnedCard()
    setStepNodeState(store, step.id, 'fast', { phase: 'done', label: '快', durationMs: 3 })
    expect(nodes()?.fast).toMatchObject({ phase: 'done' })
    expect(nodes()?.fast?.error).toBeUndefined()
    store.close()
  })

  /**
   * run 结束时不修改节点：子 agent 的生命周期跟随会话，本轮结束时它仍在运行，
   * 回执数分钟后才到达。标为中断时，回执到达后节点上显示的是「中断」。
   */
  test('本轮结束不修改节点', () => {
    const { store, run, nodes } = returnedCard()
    settleRunningSteps(store, run.id)
    expect(nodes()?.slow).toMatchObject({ phase: 'working' })
    store.close()
  })

  /** 只在重启回收时扫描：进程中已无接收方处理回执，节点停留在「进行中」时该图无法继续。 */
  test('重启回收把未到达终态的节点标为中断，已到达的不变', () => {
    const { store, run, nodes } = returnedCard()
    const changed = interruptRunningNodes(store, run.id)
    expect(changed.map((row) => row.nodeId)).toEqual(['slow'])
    expect(nodes()?.slow).toMatchObject({ phase: 'interrupted', error: '调用中断' })
    expect(nodes()?.fast).toMatchObject({ phase: 'failed', error: '连不上' })
    expect(listSteps(store, run.id)[0]?.status).toBe('failure')
    store.close()
  })
})

/** 摘要请求发送的是摘要提示词，其输入量与会话占用无关，锚点与「最近发出」都不采用它。 */
describe('摘要请求与主请求分开统计', () => {
  test('锚点与最近发出只采用主请求', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'anchor-vs-summary',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const open = (turnIndex: number, purpose: 'turn' | 'summary', measured: number) =>
      openProviderRequest(store, {
        runId: run.id,
        turnIndex,
        retryIndex: 0,
        purpose,
        model: 'm',
        measuredInputTokens: measured,
        sentCategories: {} as never,
        omittedCategories: {} as never,
        payloadHash: `h${turnIndex}`,
        requestBytes: 4096,
      })
    const main = open(0, 'turn', 100)
    markProviderRequestSent(store, main.id)
    settleProviderRequest(
      store,
      main.id,
      'received',
      { inputTokens: 90, outputTokens: 5, cachedTokens: null, cacheWriteTokens: null },
      null,
      '',
      null,
      true,
    )
    const summary = open(1, 'summary', 9000)
    markProviderRequestSent(store, summary.id)
    settleProviderRequest(store, summary.id, 'received', {
      inputTokens: 9000,
      outputTokens: 300,
      cachedTokens: null,
      cacheWriteTokens: null,
    })

    expect(listProviderRequests(store, run.id).map((r) => r.purpose)).toEqual(['turn', 'summary'])
    expect(latestSentProviderRequest(store, cv.id)?.id).toBe(main.id)
    expect(latestAnchoredProviderRequest(store, cv.id)?.id).toBe(main.id)
    store.close()
  })

  test('媒体级别仅沿用同一路线最后被接受的主请求，换线后切回也不恢复', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const run = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'media',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const route = {
      providerName: 'p',
      providerKind: 'openai_responses' as const,
      model: 'm',
      endpoint: 'https://api.example.com',
    }
    const thumb = { level: 'thumbnail' as const, budget: 1024 }
    const send = (
      turnIndex: number,
      status: 'received' | 'rejected' | 'uncertain',
      purpose: 'turn' | 'summary',
      model = 'm',
    ) => {
      const row = openProviderRequest(store, {
        ...route,
        model,
        runId: run.id,
        turnIndex,
        retryIndex: 0,
        purpose,
        measuredInputTokens: 100,
        sentCategories: {} as never,
        omittedCategories: {} as never,
        payloadHash: `h${turnIndex}`,
        configuration: {
          contextWindow: 100_000,
          modelMaxOutputTokens: null,
          maxOutputTokens: null,
          effort: null,
          toolCount: 0,
          messageCount: 2,
          endpoint: route.endpoint,
          ...(purpose === 'turn'
            ? { mediaRecovery: turnIndex === 0 ? { level: 'recompress' as const } : thumb }
            : {}),
        },
      })
      markProviderRequestSent(store, row.id)
      settleProviderRequest(store, row.id, status, null)
    }
    send(0, 'received', 'turn')
    send(1, 'rejected', 'turn')
    send(2, 'uncertain', 'turn')
    send(3, 'received', 'summary')
    expect(latestMediaRecovery(store, cv.id, route)).toEqual({ level: 'recompress' })
    send(4, 'received', 'turn')
    expect(latestMediaRecovery(store, cv.id, route)).toEqual(thumb)
    for (const change of [
      { providerName: 'q' },
      { providerKind: 'openai_chat_completions' as const },
      { model: 'other' },
      { endpoint: 'https://other.example.com' },
    ]) {
      expect(latestMediaRecovery(store, cv.id, { ...route, ...change })).toBeUndefined()
    }
    send(5, 'rejected', 'turn', 'other')
    expect(latestMediaRecovery(store, cv.id, route)).toBeUndefined()
    store.close()
  })

  test('连续创建的轮次各自持有独立用量明细数组，不互相污染', () => {
    const { store, ws } = fresh()
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const first = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'isolated-1',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    first.usage.turns.push({
      turnIndex: 0,
      input: 100,
      output: 20,
      cached: 0,
      cacheWrite: 0,
      reasoning: 0,
      source: 'provider',
      usageStatus: 'ok',
      costUsd: 0.01,
      at: 1,
    })
    updateRunUsage(store, first.id, first.usage)
    finishRun(store, first.id, { status: 'done', stopReason: 'completed' })

    const second = createRun(store, {
      conversationId: cv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'isolated-2',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    expect(second.usage.turns).toEqual([])
    updateRunUsage(store, second.id, second.usage)
    expect(getRun(store, second.id)?.usage.turns).toEqual([])
    store.close()
  })
})

describe('变更页按写入过文件的轮次分页', () => {
  test('跳过未写入文件的轮；合计覆盖整个会话；游标与历史页相同', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    let seq = 0
    const round = (
      conversationId: typeof conv.id,
      content: string,
      fill: (runId: string) => void,
    ) => {
      const user = appendMessage(store, { conversationId, role: 'user', content })
      const run = createRun(store, {
        conversationId,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: 'changes-' + String(++seq),
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
      })
      fill(run.id)
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
      return user.id
    }
    const write = (
      runId: string,
      stepSeq: number,
      path: string,
      additions: number,
      deletions: number,
      changeType: FileChange['changeType'] = 'modified',
    ) =>
      appendStep(store, {
        runId: runId as never,
        seq: stepSeq,
        kind: 'tool_action',
        toolName: 'edit_file',
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: { path },
          outcome: {
            status: 'success',
            executed: true,
            message: '',
            fileChanges: [{ path, changeType, additions, deletions }],
          },
        },
      })

    round(conv.id, '改 a', (runId) => {
      write(runId, 1, 'a.ts', 3, 1)
    })
    round(conv.id, '只看看', (runId) => {
      appendStep(store, {
        runId: runId as never,
        seq: 1,
        kind: 'tool_action',
        toolName: 'read_file',
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: { path: 'a.ts' },
          outcome: { status: 'success', executed: true, message: '' },
        },
      })
    })
    const t3 = round(conv.id, '再改', (runId) => {
      write(runId, 1, 'a.ts', 2, 0)
      write(runId, 2, 'b.ts', 0, 0, 'deleted')
      // 写入失败的调用没有 fileChanges，不计入。
      appendStep(store, {
        runId: runId as never,
        seq: 3,
        kind: 'tool_action',
        toolName: 'write_file',
        status: 'failure',
        payload: {
          kind: 'tool_result',
          args: { path: 'c.ts' },
          outcome: { status: 'failure', executed: true, message: 'EACCES' },
        },
      })
    })
    round(other.id, '别的会话', (runId) => {
      write(runId, 1, 'z.ts', 9, 9)
    })

    const first = listConversationChangesPage(store, conv.id, { limit: 1 })
    expect(first.turns.map((t) => t.text)).toEqual(['再改'])
    expect(first.turns[0]?.origin).toBeNull()
    expect(first.turns[0]?.steps.map((s) => s.fileChanges[0]?.path)).toEqual(['a.ts', 'b.ts'])
    expect(first.turns[0]?.steps.every((s) => s.via === null)).toBe(true)
    expect(first.totals).toEqual({ paths: ['a.ts', 'b.ts'], additions: 5, deletions: 1 })
    expect(first.nextCursor).toBe(t3)

    const rest = listConversationChangesPage(store, conv.id, {
      limit: 10,
      before: first.nextCursor,
    })
    expect(rest.turns.map((t) => t.text)).toEqual(['改 a'])
    expect(rest.turns[0]?.steps).toHaveLength(1)
    expect(rest.nextCursor).toBeNull()

    expect(listConversationChangesPage(store, other.id, { limit: 10 }).totals).toEqual({
      paths: ['z.ts'],
      additions: 9,
      deletions: 9,
    })
    store.close()
  })
})

describe('后台命令结束时追加文件改动', () => {
  test('追加到原 step；该 step 及其后同一会话已报告为新建或修改的路径不追加，删除照常追加', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    let seq = 0
    const runOf = (conversationId: typeof conv.id, content: string) => {
      const user = appendMessage(store, { conversationId, role: 'user', content })
      return createRun(store, {
        conversationId,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: `append-${++seq}`,
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
      }).id
    }
    const write = (runId: string, toolName: string, fileChanges: FileChange[]) =>
      appendStep(store, {
        runId: runId as never,
        seq: ++seq,
        kind: 'tool_action',
        toolName,
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: {},
          outcome: { status: 'success', executed: true, message: '', fileChanges },
        },
      })

    const first = runOf(conv.id, '后台构建')
    const origin = write(first, 'run_command', [{ path: 'dist.txt', changeType: 'created' }])
    write(first, 'write_file', [
      { path: 'a.ts', changeType: 'created', additions: 2, deletions: 0 },
    ])
    finishRun(store, first as never, { status: 'done', stopReason: 'completed' })
    const second = runOf(conv.id, '再改')
    write(second, 'edit_file', [{ path: 'b.ts', changeType: 'deleted' }])
    write(runOf(other.id, '别的会话'), 'write_file', [{ path: 'c.ts', changeType: 'created' }])

    const appended = appendStepFileChanges(store, origin.id, [
      { path: 'dist.txt', changeType: 'modified' },
      { path: 'a.ts', changeType: 'created', additions: 2, deletions: 0 },
      { path: 'a.ts', changeType: 'deleted' },
      { path: 'b.ts', changeType: 'created', additions: 1, deletions: 0 },
      { path: 'c.ts', changeType: 'created', additions: 4, deletions: 0 },
    ])
    const expected: FileChange[] = [
      { path: 'a.ts', changeType: 'deleted' },
      { path: 'b.ts', changeType: 'created', additions: 1, deletions: 0 },
      { path: 'c.ts', changeType: 'created', additions: 4, deletions: 0 },
    ]
    expect(appended).toEqual({ runId: first as never, changes: expected })

    const page = listConversationChangesPage(store, conv.id, { limit: 10 })
    const step = page.turns.flatMap((t) => t.steps).find((s) => s.id === origin.id)
    expect(step?.fileChanges).toEqual([{ path: 'dist.txt', changeType: 'created' }, ...expected])
    // a.ts 只按 write_file 的报告计入一次行数。
    expect(page.totals.additions).toBe(7)
    store.close()
  })

  test('step 不存在时返回 null；尚未写入结果时抛出异常，不静默跳过', () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const user = appendMessage(store, { conversationId: conv.id, role: 'user', content: '构建' })
    const run = createRun(store, {
      conversationId: conv.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: 'append-running',
      userMessageId: user.id,
      messageIdUpperBound: user.id,
      contextSnapshot: [],
    })
    const running = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'run_command',
      status: 'running',
      payload: { kind: 'tool_call', args: {} },
    })
    const change: FileChange = { path: 'x.txt', changeType: 'created' }
    expect(appendStepFileChanges(store, 'st_missing' as never, [change])).toBeNull()
    expect(() => appendStepFileChanges(store, running.id, [change])).toThrow('尚未写入结果')
    store.close()
  })
})

describe('变更页合并子 agent 与外部 CLI 的写入', () => {
  test('子会话的写入按 run 上的派发来源归入父轮；CLI 节点的写入来自其节点', async () => {
    const { store, ws } = fresh()
    const conv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const child = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      title: '写手',
      source: 'role',
      sourceRef: 'writer',
      parentConversationId: conv.id,
    })
    let seq = 0
    const childRound = (
      content: string,
      path: string,
      dispatch?: { stepId: string; nodeId: string },
    ) => {
      const user = appendMessage(store, { conversationId: child.id, role: 'user', content })
      const run = createRun(store, {
        conversationId: child.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: 'child-' + String(++seq),
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
        ...(dispatch
          ? { dispatch: { stepId: dispatch.stepId as never, nodeId: dispatch.nodeId } }
          : {}),
      })
      appendStep(store, {
        runId: run.id,
        seq: 1,
        kind: 'tool_action',
        toolName: 'edit_file',
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: { path },
          outcome: {
            status: 'success',
            executed: true,
            message: '',
            fileChanges: [{ path, changeType: 'modified', additions: 4, deletions: 4 }],
          },
        },
      })
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
    }
    const parentRound = (content: string, key: string, nodes: Record<string, unknown>) => {
      const user = appendMessage(store, { conversationId: conv.id, role: 'user', content })
      const run = createRun(store, {
        conversationId: conv.id,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: key,
        userMessageId: user.id,
        messageIdUpperBound: user.id,
        contextSnapshot: [],
      })
      const step = appendStep(store, {
        runId: run.id,
        seq: 1,
        kind: 'tool_action',
        toolName: 'workflow',
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: { goal: 'x' },
          outcome: { status: 'success', executed: true, message: '' },
          nodes: nodes as never,
        },
      })
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
      return step
    }

    // 没有派发来源的轮不归入任何父轮：不按时间推测。
    childRound('自己跑的', 'early.ts')

    const step = parentRound('派活', 'parent-1', {
      n1: { phase: 'done', label: '写手', subagentId: child.id },
      n2: {
        phase: 'done',
        label: 'codex',
        kind: 'cli',
        fileChanges: [{ path: 'cli.txt', changeType: 'modified' }],
      },
    })
    await clockPast(Date.now())
    childRound('写 c', 'c.ts', { stepId: step.id, nodeId: 'n1' })

    const page = listConversationChangesPage(store, conv.id, { limit: 10 })
    expect(page.turns.map((t) => t.text)).toEqual(['派活'])
    expect(
      page.turns[0]?.steps.map((s) => [
        s.toolName,
        s.via?.name ?? null,
        s.fileChanges.map((c) => c.path),
      ]),
    ).toEqual([
      // CLI 的记录排在派发 step 结束的时刻；子会话的写入在其之后。
      ['cli', 'codex', ['cli.txt']],
      ['edit_file', '写手', ['c.ts']],
    ])
    // 行数只累加已知值：CLI 的记录没有行数。
    expect(page.totals).toEqual({ paths: ['cli.txt', 'c.ts'], additions: 4, deletions: 4 })

    // 继续派发：带有后一次来源的轮归入后一轮，前一轮不再变化。
    const step2 = parentRound('再派', 'parent-2', {
      child: { phase: 'done', label: '写手', subagentId: child.id },
    })
    childRound('写 d', 'd.ts', { stepId: step2.id, nodeId: 'child' })
    const two = listConversationChangesPage(store, conv.id, { limit: 10 })
    expect(
      two.turns.map((t) => [t.text, t.steps.flatMap((s) => s.fileChanges.map((c) => c.path))]),
    ).toEqual([
      ['再派', ['d.ts']],
      ['派活', ['cli.txt', 'c.ts']],
    ])
    store.close()
  })
})
