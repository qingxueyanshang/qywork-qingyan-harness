/**
 * 覆盖范围：`history.ts` 的 `read_history`（子 agent 按 id 或名称解析的部分同时覆盖 `subagent.ts` 的 `resolveSubagentRef`）。
 *
 * 本工具与压缩配合：被折叠的原文始终保存在账本中，本工具负责把它交还给模型。
 * 因此本文件锁定三项行为：取回的是逐字原文；端口未接入时如实报告，而不是报告未找到；
 * 读取量受本次决策的投递额度约束，超出额度的部分存入正文库，由 `read_resource` 续读。
 */

import { describe, expect, test } from 'bun:test'
import {
  batchRemaining,
  DelegatePort,
  openBatchBudget,
  outcomeTokens,
  Ports,
  provide,
  type SinkPort,
  type ToolContext,
  toolResultContent,
} from '@qywork/agent'
import { DEFAULT_DENSITY, estimateText, textFeatures } from '@qywork/ai'
import { HistoryPort, type HistoryStep } from './history/port.ts'
import { readHistoryTool } from './history.ts'
import { MIN_DELIVERY_BYTES } from './sink.ts'

const LONG = '甲'.repeat(60_000)
const DECLARED_MARKER = '[[cloud:pkg/SKILL.md#sha256:51be]]'
const DECLARED_BODY = '技能主文档的正文。'.repeat(2000)

function memHistory(): HistoryPort {
  const messages: Record<string, { role: 'user' | 'assistant'; content: string }> = {
    ms_1: { role: 'user', content: '把签名算法定为 RS256，不要用 HS256' },
    ms_big: { role: 'assistant', content: LONG },
  }
  const steps: Record<string, HistoryStep> = {
    'rn_1:7': {
      tool: 'read_file',
      status: 'success',
      args: '{"path":"a.ts"}',
      outcome: '{"ok":1}',
    },
    'rn_1:9': {
      tool: 'read_file',
      status: 'success',
      args: '{"path":"shot.png"}',
      outcome: '{"status":"success","message":"读取 shot.png（图片）"}',
      images: [{ data: 'QUJD', mime: 'image/png' }],
    },
    'rn_1:11': {
      tool: 'read_skill',
      status: 'success',
      args: '{"name":"pkg"}',
      outcome: '{"status":"success","message":"读取 SKILL.md","data":{"path":"SKILL.md"}}',
      texts: [{ type: 'text', text: DECLARED_MARKER, features: textFeatures(DECLARED_BODY) }],
    },
  }
  const child: HistoryPort = {
    message: (id) => (id === 'ms_c' ? { role: 'assistant', content: '子 agent 的产出' } : null),
    step: () => null,
    search: (query) =>
      '子 agent 的产出'.includes(query)
        ? [{ id: 'ms_c', kind: 'message' as const, line: '子 agent 的产出' }]
        : [],
    forSubagent: () => null,
  }
  return {
    forSubagent: (id) => (id === 'cv_child' ? child : null),
    message: (id) => messages[id] ?? null,
    step: (id) => steps[id] ?? null,
    search: (query, limit) => {
      const out: { id: string; kind: 'message' | 'step'; line: string }[] = []
      for (const [id, m] of Object.entries(messages)) {
        if (out.length >= limit) break
        if (m.content.includes(query)) out.push({ id, kind: 'message', line: m.content })
      }
      for (const [id, s] of Object.entries(steps)) {
        if (out.length >= limit) break
        if (`${s.tool} ${s.args}`.includes(query)) out.push({ id, kind: 'step', line: s.args })
      }
      return out
    },
  }
}

function ctx(history: HistoryPort | undefined, delegate?: DelegatePort): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: null,
    port: new Ports([
      ...(history ? [provide(HistoryPort, history)] : []),
      ...(delegate ? [provide(DelegatePort, delegate)] : []),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

const run = (args: Record<string, unknown>) => readHistoryTool.fn(args, ctx(memHistory()))

describe('读取子 agent 的历史', () => {
  test('提供 subagent 时读取该子 agent 的会话', async () => {
    const r = await run({ subagent: 'cv_child', message_id: 'ms_c' })
    expect(r.status).toBe('success')
    expect((r.data as { content: string }).content).toBe('子 agent 的产出')
    const hits = await run({ subagent: 'cv_child', query: '产出' })
    expect((hits.data as { hits: string[] }).hits[0]).toContain('ms_c')
  })

  test('不属于本会话的子 agent id 被拒绝', async () => {
    const r = await run({ subagent: 'cv_other', message_id: 'ms_c' })
    expect(r.status).toBe('failure')
    expect(r.message).toContain('没有子 agent cv_other')
  })

  test('有派发通道时按名称读取；未找到时列出本会话的子 agent；只填 subagent 时提示用 query', async () => {
    const delegate = {
      subagents: async () => [
        {
          id: 'cv_child',
          kind: 'temp' as const,
          name: '审读',
          provider: 'fake',
          model: 'm',
          status: 'idle' as const,
          resumable: true,
        },
      ],
    } as unknown as DelegatePort
    const withDelegate = ctx(memHistory(), delegate)
    const named = await readHistoryTool.fn({ subagent: '审读', message_id: 'ms_c' }, withDelegate)
    expect((named.data as { content: string }).content).toBe('子 agent 的产出')
    const typo = await readHistoryTool.fn({ subagent: 'cv_chlid', query: '产出' }, withDelegate)
    expect(typo).toMatchObject({
      status: 'failure',
      errorKind: 'not_found',
      message: '本会话中没有子 agent cv_chlid。本会话的子 agent：审读（cv_child，空闲）',
    })
    const bare = await readHistoryTool.fn({ subagent: '审读' }, withDelegate)
    expect(bare.message).toBe(
      '需提供 message_id、step_id、query 之一；读取子 agent 的历史同样需要其中一项，id 未知时用 query 检索',
    )
  })
})

describe('前置校验', () => {
  test('端口未接入时如实报告，不误报为未找到', async () => {
    // 显式构造未接入端口的 ctx：默认参数遇到 undefined 时会取默认值，无法覆盖该路径。
    const r = await readHistoryTool.fn({ message_id: 'ms_1' }, ctx(undefined))
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('history_unavailable')
  })

  test('未提供任何检索参数时报错', async () => {
    const r = await run({})
    expect(r.status).toBe('failure')
  })

  test('未知 id 报 not_found', async () => {
    expect((await run({ message_id: 'ms_nope' })).errorKind).toBe('not_found')
    expect((await run({ step_id: 'rn_1:999' })).errorKind).toBe('not_found')
  })

  test('step id 不是复合形式时不做推测', async () => {
    expect((await run({ step_id: '7' })).errorKind).toBe('not_found')
  })
})

describe('取回原文', () => {
  test('消息逐字取回', async () => {
    const r = await run({ message_id: 'ms_1' })
    expect(r.status).toBe('success')
    expect((r.data as { content: string }).content).toBe('把签名算法定为 RS256，不要用 HS256')
  })

  test('收纳后的信封给出 step_id，用它取回完整记录', async () => {
    const r = await run({ step_id: 'rn_1:7' })
    expect(r.status).toBe('success')
    expect((r.data as { args: string }).args).toBe('{"path":"a.ts"}')
  })

  test('未知 step_id 报 not_found', async () => {
    expect((await run({ step_id: 'rn_1:nope' })).errorKind).toBe('not_found')
  })

  /** 被 `images_omitted` 信封替换的图片，按记录 id 取回的是读取时保存的同一份字节。 */
  test('带图片的执行记录把图片作为图像块返回，outcome 文本中不含字节', async () => {
    const r = await run({ step_id: 'rn_1:9' })
    expect(r.status).toBe('success')
    expect(r.noEffect).toBe(true)
    const d = r.data as { outcome: string; images: { data: string; mime: string }[] }
    expect(d.images).toEqual([{ data: 'QUJD', mime: 'image/png' }])
    expect(d.outcome).not.toContain('QUJD')
    expect(r.message).toContain('含图片')
  })

  /**
   * 附带文本块随取回结果原样交付：仍是信封之后的独立文本块，额度按声明的大小扣除，
   * 与原结果进入请求时的估算相同。
   */
  test('带附带文本块的执行记录：文本块独立交付并带声明的特征计数，额度按声明的大小扣除', async () => {
    const c = ctx(memHistory())
    openBatchBudget(c.state, 1_000_000, 25_000)
    const before = batchRemaining(c)
    const r = await readHistoryTool.fn({ step_id: 'rn_1:11' }, c)
    expect(r.status).toBe('success')
    const blocks = toolResultContent('{}', r.data)
    expect(Array.isArray(blocks) && blocks[1]).toEqual({
      type: 'text',
      text: DECLARED_MARKER,
      features: textFeatures(DECLARED_BODY),
    })
    expect((r.data as { outcome: string }).outcome).not.toContain(DECLARED_MARKER)
    expect(before - batchRemaining(c)).toBe(outcomeTokens(r, DEFAULT_DENSITY))
    expect(outcomeTokens(r, DEFAULT_DENSITY)).toBeGreaterThan(
      estimateText(DECLARED_BODY, DEFAULT_DENSITY),
    )
  })

  test('执行记录返回参数与结果', async () => {
    const r = await run({ step_id: 'rn_1:7' })
    expect(r.status).toBe('success')
    const d = r.data as { tool: string; args: string; outcome: string }
    expect(d.tool).toBe('read_file')
    expect(d.args).toBe('{"path":"a.ts"}')
    expect(d.outcome).toBe('{"ok":1}')
  })
})

describe('搜索', () => {
  test('命中行带有定位符，模型据此取回全文', async () => {
    const r = await run({ query: 'RS256' })
    expect(r.status).toBe('success')
    const hits = (r.data as { hits: string[] }).hits
    expect(hits).toHaveLength(1)
    expect(hits[0]).toContain('[message:ms_1]')
  })

  test('长回执的摘录围绕命中而不是信封开头，原地址不变', async () => {
    const history = memHistory()
    const query = 'Receipt-417'
    history.search = () => [
      {
        id: 'rn_1:7',
        kind: 'step',
        line: `${'无关前缀'.repeat(300)}receipt-417 已完成并写入清单${'无关后缀'.repeat(200)}`,
      },
    ]
    const r = await readHistoryTool.fn({ query }, ctx(history))
    const hits = r.data?.hits as string[]
    expect(hits).toHaveLength(1)
    expect(hits[0]).toContain('[action:rn_1:7] …')
    expect(hits[0]).toContain('receipt-417 已完成并写入清单')
    expect(hits[0]!.length).toBeLessThan(225)
    expect(history.step('rn_1:7')?.args).toBe('{"path":"a.ts"}')
  })

  test('未命中不视为失败', async () => {
    const r = await run({ query: '这段话不存在' })
    expect(r.status).toBe('success')
    expect((r.data as { hits: string[] }).hits).toHaveLength(0)
  })
})

describe('投递额度', () => {
  function fakeSink(): SinkPort & { landed: Uint8Array[] } {
    const landed: Uint8Array[] = []
    return {
      landed,
      land(input) {
        landed.push(input.body)
        return { resourceId: `rs_${landed.length}`, contentHash: 'sha:x' }
      },
      read: () => null,
      stat: () => null,
    }
  }
  const budgeted = (room: number) => {
    const sink = fakeSink()
    const c = { ...ctx(memHistory()), sink }
    openBatchBudget(c.state, room, 25_000)
    return { c, sink }
  }
  const contentOf = (r: { data?: Record<string, unknown> }) =>
    (r.data as { content: string }).content

  /**
   * 历史条目没有范围参数：超出额度时只返回提示，原文将无法完整读取。
   * 因此投递头部，完整原文保存一次，说明中给出 `read_resource` 的续读位置。
   */
  test('无法容纳时投递头部，完整原文存入正文库，给出续读位置', async () => {
    const { c, sink } = budgeted(5000)
    const r = await readHistoryTool.fn({ message_id: 'ms_big' }, c)
    expect(r.status).toBe('success')
    const head = contentOf(r)
    expect(LONG.startsWith(head)).toBe(true)
    expect(head.length).toBeLessThan(LONG.length)
    expect(new TextDecoder().decode(sink.landed[0]!)).toBe(LONG)
    expect(r.message).toContain('read_resource')
    expect(r.message).toContain(`offset=${new TextEncoder().encode(head).byteLength}`)
    expect(batchRemaining(c)).toBeLessThan(500)
  })

  test('额度按决策累计：同一决策中已读取的量从余额中扣除', async () => {
    const fresh = budgeted(5000)
    const alone = contentOf(await readHistoryTool.fn({ message_id: 'ms_big' }, fresh.c))

    const { c } = budgeted(5000)
    expect((await readHistoryTool.fn({ message_id: 'ms_1' }, c)).status).toBe('success')
    const after = contentOf(await readHistoryTool.fn({ message_id: 'ms_big' }, c))
    expect(after.length).toBeLessThan(alone.length)
  })

  /** 报告失败的回合不产出正文，模型会原样重试；余量为 0 时仍投递最小的一份，完整原文同样可续读。 */
  test('余额为 0 时仍投递最小的一份头部，完整原文存入正文库', async () => {
    const { c, sink } = budgeted(0)
    const r = await readHistoryTool.fn({ message_id: 'ms_big' }, c)
    expect(r.status).toBe('success')
    const head = contentOf(r)
    expect(head.length).toBeGreaterThan(0)
    expect(new TextEncoder().encode(head).byteLength).toBeLessThanOrEqual(MIN_DELIVERY_BYTES)
    expect(LONG.startsWith(head)).toBe(true)
    expect(new TextDecoder().decode(sink.landed[0]!)).toBe(LONG)
  })
})
