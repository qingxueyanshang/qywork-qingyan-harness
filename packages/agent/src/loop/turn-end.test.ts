/**
 * 覆盖 `loop/turn-end.ts`：输出截断时丢弃工具调用并续写、`end_turn` 与待办清单（还有 pending 或
 * in_progress 时继续提示、受阻时等待用户、只有失败项时完成并列出失败、无进展时停止）、
 * `tool_use` 却没有可解析调用、上游回报的输入量低于下限。
 */

import { describe, expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter, ProviderEvent, WireMessage, WireToolCall } from '@qywork/ai'
import { buildAdapter, estimateRequest, lookupModel } from '@qywork/ai'
import {
  FAULT_PROTOCOLS,
  faultBaseUrl,
  startFaultServer,
} from '@qywork/ai/fault-server.test-helper'
import { type AgentEvent, CLOUD_PROVIDER, type RunId, type TodoItem } from '@qywork/core'
import { AgentLoop } from '../index.ts'
import { DelegatePort } from '../ports/delegate.ts'
import { Ports, provide } from '../ports/key.ts'
import { TodoPort } from '../ports/todos.ts'
import { ToolRegistry } from '../registry.ts'
import { baseCtx, call, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'

describe('输出被截断时不执行工具', () => {
  for (const protocol of FAULT_PROTOCOLS) {
    test(`${protocol.kind} 参数截断且 max_tokens：不执行任何调用，连续三次截断后终态为 output_truncated`, async () => {
      const fault = startFaultServer('truncated_tool_call')
      let executed = 0
      const toolSteps: string[] = []
      const registry = new ToolRegistry()
      registry.register({
        name: 'echo',
        description: '回显。',
        parameters: {
          type: 'object',
          properties: { a: { type: 'number' } },
          required: [],
          additionalProperties: false,
        },
        verb: '读取',
        category: 'context',
        facet: '测试',
        summary: '测试夹具',
        permissionEffect: 'read',
        fn: async () => {
          executed++
          return { status: 'success', executed: true, message: 'ok' }
        },
      })
      const persist = noopPersistence()
      persist.openToolStep = () => {
        const id = `st_tool_${toolSteps.length}`
        toolSteps.push(id)
        return id
      }
      const loop = new AgentLoop({
        adapter: buildAdapter({
          kind: protocol.kind,
          model: protocol.model,
          apiKey: 'sk-fault',
          baseUrl: faultBaseUrl(fault, protocol.kind),
        }),
        registry,
        systemPrompt: 's',
        makeToolContext: baseCtx,
        persist,
      })
      const types: string[] = []
      let stopReason = ''
      try {
        for await (const ev of loop.run({
          compactPercent: 80,
          runId: `rn_trunc_${protocol.kind}` as never,
          history: [],
          signal: new AbortController().signal,
        })) {
          types.push(ev.type)
          if (ev.type === 'run.finished') stopReason = ev.stopReason
        }
      } finally {
        await fault.stop()
      }

      // 注册表中有 `echo`，参数校验也能通过（没有必填项）。阻止执行的只有终止原因本身。
      expect(executed).toBe(0)
      expect(toolSteps).toEqual([])
      expect(types).not.toContain('tool.started')
      expect(stopReason).toBe('output_truncated')
      expect(types).not.toContain('run.error')
      // 每次截断后续写一次，夹具每次都截断，第三次由无进展判据停止。
      expect(fault.receipts.length).toBe(3)
    }, 20_000)
  }
})

describe('输出截断后续写', () => {
  /** 实测形状：Opus 5.5 xhigh 单次请求的思考达到 128K 上限，未发出任何调用。 */
  test('只有签名思考时被截断：下一次请求原样携带思考与续写提示，随后正常完成', async () => {
    const seen: ChatRequest['messages'][] = []
    const reasoning = { items: [{ type: 'thinking', thinking: '想', signature: 's' }], tokens: 9 }
    const inner = fakeAdapter([])
    const adapter: LlmAdapter = {
      ...inner,
      spec: lookupModel('claude-opus-5-5', 'anthropic_messages'),
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        seen.push(structuredClone(req.messages))
        yield { type: 'request_prepared', measuredInputTokens: 1 }
        yield { type: 'thinking_delta', delta: '想', at: Date.now() }
        if (seen.length === 1) {
          yield { type: 'response_reasoning', reasoning, at: Date.now() }
          yield { type: 'done', stopReason: 'max_tokens', rawStopReason: 'max_tokens' }
        } else {
          yield { type: 'text_delta', delta: '完成', at: Date.now() }
          yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'end_turn' }
        }
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: baseCtx,
    })
    let stopReason = ''
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_truncated_thinking' as never,
      history: [{ role: 'user', content: '做个游戏' }],
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'run.finished') stopReason = ev.stopReason
    }

    expect(stopReason).toBe('completed')
    expect(seen.length).toBe(2)
    const [, assistant, notice] = seen[1]!
    expect(assistant!.role).toBe('assistant')
    expect(assistant!.responseReasoning?.items).toEqual(reasoning.items)
    expect(notice!.role).toBe('user')
    expect(notice!.content).toContain('达到单次上限')
  })
})

describe('正常响应结束不等于任务完成', () => {
  const unfinished: TodoItem[] = [
    { id: 'todo_1', content: '完成第 7 步', status: 'in_progress' },
    { id: 'todo_2', content: '完成第 8 步', status: 'pending' },
  ]

  async function runToEnd(
    loop: AgentLoop,
    input: { runId: string } = { runId: 'rn_todos' },
  ): Promise<AgentEvent> {
    let finished: AgentEvent | null = null
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: input.runId as never,
      history: [],
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'run.finished') finished = ev
    }
    expect(finished).toBeDefined()
    return finished!
  }

  /**
   * 原始失败的正向回归：第一轮正文结束但清单仍未完成，不得记为 completed。
   * 第二轮通过工具完成同一账本，第三轮正常 end_turn 后才能结束。
   */
  test('未完成待办使同一循环继续执行，清单完成后才结束', async () => {
    let todos = structuredClone(unfinished)
    const registry = new ToolRegistry()
    registry.register({
      name: 'finish_todos',
      description: '把测试清单标记为完成。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        todos = todos.map((todo) => ({ ...todo, status: 'completed' }))
        return { status: 'success', message: '清单已完成' }
      },
    })

    const inner = fakeAdapter([null, [call('finish_todos')], null])
    const requests: ChatRequest[] = []
    const adapter: LlmAdapter = {
      ...inner,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        requests.push(req)
        yield* inner.stream(req)
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(todos) })]).get,
      }),
    })

    const finished = await runToEnd(loop)

    expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
    expect(requests).toHaveLength(3)
    // 第一轮正文已经进入同一份 transcript，继续执行不是另起一条隐藏路径。
    expect(
      requests[1]!.messages.some(
        (message) => message.role === 'assistant' && message.content === '完成',
      ),
    ).toBe(true)
    expect(todos.every((todo) => todo.status === 'completed')).toBe(true)
  })

  test('子任务成功只代表返回，父验收前不推进待办', async () => {
    let todos: TodoItem[] = [
      { id: 'todo_1', content: '交给子 agent', status: 'in_progress' },
      { id: 'todo_2', content: '主会话收尾', status: 'pending' },
    ]
    const registry = new ToolRegistry()
    registry.register({
      name: 'subagent',
      description: '测试子任务。',
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      verb: '运行',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        return { status: 'success', message: '子任务已完成' }
      },
    })
    const persist = noopPersistence()
    let beforeAcceptance: TodoItem[] = []
    const loop = new AgentLoop({
      adapter: fakeAdapter([
        [call('subagent', { task: '执行', parentTodo: '交给子 agent' })],
        [call('finish_todos')],
        null,
      ]),
      registry,
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(todos) })]).get,
      }),
    })
    registry.register({
      name: 'finish_todos',
      description: '完成收尾。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        beforeAcceptance = structuredClone(todos)
        todos = todos.map((todo) => ({ ...todo, status: 'completed' }))
        return { status: 'success', message: '收尾完成' }
      },
    })

    const events: AgentEvent[] = []
    for await (const event of loop.run({
      compactPercent: 80,
      runId: 'rn_subagent_todo' as never,
      history: [],
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    expect(beforeAcceptance.map((todo) => todo.status)).toEqual(['in_progress', 'pending'])
    expect(events.some((event) => event.type === 'todos')).toBe(false)
  })

  test('待办自动继续、回执与执行事实不替代真实输入，用户插话按原文定位', async () => {
    const inner = fakeAdapter([null, null, null])
    const sources: (string | undefined)[] = []
    const texts = ['查看记录', '按名称排列']
    const loop = new AgentLoop({
      providerName: CLOUD_PROVIDER,
      adapter: {
        ...inner,
        async *stream(req) {
          sources.push(req.cloudAttempt?.(1n, 20).userInput)
          yield* inner.stream(req)
        },
      },
      followUps: async () =>
        sources.length === 2
          ? [
              { id: 'u1', text: texts[1]!, content: texts[1]!, facts: '运行上下文' },
              { id: 'u2', text: '后台结果', content: '后台结果', origin: 'command' },
            ]
          : [],
      registry: new ToolRegistry(),
      systemPrompt: 's',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(unfinished) })]).get,
      }),
    })
    for await (const _ of loop.run({
      runId: 'rn_source' as never,
      compactPercent: 80,
      signal: new AbortController().signal,
      history: [
        { role: 'context', content: '工作区' },
        { role: 'user', content: `${texts[0]}\n附件`, _userText: texts[0]! },
      ],
    })) {
      /* 按实际清单继续。 */
    }
    const locator = (i: number, suffix: number) =>
      `${texts[i]!.length}.${suffix}.${Bun.CryptoHasher.hash('sha256', `1:${texts[i]}`, 'hex')}`
    expect(sources.slice(0, 3)).toEqual([locator(0, 3), locator(0, 3), locator(1, 0)])
  })

  /** 自动继续的那次请求末尾必须带有清单未完成项的事实，而不是不加说明地继续。 */
  test('待办未完成时自动继续，下一次请求带有未完成的清单', async () => {
    const inner = fakeAdapter([null, null, null])
    const tails: { role: string; content: unknown }[] = []
    const adapter: LlmAdapter = {
      ...inner,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        tails.push(req.messages[req.messages.length - 1]!)
        yield* inner.stream(req)
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(unfinished) })]).get,
      }),
    })
    const finished = await runToEnd(loop, { runId: 'rn_todos_notice' })
    expect(finished.type === 'run.finished' && finished.stopDetail).toBe(
      '待办未完成时连续三次仅回复而未执行操作',
    )
    expect(tails[1]?.role).toBe('user')
    const notice = String(tails[1]?.content)
    expect(notice).toContain('本轮待办尚有未完成的项：完成第 7 步；完成第 8 步')
    // 提示不是用户的回复：只写「继续执行」时，模型把它当作用户对样张的确认（宁德视觉升级 2026-10-21）。
    expect(notice).toContain('不是用户的回复，不表示用户确认或授权了任何事项')
    expect(notice).toContain('spend、user_only、review、irreversible')
    expect(notice).not.toContain('service')
    // 提示中没有「改回 pending 后结束本轮」这一不带原因的结束条件。
    expect(notice).not.toContain('改回 pending')
  })

  test('相同未完成清单下连续三次只结束响应，停止原因为 no_progress', async () => {
    const inner = fakeAdapter(Array.from({ length: 10 }, () => null))
    let requests = 0
    const adapter: LlmAdapter = {
      ...inner,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        requests++
        yield* inner.stream(req)
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(unfinished) })]).get,
      }),
    })

    const finished = await runToEnd(loop, { runId: 'rn_todos_stuck' })

    expect(finished.type === 'run.finished' && finished.stopReason).toBe('no_progress')
    expect(requests).toBe(3)
  })

  /**
   * 原始失败形状：模型把第 2 项标为完成而未认领第 3 项，随即结束本轮并询问用户，
   * 执行循环把「没有进行中的项」当作受阻，按等待用户停止。没有标为 blocked 的项必须继续执行。
   */
  test('标记完成后未认领下一条即结束回复：提示继续执行，清单完成后才结束', async () => {
    let todos: TodoItem[] = [
      { id: 'todo_1', content: '切换视频卡模型', status: 'completed' },
      { id: 'todo_2', content: '并行生成视频', status: 'pending' },
    ]
    const registry = new ToolRegistry()
    registry.register({
      name: 'finish_todos',
      description: '把测试清单标记为完成。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        todos = todos.map((todo) => ({ ...todo, status: 'completed' }))
        return { status: 'success', message: '清单已完成' }
      },
    })
    const inner = fakeAdapter([null, [call('finish_todos')], null])
    const tails: { role: string; content: unknown }[] = []
    const loop = new AgentLoop({
      adapter: {
        ...inner,
        async *stream(req) {
          tails.push(req.messages[req.messages.length - 1]!)
          yield* inner.stream(req)
        },
      },
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => todos })]).get,
      }),
    })

    const finished = await runToEnd(loop, { runId: 'rn_unclaimed' })

    expect(finished).toMatchObject({ status: 'done', stopReason: 'completed' })
    expect(tails).toHaveLength(3)
    expect(tails[1]?.role).toBe('user')
    expect(String(tails[1]?.content)).toContain('本轮待办尚有未完成的项：并行生成视频。')
  })

  test('只剩 pending 且连续三次只结束回复：停止原因为 no_progress，不记为等待用户', async () => {
    const todos: TodoItem[] = [
      { id: 'todo_1', content: '导出预览', status: 'completed' },
      { id: 'todo_2', content: '发送预览文件', status: 'pending' },
    ]
    let requests = 0
    const inner = fakeAdapter(Array.from({ length: 10 }, () => null))
    const loop = new AgentLoop({
      adapter: {
        ...inner,
        async *stream(req) {
          requests++
          yield* inner.stream(req)
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => todos })]).get,
      }),
    })

    const finished = await runToEnd(loop, { runId: 'rn_pending_stuck' })

    expect(finished).toMatchObject({ status: 'failed', stopReason: 'no_progress' })
    expect(requests).toBe(3)
  })

  test('未完成项全部标为受阻：一次回复后停止，记为等待用户回复，停止依据列出受阻类别与所需条件', async () => {
    const todos: TodoItem[] = [
      { id: 'todo_1', content: '生成样张', status: 'completed' },
      {
        id: 'todo_2',
        content: '生成其余 17 页',
        status: 'blocked',
        blocker: 'review',
        need: '用户查看样张并认可风格',
      },
      {
        id: 'todo_3',
        content: '重新提交第 4 页',
        status: 'blocked',
        blocker: 'spend',
        need: '用户在渠道后台确认原任务是否扣费',
      },
    ]
    let requests = 0
    const inner = fakeAdapter([null])
    const loop = new AgentLoop({
      adapter: {
        ...inner,
        async *stream(req) {
          requests++
          yield* inner.stream(req)
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => todos })]).get,
      }),
    })

    const finished = await runToEnd(loop, { runId: 'rn_all_blocked' })

    expect(finished).toMatchObject({ status: 'done', stopReason: 'awaiting_user' })
    expect(finished.type === 'run.finished' && finished.stopDetail).toBe(
      '等待用户查看：用户查看样张并认可风格；花费待确认：用户在渠道后台确认原任务是否扣费',
    )
    expect(requests).toBe(1)
  })

  /** 结束回复时按清单裁决：`end` 为一次只有回复的响应之后的停止原因与停止依据。 */
  async function endWith(todos: TodoItem[], runId: string) {
    const tails: { role: string; content: unknown }[] = []
    const inner = fakeAdapter([null, null, null])
    const loop = new AgentLoop({
      adapter: {
        ...inner,
        async *stream(req) {
          tails.push(req.messages[req.messages.length - 1]!)
          yield* inner.stream(req)
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (id) => ({
        ...baseCtx(id),
        port: new Ports([provide(TodoPort, { read: () => todos })]).get,
      }),
    })
    const finished = await runToEnd(loop, { runId })
    return {
      tails,
      stopReason: finished.type === 'run.finished' ? finished.stopReason : null,
      stopDetail: finished.type === 'run.finished' ? finished.stopDetail : undefined,
      status: finished.type === 'run.finished' ? finished.status : null,
    }
  }

  const blockedItem: TodoItem = {
    id: 'todo_1',
    content: '发送预览文件',
    status: 'blocked',
    blocker: 'user_only',
    need: '用户在手机上扫码登录微信',
  }
  const failedItem: TodoItem = {
    id: 'todo_2',
    content: '生成第 4 页',
    status: 'failed',
    failure: 'transient',
    cause: 'HTTP 429 限流',
    attempts: '系统在 30 秒、2 分钟、5 分钟后各重试一次，仍失败',
  }
  const doneItem: TodoItem = { id: 'todo_3', content: '生成其余页面', status: 'completed' }

  test('受阻或失败的项之外还有 pending 时继续执行，提示只列出 pending 与 in_progress 的项', async () => {
    const end = await endWith(
      [blockedItem, failedItem, { id: 'todo_3', content: '核验已生成的音色', status: 'pending' }],
      'rn_partly_open',
    )
    expect(end.stopReason).toBe('no_progress')
    const notice = String(end.tails[1]?.content)
    expect(notice).toContain('本轮待办尚有未完成的项：核验已生成的音色。')
    expect(notice).not.toContain('发送预览文件')
    expect(notice).not.toContain('生成第 4 页')
    // 完成、受阻与失败的判定只引用系统提示，提示中不另写一种可以收尾的表述。
    expect(notice).toContain('按系统提示「工作方式」一节的定义完成')
    expect(notice).toContain(
      'transient、invalid_request、denied、unknown、retry_limit、no_progress、dependency',
    )
    expect(notice).not.toContain('在最终回复中说明')
  })

  /** 失败按重试规则处理完毕，不等待任何一方：本轮执行完毕，停止依据列出失败原因供最终回复与审计。 */
  test('其余项都已完成，只有失败项：记为 completed，停止依据列出失败原因与尝试', async () => {
    const end = await endWith([doneItem, failedItem], 'rn_failed_only')
    expect(end).toMatchObject({ status: 'done', stopReason: 'completed' })
    expect(end.stopDetail).toBe(
      '暂时故障：HTTP 429 限流，已尝试：系统在 30 秒、2 分钟、5 分钟后各重试一次，仍失败',
    )
    expect(end.tails).toHaveLength(1)
  })

  test('受阻与失败并存、没有 pending 与 in_progress：停止并等待用户，先列受阻条件再列失败原因', async () => {
    const end = await endWith([failedItem, doneItem, blockedItem], 'rn_blocked_and_failed')
    expect(end).toMatchObject({ status: 'done', stopReason: 'awaiting_user' })
    expect(end.stopDetail).toBe(
      '需要用户提供：用户在手机上扫码登录微信；暂时故障：HTTP 429 限流，已尝试：系统在 30 秒、2 分钟、5 分钟后各重试一次，仍失败',
    )
    expect(end.tails).toHaveLength(1)
  })

  test('新一轮只解释问题时，旧清单不强制恢复执行', async () => {
    const inner = fakeAdapter([null])
    let requests = 0
    const reads: unknown[] = []
    const loop = new AgentLoop({
      adapter: {
        ...inner,
        async *stream(req) {
          requests++
          yield* inner.stream(req)
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([
          provide(TodoPort, {
            read: (owner) => {
              reads.push(owner)
              return owner === undefined ? unfinished : null
            },
          }),
        ]).get,
      }),
    })
    const finished = await runToEnd(loop, { runId: 'rn_question' })
    expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
    expect(requests).toBe(1)
    expect(reads).toEqual(['rn_question'])
  })

  /**
   * 派发后立即返回：子 agent 的生命周期跟随会话，不跟随本轮。循环因此不跟踪运行中的子 agent 数量，
   * 模型回答完毕即结束：保持本轮等待子 agent 是每次往返耗时 10 分钟的原因。
   */
  test('派发子 agent 之后 end_turn 照常结束', async () => {
    const delegate: DelegatePort = {
      compact: async () => {
        throw new Error('本用例不应压缩子会话')
      },
      resolveModel: (name) => ({ provider: 'p', model: name, effortLevels: [] }),
      targets: async () => ({ roles: [], clis: [] }),
      subagents: async () => [],
      dispatch: async () => ({ ok: true, subagentId: 'cv_child', name: '赛车-glm', kind: 'temp' }),
      runGraph: async () => ({ ok: true }),
      inflight: () => [],
      awaitReceipt: async () => 'idle' as const,
      stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
    }
    const loop = new AgentLoop({
      adapter: fakeAdapter([null]),
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(DelegatePort, delegate)]).get,
      }),
    })
    const finished = await runToEnd(loop, { runId: 'rn_subagent_end_turn' })
    expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
  })
  /**
   * 清单未完成而剩余工作由子 agent 执行时，本轮结束是正确的：回执到达后会开始新的一轮。
   * 保持本轮的后果已实测：模型执行无关操作（读取磁盘、读取会话历史），连续两条回复之间
   * 没有 user 消息，deepseek 思考模式随即返回 400。
   */
  test('清单未完成但有子 agent 运行中：end_turn 照常结束，不插入自动继续提示', async () => {
    const inner = fakeAdapter(Array.from({ length: 5 }, () => null))
    let requests = 0
    const adapter: LlmAdapter = {
      ...inner,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        requests++
        yield* inner.stream(req)
      },
    }
    const delegate: DelegatePort = {
      compact: async () => {
        throw new Error('本用例不应压缩子会话')
      },
      resolveModel: (name) => ({ provider: 'p', model: name, effortLevels: [] }),
      targets: async () => ({ roles: [], clis: [] }),
      subagents: async () => [],
      dispatch: async () => ({ ok: true, subagentId: 'cv_child', name: '审查员', kind: 'temp' }),
      runGraph: async () => ({ ok: true }),
      inflight: () => [{ name: '审查员' }],
      awaitReceipt: async () => 'idle' as const,
      stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([
          provide(DelegatePort, delegate),
          provide(TodoPort, { read: () => structuredClone(unfinished) }),
        ]).get,
      }),
    })
    const finished = await runToEnd(loop, { runId: 'rn_todos_delegated' })
    expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
    expect(requests).toBe(1)
  })

  /**
   * 自动继续提示写入 transcript，此后每次请求都在原位置携带它：若只附加一次，再下一次请求的
   * 前缀与产生该轮响应时不同，该轮之后的思考块会被 provider 作废。
   * DeepSeek 的推理正文照常随每条 assistant 消息回传。
   */
  test('待办检查的自动继续提示保留在历史原位，推理正文照常回传', async () => {
    const inner = fakeAdapter([null, null, null], 'deepseek-flash')
    const seen: (string | undefined)[][] = []
    const shapes: string[][] = []
    const adapter: LlmAdapter = {
      ...inner,
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        shapes.push(req.messages.map((m) => m.role))
        seen.push(req.messages.filter((m) => m.role === 'assistant').map((m) => m.reasoningContent))
        yield { type: 'request_prepared', measuredInputTokens: 1 }
        yield { type: 'response_started', headersAt: Date.now() }
        yield { type: 'thinking_delta', delta: '想一想', at: Date.now() }
        yield { type: 'text_delta', delta: '完成', at: Date.now() }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: '' }
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => ({
        ...baseCtx(runId),
        port: new Ports([provide(TodoPort, { read: () => structuredClone(unfinished) })]).get,
      }),
    })
    await runToEnd(loop, { runId: 'rn_todos_reasoning' })
    expect(seen[1]).toEqual(['想一想'])
    expect(seen[2]).toEqual(['想一想', '想一想'])
    // 第一次自动继续的提示在第三次请求中仍在原位；第二次自动继续时无进展判据先发出重复告警，
    // 待办提示位于其后，各占一条。
    expect(shapes[1]).toEqual(['assistant', 'user'])
    expect(shapes[2]).toEqual(['assistant', 'user', 'assistant', 'user', 'user'])
  })

  test('没有清单或清单全部完成，保留一次正常 completed', async () => {
    const cases: Array<{ runId: string; todos?: TodoItem[] }> = [
      { runId: 'rn_no_todos' },
      {
        runId: 'rn_done_todos',
        todos: [{ id: 'todo_done', content: '已经完成', status: 'completed' }],
      },
    ]

    for (const item of cases) {
      let requests = 0
      const inner = fakeAdapter([null])
      const adapter: LlmAdapter = {
        ...inner,
        async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
          requests++
          yield* inner.stream(req)
        },
      }
      const loop = new AgentLoop({
        adapter,
        registry: new ToolRegistry(),
        systemPrompt: 'sys',
        persist: noopPersistence(),
        makeToolContext: (runId) => ({
          ...baseCtx(runId),
          port: new Ports(
            item.todos ? [provide(TodoPort, { read: () => structuredClone(item.todos!) })] : [],
          ).get,
        }),
      })

      const finished = await runToEnd(loop, { runId: item.runId })
      expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
      expect(requests).toBe(1)
    }
  })

  test('执行超过 120 轮仍不终止，直到任务完成', async () => {
    const registry = new ToolRegistry()
    let executed = 0
    registry.register({
      name: 'advance',
      description: '每轮推进一次长任务。',
      parameters: {
        type: 'object',
        properties: { index: { type: 'number' } },
        required: ['index'],
        additionalProperties: false,
      },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        executed++
        return { status: 'success', message: `推进到 ${executed}` }
      },
    })
    const turns: (WireToolCall[] | null)[] = [
      ...Array.from({ length: 121 }, (_, index) => [call('advance', { index })]),
      null,
    ]
    const loop = new AgentLoop({
      adapter: fakeAdapter(turns),
      registry,
      systemPrompt: 'sys',
      persist: noopPersistence(),
      makeToolContext: (runId) => baseCtx(runId),
    })

    const finished = await runToEnd(loop, { runId: 'rn_beyond_old_limit' })
    expect(finished.type === 'run.finished' && finished.stopReason).toBe('completed')
    expect(executed).toBe(121)
  })
})

/**
 * 思考强度从 `RunInput` 传递到 `ChatRequest`。
 *
 * 这是该链路的最后一步，也最容易遗漏：两端都有类型，
 * 中间遗漏一个字段不会产生任何报错，只会使选择 max 与选择 low 的效果相同。
 */

describe('provider 声明调用工具但未解析出任何调用', () => {
  /**
   * 复现的是原始失败形状（会话 `cv_0mszld8o60000yi2u5m`）：一轮零工具调用、
   * `run` 记为正常完成、账本中无法查到原因，界面上只有模型声称已完成。
   *
   * 反向断言比正向断言更重要：原有的错误结果必须无法再现。只断言新分支被命中时，
   * 若 `completed` 被重新加回作为后备结果，本测试仍然通过。
   */
  test('记为故障而不是完成，且 provider 的原始终止原因写入账本', async () => {
    const settled: { status: string; finishReason: string | undefined }[] = []
    const persist = noopPersistence()
    persist.settleRequest = (_id, status, _usage, _code, finishReason) => {
      settled.push({ status, finishReason })
    }

    const loop = new AgentLoop({
      adapter: {
        kind: 'openai_chat_completions',
        transmits: { effort: false },
        spec: lookupModel('deepseek-v4-flash', 'openai_chat_completions'),
        // provider 返回 tool_calls，但整轮没有任何 tool_calls 事件：
        // 第三方接口将非流式响应强制转为 SSE、或名称分片丢失时都是这种形状。
        async *stream(): AsyncGenerator<ProviderEvent, void, unknown> {
          yield { type: 'request_prepared', measuredInputTokens: 10 }
          yield { type: 'text_delta', delta: '我这就去执行', at: Date.now() }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: 'tool_calls' }
        },
      },
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => baseCtx(runId),
    })

    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId: 'rn_nocalls' as never,
      history: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }

    const finished = events.find((e) => e.type === 'run.finished')
    // 原有的错误结果是 completed，必须无法再现。
    expect(finished && 'stopReason' in finished && finished.stopReason).not.toBe('completed')
    expect(finished && 'stopReason' in finished && finished.stopReason).toBe('provider_error')
    // 故障在界面上显示，不只记录在账本中。
    expect(events.some((e) => e.type === 'run.error')).toBe(true)
    // provider 的原始终止原因写入账本：缺少它时无法区分回答完毕与要求调用工具。
    expect(settled.at(-1)?.finishReason).toBe('tool_calls')
  })
})

describe('模型服务计入的输入量远低于发送量', () => {
  /**
   * 原始失败形状（会话 `cv_0mwhvym0h00006fnh80`）：发送约 54 万 token 的历史，第三方接口只处理系统提示词、工具定义与最后一条
   * 用户消息，回报约 3 万。该回执被当作占用读数（输入框显示 3.1%），模型在缺少历史的情况下继续修改文件。
   */
  function run(reported: (estimated: number) => number) {
    const executed: string[] = []
    const anchored: (boolean | undefined)[] = []
    const persist = noopPersistence()
    persist.settleRequest = (_id, _status, _usage, _code, _finish, _message, isAnchor) => {
      anchored.push(isAnchor)
    }
    const registry = new ToolRegistry()
    registry.register({
      name: 'edit',
      description: '修改文件。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        executed.push('edit')
        return { status: 'success', message: 'ok' }
      },
    })
    const base = fakeAdapter([[call('edit')], null])
    const adapter: LlmAdapter = {
      ...base,
      async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        const estimated = estimateRequest(req, base.spec.density)
        for await (const ev of base.stream(req)) {
          yield ev.type === 'usage'
            ? { ...ev, usage: { ...ev.usage, inputTokens: reported(estimated) } }
            : ev
        }
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => baseCtx(runId),
    })
    return (async () => {
      const events: AgentEvent[] = []
      for await (const ev of loop.run({
        compactPercent: 80,
        runId: 'rn_dropped' as never,
        history: [{ role: 'user', content: '甲'.repeat(500_000) }],
        signal: new AbortController().signal,
      })) {
        events.push(ev)
      }
      return { events, executed, anchored }
    })()
  }

  test('回报约为发送量的 6%：工具调用不执行，本轮以 provider_error 停止，回执不作为读数', async () => {
    const { events, executed, anchored } = await run((estimated) => Math.round(estimated * 0.06))
    expect(executed).toEqual([])
    expect(anchored[0]).toBe(false)
    const error = events.find((e) => e.type === 'run.error')
    expect(error && 'message' in error && error.message).toContain('会话历史未完整送达模型')
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished && 'stopReason' in finished && finished.stopReason).toBe('provider_error')
  })

  test('回报为发送量的 0.35（正常回执的最小比值）：照常执行并作为读数', async () => {
    const { events, executed, anchored } = await run((estimated) => Math.round(estimated * 0.35))
    expect(executed).toEqual(['edit'])
    expect(anchored[0]).toBe(true)
    expect(events.some((e) => e.type === 'run.error')).toBe(false)
  })
})

describe('模型服务计入的输入量低于锚点请求', () => {
  /**
   * 原始失败形状（会话 `cv_0mx0gxhw80000zhj2j8`）：回报平稳增长至 166,732，下一次请求内容只增加约 1,200，回报降为 92,477，
   * 约为估算的 0.48，高于按估算的下限；模型在缺少前文的情况下重做任务，31 次请求之后才停止。
   */
  function run(
    reported: (estimated: number, head: number, index: number) => number,
    anchor?: { prompt: number; measured: (estimated: number) => number },
  ) {
    const executed: string[] = []
    const anchored: (boolean | undefined)[] = []
    const persist = noopPersistence()
    persist.settleRequest = (_id, _status, _usage, _code, _finish, _message, isAnchor) => {
      anchored.push(isAnchor)
    }
    const registry = new ToolRegistry()
    registry.register({
      name: 'edit',
      description: `修改文件。${'说明'.repeat(8_000)}`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '创建',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: 'internal_control',
      async fn() {
        executed.push('edit')
        return { status: 'success', message: 'ok' }
      },
    })
    const base = fakeAdapter([[call('edit')], [call('edit')], null])
    const history = [{ role: 'user' as const, content: '甲'.repeat(150_000) }]
    let index = 0
    const adapter: LlmAdapter = {
      ...base,
      async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
        const estimated = estimateRequest(req, base.spec.density)
        const head = estimateRequest({ ...req, messages: [] }, base.spec.density)
        const i = index++
        for await (const ev of base.stream(req)) {
          yield ev.type === 'usage'
            ? { ...ev, usage: { ...ev.usage, inputTokens: reported(estimated, head, i) } }
            : ev
        }
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      persist,
      makeToolContext: (runId) => baseCtx(runId),
    })
    return (async () => {
      const first = estimateRequest(
        {
          model: base.spec.id,
          system: [{ text: 'sys' }],
          messages: history,
          tools: [],
        } as unknown as ChatRequest,
        base.spec.density,
      )
      const events: AgentEvent[] = []
      for await (const ev of loop.run({
        compactPercent: 80,
        runId: 'rn_anchor_drop' as never,
        history,
        signal: new AbortController().signal,
        ...(anchor
          ? {
              anchor: {
                tokens: anchor.prompt,
                prompt: anchor.prompt,
                measured: anchor.measured(first),
                throughMessageId: null,
                model: base.spec.id,
                headTokens: 0,
                envelopeFingerprint: null,
              },
            }
          : {}),
      })) {
        events.push(ev)
      }
      const error = events.find((e) => e.type === 'run.error')
      const finished = events.find((e) => e.type === 'run.finished')
      return {
        executed,
        anchored,
        message: error && 'message' in error ? error.message : null,
        stopReason: finished && 'stopReason' in finished ? finished.stopReason : null,
      }
    })()
  }

  test('内容只追加而回报由估算的 0.87 降至 0.48：第二次的工具调用不执行，本轮停止并写明前后两个计入量', async () => {
    const r = await run((estimated, _head, i) => Math.round(estimated * (i === 0 ? 0.87 : 0.48)))
    expect(r.executed).toEqual(['edit'])
    expect(r.anchored).toEqual([true, false])
    expect(r.stopReason).toBe('provider_error')
    expect(r.message).toMatch(
      /^模型服务计入的输入由 [\d,]+ token 降至 [\d,]+ token，会话历史未完整送达模型$/,
    )
  })

  test('只少计系统提示词与工具定义：照常执行', async () => {
    const r = await run((estimated, head, i) => Math.round(estimated * 0.95) - (i === 1 ? head : 0))
    expect(r.executed).toEqual(['edit', 'edit'])
    expect(r.message).toBeNull()
  })

  /**
   * 原始失败形状（2026-12-07 15:43 日志）：锚点请求计入约为估算的 1.4 倍，下一次请求如实计入，为估算的 1.16 倍，
   * 仍低于锚点下限，被判为未送达并触发压缩。本次回报不低于按本地估算的完整送达线时，不按锚点判定。
   */
  test('锚点请求多计、本次回报与估算相当：照常执行，本次回报作为新锚点', async () => {
    const r = await run((estimated, _head, i) => Math.round(estimated * (i === 0 ? 1.4 : 0.99)))
    expect(r.executed).toEqual(['edit', 'edit'])
    expect(r.anchored).toEqual([true, true, true])
    expect(r.message).toBeNull()
  })

  /**
   * 2026-12-10 15:02 日志：锚点请求计入为估算的 1.22 倍；下一次估算 357,050、系统提示与工具 14,910，
   * 回报 309,196，为其余部分的 0.904，低于减 1 万的送达线 332,140。
   */
  test('锚点请求多计、本次回报为历史估算的 0.9：照常执行', async () => {
    const r = await run((estimated, head, i) =>
      i === 0 ? Math.round(estimated * 1.22) : Math.round((estimated - head) * 0.904),
    )
    expect(r.executed).toEqual(['edit', 'edit'])
    expect(r.message).toBeNull()
  })

  /**
   * 2026-12-07 02:50 MiniMax M4 日志：内容只追加，回报较上一次少约 5 万，按实测计数档为其余部分的 0.72。
   * 送达线放宽到 0.7 时该次被采信，响应基于残缺历史。
   */
  test('锚点正常、本次回报为历史估算的 0.72：判为未送达并停止', async () => {
    const r = await run((estimated, head, i) =>
      i === 0 ? Math.round(estimated * 0.99) : Math.round((estimated - head) * 0.72),
    )
    expect(r.executed).toEqual(['edit'])
    expect(r.anchored).toEqual([true, false])
    expect(r.stopReason).toBe('provider_error')
  })

  test('跨轮的锚点同样适用：本轮第一次请求的回报低于前一轮锚点请求时停止', async () => {
    const r = await run((estimated) => Math.round(estimated * 0.48), {
      prompt: 200_000,
      measured: (first) => first - 1_000,
    })
    expect(r.executed).toEqual([])
    expect(r.stopReason).toBe('provider_error')
  })

  test('本轮估算小于锚点请求（内容已缩减）时不与锚点比较', async () => {
    const r = await run((estimated) => Math.round(estimated * 0.48), {
      prompt: 200_000,
      measured: (first) => first + 50_000,
    })
    expect(r.executed).toEqual(['edit', 'edit'])
    expect(r.message).toBeNull()
  })

  test('接口明确拒答且输入量骤降时保留拒答原文，不以压缩重发', async () => {
    const adapter = fakeAdapter([])
    const reason = '接口拒绝了本次请求。'
    adapter.stream = async function* () {
      yield {
        type: 'usage',
        usage: {
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          source: 'provider',
        },
      }
      yield {
        type: 'done',
        stopReason: 'refusal',
        rawStopReason: 'refusal',
        refusal: { category: null, explanation: reason },
      }
    }
    const recovery: string[] = []
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      persist: noopPersistence(),
      makeToolContext: baseCtx,
      systemPrompt: 'sys',
      compaction: {
        project: (h) => h,
        run: async (input) => {
          recovery.push(input.trigger)
          return { status: 'skipped', reasonCode: 'nothing_to_fold' }
        },
      },
    })
    const events = []
    for await (const event of loop.run({
      runId: 'rn_refusal' as RunId,
      compactPercent: 90,
      history: [{ role: 'user', content: '对照材料。'.repeat(12000) }],
      signal: new AbortController().signal,
    }))
      events.push(event)
    expect(events.find((e) => e.type === 'run.error')).toMatchObject({ message: reason })
    expect(recovery).toEqual([])
  })

  test('计入输入骤降且可压缩时：丢弃残缺响应，自动压缩一次并重发成功', async () => {
    let compacted = false
    let compactCalls = 0
    const seenMessages: number[] = []
    const executed: string[] = []
    let turn = 0
    const adapter: LlmAdapter = {
      kind: 'openai_responses',
      spec: { ...fakeAdapter([]).spec, contextWindow: 1_000_000 },
      transmits: { effort: false },
      async *stream(req): AsyncGenerator<ProviderEvent, void, unknown> {
        turn++
        seenMessages.push(req.messages.length)
        const est = estimateRequest(req, adapter.spec.density)
        yield { type: 'request_prepared', measuredInputTokens: est }
        if (turn === 1) {
          // 模拟上游截断历史：只计入 6%，并给出残缺文本与工具调用
          yield { type: 'text_delta', delta: '残缺回复', at: Date.now() }
          yield {
            type: 'tool_calls',
            calls: [{ id: 'c_bad', name: 'edit', arguments: {} }],
            at: Date.now(),
          }
          yield {
            type: 'usage',
            usage: {
              inputTokens: Math.round(est * 0.06),
              outputTokens: 20,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              source: 'provider',
            },
          }
          yield { type: 'done', stopReason: 'tool_use', rawStopReason: 'tool_use' }
          return
        }
        // 压缩后重发：正常计入并完成
        expect(req.messages.some((m) => String(m.content).includes('残缺回复'))).toBe(false)
        yield { type: 'text_delta', delta: '恢复完成', at: Date.now() }
        yield {
          type: 'usage',
          usage: {
            inputTokens: est,
            outputTokens: 15,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            source: 'provider',
          },
        }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'stop' }
      },
    }
    const registry = new ToolRegistry()
    registry.register({
      name: 'edit',
      description: '编辑',
      category: 'files',
      facet: '文件',
      summary: '编辑',
      verb: '修改',
      permissionEffect: 'write',
      parameters: { type: 'object', properties: {} },
      fn: async () => {
        executed.push('edit')
        return { status: 'success', executed: true, message: 'ok' }
      },
    })
    const longHistory: WireMessage[] = [
      { role: 'user', content: '甲'.repeat(400_000), _group: 'historyMessages' },
      { role: 'assistant', content: '乙'.repeat(200_000), _group: 'historyMessages' },
      { role: 'user', content: '继续处理', _group: 'historyMessages' },
    ]
    const loop = new AgentLoop({
      adapter,
      registry,
      systemPrompt: 'sys',
      makeToolContext: baseCtx,
      persist: noopPersistence(),
      compaction: {
        project: (messages) =>
          compacted
            ? [{ role: 'user', content: '压缩后的简要历史', _group: 'historyMessages' }]
            : messages,
        run: async () => {
          compactCalls++
          compacted = true
          return {
            status: 'compacted',
            summarized: true,
            manifest: {
              revision: 1,
              createdAt: Date.now(),
              compactedMessageCount: 2,
              summaries: [],
              facts: {
                filesTouched: [],
                openItems: [],
                userConstraints: [],
              },
            },
          }
        },
      },
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      runId: 'rn_drop_recover' as RunId,
      history: longHistory,
      compactPercent: 80,
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    expect(compactCalls).toBe(1)
    expect(executed).toEqual([])
    expect(seenMessages).toEqual([3, 1])
    expect(events.some((e) => e.type === 'compaction' && e.phase === 'done')).toBe(true)
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished && 'stopReason' in finished && finished.stopReason).toBe('completed')
  })

  test('计入输入骤降压缩重发后再次骤降：只恢复一次，不无限循环并报 provider_error', async () => {
    let compacted = false
    let compactCalls = 0
    const adapter: LlmAdapter = {
      kind: 'openai_responses',
      spec: { ...fakeAdapter([]).spec, contextWindow: 1_000_000 },
      transmits: { effort: false },
      async *stream(req) {
        const est = estimateRequest(req, adapter.spec.density)
        yield { type: 'request_prepared', measuredInputTokens: est }
        yield {
          type: 'usage',
          usage: {
            inputTokens: Math.round(est * 0.05),
            outputTokens: 10,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            source: 'provider',
          },
        }
        yield { type: 'done', stopReason: 'end_turn', rawStopReason: 'stop' }
      },
    }
    const loop = new AgentLoop({
      adapter,
      registry: new ToolRegistry(),
      systemPrompt: 'sys',
      makeToolContext: baseCtx,
      persist: noopPersistence(),
      compaction: {
        project: (messages) =>
          compacted
            ? [{ role: 'user', content: '甲'.repeat(200_000), _group: 'historyMessages' }]
            : messages,
        run: async () => {
          compactCalls++
          compacted = true
          return {
            status: 'compacted',
            summarized: true,
            manifest: {
              revision: 1,
              createdAt: Date.now(),
              compactedMessageCount: 2,
              summaries: [],
              facts: {
                filesTouched: [],
                openItems: [],
                userConstraints: [],
              },
            },
          }
        },
      },
    })
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      runId: 'rn_drop_once' as RunId,
      history: [{ role: 'user', content: '甲'.repeat(500_000), _group: 'historyMessages' }],
      compactPercent: 80,
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }
    expect(compactCalls).toBe(1)
    const error = events.find((e) => e.type === 'run.error')
    expect(error && 'message' in error && error.message).toContain('会话历史未完整送达模型')
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished && 'stopReason' in finished && finished.stopReason).toBe('provider_error')
  })
})
