import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { compareWirePrefix, fingerprintWireBody, wirePrefixRouteKey } from '@qywork/ai'
import type { ConversationId } from '@qywork/core'
import { emptyBreakdown, emptyOmitted } from '@qywork/core'
import {
  appendMessage,
  appendRunMedia,
  appendStep,
  ContentStore,
  conversationRequestDetails,
  createConversation,
  createGoal,
  createRun,
  finishRun,
  listProviderRequests,
  markProviderRequestSent,
  openProviderRequest,
  recordProviderRequestDiagnostic,
  registerResource,
  Store,
  settleProviderRequest,
  settleToolStep,
  updateRunUsage,
  upsertWorkspace,
} from '@qywork/store'
import pkg from '../package.json' with { type: 'json' }
import { collect, exportConversation, exportConversationDiagnostics } from './archive.ts'

const blobs = new ContentStore(':memory:')

// 已规范化的绝对路径：仓储层按 `normalizeWorkspaceRoot` 落盘，读取时返回该值。
const ROOT = resolve('/tmp/ws')

function fixture(): { store: Store; conversationId: ConversationId } {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, ROOT, 'ws')
  const conv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'deepseek-v4-flash',
    title: '导出用会话',
  })
  const msg = appendMessage(store, {
    conversationId: conv.id,
    role: 'user',
    content: '把 calc.js 改一下',
  })
  const run = createRun(store, {
    conversationId: conv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'deepseek-v4-flash',
    clientRequestId: crypto.randomUUID(),
    userMessageId: msg.id,
    messageIdUpperBound: msg.id,
    contextSnapshot: [
      { group: 'workspaceState', content: '分支 main，工作区有未提交修改' },
      { group: 'skills', content: '技能：先验证再修改' },
      { group: 'memory', content: '记忆：保留用户改动' },
      { group: 'mcpTools', content: '按需工具：mcp__docs__search' },
    ],
  })
  createGoal(store, { conversationId: conv.id, objective: '修好 calc.js' })

  const ok = appendStep(store, {
    runId: run.id,
    seq: 1,
    kind: 'tool_action',
    toolName: 'read_file',
    status: 'running',
  })
  settleToolStep(store, ok.id, 'success', {
    kind: 'tool_result',
    args: { path: 'calc.js' },
    outcome: { status: 'success', executed: true, message: '读取 calc.js（4 行）' },
    action: { kind: 'read', head: '文件读写', verb: '读取', object: 'calc.js', target: 'calc.js' },
  })
  registerResource(store, {
    runId: run.id,
    stepId: ok.id,
    toolName: 'read_file',
    sourceType: 'file',
    status: 'complete',
    contentHash: 'sha256:calc',
    sizeBytes: 128,
    mimeType: 'text/javascript',
    coverage: { deliveredBytes: 128, totalBytes: 128, truncated: false },
  })

  const bad = appendStep(store, {
    runId: run.id,
    seq: 2,
    kind: 'tool_action',
    toolName: 'run_command',
    status: 'running',
  })
  settleToolStep(store, bad.id, 'failure', {
    kind: 'tool_result',
    args: { command: 'npm test' },
    outcome: {
      status: 'failure',
      executed: true,
      message: '命令退出码 1\nExpected 3 to be 4',
    },
    action: { kind: 'run', head: '命令执行', verb: '运行', object: 'npm test', target: 'npm test' },
  })

  appendStep(store, {
    runId: run.id,
    seq: 3,
    kind: 'text',
    status: 'done',
    content: '改好了，测试还挂着。',
  })

  updateRunUsage(store, run.id, {
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: 0,
    cost: 0.0012,
    currency: 'USD',
    turns: [],
  })
  const request = openProviderRequest(store, {
    runId: run.id,
    turnIndex: 0,
    retryIndex: 0,
    model: 'deepseek-v4-flash',
    measuredInputTokens: 98,
    sentCategories: {} as never,
    omittedCategories: {} as never,
    payloadHash: 'payload-hash',
  })
  settleProviderRequest(
    store,
    request.id,
    'received',
    { inputTokens: 100, outputTokens: 20, cachedTokens: null, cacheWriteTokens: null },
    null,
    'tool_calls',
  )
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })

  return { store, conversationId: conv.id }
}

describe('采集', () => {
  test('工作区、会话状态、运行上下文、消息、step、资源与逐请求账本均已取得', () => {
    const { store, conversationId } = fixture()
    const b = collect(store, conversationId)
    expect(b.workspace?.rootPath).toBe(ROOT)
    expect(b.conversation?.id).toBe(conversationId)
    expect(b.messages).toHaveLength(1)
    expect(b.sessionState.goal?.objective).toBe('修好 calc.js')
    expect(b.runs).toHaveLength(1)
    expect(b.runs[0]!.contextSnapshot.map((s) => s.group)).toEqual([
      'workspaceState',
      'skills',
      'memory',
      'mcpTools',
    ])
    expect(b.runs[0]!.steps).toHaveLength(3)
    expect(b.runs[0]!.resources[0]).toMatchObject({
      toolName: 'read_file',
      contentHash: 'sha256:calc',
      sizeBytes: 128,
    })
    expect(b.runs[0]!.providerRequests[0]?.finishReason).toBe('tool_calls')
    expect(b.collectionErrors).toEqual([])
    store.close()
  })

  test('会话不存在时抛出异常，不返回空结果', () => {
    const store = new Store({ path: ':memory:' })
    // 返回空结果时，导出会静默生成一份空文档，
    // 与会话本身为空的情况无法区分。
    expect(() => collect(store, 'cv_不存在' as ConversationId)).toThrow('不存在')
    store.close()
  })
})

describe('markdown：供人阅读', () => {
  const md = () => {
    const { store, conversationId } = fixture()
    const text = exportConversation(store, blobs, conversationId, 'markdown')
    store.close()
    return text
  }

  test('标题、模型、用量位于头部', () => {
    const t = md()
    expect(t).toContain('# 导出用会话')
    expect(t).toContain('deepseek-v4-flash')
    expect(t).toContain('$0.0012')
  })

  test('生成积分与自接模型费用按币种分列', () => {
    const { store, conversationId } = fixture()
    try {
      const run = collect(store, conversationId).runs[0]!
      appendRunMedia(store, run.id, {
        kind: 'openai_responses',
        provider: 'qywork',
        model: 'm',
        output: 'text',
        quantity: 12,
        cost: 0.33,
        currency: 'CREDIT',
        at: Date.now(),
      })
      expect(exportConversation(store, blobs, conversationId, 'markdown')).toContain(
        '0.33 积分 + $0.0012',
      )
    } finally {
      store.close()
    }
  })

  test('包含用户消息与助手正文', () => {
    const t = md()
    expect(t).toContain('把 calc.js 改一下')
    expect(t).toContain('改好了，测试还挂着。')
  })

  test('成功的工具调用折叠为一行', () => {
    expect(md()).toContain('- ✓ `read_file` calc.js')
  })

  /**
   * 失败的调用展开。读者通常不查看成功的调用，失败的调用最需要细节：
   * 全部折叠会使文档在最需要信息的位置缺少信息。
   */
  test('失败的工具调用展开，并附带失败正文', () => {
    const t = md()
    expect(t).toContain('- ✗ `run_command` npm test')
    expect(t).toContain('Expected 3 to be 4')
  })

  test('超长失败正文被截断，并指向 json 导出', () => {
    const { store, conversationId } = fixture()
    const text = exportConversation(store, blobs, conversationId, 'markdown', { maxToolChars: 10 })
    expect(text).toContain('json')
    store.close()
  })

  test('默认不含思考：思考内容最长且对读者价值最低', () => {
    const { store, conversationId } = fixture()
    const run = collect(store, conversationId).runs[0]!
    appendStep(store, {
      runId: run.id,
      seq: 9,
      kind: 'text',
      status: 'done',
      content: '（这里本来是思考）',
    })
    store.close()
    expect(md()).not.toContain('<details>')
  })
})

describe('json：供脚本读取', () => {
  test('是合法 JSON 且结构完整', () => {
    const { store, conversationId } = fixture()
    const parsed = JSON.parse(exportConversation(store, blobs, conversationId, 'json'))
    expect(parsed.conversation.id).toBe(conversationId)
    expect(parsed.runs[0].steps).toHaveLength(3)
    store.close()
  })

  /**
   * json 不裁剪。裁剪会隐藏导出内容不完整这一事实，
   * 而脚本无法察觉内容缺失。
   */
  test('不受 maxToolChars 影响，原样导出', () => {
    const { store, conversationId } = fixture()
    const parsed = JSON.parse(
      exportConversation(store, blobs, conversationId, 'json', { maxToolChars: 1 }),
    )
    const failed = parsed.runs[0].steps.find((s: { status: string }) => s.status === 'failure')
    expect(failed.payload.outcome.message).toContain('Expected 3 to be 4')
    store.close()
  })

  test('包含导出时间，归档须能说明快照的时间', () => {
    const { store, conversationId } = fixture()
    const parsed = JSON.parse(exportConversation(store, blobs, conversationId, 'json'))
    expect(typeof parsed.exportedAt).toBe('number')
    store.close()
  })
})

describe('诊断导出', () => {
  test('历史退出信息中的本机配对链接在两种 JSON 导出中脱敏，保留故障证据', () => {
    const { store, conversationId } = fixture()
    const value = '1b'.repeat(32)
    const stderrTail = `本机    http://127.0.0.1:7717/#t=${value}\n错误：命令执行器已退出`
    const interruption = { source: 'desktop_sidecar', exitCode: 1, stderrTail }
    store.db
      .query('UPDATE runs SET interruption_detail = ? WHERE conversation_id = ?')
      .run(JSON.stringify(interruption), conversationId)
    try {
      for (const text of [
        exportConversationDiagnostics(store, conversationId, { providers: {} }),
        exportConversation(store, blobs, conversationId, 'json'),
      ]) {
        expect(text).not.toContain(value)
        expect(JSON.parse(text).runs[0].interruption).toMatchObject({
          exitCode: 1,
          stderrTail: '本机    http://127.0.0.1:7717/[REDACTED]\n错误：命令执行器已退出',
        })
      }
      expect(
        store.db
          .query('SELECT interruption_detail FROM runs WHERE conversation_id = ?')
          .get(conversationId),
      ).toEqual({ interruption_detail: JSON.stringify(interruption) })
    } finally {
      store.close()
    }
  })

  test('局部账表读取失败时仍导出其余证据，并明确指出缺失段', () => {
    const { store, conversationId } = fixture()
    try {
      store.db.exec('DROP TABLE intermediate_resources')
      const parsed = JSON.parse(
        exportConversationDiagnostics(store, conversationId, {
          providers: {
            p: {
              kind: 'openai_chat_completions',
              apiKey: 'secret-api-key',
              models: { 'deepseek-v4-flash': {} },
            },
          },
        }),
      )
      expect(parsed.messages.length).toBeGreaterThan(0)
      expect(parsed.runs[0].providerRequests.length).toBeGreaterThan(0)
      expect(parsed.runs[0].steps.length).toBeGreaterThan(0)
      expect(parsed.runs[0].resources).toEqual([])
      expect(parsed.collectionErrors).toEqual([
        expect.objectContaining({ section: `runs.${parsed.runs[0].id}.resources` }),
      ])
      expect(parsed.runSignals[0].requestsWithoutConfiguration).toBe(1)
    } finally {
      store.close()
    }
  })
  test('包含判断请求形状所需的接口信息，但不泄露凭证值', () => {
    const { store, conversationId } = fixture()
    const text = exportConversationDiagnostics(store, conversationId, {
      active: { provider: 'p', model: 'deepseek-v4-flash' },
      providers: {
        p: {
          kind: 'openai_chat_completions',
          apiKey: 'secret-api-key',
          baseUrl: 'https://user:url-password@relay.example/v1?key=url-secret#fragment',
          headers: { Authorization: 'secret-header', 'X-Route': 'route-a' },
          models: { 'deepseek-v4-flash': { effort: 'high' } },
        },
      },
    })
    const parsed = JSON.parse(text)
    expect(parsed.kind).toBe('qywork.session-diagnostic')
    expect(parsed.schemaVersion).toBe(8)
    expect(parsed.exportedBy).toMatchObject({ name: 'qywork', version: pkg.version })
    expect(parsed.provider).toMatchObject({
      name: 'p',
      kind: 'openai_chat_completions',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://relay.example/v1',
      effort: 'high',
      headerNames: ['Authorization', 'X-Route'],
    })
    expect(parsed.provider.effectiveModel).toMatchObject({
      id: 'deepseek-v4-flash',
      provider: 'openai_chat_completions',
    })
    expect(parsed.runtimeConfig).toMatchObject({
      permissionMode: 'auto',
      sandboxNetwork: 'allow',
    })
    expect(parsed.runs[0].contextSnapshot).toHaveLength(4)
    expect(parsed.runs[0].resources[0].contentHash).toBe('sha256:calc')
    expect(parsed.runs[0].providerRequests[0].finishReason).toBe('tool_calls')
    expect(text).not.toContain('secret-api-key')
    expect(text).not.toContain('secret-header')
    expect(text).not.toContain('route-a')
    expect(text).not.toContain('url-password')
    expect(text).not.toContain('url-secret')
    store.close()
  })

  test('只有工具调用、没有正文与思考的异常形状可被原样识别', () => {
    const { store, conversationId } = fixture()
    store.db.query("DELETE FROM steps WHERE kind = 'text'").run()

    const parsed = JSON.parse(
      exportConversationDiagnostics(store, conversationId, {
        active: { provider: 'p', model: 'deepseek-v4-flash' },
        providers: {
          p: {
            kind: 'openai_chat_completions',
            apiKey: 'secret-api-key',
            models: { 'deepseek-v4-flash': {} },
          },
        },
      }),
    )
    const run = parsed.runs[0]
    expect(run.steps.every((step: { kind: string }) => step.kind === 'tool_action')).toBe(true)
    expect(run.steps.map((step: { toolName: string }) => step.toolName)).toEqual([
      'read_file',
      'run_command',
    ])
    expect(run.providerRequests[0].finishReason).toBe('tool_calls')
    expect(run.stopReason).toBe('completed')
    expect(parsed.runSignals[0]).toMatchObject({
      runId: run.id,
      textSteps: 0,
      thinkingSteps: 0,
      toolSteps: 2,
      failedToolSteps: 1,
      finishReasons: ['tool_calls'],
      hasUnsettledProviderRequest: false,
      toolOnly: true,
    })
    expect(parsed.coverage).toMatchObject({
      messages: 'full',
      steps: 'full_except_tool_result_media',
      toolResultMedia: 'metadata_only',
      rawProviderBodies: 'not_persisted',
      providerFailureAndRetryDecisions: 'persisted_when_observed',
      runInterruptionSources: 'persisted_when_observed',
      sidecarExitCodeSignalAndStderrTail: 'persisted_on_supervised_restart',
      configuredCredentials: 'redacted',
    })
    store.close()
  })

  test('工具图片在诊断包中只保留元数据，完整 JSON 存档仍保留原始结果', () => {
    const { store, conversationId } = fixture()
    const run = collect(store, conversationId).runs[0]!
    appendStep(store, {
      runId: run.id,
      seq: 4,
      kind: 'tool_action',
      toolName: 'view_image',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { path: 'chart.png' },
        outcome: {
          status: 'success',
          executed: true,
          message: '读取图片',
          data: {
            note: '保留非媒体诊断信息',
            images: [{ mime: 'image/png', data: 'QUJDRA==' }],
          },
        },
      },
    })

    const text = exportConversationDiagnostics(store, conversationId, {
      active: { provider: 'p', model: 'deepseek-v4-flash' },
      providers: {
        p: {
          kind: 'openai_chat_completions',
          apiKey: 'secret-api-key',
          models: { 'deepseek-v4-flash': {} },
        },
      },
    })
    const parsed = JSON.parse(text)
    const imageStep = parsed.runs[0].steps.find(
      (step: { toolName?: string }) => step.toolName === 'view_image',
    )
    expect(text).not.toContain('QUJDRA==')
    expect(imageStep.payload.outcome.data).toEqual({
      note: '保留非媒体诊断信息',
      images: [{ mime: 'image/png', base64Chars: 8, bytesOmitted: true }],
    })
    expect(exportConversation(store, blobs, conversationId, 'json')).toContain('QUJDRA==')
    store.close()
  })

  test('父会话按规范入口递归导出子 Agent 与孙会话，循环引用不重复导出正文', () => {
    const { store, conversationId } = fixture()
    const parent = collect(store, conversationId)
    const parentRun = parent.runs[0]!
    const workspaceId = parent.workspace!.id

    const child = createConversation(store, {
      workspaceId,
      provider: 'child-provider',
      model: 'child-model',
      title: '研究员子会话',
      source: 'temp',
      sourceRef: 'researcher',
    })
    const childMessage = appendMessage(store, {
      conversationId: child.id,
      role: 'user',
      content: '调查工具为什么循环',
    })
    const childRun = createRun(store, {
      conversationId: child.id,
      workspaceId,
      provider: 'p',
      model: 'child-model',
      clientRequestId: crypto.randomUUID(),
      userMessageId: childMessage.id,
      messageIdUpperBound: childMessage.id,
      contextSnapshot: [{ group: 'skills', content: '先检查请求账本' }],
    })
    appendStep(store, {
      runId: childRun.id,
      seq: 1,
      kind: 'thinking',
      status: 'done',
      content: '先比较 finish reason。',
    })
    const childRequest = openProviderRequest(store, {
      runId: childRun.id,
      turnIndex: 0,
      retryIndex: 0,
      model: 'child-model',
      measuredInputTokens: 50,
      sentCategories: {} as never,
      omittedCategories: {} as never,
      payloadHash: 'child-payload',
    })
    settleProviderRequest(store, childRequest.id, 'received', null, null, 'tool_calls')
    finishRun(store, childRun.id, { status: 'done', stopReason: 'completed' })

    const grandchild = createConversation(store, {
      workspaceId,
      provider: 'child-provider',
      model: 'child-model',
      title: '孙会话',
      source: 'temp',
      sourceRef: 'reviewer',
    })
    const grandchildMessage = appendMessage(store, {
      conversationId: grandchild.id,
      role: 'user',
      content: '复核研究员结论',
    })
    const grandchildRun = createRun(store, {
      conversationId: grandchild.id,
      workspaceId,
      provider: 'p',
      model: 'child-model',
      clientRequestId: crypto.randomUUID(),
      userMessageId: grandchildMessage.id,
      messageIdUpperBound: grandchildMessage.id,
      contextSnapshot: [{ group: 'memory', content: '保留原始证据' }],
    })
    appendStep(store, {
      runId: grandchildRun.id,
      seq: 1,
      kind: 'text',
      status: 'done',
      content: '确认是工具专用响应。',
    })
    finishRun(store, grandchildRun.id, { status: 'done', stopReason: 'completed' })

    // 子会话入口位于父 step 的 nodes 中。
    appendStep(store, {
      runId: parentRun.id,
      seq: 10,
      kind: 'tool_action',
      toolName: 'delegate',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { task: '调查循环' },
        outcome: {
          status: 'success',
          executed: true,
          message: '研究完成',
          data: { conversationId: child.id },
        },
        nodes: { child: { phase: 'done', label: '子', subagentId: child.id } },
      },
    })
    // 子会话入口始终位于 step 顶层；outcome 中的同名业务结果不是归档关系的来源。
    appendStep(store, {
      runId: childRun.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'delegate',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { task: '复核' },
        outcome: {
          status: 'success',
          executed: true,
          message: '复核完成',
          data: { conversationId: grandchild.id },
        },
        nodes: { child: { phase: 'done', label: '孙', subagentId: grandchild.id } },
      },
    })
    // 损坏的账本可能形成环；应保留该关系，但不能再次导出根会话正文或无限递归。
    appendStep(store, {
      runId: grandchildRun.id,
      seq: 2,
      kind: 'tool_action',
      toolName: 'delegate',
      status: 'success',
      payload: {
        kind: 'tool_result',
        args: { task: '错误回指' },
        outcome: { status: 'success', executed: true, message: '回指父会话' },
        nodes: { child: { phase: 'done', label: '回指', subagentId: conversationId } },
      },
    })

    const text = exportConversationDiagnostics(store, conversationId, {
      active: { provider: 'p', model: 'deepseek-v4-flash' },
      providers: {
        p: {
          kind: 'openai_chat_completions',
          apiKey: 'root-secret',
          models: { 'deepseek-v4-flash': {} },
        },
        'child-provider': {
          kind: 'openai_responses',
          apiKey: 'child-secret',
          models: { 'child-model': { effort: 'high' } },
        },
      },
    })
    const parsed = JSON.parse(text)
    expect(parsed.conversationTree.rootConversationId).toBe(conversationId)
    expect(
      parsed.conversationTree.childConversations.map(
        (item: { conversation: { id: string } }) => item.conversation.id,
      ),
    ).toEqual([child.id, grandchild.id])
    expect(parsed.conversationTree.childConversations[0]).toMatchObject({
      conversation: { id: child.id, source: 'temp', sourceRef: 'researcher' },
      messages: [{ content: '调查工具为什么循环' }],
      runs: [
        {
          contextSnapshot: [{ group: 'skills', content: '先检查请求账本' }],
          providerRequests: [{ finishReason: 'tool_calls' }],
        },
      ],
    })
    const exportedGrandchild = parsed.conversationTree.childConversations[1]
    expect(exportedGrandchild).toMatchObject({
      conversation: { id: grandchild.id, sourceRef: 'reviewer' },
      messages: [{ content: '复核研究员结论' }],
    })
    expect(exportedGrandchild.runs[0].steps[0]).toMatchObject({
      kind: 'text',
      content: '确认是工具专用响应。',
    })
    expect(parsed.conversationTree.links).toEqual([
      expect.objectContaining({
        parentConversationId: conversationId,
        childConversationId: child.id,
        source: 'step_payload',
      }),
      expect.objectContaining({
        parentConversationId: child.id,
        childConversationId: grandchild.id,
        source: 'step_payload',
      }),
      expect.objectContaining({
        parentConversationId: grandchild.id,
        childConversationId: conversationId,
        source: 'step_payload',
      }),
    ])
    expect(parsed.conversationTree.unresolvedChildren).toEqual([])
    expect(parsed.conversationProfiles).toContainEqual(
      expect.objectContaining({
        conversationId: child.id,
        provider: expect.objectContaining({
          name: 'child-provider',
          kind: 'openai_responses',
          model: 'child-model',
          effort: 'high',
        }),
      }),
    )
    expect(
      parsed.runSignals.some(
        (signal: { conversationId: string }) => signal.conversationId === grandchild.id,
      ),
    ).toBe(true)
    expect(parsed.coverage.childConversations).toBe('recursive_full_except_tool_result_media')
    expect(text).not.toContain('root-secret')
    expect(text).not.toContain('child-secret')
    store.close()
  })

  test('子会话引用损坏时仍导出父会话，并明确列出缺失项', () => {
    const { store, conversationId } = fixture()
    const run = collect(store, conversationId).runs[0]!
    appendStep(store, {
      runId: run.id,
      seq: 10,
      kind: 'tool_action',
      toolName: 'delegate',
      status: 'failure',
      payload: {
        kind: 'tool_result',
        args: { task: '丢失的子会话' },
        outcome: { status: 'failure', executed: true, message: '子会话记录丢失' },
        nodes: { child: { phase: 'failed', label: '丢', subagentId: 'cv_missing_child' as never } },
      },
    })

    const parsed = JSON.parse(
      exportConversationDiagnostics(store, conversationId, {
        active: { provider: 'p', model: 'deepseek-v4-flash' },
        providers: {
          p: {
            kind: 'openai_chat_completions',
            apiKey: 'secret-api-key',
            models: { 'deepseek-v4-flash': {} },
          },
        },
      }),
    )
    expect(parsed.conversation.id).toBe(conversationId)
    expect(parsed.conversationTree.childConversations).toEqual([])
    expect(parsed.conversationTree.unresolvedChildren).toMatchObject([
      {
        link: { childConversationId: 'cv_missing_child' },
        error: '会话不存在：cv_missing_child',
      },
    ])
    store.close()
  })
})

describe('压缩过的会话在开头注明', () => {
  test('有 manifest 时给出警告', () => {
    const { store, conversationId } = fixture()
    store.db.query('UPDATE conversations SET compaction_manifest = ? WHERE id = ?').run(
      JSON.stringify({
        revision: 2,
        compactedThroughMessageId: null,
        summary: 's',
        facts: { userConstraints: [], filesTouched: [], decisions: [] },
        createdAt: 0,
      }),
      conversationId,
    )
    const t = exportConversation(store, blobs, conversationId, 'markdown')
    // 不注明时，模型遗忘前文的原因将无从查明。
    expect(t).toContain('压缩')
    expect(t).toContain('修订 2')
    store.close()
  })
})

/*
 * run 内注入的用户消息。
 *
 * `renderRun` 末尾有一个隐式默认分支：三种 kind 判定之后，其余全部按思考渲染。
 * 缺少 user 分支时，导出思考会把用户消息渲染为模型的思考，不导出思考时整句消失。
 */
describe('执行中插入的用户消息', () => {
  function withInjected(): { store: Store; conversationId: ConversationId } {
    const { store, conversationId } = fixture()
    const run = store.db
      .query<{ id: string }, [string]>('SELECT id FROM runs WHERE conversation_id = ?')
      .get(conversationId) as { id: string }
    appendStep(store, {
      runId: run.id as never,
      seq: 99,
      kind: 'user',
      content: '别动 legacy/',
      payload: { kind: 'user' },
    })
    return { store, conversationId }
  }

  test('以用户身份出现一次，与是否导出思考无关', () => {
    const { store, conversationId } = withInjected()
    const plain = exportConversation(store, blobs, conversationId, 'markdown')
    const withThinking = exportConversation(store, blobs, conversationId, 'markdown', {
      includeThinking: true,
    })

    for (const t of [plain, withThinking]) {
      expect(t.split('别动 legacy/')).toHaveLength(2)
      expect(t).toContain('## 用户（执行中插入）')
      // 不得进入默认分支：该消息不是模型的思考。
      const before = t.slice(0, t.indexOf('别动 legacy/'))
      expect(before.endsWith('<details><summary>思考</summary>\n\n')).toBe(false)
    }
    store.close()
  })
})

describe('协议前缀诊断：落盘合并与诊断消费链路', () => {
  test('协议前缀诊断与失败重试裁决合并保留，明细接口与会话诊断导出均可消费', () => {
    const { store, conversationId } = fixture()
    const run = createRun(store, {
      conversationId,
      workspaceId: store.db.query<{ id: string }, []>('SELECT id FROM workspaces LIMIT 1').get()!
        .id as never,
      provider: 'p',
      model: 'gpt-6.2-astra',
      clientRequestId: 'req-prefix-e2e',
      userMessageId: null,
      messageIdUpperBound: null,
      contextSnapshot: [],
    })
    const routeKey = wirePrefixRouteKey('p', 'openai_responses', 'gpt-6.2-astra')
    const r1 = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 0,
      retryIndex: 0,
      providerName: 'p',
      providerKind: 'openai_responses',
      model: 'gpt-6.2-astra',
      measuredInputTokens: 100,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h1',
    })
    markProviderRequestSent(store, r1.id)
    const p1 = fingerprintWireBody('openai_responses', {
      instructions: 'sys',
      tools: [],
      input: [{ role: 'user', content: '第一轮正文' }],
    })
    recordProviderRequestDiagnostic(store, r1.id, {
      prefix: {
        fingerprint: p1.fingerprint,
        comparison: compareWirePrefix(null, { routeKey, ...p1 }),
      },
    })
    settleProviderRequest(store, r1.id, 'received', {
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 0,
      cacheWriteTokens: 0,
    })

    const r2 = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 1,
      retryIndex: 0,
      providerName: 'p',
      providerKind: 'openai_responses',
      model: 'gpt-6.2-astra',
      measuredInputTokens: 160,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h2',
    })
    markProviderRequestSent(store, r2.id)
    const p2 = fingerprintWireBody('openai_responses', {
      instructions: 'sys',
      tools: [],
      input: [
        { role: 'user', content: '被改写的第一轮正文' },
        { role: 'assistant', content: '回复' },
      ],
    })
    recordProviderRequestDiagnostic(store, r2.id, {
      prefix: {
        fingerprint: p2.fingerprint,
        comparison: compareWirePrefix({ requestId: r1.id, routeKey, ...p1 }, { routeKey, ...p2 }),
      },
    })
    // 后续写入失败重试诊断与结束轮次回收均不得覆盖既有前缀诊断。
    recordProviderRequestDiagnostic(store, r2.id, {
      causes: [{ name: 'ProviderError', code: '503', message: '服务暂不可用' }],
      providerEvents: 0,
      silentMs: 500,
      transport: null,
      assistantChars: 0,
      toolCallCount: 0,
      retry: { decision: 'not_retryable', attempt: null, max: 0, backoffMs: null, at: null },
    })
    settleProviderRequest(
      store,
      r2.id,
      'rejected',
      null,
      'provider_unavailable',
      '',
      '服务暂不可用',
    )

    // 未结算的在途请求被 finishRun 回收时，合并写入 run_ended 并保留既有前缀诊断。
    const r3 = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 2,
      retryIndex: 0,
      providerName: 'p',
      providerKind: 'openai_responses',
      model: 'gpt-6.2-astra',
      measuredInputTokens: 180,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'h3',
    })
    markProviderRequestSent(store, r3.id)
    recordProviderRequestDiagnostic(store, r3.id, {
      prefix: {
        fingerprint: p2.fingerprint,
        comparison: compareWirePrefix({ requestId: r2.id, routeKey, ...p2 }, { routeKey, ...p2 }),
      },
    })
    finishRun(store, run.id, { status: 'failed', stopReason: 'provider_error' })

    const rows = listProviderRequests(store, run.id)
    expect(rows[1]!.diagnostic?.prefix?.comparison.status).toBe('prior_item_mutated')
    expect(rows[1]!.diagnostic?.prefix?.comparison.firstChangedSlot).toBe('item[0]')
    expect(rows[1]!.diagnostic?.retry?.decision).toBe('not_retryable')
    expect(rows[2]!.diagnostic?.prefix?.comparison.status).toBe('identical')
    expect(rows[2]!.diagnostic?.retry?.decision).toBe('run_ended')

    const details = conversationRequestDetails(store, conversationId, null)!.details
    const d2 = details.find((d) => d.id === r2.id)
    expect(d2?.prefixComparison?.status).toBe('prior_item_mutated')
    expect(d2?.prefixComparison?.firstChangedSlot).toBe('item[0]')

    const exported = JSON.parse(
      exportConversationDiagnostics(store, conversationId, {
        active: { provider: 'p', model: 'gpt-6.2-astra' },
        providers: {
          p: { kind: 'openai_responses', apiKey: 'secret', models: { 'gpt-6.2-astra': {} } },
        },
      }),
    )
    expect(exported.coverage.wirePrefixDiagnostics).toBe('bounded_hashes_only')
    const sig = exported.runSignals.find((s: { runId: string }) => s.runId === run.id)
    expect(sig.failedRequestsWithoutDiagnostics).toEqual([])
    expect(sig.wirePrefixChanges.counts).toMatchObject({
      incomparable: 1,
      priorItemMutated: 1,
      identical: 1,
    })
    expect(sig.wirePrefixChanges.changedSlots).toEqual([
      { requestId: r2.id, status: 'prior_item_mutated', firstChangedSlot: 'item[0]' },
    ])
    store.close()
  })
})
