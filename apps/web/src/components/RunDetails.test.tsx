/**
 * 运行页的清单与合计。
 *
 * 锁定的失败形状：四个子 agent 运行数十分钟、产生数元费用，而运行页只查询当前会话，
 * 这些费用均未显示。子会话的轮次必须以与本会话轮次相同的行格式出现在清单中，
 * 并计入合计；行上须标明该轮派发给哪个角色。另覆盖逐请求表结果列的悬停全文、联网搜索行，以及轮次行与生成行按模型目录显示的模型名称。
 * 刷新期间保持原有内容覆盖 `run/controller.ts` 与 `run/RunsCard.tsx`。隐藏对话金额不影响运行页与逐笔费用。
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { DEFAULT_UI_PREFERENCES } = await import('@qywork/core')
  const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
  receivePreferences(DEFAULT_UI_PREFERENCES)
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  restoreApi?.()
  restoreApi = undefined
  const store = await import('../lib/store/index.ts')
  store.setState({
    activeConversation: null,
    connection: 'connecting',
    views: {},
    busyConversations: [],
  })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 100; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

function run(id: string, cost: number, currency: 'USD' | 'CNY') {
  return {
    id,
    conversationId: 'cv_parent',
    workspaceId: 'ws_1',
    model: 'deepseek-v4-flash',
    status: 'done',
    stopReason: 'completed',
    stepCount: 3,
    createdAt: 1_700_000_000_000,
    finishedAt: 1_700_000_002_000,
    usage: { cost, currency, turns: [] },
  }
}

describe('运行页', () => {
  test('云端尚未返回时显示本机账本和已确认的轮次，不沿用其他会话的读数', async () => {
    const store = await import('../lib/store/index.ts')
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const original = store.client.api
    const wait = Promise.withResolvers<unknown>()
    const ledger = {
      totals: {
        entries: 1,
        inputTokens: 10,
        outputTokens: 2,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        cost: { CREDIT: 1 },
      },
      entries: [],
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (path.endsWith('/usage')) return wait.promise
      if (path.endsWith('/runs')) {
        const row = run('rn_local', 1, 'USD')
        const usage = {
          ...row.usage,
          currency: 'CREDIT',
          turns: [{ cloudAttemptId: 'pr_local', costUsd: 1, chargeEstimated: false }],
        }
        return { runs: [{ ...row, usage }], childRuns: [], ledger }
      }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      store.client.api = original
    }
    store.setState({ activeConversation: 'cv_local', connection: 'ready' })
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(RunDetails, host)
    try {
      await waitFor(
        () => !!host.querySelector('.run-row'),
        () => host.innerHTML,
      )
      expect(host.querySelector('.run-load')).toBeNull()
      expect(host.querySelector('.run-sum-cost')?.textContent).toBe('1.00 积分')
      expect(host.querySelector('.run-money')?.textContent).toBe('1.00 积分')
      store.setState('activeConversation', 'cv_next')
      expect(host.querySelector('.run-row')).toBeNull()
    } finally {
      wait.resolve(ledger)
    }
  })

  test('连续十步只刷新轮次与监控，不重复查账', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const calls: string[] = []
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      calls.push(path)
      if (path.endsWith('/runs'))
        return {
          runs: [{ ...run('rn_batch', 1, 'USD'), stepCount: store.transcript().length }],
          childRuns: [],
        }
      return {
        totals: {
          entries: 1,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          cost: {},
        },
        entries: [],
      }
    }
    restoreApi = () => {
      store.client.api = originalApi
    }
    store.setState({
      activeConversation: 'cv_batch',
      connection: 'ready',
      busyConversations: [],
      lastRunId: null,
    })
    store.openView('cv_batch')
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(RunDetails, host)
    await waitFor(
      () => host.querySelectorAll('.run-row').length === 1,
      () => host.textContent ?? '',
    )
    calls.length = 0
    for (let i = 0; i < 10; i++)
      store.setState('views', 'cv_batch', 'transcript', (items) => [
        ...items,
        { id: `step-${i}`, kind: 'thinking' as const, text: '' },
      ])
    expect(calls).toHaveLength(0)
    await waitFor(
      () => host.textContent?.includes('10 步') === true,
      () => host.textContent ?? '',
    )
    expect(calls.filter((path) => path.endsWith('/runs'))).toHaveLength(1)
    expect(calls.filter((path) => path.endsWith('/usage'))).toHaveLength(0)
    expect(calls.filter((path) => path.startsWith('/api/usage?'))).toHaveLength(0)
  })

  test('没有对话轮次时，画布生成结算刷新本会话与独立明细，切换会话不沿用费用', async () => {
    const store = await import('../lib/store/index.ts')
    const original = store.client.api
    const ws = store.workspace()
    let reads = 0
    let billed = false
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (path.endsWith('/runs')) return { runs: [], childRuns: [] }
      if (path.endsWith('/usage')) {
        reads++
        const show = billed && path.includes('/cv_a/')
        return {
          totals: {
            entries: show ? 1 : 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: null,
            cacheWriteTokens: null,
            cost: show ? { CREDIT: 8.86 } : {},
          },
          entries: show
            ? [
                {
                  id: 'ug_canvas',
                  kind: 'media',
                  model: 'demo',
                  runId: null,
                  currency: 'CREDIT',
                  cost: 8.86,
                  occurredAt: Date.now(),
                },
              ]
            : [],
        }
      }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      store.client.api = original
      store.setWorkspace(ws)
    }
    store.setWorkspace({ id: 'ws_charge', root: '/w', name: '创作' })
    store.setState({ activeConversation: 'cv_a', connection: 'ready' })
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)
    await waitFor(
      () => reads === 1 && !host.querySelector('.run-load'),
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.run-sum-cost')).toBeNull()
    const event = {
      type: 'canvas.run' as const,
      workspaceId: 'ws_charge',
      path: '共用.canvas.json',
      nodeId: 'n1',
    }
    const version = store.state.canvasUsageVersion
    store.applyEvent({ seq: 1, at: 1, event: { ...event, state: 'running' } })
    store.applyEvent({
      seq: 2,
      at: 2,
      event: { ...event, state: 'done', workspaceId: 'elsewhere', usageChanged: true },
    })
    expect(store.state.canvasUsageVersion).toBe(version)
    billed = true
    store.applyEvent({ seq: 3, at: 3, event: { ...event, state: 'done', usageChanged: true } })
    await waitFor(
      () => host.querySelector('.run-sum-cost')?.textContent === '8.86 积分',
      () => host.textContent ?? '',
    )
    expect(reads).toBe(2)
    expect(host.querySelectorAll('.run-row')).toHaveLength(1)
    expect(host.querySelector('.run-row.static .run-mark')?.textContent).toBe('画布生成')
    expect(host.querySelector('.run-money')?.textContent).toBe('8.86 积分')
    expect(host.querySelector('.run-stat-value')?.textContent).toBe('0')
    store.setState('activeConversation', 'cv_b')
    await waitFor(
      () => reads === 3 && !host.querySelector('.run-row'),
      () => host.textContent ?? '',
    )
    expect(host.textContent).not.toContain('8.86 积分')
  })

  test('对话运行中只补入未结算的模型费用，已入账的工具生成和手动画布生成各统计一次', async () => {
    const { render } = await import('solid-js/web')
    const { SessionCard } = await import('./run/SessionCard.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const running = {
      ...run('rn_active', 1, 'USD'),
      finishedAt: null,
      status: 'running',
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: 0,
        cost: 0.25,
        currency: 'CREDIT',
        turns: [],
        media: [{ cost: 8.86, currency: 'CREDIT' }],
      },
    }
    const ledger = {
      entries: 2,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: 0,
      cost: { CREDIT: 17.72 },
    }
    dispose = render(
      () => <SessionCard runs={[running as never]} ledger={ledger} />,
      host as unknown as HTMLElement,
    )
    expect(host.querySelector('.run-sum-cost')?.textContent).toBe('17.97 积分')
  })

  test('子会话的轮次计入清单与合计，行上显示角色 id', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) {
        return {
          runs: [run('rn_parent', 1, 'USD')],
          childRuns: [
            { name: 'GLM 车组', run: run('rn_glm', 2, 'USD') },
            { name: 'Qwen 车组', run: run('rn_qwen', 4, 'CNY') },
          ],
        }
      }
      if (path.endsWith('/usage')) {
        return {
          totals: {
            entries: 3,
            inputTokens: 300,
            outputTokens: 150,
            cachedTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            cost: { USD: 3, CNY: 4 },
          },
          entries: [],
        }
      }
      if (path.startsWith('/api/usage')) return { totals: { cost: { USD: 9 } } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 3,
      () => `清单中只有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    const roles = [...host.querySelectorAll('.run-role')].map((el) => el.textContent)
    expect(roles.sort()).toEqual(['GLM 车组', 'Qwen 车组'])
    // 轮次合计为三轮，包含子会话的轮次，不只是本会话的一轮。
    const stats = [...host.querySelectorAll('.run-stat')].map((el) => el.textContent)
    expect(stats.some((text) => text?.startsWith('轮次3'))).toBe(true)
    // 金额按币种分别合计，不跨币种相加。
    const cost = host.querySelector('.run-sum-cost')?.textContent ?? ''
    expect(cost).toContain('3')
    expect(cost).toContain('4')
    // 边界声明仅保留「不含外部 CLI」一句。
    expect(host.querySelector('.run-a-sum .run-card-note')?.textContent).toBe('不含外部 CLI')
  })

  /** 轮次内的压缩请求显示在该轮次的逐请求表中；带 runId 的账本行不单独成行。 */
  test('带 runId 的摘要账本行不单独成行，未记录轮次的按时间排在轮次之间', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const entry = (id: string, runId: string | null, occurredAt: number) => ({
      id,
      kind: 'summary',
      runId,
      model: 'omen-alpha',
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: null,
      cacheWriteTokens: null,
      cost: 0,
      currency: 'USD',
      occurredAt,
    })
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) {
        return {
          runs: [
            run('rn_a', 1, 'USD'),
            {
              ...run('rn_b', 1, 'USD'),
              createdAt: 1_700_000_100_000,
              finishedAt: 1_700_000_200_000,
            },
          ],
          childRuns: [],
        }
      }
      if (path.endsWith('/usage')) {
        return {
          totals: {
            entries: 4,
            inputTokens: 2,
            outputTokens: 2,
            cachedTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            cost: { USD: 2 },
          },
          entries: [
            entry('ug_in', 'rn_b', 1_700_000_150_000),
            entry('ug_loose', null, 1_700_000_050_000),
          ],
        }
      }
      if (path.startsWith('/api/usage')) return { totals: { cost: { USD: 9 } } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 3,
      () => `清单中只有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    const rows = [...host.querySelectorAll('.run-row')]
    // 倒序：rn_b、未记录轮次的条目、rn_a；带 runId 的条目不显示。
    expect(rows[1]!.classList.contains('static')).toBe(true)
    expect(rows[1]!.querySelector('.run-mark')?.textContent).toBe('压缩摘要')
    expect(host.querySelectorAll('.run-row.static')).toHaveLength(1)
  })

  /**
   * 原始失败形状：某一轮生成了图片，面板上该轮的金额与逐请求表均未包含这项费用。
   * 生成费用计入该轮金额（不同币种并列显示），展开后逐请求表中每次生成占一行；
   * 账本中带 runId 的生成行归属该轮，不单独成行。
   */
  test('生成费用计入所在轮次的金额，展开后在逐请求表中占一行', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const withMedia = {
      ...run('rn_m', 0.01, 'USD'),
      usage: {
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
            at: 1_700_000_001_000,
          },
        ],
      },
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) return { runs: [withMedia], childRuns: [] }
      if (path.endsWith('/requests')) return { requests: [] }
      if (path.endsWith('/usage')) {
        return {
          totals: {
            entries: 2,
            inputTokens: 10,
            outputTokens: 5,
            cachedTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            cost: { USD: 0.01, CNY: 0.18 },
          },
          entries: [
            {
              id: 'ug_media',
              kind: 'media',
              runId: 'rn_m',
              model: 'qwen-image-3.0',
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: null,
              cacheWriteTokens: null,
              cost: 0.18,
              currency: 'CNY',
              occurredAt: 1_700_000_001_000,
            },
          ],
        }
      }
      if (path.startsWith('/api/usage')) return { totals: { cost: { USD: 9 } } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 1,
      () => `清单中有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    const row = host.querySelector<HTMLButtonElement>('.run-row')!
    expect(row.querySelector('.run-money')?.textContent).toBe('¥0.18 + $0.01')
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelectorAll('.run-req tbody tr').length === 1,
      () => `逐请求表有 ${host.querySelectorAll('.run-req tbody tr').length} 行`,
    )
    const cells = [...host.querySelectorAll('.run-req tbody tr td')].map((td) => td.textContent)
    expect(cells).toEqual(['图像', 'N/A', '1 张', 'N/A', 'N/A', '¥0.18', '已完成'])
    expect(host.querySelector('.run-req tbody tr')?.getAttribute('data-tip')).toBe('qwen-image-3.0')
  })

  test('收尾后的对账不复用仍在途的运行中读数', async () => {
    const store = await import('../lib/store/index.ts')
    const { readConversationUsage } = await import('../lib/conversation-usage.ts')
    const original = store.client.api
    const id = 'cv_busy'
    store.setState({ activeConversation: id, connection: 'ready' })
    store.openView(id)
    const previous = Promise.withResolvers<unknown>()
    let calls = 0
    ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () =>
      ++calls === 1 ? previous.promise : { totals: { cost: { CREDIT: 0.25 } } }
    restoreApi = () => {
      store.client.api = original
    }
    store.setState('views', id, 'runId', 'rn_busy')
    const active = readConversationUsage(id)
    expect(readConversationUsage(id)).toBe(active)
    store.setState('views', id, 'runId', null)
    const finished = readConversationUsage(id)
    previous.resolve({ totals: { cost: {} } })
    expect((await finished).totals.cost).toEqual({ CREDIT: 0.25 })
    expect((await active).totals.cost).toEqual({})
  })

  for (const estimated of [false, true]) {
    test(`轮末等待直接切换到${estimated ? '估算' : '实报'}，旧轮迟报只更新原行和对应读数条`, async () => {
      const store = await import('../lib/store/index.ts')
      const { CLOUD_PROVIDER, emptyBreakdown } = await import('@qywork/core')
      const { render } = await import('solid-js/web')
      const { default: RunDetails } = await import('./RunDetails.tsx')
      const { RunCard } = await import('./transcript/status/RunCard.tsx')
      const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
      const id = 'cv_parent'
      const rid = estimated ? 'rn_est' : 'rn_actual'
      const amount = estimated ? 0.153 : 0
      const fee = estimated ? '0.15 积分（估算）' : '0 积分'
      let pending = true
      const usage = () => ({
        inputTokens: pending ? 0 : 100,
        outputTokens: pending ? 0 : 5,
        cachedTokens: pending ? null : 0,
        cacheWriteTokens: pending ? null : 0,
        reasoningTokens: 0,
        cost: pending ? 0 : amount,
        currency: 'CREDIT' as const,
        turns: [
          {
            cloudAttemptId: 'pr_wait',
            turnIndex: 0,
            at: 1,
            input: 100,
            output: 5,
            cached: pending ? null : 0,
            cacheWrite: 0,
            reasoning: 0,
            source: pending || estimated ? ('estimated' as const) : ('provider' as const),
            usageStatus: pending
              ? ('pending' as const)
              : estimated
                ? ('missing' as const)
                : ('ok' as const),
            costUsd: pending ? null : amount,
          },
        ],
      })
      const live = {
        ...usage(),
        turns: [
          {
            ...usage().turns[0]!,
            cloudAttemptId: 'pr_live',
            cached: 90,
            input: 10,
            source: 'provider' as const,
            usageStatus: 'ok' as const,
          },
          ...usage().turns,
        ],
      }
      const original = store.client.api
      let detailReads = 0
      ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
        path,
      ) => {
        if (path.endsWith('/runs'))
          return {
            runs: [{ ...run(rid, 0, 'USD'), provider: CLOUD_PROVIDER, usage: usage() }],
            childRuns: [],
          }
        if (path.endsWith('/usage'))
          return {
            totals: { ...usage(), entries: 1, cost: {} },
            entries: [],
            cloud: {
              runs: pending ? {} : { [rid]: amount },
              requests: { pr_old: 0, ...(!pending ? { pr_wait: amount } : {}) },
            },
          }
        if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
        const row = {
          id: 'pr_wait',
          turnIndex: 0,
          retryIndex: 1,
          runId: rid,
          createdAt: 1,
          status: 'received',
          providerName: CLOUD_PROVIDER,
          finishReason: 'end_turn',
          breakdown: emptyBreakdown(),
          cacheMiss: null,
          compactAt: null,
          usagePending: pending,
        }
        if (path.startsWith('/api/runs/')) {
          detailReads++
          return {
            requests: [
              {
                ...row,
                id: 'pr_old',
                retryIndex: 0,
                status: 'rejected',
                providerInputTokens: null,
                providerOutputTokens: null,
                providerCachedTokens: null,
                providerCacheWriteTokens: null,
              },
              {
                ...row,
                diagnostic: { usagePending: pending, usageEstimated: !pending && estimated },
                providerInputTokens: pending ? null : 100,
                providerOutputTokens: pending ? null : 5,
                providerCachedTokens: pending ? null : 0,
                providerCacheWriteTokens: pending ? null : 0,
              },
            ],
          }
        }
        if (path.includes('/request-details'))
          return {
            details: [
              {
                id: 'pr_wait',
                sentAt: null,
                usage: pending
                  ? null
                  : { input: 100, cached: 0, cacheWrite: 0, cacheReadMissing: estimated },
              },
            ],
          }
        if (path.includes('/requests'))
          return { requests: [row], tools: [], compactions: [], compactionMs: 0 }
        return {}
      }
      restoreApi = () => {
        store.client.api = original
      }
      store.openView(id)
      store.setState({ activeConversation: id, connection: 'ready' })
      store.setState('views', id, 'transcript', [
        {
          id: `run_${rid}`,
          kind: 'run',
          text: '',
          run: {
            runId: rid,
            stopReason: 'completed',
            startedAt: 1,
            endedAt: 2,
            errorMessage: null,
            usage: usage(),
          },
        },
      ])
      store.setState('views', id, 'runId', 'rn_live')
      store.setState('views', id, 'usage', live)
      const host = document.createElement('div')
      document.body.append(host)
      dispose = render(
        () => (
          <>
            <RunDetails />
            <RunCard item={store.viewOf(id).transcript[0]!} />
            <RunStatusBar
              usage={store.viewOf(id).usage}
              running={true}
              stopReason={null}
              elapsed={1}
            />
          </>
        ),
        host,
      )
      const text = (selector: string) => host.querySelector(selector)?.textContent
      const detail = () => host.textContent ?? ''
      await waitFor(() => !!host.querySelector('.run-row'), detail)
      const button = host.querySelector<HTMLButtonElement>('.run-row')!
      if (button.getAttribute('aria-expanded') !== 'true') button.click()
      await waitFor(() => !!host.querySelector('.run-req td[colspan]'), detail)
      expect(text('.run-money')).toBe('正在核对')
      expect(text('.run-strip.done .run-cost')).toBe('正在核对')
      expect(text('.run-strip:not(.done)')).toContain('90.00%')
      expect(text('.run-a-cache .run-card-note')).toBe('正在核对')
      expect(text('.run-cause-value')).toBe('0')
      expect(host.querySelector('.run-req td[colspan]')?.getAttribute('colspan')).toBe('5')
      expect(text('.run-req tbody tr:last-child')?.match(/正在核对/g)).toHaveLength(1)
      expect(text('.run-req tbody tr:first-child td:nth-child(6)')).toBe('0 积分')
      const { DEFAULT_UI_PREFERENCES } = await import('@qywork/core')
      const { receivePreferences } = await import('../lib/store/appearance/preferences.ts')
      receivePreferences({ ...DEFAULT_UI_PREFERENCES, hideChatCredits: true })
      expect(host.querySelector('.run-cost')).toBeNull()
      expect(text('.run-money')).toBe('正在核对')
      expect(text('.run-req tbody tr:first-child td:nth-child(6)')).toBe('0 积分')
      const frames: string[] = []
      const observer = new MutationObserver(() =>
        frames.push(text('.run-req tbody tr:last-child') ?? ''),
      )
      observer.observe(host, { childList: true, subtree: true, characterData: true })
      pending = false
      store.applyEvent({
        seq: 12,
        at: 12,
        conversationId: id,
        event: { type: 'usage', runId: rid, usage: usage(), settlement: true },
      } as never)
      await waitFor(
        () =>
          text('.run-req tbody tr:last-child td:nth-child(6)') === fee &&
          !!text('.run-a-cache .run-card-note')?.includes('命中'),
        detail,
      )
      observer.disconnect()
      expect(text('.run-money')).toBe(fee)
      expect(host.querySelector('.run-cost')).toBeNull()
      receivePreferences(DEFAULT_UI_PREFERENCES)
      expect(text('.run-strip.done .run-cost')).toBe(estimated ? '0.15 积分' : '0 积分')
      expect(text('.run-strip.done')).toContain(estimated ? '命中 —' : '命中 0.00%')
      expect(text('.run-strip:not(.done)')).toContain('90.00%')
      expect(text('.run-a-cache .run-card-note')).toContain(estimated ? '命中 —' : '命中 0.0%')
      expect(text('.run-req tbody tr:last-child td:nth-child(4)')).toBe(estimated ? '—' : '0')
      if (estimated) {
        for (const selector of [
          '.run-req tbody tr:last-child td:nth-child(4)',
          '.run-a-cache .run-card-note',
        ]) {
          expect(host.querySelector(selector)?.getAttribute('data-tip')).toBe(
            '未取得实际用量，按估算扣费',
          )
        }
        expect(
          host.querySelector('.run-strip.done .run-metric:last-child')?.getAttribute('data-tip'),
        ).toBe('最后一次模型调用的缓存命中占输入总量的比例')
      }
      expect(frames.filter((f) => !f.includes('正在核对') && !f.includes(fee))).toEqual([])
      expect(detailReads).toBe(2)
    })
  }

  test('平台请求进行中和快速结算前保留空格，零扣款直接出现，慢响应才显示核对', async () => {
    const store = await import('../lib/store/index.ts')
    const { CLOUD_PROVIDER } = await import('@qywork/core')
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { RunsCard } = await import('./run/RunsCard.tsx')
    const { settledUsage } = await import('../lib/conversation-usage.ts')
    const { RunStatusBar } = await import('./transcript/status/RunStatusBar.tsx')
    const [end, finish] = createSignal<number | null>(null)
    const [paid, settle] = createSignal(false)
    const cloud = () =>
      paid()
        ? {
            runs: { rn_fast: 0 },
            requests: { pr_fast: 0 },
            estimated: { rn_fast: { pr_fast: false } },
          }
        : undefined
    const usage = () =>
      settledUsage(
        'rn_fast',
        {
          currency: 'CREDIT',
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: 0,
          turns:
            end() === null
              ? []
              : [
                  {
                    cloudAttemptId: 'pr_fast',
                    turnIndex: 0,
                    input: 0,
                    output: 0,
                    cached: 0,
                    cacheWrite: 0,
                    reasoning: 0,
                    source: 'provider',
                    usageStatus: 'ok',
                    costUsd: null,
                    at: end()!,
                  },
                ],
        },
        cloud(),
      )
    const original = store.client.api
    ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => {
      const tokens = end() === null ? null : 0
      const q = {
        id: 'pr_fast',
        providerName: CLOUD_PROVIDER,
        status: end() === null ? 'in_flight' : 'received',
        finishReason: 'end_turn',
        turnIndex: 0,
        retryIndex: 0,
        completedAt: end(),
        providerInputTokens: tokens,
        providerOutputTokens: tokens,
        providerCachedTokens: tokens,
        providerCacheWriteTokens: tokens,
      }
      return {
        requests: [
          q,
          {
            ...q,
            id: 'pr_self',
            providerName: 'self',
            status: 'in_flight',
            providerInputTokens: null,
          },
          { ...q, id: 'pr_slow', status: 'received', completedAt: Date.now() - 460 },
        ],
      }
    }
    restoreApi = () => {
      store.client.api = original
    }
    const host = document.createElement('div')
    document.body.append(host)
    const rows = () => [
      {
        at: 1,
        name: '',
        extra: null,
        run: {
          ...run('rn_fast', 0, 'USD'),
          provider: CLOUD_PROVIDER,
          finishedAt: null,
          usage: usage(),
        },
      },
    ]
    dispose = render(
      () => (
        <>
          <RunsCard
            rows={rows() as never}
            charges={cloud()?.requests}
            revision={String(end())}
            picked="rn_fast"
            onPick={() => {}}
          />
          <RunStatusBar usage={usage()} running platform stopReason={null} elapsed={1} />
        </>
      ),
      host,
    )
    const cells = (i: number) =>
      Array.from(host.querySelectorAll(`tbody tr:nth-child(${i}) td`), (c) => c.textContent).slice(
        1,
      )
    const before = ['', '', '', '', '', '进行中']
    await waitFor(
      () => cells(1).length === 6,
      () => host.innerHTML,
    )
    expect(cells(1)).toEqual(before)
    expect(cells(2)).toEqual(['N/A', 'N/A', 'N/A', 'N/A', 'N/A', '进行中'])
    expect(host.querySelector('.run-strip')?.textContent).not.toContain('N/A')
    expect(host.querySelector('.run-money')?.textContent).toBe('')
    finish(Date.now() - 291)
    for (let i = 0; i < 2; i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      expect(cells(1)).toEqual(before)
      expect(host.querySelector('.run-cost')).toBeNull()
      expect(host.querySelector('.run-money')?.textContent).toBe('')
    }
    settle(true)
    expect(cells(1)).toEqual(['0', '0', '0', '0', '0 积分', '已完成'])
    expect(host.querySelector('.run-cost')).toBeNull()
    expect(host.querySelector('.run-money')?.textContent).toBe('0 积分')
    await waitFor(
      () => cells(3)[0] === '正在核对',
      () => host.innerHTML,
    )
    expect(cells(3)).toEqual(['正在核对', '已完成'])
  })

  for (const scenario of [
    '超时估算',
    '超时无金额',
    '重开',
    '旧账本先返回',
    '用量先更新',
  ] as const) {
    test(`${scenario}：读数条等本次账本返回后才同时显示金额和结算方式`, async () => {
      const store = await import('../lib/store/index.ts')
      const { USAGE_LOOKUP_MS } = await import('@qywork/core')
      const { render } = await import('solid-js/web')
      const { Transcript } = await import('./Transcript.tsx')
      const id = `cv_dot_${scenario}`,
        rid = 'rn_dot',
        at = Date.now() - USAGE_LOOKUP_MS + (scenario === '重开' ? -100 : 60)
      const reopen = scenario === '重开'
      const usage = (pending: boolean) => ({
        currency: 'CREDIT' as const,
        cost: reopen ? 0.027076 : 0,
        inputTokens: 22443,
        outputTokens: 24,
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: 0,
        turns: [
          {
            cloudAttemptId: 'pr_dot',
            turnIndex: 0,
            at,
            input: 22443,
            output: 24,
            cached: null,
            cacheWrite: null,
            reasoning: 0,
            source: 'estimated' as const,
            usageStatus: pending ? ('pending' as const) : ('partial' as const),
            costUsd: reopen ? 0.027076 : null,
          },
        ],
      })
      const original = store.client.api
      const reads: Array<(data: unknown) => void> = []
      const stale = {
        entries: [],
        totals: { cost: {} },
        cloud: {
          runs: { rn_other: 1 },
          requests: { pr_other: 1 },
          estimated: { rn_other: { pr_other: false } },
        },
      }
      ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () =>
        new Promise((r) => {
          reads.push(r)
        })
      restoreApi = () => {
        store.client.api = original
      }
      store.openView(id)
      store.setState({ activeConversation: id })
      store.setState('views', id, 'transcript', [
        {
          id: 'run_rn_dot',
          kind: 'run',
          text: '',
          run: {
            runId: rid,
            stopReason: 'user_interrupt',
            startedAt: at - 500,
            endedAt: at + 37000,
            usage: usage(!reopen),
            errorMessage: null,
          },
        },
      ])
      const host = document.createElement('div')
      document.body.append(host)
      dispose = render(() => <Transcript />, host)
      const amount = () => host.querySelector('.run-cost')?.textContent
      await waitFor(
        () => !!host.querySelector('.run-strip') && reads.length > 0,
        () => host.innerHTML,
      )
      if (!reopen) {
        reads.shift()!(stale)
        await waitFor(
          () => reads.length > 0,
          () => `用量待报期间到期未查账：${host.innerHTML}`,
        )
        const earlier = reads.shift()!
        if (scenario === '旧账本先返回') {
          earlier(stale)
          await new Promise((r) => requestAnimationFrame(r))
        }
        expect(amount()).toBe('正在核对')
        if (scenario === '用量先更新') {
          store.setState('views', id, 'transcript', 0, 'run', 'usage', usage(false))
          earlier(stale)
          await waitFor(
            () => reads.length > 0,
            () => `尚未发出终态查询：${host.innerHTML}`,
          )
          await new Promise((r) => requestAnimationFrame(r))
          expect(amount()).toBe('正在核对')
        }
        if (scenario !== '用量先更新') {
          store.applyEvent({
            seq: 22,
            at: Date.now(),
            conversationId: id,
            event: { type: 'usage', runId: rid, usage: usage(false), settlement: true },
          } as never)
          if (scenario !== '旧账本先返回') earlier(stale)
        }
        await waitFor(
          () => reads.length > 0,
          () => host.innerHTML,
        )
        if (scenario === '旧账本先返回' || scenario === '超时无金额') {
          reads.shift()!(stale)
          await waitFor(
            () => reads.length > 0,
            () => host.innerHTML,
          )
          expect(amount()).toBe('正在核对')
        }
      }
      for (let i = 0; i < (reopen ? 3 : 4); i++) {
        await new Promise((r) => requestAnimationFrame(r))
        expect(amount()).toBe(reopen ? undefined : '正在核对')
      }
      const missing = scenario === '超时无金额'
      reads.shift()!({
        entries: [],
        totals: { cost: {} },
        cloud: missing
          ? undefined
          : {
              runs: { [rid]: 0.027076 },
              requests: { pr_dot: 0.027076 },
              estimated: { [rid]: { pr_dot: true } },
            },
      })
      await new Promise((r) => requestAnimationFrame(r))
      expect(amount()).toBe(missing ? '—' : '0.03 积分')
    })
  }

  test('缓存卡第 5 次请求仅交付工具时只显示序号，第 6 次显示本次命中率', async () => {
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { CacheCard } = await import('./run/CacheCard.tsx')
    // 实测第 31928、31929 帧：第 5 笔只交付现成工具，第 6 笔恢复推理。
    const usage = (input: number, cached: number, output: number, cacheWrite = 0) => ({
      input,
      cached,
      output,
      cacheWrite,
    })
    const samples = [
      usage(23185, 0, 108),
      usage(176, 23182, 87),
      usage(155, 23355, 6),
      usage(23518, 0, 108),
      usage(0, 0, 0),
      usage(136, 23515, 6),
      usage(0, 0, 1),
      usage(0, 0, 0, 10),
    ]
    const requests = samples.map((_, i) => ({ id: `pr_${i}`, status: 'received' }))
    const details = new Map(
      requests.map((r, i) => [r.id, { id: r.id, usage: samples[i], cost: null }]),
    )
    const [index, pick] = createSignal(2)
    const [platform, setPlatform] = createSignal(true)
    const [estimated, setEstimated] = createSignal(false)
    const monitor = {
      requests: () => requests,
      selected: () => requests[index()],
      index,
      series: () => ({ details }),
      seriesError: () => null,
    }
    const host = document.createElement('div')
    dispose = render(
      () => <CacheCard monitor={monitor as never} platform={platform()} estimated={estimated()} />,
      host,
    )
    const note = () => host.querySelector('.run-card-note')
    expect(note()?.textContent).toBe('第 3 次请求 · 命中 99.3%')
    pick(4)
    expect(note()?.textContent).toBe('第 5 次请求')
    expect(note()?.getAttribute('data-tip')).toBeNull()
    pick(5)
    expect(note()?.textContent).toBe('第 6 次请求 · 命中 99.4%')
    pick(0)
    expect(note()?.textContent).toBe('第 1 次请求 · 命中 0.0%')
    pick(6)
    expect(note()?.textContent).toBe('第 7 次请求 · 命中 0.0%')
    pick(7)
    expect(note()?.textContent).toBe('第 8 次请求 · 命中 0.0%')
    pick(4)
    setEstimated(true)
    expect(note()?.textContent).toBe('第 5 次请求 · 命中 —')
    expect(note()?.getAttribute('data-tip')).toBe('未取得实际用量，按估算扣费')
    setEstimated(false)
    setPlatform(false)
    expect(note()?.textContent).toBe('第 5 次请求 · 命中 0.0%')
  })

  for (const order of ['缓存先到', '账本先到', '实报缺少命中'] as const) {
    test(`${order}：缓存卡只在实报缺少命中时说明零命中计费，重读不改变结算说明`, async () => {
      const { render } = await import('solid-js/web')
      const store = await import('../lib/store/index.ts')
      const { CLOUD_PROVIDER, emptyBreakdown } = await import('@qywork/core')
      const { default: RunDetails } = await import('./RunDetails.tsx')
      const id = `cv_cache_${order}`,
        rid = 'rn_cache'
      const at = Date.now() - 1000
      const real = order === '实报缺少命中'
      const ledger = Promise.withResolvers<void>(),
        detail = Promise.withResolvers<void>()
      let reread = false
      let detailReads = 0
      const original = store.client.api
      const row = {
        id: 'pr_cache',
        turnIndex: 0,
        retryIndex: 0,
        runId: rid,
        status: 'received',
        createdAt: at - 100,
        breakdown: emptyBreakdown(),
        cacheMiss: null,
        compactAt: null,
      }
      const usage = {
        inputTokens: 22470,
        outputTokens: 24,
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: 0,
        cost: 0,
        currency: 'CREDIT',
        turns: [
          {
            cloudAttemptId: row.id,
            at,
            turnIndex: 0,
            input: 22470,
            output: 24,
            cached: real ? 0 : null,
            cacheWrite: 0,
            reasoning: 0,
            source: real ? 'provider' : 'estimated',
            usageStatus: real ? 'ok' : 'partial',
            cacheReadMissing: true,
            costUsd: null,
          },
        ],
      }
      ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
        path,
      ) => {
        if (path.endsWith('/runs'))
          return {
            runs: [{ ...run(rid, 0, 'USD'), provider: CLOUD_PROVIDER, usage }],
            childRuns: [],
          }
        if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
        if (path.endsWith('/usage')) {
          if (reread) await ledger.promise
          return {
            entries: [],
            totals: { ...usage, cost: {} },
            cloud: reread
              ? {
                  runs: { [rid]: 0.027108 },
                  requests: { pr_cache: 0.027108 },
                  estimated: { [rid]: { pr_cache: !real } },
                }
              : undefined,
          }
        }
        if (path.includes('/request-details')) {
          if (reread) await detail.promise
          detailReads++
          return {
            details: [
              {
                id: row.id,
                sentAt: null,
                completedAt: at,
                usage: reread
                  ? {
                      input: 22470,
                      output: 24,
                      cached: real ? 0 : null,
                      cacheWrite: 0,
                      cacheReadMissing: true,
                    }
                  : null,
              },
            ],
          }
        }
        if (path.includes('/requests'))
          return {
            requests: [{ ...row, usagePending: !reread }],
            tools: [],
            compactions: [],
            compactionMs: 0,
          }
        return {}
      }
      restoreApi = () => {
        store.client.api = original
      }
      store.openView(id)
      store.setState({ activeConversation: id, connection: 'ready' })
      const host = document.createElement('div')
      document.body.append(host)
      dispose = render(RunDetails, host)
      const note = () => host.querySelector('.run-a-cache .run-card-note')
      const tip = () => note()?.getAttribute('data-tip')
      const diag = () => host.textContent ?? ''
      const missing = '上游未报告命中量，本次按 0% 计费'
      const estimated = '未取得实际用量，按估算扣费'
      await waitFor(() => note()?.textContent === '正在核对', diag)
      reread = true
      store.setState('views', id, 'usageSeq', 1)
      if (order === '账本先到') {
        ledger.resolve()
        await waitFor(
          () => host.querySelector('.run-money')?.textContent === '0.03 积分（估算）',
          diag,
        )
        expect(tip()).toBeNull()
        detail.resolve()
      } else {
        detail.resolve()
        await waitFor(() => !!note()?.textContent?.includes('命中 —'), diag)
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => requestAnimationFrame(r))
          expect(tip()).toBe(real ? missing : null)
        }
        ledger.resolve()
      }
      await waitFor(() => tip() === (real ? missing : estimated), diag)
      expect(note()?.textContent).toContain('命中 —')
      store.setState('views', id, 'usageSeq', 2)
      await waitFor(() => detailReads >= 3, diag)
      await new Promise((r) => requestAnimationFrame(r))
      expect(tip()).toBe(real ? missing : estimated)
    })
  }

  test('普通实报先于云端金额：已完成行、轮次和收尾条每帧直接从核对切换到实扣', async () => {
    const store = await import('../lib/store/index.ts')
    const { CLOUD_PROVIDER, USAGE_LOOKUP_MS } = await import('@qywork/core')
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { RunsCard } = await import('./run/RunsCard.tsx')
    const { RunCard } = await import('./transcript/status/RunCard.tsx')
    const { settledUsage, SettledRuns } = await import('../lib/conversation-usage.ts')
    const at = Date.now() - 600
    const rid = 'rn_amount'
    const attempt = {
      cloudAttemptId: 'pr_amount',
      turnIndex: 1,
      input: 450,
      output: 20,
      cached: 15967,
      cacheWrite: 0,
      reasoning: 0,
      at,
      source: 'provider' as const,
      usageStatus: 'ok' as const,
      costUsd: null,
    }
    const previous = { ...attempt, cloudAttemptId: 'pr_prior', turnIndex: 0, costUsd: 0.001663 }
    const usage = {
      inputTokens: 900,
      outputTokens: 40,
      cachedTokens: 31934,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      cost: 0,
      currency: 'CREDIT' as const,
      turns: [previous, attempt],
    }
    const [ready, setReady] = createSignal(false)
    const cloud = () => ({
      runs: { [rid]: ready() ? 0.003282 : 0.001663 },
      requests: { pr_prior: 0.001663, ...(ready() ? { pr_amount: 0.001619 } : {}) },
    })
    const original = store.client.api
    const q = {
      id: 'pr_amount',
      providerName: CLOUD_PROVIDER,
      turnIndex: 1,
      retryIndex: 0,
      status: 'received',
      finishReason: 'end_turn',
      completedAt: at,
      providerInputTokens: 450,
      providerOutputTokens: 20,
      providerCachedTokens: 15967,
      providerCacheWriteTokens: 0,
      diagnostic: null,
    }
    ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => ({
      requests: [
        q,
        { ...q, id: 'pr_timeout', completedAt: at - USAGE_LOOKUP_MS },
        { ...q, id: 'pr_other', providerName: 'self', turnIndex: 3 },
      ],
    })
    restoreApi = () => {
      store.client.api = original
    }
    const host = document.createElement('div')
    document.body.append(host)
    const rows = () => [
      {
        at,
        run: { ...run(rid, 0, 'USD'), usage: settledUsage(rid, usage, cloud()) },
        name: '',
        extra: null,
      },
    ]
    dispose = render(
      () => (
        <>
          <RunsCard
            rows={rows() as never}
            charges={cloud().requests}
            revision="1"
            picked={rid}
            onPick={() => {}}
          />
          <SettledRuns.Provider value={cloud}>
            <RunCard
              item={{
                id: 'run_rn_amount',
                kind: 'run',
                text: '',
                run: {
                  runId: rid,
                  startedAt: at - 500,
                  endedAt: at,
                  stopReason: 'completed',
                  usage,
                  errorMessage: null,
                },
              }}
            />
          </SettledRuns.Provider>
        </>
      ),
      host,
    )
    await waitFor(
      () => host.querySelectorAll('tbody tr').length === 3,
      () => host.textContent ?? '',
    )
    const text = (q: string) => host.querySelector(q)?.textContent
    for (let frame = 0; frame < 9; frame++) {
      if (frame === 6) setReady(true)
      await new Promise((resolve) => requestAnimationFrame(resolve))
      const fee = ready() ? '0.0033 积分' : '正在核对'
      expect(text('tbody tr:first-child td:last-child')).toBe('已完成')
      expect(text('tbody tr:first-child td:nth-last-child(2)')).toBe(
        ready() ? '0.0016 积分' : '正在核对',
      )
      expect(text('.run-money')).toBe(fee)
      expect(text('.run-strip.done .run-cost')).toBe(fee)
      expect(text('.run-strip.done')).toContain('命中 97.26%')
      expect(text('tbody tr:nth-child(2) td:nth-child(6)')).toBe('—')
      expect(text('tbody tr:last-child td:nth-child(6)')).toBe('N/A')
    }
  })

  test('逐请求和轮次按云端结算方式标记估算，缺字段时保留本机判断，收尾条只显示金额', async () => {
    const store = await import('../lib/store/index.ts')
    const { CLOUD_PROVIDER } = await import('@qywork/core')
    const { render } = await import('solid-js/web')
    const { createSignal } = await import('solid-js')
    const { RunsCard } = await import('./run/RunsCard.tsx')
    const { RunCard } = await import('./transcript/status/RunCard.tsx')
    const { settledUsage, SettledRuns } = await import('../lib/conversation-usage.ts')
    const local = {
      currency: 'CREDIT' as const,
      cost: 0.3,
      inputTokens: 50,
      outputTokens: 2,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: [
        {
          turnIndex: 0,
          cloudAttemptId: 'pr_second',
          input: 50,
          output: 2,
          cached: 0,
          cacheWrite: 0,
          reasoning: 0,
          source: 'estimated' as const,
          usageStatus: 'missing' as const,
          at: 2,
          costUsd: 0.2,
          chargeEstimated: true,
        },
      ],
    }
    const rid = 'rn_flag'
    const [flags, setFlags] = createSignal<Record<string, boolean>>({
      pr_first: true,
      pr_second: false,
    })
    const cloud = () => ({
      runs: { [rid]: 0.3 },
      requests: { pr_first: 0.1, pr_second: 0.2 },
      estimated: { [rid]: flags() },
    })
    const original = store.client.api
    ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => ({
      requests: ['pr_first', 'pr_second'].map((id, retryIndex) => ({
        id,
        providerName: CLOUD_PROVIDER,
        turnIndex: 0,
        retryIndex,
        status: 'received',
        finishReason: 'end_turn',
        diagnostic: { usageEstimated: retryIndex === 1 },
        providerInputTokens: 50,
        providerOutputTokens: 2,
        providerCachedTokens: 0,
        providerCacheWriteTokens: 0,
      })),
    })
    restoreApi = () => {
      store.client.api = original
    }
    const host = document.createElement('div')
    document.body.append(host)
    const rows = () => [
      {
        at: 1,
        run: { ...run(rid, 0, 'USD'), usage: settledUsage(rid, local, cloud()) },
        name: '',
        extra: null,
      },
    ]
    dispose = render(
      () => (
        <>
          <RunsCard
            rows={rows() as never}
            charges={cloud().requests}
            revision="1"
            picked={rid}
            onPick={() => {}}
          />
          <SettledRuns.Provider value={cloud}>
            <RunCard
              item={{
                id: 'run_rn_flag',
                kind: 'run',
                text: '',
                run: {
                  runId: rid,
                  startedAt: 1,
                  endedAt: 2,
                  stopReason: 'completed',
                  usage: local,
                  errorMessage: null,
                },
              }}
            />
          </SettledRuns.Provider>
        </>
      ),
      host,
    )
    const fees = () =>
      [...host.querySelectorAll('.run-req tbody td:nth-child(6)')].map((td) => td.textContent)
    const totals = () =>
      [...host.querySelectorAll('.run-money,.run-cost')].map((el) => el.textContent)
    await waitFor(
      () => fees().length === 2,
      () => host.textContent ?? '',
    )
    expect(fees()).toEqual(['0.10 积分（估算）', '0.20 积分'])
    expect(totals()).toEqual(['0.30 积分（估算）', '0.30 积分'])
    setFlags({ pr_first: false, pr_second: false })
    expect(fees()).toEqual(['0.10 积分', '0.20 积分'])
    expect(totals()).toEqual(['0.30 积分', '0.30 积分'])
    setFlags({})
    expect(fees()).toEqual(['0.10 积分', '0.20 积分（估算）'])
    expect(totals()).toEqual(['0.30 积分（估算）', '0.30 积分'])
  })

  test('云端实扣覆盖轮次金额，断流、拒绝和成功的三次尝试各自显示结算值', async () => {
    const store = await import('../lib/store/index.ts')
    const original = store.client.api
    const testRun = run('rn_bill', 0.2, 'USD')
    const attempts = ['uncertain', 'rejected', 'received'].map((status, i) => ({
      id: `pr_${i}`,
      turnIndex: 0,
      retryIndex: i,
      status,
      finishReason: '',
      errorCode: null,
      errorMessage: null,
      diagnostic: null,
      providerInputTokens: i === 2 ? 100 : null,
      providerOutputTokens: null,
      providerCachedTokens: null,
      providerCacheWriteTokens: null,
    }))
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path,
    ) => {
      if (path.endsWith('/runs')) return { runs: [testRun], childRuns: [] }
      if (path.endsWith('/usage'))
        return {
          totals: { cost: { CREDIT: 0.33 } },
          entries: [],
          cloud: { runs: { rn_bill: 0.33 }, requests: { pr_0: 0.13, pr_1: 0, pr_2: 0.2 } },
        }
      if (path.endsWith('/requests')) return { requests: attempts }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      store.client.api = original
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })
    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)
    await waitFor(
      () => !!host.querySelector('.run-row'),
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.run-sum-cost')?.textContent).toBe('0.33 积分')
    expect(host.querySelector('.run-money')?.textContent).toBe('0.33 积分')
    host.querySelector('.run-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelectorAll('.run-req tbody tr').length === 3,
      () => host.textContent ?? '',
    )
    expect(
      [...host.querySelectorAll('.run-req tbody tr')].map(
        (r) => r.querySelectorAll('td')[5]?.textContent,
      ),
    ).toEqual(['0.13 积分', '0 积分', '0.20 积分'])
  })

  /** 逐请求表区分联网搜索与网页读取，悬停提示分别列出来源。 */
  test('联网搜索和网页读取各占一行，费用合计只计入一次', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const withSearch = {
      ...run('rn_s', 0.01, 'USD'),
      usage: {
        cost: 0.01,
        currency: 'USD',
        turns: [],
        media: [
          {
            kind: 'web_search',
            provider: 'qywork',
            model: '云端搜索',
            output: 'search',
            quantity: 1,
            cost: 0.00215,
            currency: 'CREDIT',
            at: 1_700_000_001_000,
          },
          {
            kind: 'web_fetch',
            provider: 'qywork',
            model: '云端网页读取',
            output: 'fetch',
            quantity: 1,
            cost: 0.00215,
            currency: 'CREDIT',
            at: 1_700_000_002_000,
          },
        ],
      },
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) return { runs: [withSearch], childRuns: [] }
      if (path.endsWith('/requests')) return { requests: [] }
      if (path.endsWith('/usage')) return { totals: { cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: { USD: 9 } } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 1,
      () => `清单中有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    const row = host.querySelector<HTMLButtonElement>('.run-row')!
    expect(row.querySelector('.run-money')?.textContent).toBe('0.0043 积分 + $0.01')
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelectorAll('.run-req tbody tr').length === 2,
      () => `逐请求表有 ${host.querySelectorAll('.run-req tbody tr').length} 行`,
    )
    const rows = [...host.querySelectorAll('.run-req tbody tr')]
    for (const [label, source] of [
      ['联网搜索', '云端搜索'],
      ['网页读取', '云端网页读取'],
    ] as const) {
      const item = rows.find((tr) => tr.querySelector('td')?.textContent === label)
      expect(item?.getAttribute('data-tip')).toBe(source)
      expect([...item!.querySelectorAll('td')].map((td) => td.textContent)).toEqual([
        label,
        'N/A',
        '1 次',
        'N/A',
        'N/A',
        '0.0022 积分',
        '已完成',
      ])
    }
  })

  /**
   * 原始失败形状：结果列宽 9 个字符并省略，样式注释称全文保留在 title 中，而单元格上没有 title，
   * 报错只能看到「HTTP 403…」。
   */
  test('结果列的悬停提示为全文', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const failed = {
      ...run('rn_denied', 0, 'USD'),
      status: 'failed',
      stopReason: 'provider_error',
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) return { runs: [failed], childRuns: [] }
      if (path.endsWith('/requests')) {
        return {
          requests: [
            {
              id: 'pr_denied',
              turnIndex: 0,
              retryIndex: 0,
              status: 'rejected',
              finishReason: '',
              errorCode: 'auth_failed',
              errorMessage: 'HTTP 403 禁止访问：API Key 所属分组已删除',
              diagnostic: { retry: { decision: 'not_retryable' } },
              providerInputTokens: null,
              providerOutputTokens: null,
              providerCachedTokens: null,
              providerCacheWriteTokens: null,
            },
          ],
        }
      }
      if (path.endsWith('/usage')) return { totals: { entries: 0, cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 1,
      () => `清单中有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    host.querySelector('.run-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelector('.run-req-out') !== null,
      () => host.textContent ?? '',
    )
    const cell = host.querySelector('.run-req-out')!
    const full = 'HTTP 403 禁止访问：API Key 所属分组已删除，未重发'
    expect(cell.textContent).toBe(full)
    expect(cell.getAttribute('data-tip')).toBe(full)
  })

  /**
   * 原始失败形状：接口回报的 token 全为 0，同一行的四列显示 0，金额列显示 N/A；
   * 被拒绝后重发的请求，被拒绝的那一行没有用量，金额列却显示重发取得的金额。
   */
  test('接口回报的用量全为 0 时金额显示 0，没有回报的行显示 N/A，重发的金额只在重发行', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const zero = {
      ...run('rn_zero', 0.02, 'USD'),
      usage: {
        cost: 0.02,
        currency: 'USD',
        turns: [
          { turnIndex: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, costUsd: 0 },
          { turnIndex: 1, input: 3000, output: 200, cached: 0, cacheWrite: 0, costUsd: 0.02 },
        ],
      },
    }
    const request = (turnIndex: number, tokens: number | null, retryIndex = 0) => ({
      id: `pr_${turnIndex}_${retryIndex}`,
      turnIndex,
      retryIndex,
      status: tokens === null ? 'uncertain' : 'received',
      finishReason: tokens === null ? '' : 'tool_use',
      errorCode: null,
      errorMessage: null,
      diagnostic: null,
      providerInputTokens: tokens,
      providerOutputTokens: tokens,
      providerCachedTokens: tokens,
      providerCacheWriteTokens: tokens,
    })
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) return { runs: [zero], childRuns: [] }
      if (path.endsWith('/requests')) {
        return {
          requests: [request(0, 0), request(1, null), request(1, 3000, 1), request(2, null)],
        }
      }
      if (path.endsWith('/usage')) return { totals: { entries: 0, cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 1,
      () => `清单中有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    host.querySelector('.run-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelectorAll('.run-req tbody tr').length === 4,
      () => host.textContent ?? '',
    )
    const rows = [...host.querySelectorAll('.run-req tbody tr')].map((tr) =>
      [...tr.querySelectorAll('td')].map((td) => td.textContent),
    )
    expect(rows[0]).toEqual(['1', '0', '0', '0', '0', '$0.00', '调用工具'])
    expect(rows[1]).toEqual(['2', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', '结果不明'])
    expect(rows[2]).toEqual(['2.2', '6,000', '3,000', '3,000', '3,000', '$0.02', '调用工具'])
    expect(rows[3]).toEqual(['3', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', '结果不明'])
  })

  /** 原始失败形状：模型按约定停下等待用户确认，运行页却以红色标为「模型执行出错，多次重复」。 */
  test('等待用户回复的轮次不标红，连续无进展的轮次标红', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path.endsWith('/runs')) {
        return {
          runs: [
            { ...run('rn_wait', 1, 'USD'), stopReason: 'awaiting_user' },
            { ...run('rn_loop', 1, 'USD'), status: 'failed', stopReason: 'no_progress' },
          ],
        }
      }
      if (path.endsWith('/usage')) return { totals: { entries: 0, cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-mark').length === 2,
      () => `清单中有 ${host.querySelectorAll('.run-mark').length} 个标记`,
    )
    const marks = [...host.querySelectorAll('.run-mark')].map((el) => [
      el.textContent,
      el.classList.contains('bad'),
    ])
    expect(marks.sort()).toEqual([
      ['模型执行出错，多次重复，已暂停', true],
      ['等待用户回复', false],
    ])
  })

  /**
   * 原始失败形状：轮次行与生成行的悬停提示显示型号 id（云端型号的 id 含上游渠道的标识），
   * 而输入框的模型选择显示后台填写的名称。两处按「接口 × 型号」取模型目录中的同一名称；目录中没有时为型号 id。
   */
  test('轮次行的模型与生成行的悬停提示显示模型目录中的名称', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const cloud = {
      ...run('rn_cloud', 1, 'USD'),
      provider: 'qywork',
      model: 'chat-x1',
      usage: {
        cost: 1,
        currency: 'USD',
        turns: [],
        media: [
          {
            kind: 'qywork_videos',
            provider: 'qywork',
            model: 'vid-x1',
            output: 'video',
            quantity: 5,
            cost: 2,
            currency: 'USD',
            at: 1_700_000_001_000,
          },
        ],
      },
    }
    const own = { ...run('rn_own', 1, 'USD'), provider: 'relay', model: 'own-model' }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (path === '/api/models') {
        return {
          providers: [{ name: 'qywork', models: [{ id: 'chat-x1', label: '云端对话' }] }],
          media: [{ provider: 'qywork', id: 'vid-x1', output: 'video', label: '云端视频' }],
          active: null,
          library: [],
          mediaLibrary: [],
        }
      }
      if (path.endsWith('/runs')) return { runs: [own, cloud], childRuns: [] }
      if (path.endsWith('/requests')) return { requests: [] }
      if (path.endsWith('/usage')) return { totals: { entries: 0, cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    await store.reloadModelCatalog()
    store.setState({ activeConversation: 'cv_parent', connection: 'ready' })

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    await waitFor(
      () => host.querySelectorAll('.run-row').length === 2,
      () => `清单中有 ${host.querySelectorAll('.run-row').length} 行`,
    )
    const models = [...host.querySelectorAll('.run-model')].map((el) => el.textContent)
    expect(models.sort()).toEqual(['own-model', '云端对话'])
    const row = [...host.querySelectorAll<HTMLButtonElement>('.run-row')].find(
      (el) => el.querySelector('.run-model')?.textContent === '云端对话',
    )!
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () => host.querySelectorAll('.run-req tbody tr').length === 1,
      () => `逐请求表有 ${host.querySelectorAll('.run-req tbody tr').length} 行`,
    )
    expect(host.querySelector('.run-req tbody tr')?.getAttribute('data-tip')).toBe('云端视频')
    expect(host.textContent).not.toContain('chat-x1')
  })

  /**
   * 原始失败形状：运行中每次刷新，展开的轮次明细与分组条目先消失再出现，新请求到达后摘要文字留空至条目读取完成，
   * 面板闪烁。读取期间必须保持原有内容，新请求的条目取得后在同一次更新中换为新内容。
   */
  test('刷新期间保持原有内容，展开的轮次与分组不收起', async () => {
    const store = await import('../lib/store/index.ts')
    const originalApi = store.client.api
    const { emptyBreakdown } = await import('@qywork/core')
    const request = (n: number, status: string) => ({
      id: `pr_${n}`,
      runId: 'rn_live',
      turnIndex: n,
      retryIndex: 0,
      status,
      createdAt: 1_700_000_000_000 + n,
      breakdown: { ...emptyBreakdown(), historyMessages: 1_000 * (n + 1), systemTools: 500 },
      estimated: false,
      compactAt: 160_000,
      cacheMiss: null,
    })
    let requests = [request(0, 'received'), request(1, 'received')]
    let toolMs: number | null = null
    let counts = 0
    /** 为真时请求停在未返回的状态，直到 `release` 放行路径匹配的部分。 */
    let hold = false
    const held: { path: string; go: () => void }[] = []
    const release = async (match: (path: string) => boolean) => {
      for (const h of held.filter((x) => match(x.path))) {
        held.splice(held.indexOf(h), 1)
        h.go()
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (
      path: string,
    ) => {
      if (hold) await new Promise<void>((go) => held.push({ path, go }))
      if (path.endsWith('/cv_live/runs')) {
        const live = { ...run('rn_live', 1, 'USD'), status: 'running', finishedAt: null }
        return { runs: [live], childRuns: [] }
      }
      if (path.endsWith('/usage')) return { totals: { entries: 0, cost: {} }, entries: [] }
      if (path.startsWith('/api/usage')) return { totals: { cost: {} } }
      if (path.startsWith('/api/runs/')) {
        const turn = (q: { turnIndex: number }) => ({
          ...q,
          finishReason: 'tool_use',
          errorCode: null,
          errorMessage: null,
          diagnostic: null,
          providerInputTokens: 10,
          providerOutputTokens: 1,
          providerCachedTokens: 0,
          providerCacheWriteTokens: 0,
        })
        return { requests: requests.map(turn) }
      }
      if (path.includes('/cv_live/requests')) {
        counts++
        const after = /after=pr_(\d+)/.exec(path)
        const list = after ? requests.slice(Number(after[1]) + 1) : requests
        const tools =
          toolMs === null ? [] : [{ toolName: 'video_read', calls: 1, durationMs: toolMs }]
        return { requests: list, compactions: [], tools, compactionMs: 0 }
      }
      if (path.includes('/cv_live/request-details'))
        return {
          details:
            toolMs === null
              ? []
              : [
                  {
                    id: 'pr_2',
                    sentAt: 0,
                    headersAt: 1000,
                    waitingSince: null,
                    firstContentAt: 2000,
                    completedAt: 3000,
                    toolMs,
                    contentWaitMs: 0,
                    toolArgumentMs: 0,
                  },
                ],
        }
      const item = /\/api\/requests\/([^/]+)\/items$/.exec(path)
      if (item) {
        return {
          requestId: item[1],
          breakdown: emptyBreakdown(),
          estimated: false,
          boundaryKnown: true,
          items: [{ id: 'it_grep', group: 'systemTools', label: 'grep', tokens: 500 }],
          diff: null,
          userMessage: `用户消息 ${item[1]}`,
          entered: null,
          reply: null,
        }
      }
      return {}
    }
    restoreApi = () => {
      ;(store.client as unknown as { api: unknown }).api = originalApi
    }
    store.setState({
      activeConversation: 'cv_live',
      connection: 'ready',
      lastRunId: null,
      busyConversations: ['cv_live'],
    })
    store.openView('cv_live')
    let seq = 0
    const emit = (event: object, at = Date.now()) =>
      store.applyEvent({
        seq: ++seq,
        at,
        conversationId: 'cv_live',
        event: { runId: 'rn_live', at, ...event },
      } as never)

    const { render } = await import('solid-js/web')
    const { default: RunDetails } = await import('./RunDetails.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <RunDetails />, host as unknown as HTMLElement)

    const brief = () => host.querySelector('.run-brief-text')?.textContent ?? ''
    const ledgerRows = () => host.querySelectorAll('.run-req tbody tr').length
    const groupItems = () => host.querySelectorAll('.run-item').length
    await waitFor(
      () => brief() === '用户消息 pr_1',
      () => `用户消息为 ${brief()}`,
    )
    host.querySelector<HTMLButtonElement>('.run-row')!.click()
    await waitFor(
      () => ledgerRows() === 2,
      () => `逐请求表有 ${ledgerRows()} 行`,
    )
    host.querySelector<HTMLButtonElement>('.run-group:not([disabled])')!.click()
    await waitFor(
      () => groupItems() === 1,
      () => `展开的条目有 ${groupItems()} 条`,
    )

    hold = true
    requests = [...requests, request(2, 'in_flight')]
    // 尚未产生任何步骤或用量，展开中的请求表与趋势图也必须同步。
    emit({ type: 'run.request', requestId: 'pr_2', phase: 'sent', attempt: 0, max: 5 })
    await waitFor(
      () => held.some((h) => h.path.includes('/cv_live/requests')),
      () => held.map((h) => h.path).join(', '),
    )
    // 刷新已发出、尚未返回。
    expect([brief(), ledgerRows(), groupItems()]).toEqual(['用户消息 pr_1', 2, 1])

    // 序列已返回，新请求的条目尚未返回：仍显示上一次请求。
    await release((path) => path.includes('/cv_live/'))
    await waitFor(
      () => held.some((h) => h.path.endsWith('/pr_2/items')),
      () => held.map((h) => h.path).join(', '),
    )
    expect(host.querySelector('.run-brief-head b')?.textContent).toBe('第 2 次请求')
    expect([brief(), ledgerRows(), groupItems()]).toEqual(['用户消息 pr_1', 2, 1])

    hold = false
    await release(() => true)
    await waitFor(
      () => brief() === '用户消息 pr_2' && ledgerRows() === 3,
      () => `用户消息为 ${brief()}，逐请求表有 ${ledgerRows()} 行`,
    )
    expect(host.querySelector('.run-brief-head b')?.textContent).toBe('第 3 次请求')
    expect(groupItems()).toBe(1)

    requests[2] = request(2, 'received')
    const call = { stepId: 'st_read', batchId: 'pr_2', waveIndex: 0, toolName: 'video_read' }
    toolMs = 0
    emit({ type: 'tool.started', ...call }, Date.now() - 12000)
    const elapsed = () => host.querySelectorAll('.run-a-time .run-legend-value')[4]?.textContent
    await waitFor(
      () => host.querySelector('.run-tool-time')?.textContent === '0s',
      () => host.textContent ?? '',
    )
    expect(elapsed()).toMatch(/^1[23]s$/)
    toolMs = 13000
    emit({
      type: 'tool.finished',
      ...call,
      durationMs: toolMs,
      status: 'success',
      outcome: { status: 'success', message: '4 帧画面' },
    })
    // 工具终态已到、下一份账本尚未返回时，实时耗时不能先退回 0。
    expect(elapsed()).toBe('13s')
    await waitFor(
      () => host.querySelector('.run-tool-time')?.textContent === '13s',
      () => host.textContent ?? '',
    )
    expect(elapsed()).toBe('13s')
    expect(host.querySelector('.run-a-time .run-donut-big')?.textContent).toBe('16s')
    requests.push(request(3, 'in_flight'))
    emit({ type: 'run.request', requestId: 'pr_3', phase: 'sent', attempt: 0, max: 5 })
    await waitFor(
      () => ledgerRows() === 4 && brief() === '用户消息 pr_3',
      () => host.textContent ?? '',
    )
    const reads = counts
    for (let i = 0; i < 10; i++) emit({ type: 'tool.generating' })
    requests[3] = request(3, 'rejected')
    emit({ type: 'run.retrying', requestId: 'pr_3', attempt: 1, max: 5, backoffMs: 60000 })
    await waitFor(
      () => counts > reads,
      () => host.textContent ?? '',
    )
    expect(counts).toBe(reads + 1)
    expect(groupItems()).toBe(1)
  })
})
