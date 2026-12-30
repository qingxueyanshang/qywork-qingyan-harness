/**
 * 覆盖 `Transcript.tsx`、`transcript/` 下的全部文件（行组件、卡片、读数条、`conversation-scroll.ts`）
 * 与 `lib/workflow-layout.ts`。首要锁定正文块的重渲染判据。
 *
 * 锁定的原始失败形状：会话流每追加一条（工具启动、用户消息、收尾读数），
 * 已定稿的每段正文都重新执行一次 markdown 并整段替换 innerHTML。成因是
 * `streaming` 读取全局状态（忙闲 + 末项 id），而 effect 按依赖是否通知决定是否重新执行，
 * 不按取值是否变化。逐帧实测（真实服务端与前端，两轮四步）：一段 80 个节点的
 * 正文在定稿后被整段重建 9 次，其中 5 次集中在收尾的同一毫秒内。
 *
 * 判据为节点身份：innerHTML 被重新赋值时，原有的子节点对象不再存在。
 * 流式转为定稿时的一次重渲染属于预期，因此基准取在其后。
 *
 * 本文件另外锁定三项依赖 DOM 的行为：工具图片的回放、编排画布与展开态的归属、
 * 回执不渲染；只有子 agent 运行时，收尾条之外没有第二条读数条。
 * 运行条另覆盖轮次开始时的交接：耗时列保留位置，开始时刻到达后不显示负耗时。
 * 另覆盖读数条报错的悬停全文与失败工具调用的展开内容，以及回看到顶部时加载更早一页。
 *
 * DOM 在本文件中注册、用后注销，使用动态 import 的原因同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, jest, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { DEFAULT_UI_PREFERENCES } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

test('图片投递提示与损坏文件独立显示，执行结束不随工具组折叠', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const host = document.createElement('div')
  const tool = {
    kind: 'tool',
    text: '',
    toolName: 'read_file',
    status: 'success',
    action: { head: '文件读写', verb: '读取', object: 'a.png' },
  }
  const message = '图片无法读取，未发送：bad.png'
  const items = [
    { ...tool, id: 'a' },
    { ...tool, id: 'b' },
    {
      ...tool,
      id: 'c',
      status: 'failure',
      outcome: { errorKind: 'invalid_image', message: '无法解码' },
    },
    { kind: 'imageWarning', id: 'd', text: message },
  ]
  const dispose = render(() => <TranscriptRows items={items as never} live={() => false} />, host)
  try {
    const warning = host.querySelector('.image-warning')!
    expect(warning.textContent).toBe(message)
    expect(warning.getAttribute('data-tip')).toBe(message)
    expect(warning.closest('details')).toBeNull()
    expect(host.textContent).toContain('图片无法解码，未发送')
    expect(host.textContent).toContain('文件读写 2 次')
  } finally {
    dispose()
  }
})

test('压缩提示只有原文和后置进度条，阶段变化不增加说明文字', async () => {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const item = (phase: string, stage?: string) => ({
    id: 'cmp_rn_progress_1',
    kind: 'compaction',
    text: '',
    compaction: { runId: 'rn_progress', phase, stage },
  })
  const [items, setItems] = createSignal([item('started', 'summarizing')])
  const host = document.createElement('div')
  const dispose = render(() => <TranscriptRows items={items() as never} />, host)
  try {
    const row = host.querySelector('.compaction')!
    expect(row.textContent).toBe('正在压缩上下文')
    expect(row.querySelector('svg')).toBeNull()
    expect(row.firstElementChild?.textContent).toBe('正在压缩上下文')
    expect(row.lastElementChild?.getAttribute('role')).toBe('progressbar')
    expect(row.querySelectorAll('.complete')).toHaveLength(1)
    setItems([item('started', 'saving')])
    expect(host.querySelectorAll('.compaction-progress .complete')).toHaveLength(2)
    expect(host.textContent).toBe('正在压缩上下文')
    setItems([item('done')])
    expect(host.querySelector('[role="progressbar"]')).toBeNull()
    expect(host.textContent).toBe('上下文已压缩')
  } finally {
    dispose()
  }
})

test('压缩行区分收纳与失败，显示简短原因并保留悬停全文', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const { Tooltip } = await import('./Tooltip.tsx')
  const account = 'HTTP 403 禁止访问：Insufficient account balance'
  const cases = [
    ['done', 'summary_error', account, '上下文已收纳，摘要失败：接口余额不足'],
    ['done', 'insufficient_quota', account, '上下文已收纳，摘要失败：接口余额不足'],
    ['done', 'summary_error', '请求超时，120 秒未收到响应', '上下文已收纳，摘要失败：请求超时'],
    [
      'done',
      'summary_error',
      'HTTP 400 请求无效：请求内容触发安全策略，已被拦截',
      '上下文已收纳，摘要失败：请求触发安全策略',
    ],
    ['failed', 'insufficient_quota', account, '压缩失败：接口余额不足'],
    ['failed', 'auth_failed', 'HTTP 401 未授权：Invalid API key', '压缩失败：身份验证或授权失败'],
    ['done', undefined, undefined, '上下文已收纳，未调用模型'],
  ] as const
  for (const [phase, reasonCode, message, label] of cases) {
    const host = document.createElement('div')
    const items = [
      {
        id: 'cmp_rn_1',
        kind: 'compaction',
        text: '',
        compaction: {
          runId: 'rn',
          phase,
          reasonCode,
          message,
          summarized: false,
        },
      },
    ]
    const dispose = render(() => <TranscriptRows items={items as never} />, host)
    try {
      expect(host.textContent).toBe(label)
      expect(host.querySelectorAll('.compaction')).toHaveLength(1)
      expect(host.querySelector('.compaction.failed') !== null).toBe(phase === 'failed')
      const target = host.querySelector('.compaction .truncate')!
      expect(target.getAttribute('data-tip')).toBe(message ?? null)
      if (message === account && reasonCode === 'summary_error') {
        const tips = document.createElement('div')
        document.body.append(host, tips)
        const close = render(Tooltip, tips)
        jest.useFakeTimers()
        try {
          target.dispatchEvent(
            new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }),
          )
          jest.advanceTimersByTime(400)
          expect(tips.querySelector('.tooltip.show')?.textContent).toBe(account)
        } finally {
          jest.useRealTimers()
          close()
          tips.remove()
          host.remove()
        }
      }
    } finally {
      dispose()
    }
  }
})

const resizeCallbacks = new Map<Element, ResizeObserverCallback>()

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 右侧面板的标签页按项目分别记录，从图卡片打开子会话与 CLI 页需要存在当前项目。
  const store = await import('../lib/store/index.ts')
  const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
  receivePreferences(DEFAULT_UI_PREFERENCES)
  store.setWorkspace({ id: 'ws_transcript', root: 'C:/ws', name: 'ws' })
  // happy-dom 不提供 ResizeObserver，而会话流的贴底跟随依赖它。
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    private readonly targets: Element[] = []

    constructor(private readonly callback: ResizeObserverCallback) {}

    observe(target: Element): void {
      this.targets.push(target)
      resizeCallbacks.set(target, this.callback)
    }

    disconnect(): void {
      for (const target of this.targets) resizeCallbacks.delete(target)
    }
  }
})
afterAll(async () => {
  await resetStore()
  await GlobalRegistrator.unregister()
})
/**
 * store 是模块级单例，`bun test` 在一个进程中运行全部文件，因此本文件修改过的字段必须恢复原值，
 * 否则其他文件中断言字段为空的测试会随文件顺序随机失败。
 */
async function resetStore() {
  const store = await import('../lib/store/index.ts')
  store.setWorkspace(null)
  store.setState({
    activeConversation: null,
    busyConversations: [],
    views: {},
    todos: [],
    fileVersion: 0,
    fileChanges: [],
    lastRunId: null,
  })
}

test('运行面板取得迟报实扣时，已显示的对话收尾条同步更新，不必重新打开会话', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const { readConversationUsage } = await import('../lib/conversation-usage.ts')
  const id = 'cv_late_charge'
  const original = store.client.api
  let amount: number | undefined
  let reads = 0
  ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => {
    reads++
    return {
      totals: { cost: {} },
      entries: [],
      cloud: { runs: amount === undefined ? {} : { rn_late: amount }, requests: {} },
    }
  }
  store.openView(id)
  store.setState({ activeConversation: id })
  store.setState('views', id, 'transcript', [
    {
      id: 'run_rn_late',
      kind: 'run',
      text: '',
      run: {
        runId: 'rn_late',
        stopReason: 'completed',
        startedAt: 1,
        endedAt: 2,
        errorMessage: null,
        usage: {
          currency: 'CREDIT',
          cost: 0,
          inputTokens: 100,
          outputTokens: 10,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          turns: [],
        },
      },
    },
  ])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host)
  try {
    await until(() => reads > 0 && !!host.querySelector('.run-strip'), '首次读取完成')
    expect(host.querySelector('.run-cost')).toBeNull()
    amount = 0.65
    await readConversationUsage('cv_other')
    expect(host.querySelector('.run-cost')).toBeNull()
    await readConversationUsage(id)
    expect(host.querySelector('.run-cost')?.textContent).toBe('0.65 积分')
  } finally {
    dispose()
    host.remove()
    store.client.api = original
    store.dropView(id)
    store.setState({ activeConversation: null })
  }
})

describe('会话流自动核对', () => {
  type Usage = import('@qywork/core').RunUsage
  type Cloud = import('@qywork/core').ConversationUsageResponse['cloud']
  const id = 'cv_charges'
  const rid = 'rn_live'
  const tick = async (ms = 0) => {
    jest.advanceTimersByTime(ms)
    await new Promise((resolve) => setImmediate(resolve))
  }
  const usage = (...hits: (number | null)[]): Usage => ({
    currency: 'CREDIT',
    cost: 0,
    inputTokens: hits.reduce<number>((n, k) => n + (k === null ? 0 : 100 - k), 0),
    outputTokens: hits.filter((k) => k !== null).length * 4,
    cachedTokens: hits.reduce<number>((n, k) => n + (k ?? 0), 0),
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    turns: hits.map((cached, i) => ({
      cloudAttemptId: `p${i + 1}`,
      turnIndex: i,
      at: Date.now() - 1000 + i,
      input: 100 - (cached ?? 0),
      output: 4,
      cached,
      cacheWrite: 0,
      reasoning: 0,
      source: cached === null ? 'estimated' : 'provider',
      usageStatus: cached === null ? 'pending' : 'ok',
      costUsd: null,
    })),
  })
  const first = { runs: { [rid]: 0.03 }, requests: { p1: 0.03 } }
  async function mount() {
    const store = await import('../lib/store/index.ts')
    const { CLOUD_PROVIDER } = await import('@qywork/core')
    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const api = store.client.api
    const previous = {
      activeConversation: store.state.activeConversation,
      busyConversations: store.state.busyConversations,
      conversations: store.state.conversations,
      connection: store.state.connection,
      lastRunId: store.state.lastRunId,
    }
    const data = {
      cloud: undefined as Cloud,
      page: null as unknown,
      reads: 0,
      hold: null as Promise<void> | null,
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (path.endsWith('/usage')) {
        data.reads++
        const cloud = data.cloud
        if (data.hold) await data.hold
        const totals = { ...usage(), entries: 0, cost: {} }
        return { totals, entries: [], cloud }
      }
      if (path.startsWith('/api/usage?')) return { totals: { cost: {} } }
      if (path.endsWith('/runs')) {
        const view = store.viewOf(id)
        const current =
          view.usage ?? view.transcript.findLast((item) => item.run?.runId === rid)?.run?.usage
        return { runs: current ? page(current, !view.usage).runs : [], childRuns: [] }
      }
      if (path.endsWith('/requests')) {
        return { requests: [], tools: [], compactions: [], compactionMs: 0 }
      }
      if (path.includes('/history')) return data.page
      if (path.includes('/queue')) return { commands: [], goal: null, queue: [] }
      return { context: null, turns: [] }
    }
    jest.useFakeTimers()
    const ids = [id, 'cv_other_charges']
    for (const cid of ids) store.openView(cid)
    store.setState({
      activeConversation: id,
      busyConversations: ids,
      connection: 'ready',
      conversations: ids.map((id) => ({ id, provider: CLOUD_PROVIDER })) as never,
    })
    let seq = 0
    const event = (event: unknown, conversationId = id) =>
      store.applyEvent({ seq: ++seq, at: Date.now(), conversationId, event } as never)
    const start = (runId: string, cid = id) =>
      event(
        {
          type: 'run.started',
          runId,
          startedAt: Date.now(),
          userMessageId: 'ms_a',
          userMessage: { content: '测试', attachments: [] },
        },
        cid,
      )
    const send = (usage: Usage, runId = rid, settlement = false, cid = id) =>
      event({ type: 'usage', runId, usage, settlement }, cid)
    const page = (usage: Usage, finished = false) => ({
      messages: [{ id: 'ms_a', role: 'user', content: '测试', attachments: [], createdAt: 1 }],
      runs: [
        {
          id: rid,
          usage,
          provider: CLOUD_PROVIDER,
          userMessageId: 'ms_a',
          createdAt: 1,
          finishedAt: finished ? 2 : null,
          stopReason: finished ? 'completed' : null,
          errorMessage: null,
        },
      ],
      live: { runId: finished ? null : rid, seq: ++seq, request: null },
      steps: [],
      todos: [],
      workflowStarts: [],
      earlierTurns: [],
      nextCursor: null,
    })
    start(rid)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <Transcript />, host)
    const live = () => host.querySelector('.run-strip:not(.done)')
    const fee = () => live()?.querySelector('.run-cost')?.textContent
    const close = () => {
      dispose()
      host.remove()
      jest.useRealTimers()
      store.client.api = api
      for (const cid of ids) store.dropView(cid)
      store.setState(previous)
    }
    return { store, data, start, send, event, page, host, live, fee, close }
  }

  test('隐藏金额时自接 API 的实时费用不可见，恢复时显示最新小计', async () => {
    const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
    const { send, live, fee, close } = await mount()
    try {
      const bill: Usage = {
        ...usage(),
        currency: 'USD',
        cost: 0.01,
        inputTokens: 10,
        outputTokens: 5,
      }
      send(bill)
      expect(fee()).toBe('$0.01')
      receivePreferences({ ...DEFAULT_UI_PREFERENCES, hideChatCredits: true })
      expect(fee()).toBeUndefined()
      send({ ...bill, cost: 0.04, outputTokens: 20 })
      expect(live()?.textContent).toContain('↓10 ↑20')
      expect(fee()).toBeUndefined()
      receivePreferences(DEFAULT_UI_PREFERENCES)
      expect(fee()).toBe('$0.04')
    } finally {
      receivePreferences(DEFAULT_UI_PREFERENCES)
      close()
    }
  })

  test('隐藏金额保留其他实时读数，切换会话后仍生效，恢复时显示隐藏期间的结算', async () => {
    const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
    const { store, data, send, event, start, page, host, live, fee, close } = await mount()
    try {
      data.cloud = first
      send(usage(70))
      event({ type: 'run.request', runId: rid, requestId: 'p2', phase: 'sent', at: Date.now() })
      event({ type: 'thinking.delta', runId: rid, stepId: 'th', delta: '思考', at: Date.now() })
      await tick(1000)
      const bar = live()!
      const text = bar.textContent!
      expect(text).toContain('0.03 积分命中 70.00%正在思考…')
      receivePreferences({ ...DEFAULT_UI_PREFERENCES, hideChatCredits: true })
      expect(live()).toBe(bar)
      expect(fee()).toBeUndefined()
      expect(bar.textContent).toBe(text.replace('0.03 积分', ''))
      const paid = usage(70, 80)
      paid.cost = 0.05
      Object.assign(paid.turns[0]!, { costUsd: 0.03, chargeEstimated: false })
      Object.assign(paid.turns[1]!, { costUsd: 0.02, chargeEstimated: false })
      event({ type: 'run.finished', runId: rid, usage: paid, stopReason: 'completed' })
      expect(host.querySelector('.run-strip.done .run-cost')).toBeNull()
      const other = 'cv_other_charges'
      store.setState('activeConversation', other)
      start('rn_other', other)
      data.cloud = { runs: { rn_other: 0.02 }, requests: { p1: 0.02 } }
      send(usage(90), 'rn_other', false, other)
      await tick()
      expect(live()?.textContent).toContain('命中 90.00%')
      expect(fee()).toBeUndefined()
      data.page = page(paid, true)
      await store.selectConversation(id)
      const history = host.querySelector('.run-strip.done')!
      expect(history.textContent).toContain('命中 80.00%')
      expect(history.querySelector('.run-cost')).toBeNull()
      receivePreferences(DEFAULT_UI_PREFERENCES)
      expect(history.querySelector('.run-cost')?.textContent).toBe('0.05 积分')
    } finally {
      receivePreferences(DEFAULT_UI_PREFERENCES)
      close()
    }
  })

  test('最后一段回复交接收尾读数时保留同一条，重连先收到空闲快照也不留空', async () => {
    for (const reconnect of [false, true]) {
      const { store, event, host, live, send, start, close } = await mount()
      try {
        const u = usage(70)
        const bar = live()!
        const blocks = bar.querySelector('.run-galaxy')
        event({ type: 'text.delta', stepId: 'last', delta: '最后一条回复', at: Date.now() })
        send(u)
        expect(host.querySelector('.prose')?.textContent).toContain('最后一条回复')
        expect(live() === bar).toBe(true)
        if (reconnect) {
          store.setState('busyConversations', [])
          await tick(100)
          expect(host.querySelector('.run-strip') === bar).toBe(true)
          expect(host.querySelector('.run-live')).toBeNull()
        }
        event({ type: 'run.finished', runId: rid, usage: u, stopReason: 'completed' })
        expect(host.querySelectorAll('.run-strip')).toHaveLength(1)
        expect(host.querySelector('.run-strip.done') === bar).toBe(true)
        expect(host.querySelector('.run-galaxy') === blocks).toBe(true)
        expect(bar.querySelector('.run-live')).toBeNull()
        expect(bar.textContent).toContain('命中 70.00%')
        event({ type: 'conversation.busy', conversationId: id, busy: false })
        expect(host.querySelector('.run-strip.done') === bar).toBe(true)
        store.setState('busyConversations', [id])
        start('rn_next')
        expect(host.querySelectorAll('.run-strip.done')).toHaveLength(1)
        expect(live()?.textContent).not.toContain('70.00%')
      } finally {
        close()
      }
    }
  })

  test('思考中重连先收到空闲快照，收到本轮结束记录后才在金额位置单独显示核对', async () => {
    const { store, data, event, host, live, send, close } = await mount()
    try {
      data.cloud = first
      const u = usage(70, null)
      send(u)
      event({ type: 'run.request', runId: rid, requestId: 'p3', phase: 'sent', at: Date.now() })
      event({
        type: 'thinking.delta',
        runId: rid,
        stepId: 'thought',
        delta: '思考',
        at: Date.now(),
      })
      await tick(600)
      const bar = live()!
      const amount = () => bar.querySelector('.run-cost')?.textContent
      expect(bar.querySelector('.run-live')?.textContent).toBe('正在思考…')
      expect(amount()).toBe('0.03 积分')
      store.setState('busyConversations', [])
      await tick(1000)
      expect(host.querySelector('.run-strip') === bar).toBe(true)
      expect(bar.querySelector('.run-live')).toBeNull()
      expect(bar.textContent).not.toContain('正在核对')
      expect(amount()).toBe('0.03 积分')
      expect(bar.textContent).toContain('命中 70.00%')
      event({ type: 'run.finished', runId: rid, usage: u, stopReason: 'completed' })
      await tick()
      expect(host.querySelector('.run-strip.done') === bar).toBe(true)
      expect(amount()).toBe('正在核对')
      expect(bar.textContent?.match(/正在核对/g)).toHaveLength(1)
      expect(bar.textContent).not.toContain('积分')
      expect(bar.textContent).toContain('命中 70.00%')
      data.cloud = { runs: { [rid]: 0.05 }, requests: { p1: 0.03, p2: 0.02 } }
      await tick(5000)
      expect(amount()).toBe('0.05 积分')
      expect(bar.textContent).not.toContain('正在核对')
    } finally {
      close()
    }
  })

  test('收尾已确认全部实扣，不能被执行中的旧小计覆盖或再次显示核对', async () => {
    const { data, send, event, host, close } = await mount()
    try {
      data.cloud = first
      const u = usage(70, 80)
      send(u)
      await tick()
      const amount = () => host.querySelector('.run-cost')?.textContent
      expect(amount()).toBe('0.03 积分')
      const paid = usage(70, 80)
      paid.cost = 0.05
      Object.assign(paid.turns[0]!, { costUsd: 0.03, chargeEstimated: false })
      Object.assign(paid.turns[1]!, { costUsd: 0.02, chargeEstimated: false })
      event({ type: 'run.finished', runId: rid, usage: paid, stopReason: 'completed' })
      expect(amount()).toBe('0.05 积分')
      await tick(6000)
      expect(amount()).toBe('0.05 积分')
    } finally {
      close()
    }
  })

  test('切回已结算轮次直接恢复整行，不重复查账或显示核对', async () => {
    const { store, data, send, event, host, start, page, close } = await mount()
    try {
      const u = usage(70)
      u.cost = 0.03
      Object.assign(u.turns[0]!, { costUsd: 0.03, chargeEstimated: false })
      event({ type: 'run.finished', runId: rid, usage: u, stopReason: 'completed' })
      await tick()
      const line = () => host.querySelector('.run-strip.done')?.textContent
      expect(line()).toContain('0.03 积分')
      expect(line()).not.toContain('正在核对')
      const other = 'cv_other_charges'
      store.setState('activeConversation', other)
      start('rn_other', other)
      data.cloud = { runs: { rn_other: 0.02 }, requests: { p1: 0.02 } }
      send(usage(90), 'rn_other', false, other)
      await tick()
      const reads = data.reads
      data.cloud = undefined
      const history = page(u, true)
      history.runs[0]!.finishedAt = 12301
      data.page = history
      await store.selectConversation(id)
      const expected = '12.3s↓30 ↑40.03 积分命中 70.00%'
      expect(line()).toBe(expected)
      await store.reloadActiveConversation()
      await tick(6000)
      expect(line()).toBe(expected)
      expect(data.reads).toBe(reads)
    } finally {
      close()
    }
  })

  test('切换会话时保留正在思考的整行，切回同一轮时不清空已确认的小计', async () => {
    const { store, data, event, send, host, page, live, close } = await mount()
    const next = Promise.withResolvers<unknown>()
    const ledger = Promise.withResolvers<void>()
    try {
      data.cloud = first
      const u = usage(70)
      send(u)
      event({ type: 'run.request', runId: rid, requestId: 'p2', phase: 'sent', at: Date.now() })
      event({ type: 'thinking.delta', runId: rid, stepId: 'th', delta: '思考', at: Date.now() })
      await tick(1000)
      const bar = live()!
      const prior = bar.textContent
      expect(prior).toContain('0.03 积分命中 70.00%正在思考…')
      data.page = next.promise
      const switching = store.selectConversation('cv_other_charges')
      await tick()
      expect(live() === bar).toBe(true)
      expect(bar.textContent).toBe(prior)
      const other = page(usage(90), true)
      other.runs[0]!.id = 'rn_other'
      data.cloud = { runs: { rn_other: 0.02 }, requests: { p1: 0.02 } }
      next.resolve(other)
      await switching
      await tick()
      expect(host.querySelector('.run-cost')?.textContent).toBe('0.02 积分')
      data.cloud = first
      data.hold = ledger.promise
      const snapshot = page(u)
      snapshot.runs[0]!.createdAt = Date.now() - 1000
      data.page = {
        ...snapshot,
        live: {
          ...snapshot.live,
          request: {
            requestId: 'p2',
            status: 'in_flight',
            sentAt: Date.now() - 900,
            backoffUntil: null,
            lastContentAt: Date.now(),
            lastContentKind: 'thinking',
          },
        },
      }
      await store.selectConversation(id)
      expect(live()?.textContent).toContain('0.03 积分命中 70.00%正在思考…')
      ledger.resolve()
      await tick()
      expect(live()?.textContent).toContain('0.03 积分命中 70.00%正在思考…')
    } finally {
      ledger.resolve()
      close()
    }
  })

  test('下一笔首段合帧前不重新高亮旧思考，最后一项失败时同批仍在执行的工具保留状态', async () => {
    const { event, host, live, close } = await mount()
    const note = () => live()?.querySelector('.run-live')?.textContent
    const send = (requestId: string) =>
      event({ type: 'run.request', runId: rid, requestId, phase: 'sent', at: Date.now() })
    const think = (stepId: string) =>
      event({ type: 'thinking.delta', runId: rid, stepId, delta: stepId, at: Date.now() })
    try {
      send('p1')
      think('第一段')
      await tick(200)
      send('p2')
      think('第二段')
      expect(host.textContent).toContain('已思考 — 第一段')
      await tick(200)
      expect(host.textContent).toContain('思考中 — 第二段')
      const call = {
        runId: rid,
        batchId: 'p2',
        waveIndex: 0,
        toolName: 'video_read',
        action: { kind: 'read', head: '文件读写', verb: '读取', object: '视频画面', target: null },
        args: {},
      }
      const finish = (stepId: string) =>
        event({
          type: 'tool.finished',
          ...call,
          stepId,
          status: 'failure',
          durationMs: 85,
          outcome: { status: 'failure', executed: true, message: '视频读取已取消。' },
        })
      event({ type: 'tool.started', ...call, stepId: 'a' })
      event({ type: 'tool.started', ...call, stepId: 'b' })
      finish('b')
      expect(note()).toBe('正在执行…')
      finish('a')
      expect(note()).toBe('正在请求…')
      event({
        type: 'run.error',
        runId: rid,
        message: '视频读取已取消。',
        code: 'tool_execution_failed',
      })
      expect(note()).toBeUndefined()
      event({ type: 'run.finished', runId: rid, usage: usage(50), stopReason: 'provider_error' })
      expect(host.querySelector('.fold-flow')).toBeNull()
      expect(host.querySelector('.run-live')).toBeNull()
    } finally {
      close()
    }
  })

  test('确认的进度独立于思考预览和展开正文，实时合帧与切回历史显示一致', async () => {
    const { store, data, event, host, close, page } = await mount()
    const summary = '**检查** 🔍'
    const visibleUpdate = 'Checking the results.\n\n  下一步核对。'
    const update = `${visibleUpdate}\n\n`
    const content = summary + update
    const stepId = 'st_progress'
    const display = { stepId, length: content.length, ranges: [[summary.length, content.length]] }
    const check = () => {
      const fold = host.querySelector<HTMLDetailsElement>('details.fold')!
      expect(fold.querySelector('.fold-label')?.textContent).toBe(`已思考 — ${summary}`)
      expect(fold.querySelector('.progress-update')).toBeNull()
      expect(host.querySelectorAll('.progress-update')).toHaveLength(1)
      expect(fold.nextElementSibling?.textContent).toBe(visibleUpdate)
      expect(store.viewOf(id).transcript.find((i) => i.id === stepId)?.text).toBe(content)
      expect(store.viewOf(id).transcript.filter((i) => i.kind === 'text')).toHaveLength(0)
      fold.open = true
      fold.dispatchEvent(new Event('toggle'))
      expect(fold.querySelector('.fold-pre')?.textContent).toBe(summary)
    }
    try {
      event({ type: 'run.request', runId: rid, requestId: 'p1', phase: 'sent', at: Date.now() })
      for (const delta of [summary, update.slice(0, 5), update.slice(5)]) {
        event({ type: 'thinking.delta', runId: rid, stepId, delta, at: Date.now() })
      }
      expect(host.querySelector('.progress-update')).toBeNull()
      event({ type: 'thinking.progress', runId: rid, ...display })
      check()
      data.page = page(usage(), true)
      await store.selectConversation('cv_other_charges')
      data.page = {
        ...page(usage(), true),
        steps: [{ id: stepId, runId: rid, seq: 1, kind: 'thinking', content, status: 'done' }],
        thinkingProgress: [display],
      }
      await store.selectConversation(id)
      check()
    } finally {
      close()
    }
  })

  test('进度不改变状态栏，撤销预览恢复原文，只有正文进入回复状态', async () => {
    const { event, host, live, close } = await mount()
    const note = () => live()?.querySelector('.run-live')?.textContent
    const stepId = 'st_early'
    const display = { type: 'thinking.progress', runId: rid, stepId, length: 2 }
    try {
      event({ type: 'run.request', runId: rid, requestId: 'p1', phase: 'sent', at: Date.now() })
      event({ type: 'thinking.delta', runId: rid, stepId, delta: '甲乙', at: Date.now() })
      event({ ...display, ranges: [[1, 2]] })
      expect(note()).toBe('正在思考…')
      expect(host.querySelector('.progress-update')?.textContent).toBe('乙')
      event({ type: 'tool.generating', runId: rid, at: Date.now() })
      expect(note()).toBe('正在生成…')
      event({ ...display, ranges: [] })
      expect(host.querySelector('.progress-update')).toBeNull()
      expect(host.querySelector('.fold-label')?.textContent).toBe('已思考 — 甲乙')
      expect(note()).toBe('正在生成…')
      event({ type: 'run.request', runId: rid, requestId: 'p2', phase: 'sent', at: Date.now() })
      event({ type: 'text.delta', runId: rid, stepId: 'st_final', delta: '完成', at: Date.now() })
      expect(note()).toBe('正在回复…')
    } finally {
      close()
    }
  })

  test('加载中的历史快照只补入较新的思考增量，确认进度后不重复追加', async () => {
    const { store, data, event, host, close, page } = await mount()
    const stepId = 'st_progress_loading'
    try {
      const delta = (delta: string) =>
        event({ type: 'thinking.delta', runId: rid, stepId, delta, at: Date.now() })
      delta('甲')
      data.page = {
        ...page(usage()),
        steps: [
          { id: stepId, runId: rid, seq: 1, kind: 'thinking', content: '甲', status: 'done' },
        ],
      }
      const pending = store.reloadActiveConversation()
      delta('乙')
      event({ type: 'thinking.progress', runId: rid, stepId, length: 2, ranges: [[1, 2]] })
      await pending
      await tick(200)
      expect(host.querySelector('.fold-label')?.textContent).toBe('已思考 — 甲')
      expect(host.querySelector('.progress-update')?.textContent).toBe('乙')
      expect(store.viewOf(id).transcript.find((i) => i.id === stepId)?.text).toBe('甲乙')
    } finally {
      close()
    }
  })

  test('视频续接在执行、切回和下一笔等待时保持步骤与底栏一致，原思考标记不变', async () => {
    const { store, data, event, host, live, close, page } = await mount()
    const note = () => live()?.querySelector('.run-live')?.textContent
    const action = {
      kind: 'read',
      head: '文件读写',
      verb: '读取',
      object: '视频画面 样片.mp4 00:01–00:03',
      target: null,
      providerManaged: true,
    }
    const args = { 文件: '样片.mp4', 内容: '视频画面', 帧率: 2 }
    const call = {
      stepId: 'st_read',
      runId: rid,
      toolCallId: 'read',
      toolName: 'video_read',
      batchId: 'p1',
      action,
      args,
    }
    const u = usage(70)
    const raw = '**检查片段**'
    try {
      event({ type: 'run.request', runId: rid, requestId: 'p1', phase: 'sent', at: Date.now() })
      event({ type: 'thinking.delta', runId: rid, stepId: 'st_th', delta: raw, at: Date.now() })
      await tick(200)
      expect(note()).toBe('正在思考…')
      expect(host.textContent).toContain(`思考中 — ${raw}`)
      event({ type: 'tool.started', ...call })
      const checkReading = () => {
        expect(note()).toBe('正在执行…')
        expect(host.textContent).toContain(`已思考 — ${raw}`)
        expect(host.querySelectorAll('.fold-flow')).toHaveLength(1)
        expect(host.querySelector('.fold-flow')?.textContent).toContain(
          '读取 视频画面 样片.mp4 00:01–00:03',
        )
      }
      checkReading()
      data.page = page(u, true)
      await store.selectConversation('cv_other_charges')
      const snapshot = page(u)
      data.page = {
        ...snapshot,
        live: {
          ...snapshot.live,
          request: {
            status: 'received',
            requestId: 'p1',
            attempt: 0,
            max: 5,
            backoffUntil: null,
            lastContentAt: Date.now(),
            lastContentKind: 'thinking',
          },
        },
        steps: [
          { id: 'st_th', runId: rid, seq: 1, kind: 'thinking', content: raw, status: 'done' },
          {
            id: call.stepId,
            runId: rid,
            seq: 2,
            kind: 'tool_action',
            providerBatchId: 'p1',
            toolName: call.toolName,
            status: 'running',
            payload: { kind: 'tool_call', action, args },
          },
        ],
      }
      await store.selectConversation(id)
      await tick()
      checkReading()
      event({
        type: 'tool.finished',
        ...call,
        status: 'success',
        durationMs: 650,
        outcome: { status: 'success', executed: true, message: '4 帧画面' },
      })
      expect(note()).toBe('正在请求…')
      event({ type: 'run.request', runId: rid, requestId: 'p2', phase: 'sent', at: Date.now() })
      expect(note()).toBe('正在请求…')
      event({
        type: 'run.transfer',
        runId: rid,
        requestId: 'p2',
        transfer: { stage: 'forwarding', waitingSince: Date.now() },
      })
      expect(note()).toBe('等待响应…')
      expect(host.querySelector('.fold-flow')).toBeNull()
      const card = host.querySelectorAll<HTMLDetailsElement>('details.fold')[1]!
      card.open = true
      card.dispatchEvent(new Event('toggle'))
      await tick()
      expect(card.textContent).toContain('帧率')
      expect(card.textContent).toContain('4 帧画面')
      event({
        type: 'thinking.delta',
        runId: rid,
        stepId: 'st_next',
        delta: '**下一段**',
        at: Date.now(),
      })
      await tick(200)
      expect(note()).toBe('正在思考…')
      expect(host.querySelector('.fold-flow')?.textContent).toContain('**下一段**')
      event({ type: 'run.finished', runId: rid, usage: u, stopReason: 'completed' })
      expect(host.querySelector('.fold-flow')).toBeNull()
      expect(host.querySelector('.run-live')).toBeNull()
    } finally {
      close()
    }
  })

  test('切回已结束的会话，账本返回前不显示核对、其他会话小计或本机金额', async () => {
    const { store, data, send, event, host, start, page, close } = await mount()
    const ledger = Promise.withResolvers<void>()
    const other = 'cv_other_charges'
    const amount = () => host.querySelector('.run-cost')?.textContent
    try {
      const u = usage(70)
      u.cost = 9
      u.turns[0]!.costUsd = 9
      data.cloud = first
      event({ type: 'run.finished', runId: rid, usage: u, stopReason: 'completed' })
      await tick()
      expect(amount()).toBe('0.03 积分')

      store.setState('activeConversation', other)
      start('rn_other', other)
      data.cloud = { runs: { rn_other: 0.02 }, requests: { p1: 0.02 } }
      send(usage(90), 'rn_other', false, other)
      await tick()
      expect(amount()).toBe('0.02 积分')

      data.cloud = first
      data.hold = ledger.promise
      data.page = page(u, true)
      await store.selectConversation(id)
      await tick(1000)
      const bar = host.querySelector('.run-strip.done')!
      expect(bar.textContent).toContain('命中 70.00%')
      expect(bar.textContent).not.toContain('正在核对')
      expect(amount()).toBeUndefined()
      ledger.resolve()
      await tick()
      expect(amount()).toBe('0.03 积分')
    } finally {
      ledger.resolve()
      close()
    }
  })

  test('思考中没有可用的命中记录时不显示核对占位', async () => {
    const { store, event, live, send, close } = await mount()
    try {
      store.setState('conversations', [])
      const u = usage(null)
      delete u.turns[0]!.cloudAttemptId
      send(u)
      event({ type: 'run.request', runId: rid, requestId: 'p2', phase: 'sent', at: Date.now() })
      event({
        type: 'thinking.delta',
        runId: rid,
        stepId: 'thought',
        delta: '思考',
        at: Date.now(),
      })
      await tick(600)
      expect(live()?.querySelector('.run-live')?.textContent).toBe('正在思考…')
      expect(live()?.textContent).not.toContain('正在核对')
      expect(live()?.textContent).not.toContain('命中')
    } finally {
      close()
    }
  })

  test('前一笔待回时独立取得后一笔扣款，迟报只补一次且不覆盖最新命中率', async () => {
    const { data, send, live, fee, close } = await mount()
    try {
      send(usage(null))
      await tick()
      expect(fee()).toBeUndefined()
      expect(live()?.textContent).not.toContain('正在核对')
      data.cloud = first
      send(usage(70))
      await tick()
      expect(fee()).toBe('0.03 积分')
      send(usage(70, null))
      await tick()
      send(usage(70, null, 90))
      await tick()
      const check = (amount: string) => {
        expect(fee()).toBe(amount)
        expect(live()?.textContent).toContain('命中 90.00%')
        expect(live()?.textContent).not.toContain('正在核对')
        expect(live()?.querySelector('.run-live')?.textContent).toBe('正在请求…')
      }
      check('0.03 积分')
      const before = data.reads
      data.cloud = { runs: { [rid]: 0.04 }, requests: { p1: 0.03, p3: 0.01 } }
      await tick(5000)
      check('0.04 积分')
      expect(data.reads).toBe(before + 1)
      data.cloud = { runs: { [rid]: 0.06 }, requests: { ...data.cloud.requests, p2: 0.02 } }
      await tick(10000)
      check('0.06 积分')
      const paid = data.reads
      await tick(30000)
      expect(data.reads).toBe(paid)
      send(usage(70, 10, 90))
      await tick()
      check('0.06 积分')
      expect(live()?.textContent).toContain('↓130 ↑12')
    } finally {
      close()
    }
  })

  test('先前请求已过核对期限，后续扣款仍自动更新，到期停止查询', async () => {
    const { USAGE_LOOKUP_MS } = await import('@qywork/core')
    const { data, send, fee, close } = await mount()
    try {
      data.cloud = first
      const u = usage(70, null, 90)
      u.turns[1]!.at -= USAGE_LOOKUP_MS
      u.turns[1]!.usageStatus = 'partial'
      send(u)
      await tick()
      await tick()
      data.cloud = { runs: { [rid]: 0.04 }, requests: { p1: 0.03, p3: 0.01 } }
      await tick(5000)
      expect(fee()).toBe('0.04 积分')
      send(usage(70, 10, 90, null))
      await tick(USAGE_LOOKUP_MS + 1)
      const reads = data.reads
      await tick(60000)
      expect(data.reads).toBe(reads)
    } finally {
      close()
    }
  })

  test('运行面板缺金额时核对，已确认金额不因用量待报或账本暂缺而消失', async () => {
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const { data, send, fee, close } = await mount()
    const panel = document.createElement('div')
    let dispose: (() => void) | undefined
    try {
      data.cloud = first
      send(usage(70, null))
      dispose = render(RunDetails, panel)
      await tick()
      const amount = () => panel.querySelector('.run-money')?.textContent
      expect(amount()).toBe('正在核对')
      expect(fee()).toBe('0.03 积分')
      data.cloud = {
        runs: { [rid]: 0.05 },
        requests: { p1: 0.03, p2: 0.02 },
        estimated: { [rid]: { p2: true } },
      }
      await tick(5000)
      expect(amount()).toBe('0.05 积分（估算）')
      expect(fee()).toBe('0.05 积分')
      data.cloud = undefined
      send(usage(70, 10))
      await tick(500)
      expect(amount()).toBe('0.05 积分（估算）')
      expect(fee()).toBe('0.05 积分')
    } finally {
      dispose?.()
      close()
    }
  })

  test('同一笔估算在执行中和收尾时只显示已扣积分，运行面板保留估算标记', async () => {
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const { data, send, event, host, live, close } = await mount()
    const panel = document.createElement('div')
    let dispose: (() => void) | undefined
    const read = (bar: Element | null | undefined) => ({
      amount: bar?.querySelector('.run-cost')?.textContent,
      hit: Array.from(bar?.querySelectorAll('.run-metric') ?? [])
        .find((n) => n.textContent?.startsWith('命中 '))
        ?.getAttribute('data-tip'),
      panel: panel.querySelector('.run-money')?.textContent,
    })
    try {
      send(usage(null))
      dispose = render(RunDetails, panel)
      await tick()
      expect(live()?.textContent).not.toContain('正在核对')
      expect(read(live())).toEqual({ amount: undefined, hit: undefined, panel: '正在核对' })
      const billed = usage(0)
      Object.assign(billed.turns[0]!, {
        source: 'estimated',
        usageStatus: 'missing',
        cacheReadMissing: true,
      })
      data.cloud = { ...first, estimated: { [rid]: { p1: true } } }
      send(billed)
      await tick(500)
      const running = read(live())
      event({
        type: 'run.finished',
        runId: rid,
        usage: billed,
        status: 'done',
        stopReason: 'completed',
        fileChanges: [],
      })
      await tick(500)
      expect(live()).toBeNull()
      const done = read(host.querySelector('.run-strip.done'))
      expect({ running, done }).toEqual({
        running: {
          amount: '0.03 积分',
          hit: '最后一次模型调用的缓存命中占输入总量的比例',
          panel: '0.03 积分（估算）',
        },
        done: {
          amount: '0.03 积分',
          hit: '最后一次模型调用的缓存命中占输入总量的比例',
          panel: '0.03 积分（估算）',
        },
      })
    } finally {
      dispose?.()
      close()
    }
  })

  test('在途查账不阻塞下一笔用量，较早的查询不覆盖新小计', async () => {
    const { data, send, fee, live, close } = await mount()
    const request = Promise.withResolvers<void>()
    try {
      data.cloud = first
      data.hold = request.promise
      send(usage(70))
      await tick()
      expect(data.reads).toBe(1)
      data.hold = null
      data.cloud = { runs: { [rid]: 0.05 }, requests: { p1: 0.03, p2: 0.02 } }
      send(usage(70, 90))
      await tick()
      expect(fee()).toBe('0.05 积分')
      expect(live()?.textContent).toContain('命中 90.00%')
      request.resolve()
      await tick()
      expect(fee()).toBe('0.05 积分')
    } finally {
      request.resolve()
      close()
    }
  })

  test('重连时请求数不变，历史恢复迟报后立即读取本轮新小计', async () => {
    const { store, data, page, send, live, fee, close } = await mount()
    try {
      data.cloud = first
      send(usage(70, null))
      await tick()
      expect(fee()).toBe('0.03 积分')
      data.cloud = { runs: { [rid]: 0.05 }, requests: { p1: 0.03, p2: 0.02 } }
      data.page = page(usage(70, 60))
      await store.reloadActiveConversation()
      await tick()
      expect(live()?.textContent).toContain('命中 60.00%')
      expect(fee()).toBe('0.05 积分')
    } finally {
      close()
    }
  })

  test('旧轮结算先于在途历史返回，旧快照不撤销迟报也不改变新轮', async () => {
    const { store, data, event, page, start, send, host, live, fee, close } = await mount()
    try {
      const prior = usage(70, null)
      event({
        type: 'run.finished',
        runId: rid,
        usage: prior,
        status: 'done',
        stopReason: 'completed',
        fileChanges: [],
      })
      const stale = page(prior, true)
      const response = Promise.withResolvers<unknown>()
      data.page = response.promise
      const loading = store.reloadActiveConversation()
      start('rn_next')
      data.cloud = {
        runs: { [rid]: 0.05, rn_next: 0.01 },
        requests: { p1: 0.03, p2: 0.02, p3: 0.01 },
      }
      const next = usage(85)
      next.turns[0]!.cloudAttemptId = 'p3'
      send(next, 'rn_next')
      send(usage(70, 10), rid, true)
      await tick()
      const done = () => host.querySelector('.run-strip.done')?.textContent
      expect(done()).toContain('命中 10.00%')
      response.resolve(stale)
      await loading
      await tick()
      expect(done()).toContain('命中 10.00%')
      expect(done()).toContain('↓120 ↑8')
      expect(done()).toContain('0.05 积分')
      expect(live()?.textContent).toContain('命中 85.00%')
      expect(fee()).toBe('0.01 积分')
    } finally {
      close()
    }
  })

  test('暂时无账本时流动条只保留同会话确认的金额，不使用本机旧金额', async () => {
    const { store, data, start, send, live, fee, close } = await mount()
    try {
      const local = usage(70)
      local.cost = 9
      local.turns[0]!.costUsd = 9
      send(local)
      await tick()
      expect(fee()).toBeUndefined()
      data.cloud = { ...first, estimated: { [rid]: { p1: true } } }
      send(usage(70, null))
      await tick()
      expect(fee()).toBe('0.03 积分')
      data.cloud = undefined
      send(usage(70, null, 90))
      await tick()
      expect(fee()).toBe('0.03 积分')
      const other = 'cv_other_charges'
      store.setState('activeConversation', other)
      start(rid, other)
      send(local, rid, false, other)
      expect(live()?.textContent).toContain('命中 70.00%')
      expect(fee()).toBeUndefined()
      await tick()
      expect(fee()).toBeUndefined()
    } finally {
      close()
    }
  })
})

function resize(target: Element, height = 0) {
  resizeCallbacks.get(target)?.(
    [{ target, contentRect: { height } } as ResizeObserverEntry],
    {} as ResizeObserver,
  )
}

// 覆盖历史重建、主/子会话状态判断与会话流末尾的呈现，不依赖实时 run.started 的残留。
test('主会话派发任务结束后刷新或切回，显示子任务进度且发送消息不排队', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript, ConversationStream } = await import('./Transcript.tsx')
  const id = 'cv_background_receipt'
  const apiBefore = store.client.api
  const sendBefore = store.client.send
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const node = { phase: 'working', label: '赛车游戏开发', subagentId: 'cv_racer' }
  const usage = {
    inputTokens: 14,
    outputTokens: 3777,
    cachedTokens: 27761,
    cacheWriteTokens: 3249,
    reasoningTokens: 0,
    cost: 0.257581,
    currency: 'USD',
    turns: [],
  }
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    // 目标与队列读取失败时整次加载报错，因此按服务端的空值答复。
    if (path.includes('/context')) return { context: null }
    if (path.includes('/queue')) return { commands: [], goal: null, queue: [] }
    if (!path.includes('/history')) throw new Error('本用例只提供会话历史')
    return {
      messages: [{ id: 'ms_dispatch', role: 'user', content: '做赛车游戏', createdAt: 1 }],
      runs: [
        {
          id: 'rn_dispatch',
          userMessageId: 'ms_dispatch',
          status: 'done',
          stopReason: 'completed',
          createdAt: 1_000,
          finishedAt: 52_376,
          usage,
          errorMessage: null,
        },
      ],
      steps: [
        {
          id: 'st_dispatch',
          runId: 'rn_dispatch',
          seq: 1,
          kind: 'tool_action',
          toolName: 'workflow',
          status: 'success',
          createdAt: 1_100,
          durationMs: 10,
          payload: {
            kind: 'tool_result',
            args: {
              goal: '赛车游戏',
              nodes: [
                { id: 'build', kind: 'temp', name: '赛车游戏开发', task: '开发游戏' },
                { id: 'review', kind: 'checkpoint', label: '审批赛车游戏', needs: ['build'] },
              ],
            },
            action: {
              kind: 'run',
              head: '任务派发',
              verb: '运行',
              object: '赛车游戏',
              target: '赛车游戏',
            },
            outcome: {
              status: 'success',
              executed: true,
              message: '已派发',
              data: { workflowId: 'st_dispatch', dispatched: ['build'] },
            },
            nodes: { build: node },
          },
        },
      ],
      live: { runId: null, seq: 0, request: null },
      todos: [],
      workflowStarts: [],
      earlierTurns: [],
      nextCursor: null,
    }
  }
  store.client.send = () => true
  store.setState({
    activeConversation: id,
    busyConversations: [id],
    views: {},
    lastRunId: null,
    followUps: [],
    connection: 'ready',
  })
  store.openView(id)
  const host = document.createElement('div')
  const panel = document.createElement('div')
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  const disposePanel = render(
    () => (
      <ConversationStream
        conversationId={id}
        view={store.viewOf(id)}
        live={() => store.isConversationRunning(id)}
        closed={() => store.conversationRunClosed(id)}
        variant="panel"
      />
    ),
    panel as unknown as HTMLElement,
  )
  try {
    for (const reload of [false, true]) {
      if (reload) {
        store.setState('activeConversation', 'cv_elsewhere')
        store.syncViews()
        store.setState('activeConversation', id)
        store.syncViews()
      }
      const loading = store.reloadActiveConversation()
      for (const surface of [host, panel])
        expect(surface.querySelector('.run-live')?.textContent).toBeUndefined()
      await loading
      expect(store.viewOf(id).history.error).toBeNull()
      expect(store.state.lastRunId).toBeNull()
      expect(store.isRunning()).toBe(true)
      expect(store.hasRun()).toBe(false)
      for (const surface of [host, panel]) {
        expect(surface.querySelectorAll('.run-strip')).toHaveLength(1)
        expect(surface.querySelector('.run-live')).toBeNull()
        expect(surface.querySelector('.delegation-status')?.textContent).toContain('赛车游戏开发')
        expect(surface.querySelector('.delegation-status')?.textContent).toContain('等待子任务返回')
        expect(surface.textContent).not.toContain('命中 N/A')
      }
    }
    store.applyEvent({
      seq: 1,
      at: 55_000,
      conversationId: id,
      event: {
        type: 'team.member',
        runId: 'rn_dispatch',
        stepId: 'st_dispatch',
        nodeId: 'build',
        state: { ...node, phase: 'done', output: '已交稿' },
      },
    } as never)
    expect(host.querySelector('.delegation-status')?.textContent).toBe(
      '等待主会话审查：审批赛车游戏',
    )
    store.applyEvent({
      seq: 2,
      at: 55_001,
      event: {
        type: 'conversation.busy',
        conversationId: id,
        busy: false,
      },
    } as never)
    expect(host.querySelector('.delegation-status')).toBeNull()
    expect(host.querySelector('.run-live')).toBeNull()
    store.setState('busyConversations', [id])
    await store.reloadActiveConversation()
    store.sendMessage('补充一个要求')
    expect(store.state.followUps).toEqual([])
    expect(store.transcript().at(-1)?.text).toBe('补充一个要求')
    expect(host.querySelector('.delegation-status')).toBeNull()
    expect(host.querySelector('.run-live')?.textContent).toBe('正在请求…')

    // 自动审批开始的轮次没有乐观用户消息，末条仍是上一轮的收尾条。
    store.setState('views', id, 'transcript', store.transcript().slice(0, -1))
    await store.reloadActiveConversation()
    store.applyEvent({
      seq: 3,
      at: 60_000,
      conversationId: id,
      event: {
        type: 'run.started',
        runId: 'rn_review',
        conversationId: id,
        model: 'm',
        userMessageId: null,
        startedAt: 60_000,
      },
    } as never)
    expect(store.hasRun()).toBe(true)
    expect(host.querySelector('.delegation-status')).toBeNull()
    expect(host.querySelector('.run-live')?.textContent).toBe('正在请求…')
  } finally {
    dispose()
    disposePanel()
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    ;(store.client as unknown as { send: typeof sendBefore }).send = sendBefore
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

/**
 * 原始失败形状：服务端接受消息后先执行数秒准备步骤才发出开始事件，耗时按收到该事件的时刻起算：
 * 发送后耗时栏空白数秒，随后从 0.0s 开始，这段等待不计入。
 */
test('按下发送即开始计时，开始事件到达时计时连续且不重建运行条动画', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const sendBefore = store.client.send
  const nowBefore = Date.now
  const id = 'cv_start_elapsed'
  let now = 100_000
  Date.now = () => now
  store.client.send = () => true
  store.setState({
    activeConversation: id,
    busyConversations: [],
    connection: 'ready',
    views: {},
    lastRunId: null,
  })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  try {
    const pressedAt = now
    store.sendMessage('开始')
    const strip = host.querySelector('.run-strip')
    const galaxy = host.querySelector('.run-galaxy')
    const elapsed = host.querySelector('.run-elapsed')
    expect(elapsed).not.toBeNull()
    expect(elapsed?.textContent).toBe('0.0s')
    expect(strip?.querySelector('.run-live')?.textContent).toBe('正在请求…')

    // 服务端在按下发送 400ms 后接受消息，准备阶段持续 3 秒后才发出开始事件；本机按下的时刻保留不变。
    now += 1_500
    await until(() => elapsed?.textContent === '1.5s', '耗时栏显示 1.5s')
    expect(elapsed?.textContent).toBe('1.5s')
    now += 1_500
    await until(() => elapsed?.textContent === '3.0s', '耗时栏显示 3.0s')
    expect(elapsed?.textContent).toBe('3.0s')
    store.applyEvent({
      seq: 1,
      at: now,
      conversationId: id,
      event: {
        type: 'run.started',
        conversationId: id,
        runId: 'rn_start_elapsed',
        model: 'm',
        userMessageId: null,
        startedAt: pressedAt + 400,
      },
    } as never)
    expect(host.querySelector('.run-strip')).toBe(strip)
    expect(host.querySelector('.run-galaxy')).toBe(galaxy)
    expect(host.querySelector('.run-elapsed')).toBe(elapsed)
    expect(elapsed?.textContent).toBe('3.0s')

    now += 200
    await until(() => elapsed?.textContent === '3.2s', '耗时栏显示 3.2s')
    expect(elapsed?.textContent).toBe('3.2s')
  } finally {
    dispose()
    host.remove()
    Date.now = nowBefore
    ;(store.client as unknown as { send: typeof sendBefore }).send = sendBefore
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

/**
 * 原始失败形状：开始事件把乐观插入的消息改写为账本 id 后，该行整行重建。浏览器中新元素先按
 * `content-visibility` 的 80px 占位参与布局，贴底的会话流被收紧滚动位置，高度没有净变化，
 * 刚发送的消息停在输入框下方，直到首个回复内容到达。
 */
test('开始事件改写发送消息的 id 后仍是同一行，刻度 id 随之更新', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const sendBefore = store.client.send
  const id = 'cv_sent_row'
  store.client.send = () => true
  store.setState({
    activeConversation: id,
    busyConversations: [],
    connection: 'ready',
    views: {},
    lastRunId: null,
  })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  try {
    const { LOCAL_ID_PREFIX } = await import('../lib/store/state.ts')
    store.sendMessage('第一行\n第二行')
    const row = host.querySelector<HTMLElement>('.row.user')
    expect(row?.dataset.turn?.startsWith(LOCAL_ID_PREFIX)).toBe(true)
    store.applyEvent({
      seq: 1,
      at: Date.now(),
      conversationId: id,
      event: {
        type: 'run.started',
        conversationId: id,
        runId: 'rn_sent_row',
        clientRequestId: row?.dataset.turn?.slice(LOCAL_ID_PREFIX.length),
        model: 'm',
        userMessageId: 'msg_sent_row',
        userMessage: { content: '第一行\n第二行' },
        startedAt: Date.now(),
      },
    } as never)
    expect(host.querySelectorAll('.row.user')).toHaveLength(1)
    expect(host.querySelector('.row.user')).toBe(row)
    expect(row?.dataset.turn).toBe('msg_sent_row')
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { send: typeof sendBefore }).send = sendBefore
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

test('历史技能无权限只在当前会话显示一条可关闭的通知，普通对话继续显示', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const id = 'cv_skill_notice'
  const message = '当前账号无权使用内置技能「演示」'
  store.setState({ activeConversation: id, views: {}, notice: null })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  const runId = 'rn_skill'
  const at = Date.now()
  const send = (seq: number, event: object, conversationId = id) =>
    store.applyEvent({ seq, at, conversationId, event: { runId, ...event } } as never)
  try {
    send(1, {
      type: 'run.started',
      conversationId: id,
      userMessageId: null,
      model: 'm',
      startedAt: at,
    })
    const request = {
      type: 'run.request',
      requestId: 'pr_skill',
      phase: 'sent',
      at,
      attempt: 0,
      max: 5,
    }
    send(2, { ...request, skillNotice: message }, 'cv_other')
    expect(host.querySelector('.notice-card')).toBeNull()
    send(3, { ...request, skillNotice: message })
    send(4, { type: 'text.delta', stepId: 'st_skill', delta: '普通问题的回答', at })
    await until(() => host.textContent?.includes('普通问题的回答') === true, '普通对话正文')
    expect(host.querySelectorAll('.notice-card')).toHaveLength(1)
    expect(host.querySelector('.notice-card span')?.textContent).toBe(message)
    expect(host.querySelector('.error-card')).toBeNull()
    host.querySelector<HTMLButtonElement>('.notice-card button')!.click()
    expect(host.querySelector('.notice-card')).toBeNull()
  } finally {
    dispose()
    host.remove()
    store.setState('notice', null)
    await resetStore()
    store.setWorkspace(workspaceBefore)
  }
})

/**
 * 原始失败形状：一轮运行期间写入待办后整轮状态条出现，`.transcript-inner` 的下内边距随之增加，
 * 待办全部完成后又减少，贴底的正文与读数条随之上下移动（逐帧实测 4px；输入框顶部有排队消息时 32px）。
 * 留白由 `.transcript-inner` 的类名与内联样式决定，两者在一轮的各个阶段都不变，即留白不变。
 */
test('整轮状态条与排队消息出现或消失时，会话流底部留白不变', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const id = 'cv_run_status_slot'
  store.setState({
    activeConversation: id,
    busyConversations: [],
    views: {},
    todos: [],
    fileChanges: [],
    followUps: [],
  })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  const inner = host.querySelector('.transcript-inner')!
  const layout = () => `${inner.className}|${inner.getAttribute('style')}`
  const idle = layout()
  const todo = (status: string) => [{ id: 't1', content: '裁剪视频', status }] as never
  try {
    store.setState('busyConversations', [id])
    store.setState('views', id, 'runStartedAt', Date.now())
    expect(layout()).toBe(idle)

    store.setState('todos', todo('in_progress'))
    expect(store.hasRunStatus()).toBe(true)
    expect(layout()).toBe(idle)

    store.setState('followUps', [{ id: 'fu_slot', content: '再处理一下', steer: false }])
    expect(layout()).toBe(idle)

    store.setState('todos', todo('completed'))
    expect(store.hasRunStatus()).toBe(false)
    expect(layout()).toBe(idle)

    store.setState('views', id, 'runStartedAt', null)
    store.setState('busyConversations', [])
    expect(layout()).toBe(idle)

    store.setState('followUps', [])
    expect(layout()).toBe(idle)
  } finally {
    dispose()
    host.remove()
    store.setState('followUps', [])
    await resetStore()
    store.setWorkspace(workspaceBefore)
  }
})

/**
 * 原始失败形状：切换会话时先换为新会话、正文为空，首页历史返回后才显示，正文整屏消失一至数帧
 * （逐帧实测主区元素数 349 → 44 → 213）。离开的会话视图随即被移除，保留须使用切换前取得的正文。
 */
test('切换会话时保留上一条会话的正文，新会话首页历史读取完成后一次替换', async () => {
  const store = await import('../lib/store/index.ts')
  const { batch } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const a = 'cv_hold_a'
  const b = 'cv_hold_b'
  store.setState({ activeConversation: a, busyConversations: [], views: {}, followUps: [] })
  store.openView(a)
  store.setState('views', a, {
    transcript: [{ id: 'u-hold-a', kind: 'user', text: '会话甲的消息' }] as never,
    history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const texts: string[] = []
  const observer = new MutationObserver(() => texts.push(host.textContent ?? ''))
  observer.observe(host, { childList: true, subtree: true, characterData: true })
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  try {
    expect(host.textContent).toContain('会话甲的消息')
    // 与 `selectConversation` 相同的顺序：先换当前会话并建表，离开的会话随即被移除。
    batch(() => {
      store.setState('activeConversation', b)
      store.openView(b)
      store.setState('views', b, 'history', 'loading', 'initial')
      store.dropView(a)
    })
    await Promise.resolve()
    expect(host.textContent).toContain('会话甲的消息')
    expect(host.textContent).not.toContain('正在加载会话')

    store.setState('views', b, {
      transcript: [{ id: 'u-hold-b', kind: 'user', text: '会话乙的消息' }] as never,
      history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
    })
    await Promise.resolve()
    expect(host.textContent).toContain('会话乙的消息')
    expect(host.textContent).not.toContain('会话甲的消息')
    expect(texts.every((t) => t.includes('会话甲的消息') !== t.includes('会话乙的消息'))).toBe(true)
  } finally {
    observer.disconnect()
    dispose()
    host.remove()
    await resetStore()
    store.setWorkspace(workspaceBefore)
  }
})

/**
 * 原始失败形状：本机时钟比服务端快 7 秒，服务端的开始时刻直接与本机时钟相减，
 * 由其他设备发起、已运行 3 秒的一轮显示为 10.0s。
 */
test('其他设备发起的轮次：服务端的开始时刻按握手时差换算为本机时刻后计时', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { LiveRunBar, createRunProgress } = await import('./transcript/status/LiveRunBar.tsx')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const nowBefore = Date.now
  const localTimeBefore = store.client.localTime
  const id = 'cv_other_device'
  const now = 1_700_000_010_000
  Date.now = () => now
  ;(store.client as unknown as { localTime: (t: number) => number }).localTime = (t) => t + 7_000
  store.setState({
    activeConversation: id,
    busyConversations: [id],
    connection: 'ready',
    views: {},
  })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => {
      const progress = createRunProgress(
        () => store.viewOf(id),
        () => store.isConversationRunning(id),
      )
      return <LiveRunBar conversationId={id} view={store.viewOf(id)} progress={progress} />
    },
    host as unknown as HTMLElement,
  )
  try {
    // 服务端时钟比本机慢 7 秒：3 秒前接受消息，服务端时刻为 now - 3s - 7s。
    store.applyEvent({
      seq: 1,
      at: now - 7_000,
      conversationId: id,
      event: {
        type: 'run.started',
        conversationId: id,
        runId: 'rn_other_device',
        model: 'm',
        userMessageId: null,
        startedAt: now - 10_000,
      },
    } as never)
    expect(host.querySelector('.run-elapsed')?.textContent).toBe('3.0s')
    const emit = (seq: number, event: unknown) =>
      store.applyEvent({ seq, at: now - 7000, conversationId: id, event } as never)
    const request = {
      type: 'run.request',
      requestId: 'p',
      runId: 'rn_other_device',
      attempt: 0,
      max: 5,
    }
    emit(2, { ...request, phase: 'sent', at: now - 47000 })
    expect(host.querySelector('.run-live')?.textContent).toBe('正在请求 · 40 秒')
    emit(3, { ...request, phase: 'headers', at: now - 42000 })
    emit(4, {
      type: 'run.transfer',
      requestId: 'p',
      transfer: { stage: 'received', waitingSince: null },
    })
    expect(host.querySelector('.run-live')?.textContent).toBe('正在请求 · 40 秒')
    emit(5, {
      type: 'run.transfer',
      requestId: 'p',
      transfer: { stage: 'forwarding', waitingSince: now - 38000 },
    })
    expect(host.querySelector('.run-live')?.textContent).toBe('等待响应 · 31 秒')
    emit(6, { type: 'run.transfer', requestId: 'p', transfer: null })
    expect(host.querySelector('.run-live')?.textContent).toBe('等待响应 · 31 秒')
    emit(7, {
      type: 'run.retrying',
      requestId: 'p',
      runId: 'rn_other_device',
      attempt: 1,
      max: 5,
      backoffMs: 60000,
      at: now - 7000,
    })
    expect(host.querySelector('.run-live')?.textContent).toContain('60 秒后')
  } finally {
    dispose()
    host.remove()
    Date.now = nowBefore
    ;(store.client as unknown as { localTime: typeof localTimeBefore }).localTime = localTimeBefore
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

test('手动和自动压缩期间只显示压缩进度，自动压缩结束后恢复本轮累计耗时', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const id = 'cv_compacting'
  store.setState({
    activeConversation: id,
    busyConversations: [id],
    connection: 'ready',
    views: {},
  })
  store.openView(id)
  const host = document.createElement('div')
  document.body.append(host)
  jest.useFakeTimers()
  const dispose = render(() => <Transcript />, host)
  const compaction = (seq: number, runId: string, phase: 'started' | 'done') =>
    store.applyEvent({
      seq,
      at: Date.now(),
      conversationId: id,
      event: { type: 'compaction', runId, stepSeq: 1, phase },
    } as never)
  try {
    compaction(1, 'rn_manual', 'started')
    expect(host.querySelectorAll('.compaction-progress')).toHaveLength(1)
    expect(host.querySelectorAll('.run-strip').length).toBe(0)
    compaction(2, 'rn_manual', 'done')

    store.applyEvent({
      seq: 3,
      at: Date.now(),
      conversationId: id,
      event: {
        type: 'run.started',
        conversationId: id,
        runId: 'rn_turn',
        model: 'm',
        userMessageId: null,
        startedAt: Date.now(),
      },
    } as never)
    jest.advanceTimersByTime(1000)
    expect(host.querySelector('.run-elapsed')?.textContent).toBe('1.0s')
    compaction(4, 'rn_turn', 'started')
    jest.advanceTimersByTime(4000)
    expect(host.querySelectorAll('.compaction-progress')).toHaveLength(1)
    expect(host.querySelectorAll('.run-strip').length).toBe(0)
    compaction(5, 'rn_turn', 'done')
    expect(host.querySelectorAll('.compaction-progress').length).toBe(0)
    expect(host.querySelectorAll('.run-strip')).toHaveLength(1)
    expect(host.querySelector('.run-elapsed')?.textContent).toBe('5.0s')
  } finally {
    dispose()
    jest.useRealTimers()
    host.remove()
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

/**
 * 持续输出后的静默间隔按最后一段内容的时刻计算，刷新前后取值相同。
 *
 * 原始失败形状：按首段内容、步骤创建或页面加载时刻计算。t=0 收到首段、t=60 s 收到末段时，
 * 三种算法在 t=65 s 分别显示 65 秒、65 秒和 0 秒，正确值为 5 秒。
 */
test('间隔按最后内容时刻计算，刷新前后取值相同', async () => {
  const store = await import('../lib/store/index.ts')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const nowBefore = Date.now
  const { render } = await import('solid-js/web')
  const { LiveRunBar, createRunProgress } = await import('./transcript/status/LiveRunBar.tsx')
  const id = 'cv_silence'
  const t0 = 1_700_000_000_000
  let now = t0
  Date.now = () => now
  store.setState({
    activeConversation: id,
    busyConversations: [id],
    connection: 'ready',
    views: {},
  })
  store.openView(id)
  store.setState('views', id, 'runStartedAt', t0)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => {
      const progress = createRunProgress(
        () => store.viewOf(id),
        () => store.isConversationRunning(id),
      )
      return <LiveRunBar conversationId={id} view={store.viewOf(id)} progress={progress} />
    },
    host as unknown as HTMLElement,
  )
  const note = () => host.querySelector('.run-live')?.textContent
  try {
    // t=0 首段、t=60 s 末段，两段均经由实时事件到达。
    store.applyEvent({
      seq: 1,
      at: t0,
      conversationId: id,
      event: {
        type: 'run.request',
        runId: 'rn_silence',
        requestId: 'pr_silence',
        phase: 'sent',
        attempt: 0,
        max: 5,
        at: t0,
      },
    } as never)
    store.applyEvent({
      seq: 2,
      at: t0,
      conversationId: id,
      event: { type: 'text.delta', runId: 'rn_silence', stepId: 'st_1', delta: '首段', at: t0 },
    } as never)
    store.applyEvent({
      seq: 3,
      at: t0,
      conversationId: id,
      event: {
        type: 'text.delta',
        runId: 'rn_silence',
        stepId: 'st_1',
        delta: '末段',
        at: t0 + 60_000,
      },
    } as never)

    // 耗时与状态文字由同一个计时器的同一次更新计算：耗时显示新时刻时，状态文字已按该时刻求值。
    const elapsed = () => host.querySelector('.run-elapsed')?.textContent

    // t=65 s：距末段 5 秒，未达到切换提示的阈值，状态文字仍为「正在回复…」。
    now = t0 + 65_000
    await until(() => elapsed() === '65.0s', '耗时栏显示 65.0s')
    expect(now - store.viewOf(id).request!.lastContentAt!).toBe(5_000)
    expect(note()).toBe('正在回复…')

    // 再过 30 秒超过阈值：显示距末段的 35 秒。按首段计算会显示 95 秒。
    now = t0 + 95_000
    await until(() => elapsed() === '95.0s', '耗时栏显示 95.0s')
    expect(note()).toBe('等待响应 · 35 秒')
    expect(host.querySelector('.run-live')?.getAttribute('data-tip')).toBe(
      '已收到部分内容，正在等待下一段',
    )

    /*
     * 刷新：投影改由历史接口的快照写入，最后内容时刻取账本中的同一个值，
     * 因此状态文字保持不变。若按重新获取的时刻计算，间隔会归零，状态文字退回「正在回复…」。
     */
    store.setState('views', id, 'request', {
      requestId: 'pr_silence',
      attempt: 0,
      max: 5,
      phase: 'content' as const,
      backoffUntil: null,
      sentAt: t0,
      headersAt: t0,
      lastContentAt: t0 + 60_000,
    })
    expect(note()).toBe('等待响应 · 35 秒')
    expect(host.querySelector('.run-live')?.getAttribute('data-tip')).toBe(
      '已收到部分内容，正在等待下一段',
    )
  } finally {
    dispose()
    host.remove()
    Date.now = nowBefore
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

test('主会话与子会话状态行按真实参数进度显示，退避与重连仍能接管', async () => {
  const store = await import('../lib/store/index.ts')
  const workspaceBefore = store.workspace()
  const connectionBefore = store.state.connection
  const { render } = await import('solid-js/web')
  const { LiveRunBar, createRunProgress } = await import('./transcript/status/LiveRunBar.tsx')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const ids = ['cv_progress_main', 'cv_progress_child']
  store.setState({
    activeConversation: ids[0]!,
    busyConversations: ids,
    connection: 'ready',
    views: {},
  })
  store.openConversationTab(ids[1]!, '子会话')
  store.syncViews()
  // 静默提示按当前请求的最后内容时刻计算，因此直接把投影设为已有内容输出且 31 秒无新增内容。
  const silent = (conversationId: string) =>
    store.setState('views', conversationId, 'request', {
      requestId: 'pr_progress',
      attempt: 0,
      max: 5,
      phase: 'content' as const,
      backoffUntil: null,
      sentAt: null,
      headersAt: null,
      lastContentAt: Date.now() - 31_000,
      lastContentKind: 'thinking' as const,
      lastVisibleAt: Date.now() - 60_000,
    })
  for (const id of ids) {
    store.openView(id)
    store.setState('views', id, 'runStartedAt', Date.now() - 60_000)
    silent(id)
  }
  store.setState('views', ids[1]!, 'transcript', [
    { id: 'st_progress_thinking', kind: 'thinking', text: '先前的思考' },
  ])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => {
      const [main, child] = ids.map((id) =>
        createRunProgress(
          () => store.viewOf(id),
          () => store.isConversationRunning(id),
        ),
      )
      return (
        <>
          <LiveRunBar conversationId={ids[0]!} view={store.viewOf(ids[0]!)} progress={main!} />
          <LiveRunBar conversationId={ids[1]!} view={store.viewOf(ids[1]!)} progress={child!} />
          <TranscriptRows
            items={store.viewOf(ids[1]!).transcript}
            live={child!.running}
            thinking={child!.isThinking}
          />
        </>
      )
    },
    host as unknown as HTMLElement,
  )
  const progress = (conversationId: string) =>
    store.applyEvent({
      at: Date.now(),
      conversationId,
      event: { type: 'tool.generating', runId: 'rn_progress', at: Date.now() },
    } as never)
  const notes = () => [...host.querySelectorAll('.run-live')].map((el) => el.textContent)
  try {
    expect(notes()).toEqual(['等待响应 · 31 秒', '等待响应 · 31 秒'])
    const label = () => host.querySelector('.fold-label')?.textContent
    expect(label()).toContain('已思考')
    store.setState('views', ids[1]!, 'request', 'lastContentAt', Date.now())
    expect(label()).toContain('思考中')
    expect(notes()[1]).toBe('正在思考…')
    for (const phase of ['sent', 'headers']) {
      store.applyEvent({
        at: Date.now(),
        conversationId: ids[1],
        event: {
          type: 'run.request',
          phase,
          requestId: 'pr_next',
          runId: 'rn_progress',
          attempt: 0,
          max: 5,
          at: Date.now(),
        },
      } as never)
      expect(notes()[1]).toBe(phase === 'sent' ? '正在请求…' : '等待响应…')
      expect(label()).toContain('已思考')
      expect(host.querySelector('.fold-flow')).toBeNull()
    }
    silent(ids[1]!)
    progress(ids[0]!)
    expect(notes()[0]).toBe('正在生成…')
    expect(notes()[1]).toBe('等待响应 · 31 秒')
    expect(store.viewOf(ids[0]!).transcript).toHaveLength(0)
    progress(ids[1]!)
    expect(notes()).toEqual(['正在生成…', '正在生成…'])
    expect(host.querySelector('.fold-label')?.textContent).toContain('已思考')

    silent(ids[0]!)
    expect(notes()[0]).toBe('等待响应 · 31 秒')
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.retrying',
        runId: 'rn_progress',
        requestId: 'pr_progress',
        attempt: 1,
        max: 5,
        reason: '网络连接中断',
        backoffMs: 60_000,
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toMatch(/^第 1\/5 次重试 · (60|61) 秒后$/)
    expect(host.querySelector('.run-live')?.getAttribute('data-tip')).toBe(notes()[0])
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.request',
        runId: 'rn_progress',
        requestId: 'pr_retry',
        phase: 'sent',
        attempt: 1,
        max: 5,
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toBe('第 1/5 次重试 · 正在请求…')
    store.setState('views', ids[0]!, 'request', 'sentAt', Date.now() - 78_000)
    expect(notes()[0]).toMatch(/^第 1\/5 次重试 · 正在请求 · 7[78] 秒$/)
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.request',
        runId: 'rn_progress',
        requestId: 'pr_retry',
        phase: 'headers',
        attempt: 1,
        max: 5,
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toBe('第 1/5 次重试 · 等待响应…')
    store.setState('views', ids[0]!, 'request', 'headersAt', Date.now() - 45_000)
    expect(notes()[0]).toMatch(/^第 1\/5 次重试 · 等待响应 · 4[45] 秒$/)
    store.setState('views', ids[0]!, 'request', 'headersAt', Date.now())
    progress(ids[0]!)
    expect(notes()[0]).toBe('正在生成…')

    // 重发用尽之后等待服务恢复：不显示第几次重试，按恢复阶段的最长等待倒计时。
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.retrying',
        runId: 'rn_progress',
        requestId: 'pr_retry',
        attempt: 1,
        max: 5,
        recovery: true,
        reason: '网络连接中断',
        backoffMs: 120_000,
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toMatch(/^等待服务恢复 · 最多 (120|121) 秒$/)
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.request',
        runId: 'rn_progress',
        requestId: 'pr_recover',
        phase: 'sent',
        attempt: 1,
        max: 5,
        recovery: true,
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toBe('正在请求…')
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'text.delta',
        runId: 'rn_progress',
        stepId: 'st_recovered',
        delta: '恢复了',
        at: Date.now(),
      },
    } as never)
    expect(notes()[0]).toBe('正在回复…')
    const tip = () => host.querySelector('.run-live')?.getAttribute('data-tip')
    const transfer = (stage: string, waitingSince: number | null) =>
      store.applyEvent({
        at: Date.now(),
        conversationId: ids[0],
        event: {
          type: 'run.transfer',
          runId: 'rn_progress',
          requestId: 'pr_live',
          transfer: { stage, waitingSince },
        },
      } as never)
    const request = (phase: string) =>
      store.applyEvent({
        at: Date.now(),
        conversationId: ids[0],
        event: {
          type: 'run.request',
          runId: 'rn_progress',
          requestId: 'pr_live',
          phase,
          attempt: 0,
          max: 5,
          at: Date.now(),
        },
      } as never)
    request('sent')
    transfer('upload', null)
    expect(notes()[0]).toBe('正在请求…')
    expect(tip()).toBe('云端尚未收齐请求')
    store.setState('views', ids[0]!, 'request', 'sentAt', Date.now() - 269_000)
    expect(notes()[0]).toMatch(/^正在请求 · 26[89] 秒$/)
    expect(notes()[1]).not.toContain('正在请求')
    transfer('received', null)
    expect(notes()[0]).toMatch(/^正在请求 · 26[89] 秒$/)
    expect(tip()).toBe('云端已收齐请求')
    transfer('forwarding', Date.now())
    expect(notes()[0]).toBe('等待响应…')
    const waitingSince = Date.now() - 48_000
    transfer('forwarding', waitingSince)
    request('headers')
    expect(notes()[0]).toMatch(/^等待响应 · 4[78] 秒$/)
    expect(tip()).toBe('云端已请求上游，尚未收到响应')
    transfer('upstream', waitingSince)
    expect(notes()[0]).toMatch(/^等待响应 · 4[78] 秒$/)
    expect(tip()).toBe('上游已响应，尚未收到模型输出')
    transfer('returning', waitingSince)
    expect(notes()[0]).toMatch(/^等待响应 · 4[78] 秒$/)
    expect(tip()).toBe('云端已收到响应，正在回传')
    progress(ids[0]!)
    transfer('returning', waitingSince)
    expect(tip()).toBe('正在接收调用参数，工具尚未启动')
    expect(notes()[0]).toBe('正在生成…')
    // 参数停止到达才计入静默；再次收到参数即恢复生成状态。
    store.setState('views', ids[0]!, 'request', 'lastContentAt', Date.now() - 36_000)
    expect(notes()[0]).toMatch(/^等待响应 · 3[56] 秒$/)
    progress(ids[0]!)
    expect(notes()[0]).toBe('正在生成…')
    const reason = `连接被关闭：${'请求详情'.repeat(50)}`
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'run.retrying',
        runId: 'rn_progress',
        requestId: 'pr_live',
        attempt: 1,
        max: 5,
        reason,
        backoffMs: 0,
        at: Date.now(),
      },
    } as never)
    transfer('upload', null)
    expect(notes()[0]).toBe('第 1/5 次重试')
    expect(tip()).toBe(notes()[0])
    expect(host.textContent).not.toContain(reason)
    store.applyEvent({
      at: Date.now(),
      conversationId: ids[0],
      event: {
        type: 'tool.started',
        runId: 'rn_progress',
        stepId: 'st_progress',
        toolCallId: 'call_progress',
        toolName: 'write_file',
        batchId: 'bt_progress',
        callIndex: 0,
        waveIndex: 0,
        args: { path: 'page.html' },
        action: {
          kind: 'write',
          head: '文件读写',
          verb: '创建',
          object: 'page.html',
          target: 'page.html',
        },
      },
    } as never)
    expect(notes()[0]).toBe('正在执行…')
    expect(tip()).toBe('工具正在运行')
    expect(store.viewOf(ids[0]!).generatingToolCall).toBe(false)
    store.setState('connection', 'reconnecting')
    expect(notes()).toEqual([])
    store.setState('connection', 'ready')
    expect(notes()).toEqual(['正在执行…', '正在生成…'])
    expect(tip()).toBe('工具正在运行')
  } finally {
    dispose()
    host.remove()
    store.closePanelTab(`conversation-${ids[1]}`)
    await resetStore()
    store.setWorkspace(workspaceBefore)
    store.setState('connection', connectionBefore)
  }
})

test.each(['running', 'success', 'failure'] as const)(
  '文件卡显示实际落盘路径：%s',
  async (status) => {
    const store = await import('../lib/store/index.ts')
    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const workspaceBefore = store.workspace()
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [
            {
              id: 'tool-created-path',
              kind: 'tool',
              text: '',
              toolName: 'write_file',
              action: {
                kind: 'write',
                head: '文件读写',
                verb: '创建',
                object: 'page.html',
                target: 'page.html',
              },
              args: { path: 'page.html', mode: 'create', on_conflict: 'rename', content: 'new' },
              status,
              ...(status === 'success'
                ? {
                    outcome: {
                      status: 'success',
                      executed: true,
                      message: '创建 page-2.html',
                      data: { path: 'page-2.html' },
                      subject: 'page-2.html',
                      fileChanges: [
                        { path: 'page-2.html', changeType: 'created', additions: 1, deletions: 0 },
                      ],
                    },
                  }
                : {}),
            },
          ],
        },
      },
    })
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <Transcript />, host)
    try {
      expect(host.querySelector('.fold-target')?.getAttribute('data-tip')).toBe(
        status === 'success' ? '创建 page-2.html' : '创建 page.html',
      )
      expect(host.querySelector('.fold-label')?.textContent).toBe('文件读写')
    } finally {
      dispose()
      host.remove()
      await resetStore()
      store.setWorkspace(workspaceBefore)
    }
  },
)

test('分段读取的文件行在路径后显示行号范围', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  store.setState({
    activeConversation: CV,
    busyConversations: [],
    views: {
      [CV]: {
        history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
        changes: null,
        runUserMessageId: null,
        runStartedAt: null,
        runId: null,
        liveSeq: 0,
        runSeq: 0,
        usage: null,
        generatingToolCall: false,
        request: null,
        error: null,
        transcript: [
          {
            id: 'read-mid',
            kind: 'tool',
            text: '',
            toolName: 'read_file',
            action: {
              kind: 'read',
              head: '文件读写',
              verb: '读取',
              object: 'scripts/check.py',
              target: 'scripts/check.py',
            },
            args: { path: 'scripts/check.py', offset: 395, limit: 54 },
            status: 'success',
            outcome: {
              status: 'success',
              executed: true,
              message: '读取 scripts/check.py（54 行，已截断）',
              data: { content: '', startLine: 395, endLine: 448, totalLines: 700 },
              subject: 'scripts/check.py:395-448',
            },
          },
        ],
      },
    },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host)
  try {
    expect(host.querySelector('.fold-target')?.getAttribute('data-tip')).toBe(
      '读取 scripts/check.py:395-448',
    )
  } finally {
    dispose()
    host.remove()
    await resetStore()
    store.setWorkspace(workspaceBefore)
  }
})

test('在面板中打开文件的工具行显示「面板控制 · 打开 page.html」，行内没有按钮，双击标题行打开或收起面板', async () => {
  const store = await import('../lib/store/index.ts')
  const { delegateEvents, render } = await import('solid-js/web')
  delegateEvents(['dblclick', 'mousedown'])
  const { Transcript } = await import('./Transcript.tsx')
  const workspaceBefore = store.workspace()
  store.setState({
    activeConversation: CV,
    busyConversations: [],
    views: {
      [CV]: {
        history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
        changes: null,
        runUserMessageId: null,
        runStartedAt: null,
        runId: null,
        liveSeq: 0,
        runSeq: 0,
        usage: null,
        generatingToolCall: false,
        request: null,
        error: null,
        transcript: [
          {
            id: 'open-page',
            kind: 'tool',
            text: '',
            toolName: 'open_in_panel',
            action: {
              kind: 'call',
              head: '面板控制',
              verb: '打开',
              object: 'page.html',
              target: 'page.html',
            },
            args: { path: 'page.html' },
            status: 'success',
            outcome: {
              status: 'success',
              executed: true,
              message: '已请求界面在右侧面板打开 page.html',
              data: { path: 'page.html' },
            },
          },
        ],
      },
    },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host)
  try {
    expect(host.querySelector('.fold-label')?.textContent).toBe('面板控制')
    expect(host.querySelector('.fold-target')?.getAttribute('data-tip')).toBe('打开 page.html')
    expect([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '打开')).toBe(
      false,
    )
    const dblclick = () =>
      host
        .querySelector('.fold-label')
        ?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    store.closePanel()
    dblclick()
    expect(store.sidePanel()).toBe('files')
    expect(store.openFile()).toBe('page.html')
    dblclick()
    expect(store.sidePanel()).toBe(null)
  } finally {
    store.closePanel()
    dispose()
    host.remove()
    await resetStore()
    store.setWorkspace(workspaceBefore)
  }
})

test('面板查询沿用折叠工具行，展开后才显示发送时的文件', async () => {
  const { render } = await import('solid-js/web')
  const { GenericToolCard } = await import('./transcript/tools/GenericToolCard.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const item = {
    id: 'get-view',
    kind: 'tool',
    text: '',
    toolName: 'get_viewing',
    action: { kind: 'read', head: '面板查询', verb: '查看', object: '当前文件', target: null },
    args: {},
    status: 'success',
    outcome: {
      status: 'success',
      executed: true,
      message: '发送消息时本端显示的文件：作品/甲.canvas.json',
      data: { path: '作品/甲.canvas.json', source: 'visible' },
    },
  } as const
  const dispose = render(() => <GenericToolCard item={item} />, host)
  try {
    expect(host.querySelector('.fold-label')?.textContent).toBe('面板查询')
    expect(host.querySelector('.fold-target')?.getAttribute('data-tip')).toBe('查看 当前文件')
    expect(host.textContent).not.toContain('作品/甲.canvas.json')
    const fold = host.querySelector('details')!
    fold.open = true
    fold.dispatchEvent(new Event('toggle'))
    expect(host.querySelector('.fold-out')?.textContent).toContain('作品/甲.canvas.json')
  } finally {
    dispose()
    host.remove()
  }
})

describe('工具图片回放', () => {
  test('read_file 图片只交给模型，不自动渲染为会话图片', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [
            {
              id: 'tool-image-history',
              kind: 'tool',
              text: '',
              toolName: 'read_file',
              action: {
                kind: 'read',
                head: '文件读写',
                verb: '读取',
                object: 'art/result.png',
                target: 'art/result.png',
              },
              args: { path: 'art/result.png' },
              status: 'success',
              outcome: {
                status: 'success',
                executed: true,
                message: '读取 art/result.png（图片）',
                data: { images: [{ data: 'aGVsbG8=', mime: 'image/png' }] },
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    try {
      const image = host.querySelector<HTMLImageElement>('.tool-images img')
      expect(image).toBeNull()
      expect((host.querySelector('details') as HTMLDetailsElement | null)?.open).toBe(false)
    } finally {
      dispose()
      host.remove()
    }
  })

  test('仅当 outcome 明确声明 inline 时恢复图片', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [
            {
              id: 'tool-image-inline',
              kind: 'tool',
              text: '',
              toolName: 'generate_image',
              action: {
                kind: 'run',
                head: '媒体生成',
                verb: '运行',
                object: 'art/result.png',
                target: 'art/result.png',
              },
              args: { path: 'art/result.png' },
              status: 'success',
              outcome: {
                status: 'success',
                executed: true,
                message: '生成 art/result.png',
                data: { images: [{ data: 'aGVsbG8=', mime: 'image/png' }] },
                presentation: { images: 'inline' },
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    try {
      const image = host.querySelector<HTMLImageElement>('.tool-images img')
      expect(image).not.toBeNull()
      expect(image?.src).toBe('data:image/png;base64,aGVsbG8=')
      expect((host.querySelector('details') as HTMLDetailsElement | null)?.open).toBe(false)
    } finally {
      dispose()
      host.remove()
    }
  })
})

describe('编排画布', () => {
  test('并行节点按等宽列排成一行，图直接位于卡片内，没有横向滚动层', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'wf-four',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                action: {
                  kind: 'run',
                  head: '任务派发',
                  verb: '运行',
                  object: '四个候选',
                  target: '四个候选',
                },
                args: {
                  goal: '四个候选',
                  nodes: [
                    { id: 'a', kind: 'temp', name: 'glm' },
                    { id: 'b', kind: 'temp', name: 'qwen' },
                    { id: 'c', kind: 'temp', name: 'deepseek' },
                    { id: 'd', kind: 'temp', name: 'gemini' },
                  ],
                },
                status: 'running',
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const layers = host.querySelectorAll<HTMLElement>('.wf-layer')
      expect(layers).toHaveLength(3)
      expect(layers[1]?.style.gridTemplateColumns).toBe('repeat(4, minmax(0, 1fr))')
      expect(layers[1]?.style.maxWidth).toBe('676px')
      expect(host.querySelector('.wf-card > .wf-graph')).not.toBeNull()
      expect(layers[1]?.querySelector('.wf-node-name')?.classList.contains('truncate')).toBe(false)
    } finally {
      dispose()
    }
  })

  type WireNode = { key: string; needs: string[] }
  type Segment = { axis: 'horizontal' | 'vertical'; fixed: number; from: number; to: number }

  /**
   * 按组件写入各层的样式推算节点位置并生成连线，再按图的读法核对：从一个上游的下边出发，
   * 沿连线只向下或水平移动，能到达的节点必须恰好是依赖它的节点。
   * 节点高 44、行距与层距 26，与样式表一致。
   */
  async function drawWorkflow(layers: WireNode[][], width: number) {
    const mod = await import('../lib/workflow-layout.ts')
    const plan = mod.layoutWorkflowGraph(layers, width)
    const inner = width - mod.workflowRailWidth(plan.rails)
    const px = (value: string) => Number.parseFloat(value)
    let narrowest = Number.POSITIVE_INFINITY
    const place = (lanes: readonly number[]) => {
      const rects = new Map<string, { left: number; right: number; top: number; bottom: number }>()
      let y = 0
      for (const [li, layer] of layers.entries()) {
        const style = mod.workflowLayerStyle(plan.layers[li]!, lanes[li] ?? 0)
        const gap = px(style['column-gap'])
        const [left, right] = style['padding-inline'].split(' ').map(px) as [number, number]
        const outer = Math.min(inner, px(style['max-width']))
        const cols = plan.layers[li]!.cols
        const cell = (outer - left - right - (cols - 1) * gap) / cols
        narrowest = Math.min(narrowest, cell)
        if (li > 0) y += 26 + px(style['margin-top'])
        for (const [i, n] of layer.entries()) {
          const x = (inner - outer) / 2 + left + (i % cols) * (cell + gap)
          const top = y + Math.floor(i / cols) * 70
          rects.set(n.key, { left: x, right: x + cell, top, bottom: top + 44 })
        }
        y += Math.ceil(layer.length / cols) * 70 - 26
      }
      return rects
    }
    // 横线数只由横坐标决定：按它调整层间空白后再次布线，横线数必须不变。
    const first = mod.routeWorkflowWires(plan, place([]), width)
    const rects = place(first.lanes)
    const routed = mod.routeWorkflowWires(plan, rects, width)
    const stable = JSON.stringify(first.lanes) === JSON.stringify(routed.lanes)

    // 长度为零的线段不绘制；多个目标共用的线段只保留一份。
    const unique = new Map<string, Segment>()
    for (const s of routed.segments) {
      const from = Math.min(s.from, s.to)
      const to = Math.max(s.from, s.to)
      if (from < to) unique.set(`${s.axis}:${s.fixed}:${from}:${to}`, { ...s, from, to })
    }
    const segments = [...unique.values()]
    const vertical = segments.filter((s) => s.axis === 'vertical')
    const horizontal = segments.filter((s) => s.axis === 'horizontal')

    // 穿过节点内部的线段。
    const through = segments.filter((s) =>
      [...rects.values()].some((r) => {
        const [a0, a1, b0, b1] =
          s.axis === 'horizontal'
            ? [r.top, r.bottom, r.left, r.right]
            : [r.left, r.right, r.top, r.bottom]
        return s.fixed > a0 + 1 && s.fixed < a1 - 1 && s.to > b0 + 1 && s.from < b1 - 1
      }),
    )

    // 平行、间距小于 4px 且有重叠区间的两条线段：图上无法分辨是一条线还是两条线。
    let close = 0
    for (const group of [vertical, horizontal]) {
      for (const [i, a] of group.entries()) {
        for (const b of group.slice(i + 1)) {
          const apart = Math.abs(a.fixed - b.fixed)
          if (apart > 0 && apart < 4 && a.from < b.to && b.from < a.to) close += 1
        }
      }
    }

    /*
     * 线段在端点处相连：一条线段的端点落在另一条线段上时两者相连，垂直穿过而没有端点时只是相交。
     * 竖线只能向下通行，横线双向通行。
     */
    const point = (x: number, y: number) => `${x},${y}`
    const ends = new Set<string>()
    const ysAt = new Map<number, number[]>()
    const xsAt = new Map<number, number[]>()
    for (const s of segments) {
      for (const along of [s.from, s.to]) {
        const [x, y] = s.axis === 'vertical' ? [s.fixed, along] : [along, s.fixed]
        if (ends.has(point(x, y))) continue
        ends.add(point(x, y))
        ysAt.set(x, [...(ysAt.get(x) ?? []), y])
        xsAt.set(y, [...(xsAt.get(y) ?? []), x])
      }
    }
    const next = new Map<string, string[]>()
    const link = (from: string, to: string) => next.set(from, [...(next.get(from) ?? []), to])
    for (const s of vertical) {
      const ys = (ysAt.get(s.fixed) ?? []).filter((y) => y >= s.from && y <= s.to)
      ys.sort((a, b) => a - b)
      for (let i = 1; i < ys.length; i += 1) {
        link(point(s.fixed, ys[i - 1]!), point(s.fixed, ys[i]!))
      }
    }
    for (const s of horizontal) {
      const xs = (xsAt.get(s.fixed) ?? []).filter((x) => x >= s.from && x <= s.to)
      xs.sort((a, b) => a - b)
      for (let i = 1; i < xs.length; i += 1) {
        link(point(xs[i - 1]!, s.fixed), point(xs[i]!, s.fixed))
        link(point(xs[i]!, s.fixed), point(xs[i - 1]!, s.fixed))
      }
    }
    const at = (v: number) => Math.round(v) + 0.5
    /** 在节点下边开始（输出）或在节点上边结束（输入）的竖线端点。 */
    const terminals = (key: string, side: 'top' | 'bottom') => {
      const r = rects.get(key)!
      return vertical
        .filter(
          (s) =>
            s.fixed >= r.left &&
            s.fixed <= r.right &&
            (side === 'top' ? s.to : s.from) === at(r[side]),
        )
        .map((s) => point(s.fixed, at(r[side])))
    }
    const nodes = layers.flat()
    const wrong: string[] = []
    for (const source of nodes) {
      const reached = new Set(terminals(source.key, 'bottom'))
      const queue = [...reached]
      for (let head = queue.shift(); head !== undefined; head = queue.shift()) {
        for (const to of next.get(head) ?? []) {
          if (reached.has(to)) continue
          reached.add(to)
          queue.push(to)
        }
      }
      for (const target of nodes) {
        const expected = target.needs.includes(source.key)
        const drawn = terminals(target.key, 'top').some((end) => reached.has(end))
        if (expected !== drawn) {
          wrong.push(`${source.key}→${target.key} 应为 ${expected}，图中为 ${drawn}`)
        }
      }
    }

    // 相交而不相连的点：绘出的竖线在该点上下各断开 3px，其余位置与线段完全一致。
    const crossed: { x: number; y: number }[] = []
    for (const v of vertical) {
      for (const h of horizontal) {
        if (h.fixed <= v.from || h.fixed >= v.to || v.fixed <= h.from || v.fixed >= h.to) continue
        if (ends.has(point(v.fixed, h.fixed))) continue
        if (!crossed.some((c) => c.x === v.fixed && c.y === h.fixed)) {
          crossed.push({ x: v.fixed, y: h.fixed })
        }
      }
    }
    const drawnVertical = mod
      .mergeWorkflowEdgeSegments(routed.segments.map((segment) => ({ ...segment, live: false })))
      .flatMap(({ d }) => {
        const match = /^M([\d.]+) ([\d.]+)V([\d.]+)$/.exec(d)
        return match ? [{ x: Number(match[1]), from: Number(match[2]), to: Number(match[3]) }] : []
      })
    const unbroken = crossed.filter(({ x, y }) =>
      drawnVertical.some((v) => v.x === x && v.from < y + 3 && v.to > y - 3),
    )
    const spans = new Map<number, [number, number][]>()
    for (const s of vertical) spans.set(s.fixed, [...(spans.get(s.fixed) ?? []), [s.from, s.to]])
    let expectedLength = -6 * crossed.length
    for (const list of spans.values()) {
      let end = Number.NEGATIVE_INFINITY
      for (const [from, to] of list.sort((a, b) => a[0] - b[0])) {
        if (to > end) expectedLength += to - Math.max(from, end)
        end = Math.max(end, to)
      }
    }
    const drawnLength = drawnVertical.reduce((sum, v) => sum + v.to - v.from, 0)
    // 绘制到图的左右边界之外的线段。
    const outside = segments.filter((seg) =>
      (seg.axis === 'vertical' ? [seg.fixed] : [seg.from, seg.to]).some(
        (x) => x < 0 || x > width + routed.overflow,
      ),
    )

    return {
      plan,
      lanes: routed.lanes,
      overflow: routed.overflow,
      stable,
      narrowest,
      outside,
      through,
      close,
      crossings: crossed.length,
      unbroken,
      missing: expectedLength - drawnLength,
      wrong,
    }
  }

  const fan = (count: number, needs: string[], prefix: string): WireNode[] =>
    Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i + 1}`, needs }))

  /** 一张图的全部缺陷：依赖连接有误、线段穿过节点、相交处没有断开、两条线过近、线段越出图的边界。 */
  const faults = (drawn: Awaited<ReturnType<typeof drawWorkflow>>) => [
    ...drawn.wrong,
    ...(drawn.through.length > 0 ? [`穿过节点 ${drawn.through.length}`] : []),
    ...(drawn.unbroken.length > 0 ? [`相交处未断开 ${drawn.unbroken.length}`] : []),
    ...(drawn.missing !== 0 ? [`竖线长度相差 ${drawn.missing}`] : []),
    ...(drawn.close > 0 ? [`间距过小 ${drawn.close}`] : []),
    ...(drawn.outside.length > 0 ? [`越出边界 ${drawn.outside.length}`] : []),
    ...(drawn.stable ? [] : ['横线数在第二次布线时变化']),
  ]

  /** 原始失败形状：一次派发多个子 agent，全部排在一行，图宽超出卡片。 */
  test('图宽不足时一层分为节点数相近的多行，未测量时不换行', async () => {
    const { layoutWorkflowGraph } = await import('../lib/workflow-layout.ts')
    const cols = (count: number, width: number) =>
      layoutWorkflowGraph(
        [
          [{ key: 'in', needs: [] }],
          fan(count, ['in'], 'a'),
          [{ key: 'out', needs: fan(count, [], 'a').map((n) => n.key) }],
        ],
        width,
      ).layers[1]?.cols
    expect(cols(6, 0)).toBe(6)
    expect(cols(4, 650)).toBe(4)
    expect(cols(6, 650)).toBe(3)
    expect(cols(7, 650)).toBe(4)
    expect(cols(6, 320)).toBe(2)
    expect(cols(6, 100)).toBe(1)
  })

  test('七个并行节点换行后，每个节点各自连到入口与出口，连线不穿过节点、互不相交', async () => {
    const a = fan(7, ['in'], 'a')
    for (const width of [650, 420, 300]) {
      const drawn = await drawWorkflow(
        [[{ key: 'in', needs: [] }], a, [{ key: 'out', needs: a.map((n) => n.key) }]],
        width,
      )
      expect(drawn.plan.layers[1]?.wrapped).toBe(true)
      expect(faults(drawn)).toEqual([])
      expect(drawn.crossings).toBe(0)
    }
  })

  test('一一对应的两层都换行时，每条依赖单独成线，不与其他依赖相连', async () => {
    const a = fan(6, ['in'], 'a')
    const b = a.map((n, i) => ({ key: `b${i + 1}`, needs: [n.key] }))
    for (const width of [650, 420]) {
      const drawn = await drawWorkflow(
        [[{ key: 'in', needs: [] }], a, b, [{ key: 'out', needs: b.map((n) => n.key) }]],
        width,
      )
      expect(drawn.plan.layers[2]?.wrapped).toBe(true)
      expect(faults(drawn)).toEqual([])
      expect(drawn.crossings).toBe(0)
    }
  })

  test('同一层内依赖不同的节点换行后各自连到自己的上游', async () => {
    // b1 至 b3 依赖 x，b4 至 b6 依赖 y；下游 p 只依赖前三个，q 只依赖后三个。
    const b = [...fan(3, ['x'], 'b'), ...fan(3, ['y'], 'c')]
    const drawn = await drawWorkflow(
      [
        [{ key: 'in', needs: [] }],
        [
          { key: 'x', needs: ['in'] },
          { key: 'y', needs: ['in'] },
        ],
        b,
        [
          { key: 'p', needs: ['b1', 'b2', 'b3'] },
          { key: 'q', needs: ['c1', 'c2', 'c3'] },
        ],
      ],
      420,
    )
    expect(drawn.plan.layers[2]?.wrapped).toBe(true)
    expect(faults(drawn)).toEqual([])
  })

  test('跨层依赖沿图的右侧下行，不穿过中间换行的一层', async () => {
    const a = fan(6, ['in'], 'a')
    const drawn = await drawWorkflow(
      [
        [{ key: 'in', needs: [] }],
        [
          { key: 'x', needs: ['in'] },
          { key: 'y', needs: ['in'] },
        ],
        fan(6, ['x'], 'a'),
        [{ key: 'out', needs: [...a.map((n) => n.key), 'y'] }],
      ],
      650,
    )
    expect(drawn.plan.rails).toBe(1)
    expect(faults(drawn)).toEqual([])
  })

  test('上下两层位置对齐、依赖交错时，正上方的节点不与正下方的节点相连', async () => {
    // s2 位于 t2 正上方而 t2 不依赖 s2：两者的竖线横坐标相同，不能绘制于同一条竖线上。
    const drawn = await drawWorkflow(
      [
        [{ key: 'in', needs: [] }],
        fan(3, ['in'], 's'),
        [
          { key: 't1', needs: ['s2'] },
          { key: 't2', needs: ['s1', 's3'] },
          { key: 't3', needs: ['s2'] },
        ],
      ],
      651,
    )
    expect(faults(drawn)).toEqual([])
    expect(drawn.crossings).toBeGreaterThan(0)
  })

  test('一个上游通向两组依赖时，另一组的上游不沿它的输出线到达不依赖自己的节点', async () => {
    // p 只依赖 x，q 依赖 x 与 y：y 的连线不能经 x 的输出线到达 p。
    for (const order of [
      ['p', 'q'],
      ['q', 'p'],
    ]) {
      const drawn = await drawWorkflow(
        [
          [{ key: 'in', needs: [] }],
          [
            { key: 'x', needs: ['in'] },
            { key: 'y', needs: ['in'] },
          ],
          order.map((key) => ({ key, needs: key === 'p' ? ['x'] : ['x', 'y'] })),
        ],
        650,
      )
      expect(faults(drawn)).toEqual([])
    }
  })

  /**
   * 固定种子的随机依赖图：失败时可按同一序列复现。乘法用 `Math.imul`：
   * 普通乘法的结果超出双精度整数范围后低位恒定，取余得到的值不再变化。
   */
  const randomGraphs = (start: number) => {
    let seed = start
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
    }
    /** `sparse` 越大依赖越少：各组依赖互不相干时，多余的连线才会被判为错误。 */
    const graph = (sparse: number) => {
      const layers: WireNode[][] = [[{ key: 'in', needs: [] }]]
      const depth = 1 + random(4)
      for (let li = 1; li <= depth; li += 1) {
        const above = layers[li - 1]!
        const earlier = layers.slice(0, li - 1).flat()
        layers.push(
          Array.from({ length: 1 + random(8) }, (_, i) => {
            // 至少依赖上一层的一个节点，层号才等于最长依赖链的长度。
            const needs = new Set([above[random(above.length)]!.key])
            for (const n of above) if (random(3 * sparse) === 0) needs.add(n.key)
            for (const n of earlier) if (random(6 * sparse) === 0) needs.add(n.key)
            return { key: `n${li}_${i}`, needs: [...needs] }
          }),
        )
      }
      return layers
    }
    return { random, graph }
  }

  test('随机生成的依赖图在各种宽度下，每个上游沿连线向下只到达依赖它的节点', async () => {
    const { random, graph } = randomGraphs(20261113)
    const failures: string[] = []
    let crossings = 0
    let nodes = 0
    for (let round = 0; round < 300; round += 1) {
      const layers = graph(round % 2 === 0 ? 10 : 1)
      const width = 300 + random(1100)
      const drawn = await drawWorkflow(layers, width)
      // 图宽无法容纳一列最小宽度的节点与它两侧的通道时没有可行的排列，不在核对范围内。
      if (drawn.narrowest < 128) continue
      crossings += drawn.crossings
      nodes += layers.flat().length
      const found = faults(drawn)
      if (found.length > 0)
        failures.push(`第 ${round} 轮 宽 ${width}：${found.slice(0, 3).join('；')}`)
    }
    expect(failures).toEqual([])
    // 生成的图须有足够的规模与相交：序列退化为只含一至两个节点的图时，上面的核对不再有意义。
    expect(nodes).toBeGreaterThan(3000)
    expect(crossings).toBeGreaterThan(1000)
  })

  test('图宽以内无法容纳全部连线时，多出的连线绘制于图的右侧并上报越出的宽度，依赖连接不变', async () => {
    // 依赖密集的图使用较窄的图宽，取序列中前几张无法容纳的图。
    const { random, graph } = randomGraphs(7)
    let overflowing = 0
    for (let round = 0; round < 4000 && overflowing < 3; round += 1) {
      const layers = graph(1)
      const drawn = await drawWorkflow(layers, 330 + random(150))
      if (drawn.narrowest < 128 || drawn.overflow === 0) continue
      overflowing += 1
      expect(faults(drawn)).toEqual([])
    }
    expect(overflowing).toBe(3)
    // 找到三张目标图须绘制约 900 张图，全部是计算，没有按真实时间的等待；较慢的构建机上超过默认的 5 秒上限。
  }, 60_000)

  test('共享入口的共线区间只生成一份路径', async () => {
    const { mergeWorkflowEdgeSegments } = await import('../lib/workflow-layout.ts')
    const paths = mergeWorkflowEdgeSegments([
      { axis: 'vertical', fixed: 100.5, from: 20.5, to: 40.5, live: false },
      { axis: 'vertical', fixed: 100.5, from: 20.5, to: 40.5, live: false },
      { axis: 'horizontal', fixed: 40.5, from: 20.5, to: 100.5, live: false },
      { axis: 'horizontal', fixed: 40.5, from: 60.5, to: 100.5, live: false },
      { axis: 'horizontal', fixed: 40.5, from: 100.5, to: 180.5, live: false },
    ])

    expect(paths).toEqual([
      { d: 'M100.5 20.5V40.5', live: false },
      { d: 'M20.5 40.5H180.5', live: false },
    ])
  })

  test('活动依赖与静态依赖共线时拆分为不重叠的区间', async () => {
    const { mergeWorkflowEdgeSegments } = await import('../lib/workflow-layout.ts')
    const paths = mergeWorkflowEdgeSegments([
      { axis: 'horizontal', fixed: 40.5, from: 20.5, to: 100.5, live: false },
      { axis: 'horizontal', fixed: 40.5, from: 60.5, to: 100.5, live: true },
    ])

    expect(paths).toEqual([
      { d: 'M20.5 40.5H60.5', live: false },
      { d: 'M60.5 40.5H100.5', live: true },
    ])
  })

  /** 失败只显示红色边框与底部一行原因：卡片顶部不显示动作、状态与耗时，同一信息不重复显示。 */
  test('失败的卡片没有标题行，原因只显示在底部一行', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'wf-head',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                action: {
                  kind: 'run',
                  head: '任务派发',
                  verb: '运行',
                  object: '四个候选',
                  target: '四个候选',
                },
                args: {
                  goal: '四个候选',
                  nodes: [{ id: 'a', kind: 'temp', name: 'glm', task: '做' }],
                },
                status: 'failure',
                durationMs: 2500,
                outcome: {
                  status: 'failure',
                  executed: true,
                  message: 'Workflow 执行失败，本次返回 0 个回执',
                },
              },
              {
                id: 'sub-head',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                action: {
                  kind: 'run',
                  head: '任务派发',
                  verb: '运行',
                  object: 'qwen-racer',
                  target: 'qwen-racer',
                },
                args: { kind: 'role', role: 'qwen-racer', task: '继续优化' },
                status: 'failure',
                outcome: { status: 'failure', executed: true, message: 'qwen-racer 失败：超时' },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      expect(host.querySelectorAll('.wf-head')).toHaveLength(0)
      expect([...host.querySelectorAll('.wf-error')].map((e) => e.textContent)).toEqual([
        'Workflow 执行失败，本次返回 0 个回执',
        'qwen-racer 失败：超时',
      ])
      expect(host.querySelectorAll('.wf-card.failed')).toHaveLength(2)
    } finally {
      dispose()
    }
  })

  /** 原始形状：派发参数校验失败时，报错逐条列出全部未完成待办，整段换行占满卡片。 */
  test('失败原因与读数条的停止原因同一做法：单行显示，悬停提示全文，不加展开按钮', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const message = `parentTodo 不在当前未完成清单中：${'「某一项未完成待办」、'.repeat(12)}`
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'sub-long',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                action: {
                  kind: 'run',
                  head: '任务派发',
                  verb: '运行',
                  object: '评审',
                  target: '评审',
                },
                args: { kind: 'temp', name: '评审', task: '评审方案' },
                status: 'failure',
                outcome: { status: 'failure', executed: true, message },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const error = host.querySelector('.wf-error') as HTMLElement
      expect(error.textContent).toBe(message)
      expect(error.getAttribute('data-tip')).toBe(message)
      expect(error.querySelector('button')).toBeNull()
    } finally {
      dispose()
    }
  })

  test('排队的节点只通过样式调暗，次行仍显示其指令', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'wf-queued',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                args: {
                  goal: '并行执行',
                  nodes: [{ id: 'fifth', kind: 'temp', name: 'gemini', task: '实现第五版' }],
                },
                status: 'running',
                nodes: { fifth: { label: 'Gemini 开发者', phase: 'queued' } },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const cell = host.querySelector('.wf-node.queued')
      expect(cell?.querySelector('.wf-node-name')?.textContent).toBe('Gemini 开发者')
      expect(cell?.querySelector('.wf-node-task')?.textContent).toBe('实现第五版')
    } finally {
      dispose()
    }
  })

  /**
   * 种类是状态中的一个字段，主行右侧显示 `SUBAGENT_KIND_LABEL` 中对应的名称；
   * 没有状态的节点不显示标签。不要改为显示字段原值，因为它是内部枚举名。
   */
  test('每个节点按状态中的种类显示标签', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'wf-kind',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                args: {
                  goal: '三种各一格',
                  nodes: [
                    { id: 'r', kind: 'role', role: 'reviewer', task: '审' },
                    { id: 't', kind: 'temp', name: '查资料', task: '查' },
                    { id: 'c', kind: 'cli', cli: 'claude', task: '改' },
                    { id: 'n', kind: 'temp', name: '还没派', task: '等' },
                  ],
                },
                status: 'running',
                nodes: {
                  r: { label: '审查员', phase: 'working', kind: 'role' },
                  t: { label: '查资料', phase: 'working', kind: 'temp' },
                  c: { label: 'Anthropic claude', phase: 'working', kind: 'cli' },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      expect([...host.querySelectorAll('.wf-node-kind')].map((e) => e.textContent)).toEqual([
        '角色',
        '临时',
        '外部 CLI',
      ])
    } finally {
      dispose()
    }
  })

  /**
   * 原始失败形状：继续派发的参数中只有子 agent id，按参数推测种类会把外部 CLI 识别为
   * 内置子 agent，打开后是一条没有正文的子会话。种类只从状态中读取。
   */
  test('继续派发的外部 CLI 节点打开 CLI 页', async () => {
    const { delegateEvents, render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const { closePanelTab, panelTabs } = await import('../lib/store/index.ts')
    // 点击经由 solid 的事件委托：处理器注册在 document 上，因此宿主元素必须位于文档中，
    // 而委托只在模块首次加载时注册一次，所用的 document 由其他测试文件注册。
    const host = document.createElement('div')
    document.body.append(host)
    delegateEvents(['click'])
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'st_cli',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                args: { subagent: 'cv_cli', task: '接着审' },
                status: 'running',
                nodes: {
                  child: {
                    label: 'claude 代码审查',
                    phase: 'working',
                    kind: 'cli',
                    subagentId: 'cv_cli',
                  },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const cell = host.querySelector<HTMLButtonElement>('button.wf-node')
      expect(cell?.disabled).toBe(false)
      cell?.click()
      expect(panelTabs().map((t) => [t.id, t.kind, t.title])).toEqual([
        ['cli-st_cli-child', 'cli', 'claude 代码审查'],
      ])
    } finally {
      for (const tab of panelTabs()) closePanelTab(tab.id)
      dispose()
      host.remove()
    }
  })

  test('子会话压缩命令渲染为普通工具折叠行，不渲染为补充说明派发卡', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'st_compact',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                args: { subagent: 'cv_0mxcyjxj700004abkrf', command: 'compact' },
                action: {
                  kind: 'edit',
                  head: '任务派发',
                  verb: '压缩',
                  object: 'cv_0mxcyjxj700004abkrf',
                  target: 'cv_0mxcyjxj700004abkrf',
                },
                status: 'success',
                outcome: {
                  status: 'success',
                  executed: true,
                  subject: 'Neon 新版盲测',
                  message: '子会话上下文已压缩',
                  data: {
                    subagentId: 'cv_0mxcyjxj700004abkrf',
                    name: 'Neon 新版盲测',
                    command: 'compact',
                  },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      expect(host.querySelector('.wf-card')).toBeNull()
      expect(host.textContent).not.toContain('补充说明')
      expect(host.textContent).toContain('任务派发')
      expect(host.textContent).toContain('压缩 Neon 新版盲测')
    } finally {
      dispose()
    }
  })

  test('workflow 审查调用显示为折叠行，标题取检查点名称而非派发卡片', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'st_root',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                args: {
                  goal: '目标',
                  nodes: [
                    { id: 'a', name: '开发', task: '写代码' },
                    { id: 'gate', kind: 'checkpoint', label: '阶段审查', needs: ['a'] },
                  ],
                },
                status: 'success',
              },
              {
                id: 'st_review',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                args: {
                  workflowId: 'st_root',
                  checkpointId: 'gate',
                  decision: 'approve',
                  note: '通过',
                },
                status: 'success',
                outcome: {
                  status: 'success',
                  executed: true,
                  message: 'Workflow 已完成。',
                  data: {
                    workflowId: 'st_root',
                    dispatched: [],
                    review: { checkpointId: 'gate', decision: 'approve', note: '通过' },
                  },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      expect(host.querySelectorAll('.wf-card')).toHaveLength(1)
      const review = host.querySelectorAll('.fold')[0]
      expect(review?.textContent).toContain('任务派发')
      expect(review?.textContent).toContain('批准 阶段审查')
    } finally {
      dispose()
    }
  })

  test('向执行中的子会话追加补充指令时显示真实名称并可打开该子会话', async () => {
    const { delegateEvents, render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const { closePanelTab, panelTabs } = await import('../lib/store/index.ts')
    const host = document.createElement('div')
    document.body.append(host)
    delegateEvents(['click'])
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'st_steer',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                args: { subagent: 'cv_0mxcyjxj700004abkrf', task: '补充核对标点' },
                status: 'success',
                outcome: {
                  status: 'success',
                  executed: true,
                  message: '已作为补充指令送入',
                  data: {
                    subagentId: 'cv_0mxcyjxj700004abkrf',
                    kind: 'temp',
                    name: 'Neon 新版盲测',
                  },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      expect(host.querySelector('.wf-goal')?.textContent).toBe('补充说明')
      const cell = host.querySelector<HTMLButtonElement>('button.wf-node')
      expect(cell?.querySelector('.wf-node-name')?.textContent).toBe('Neon 新版盲测')
      expect(cell?.querySelector('.wf-node-kind')?.textContent).toBe('临时')
      expect(cell?.disabled).toBe(false)
      cell?.click()
      expect(panelTabs().map((t) => [t.id, t.kind, t.title])).toEqual([
        ['conversation-cv_0mxcyjxj700004abkrf', 'conversation', 'Neon 新版盲测'],
      ])
    } finally {
      for (const tab of panelTabs()) closePanelTab(tab.id)
      dispose()
      host.remove()
    }
  })

  test('等待批准的续接节点从本会话已有记录读取名称与种类，不显示内部会话编号', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={
            [
              {
                id: 'st_prev',
                kind: 'tool',
                text: '',
                toolName: 'subagent',
                args: { name: 'Neon 新版盲测', task: '阶段一' },
                status: 'success',
                nodes: {
                  child: {
                    label: 'Neon 新版盲测',
                    phase: 'done',
                    kind: 'temp',
                    subagentId: 'cv_0mxcyjxj700004abkrf',
                  },
                },
              },
              {
                id: 'st_wf',
                kind: 'tool',
                text: '',
                toolName: 'workflow',
                args: {
                  goal: '两阶段验收',
                  nodes: [
                    { id: 'prep', name: '准备脚本', task: '准备' },
                    { id: 'cp1', kind: 'checkpoint', label: '核对准备', needs: ['prep'] },
                    {
                      id: 'resume',
                      subagent: 'cv_0mxcyjxj700004abkrf',
                      task: '换图续测',
                      needs: ['cp1'],
                    },
                    { id: 'cp2', kind: 'checkpoint', label: '核对续测', needs: ['resume'] },
                  ],
                },
                status: 'success',
                nodes: {
                  prep: {
                    label: '准备脚本',
                    phase: 'working',
                    kind: 'temp',
                    subagentId: 'cv_prep',
                  },
                },
                outcome: {
                  status: 'success',
                  executed: true,
                  message: '已开始执行',
                  data: { workflowId: 'st_wf', dispatched: ['prep'] },
                },
              },
            ] as never
          }
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const wfCards = host.querySelectorAll('.wf-card')
      const waitingNode = wfCards[1]?.querySelector('button.wf-node.waiting')
      expect(waitingNode?.querySelector('.wf-node-name')?.textContent).toBe('Neon 新版盲测')
      expect(waitingNode?.querySelector('.wf-node-kind')?.textContent).toBe('临时')
    } finally {
      dispose()
    }
  })
})

describe('子会话与主会话共用流式外壳', () => {
  test('权威忙态已到但 run.started 尚未回放时也立即显示运行条', async () => {
    const store = await import('../lib/store/index.ts')
    const apiBefore = store.client.api
    let finishLoad!: (value: unknown) => void
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = () =>
      new Promise((resolve) => {
        finishLoad = resolve
      })

    store.openConversationTab('cv_child_starting', '子 agent')
    store.syncViews()
    store.setState({
      activeConversation: null,
      busyConversations: ['cv_child_starting'],
      connection: 'ready',
      views: {
        cv_child_starting: {
          transcript: [],
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { default: ConversationPanel } = await import('./ConversationPanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ConversationPanel id="conversation-cv_child_starting" />,
      host as unknown as HTMLElement,
    )

    try {
      expect(host.querySelector('.run-strip')).not.toBeNull()
      expect(host.querySelector('.run-galaxy')).not.toBeNull()
    } finally {
      finishLoad({ messages: [], steps: [], runs: [], todos: [], nextCursor: null })
      await Promise.resolve()
      dispose()
      host.remove()
      store.closePanelTab('conversation-cv_child_starting')
      store.syncViews()
      ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    }
  })

  test('不重复挂载待办，并显示自身的运行条与贴底跟随', async () => {
    const store = await import('../lib/store/index.ts')
    const apiBefore = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (!path.includes('/cv_child/history')) throw new Error(`未预期请求：${path}`)
      return {
        messages: [],
        steps: [],
        runs: [
          {
            id: 'rn_child',
            userMessageId: null,
            createdAt: 100,
            finishedAt: null,
            stopReason: null,
            status: 'running',
            usage: {
              inputTokens: 1200,
              outputTokens: 300,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              cost: 0,
              currency: 'USD',
              turns: [],
            },
            errorMessage: null,
          },
        ],
        todos: [{ id: 'todo_1', content: '实现赛车', status: 'in_progress' }],
        nextCursor: null,
      }
    }

    store.openConversationTab('cv_child', '子 agent')
    store.syncViews()
    store.setState({
      activeConversation: null,
      busyConversations: ['cv_child'],
      connection: 'ready',
      views: {
        cv_child: {
          transcript: [
            {
              id: 'st_todos',
              kind: 'tool',
              text: '',
              toolName: 'write_todos',
              action: {
                kind: 'write',
                head: '待办管理',
                verb: '创建',
                object: '待办清单',
                target: null,
              },
              args: {
                todos: [{ id: 'todo_1', content: '实现赛车', status: 'in_progress' }],
              },
              status: 'success',
            },
          ],
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: 100,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          lastEventAt: 100,
          generatingToolCall: false,
          retry: null,
          error: null,
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { default: ConversationPanel } = await import('./ConversationPanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ConversationPanel id="conversation-cv_child" />,
      host as unknown as HTMLElement,
    )

    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(host.querySelector('.child-cv-todos')).toBeNull()
      expect(host.querySelector('.run-strip')).not.toBeNull()
      expect(host.querySelector('.run-galaxy')).not.toBeNull()

      const details = host.querySelector<HTMLDetailsElement>('details')!
      details.open = true
      details.dispatchEvent(new Event('toggle'))
      await Promise.resolve()
      expect(host.querySelector('.todo-list')).not.toBeNull()
      expect(host.querySelectorAll('.todo-list')).toHaveLength(1)

      const scroller = host.querySelector<HTMLElement>('.child-cv')!
      const inner = host.querySelector<HTMLElement>('.child-cv-inner')!
      expect(scroller.classList.contains('conversation-scroll')).toBe(true)
      expect(inner.classList.contains('conversation-stream-inner')).toBe(true)
      let height = 300
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => height },
        clientHeight: { configurable: true, get: () => 100 },
      })
      resize(inner)
      expect(scroller.scrollTop).toBe(300)
      // 手指的纵坐标随事件给出：坐标增大即手指向下移动，内容向上滚动。
      const touch = (type: 'touchstart' | 'touchmove', clientY: number) => {
        const event = new Event(type)
        Object.defineProperty(event, 'touches', { value: [{ clientY }] })
        scroller.dispatchEvent(event)
      }

      // 鼠标或键盘展开 details 后，浏览器会为焦点自行滚动；这不属于用户向上滚动。
      details
        .querySelector('summary')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
      scroller.scrollTop = 120
      scroller.dispatchEvent(new Event('scroll'))
      height = 480
      resize(inner)
      expect(scroller.scrollTop).toBe(480)

      // 原始失败形状：滚轮在底部继续向下滚动不产生 scroll；此后浏览器因布局变化收紧滚动位置，
      // 这次向上的移动不得关闭跟随，之后发送的消息与回复仍跟随到底部。
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
      scroller.scrollTop = 300
      scroller.dispatchEvent(new Event('scroll'))
      height = 560
      resize(inner)
      expect(scroller.scrollTop).toBe(560)

      // 用户主动向上滚动后保留阅读位置，后续内容增长时不再滚动到底部。
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      scroller.scrollTop = 40
      scroller.dispatchEvent(new Event('scroll'))
      height = 620
      resize(inner)
      expect(scroller.scrollTop).toBe(40)

      // 原始失败形状：触摸滑动开始后，跟随底部的写入先派发 scroll，手势自身与惯性滚动的 scroll
      // 之前没有新的 touchmove；此后内容增长不得把视口写回底部。
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
      scroller.scrollTop = 520
      scroller.dispatchEvent(new Event('scroll'))
      touch('touchstart', 300)
      touch('touchmove', 360)
      height = 700
      resize(inner)
      expect(scroller.scrollTop).toBe(700)
      scroller.dispatchEvent(new Event('scroll'))
      scroller.scrollTop = 400
      scroller.dispatchEvent(new Event('scroll'))
      scroller.scrollTop = 200
      scroller.dispatchEvent(new Event('scroll'))
      height = 800
      resize(inner)
      expect(scroller.scrollTop).toBe(200)

      // 惯性滚动回到底部后恢复跟随；随后的点击（touchstart 之后没有 touchmove）引起的滚动不关闭跟随。
      scroller.scrollTop = 700
      scroller.dispatchEvent(new Event('scroll'))
      touch('touchstart', 300)
      scroller.scrollTop = 300
      scroller.dispatchEvent(new Event('scroll'))
      height = 900
      resize(inner)
      expect(scroller.scrollTop).toBe(900)

      // 触摸滑动结束后仍在底部：跟随写入的 scroll 派发时内容已再次增高（距底部大于 2px），不关闭跟随。
      touch('touchstart', 300)
      touch('touchmove', 360)
      height = 960
      scroller.dispatchEvent(new Event('scroll'))
      resize(inner)
      expect(scroller.scrollTop).toBe(960)

      // 原始失败形状：回看后滑回底部，scroll 派发时内容已再次增高（距底部大于 2px），跟随仍须恢复。
      touch('touchstart', 300)
      touch('touchmove', 360)
      scroller.scrollTop = 500
      scroller.dispatchEvent(new Event('scroll'))
      resize(inner)
      expect(scroller.scrollTop).toBe(500)
      touch('touchmove', 250)
      scroller.scrollTop = 860
      height = 1040
      scroller.dispatchEvent(new Event('scroll'))
      resize(inner)
      expect(scroller.scrollTop).toBe(1040)

      // 原始失败形状：在底部向下滑动不产生 scroll，触摸标记保留到下一次触摸；此后浏览器因布局变化
      // 收紧滚动位置，这次向上的移动不得关闭跟随。
      touch('touchstart', 300)
      touch('touchmove', 250)
      scroller.scrollTop = 900
      scroller.dispatchEvent(new Event('scroll'))
      height = 1200
      resize(inner)
      expect(scroller.scrollTop).toBe(1200)

      // 原始失败形状：从底部向上滚动不足 2px（精确触控板一次手势的开头）后内容增高，视口被写回底部；
      // 内容持续增长时每次手势都被拉回，表现为滚不动。
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -2 }))
      scroller.scrollTop = 1099
      scroller.dispatchEvent(new Event('scroll'))
      height = 1260
      resize(inner)
      expect(scroller.scrollTop).toBe(1099)
      height = 1300
      resize(inner)
      expect(scroller.scrollTop).toBe(1099)
      // 向下滚回底部后恢复跟随。
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
      scroller.scrollTop = 1200
      scroller.dispatchEvent(new Event('scroll'))
      height = 1360
      resize(inner)
      expect(scroller.scrollTop).toBe(1360)
    } finally {
      dispose()
      host.remove()
      store.closePanelTab('conversation-cv_child')
      store.syncViews()
      ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    }
  })

  /** 原始失败形状：整页刷新后会话流回到底部，刷新前的阅读位置丢失。 */
  test('刷新前未跟随底部时，恢复到刷新前距底部的距离；回到底部后不再记录', async () => {
    const store = await import('../lib/store/index.ts')
    const { readSession, writeSession } = await import('../lib/session.ts')
    const apiBefore = store.client.api
    ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => ({
      messages: [],
      steps: [],
      runs: [],
      todos: [],
      nextCursor: null,
    })
    // 本次页面加载中该会话尚未显示过、记录中有刷新前的距离，与刷新后的状态相同。
    writeSession('qywork.scroll:cv_scroll', 300)
    store.openConversationTab('cv_scroll', '子 agent')
    store.syncViews()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      connection: 'ready',
      views: {
        cv_scroll: {
          transcript: [],
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
        },
      },
    } as never)
    const proto = HTMLElement.prototype
    const height = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')
    const client = Object.getOwnPropertyDescriptor(proto, 'clientHeight')
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => 1000 })
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => 100 })

    const { render } = await import('solid-js/web')
    const { default: ConversationPanel } = await import('./ConversationPanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ConversationPanel id="conversation-cv_scroll" />,
      host as unknown as HTMLElement,
    )

    try {
      const scroller = host.querySelector<HTMLElement>('.child-cv')!
      for (let i = 0; i < 100 && scroller.scrollTop !== 600; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(scroller.scrollTop).toBe(600)

      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      scroller.scrollTop = 200
      scroller.dispatchEvent(new Event('scroll'))
      expect(readSession<number>('qywork.scroll:cv_scroll')).toBe(700)

      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
      scroller.scrollTop = 900
      scroller.dispatchEvent(new Event('scroll'))
      expect(readSession('qywork.scroll:cv_scroll')).toBeUndefined()
    } finally {
      for (const [name, d] of [
        ['scrollHeight', height],
        ['clientHeight', client],
      ] as const) {
        if (d) Object.defineProperty(proto, name, d)
        else Reflect.deleteProperty(proto, name)
      }
      dispose()
      host.remove()
      store.closePanelTab('conversation-cv_scroll')
      store.syncViews()
      ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    }
  })

  test('父步骤不能替子会话伪造忙态', async () => {
    const store = await import('../lib/store/index.ts')
    const apiBefore = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (!path.includes('/cv_child_legacy/history')) throw new Error(`未预期请求：${path}`)
      return { messages: [], steps: [], runs: [], todos: [], nextCursor: null }
    }

    store.setState('activeConversation', 'cv_parent')
    store.openConversationTab('cv_child_legacy', '旧进程成员')
    store.syncViews()
    store.setState({
      activeConversation: 'cv_parent',
      busyConversations: ['cv_parent'],
      connection: 'ready',
      views: {
        cv_parent: {
          transcript: [
            {
              id: 'delegate-running',
              kind: 'tool',
              text: '',
              toolName: 'subagent',
              args: { kind: 'role', role: 'qwen-racer', task: '继续修复' },
              status: 'running',
              nodes: {
                child: {
                  label: 'Qwen 赛车开发者',
                  phase: 'working',
                  subagentId: 'cv_child_legacy',
                },
              },
            },
          ],
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: 100,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          lastEventAt: 100,
          generatingToolCall: false,
          retry: null,
          error: null,
        },
        cv_child_legacy: {
          transcript: [{ id: 'thinking-child', kind: 'thinking', text: '仍在处理最新内容' }],
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { default: ConversationPanel } = await import('./ConversationPanel.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ConversationPanel id="conversation-cv_child_legacy" />,
      host as unknown as HTMLElement,
    )

    try {
      await Promise.resolve()
      expect(host.querySelector('.run-strip')).toBeNull()
      expect(host.querySelector('.fold-label')?.textContent).toContain('已思考')
    } finally {
      dispose()
      host.remove()
      store.closePanelTab('conversation-cv_child_legacy')
      store.syncViews()
      ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    }
  })
})

const CV = 'cv_prose'

describe('定稿的正文不随会话流的增长重建', () => {
  test('用户消息不强制布局，按观察到的正文高度折叠并随宽度变化恢复', async () => {
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        throw new Error('挂载用户消息时不得同步读取布局')
      },
    })

    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [
            { id: 'u-short', kind: 'user', text: '短消息' },
            { id: 'u-long', kind: 'user', text: '这是一条需要收敛的长消息。'.repeat(12) },
          ],
        },
      },
    })

    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <TranscriptRows items={store.transcript()} />, host)

    try {
      const bubbles = host.querySelectorAll('.bubble')
      expect(bubbles).toHaveLength(2)
      expect(bubbles[0]?.classList.contains('collapsible')).toBe(false)

      const longBubble = bubbles[1] as HTMLElement
      const copy = longBubble.querySelector('.user-bubble-copy')!
      resize(bubbles[0]!.querySelector('.user-bubble-copy')!, 20)
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
      resize(copy, 240)
      expect(longBubble.querySelector('.user-bubble-toggle')).toBeNull()
      await frame()
      const toggle = longBubble.querySelector('.user-bubble-toggle') as HTMLButtonElement
      expect(longBubble.classList.contains('collapsible')).toBe(true)
      expect(toggle.textContent).toContain('展开全部')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')

      toggle.click()
      await Promise.resolve()
      expect(longBubble.classList.contains('expanded')).toBe(true)
      expect(toggle.textContent).toContain('收起')
      expect(toggle.getAttribute('aria-expanded')).toBe('true')

      toggle.click()
      await Promise.resolve()
      expect(longBubble.classList.contains('expanded')).toBe(false)
      expect(toggle.textContent).toContain('展开全部')

      toggle.click()
      resize(copy, 80)
      resize(copy, 240)
      await frame()
      expect(longBubble.classList.contains('expanded')).toBe(true)
      resize(copy, 80)
      await frame()
      expect(longBubble.classList.contains('expanded')).toBe(false)
      expect(longBubble.querySelector('.user-bubble-toggle')).toBeNull()
      resize(copy, 240)
      await frame()
      expect(longBubble.querySelector('.user-bubble-toggle')?.textContent).toContain('展开全部')
      expect(longBubble.querySelector('.user-bubble-copy')).toBe(copy)
      expect(copy.textContent).toBe('这是一条需要收敛的长消息。'.repeat(12))
    } finally {
      dispose()
      host.remove()
      if (height) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', height)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    }
  })

  test('折叠正文首次展开时才挂载', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            {
              id: 'tool-lazy',
              kind: 'tool',
              text: '',
              toolName: 'run_command',
              action: {
                kind: 'run',
                head: '命令执行',
                verb: '运行',
                object: 'echo ok',
                target: 'echo ok',
              },
              args: { command: 'echo ok' },
              status: 'success',
              outcome: {
                status: 'success',
                executed: true,
                message: '命令执行完成',
                data: { stdout: '首次展开后才能看见的输出' },
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    const details = host.querySelector('details') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(host.querySelector('.fold-body')).toBeNull()
    expect(host.textContent).not.toContain('首次展开后才能看见的输出')

    details.open = true
    details.dispatchEvent(new Event('toggle'))

    expect(host.querySelector('.fold-body')).toBeTruthy()
    expect(host.textContent).toContain('首次展开后才能看见的输出')

    dispose()
  })

  /** 原始失败形状：重发等待期间，失败尝试的思考仍是最后一条，不得显示为正在思考或从会话流中消失。 */
  test('已中断的思考在重发等待期间照常显示，标签为思考已中断', async () => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={[
            { id: 'thinking-cut', kind: 'thinking', text: '先规划动画的分层', interrupted: true },
          ]}
          live={() => true}
        />
      ),
      host as unknown as HTMLElement,
    )
    try {
      const label = host.querySelector('summary')?.textContent ?? ''
      expect(label).toContain('思考已中断')
      expect(label).toContain('先规划动画的分层')
      expect(label).not.toContain('思考中')
    } finally {
      dispose()
    }
  })

  test('运行中的思考首次展开时滚动到内层最新内容', async () => {
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.classList.contains('fold-pre') ? 240 : 0
      },
    })

    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <TranscriptRows
          items={[{ id: 'thinking-live', kind: 'thinking', text: '正在形成最新结论' }]}
          live={() => true}
          thinking={() => true}
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const details = host.querySelector('details') as HTMLDetailsElement
      details.open = true
      details.dispatchEvent(new Event('toggle'))
      await Promise.resolve()

      const pre = host.querySelector('.fold-pre') as HTMLPreElement
      expect(pre).toBeTruthy()
      expect(pre.scrollTop).toBe(240)
    } finally {
      dispose()
      if (height) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', height)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    }
  })

  test('下一批工具逐条启动时，该段正文的节点保持不变', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [CV],
      lastRunId: 'run_now',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: Date.now(),
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [
            { id: 'u1', kind: 'user', text: '问一句' },
            { id: 't1', kind: 'text', text: '# 标题\n\n一段正文。\n\n另一段正文。' },
          ],
        },
      },
    })

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    const push = (id: string) =>
      store.applyEvent({
        seq: 1,
        at: 0,
        conversationId: CV,
        event: {
          type: 'tool.started',
          runId: 'run_now',
          stepId: id,
          toolName: 'read_file',
          action: { kind: 'read', head: '文件读写', verb: '读取', object: 'a.ts', target: 'a.ts' },
          args: {},
        },
      } as never)

    // 第一条使该段正文从流式转为定稿（末项不再是它），这次重渲染属于预期。
    push('s0')
    const prose = host.querySelector('.prose')
    const settled = prose?.firstElementChild
    expect(prose?.textContent).toContain('另一段正文')
    expect(settled).toBeTruthy()

    // 本轮继续执行，会话流逐条增长；该段正文没有任何变化。
    push('s1')
    push('s2')
    push('s3')

    expect(host.querySelector('.prose')).toBe(prose as never)
    expect(host.querySelector('.prose')?.firstElementChild).toBe(settled as never)

    dispose()
  })

  test('执行中按本轮已结算小计显示，乱序结算和重复查询不改变最新命中率或重复计费', async () => {
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    const { settledUsage } = await import('../lib/conversation-usage.ts')
    type Usage = import('@qywork/core').RunUsage
    const at = Date.now() - 2000
    const turn = (n: number, cached: number | null): Usage['turns'][number] => ({
      cloudAttemptId: `pr_${n}`,
      turnIndex: n,
      at: at + n,
      costUsd: null,
      source: cached === null ? 'estimated' : 'provider',
      usageStatus: cached === null ? 'pending' : 'ok',
      input: 100 - (cached ?? 0),
      output: 4,
      cached,
      cacheWrite: 0,
      reasoning: 0,
    })
    const [turns, change] = createSignal([turn(1, null)])
    const [cloud, refresh] =
      createSignal<import('@qywork/core').ConversationUsageResponse['cloud']>()
    const usage = () =>
      settledUsage(
        'rn_live',
        {
          inputTokens: 100,
          outputTokens: 4,
          cachedTokens: null,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          currency: 'CREDIT',
          cost: 0,
          turns: turns(),
        },
        cloud(),
      )
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <RunStatusBar
          usage={usage()}
          running
          platform
          elapsed={3.5}
          liveNote="正在执行…"
          stopReason={null}
        />
      ),
      host,
    )
    const check = (fee: string | undefined, rate: string | undefined) => {
      expect(host.querySelector('.run-cost')?.textContent).toBe(fee)
      expect(host.textContent).not.toContain('正在核对')
      expect(host.querySelector('.run-live')?.textContent).toBe('正在执行…')
      expect(host.querySelector('.run-elapsed')?.textContent).toBe('3.5s')
      expect(host.textContent).toContain('↓100 ↑4')
      expect(
        Array.from(host.querySelectorAll('.run-metric')).find((n) =>
          n.textContent?.startsWith('命中 '),
        )?.textContent,
      ).toBe(rate)
    }
    try {
      check(undefined, undefined)
      const first = turn(1, 70)
      const second = turn(2, null)
      const third = turn(3, 90)
      change([first])
      check(undefined, '命中 70.00%')
      refresh({ runs: { rn_live: 0.03 }, requests: { pr_1: 0.03 } })
      check('0.03 积分', '命中 70.00%')
      change([first, second])
      check('0.03 积分', '命中 70.00%')
      change([first, second, third])
      check('0.03 积分', '命中 90.00%')
      const subtotal = { runs: { rn_live: 0.04 }, requests: { pr_1: 0.03, pr_3: 0.01 } }
      refresh(subtotal)
      check('0.04 积分', '命中 90.00%')
      refresh(structuredClone(subtotal))
      check('0.04 积分', '命中 90.00%')
      change([first, turn(2, 10), third])
      check('0.04 积分', '命中 90.00%')
      const total = { runs: { rn_live: 0.06 }, requests: { ...subtotal.requests, pr_2: 0.02 } }
      refresh(total)
      check('0.06 积分', '命中 90.00%')
      refresh(structuredClone(total))
      check('0.06 积分', '命中 90.00%')
      refresh({ ...total, estimated: { rn_live: { pr_2: true } } })
      change([...turns(), turn(4, null)])
      check('0.06 积分', '命中 90.00%')
      refresh({ ...total, estimated: { rn_live: { pr_2: false } } })
      check('0.06 积分', '命中 90.00%')
    } finally {
      dispose()
    }
  })

  test('平台读数条跳过待回报和仅交付工具的记录，命中率与说明始终取本轮同一笔', async () => {
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    const zero = {
      cloudAttemptId: 'delivery',
      input: 0,
      output: 0,
      cached: 0,
      cacheWrite: 0,
      reasoning: 0,
      turnIndex: 2,
      source: 'provider' as const,
      usageStatus: 'ok' as const,
      costUsd: 0,
      at: Date.now() - 2000,
    }
    const pending = {
      ...zero,
      cloudAttemptId: 'wait',
      turnIndex: 1,
      source: 'estimated' as const,
      usageStatus: 'pending' as const,
      costUsd: null,
    }
    const real = {
      ...zero,
      cloudAttemptId: 'real',
      turnIndex: 0,
      input: 100,
      cached: 900,
      output: 2,
      costUsd: 0.03,
    }
    const [turns, change] = createSignal<import('@qywork/core').RunUsage['turns']>([pending])
    const host = document.createElement('div')
    const dispose = render(
      () => (
        <RunStatusBar
          usage={{
            inputTokens: 100,
            cachedTokens: 900,
            outputTokens: 2,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: 0,
            currency: 'CREDIT',
            turns: turns(),
          }}
          running
          platform
          stopReason={null}
          elapsed={1}
        />
      ),
      host,
    )
    const hit = () =>
      Array.from(host.querySelectorAll('.run-metric')).find((n) =>
        n.textContent?.startsWith('命中 '),
      )
    try {
      expect(host.textContent).not.toContain('正在核对')
      expect(host.querySelector('.run-cost')).toBeNull()
      expect(hit()).toBeUndefined()
      change([pending, zero])
      expect(hit()).toBeUndefined()
      change([real, pending, zero])
      expect(hit()?.textContent).toBe('命中 90.00%')
      change([{ ...real, cached: 0, cacheReadMissing: true }, pending, zero])
      expect(hit()?.textContent).toBe('命中 —')
      expect(hit()?.getAttribute('data-tip')).toBe('上游未报告命中量，本次按 0% 计费')
      change([{ ...real, source: 'estimated', chargeEstimated: true }, zero])
      expect(hit()?.textContent).toBe('命中 —')
      expect(hit()?.getAttribute('data-tip')).toBe('最后一次模型调用的缓存命中占输入总量的比例')
      change([real, pending, zero, { ...zero, cloudAttemptId: 'next', input: 10, turnIndex: 3 }])
      expect(hit()?.textContent).toBe('命中 0.00%')
      expect(hit()?.getAttribute('data-tip')).toBe('最后一次模型调用的缓存命中占输入总量的比例')
      change([zero])
      expect(hit()).toBeUndefined()
      expect(host.querySelector('.run-cost')).toBeNull()
      const { cloudAttemptId: _, ...self } = zero
      change([self])
      expect(hit()?.textContent).toBe('命中 0.00%')
    } finally {
      dispose()
    }
  })

  test('收尾条区分省略的命中量与明确零命中，提示计费口径', async () => {
    const { render } = await import('solid-js/web')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    for (const missing of [true, false]) {
      const host = document.createElement('div')
      const dispose = render(
        () => (
          <RunStatusBar
            usage={{
              inputTokens: 500,
              outputTokens: 40,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              cost: 1,
              currency: 'USD',
              turns: [
                {
                  input: 500,
                  output: 40,
                  cached: 0,
                  cacheWrite: 0,
                  reasoning: 0,
                  turnIndex: 0,
                  source: 'provider',
                  usageStatus: 'ok',
                  costUsd: 1,
                  at: 0,
                  ...(missing ? { cacheReadMissing: true } : {}),
                },
              ],
            }}
            elapsed={1}
            running={false}
            stopReason="completed"
          />
        ),
        host as unknown as HTMLElement,
      )
      try {
        const hit = Array.from(host.querySelectorAll('.run-metric')).find((node) =>
          node.textContent?.includes('命中'),
        )
        expect(hit?.textContent).toBe(missing ? '命中 —' : '命中 0.00%')
        expect(hit?.getAttribute('data-tip')).toBe(
          missing
            ? '上游未报告命中量，本次按 0% 计费'
            : '最后一次模型调用的缓存命中占输入总量的比例',
        )
      } finally {
        dispose()
      }
    }
  })

  test('运行中尚无用量时不显示命中 N/A，收尾报错仍保留 N/A', async () => {
    const { render } = await import('solid-js/web')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => (
        <RunStatusBar running elapsed={1000} usage={null} stopReason={null} liveNote="正在请求…" />
      ),
      host as unknown as HTMLElement,
    )
    try {
      expect(host.textContent).toContain('正在请求…')
      expect(host.textContent).not.toContain('命中 N/A')
    } finally {
      dispose()
    }
    const failed = document.createElement('div')
    document.body.append(failed)
    const disposeFailed = render(
      () => (
        <RunStatusBar
          running={false}
          elapsed={null}
          usage={null}
          stopReason="provider_error"
          errorMessage="模型连接失败"
        />
      ),
      failed as unknown as HTMLElement,
    )
    try {
      expect(failed.textContent).toContain('命中 N/A')
      expect(failed.textContent).toContain('模型连接失败')
    } finally {
      disposeFailed()
      host.remove()
      failed.remove()
    }
  })

  test('模型在 usage 前报错，收尾条仍显示命中 N/A', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      lastRunId: 'run_failed',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            { id: 'u-failed', kind: 'user', text: '开始' },
            {
              id: 'run-run_failed',
              kind: 'run',
              text: '',
              run: {
                runId: 'run_failed',
                stopReason: 'provider_error',
                usage: null,
                startedAt: 1_000,
                endedAt: 1_500,
                errorMessage: '模型连接失败',
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    expect(host.textContent).toContain('命中 N/A')
    expect(host.textContent).toContain('模型连接失败')

    dispose()
  })

  /**
   * 原始失败形状：读数条只取首行并截去超出部分，报错要求联系管理员，而故障编号与 request id
   * 恰好在被截去的后半段，界面上没有其他位置显示全文。
   */
  test('收尾条只显示本次失败原因，悬停保留完整原文和故障编号', async () => {
    const full =
      'HTTP 400 请求无效：Notion createAgentThread returned HTTP 400；故障编号 INC-6A3C32ED4D39，' +
      '进度已保留，请联系管理员 (request id: 202610250350312720216048268d9d6aEZBO2aj)\n第二行'
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      lastRunId: 'run_long_error',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            { id: 'u-long-error', kind: 'user', text: '继续' },
            {
              id: 'run-run_long_error',
              kind: 'run',
              text: '',
              run: {
                runId: 'run_long_error',
                stopReason: 'provider_error',
                usage: null,
                startedAt: 1_000,
                endedAt: 1_500,
                errorMessage: full,
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
    try {
      const reason = host.querySelector('.run-reason')!
      expect(reason.textContent).toBe('HTTP 400 请求无效')
      expect(reason.getAttribute('data-tip')).toBe(full)
    } finally {
      dispose()
    }
  })

  test('会话尾部只显示一次本次原因，积分、输入、输出、网络错误的原文均可查看', async () => {
    const { render } = await import('solid-js/web')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    const samples = [
      ['HTTP 402 需要付费：积分不足：本次请求需预留 1.234 积分，请充值', '本次请求积分不足'],
      ['HTTP 402 需要付费：积分不足，请充值', '本次请求积分不足'],
      ['HTTP 402 需要付费：Insufficient Balance', '余额不足'],
      ['HTTP 402 需要付费：Payment required', 'HTTP 402 需要付费'],
      ['HTTP 403 禁止访问：Insufficient account balance', '接口余额不足'],
      [
        '上下文超出模型窗口，未发送：预计输入 201,000 token，窗口 200,000 token。',
        '上下文超出模型窗口，未发送',
      ],
      ['上下文超出模型窗口：201,000 / 200,000 token', '上下文超出模型窗口'],
      [
        '压后首个请求预计 160,000 token，超过 150,000 token，未发送。请减少必须保留的输入后继续。',
        '压缩后仍超出输入上限，未发送',
      ],
      [
        '上下文压缩的摘要未完成，压后首个请求预计 160,000 token，超过 150,000 token，未发送。',
        '摘要失败，主请求未发送',
      ],
      [
        '模型服务计入的输入由 100,000 token 降至 22,000 token，会话历史未完整送达模型',
        '会话历史未完整送达模型',
      ],
      ['输出连续三次达到单次上限', '输出被截断'],
      ['HTTP 502 网关错误：HTTP 502', 'HTTP 502 网关错误'],
      ['HTTP 502 网关错误：无法连接上游服务', 'HTTP 502 无法连接上游服务'],
      [
        'HTTP 429 请求过多：上游请求过多，请稍后重试，已重发 5 次，此前的失败：网络连接中断',
        '上游请求过多，已重发 5 次',
      ],
      ['HTTP 503 服务不可用：上游服务暂时不可用，请稍后重试', '上游服务暂时不可用'],
      [
        '请求超时，180 秒未收到后续数据，已重发 5 次',
        '请求超时，180 秒未收到后续数据，已重发 5 次',
      ],
      ['无法识别的原始报错，不猜测原因', '无法识别的原始报错，不猜测原因'],
    ] as const
    for (const [message, short] of samples) {
      const host = document.createElement('div')
      const dispose = render(
        () => (
          <RunStatusBar
            usage={null}
            elapsed={1}
            running={false}
            stopReason={short === '输出被截断' ? 'output_truncated' : 'provider_error'}
            errorMessage={message}
          />
        ),
        host as unknown as HTMLElement,
      )
      try {
        const reasons = host.querySelectorAll('.run-reason')
        expect(reasons).toHaveLength(1)
        expect(reasons[0]?.textContent).toBe(short)
        expect(reasons[0]?.getAttribute('data-tip')).toBe(message)
      } finally {
        dispose()
      }
    }
  })

  /**
   * 受阻项的条件与失败项的原因已显示在待办清单每一行下方，读数条不再显示。
   * 原始失败形状：一轮以等待用户回复结束时，读数条显示「需要用户提供：…；失败：…」，与待办清单、agent 的回复各重复一份；
   * 以完成结束而有失败项时同样显示失败原因。
   */
  test('以等待用户回复结束的一轮只显示停止原因的名称；以完成结束的一轮不显示停止依据', async () => {
    const store = await import('../lib/store/index.ts')
    const run = (runId: string, stopReason: string, errorMessage: string) => ({
      id: `run-${runId}`,
      kind: 'run',
      text: '',
      run: { runId, stopReason, usage: null, startedAt: 1_000, endedAt: 1_500, errorMessage },
    })
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      lastRunId: 'run_done',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            { id: 'u-wait', kind: 'user', text: '部署' },
            run(
              'run_wait',
              'awaiting_user',
              '需要用户提供：服务器地址；失败：无法连接，已尝试：重试三次',
            ),
            { id: 'u-done', kind: 'user', text: '继续' },
            run('run_done', 'completed', '失败：无法连接，已尝试：重试三次'),
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
    try {
      const reasons = [...host.querySelectorAll('.run-reason')]
      expect(reasons.map((r) => r.textContent)).toEqual(['等待用户回复'])
      expect(reasons[0]?.hasAttribute('data-tip')).toBe(false)
      expect(host.textContent).not.toContain('服务器地址')
      expect(host.textContent).not.toContain('无法连接')
    } finally {
      dispose()
    }
  })

  /**
   * 原始失败形状：失败分支只显示错误行与参数表，参数表跳过超过 400 字的值，
   * 长命令在展开后不显示，只能通过悬停标题行查看；错误块排在最前且没有标题。
   */
  test('失败的命令展开后依次为输入、输出、错误三段，各段都有标题', async () => {
    const command = `cat > wx.py <<'EOF'\n${'print("x")\n'.repeat(60)}EOF\npython wx.py`
    expect(command.length).toBeGreaterThan(400)
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            {
              id: 'tool-failed-long',
              kind: 'tool',
              text: '',
              toolName: 'run_command',
              action: {
                kind: 'run',
                head: '命令执行',
                verb: '运行',
                object: command,
                target: command,
              },
              args: { command, timeout_ms: 120000 },
              status: 'failure',
              outcome: {
                status: 'failure',
                executed: true,
                message: '命令退出码 1',
                data: {
                  exitCode: 1,
                  stdout: 'search status 200',
                  stderr: "TypeError: 'URL' object is not subscriptable",
                },
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
    try {
      const details = host.querySelector('details') as HTMLDetailsElement
      details.open = true
      details.dispatchEvent(new Event('toggle'))

      const body = host.querySelector('.fold-body')!
      const titles = [...body.querySelectorAll('.fold-section > .fold-tag')].map(
        (el) => el.textContent,
      )
      expect(titles).toEqual(['输入', '输出', '错误'])
      const error = body.querySelector('.fold-out.err')!
      expect(error.textContent).toBe("TypeError: 'URL' object is not subscriptable（退出码 1）")
      expect(error.getAttribute('data-tip')).toBe(
        "TypeError: 'URL' object is not subscriptable\n命令退出码 1",
      )
      expect(body.querySelector('.fold-code')?.textContent).toBe(command)
      const outputs = [...body.querySelectorAll('.fold-out:not(.err)')].map((el) => el.textContent)
      expect(outputs).toEqual(["TypeError: 'URL' object is not subscriptable\nsearch status 200"])
    } finally {
      dispose()
    }
  })

  /** 原始失败形状：运行中只显示实时输出，不显示正在执行的命令。 */
  test('运行中的命令展开后同时显示输入与实时输出', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            {
              id: 'tool-running',
              kind: 'tool',
              text: '',
              toolName: 'run_command',
              action: {
                kind: 'run',
                head: '命令执行',
                verb: '运行',
                object: 'npm run build',
                target: 'npm run build',
              },
              args: { command: 'npm run build' },
              status: 'running',
              stdout: 'building…',
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
    try {
      const details = host.querySelector('details') as HTMLDetailsElement
      details.open = true
      details.dispatchEvent(new Event('toggle'))
      const body = host.querySelector('.fold-body')!
      const titles = [...body.querySelectorAll('.fold-section > .fold-tag')].map(
        (el) => el.textContent,
      )
      expect(titles).toEqual(['输入', '输出'])
      expect(body.querySelector('.fold-code')?.textContent).toBe('npm run build')
      expect(body.querySelector('.fold-live')?.textContent).toBe('building…')
    } finally {
      dispose()
    }
  })

  test('正常完成不重复显示已完成', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      lastRunId: 'run_done',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            { id: 'u-done', kind: 'user', text: '开始' },
            {
              id: 'run-run_done',
              kind: 'run',
              text: '',
              run: {
                runId: 'run_done',
                stopReason: 'completed',
                usage: null,
                startedAt: 1_000,
                endedAt: 1_500,
                errorMessage: null,
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    expect(host.querySelector('.run-reason')).toBeNull()

    dispose()
  })

  test('未知停止码不渲染成内部枚举', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      lastRunId: 'run_unknown_stop',
      views: {
        [CV]: {
          history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          error: null,
          transcript: [
            { id: 'u-unknown', kind: 'user', text: '开始' },
            {
              id: 'run-run_unknown_stop',
              kind: 'run',
              text: '',
              run: {
                runId: 'run_unknown_stop',
                stopReason: 'future_internal_reason',
                usage: null,
                startedAt: 1_000,
                endedAt: 1_500,
                errorMessage: null,
              },
            },
          ],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    expect(host.querySelector('.run-reason')).toBeNull()
    expect(host.textContent).not.toContain('future_internal_reason')

    dispose()
  })

  test('历史加载、失败重试和更早页入口都有可见反馈', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: 'initial', nextCursor: null, earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [],
        },
      },
    })

    const { render } = await import('solid-js/web')
    const { Transcript } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    const dispose = render(() => <Transcript />, host as unknown as HTMLElement)

    expect(host.textContent).toContain('正在加载会话')
    store.setState('views', CV, 'history', {
      loading: null,
      nextCursor: null,
      error: { phase: 'initial', message: '网络断开' },
    })
    expect(host.textContent).toContain('历史记录加载失败：网络断开')
    expect(host.querySelector('.history-error button')?.textContent).toContain('重试')

    store.setState('views', CV, 'history', {
      loading: null,
      nextCursor: 'ms_old',
      error: null,
    })
    expect(host.querySelector('.history-button')?.textContent).toContain('加载更早记录')

    dispose()
  })

  /** 原始失败形状：滚动到顶部后不加载，只能点击「加载更早记录」。 */
  test('回看到顶部时加载更早一页，跟随底部时不加载', async () => {
    const store = await import('../lib/store/index.ts')
    const apiBefore = store.client.api
    const calls: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      calls.push(path)
      return {
        messages: [
          {
            id: 'ms_old',
            conversationId: CV,
            role: 'user',
            content: '更早的问题',
            attachments: [],
            createdAt: 1,
          },
        ],
        runs: [],
        steps: [],
        todos: [],
        workflowStarts: [],
        earlierTurns: [],
        nextCursor: null,
        live: { runId: null, seq: 0, request: null },
      }
    }
    store.setState({
      activeConversation: CV,
      busyConversations: [],
      views: {
        [CV]: {
          history: { loading: null, nextCursor: 'ms_old', earlierTurns: [], error: null },
          changes: null,
          runUserMessageId: null,
          runStartedAt: null,
          runId: null,
          liveSeq: 0,
          runSeq: 0,
          usage: null,
          generatingToolCall: false,
          request: null,
          error: null,
          transcript: [{ id: 'ms_new', kind: 'user', text: '最新的问题' }],
        },
      },
    } as never)

    const { render } = await import('solid-js/web')
    const { ConversationStream } = await import('./Transcript.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => (
        <ConversationStream
          conversationId={CV}
          view={store.viewOf(CV)}
          live={() => false}
          closed={() => true}
          variant="main"
        />
      ),
      host as unknown as HTMLElement,
    )

    try {
      const scroller = host.querySelector<HTMLElement>('.conversation-scroll')!
      const inner = host.querySelector<HTMLElement>('.conversation-stream-inner')!
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => 1000 },
        clientHeight: { configurable: true, get: () => 100 },
      })
      resize(inner)
      expect(scroller.scrollTop).toBe(1000)

      // 没有滚动手势的 scroll 不改变跟随状态，跟随底部时到达顶部不加载。
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
      expect(calls).toEqual([])

      scroller.scrollTop = 1000
      scroller.dispatchEvent(new Event('scroll'))
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      scroller.scrollTop = 500
      scroller.dispatchEvent(new Event('scroll'))
      // 平滑滚动后续的 scroll 事件不带滚动意图。
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
      for (let i = 0; i < 100 && store.viewOf(CV).history.nextCursor !== null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }

      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain('before=ms_old')
      expect(host.textContent).toContain('更早的问题')
      expect(host.querySelector('.history-button')).toBeNull()
    } finally {
      dispose()
      host.remove()
      ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
    }
  })
})

describe('检查点节点', () => {
  const wireNodes = [
    { id: 'a', kind: 'temp', name: 'A', task: '做 A' },
    { id: 'b', kind: 'temp', name: 'B', task: '做 B' },
    { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['a', 'b'] },
  ]
  /** 按节点状态（`NodeState`）折叠出的卡片：回执是终态的那条节点状态，仍在运行的节点没有回执。 */
  const item = (
    states: Record<string, { phase: string; label: string; error?: string; durationMs?: number }>,
  ) => ({
    id: 'wf-cp',
    kind: 'tool',
    text: '',
    toolName: 'workflow',
    action: { kind: 'run', head: '任务派发', verb: '运行', object: '并行', target: '并行' },
    args: { goal: '并行', nodes: wireNodes },
    status: 'success',
    nodes: states,
    outcome: {
      status: 'success',
      executed: true,
      message: '已起跑',
      data: { workflowId: 'wf-cp', dispatched: Object.keys(states) },
    },
  })
  const mount = async (
    states: Record<string, { phase: string; label: string; error?: string; durationMs?: number }>,
  ) => {
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const host = document.createElement('div')
    const dispose = render(
      () => <TranscriptRows items={[item(states)] as never} />,
      host as unknown as HTMLElement,
    )
    return { host, dispose }
  }

  /** 一个节点失败并先返回后，其余节点仍在运行，检查点在等待它们，而不是等待父会话审查。 */
  test('上游仍有节点在运行时不视为待审查', async () => {
    const { host, dispose } = await mount({
      a: { phase: 'failed', label: 'A', error: '连不上' },
      b: { phase: 'working', label: 'B' },
    })
    try {
      expect(host.querySelector('.wf-node.session.working')).not.toBeNull()
      expect(host.querySelector('.wf-node.session.waiting_review')).toBeNull()
    } finally {
      dispose()
    }
  })

  test('等待回复的节点显示等待文字与耗时，不标红或提前进入审查', async () => {
    const { host, dispose } = await mount({
      a: { phase: 'awaiting_user', label: 'A', durationMs: 3450 },
      b: { phase: 'done', label: 'B' },
    })
    try {
      const node = host.querySelector('.wf-node.awaiting_user')
      expect(node?.textContent).toContain('等待用户回复')
      expect(node?.textContent).toContain('3.5s')
      expect(host.querySelector('.wf-node.failed, .wf-node.waiting_review')).toBeNull()
    } finally {
      dispose()
    }
  })

  test('上游全部到达终态后才视为待审查', async () => {
    const { host, dispose } = await mount({
      a: { phase: 'failed', label: 'A', error: '连不上' },
      b: { phase: 'done', label: 'B', durationMs: 5 },
    })
    try {
      expect(host.querySelector('.wf-node.session.waiting_review')).not.toBeNull()
    } finally {
      dispose()
    }
  })
})

test('命令组只统计失败总数，展开后区分搜索无匹配和缺失文件', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const pipe = '命令退出码 1（管道各段退出码依次为 1、0）'
  const items = [
    {
      command: `echo ok && rg 'a|b' notes.md | cut -c 1-80`,
      exitCode: 1,
      stdout: 'ok',
      stderr: '',
    },
    {
      command: 'rg a missing.txt',
      exitCode: 2,
      stdout: '',
      stderr: 'rg: missing.txt: No such file or directory (os error 2)',
    },
  ].map(({ command, ...data }) => ({
    id: `command-${data.exitCode}`,
    kind: 'tool' as const,
    text: '',
    toolName: 'run_command',
    action: {
      kind: 'run' as const,
      head: '命令执行',
      verb: '运行',
      object: command,
      target: command,
    },
    args: { command },
    status: 'failure' as const,
    outcome: {
      status: 'failure' as const,
      executed: true,
      message: data.exitCode === 1 ? pipe : '命令退出码 2',
      data,
    },
  }))
  const host = document.createElement('div')
  const dispose = render(() => <TranscriptRows items={items} />, host as unknown as HTMLElement)
  const open = (el: HTMLDetailsElement) => {
    el.open = true
    el.dispatchEvent(new Event('toggle'))
  }
  try {
    const group = host.querySelector<HTMLDetailsElement>('details.fold')!
    const title = () => group.querySelector('summary .fold-label')?.textContent
    expect(title()).toBe('命令执行 2 次，失败 2 次')
    open(group)
    await Promise.resolve()
    expect(title()).toBe('命令执行 2 次，失败 2 次')
    const calls = group.querySelectorAll<HTMLDetailsElement>('.fold-group > details')
    expect(calls).toHaveLength(2)
    for (const el of calls) open(el)
    await Promise.resolve()
    const miss = calls[0]!
    expect(miss.classList.contains('failed')).toBe(false)
    expect(miss.querySelector('.fold-word')?.textContent).toBe('未找到匹配内容')
    expect(miss.querySelector('.fold-word')?.getAttribute('data-tip')).toBe(pipe)
    expect(miss.querySelector('.err')).toBeNull()
    expect(miss.querySelector('.fold-out')?.textContent).toBe('ok')
    expect(calls[1]!.classList.contains('failed')).toBe(true)
    expect(calls[1]!.querySelector('.err')?.textContent).toBe(
      '未找到指定的文件：missing.txt（退出码 2）',
    )
  } finally {
    dispose()
  }
})

test('工具组标题只显示类别、次数与一个失败总数，不按结果文字分组', async () => {
  const { render } = await import('solid-js/web')
  const { ToolGroup } = await import('./transcript/tools/ToolGroup.tsx')
  const members = ['timeout', 'interrupted', 'permission_denied', 'browser_unknown', null].map(
    (kind, i) => ({
      id: `summary-${i}`,
      kind: 'tool' as const,
      text: '',
      toolName: 'run_command',
      action: {
        kind: 'run' as const,
        head: i < 3 ? '命令执行' : '网页控制',
        verb: '运行',
        object: '示例',
        target: '示例',
      },
      status: kind ? ('failure' as const) : ('success' as const),
      ...(kind
        ? {
            outcome: {
              status: 'failure' as const,
              executed: true,
              errorKind: kind,
              message: '详细原因',
            },
          }
        : { imagesUndelivered: true as const }),
    }),
  )
  const host = document.createElement('div')
  const dispose = render(
    () => <ToolGroup id="summary-mixed" members={members} />,
    host as unknown as HTMLElement,
  )
  try {
    expect(host.querySelector('summary .fold-label')?.textContent).toBe(
      '命令执行 3 次，网页控制 2 次，失败 4 次',
    )
    expect(host.querySelectorAll('.fold-failure-count')).toHaveLength(1)
  } finally {
    dispose()
  }
})

test('画布编辑的部分完成状态只显示在具体调用上，组标题仍统计失败次数', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const items = (['success', 'failure'] as const).map((status) => ({
    id: `canvas-${status}`,
    kind: 'tool' as const,
    text: '',
    toolName: 'edit_canvas',
    action: {
      kind: 'write' as const,
      head: '画布控制',
      verb: '修改',
      object: '示例.canvas.json',
      target: '示例.canvas.json',
    },
    status,
    outcome: {
      status,
      executed: true,
      message: '',
      ...(status === 'success' ? { resultState: 'partial' as const } : {}),
    },
  }))
  const host = document.createElement('div')
  const dispose = render(() => <TranscriptRows items={items} />, host as unknown as HTMLElement)
  try {
    const group = host.querySelector<HTMLDetailsElement>('details.fold')!
    const title = group.querySelector(':scope > summary')!.textContent
    expect(title).toContain('画布控制 2 次，失败 1 次')
    expect(title).not.toContain('部分完成')
    group.open = true
    group.dispatchEvent(new Event('toggle'))
    await Promise.resolve()
    const call = group.querySelector('.fold-group > details > summary')
    expect(call?.textContent).toContain('部分完成')
  } finally {
    dispose()
  }
})

/** 原始失败形状：收起的工具组标题行尾显示组内合计的「+311 −0」。增删行数只在展开后的各文件行显示。 */
test('工具组收起时标题行不显示增删行数，展开后文件行显示', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const tool = (id: string, verb: string, fileChanges: unknown[]) => ({
    id,
    kind: 'tool',
    text: '',
    toolName: verb === '创建' ? 'write_file' : 'read_file',
    status: 'success',
    action: { kind: 'write', head: '文件读写', verb, object: `${id}.html`, target: `${id}.html` },
    outcome: { status: 'success', executed: true, message: `${verb} ${id}.html`, fileChanges },
  })
  const items = [
    tool('a', '读取', []),
    tool('b', '创建', [{ path: 'b.html', changeType: 'created', additions: 311, deletions: 0 }]),
  ]
  const host = document.createElement('div')
  const dispose = render(
    () => <TranscriptRows items={items as never} />,
    host as unknown as HTMLElement,
  )
  try {
    const group = host.querySelector<HTMLDetailsElement>('details.fold')!
    expect(group.querySelector(':scope > summary .fold-delta')).toBeNull()
    group.open = true
    group.dispatchEvent(new Event('toggle'))
    await Promise.resolve()
    const rows = [...host.querySelectorAll('.fold-group > details.fold')]
    expect(rows).toHaveLength(2)
    expect(rows[1]!.querySelector(':scope > summary .fold-delta')?.textContent).toBe('+311−0')
    expect(group.querySelector(':scope > summary .fold-delta')).toBeNull()
  } finally {
    dispose()
  }
})

/**
 * 行的 DOM 挂载在按 id 固定的外壳上，不挂载在每轮新建的投影包装上。锁定两种原始失败形状：
 * 运行中展开的组卡片在下一个工具启动时收起；workflow 卡每收到一个进度事件即整张重建，
 * 连线的 `<path>` 全部替换，虚线动画从头开始。
 */
describe('行的 DOM 不随投影重建', () => {
  const rect = (el: Element, left: number, top: number, width: number, height: number) => {
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
    })
  }

  test('组卡片展开时，下一个工具启动后仍是同一个 details 且保持展开', async () => {
    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const tool = (id: string, status: string) => ({
      id,
      kind: 'tool',
      text: '',
      toolName: 'read_file',
      status,
      action: {
        kind: 'read',
        head: '文件读写',
        verb: '读取',
        object: `${id}.ts`,
        target: `${id}.ts`,
      },
    })
    const a = tool('a', 'success')
    const b = tool('b', 'running')
    const [items, setItems] = createSignal([a, b])
    const host = document.createElement('div')
    const dispose = render(
      () => <TranscriptRows items={items() as never} />,
      host as unknown as HTMLElement,
    )
    try {
      const details = host.querySelector<HTMLDetailsElement>('details.fold')!
      details.open = true
      details.dispatchEvent(new Event('toggle'))
      await Promise.resolve()
      expect(host.querySelectorAll('.fold-group > details.fold')).toHaveLength(2)

      setItems([a, b, tool('c', 'running')])

      expect(host.querySelector('details.fold')).toBe(details)
      expect(details.open).toBe(true)
      expect(host.querySelectorAll('.fold-group > details.fold')).toHaveLength(3)
    } finally {
      dispose()
    }
  })

  test('收到进度事件后，workflow 卡与连线的 path 仍是原有节点', async () => {
    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    // 形状来自 args，一次派发任务中是同一个对象；进度事件整体替换 nodes。
    const args = {
      goal: '并行',
      nodes: [
        { id: 'a', kind: 'temp', name: 'glm', task: '做 A' },
        { id: 'b', kind: 'temp', name: 'qwen', task: '做 B' },
      ],
    }
    const wf = (nodes: Record<string, { phase: string; label: string }>) => ({
      id: 'wf-live',
      kind: 'tool',
      text: '',
      toolName: 'workflow',
      status: 'running',
      action: { kind: 'run', head: '任务派发', verb: '运行', object: '并行', target: '并行' },
      args,
      nodes,
    })
    const [items, setItems] = createSignal([wf({ a: { phase: 'working', label: 'glm' } })])
    const host = document.createElement('div')
    const dispose = render(
      () => <TranscriptRows items={items() as never} />,
      host as unknown as HTMLElement,
    )
    try {
      const card = host.querySelector('.wf-card')!
      const box = host.querySelector('.wf-graph')!
      const nodes = host.querySelectorAll('.wf-node')
      expect(nodes).toHaveLength(4)
      rect(box, 0, 0, 400, 230)
      rect(nodes[0]!, 150, 0, 100, 30)
      rect(nodes[1]!, 50, 100, 100, 40)
      rect(nodes[2]!, 250, 100, 100, 40)
      rect(nodes[3]!, 150, 200, 100, 30)
      resize(box)
      const paths = [...host.querySelectorAll('.wf-edges path')]
      expect(paths.length).toBeGreaterThan(0)
      expect(paths.some((p) => p.classList.contains('live'))).toBe(true)

      setItems([wf({ a: { phase: 'working', label: 'glm · 第 2 轮' } })])
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(host.querySelector('.wf-card')).toBe(card)
      expect(host.querySelectorAll('.wf-node')[1]).toBe(nodes[1]!)
      expect(nodes[1]!.querySelector('.wf-node-name')?.textContent).toBe('glm · 第 2 轮')
      const after = [...host.querySelectorAll('.wf-edges path')]
      expect(after).toHaveLength(paths.length)
      expect(after.every((p, i) => p === paths[i])).toBe(true)

      // 状态变化不依赖几何测量；未发生尺寸变化时，连线仍应立即停止动画。
      for (const element of [box, ...nodes]) {
        Object.defineProperty(element, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            throw new Error('进度更新不得强制布局')
          },
        })
      }
      setItems([wf({ a: { phase: 'done', label: 'glm · 第 2 轮' } })])
      await Promise.resolve()
      expect(host.querySelectorAll('.wf-edges path.live')).toHaveLength(0)
      setItems([wf({ a: { phase: 'working', label: 'glm · 第 3 轮' } })])
      await Promise.resolve()
      expect(host.querySelectorAll('.wf-edges path.live').length).toBeGreaterThan(0)
    } finally {
      dispose()
    }
  })
})

/**
 * 展开态归属于 step id，不归属于 `<details>` 节点。锁定的原始失败形状：单条工具处于展开状态时，
 * 下一个工具启动使它并入组卡片，组卡片以收起状态创建，该条随之收起，正在阅读的内容消失。
 */
describe('展开态归属于 step id', () => {
  const tool = (id: string) => ({
    id,
    kind: 'tool',
    text: '',
    toolName: 'read_file',
    status: 'success',
    action: {
      kind: 'read',
      head: '文件读写',
      verb: '读取',
      object: `${id}.ts`,
      target: `${id}.ts`,
    },
    outcome: { status: 'success', executed: true, message: '', data: { content: `${id} 的内容` } },
  })
  const mount = async (first: ReturnType<typeof tool>) => {
    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const [items, setItems] = createSignal([first])
    const host = document.createElement('div')
    const dispose = render(
      () => <TranscriptRows items={items() as never} />,
      host as unknown as HTMLElement,
    )
    return { host, dispose, setItems }
  }

  test('单条处于展开状态时，并入组卡片后组卡片以展开状态创建，该条仍展开', async () => {
    const a = tool('fold-open-a')
    const { host, dispose, setItems } = await mount(a)
    try {
      const single = host.querySelector<HTMLDetailsElement>('details.fold')!
      single.open = true
      single.dispatchEvent(new Event('toggle'))
      expect(host.textContent).toContain('fold-open-a 的内容')

      setItems([a, tool('fold-open-b')])

      const folds = host.querySelectorAll<HTMLDetailsElement>('details.fold')
      expect(folds).toHaveLength(3)
      expect(folds[0]!.open).toBe(true)
      expect(folds[1]!.open).toBe(true)
      expect(folds[2]!.open).toBe(false)
      expect(host.textContent).toContain('fold-open-a 的内容')
    } finally {
      dispose()
    }
  })

  test('单条处于收起状态时，并入组卡片后组卡片以收起状态创建', async () => {
    const a = tool('fold-shut-a')
    const { host, dispose, setItems } = await mount(a)
    try {
      setItems([a, tool('fold-shut-b')])
      // 组卡片收起时成员正文未挂载，只有组卡片自身的 details。
      const folds = host.querySelectorAll<HTMLDetailsElement>('details.fold')
      expect(folds).toHaveLength(1)
      expect(folds[0]!.open).toBe(false)
      expect(host.textContent).not.toContain('fold-shut-a 的内容')
    } finally {
      dispose()
    }
  })
})

/** 收尾读数条与「运行」面板使用同一计算方式（`runCosts`）：模型调用费用加生成费用，不同币种并列显示。 */
test('收尾读数条包含生成费用，隐藏金额时同时隐藏积分、人民币和美元', async () => {
  const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const items = [
    {
      id: 'run_rn_media',
      kind: 'run',
      text: '',
      run: {
        runId: 'rn_media',
        stopReason: 'completed',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          cost: 0.01,
          currency: 'USD',
          turns: [],
          media: [
            {
              kind: 'dashscope_images',
              provider: 'qwen',
              model: 'qwen-image-3.0',
              output: 'image',
              quantity: 1,
              cost: 0.18,
              currency: 'CNY',
              at: 1,
            },
            {
              kind: 'web_search',
              provider: 'qywork',
              model: '云端搜索',
              output: 'search',
              quantity: 1,
              cost: 0.02,
              currency: 'CREDIT',
              at: 2,
            },
          ],
        },
        startedAt: 1,
        endedAt: 2,
        errorMessage: null,
      },
    },
  ]
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <TranscriptRows items={items as never} />,
    host as unknown as HTMLElement,
  )
  try {
    const amount = () => host.querySelector('.run-cost')?.textContent
    expect(amount()).toBe('¥0.18 + 0.02 积分 + $0.01')
    receivePreferences({ ...DEFAULT_UI_PREFERENCES, hideChatCredits: true })
    expect(amount()).toBeUndefined()
    expect(host.querySelector('.run-strip')?.textContent).toContain('↓10 ↑5')
    receivePreferences(DEFAULT_UI_PREFERENCES)
    expect(amount()).toBe('¥0.18 + 0.02 积分 + $0.01')
  } finally {
    receivePreferences(DEFAULT_UI_PREFERENCES)
    dispose()
    host.remove()
  }
})

test('手机与桌面的运行状态均排在读数右侧', async () => {
  const { render } = await import('solid-js/web')
  const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
  const { happyDOM } = window as unknown as import('happy-dom').Window
  const width = window.innerWidth
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/transcript.css', import.meta.url), 'utf8')
  const row = document.createElement('div')
  document.body.append(row)
  const dispose = render(
    () => (
      <RunStatusBar running elapsed={1000} usage={null} stopReason={null} liveNote="正在执行…" />
    ),
    row,
  )
  try {
    for (const size of [390, 820, 821]) {
      style.remove()
      happyDOM.setViewport({ width: size })
      document.head.append(style)
      const order = (el: Element) => Number(getComputedStyle(el).order || 0)
      const live = row.querySelector('.run-live')!
      const values = row.querySelector('.run-values')!
      expect(values.nextElementSibling).toBe(live)
      expect(order(live)).toBeGreaterThanOrEqual(order(values))
      for (const metric of values.querySelectorAll('.run-metric')) {
        expect(order(live)).toBeGreaterThanOrEqual(order(metric))
      }
    }
  } finally {
    dispose()
    style.remove()
    row.remove()
    happyDOM.setViewport({ width })
  }
})

/** 原始失败形状：上千个成员的工具组展开后再收起，数千个元素仍留在 DOM 中参与布局。 */
/** 原始失败形状：窄屏上「等待响应 · 268 秒」等状态在读数条内换行，读数条变成两行。 */
test('读数条不换行：状态文字在空间不足时以省略号截断', () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/transcript.css', import.meta.url), 'utf8')
  document.head.append(style)
  const strip = document.createElement('div')
  strip.className = 'run-strip'
  strip.innerHTML =
    '<span class="run-readout"><span class="run-metric">12.3s</span><span class="run-live">等待响应 · 268 秒</span><span class="run-reason">HTTP 502 网关错误</span></span>'
  document.body.append(strip)
  try {
    const css = (sel: string) => window.getComputedStyle(strip.querySelector(sel)!)
    expect(css('.run-readout').overflow).toBe('hidden')
    for (const sel of ['.run-live', '.run-reason']) {
      expect(css(sel).whiteSpace).toBe('nowrap')
      expect(css(sel).overflow).toBe('hidden')
      expect(css(sel).textOverflow).toBe('ellipsis')
    }
  } finally {
    strip.remove()
    style.remove()
  }
})

test('折叠条目收起经过收起过渡才卸载正文，再次展开重新挂载', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Fold } = await import('./transcript/Fold.tsx')
  const key = 'tool:st_fold_unmount'
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Fold id={key} label="读取">
        <p class="fold-probe">正文</p>
      </Fold>
    ),
    host as unknown as HTMLElement,
  )
  try {
    expect(host.querySelector('.fold-probe')).toBeNull()
    store.setFoldOpen(key, true)
    expect(host.querySelector('.fold-probe')).not.toBeNull()
    // 展开过渡完成后再收起：过渡期间正文仍在，过渡结束才卸载。
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    store.setFoldOpen(key, false)
    expect(host.querySelector('.fold-probe')).not.toBeNull()
    await until(() => host.querySelector('.fold-probe') === null, '收起过渡结束后卸载正文')
    store.setFoldOpen(key, true)
    expect(host.querySelector('.fold-probe')).not.toBeNull()
  } finally {
    store.setFoldOpen(key, false)
    dispose()
    host.remove()
  }
})

/**
 * 运行中的条目与思考一样不自动展开：开合始终由用户决定。
 * 仍在输出由标题行的流式摘要表示（运行中工具的末尾输出段 + 流动高光）。
 */
describe('运行中的条目不自动展开、标题行做流式摘要', () => {
  const tool = (id: string, status: 'running' | 'success') => ({
    id,
    kind: 'tool',
    text: '',
    toolName: 'run_command',
    action: { kind: 'run', head: '命令执行', verb: '运行', object: 'npm test', target: 'npm test' },
    args: { command: 'npm test' },
    status,
    ...(status === 'running'
      ? { stdout: 'running…' }
      : {
          outcome: {
            status: 'success',
            executed: true,
            message: '命令执行完成',
            data: { stdout: 'ok' },
          },
        }),
  })
  const mount = async (initial: unknown[]) => {
    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const [items, setItems] = createSignal(initial)
    const [live, setLive] = createSignal(true)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <TranscriptRows items={items() as never} live={live} thinking={live} />,
      host as unknown as HTMLElement,
    )
    return { host, setItems, setLive, dispose }
  }

  test('运行中的工具不自动展开，标题行显示中途输出的末尾一段，结束后摘要消失', async () => {
    const { host, setItems, dispose } = await mount([tool('st_auto_a', 'running')])
    try {
      const details = () => host.querySelector<HTMLDetailsElement>('details.fold')!
      await until(() => details().classList.contains('fold-flow'), '运行中的流动高光')
      expect(details().open).toBe(false)
      expect(host.querySelector('.fold-body')).toBeNull()
      expect(host.querySelector('.fold-tail')?.textContent).toContain('running…')
      // 不加闪烁光标：运行状态已由流动高光表示。
      expect(host.querySelector('.fold-caret')).toBeNull()
      setItems([tool('st_auto_a', 'success')])
      await until(() => host.querySelector('.fold-tail') === null, '结束后摘要消失')
      expect(details().open).toBe(false)
    } finally {
      dispose()
      host.remove()
    }
  })

  test('用户手动展开的条目在运行结束后不自动收起', async () => {
    const { host, setItems, dispose } = await mount([tool('st_auto_c', 'success')])
    try {
      const details = () => host.querySelector<HTMLDetailsElement>('details.fold')!
      expect(details().open).toBe(false)
      details().open = true
      details().dispatchEvent(new Event('toggle'))
      expect(details().open).toBe(true)
      setItems([tool('st_auto_c', 'running')])
      await until(() => host.querySelector('.fold-live') !== null, '运行中的实时输出')
      setItems([tool('st_auto_c', 'success')])
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(details().open).toBe(true)
      expect(host.querySelector('.fold-body')).not.toBeNull()
    } finally {
      dispose()
      host.remove()
    }
  })

  test('并行工具仅末项高光，完成后不回退，回复后组内无高光', async () => {
    const a = tool('parallel_a', 'running')
    const b = tool('parallel_b', 'running')
    const { host, setItems, dispose } = await mount([a, b])
    try {
      const rows = host.querySelectorAll<HTMLDetailsElement>('details.fold')
      expect(rows).toHaveLength(2)
      expect([...rows].map((row) => row.open)).toEqual([false, false])
      expect(host.querySelectorAll('.fold-tail')).toHaveLength(2)
      expect([...host.querySelectorAll('.fold-flow')]).toEqual([rows[1]!])
      setItems([a, tool('parallel_b', 'success')])
      expect(host.querySelector('.fold-flow')).toBeNull()
      setItems([a, b, { kind: 'text', id: 'parallel_reply', text: '已回复' }])
      const group = host.querySelector<HTMLDetailsElement>('details.fold')!
      expect(group.textContent).toBe('命令执行 2 次')
      group.open = true
      group.dispatchEvent(new Event('toggle'))
      expect(host.querySelectorAll('.fold-group > details')).toHaveLength(2)
      expect(host.querySelector('.fold-flow')).toBeNull()
    } finally {
      dispose()
      host.remove()
    }
  })

  test('相邻批准和等待在执行中分列，收到插话后合并，展开仍可核对两项操作', async () => {
    const review = {
      ...tool('review_action', 'success'),
      toolName: 'workflow',
      args: { workflowId: 'wf_test', checkpointId: '验收', decision: 'approve' },
      action: { kind: 'run', head: '任务派发', verb: '运行', object: '工作流', target: null },
    }
    const wait = {
      ...tool('wait_action', 'running'),
      toolName: 'wait_subagents',
      action: { kind: 'run', head: '任务派发', verb: '等待', object: '回执', target: null },
    }
    const { host, setItems, dispose } = await mount([review, wait])
    try {
      expect(host.querySelectorAll('details.fold')).toHaveLength(2)
      expect(host.querySelector('.fold-flow')?.textContent).toContain('等待 回执')
      setItems([review, { ...wait, status: 'success' }, { id: 'ask', kind: 'user', text: '进度' }])
      const group = host.querySelector<HTMLDetailsElement>('details.fold')!
      expect(group.open).toBe(false)
      expect(group.textContent).toBe('任务派发 2 次')
      group.open = true
      group.dispatchEvent(new Event('toggle'))
      const calls = group.querySelectorAll('.fold-group > details')
      expect(calls).toHaveLength(2)
      expect(calls[0]!.textContent).toContain('批准 验收')
      expect(calls[1]!.textContent).toContain('等待 回执')
    } finally {
      dispose()
      host.remove()
    }
  })

  test('回复前逐条显示，只有运行项高光；回复后只收起前段，后段继续逐条显示', async () => {
    const first = { id: 'th_head', kind: 'thinking', text: '开始分析' }
    const short = { id: 'th_short', kind: 'thinking', text: '核对' }
    const done = tool('cmd_done', 'success')
    const active = tool('cmd_active', 'running')
    const { host, setItems, setLive, dispose } = await mount([first, short, done, active])
    try {
      const rows = () => [...host.querySelectorAll<HTMLDetailsElement>('details.fold')]
      const flow = () => rows().map((row) => row.classList.contains('fold-flow'))
      expect(flow()).toEqual([false, false, false, true])
      expect(rows()[3]!.querySelector('.fold-tail')?.textContent).toContain('running…')
      const tail = { id: 'th_tail', kind: 'thinking', text: '总结' }
      const completed = [first, short, done, tool('cmd_active', 'success'), tail]
      setItems(completed)
      expect(flow()).toEqual([false, false, false, false, true])
      const reply = { id: 'txt_reply', kind: 'text', text: '核对完成' }
      setItems([...completed, reply, tool('cmd_next', 'success'), tool('cmd_last', 'running')])
      expect(flow()).toEqual([false, false, false, true])
      expect(rows()[0]!.textContent).toContain('已思考 — 开始分析')
      const group = rows()[1]!
      expect(group.textContent).toBe('思考 2 次，命令执行 2 次')
      expect(group.open).toBe(false)
      setItems([...completed, reply, tool('cmd_next', 'success'), tool('cmd_last', 'success')])
      setLive(false)
      expect(flow()).toEqual([false, false, false])
      expect(rows()[1]).toBe(group)
      expect(rows()[2]!.textContent).toBe('命令执行 2 次')
      group.open = true
      group.dispatchEvent(new Event('toggle'))
      const labels = [...group.querySelectorAll('.fold-group .fold-label')].map(
        (el) => el.textContent,
      )
      expect(labels).toEqual(['已思考 — 核对', '命令执行', '命令执行', '已思考 — 总结'])
      expect(host.querySelector('.fold-flow')).toBeNull()
    } finally {
      dispose()
      host.remove()
    }
  })

  test('同一步骤中的多段进度保留顺序，不触发工具提前折叠或增加组内计数', async () => {
    const thought = {
      id: 'th_ranges',
      kind: 'thinking',
      text: '甲进度一乙进度二',
      progressRanges: [
        [1, 4],
        [5, 8],
      ],
    }
    const items = [
      tool('t1', 'success'),
      tool('t2', 'success'),
      thought,
      tool('t3', 'success'),
      tool('t4', 'success'),
    ]
    const { host, setItems, setLive, dispose } = await mount(items)
    const parts = () =>
      [...host.querySelectorAll('.fold-dim .fold-label, .progress-update')].map(
        (e) => e.textContent,
      )
    try {
      const visible = ['已思考 — 甲', '进度一', '已思考 — 乙', '进度二']
      expect(host.querySelectorAll('details.fold')).toHaveLength(6)
      expect(parts()).toEqual(visible)
      for (const kind of ['text', 'user']) {
        setItems([...items, { kind, id: `boundary_${kind}`, text: '继续' }])
        expect(parts()).toEqual(visible)
        expect(host.querySelectorAll('details.fold')).toHaveLength(4)
      }
      setLive(false)
      setItems(items)
      expect(parts()).toEqual(visible)
      const groups = host.querySelectorAll<HTMLDetailsElement>('details.fold:not(.fold-dim)')
      expect(groups).toHaveLength(2)
      for (const group of groups) {
        expect(group.textContent).toBe('命令执行 2 次')
        group.open = true
        group.dispatchEvent(new Event('toggle'))
        expect(group.querySelector('.progress-update')).toBeNull()
      }
      expect(parts()).toEqual(visible)
      expect(host.querySelectorAll('.fold-group .fold')).toHaveLength(4)
    } finally {
      dispose()
      host.remove()
    }
  })

  test('本轮进行中工具逐条显示不归组，结束后自动归组为折叠组卡并统计思考次数', async () => {
    const { host, setItems, setLive, dispose } = await mount([
      tool('st_auto_g1', 'running'),
      { id: 'st_auto_th', kind: 'thinking', text: '想' },
      tool('st_auto_g2', 'running'),
    ])
    try {
      const rows = () => host.querySelectorAll<HTMLDetailsElement>('details.fold')
      // 进行中：工具与思考逐条显示，不归组。
      await until(() => rows().length === 3, '进行中逐条显示，不归组')
      // 工具都完成、本轮结束：重新投影，自动归入一张折叠的组卡。
      setItems([
        tool('st_auto_g1', 'success'),
        { id: 'st_auto_th', kind: 'thinking', text: '想' },
        tool('st_auto_g2', 'success'),
      ])
      setLive(false)
      await until(() => rows().length === 1, '本轮结束后归为组卡')
      expect(rows()[0]!.open).toBe(false)
      expect(rows()[0]!.querySelector('.fold-label')?.textContent).toBe('命令执行 2 次，思考 1 次')
    } finally {
      dispose()
      host.remove()
    }
  })

  test('折叠的思考流式时标签取末尾一段，定稿后取开头一段；不自动展开', async () => {
    const { createSignal } = await import('solid-js')
    const { render } = await import('solid-js/web')
    const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
    const text = `开头的字${'·'.repeat(300)}尾部的字`
    const [items] = createSignal([{ id: 'st_think_live', kind: 'thinking', text }])
    const [live, setLive] = createSignal(true)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <TranscriptRows items={items() as never} live={live} thinking={live} />,
      host as unknown as HTMLElement,
    )
    try {
      const label = () => host.querySelector('.fold-label')!.textContent ?? ''
      expect(label()).toContain('思考中')
      expect(label()).toContain('尾部的字')
      expect(label()).not.toContain('开头的字')
      // 思考不自动展开（方案：思考只做流式效果）。
      expect(host.querySelector<HTMLDetailsElement>('details.fold')!.open).toBe(false)
      setLive(false)
      await until(() => label().includes('已思考'), '定稿后的标签')
      expect(label()).toContain('开头的字')
    } finally {
      dispose()
      host.remove()
    }
  })
})
