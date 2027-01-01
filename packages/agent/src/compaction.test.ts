/**
 * 覆盖范围：`compaction.ts` 全部：单元键与边界、收纳段、摘要段的预算与检查、
 * 事实包、投影；`loop/summary-trace.ts` 中一次压缩多次摘要请求的编号。与主循环的集成（发送前检查 → 压缩 → 重新装配）见 `loop/compact.test.ts`。
 */

import { describe, expect, test } from 'bun:test'
import type { WireMessage } from '@qywork/ai'
import {
  buildAdapter,
  DEFAULT_DENSITY,
  estimateMessages,
  estimateText,
  ProviderError,
} from '@qywork/ai'
import type { CompactionManifest, MessageId } from '@qywork/core'
import {
  type CompactionAction,
  type CompactionInput,
  compact,
  condenseCutOf,
  condenseMessage,
  cutKey,
  projectManifest,
  stepStamp,
  summaryCutOf,
  summaryHeadroom,
  toolEvidence,
  unitKey,
} from './compaction.ts'
import { createSummaryTrace } from './loop/summary-trace.ts'

const msg = (i: number, role: 'user' | 'assistant', content: string) => ({
  id: `ms_${String(i).padStart(3, '0')}` as MessageId,
  role,
  content,
})

const longHistory = [
  msg(1, 'user', '把认证模块重构成 JWT，注意不要动 legacy/ 目录'),
  msg(2, 'assistant', '好的，我先看一下现有实现'),
  msg(3, 'user', '另外数据库迁移必须可回滚'),
  msg(4, 'assistant', '已完成 auth/token.ts 的改写'),
]

const actions: CompactionAction[] = [
  {
    stepId: 'rn_1:1',
    tool: 'read_file',
    status: 'success',
    actionKind: 'read',
    category: 'files',
    target: 'src/auth/token.ts',
    summary: '读取 120 行',
  },
  {
    stepId: 'rn_1:2',
    tool: 'edit_file',
    status: 'success',
    actionKind: 'edit',
    category: 'files',
    target: 'src/auth/token.ts',
    summary: '替换 3 处',
  },
  {
    stepId: 'rn_1:3',
    tool: 'run_command',
    status: 'failure',
    actionKind: 'run',
    category: 'code',
    target: 'npm test -- --reporter=verbose src/**/*.test.ts',
    summary: '2 个用例失败',
    errorCode: 'exit_1',
  },
]

/** 折叠线默认位于最后一条消息，预算充足；各测试按需覆盖。 */
function input(over: Partial<CompactionInput> = {}): CompactionInput {
  return {
    messages: longHistory,
    actions,
    previous: null,
    fold: { messageId: 'ms_004' as MessageId },
    condenseOnly: false,
    density: DEFAULT_DENSITY,
    projectionBudget: 20_000,
    typicalSummaryTokens: null,
    condensedRegionTokens: 5_000,
    foldedMessageCount: 4,
    todos: null,
    ...over,
  }
}

const ok = async () => '模型写的摘要'

describe('单元键与边界', () => {
  test('消息本体排在它的执行记录之前', () => {
    const body = unitKey({ role: 'user', content: 'x', _messageId: 'ms_002' })!
    const record = unitKey({
      role: 'tool',
      content: 'x',
      _messageId: 'ms_002',
      _step: stepStamp('rn_a', 3),
    })!
    expect(body < record).toBe(true)
  })

  test('跨消息按消息 id 排序，step 戳不参与比较', () => {
    const early = unitKey({
      role: 'tool',
      content: 'x',
      _messageId: 'ms_002',
      _step: stepStamp('rn_z', 999),
    })!
    const late = unitKey({ role: 'user', content: 'x', _messageId: 'ms_003' })!
    expect(early < late).toBe(true)
  })

  test('同一 run 内 seq 按数值排序，定宽补零使 10 排在 2 之后', () => {
    expect(stepStamp('rn_a', 2) < stepStamp('rn_a', 10)).toBe(true)
  })

  test('无 _messageId 的消息不参与折叠', () => {
    expect(unitKey({ role: 'assistant', content: '投影摘要' })).toBeNull()
  })

  test('缺少 condensedThrough 的 manifest：收纳线与摘要线重合', () => {
    const m: CompactionManifest = {
      revision: 1,
      summaries: [{ text: 's', through: { messageId: 'ms_004' as MessageId } }],
      compactedMessageCount: 4,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    }
    expect(cutKey(condenseCutOf(m)!)).toBe(cutKey(summaryCutOf(m)!))
  })
})

describe('收纳段：只保留信封，保留部分逐字不变', () => {
  const toolMsg: WireMessage = {
    role: 'tool',
    toolCallId: 'c1',
    content: JSON.stringify({
      call_id: 'c1',
      tool: 'run_command',
      status: 'success',
      executed: true,
      summary: '执行完毕',
      resources: ['rs_abc'],
      result: { stdout: 'x'.repeat(8000) },
    }),
  }

  test('工具结果移除正文，保留信封与落盘定位符', () => {
    const out = condenseMessage(toolMsg)
    const env = JSON.parse(out.content as string)
    expect(env.result).toBeUndefined()
    expect(env.result_omitted).toBe(true)
    // 图像省略标记只用于实际丢弃了图像块的收纳，纯文本收纳不带该标记。
    expect(env.images_omitted).toBeUndefined()
    expect(env.summary).toBe('执行完毕')
    expect(env.resources).toEqual(['rs_abc'])
    expect((out.content as string).length).toBeLessThan((toolMsg.content as string).length / 10)
  })

  test('正文型调用参数折叠为摘录与标记', () => {
    const out = condenseMessage({
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c1', name: 'write_file', arguments: { path: 'a.ts', content: 'z'.repeat(5000) } },
      ],
    })
    const args = out.toolCalls![0]!.arguments as { path: string; content: string }
    expect(args.path).toBe('a.ts')
    expect(args.content).toContain('已折叠')
    expect(args.content.length).toBeLessThan(400)
  })

  /** 嵌套在对象与数组中的长字符串同样折叠，结构保留，同一输入两次折叠逐字相同。 */
  test('嵌套参数中的长字符串同样折叠，结构不变且投影稳定', () => {
    const message = {
      role: 'assistant' as const,
      content: '',
      toolCalls: [
        {
          id: 'c1',
          name: 'write_files',
          arguments: {
            files: [
              { path: 'a.ts', content: 'z'.repeat(100_000) },
              { path: 'b.ts', content: '短' },
            ],
            meta: { note: 'y'.repeat(2000), count: 2 },
          },
        },
      ],
    }
    const out = condenseMessage(message)
    const args = out.toolCalls![0]!.arguments as {
      files: { path: string; content: string }[]
      meta: { note: string; count: number }
    }
    expect(args.files[0]!.path).toBe('a.ts')
    expect(args.files[0]!.content).toContain('已折叠')
    expect(args.files[1]!.content).toBe('短')
    expect(args.meta.count).toBe(2)
    expect(JSON.stringify(args).length).toBeLessThan(2000)
    expect(condenseMessage(message)).toEqual(out)
  })

  test('按整次调用折叠大数组与画布操作，但保留全部路径且再次投影不变', () => {
    const path = `${'dir/'.repeat(150)}board.canvas.json`
    const m: WireMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'a',
          name: 'edit_canvas',
          arguments: {
            path,
            ops_json: JSON.stringify(
              Array.from({ length: 1000 }, (_, i) => ({
                op: 'add_file',
                path: `docs/${i}.md`,
                content: 'x'.repeat(500),
              })),
            ),
            rows: Array.from({ length: 4000 }, () => 'abc'),
          },
        },
      ],
    }
    const out = condenseMessage(m)
    expect(condenseMessage(out)).toEqual(out)
    const args = out.toolCalls![0]!.arguments
    expect(args.path).toBe(path)
    expect(JSON.parse(String(args.ops_json)).paths).toHaveLength(1000)
    expect(args.rows).toEqual({ foldedItems: 4000 })
    expect(JSON.stringify(out).length).toBeLessThan(JSON.stringify(m).length / 10)
  })

  test('命令尾部与正文开头截断到同一符号中间时，摘要只包含完整字符', async () => {
    const tail = '验'.repeat(134)
    const data = { exitCode: 0, stdout: `检查结果🔄${tail}` }
    const evidence = toolEvidence('run_command', data)!
    const head = '文'.repeat(319)
    const content = `${head}🔄继续`
    let prompt = ''
    const result = await compact(
      input({ actions: [{ ...actions[2]!, summary: content, evidence }] }),
      async (text) => {
        prompt = text
        return '继续检查。'
      },
    )
    expect(result.status).toBe('compacted')
    expect(prompt).toContain(`输出摘录：…${tail}`)
    expect(prompt).toContain(`结果=${head}…`)
    expect(new TextDecoder().decode(new TextEncoder().encode(prompt))).toBe(prompt)
    expect(toolEvidence('run_command', { ...data, stdout: data.stdout.slice(0, -1) })).toContain(
      `…🔄${tail.slice(1)}`,
    )
    expect(
      toolEvidence('read_file', { content, startLine: 1, endLine: 2, totalLines: 6, focusLine: 1 }),
    ).toEndWith(`${head}…`)
    const arg = `${'字'.repeat(295)}🔄${tail}`
    const folded = condenseMessage({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c', name: 'edit_file', arguments: { text: arg } }],
    })
    expect(folded.toolCalls![0]!.arguments.text).toStartWith(`${'字'.repeat(295)}…`)
  })

  test('参考文件用途、精确路径、用户来源一同进入实际保留清单与摘要输入', async () => {
    const ref = '只读旧评审稿位于 archive/review-417/format.ts。'
    let prompt = ''
    const r = await compact(
      input({ messages: [msg(1, 'user', '检查。'.repeat(300) + ref)] }),
      async (p) => {
        prompt = p
        return '已检查。'
      },
    )
    if (r.status !== 'compacted') throw new Error(r.status)
    const fact = r.manifest.facts.userConstraints.find((t) => t.includes(ref))!
    expect(fact).toContain('[message:ms_001]')
    expect(prompt.split('实际保留的事实清单：')[1]?.split('执行记录：')[0]).toContain(
      fact.replace('[message:ms_001]', '[来源#1]'),
    )
  })

  test('没有长字符串时原样返回同一个调用', () => {
    const call = { id: 'c1', name: 'x', arguments: { a: { b: ['短'] } } }
    const out = condenseMessage({ role: 'assistant', content: '', toolCalls: [call] })
    expect(out.toolCalls![0]).toBe(call)
  })

  test('思考正文原样保留：缺少时 DeepSeek 兼容端点在下一轮返回 400', () => {
    const out = condenseMessage({
      role: 'assistant',
      content: '',
      reasoningContent: '想了很久',
      responseReasoning: {
        tokens: 0,
        items: [{ type: 'reasoning', encrypted_content: 'cipher' }],
      },
      toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
    })
    expect(out.reasoningContent).toBe('想了很久')
    expect(out.responseReasoning).toEqual({
      tokens: 0,
      items: [{ type: 'reasoning', encrypted_content: 'cipher' }],
    })
  })

  test('用户与助手正文原样保留', () => {
    const m: WireMessage = { role: 'user', content: '别改 legacy/' }
    expect(condenseMessage(m)).toBe(m)
  })

  test('投影幂等：同一条消息收纳两次逐字相等', () => {
    const once = condenseMessage(toolMsg)
    expect(condenseMessage(once).content).toBe(once.content)
  })
})

describe('收纳足够时不调用模型', () => {
  test('condenseOnly：不调用摘要器，只前移收纳线', async () => {
    let calls = 0
    const r = await compact(input({ condenseOnly: true }), async () => {
      calls++
      return '不应被调用'
    })
    expect(calls).toBe(0)
    if (r.status !== 'compacted') throw new Error('应当落库')
    expect(r.summarized).toBe(false)
    expect(r.reasonCode).toBeUndefined()
    expect(r.manifest.condensedThrough).toEqual({ messageId: 'ms_004' as MessageId })
    // 摘要线不变。
    expect(summaryCutOf(r.manifest)).toBeNull()
  })

  test('收纳线已在折叠线上时跳过收纳段，由摘要段推进摘要线', async () => {
    const previous: CompactionManifest = {
      revision: 1,
      summaries: [],
      condensedThrough: { messageId: 'ms_004' as MessageId },
      compactedMessageCount: 0,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    }
    // 收纳线不前移时摘要段仍可推进摘要线，因此本例经由摘要段。
    const r = await compact(input({ previous }), ok)
    expect(r.status).toBe('compacted')
    if (r.status !== 'compacted') return
    expect(r.summarized).toBe(true)
  })
})

describe('摘要段失败不回退收纳段', () => {
  test('摘要器抛出异常：收纳线照常前移，结果带失败码', async () => {
    const r = await compact(input(), async () => {
      throw new Error('上下文超限')
    })
    if (r.status !== 'compacted') throw new Error('收纳应当落库')
    expect(r.summarized).toBe(false)
    expect(r.reasonCode).toBe('summary_error')
    expect(summaryCutOf(r.manifest)).toBeNull()
    expect(r.manifest.condensedThrough).toEqual({ messageId: 'ms_004' as MessageId })
  })

  test('摘要为空（含被截断）同样判定为摘要段失败', async () => {
    const r = await compact(input(), async () => null)
    expect(r.status === 'compacted' && r.reasonCode).toBe('summary_empty')
  })

  test('收纳线也无法前移时才判定为整次失败', async () => {
    const previous: CompactionManifest = {
      revision: 1,
      summaries: [{ text: '旧摘要', through: { messageId: 'ms_001' as MessageId } }],
      condensedThrough: { messageId: 'ms_004' as MessageId },
      compactedMessageCount: 1,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    }
    const r = await compact(input({ previous }), async () => null)
    expect(r.status).toBe('failed')
    expect(r.status === 'failed' && r.reasonCode).toBe('summary_empty')
    // 此次摘要仍只覆盖 ms_004，但更晚的工具正文可以单独收纳。
    const later = { messageId: 'ms_006' as MessageId }
    const partial = await compact(input({ previous, condenseThrough: later }), async () => null)
    expect(partial).toMatchObject({
      status: 'compacted',
      summarized: false,
      reasonCode: 'summary_empty',
      manifest: { summaries: previous.summaries, condensedThrough: later },
    })
  })

  test('没有摘要空间时不发送请求', async () => {
    let calls = 0
    const r = await compact(input({ projectionBudget: 0 }), async () => {
      calls++
      return '摘要'
    })
    expect(calls).toBe(0)
    expect(r.status === 'compacted' && r.reasonCode).toBe('no_headroom')
  })
})

describe('摘要预算与篇幅指引：容量上限取 headroom，历史分位数只作篇幅指引', () => {
  test('有观测时提示词按 min(headroom, p95) 指引篇幅，输出容量上限仍取真实 headroom', async () => {
    const seen: { prompt: string; budget: number }[] = []
    await compact(input({ projectionBudget: 2_000, typicalSummaryTokens: 300 }), async (p, b) => {
      seen.push({ prompt: p, budget: b })
      return '摘要'
    })
    // 300 * 0.6 = 180，向下舍入到 50 的倍数为 150 字；协议输出上限不受较小历史分位数压低。
    expect(seen[0]!.prompt).toContain('篇幅大致不超过 150 字，无需逐字计数')
    expect(seen[0]!.prompt).not.toContain('字以内')
    expect(seen[0]!.budget).toBeGreaterThan(300)
    expect(seen[0]!.budget).toBeLessThan(2_000)
  })

  test('无观测时篇幅指引与容量上限均取 headroom，不使用固定比例', async () => {
    const seen: { prompt: string; budget: number }[] = []
    await compact(input({ projectionBudget: 900, typicalSummaryTokens: null }), async (p, b) => {
      seen.push({ prompt: p, budget: b })
      return '摘要'
    })
    // 事实清单优先占用预算，摘要使用剩余部分，因此摘要预算为正且小于总预算。
    expect(seen[0]!.budget).toBeGreaterThan(0)
    expect(seen[0]!.budget).toBeLessThan(900)
    expect(seen[0]!.prompt).toContain('无需逐字计数')
  })

  test('容量上限随输入的可用空间变化，不由原文长度决定', async () => {
    const seen: number[] = []
    const capture = async (_p: string, b: number) => {
      seen.push(b)
      return '摘要'
    }
    await compact(input({ projectionBudget: 1_000 }), capture)
    await compact(input({ projectionBudget: 50_000 }), capture)
    expect(seen[1]!).toBeGreaterThan(seen[0]!)
  })
})

describe('摘要提示词：时态与待办清单', () => {
  const promptOf = async (over: Partial<CompactionInput>) => {
    let prompt = ''
    await compact(input(over), async (p) => {
      prompt = p
      return '摘要'
    })
    return prompt
  }

  test('当前待办清单随提示词传入，「下一步」由最新要求推出，与待办不一致时以最新要求为准', async () => {
    const prompt = await promptOf({ todos: '1. [已完成] 任务 A\n2. [进行中] 任务 B' })
    expect(prompt).toContain('当前待办清单：\n1. [已完成] 任务 A\n2. [进行中] 任务 B')
    expect(prompt).toContain('## 下一步\n由最新要求推出的下一项可直接执行的动作')
    expect(prompt).toContain('最新要求与待办清单不一致时以最新要求为准')
    expect(prompt).not.toContain('## 未完成的目标')
  })

  test('没有待办清单时写明「无」', async () => {
    expect(await promptOf({ todos: null })).toContain('当前待办清单：无。')
  })

  test('写明摘要的时态与以待办清单为准', async () => {
    const prompt = await promptOf({})
    expect(prompt).toContain('摘要是历史记录，其中的任务状态是这段执行记录结束时的状态')
    expect(prompt).toContain('当前要做的事项以待办清单为准')
  })
})

/**
 * 原始失败形状：摘要提示词要求逐条列出全部用户消息，同一批消息在投影中既由事实清单逐字保存、又由摘要转述，
 * 每个新块还重新列出前面各块已列出的消息。用户消息只保存在事实清单中，摘要只写事实清单不能体现的内容。
 */
describe('用户消息只保存在事实清单中', () => {
  const long = `${'这是一段很长的背景说明，交代需求的来龙去脉。'.repeat(20)}版本号一律写成 v2.0.0-rc.3。`
  const messages = [
    msg(1, 'user', '日期写成月/日/年'),
    msg(2, 'user', long),
    msg(3, 'assistant', '收到'),
    msg(4, 'user', '日期改用 ISO 格式'),
  ]

  test('摘要提示词不要求逐条列出用户消息，第一节只写最新要求与更改后的内容', async () => {
    let prompt = ''
    await compact(input({ messages }), async (p) => {
      prompt = p
      return '摘要'
    })
    expect(prompt).not.toContain('逐条列出')
    expect(prompt).not.toContain('## 用户要求\n')
    expect(prompt).toContain('## 最新要求\n用户最近的要求及其所指对象')
    expect(prompt).toContain('用户更改过的要求只写更改后的内容')
  })

  test('只有在事实清单中被截断的用户消息标注为摘录', async () => {
    let prompt = ''
    const r = await compact(input({ messages }), async (p) => {
      prompt = p
      return '摘要'
    })
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(prompt).toMatch(/\[来源#\d+\] 用户：日期写成月\/日\/年/u)
    expect(prompt).toMatch(/\[来源#\d+\] 用户（事实清单只保存摘录）：这是一段很长的背景说明/u)
    expect(prompt).toMatch(/\[来源#\d+\] 用户：日期改用 ISO 格式/u)
    expect(prompt).toMatch(/\[来源#\d+\] 助手：收到/u)
    // 事实清单中被截断的正是标注的那一条，短消息逐字保存。
    const facts = r.manifest.facts.userConstraints
    expect(facts).toContain('日期写成月/日/年')
    expect(facts).toContain('日期改用 ISO 格式')
    expect(facts.find((f) => f.includes('[message:ms_002]'))).toBeDefined()
    expect(facts.some((f) => f.includes('v2.0.0-rc.3'))).toBe(false)
  })

  test('带附件的用户消息在事实清单中标注附件', async () => {
    const r = await compact(
      input({
        messages: [{ ...msg(1, 'user', '按这张图调整布局'), hasAttachments: true }],
        actions: [],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.userConstraints).toEqual(['按这张图调整布局（含附件）'])
  })

  test('读取进度已列出的路径不重复，其他目录的同名文件与只写文件仍可定位', () => {
    const facts = {
      filesTouched: ['a/format.ts', 'b/format.ts', 'receipts/job.txt'],
      openItems: [],
      userConstraints: [],
      filesRead: [{ path: 'a/format.ts', ranges: [[1, 2] as [number, number]], totalLines: 3 }],
    }
    const text = projectManifest({
      revision: 1,
      summaries: [],
      compactedMessageCount: 1,
      facts,
      createdAt: 0,
    })[1]!.content
    expect(text.split('a/format.ts')).toHaveLength(2)
    expect(text).toContain('a/format.ts：已读第 1–2 行（共 3 行）')
    expect(text).toContain('涉及文件：b/format.ts、receipts/job.txt')
    expect(facts.filesTouched).toHaveLength(3)
  })

  test('投影说明写明用户消息所在位置与更改的优先次序', () => {
    const note = projectManifest({
      revision: 1,
      summaries: [{ text: '摘要', through: { messageId: 'ms_004' as MessageId } }],
      compactedMessageCount: 4,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
      createdAt: 0,
    })[0]!.content
    expect(note).toContain('用户消息保存在其后的事实清单中')
    expect(note).toContain('发生冲突时以较新的用户原文为准')
    expect(note).toContain('先后不明时按地址回查')
    expect(note).not.toContain('逐字引用的用户原话')
  })
})

describe('摘要块：旧块原样保留，新块只覆盖本次折叠的区段', () => {
  const block = (text: string, id: string) => ({
    text,
    through: { messageId: id as MessageId },
  })
  const withBlocks = (summaries: CompactionManifest['summaries']): CompactionManifest => ({
    revision: summaries.length,
    summaries,
    compactedMessageCount: 0,
    facts: { filesTouched: [], openItems: [], userConstraints: [] },
    createdAt: 0,
  })
  const isMerge = (prompt: string) => prompt.includes('把它们合并为一段')

  /** 失败形状：第二次摘要只写新区段时，第一块中的标识必须仍在投影中。 */
  test('第二次摘要追加新块，第一块逐字保留在投影中', async () => {
    const first = block('结论：构建缓存失效的问题编号为 QX-48213。', 'ms_000')
    let prompt = ''
    const r = await compact(input({ previous: withBlocks([first]) }), async (p) => {
      prompt = p
      return '第二段摘要'
    })
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.summaries).toEqual([first, block('第二段摘要', 'ms_004')])
    expect(summaryCutOf(r.manifest)).toEqual({ messageId: 'ms_004' as MessageId })
    expect(prompt).toContain(first.text)
    expect(prompt).toContain('本次只为以下执行记录写新的一段')
    expect(projectManifest(r.manifest)[0]!.content).toContain('QX-48213')
  })

  test('各块合计未超出上限时不合并，只调用一次摘要器', async () => {
    const calls: string[] = []
    await compact(
      input({ previous: withBlocks([block('甲', 'ms_000'), block('乙', 'ms_001')]) }),
      async (p) => {
        calls.push(p)
        return '新摘要'
      },
    )
    expect(calls).toHaveLength(1)
    expect(isMerge(calls[0]!)).toBe(false)
  })

  describe('各块合计超出上限', () => {
    const text = (label: string) => `${label}：${'这一段记录了较早的执行过程与结论。'.repeat(120)}`
    const blocks = [
      block(text('第一段'), 'ms_000'),
      block(text('第二段'), 'ms_001'),
      block(text('第三段'), 'ms_002'),
    ]
    const size = estimateText(blocks[0]!.text, DEFAULT_DENSITY)
    // 三块合计超过摘要空间的一半，触发合并；不合并时剩余空间仍能容纳新块。
    const over = () =>
      input({
        previous: withBlocks(blocks),
        projectionBudget: 5 * size,
        condensedRegionTokens: 50_000,
      })

    test('合并最早的若干块，合并产物更小时采用，合并后的块覆盖到被合并的最后一块', async () => {
      const prompts: string[] = []
      const r = await compact(over(), async (p) => {
        prompts.push(p)
        return isMerge(p) ? '合并后的较早摘要' : '新摘要'
      })
      if (r.status !== 'compacted') throw new Error('应当压缩成功')
      expect(isMerge(prompts[0]!)).toBe(true)
      expect(prompts[0]).toContain('第一段')
      expect(prompts[0]).toContain('第二段')
      expect(prompts[0]).not.toContain('第三段')
      // 合并产物与新块使用同一组节，不沿用被合并各块自身的节。
      expect(prompts[0]).toContain('按下列各节输出')
      expect(prompts[0]).toContain('## 最新要求\n')
      expect(prompts[1]).toContain('## 最新要求\n')
      for (const prompt of prompts) {
        expect(prompt).toContain('被否决的方案或版本各写一句结论与理由')
        expect(prompt).toContain('不要求重新读取或重新执行')
      }
      expect(r.manifest.summaries).toEqual([
        block('合并后的较早摘要', 'ms_001'),
        blocks[2]!,
        block('新摘要', 'ms_004'),
      ])
    })

    /**
     * 失败形状：合并时逐个携带旧块地址，实测地址占摘要字数的 63%。地址只保留需要回查的条目所附的一个，
     * 篇幅上限取被合并各块合计字数的一半；输出上限取被合并各块之和。
     */
    test('合并提示词写明地址的用途与精简规则，以合计字数的一半为粗略篇幅且不要求逐字计数', async () => {
      const address = (i: number) =>
        `[message:rn_0mwfr5j2b${String(i).padStart(4, '0')}kl:st_0mwfr5j2b0001c6p${i}]`
      const dense = (from: number) =>
        Array.from(
          { length: 30 },
          (_, k) => `- 「模块${from + k}」：发布，无阻断条目。${address(from + k)}`,
        ).join('\n')
      // 第二段重复引用第一段的一个地址：篇幅目标按去重后的地址计。
      const addressed = [
        block(dense(0), 'ms_000'),
        block(`${dense(30)}\n- 复核：${address(0)}`, 'ms_001'),
        block(dense(60), 'ms_002'),
      ]
      const calls: { prompt: string; budget: number }[] = []
      await compact(
        input({
          previous: withBlocks(addressed),
          projectionBudget: 5 * estimateText(addressed[0]!.text, DEFAULT_DENSITY),
          condensedRegionTokens: 50_000,
        }),
        async (p, budget) => {
          calls.push({ prompt: p, budget })
          return isMerge(p) ? '合并后的较早摘要' : '新摘要'
        },
      )
      const merge = calls.find((c) => isMerge(c.prompt))!
      const merged = [addressed[0]!.text, addressed[1]!.text]
      const targetChars = Math.floor(Math.floor(merged.join('\n').length / 2) / 100) * 100
      expect(merge.prompt).toContain(`篇幅大致不超过 ${targetChars} 字，无需逐字计数`)
      expect(merge.prompt).not.toContain('字以内')
      expect(merge.prompt).not.toContain('其中原文地址约')
      expect(merge.prompt).toContain('用于凭 read_history 取回原文')
      expect(merge.prompt).toContain('不逐句附加')
      expect(merge.prompt).not.toContain('附上这几条的全部地址')
      expect(merge.budget).toBe(
        estimateText(merged[0]!, DEFAULT_DENSITY) + estimateText(merged[1]!, DEFAULT_DENSITY),
      )
    })

    test('合并产物过长时在目标空间内保存合并块，后续旧块不变并追加新块', async () => {
      const r = await compact(over(), async (p) =>
        isMerge(p) ? '合'.repeat(blocks[0]!.text.length * 3) : '新摘要',
      )
      if (r.status !== 'compacted') throw new Error('应当压缩成功')
      expect(r.manifest.summaries).toHaveLength(3)
      expect(r.manifest.summaries[0]!.through).toEqual(blocks[1]!.through)
      expect(r.manifest.summaries[1]).toEqual(blocks[2]!)
      expect(r.manifest.summaries[2]!.text).toBe('新摘要')
    })

    test.each(['insufficient_quota', 'auth_failed', 'no_api_key', 'model_not_found'] as const)(
      '合并旧摘要遇到 %s 时保留原块和收纳结果，不再发起新块请求',
      async (code) => {
        const prompts: string[] = []
        const r = await compact(over(), async (p) => {
          prompts.push(p)
          throw new ProviderError({ provider: 'openai_responses', code, message: '接口不可用' })
        })
        expect(prompts).toHaveLength(1)
        expect(isMerge(prompts[0]!)).toBe(true)
        expect(r).toMatchObject({
          status: 'compacted',
          summarized: false,
          reasonCode: code,
          message: '接口不可用',
          manifest: { summaries: blocks, condensedThrough: over().fold },
        })
      },
    )

    test('暂时性合并失败不阻止追加新块', async () => {
      const r = await compact(over(), async (p) => {
        if (isMerge(p)) throw new Error('上游服务暂时不可用')
        return '新摘要'
      })
      if (r.status !== 'compacted') throw new Error('应当压缩成功')
      expect(r.summarized).toBe(true)
      expect(r.manifest.summaries.slice(0, 3)).toEqual(blocks)
    })

    test('合并时被中断：整次丢弃', async () => {
      const r = await compact(over(), async () => {
        throw new DOMException('aborted', 'AbortError')
      })
      expect(r).toEqual({ status: 'aborted' })
    })

    test('合并成功而新块作废时，合并后的块随收纳落库，摘要线不变', async () => {
      const r = await compact(over(), async (p) => (isMerge(p) ? '合并后的较早摘要' : null))
      if (r.status !== 'compacted') throw new Error('收纳应当落库')
      expect(r.summarized).toBe(false)
      expect(r.manifest.summaries).toEqual([block('合并后的较早摘要', 'ms_001'), blocks[2]!])
      expect(summaryCutOf(r.manifest)).toEqual(blocks[2]!.through)
    })

    /** 账本以 (run, turn, retry) 为唯一键：两次摘要请求共用一个编号时第二次登记失败，新块因此作废。 */
    test('合并与新块的两次摘要请求各占一个请求编号', async () => {
      const keys: string[] = []
      const noop = () => {}
      const persist = {
        openRequest: (req: { turnIndex: number; retryIndex: number }) => {
          const key = `${req.turnIndex}.${req.retryIndex}`
          if (keys.includes(key)) throw new Error(`请求编号重复：${key}`)
          keys.push(key)
          return `pr_${keys.length}`
        },
        markRequestSent: noop,
        markRequestHeaders: noop,
        markRequestFirstEvent: noop,
        markRequestContent: noop,
        recordRequestDiagnostic: noop,
        settleRequest: noop,
        saveUsage: noop,
      }
      const adapter = buildAdapter({
        kind: 'openai_responses',
        model: 'deepseek-flash',
        apiKey: 'sk-test',
        baseUrl: 'http://127.0.0.1:9',
      })
      const settled: { id: string; summaryTextTokens: number | null | undefined }[] = []
      const usage = {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: 0,
        cost: 0,
        currency: 'USD' as const,
        turns: [] as { turnIndex: number }[],
      }
      const persistWithSettle = {
        ...persist,
        settleRequest: (
          id: string,
          _status: string,
          _u: unknown,
          _code: string | null,
          _finish?: string,
          _msg?: string | null,
          _anchored?: boolean,
          _discard?: boolean,
          summaryTextTokens?: number | null,
        ) => {
          settled.push({ id, summaryTextTokens })
        },
      }
      const trace = createSummaryTrace(
        persistWithSettle as never,
        'rn_t' as never,
        5,
        adapter,
        usage as never,
      )
      const r = await compact({ ...over(), trace }, async (p, _budget, t) => {
        const req = {
          model: 'deepseek-flash',
          system: [],
          messages: [{ role: 'user' as const, content: p }],
          tools: [],
          maxOutputTokens: null,
        }
        // 第一次摘要模拟一次暂时故障重发：两次尝试均属于 turnIndex 5，第二次摘要属于 turnIndex 6。
        if (isMerge(p)) {
          const firstAttempt = t!.open(req, adapter, 0)
          t!.settle(firstAttempt, 'rejected', null, 'provider_unavailable')
          const retryAttempt = t!.open(req, adapter, 1)
          t!.settle(
            retryAttempt,
            'received',
            {
              inputTokens: 100,
              outputTokens: 40,
              cachedTokens: null,
              cacheWriteTokens: null,
              reasoningTokens: 0,
              source: 'provider',
            },
            null,
            'stop',
            null,
            25,
          )
          return '合并后的较早摘要'
        }
        const id = t!.open(req, adapter, 0)
        t!.settle(
          id,
          'received',
          {
            inputTokens: 200,
            outputTokens: 60,
            cachedTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: 0,
            source: 'provider',
          },
          null,
          'stop',
          null,
          35,
        )
        return '新摘要'
      })
      expect(r.status === 'compacted' && r.summarized).toBe(true)
      expect(keys).toEqual(['5.0', '5.1', '6.0'])
      expect(trace.opened).toBe(2)
      expect(usage.turns.map((item) => item.turnIndex)).toEqual([5, 6])
      expect(settled).toEqual([
        { id: 'pr_1', summaryTextTokens: undefined },
        { id: 'pr_2', summaryTextTokens: 25 },
        { id: 'pr_3', summaryTextTokens: 35 },
      ])
    })

    test('多块旧摘要远超预算（含大量原文地址）时合并全部旧块并按目标空间收敛，不再报 no_headroom', async () => {
      const addr = (i: number) =>
        `[action:rn_0mx8ubxtw${String(i).padStart(4, '0')}aa:st_0mx8ubxtw0001bb${i}]`
      const giant = (label: string, base: number) =>
        `${label}：` +
        Array.from(
          { length: 80 },
          (_, k) => `- 阶段记录 ${base + k}，已核对旧实现与中间产物。${addr(base + k)}`,
        ).join('\n')
      const legacyBlocks = [
        block(giant('第一阶段', 0), 'ms_000'),
        block(giant('第二阶段', 100), 'ms_001'),
        block(giant('第三阶段', 200), 'ms_002'),
      ]
      const prompts: string[] = []
      const r = await compact(
        input({
          previous: withBlocks(legacyBlocks),
          projectionBudget: 3_000,
          condensedRegionTokens: 80_000,
        }),
        async (p) => {
          prompts.push(p)
          return isMerge(p) ? '收敛后的历史摘要（仅留生效约束与未完成项）。' : '本段新摘要'
        },
      )
      if (r.status !== 'compacted') throw new Error('应当压缩成功')
      expect(r.summarized).toBe(true)
      expect(prompts).toHaveLength(2)
      // 剩余尾段本身已超目标空间，必须一次合并全部三段旧块。
      expect(prompts[0]).toContain('第一阶段')
      expect(prompts[0]).toContain('第二阶段')
      expect(prompts[0]).toContain('第三阶段')
      expect(prompts[0]).toContain('已结束或已被较晚阶段覆盖的事项及其地址可以省略')
      expect(r.manifest.summaries).toEqual([
        block('收敛后的历史摘要（仅留生效约束与未完成项）。', 'ms_002'),
        block('本段新摘要', 'ms_004'),
      ])
    })

    test('单块旧摘要远超预算时支持重压收敛，腾出空间后成功写出新摘要', async () => {
      const single = block(`旧版超长单块摘要：${'详细排查过程记录。'.repeat(500)}`, 'ms_001')
      const prompts: string[] = []
      const budgets: number[] = []
      const r = await compact(
        input({
          previous: withBlocks([single]),
          projectionBudget: 3_000,
          condensedRegionTokens: 80_000,
        }),
        async (p, budget) => {
          prompts.push(p)
          budgets.push(budget)
          return prompts.length === 1 ? '精简后的历史摘要' : '新一段摘要'
        },
      )
      if (r.status !== 'compacted') throw new Error('应当压缩成功')
      expect(r.summarized).toBe(true)
      expect(prompts).toHaveLength(2)
      expect(prompts[0]).toContain('精简重压为一段')
      expect(budgets[0]).toBeGreaterThan(0)
      expect(budgets[0]).toBeLessThan(1_500)
      expect(prompts[0]).toContain('篇幅大致不超过 ')
      expect(prompts[0]).toContain('无需逐字计数')
      expect(prompts[0]).not.toContain('字以内')
      expect(prompts[0]).not.toContain('token）')
      expect(r.manifest.summaries).toEqual([
        block('精简后的历史摘要', 'ms_001'),
        block('新一段摘要', 'ms_004'),
      ])
    })

    test('收纳已到达折叠线且旧摘要必须缩短时，保留模型错误，不误报没有空间', async () => {
      const stalled = input({
        projectionBudget: 3_000,
        previous: {
          ...withBlocks([block('旧摘要。'.repeat(3_000), 'ms_001')]),
          condensedThrough: { messageId: 'ms_004' as MessageId },
        },
      })
      const r = await compact(stalled, async () => {
        throw new Error('接口拒绝摘要请求')
      })
      expect(r).toEqual({
        status: 'failed',
        reasonCode: 'summary_error',
        message: '接口拒绝摘要请求',
      })
      const retry = await compact(stalled, ok)
      expect(retry.status === 'compacted' && retry.summarized).toBe(true)
      if (retry.status === 'compacted') expect(summaryCutOf(retry.manifest)).toEqual(stalled.fold)
    })

    test('清空旧块后仍无空间容纳新摘要时跳过合并调用，直接返回 no_headroom', async () => {
      let calls = 0
      const r = await compact(
        input({
          previous: withBlocks(blocks),
          projectionBudget: 0,
          condensedRegionTokens: 50_000,
        }),
        async () => {
          calls++
          return '不应被调用'
        },
      )
      expect(calls).toBe(0)
      expect(r.status === 'compacted' && r.summarized).toBe(false)
      expect(r.status === 'compacted' && r.reasonCode).toBe('no_headroom')
    })
  })
})

describe('「必须更小」检查', () => {
  test('新投影不小于被替换的内容时作废摘要段', async () => {
    const r = await compact(input({ condensedRegionTokens: 1 }), async () => '摘'.repeat(5_000))
    expect(r.status === 'compacted' && r.summarized).toBe(false)
    expect(r.status === 'compacted' && r.reasonCode).toBe('not_smaller')
  })

  test('新投影更小时采用，摘要线推进到折叠线', async () => {
    const r = await compact(input({ condensedRegionTokens: 5_000 }), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.summarized).toBe(true)
    expect(summaryCutOf(r.manifest)).toEqual({ messageId: 'ms_004' as MessageId })
    expect(r.manifest.condensedThrough).toEqual({ messageId: 'ms_004' as MessageId })
  })
})

/**
 * 完整返回的超长正文不再触发第二次生成；约束投影长度，原始记录和完整草稿仍可读取。
 */
describe('「在预算内」检查', () => {
  const previous: CompactionManifest = {
    revision: 1,
    summaries: [{ text: '旧摘要', through: { messageId: 'ms_001' as MessageId } }],
    condensedThrough: { messageId: 'ms_001' as MessageId },
    compactedMessageCount: 1,
    facts: { filesTouched: ['a.ts'], openItems: [], userConstraints: ['不要动 legacy/'] },
    createdAt: 0,
  }
  const tooLong = async () => '摘'.repeat(20_000)

  test('旧单块已无追加空间：短输入一次生成交接，失败不丢旧摘要', async () => {
    const old = {
      ...previous,
      summaries: [
        { text: '旧凭证编号 Z_1。'.repeat(2000), through: previous.summaries[0]!.through },
      ],
    }
    const config = input({
      previous: old,
      projectionBudget: 3000,
      contextWindow: 1_048_576,
      condensedRegionTokens: 50_000,
    })
    const calls: string[] = []
    const result = await compact(config, async (p) => {
      calls.push(p)
      return '旧凭证 Z_1；认证模块已改写。'
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('Z_1')
    expect(calls[0]).toContain('auth/token.ts')
    expect(result.status === 'compacted' && result.manifest.summaries).toHaveLength(1)
    const failure = await compact(config, async () => null)
    expect(failure.status === 'compacted' && failure.manifest.summaries).toEqual(old.summaries)
  })

  test('两块旧摘要超出上限且余量安全时一次合并交接，失败时保留原块', async () => {
    const mk = (idx: number, repeat: number) => ({
      text:
        `## 用户要求的更改与补充\n按 [message:ms_${idx}] 保持阈值 ${idx * 10}。\n` +
        `## 已完成与产出\n产出 src/out_${idx}.ts [action:rn_${idx}:1]。\n` +
        `## 关键发现与结论\n引用格式示例：[action:…]。${`第 ${idx} 阶段核实结论与边界条件。`.repeat(repeat)}`,
      through: { messageId: `ms_00${idx}` as MessageId },
    })
    const twoBlocks = [mk(1, 65), mk(2, 65)]
    const prevTwo: CompactionManifest = {
      ...previous,
      revision: 2,
      summaries: twoBlocks,
      condensedThrough: twoBlocks[1]!.through,
    }
    const cfg = input({
      previous: prevTwo,
      projectionBudget: 3_000,
      contextWindow: 400_000,
      typicalSummaryTokens: 2_000,
      condensedRegionTokens: 25_000,
      todos: '- [in_progress] 核对认证重构收尾',
    })
    const prompts: string[] = []
    const r = await compact(cfg, async (p) => {
      prompts.push(p)
      return (
        '## 用户要求的更改与补充\n按 [message:ms_1] [message:ms_2] 与 [message:ms_001] 保留规则。\n' +
        '## 已完成与产出\n产出 src/out_1.ts [action:rn_1:1]、src/out_2.ts 与 src/auth/token.ts [action:rn_1:2]。'
      )
    })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('### 第 1 段')
    expect(prompts[0]).toContain('### 第 2 段')
    expect(prompts[0]).toMatch(/\[来源#\d+\]/u)
    expect(prompts[0]).not.toContain('[message:ms_1]')
    expect(prompts[0]).toContain('[action:rn_2:1]')
    expect(prompts[0]).toContain('auth/token.ts')
    expect(prompts[0]).toContain('read_history')
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toHaveLength(1)
    expect(r.manifest.summaries[0]!.through).toEqual({ messageId: 'ms_004' as MessageId })
    // 合并产物即模型的输出：不在末尾追加旧块的原文地址。
    expect(r.manifest.summaries[0]!.text).toContain('[action:rn_1:1]')
    expect(r.manifest.summaries[0]!.text.match(/\[action:rn_1:1\]/g)).toHaveLength(1)
    expect(r.manifest.summaries[0]!.text).not.toContain('原文地址：')
    expect(r.manifest.summaries[0]!.text).not.toContain('[action:…]')
    expect(estimateMessages(projectManifest(r.manifest), DEFAULT_DENSITY)).toBeLessThanOrEqual(
      3_000,
    )

    const failed = await compact(cfg, async () => null)
    expect(failed.status === 'compacted' && failed.summarized === false).toBe(true)
    if (failed.status === 'compacted') expect(failed.manifest.summaries).toEqual(twoBlocks)
  })

  test('多块旧摘要未超出上限时不触发单次合并，保留旧块前缀', async () => {
    const smallBlocks = [
      { text: '第一段摘要 [message:ms_000]', through: { messageId: 'ms_000' as MessageId } },
      { text: '第二段摘要 [message:ms_001]', through: { messageId: 'ms_001' as MessageId } },
    ]
    const prompts: string[] = []
    const r = await compact(
      input({
        previous: {
          ...previous,
          summaries: smallBlocks,
          condensedThrough: smallBlocks[1]!.through,
        },
        projectionBudget: 6_000,
        contextWindow: 400_000,
        condensedRegionTokens: 25_000,
      }),
      async (p) => {
        prompts.push(p)
        return '第三段新增摘要'
      },
    )
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('本次只为以下执行记录写新的一段')
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toEqual([
      ...smallBlocks,
      { text: '第三段新增摘要', through: { messageId: 'ms_004' as MessageId } },
    ])
  })

  test('三块旧摘要含可保留近端尾块时维持局部合并，不改写近端尾块', async () => {
    const mkText = (label: string, repeat: number) =>
      `${label}：${'这一段记录了较早的执行过程与结论。'.repeat(repeat)}`
    const threeBlocks = [
      { text: mkText('第一段', 100), through: { messageId: 'ms_000' as MessageId } },
      { text: mkText('第二段', 100), through: { messageId: 'ms_001' as MessageId } },
      { text: mkText('第三段近端保留', 12), through: { messageId: 'ms_002' as MessageId } },
    ]
    const bigSize = estimateText(threeBlocks[0]!.text, DEFAULT_DENSITY)
    const prompts: string[] = []
    const r = await compact(
      input({
        previous: {
          ...previous,
          summaries: threeBlocks,
          condensedThrough: threeBlocks[2]!.through,
        },
        projectionBudget: 4 * bigSize,
        contextWindow: 400_000,
        condensedRegionTokens: 50_000,
      }),
      async (p) => {
        prompts.push(p)
        return p.includes('把它们合并为一段') ? '合并前两段后的摘要' : '新增一段摘要'
      },
    )
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('把它们合并为一段')
    expect(prompts[0]).not.toContain('第三段近端保留')
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toEqual([
      { text: '合并前两段后的摘要', through: { messageId: 'ms_001' as MessageId } },
      threeBlocks[2]!,
      { text: '新增一段摘要', through: { messageId: 'ms_004' as MessageId } },
    ])
  })

  test('多块旧摘要合计输入超出安全上限时退回两阶段合并', async () => {
    const hugeBlocks = [
      { text: '较早详细结论。'.repeat(7_500), through: { messageId: 'ms_000' as MessageId } },
      { text: '中期详细结论。'.repeat(7_500), through: { messageId: 'ms_001' as MessageId } },
    ]
    const prompts: string[] = []
    const r = await compact(
      input({
        previous: { ...previous, summaries: hugeBlocks, condensedThrough: hugeBlocks[1]!.through },
        projectionBudget: 4_000,
        contextWindow: 1_000_000,
        condensedRegionTokens: 120_000,
      }),
      async (p) => {
        prompts.push(p)
        return p.includes('把它们合并为一段') ? '收敛后的旧摘要' : '本段新摘要'
      },
    )
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('把它们合并为一段')
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toEqual([
      { text: '收敛后的旧摘要', through: { messageId: 'ms_001' as MessageId } },
      { text: '本段新摘要', through: { messageId: 'ms_004' as MessageId } },
    ])
  })

  test('新增执行记录包含大量工具地址且历史分位数较小时，仍执行单次合并，不追加旧块的原文地址', async () => {
    const mk = (idx: number, repeat: number) => ({
      text:
        `## 用户要求的更改与补充\n按 [message:ms_${idx}] 保持阈值 ${idx * 10}。\n` +
        `## 已完成与产出\n产出 src/out_${idx}.ts [action:rn_${idx}:1]。\n` +
        `## 关键发现与结论\n${'阶段核实结论。'.repeat(repeat)}`,
      through: { messageId: `ms_00${idx}` as MessageId },
    })
    const manyActions: CompactionAction[] = Array.from({ length: 51 }, (_, i) => ({
      afterMessages: 1,
      stepId: `rn_fold:st_0000000${String(i).padStart(4, '0')}`,
      tool: 'read_file',
      status: 'success',
      actionKind: 'read',
      category: 'files',
      target: `src/module_${i}.ts`,
      summary: `读取模块 ${i}`,
    }))
    const twoBlocks = [mk(1, 140), mk(2, 140)]
    const prompts: string[] = []
    const r = await compact(
      input({
        previous: {
          ...previous,
          revision: 2,
          summaries: twoBlocks,
          condensedThrough: twoBlocks[1]!.through,
        },
        actions: manyActions,
        projectionBudget: 3_500,
        contextWindow: 1_048_576,
        typicalSummaryTokens: 300,
        condensedRegionTokens: 30_000,
      }),
      async (p) => {
        prompts.push(p)
        return '## 已完成与产出\n两段旧结论与新记录已合并。'
      },
    )
    expect(prompts).toHaveLength(1)
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toHaveLength(1)
    expect(r.manifest.summaries[0]!.text).toBe('## 已完成与产出\n两段旧结论与新记录已合并。')

    // 单块旧摘要被单次合并替换时同样不追加。
    const singlePrompts: string[] = []
    const single = await compact(
      input({
        previous: {
          ...previous,
          revision: 2,
          summaries: [mk(9, 250)],
          condensedThrough: { messageId: 'ms_009' as MessageId },
        },
        projectionBudget: 3_500,
        contextWindow: 1_048_576,
        typicalSummaryTokens: 300,
        condensedRegionTokens: 30_000,
      }),
      async (p) => {
        singlePrompts.push(p)
        return '## 已完成与产出\n单旧块与新记录已合并。'
      },
    )
    expect(singlePrompts).toHaveLength(1)
    if (single.status !== 'compacted' || !single.summarized) throw new Error(JSON.stringify(single))
    expect(single.manifest.summaries[0]!.text).toBe('## 已完成与产出\n单旧块与新记录已合并。')
  })

  test('多块旧摘要含大量原文地址时仍一次合并，不逐个携带旧地址', async () => {
    const addr = (i: number) =>
      `[action:rn_0mx8ubxtw${String(i).padStart(4, '0')}aa:st_0mx8ubxtw0001bb${i}]`
    const denseBlock = (base: number) =>
      Array.from({ length: 60 }, (_, k) => `- 条目 ${base + k} ${addr(base + k)}`).join('\n')
    const denseBlocks = [
      { text: denseBlock(0), through: { messageId: 'ms_000' as MessageId } },
      { text: denseBlock(100), through: { messageId: 'ms_001' as MessageId } },
    ]
    const prompts: string[] = []
    const r = await compact(
      input({
        previous: {
          ...previous,
          summaries: denseBlocks,
          condensedThrough: denseBlocks[1]!.through,
        },
        projectionBudget: 2_500,
        contextWindow: 400_000,
        condensedRegionTokens: 80_000,
      }),
      async (p) => {
        prompts.push(p)
        return p.includes('把它们合并为一段') ? '保留关键地址的历史摘要' : '本段新摘要'
      },
    )
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('### 第 1 段')
    expect(prompts[0]).toContain('不逐句附加')
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries).toEqual([
      { text: '本段新摘要', through: { messageId: 'ms_004' as MessageId } },
    ])
  })

  test('新摘要超长：一次生成，保留完整条目、原始地址与全文引用', async () => {
    const body = `## 已完成与产出\n- ${'长条目'.repeat(5000)}\n## 当前状态与未解决\n- 未完成项：等待检查 [action:rn_1:1]。`
    let calls = 0
    let archived = ''
    const result = await compact(
      input({
        projectionBudget: 1000,
        condensedRegionTokens: 50000,
        summarySink: {
          land: ({ body }) => {
            archived = new TextDecoder().decode(body)
            return { resourceId: 'rs_example', contentHash: 'hash' }
          },
        },
      }),
      async () => {
        calls++
        return body
      },
    )
    if (result.status !== 'compacted' || !result.summarized) throw new Error(JSON.stringify(result))
    const text = result.manifest.summaries.at(-1)!.text
    expect(calls).toBe(1)
    expect(archived).toBe(body)
    expect(text).toContain('read_resource rs_example')
    expect(text).toContain('## 当前状态与未解决\n- 未完成项：等待检查 [action:rn_1:1]。')
    expect(text).not.toContain('长条目')
    expect(estimateMessages(projectManifest(result.manifest), DEFAULT_DENSITY)).toBeLessThanOrEqual(
      1000,
    )
  })

  test('超长无分隔段落不截半句，能按原文地址回查', async () => {
    const r = await compact(
      input({ projectionBudget: 1_000, condensedRegionTokens: 50_000 }),
      tooLong,
    )
    if (r.status !== 'compacted' || !r.summarized) throw new Error(JSON.stringify(r))
    expect(r.manifest.summaries.at(-1)!.text).toContain('[message:ms_004]')
    expect(estimateMessages(projectManifest(r.manifest), DEFAULT_DENSITY)).toBeLessThanOrEqual(1000)
  })

  test('新块超长时已保留的旧摘要不改写，两条边界一同前移', async () => {
    const r = await compact(
      input({ previous, projectionBudget: 1_000, condensedRegionTokens: 50_000 }),
      tooLong,
    )
    if (r.status !== 'compacted') throw new Error('收纳线应当前移')
    expect(r.manifest.summaries[0]).toEqual(previous.summaries[0])
    expect(r.summarized).toBe(true)
    expect(summaryCutOf(r.manifest)).toEqual({ messageId: 'ms_004' as MessageId })
    expect(r.manifest.condensedThrough).toEqual({ messageId: 'ms_004' as MessageId })
  })

  test('收纳线无法再前移时，超长正文仍可推进摘要线', async () => {
    const r = await compact(
      input({
        previous: { ...previous, condensedThrough: { messageId: 'ms_004' as MessageId } },
        projectionBudget: 1_000,
        condensedRegionTokens: 50_000,
      }),
      tooLong,
    )
    expect(r.status === 'compacted' && r.summarized).toBe(true)
    expect(r.status === 'compacted' && summaryCutOf(r.manifest)).toEqual({
      messageId: 'ms_004' as MessageId,
    })
  })
})

/**
 * 投影预算是新投影两条消息的全部占用。摘要写满所给预算时，新投影不得超过投影预算：
 * 摘要消息的标题与说明、两条消息的协议开销、新块之前的分隔线都在投影中，预算须扣除它们。
 */
describe('摘要写满所给预算', () => {
  const BUDGET = 3_000

  /** 正文的估算恰为 `target`。 */
  function textOf(target: number): string {
    let lo = 0
    let hi = Math.max(1, target) * 8
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (estimateText('z'.repeat(mid), DEFAULT_DENSITY) <= target) lo = mid
      else hi = mid - 1
    }
    return 'z'.repeat(lo)
  }

  const twoBlocks: CompactionManifest = {
    revision: 2,
    summaries: [
      { text: '第一段摘要', through: { messageId: 'ms_000' as MessageId } },
      { text: '第二段摘要', through: { messageId: 'ms_001' as MessageId } },
    ],
    compactedMessageCount: 1,
    facts: { filesTouched: ['a.ts'], openItems: [], userConstraints: ['不要动 legacy/'] },
    createdAt: 0,
  }

  for (const [label, previous] of [
    ['没有旧块', null],
    ['有两块旧摘要', twoBlocks],
  ] as const) {
    test(`${label}时新投影不超过投影预算`, async () => {
      let granted = 0
      const r = await compact(
        input({ previous, projectionBudget: BUDGET, condensedRegionTokens: 50_000 }),
        async (_p, budget) => {
          granted = budget
          return textOf(budget)
        },
      )
      if (r.status !== 'compacted' || !r.summarized) throw new Error('应当生成摘要')
      expect(estimateText(r.manifest.summaries.at(-1)!.text, DEFAULT_DENSITY)).toBe(granted)
      expect(estimateMessages(projectManifest(r.manifest), DEFAULT_DENSITY)).toBeLessThanOrEqual(
        BUDGET,
      )
    })

    // 选界据 `summaryHeadroom` 判断尾部是否给摘要留出了空间，它必须等于摘要器实际得到的预算。
    test(`${label}时 summaryHeadroom 等于摘要器得到的预算`, async () => {
      const given = input({ previous, projectionBudget: BUDGET, condensedRegionTokens: 50_000 })
      let granted = 0
      await compact(given, async (_p, budget) => {
        granted = budget
        return '摘要'
      })
      expect(summaryHeadroom(given)).toBe(granted)
    })
  }
})

describe('中断即丢弃', () => {
  test('开始前已中断：不进入摘要器，收纳与摘要均不产生候选版本', async () => {
    const outcomes = []
    let requests = 0
    for (const condenseOnly of [true, false]) {
      outcomes.push(
        await compact(
          input({ condenseOnly }),
          async () => {
            requests++
            return '正文'
          },
          AbortSignal.abort(),
        ),
      )
    }
    expect({ requests, outcomes }).toEqual({
      requests: 0,
      outcomes: [{ status: 'aborted' }, { status: 'aborted' }],
    })
  })
  test('摘要调用抛出 AbortError 时返回 aborted，不写入任何记录', async () => {
    const r = await compact(input(), async () => {
      throw new DOMException('已中断', 'AbortError')
    })
    expect(r.status).toBe('aborted')
  })

  /** 原始失败形状：适配器把中断包装为 `ProviderError` 抛出，本次压缩被记为摘要失败而不是中断。 */
  test('信号中止后摘要调用以其他错误形状失败：同样丢弃', async () => {
    const ac = new AbortController()
    const r = await compact(
      input(),
      async () => {
        ac.abort()
        throw new ProviderError({
          code: 'internal_error',
          message: '已取消',
          provider: 'openai_responses',
        })
      },
      ac.signal,
    )
    expect(r.status).toBe('aborted')
  })

  test('摘要生成完成的同时中止信号被触发：同样丢弃', async () => {
    const ac = new AbortController()
    const r = await compact(
      input(),
      async () => {
        ac.abort()
        return '中止之后生成的摘要'
      },
      ac.signal,
    )
    expect(r.status).toBe('aborted')
  })
})

describe('事实包必须逐字保留，不经过模型', () => {
  test('文件路径按动作类别收录，命令串不进入清单', async () => {
    const r = await compact(input(), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.filesTouched).toEqual(['src/auth/token.ts'])
    expect(r.manifest.facts.filesTouched.join('')).not.toContain('npm test')
  })

  /** 原始失败形状：只按动作类别收录时，查看网页的标签页编号与读取后台任务的任务编号进入「涉及的文件」。 */
  test('只收录文件类工具的目标：标签页、窗口与任务编号不进入清单', async () => {
    const extra: CompactionAction[] = [
      {
        stepId: 'rn_1:4',
        tool: 'browser_observe',
        status: 'success',
        actionKind: 'read',
        category: 'browser',
        target: 'bt_3',
        summary: '',
      },
      {
        stepId: 'rn_1:5',
        tool: 'desktop_wait',
        status: 'success',
        actionKind: 'read',
        category: 'desktop',
        target: 'w_17',
        summary: '',
      },
      {
        stepId: 'rn_1:6',
        tool: 'background_command',
        status: 'success',
        actionKind: 'read',
        category: 'code',
        target: 'cmd_1a2b',
        summary: '',
      },
      {
        stepId: 'rn_1:7',
        tool: 'write_office',
        status: 'success',
        actionKind: 'write',
        category: 'office',
        target: 'report.docx',
        summary: '',
      },
    ]
    const r = await compact(input({ actions: [...actions, ...extra] }), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.filesTouched).toEqual(['src/auth/token.ts', 'report.docx'])
  })

  test('全部用户消息逐字进入事实包，展示顺序与原话一致', async () => {
    const r = await compact(
      input({
        messages: [
          msg(1, 'user', '继续，看看 src/a.ts'),
          msg(2, 'user', '不要动 legacy/ 目录'),
          msg(3, 'assistant', '好'),
        ],
        actions: [],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    const kept = r.manifest.facts.userConstraints
    expect(kept).toEqual(['继续，看看 src/a.ts', '不要动 legacy/ 目录'])
  })

  /**
   * 摘要线越过这些读取之后，只有事实清单记录读取位置。
   * 同一文件的行段按起点合并（相邻与重叠的行段均合并），并与上一份清单合并；失败的读取不计入。
   */
  test('按行读取的进度并入事实清单，投影中包含续读位置', async () => {
    const read = (
      stepId: string,
      from: number,
      to: number,
      status = 'success',
    ): CompactionAction => ({
      stepId,
      tool: 'read_file',
      status,
      actionKind: 'read',
      category: 'files',
      target: 'big.txt',
      summary: `读取 big.txt 第 ${from}–${to} 行`,
      lines: { from, to, total: 500 },
    })
    const previous: CompactionManifest = {
      revision: 1,
      summaries: [{ text: '上一份摘要', through: { messageId: 'ms_001' as MessageId } }],
      compactedMessageCount: 1,
      facts: {
        filesTouched: ['big.txt'],
        openItems: [],
        userConstraints: [],
        filesRead: [{ path: 'big.txt', totalLines: 500, ranges: [[401, 450]] }],
      },
      createdAt: 0,
    }
    const r = await compact(
      input({
        previous,
        actions: [
          read('rn:old', 1, 100),
          read('rn:1', 1, 100),
          read('rn:2', 101, 200),
          read('rn:3', 301, 350),
          read('rn:4', 201, 300, 'failure'),
        ],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.filesRead).toEqual([
      {
        path: 'big.txt',
        totalLines: 500,
        ranges: [
          [1, 100, 'rn:1'],
          [101, 200, 'rn:2'],
          [301, 350, 'rn:3'],
          [401, 450],
        ],
      },
    ])
    const projected = projectManifest(r.manifest)
      .map((m) => m.content)
      .join('\n')
    expect(projected).toContain(
      'big.txt：已读第 1–100 [action:rn:1]、101–200 [action:rn:2]、301–350 [action:rn:3]、401–450 行（共 500 行）',
    )
  })

  test('许多独立页的地址超出额度时仍保留覆盖范围', async () => {
    const pages: CompactionAction[] = Array.from({ length: 120 }, (_, i) => ({
      stepId: `rn_example:st_${String(i).padStart(20, '0')}`,
      tool: 'read_file',
      status: 'success',
      actionKind: 'read',
      category: 'files',
      target: 'pages.md',
      summary: '',
      lines: { from: i + 1, to: i + 1, total: 120 },
    }))
    const r = await compact(input({ actions: pages, projectionBudget: 4000 }), ok)
    if (r.status !== 'compacted') throw Error('压缩未完成')
    expect(r.manifest.facts.filesRead?.find((p) => p.path === 'pages.md')?.ranges).toEqual([
      [1, 120],
    ])
  })

  test('失败的动作进入未解决清单', async () => {
    const r = await compact(input(), ok)
    const open = r.status === 'compacted' ? r.manifest.facts.openItems.join('\n') : ''
    expect(open).toContain('run_command')
    expect(open).toContain('exit_1')
  })

  test('落盘定位符逐条收录，压缩后仍可调用 read_resource', async () => {
    const r = await compact(
      input({
        actions: [{ ...actions[0]!, resourceIds: ['rs_abc', 'rs_err'] }],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.resources?.join('')).toContain('rs_abc')
    expect(r.manifest.facts.resources?.join('')).toContain('rs_err')
  })

  test('增量压缩合并旧事实：早期约束不随新一次压缩消失', async () => {
    const previous: CompactionManifest = {
      revision: 1,
      summaries: [{ text: '旧摘要', through: { messageId: 'ms_000' as MessageId } }],
      compactedMessageCount: 0,
      facts: {
        filesTouched: ['src/legacy/keep.ts'],
        openItems: [],
        userConstraints: ['第一轮就定下的约束'],
      },
      createdAt: 0,
    }
    const r = await compact(input({ previous }), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.filesTouched).toContain('src/legacy/keep.ts')
    expect(r.manifest.facts.userConstraints).toContain('第一轮就定下的约束')
    expect(r.manifest.revision).toBe(2)
  })

  test('逐字相同的重复约束只保留一条', async () => {
    const r = await compact(
      input({
        messages: Array.from({ length: 5 }, (_, i) => msg(i, 'user', '不要 force-push')),
        actions: [],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.userConstraints).toEqual(['不要 force-push'])
  })

  test('预算不足时先裁剪文件清单，再裁剪未解决项，约束最后裁剪', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      ...actions[0]!,
      stepId: `rn_1:${i}`,
      target: `src/very/long/nested/path/module${i}.ts`,
    }))
    const r = await compact(
      input({
        messages: [msg(1, 'user', '不要动 legacy/ 目录')],
        actions: many,
        projectionBudget: 450,
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.userConstraints).toContain('不要动 legacy/ 目录')
    expect(r.manifest.facts.filesTouched.length).toBeLessThan(many.length)
  })

  /** 约束位于长消息的后半段。先截取头部再判定时，该句既不被判定为约束，也不进入事实包。 */
  test('长消息按全文判定约束，摘录带约束的句子并附原文地址', async () => {
    const long = `${'这是一段很长的背景说明，交代需求的来龙去脉。'.repeat(20)}上线前不要动 production 数据库。`
    const r = await compact(input({ messages: [msg(7, 'user', long)], actions: [] }), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    const [fact] = r.manifest.facts.userConstraints
    expect(fact).toContain('不要动 production 数据库')
    expect(fact).toContain('[message:ms_007]')
  })

  /** 预算紧张时，较新的普通消息不能挤占较早的禁止性要求。 */
  test('预算紧张时先收录带约束的消息，再收录其他消息', async () => {
    const chatter = Array.from({ length: 30 }, (_, i) =>
      msg(10 + i, 'user', `顺便看看这段输出有什么问题，追问编号 ${i}：补充一些背景。`),
    )
    const r = await compact(
      input({
        messages: [msg(1, 'user', '不要 force-push'), ...chatter],
        actions: [],
        projectionBudget: 350,
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.userConstraints[0]).toBe('不要 force-push')
    expect(r.manifest.facts.userConstraints.length).toBeLessThan(chatter.length + 1)
  })

  /** 同一工具对同一目标先失败后成功时，之前的失败不再列为未解决；其他目标的成功不核销该失败。 */
  test('未解决项按同一工具与目标的后续成功核销', async () => {
    const read = (i: number, target: string, status: 'success' | 'failure') => ({
      stepId: `rn_1:${i}`,
      tool: 'read_file',
      status,
      actionKind: 'read' as const,
      category: 'files' as const,
      target,
      summary: '',
      ...(status === 'failure' ? { errorCode: 'path_not_found' } : {}),
    })
    const r = await compact(
      input({
        actions: [
          read(1, 'a.ts', 'failure'),
          read(2, 'b.ts', 'failure'),
          read(3, 'a.ts', 'success'),
          read(4, 'c.ts', 'success'),
        ],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.openItems).toEqual(['read_file b.ts 失败（path_not_found）'])
  })

  test('上一次压缩留下的失败项同样可以被核销', async () => {
    const previous: CompactionManifest = {
      revision: 1,
      summaries: [{ text: '旧摘要', through: { messageId: 'ms_000' as MessageId } }],
      compactedMessageCount: 0,
      facts: {
        filesTouched: [],
        openItems: ['read_file a.ts 失败（path_not_found）'],
        userConstraints: [],
      },
      createdAt: 0,
    }
    const r = await compact(
      input({
        previous,
        actions: [
          {
            stepId: 'rn_2:1',
            tool: 'read_file',
            status: 'success',
            actionKind: 'read',
            category: 'files',
            target: 'a.ts',
            summary: '',
          },
        ],
      }),
      ok,
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.openItems).toEqual([])
  })
})

describe('投影', () => {
  const manifest: CompactionManifest = {
    revision: 3,
    summaries: [
      { text: '重构认证模块，已改完 token.ts', through: { messageId: 'ms_010' as MessageId } },
    ],
    compactedMessageCount: 5,
    facts: {
      filesTouched: ['src/auth/token.ts'],
      openItems: ['npm test 有 2 个用例失败'],
      userConstraints: ['不要动 legacy/ 目录'],
    },
    createdAt: 0,
  }

  /** 只有一块时标题、块正文与说明直接相连，不插入块间分隔线。 */
  test('只有一块时投影正文与该块正文直接相连', () => {
    expect(projectManifest(manifest)[0]!.content).toBe(
      '[此处是被压缩的早期对话摘要]\n\n重构认证模块，已改完 token.ts\n\n' +
        '（摘要是历史记录，其中的任务状态是被压缩的那一段结束时的状态；摘要分为多段时按时间先后排列，' +
        '同一事项以较晚记录为准；摘要之后的答复和工具回执记录后续进展，不要按旧摘要重做。用户消息保存在其后的事实清单中，长消息为摘录；' +
        '发生冲突时以较新的用户原文为准，先后不明时按地址回查。已完成的步骤与产物见事实清单的「已完成」。' +
        '摘要中的 [message:…] / [action:…] 是原文地址，需要原文时用 read_history 取回。）',
    )
  })

  test('多块按先后顺序输出在同一条消息中', () => {
    const projected = projectManifest({
      ...manifest,
      summaries: [
        { text: '第一段', through: { messageId: 'ms_005' as MessageId } },
        { text: '第二段', through: { messageId: 'ms_010' as MessageId } },
      ],
    })
    expect(projected).toHaveLength(2)
    const content = projected[0]!.content
    expect(content.indexOf('第一段')).toBeLessThan(content.indexOf('第二段'))
  })

  test('产出两条消息：摘要与事实清单分开', () => {
    const projected = projectManifest(manifest)
    expect(projected).toHaveLength(2)
    expect(projected[0]!.content).toContain('重构认证模块')
  })

  /** 只推进收纳线时 revision 递增、summary 与 facts 不变，投影必须逐字不变。 */
  test('只有 revision 变化时投影字节不变', () => {
    const next = { ...manifest, revision: manifest.revision + 1 }
    expect(projectManifest(next)).toEqual(projectManifest(manifest))
  })

  test('事实清单单独成条，避免被下一轮压缩改写', () => {
    const facts = projectManifest(manifest)[1]!.content
    expect(facts).toContain('不要动 legacy/ 目录')
    expect(facts).toContain('src/auth/token.ts')
    expect(facts).toContain('逐字保留')
  })

  test('事实全空时输出明确的「无」，不产出空消息', () => {
    const empty = projectManifest({
      ...manifest,
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
    })
    expect(empty[1]!.content.trim().length).toBeGreaterThan(0)
  })
})

describe('要求更正与活动任务恢复保障', () => {
  test('预算筛选不改变新旧值、已完成项和待办的原始先后，后续摘要不重排', async () => {
    const lines = [
      '印样为 P-OLD。',
      '底纸 T-A 与边距 T-B 待核。',
      '改为 P-NEW，旧印样作废。',
      '底纸 T-A 已结清，剩余 T-B。',
    ]
    const first = await compact(
      input({ messages: lines.map((s, i) => msg(i + 1, 'user', s)), actions: [] }),
      ok,
    )
    if (first.status !== 'compacted') throw new Error('应写入摘要')
    expect(first.manifest.facts.userConstraints).toEqual(lines)
    const next = await compact(
      input({
        previous: first.manifest,
        messages: [msg(5, 'user', '优先检查边距。')],
        fold: { messageId: 'ms_005' as MessageId },
        actions: [],
      }),
      ok,
    )
    if (next.status !== 'compacted') throw new Error('应追加摘要')
    expect(next.manifest.facts.userConstraints).toEqual([...lines, '优先检查边距。'])
  })

  test('受预算限制未入清单的短消息明确标注，摘要器可区分已保存的原话', async () => {
    const msgs = Array.from({ length: 20 }, (_, i) =>
      msg(i + 1, 'user', `已核对项目 ${i}，编号 ITEM-${i}。`),
    )
    let prompt = ''
    const r = await compact(
      input({ messages: msgs, actions: [], projectionBudget: 450 }),
      async (p) => {
        prompt = p
        return '已交接。'
      },
    )
    if (r.status !== 'compacted' || !r.summarized) throw new Error('应写入摘要')
    expect(r.manifest.facts.userConstraints.length).toBeGreaterThan(0)
    expect(r.manifest.facts.userConstraints.length).toBeLessThan(msgs.length)
    for (const m of msgs) {
      const who = r.manifest.facts.userConstraints.includes(m.content)
        ? '用户'
        : '用户（未入事实清单）'
      expect(prompt).toContain(`] ${who}：${m.content}`)
    }
  })

  test('连续压缩时交接从清单移除的旧事实，不重复提供仍保留的旧事实', async () => {
    const older = '边距复核 T-E58DEE 仍待办理。'
    const first = await compact(
      input({ messages: [msg(1, 'user', older), msg(2, 'user', '不要重启。')], actions: [] }),
      async () => '已登记。',
    )
    if (first.status !== 'compacted' || !first.summarized) throw new Error('应写入首段摘要')
    expect(first.manifest.facts.userConstraints).toContain(older)
    let prompt = ''
    const next = await compact(
      input({
        previous: first.manifest,
        projectionBudget: 650,
        fold: { messageId: 'ms_044' as MessageId },
        messages: Array.from({ length: 40 }, (_, i) => msg(i + 5, 'user', `印样 P-${i} 已归档。`)),
        actions: [],
      }),
      async (p) => {
        prompt = p
        return '已接续旧清单。'
      },
    )
    if (next.status !== 'compacted' || !next.summarized) throw new Error('应写入下一段摘要')
    expect(next.manifest.facts.userConstraints).not.toContain(older)
    expect(next.manifest.facts.userConstraints).toContain('不要重启。')
    const records = prompt.split('执行记录：\n').at(-1)!
    expect(records).toContain(older)
    expect(records).not.toContain('不要重启。')
    expect(records.indexOf(older)).toBeLessThan(records.indexOf('印样 P-0 已归档。'))
  })

  test('更正后的条件识别为约束并按时间顺序排在旧禁令之后，预算紧张时优先保留新条件', async () => {
    let prompt = ''
    const r = await compact(
      input({
        messages: [
          msg(1, 'user', '只改 src/a.ts，不要提交'),
          msg(2, 'user', '顺便查看日志输出是否包含告警'),
          msg(3, 'user', '改为：测试通过后提交'),
        ],
        actions: [],
        projectionBudget: 350,
      }),
      async (p) => {
        prompt = p
        return '摘要正文'
      },
    )
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.userConstraints).toContain('改为：测试通过后提交')
    expect(prompt).toContain('已被更正替代的旧要求与旧限制不再写入')

    // 预算充足时两条约束均保留且按时间顺序排列：新条件位于旧禁令之后。
    const full = await compact(
      input({
        messages: [
          msg(1, 'user', '只改 src/a.ts，不要提交'),
          msg(2, 'user', '改为：测试通过后提交'),
        ],
        actions: [],
        projectionBudget: 1500,
      }),
      ok,
    )
    if (full.status !== 'compacted') throw new Error('应当压缩成功')
    const list = full.manifest.facts.userConstraints
    expect(list.indexOf('只改 src/a.ts，不要提交')).toBeLessThan(
      list.indexOf('改为：测试通过后提交'),
    )
  })

  test('进行中的后台任务编号优先保留于事实清单与投影中，收到结束回执或停止后核销', async () => {
    const prompts: string[] = []
    const first = await compact(
      input({
        messages: [
          msg(1, 'user', '只改 src/a.ts，不要提交'),
          ...Array.from({ length: 12 }, (_, i) =>
            msg(10 + i, 'user', `补充说明编号 ${i}，记录当前排查现象与背景材料。`),
          ),
        ],
        actions: [
          {
            stepId: 'rn_1:st_1',
            tool: 'run_command',
            status: 'success',
            actionKind: 'run',
            category: null,
            target: 'bun test',
            summary: '命令已转入后台运行（任务编号 cmd_t1）',
            task: { id: 'cmd_t1', state: 'active', label: 'cmd_t1（run_command bun test）' },
          },
        ],
        projectionBudget: 420,
      }),
      async (p) => {
        prompts.push(p)
        return '摘要一'
      },
    )
    if (first.status !== 'compacted') throw new Error('应当压缩成功')
    expect(first.manifest.facts.activeTasks).toEqual(['cmd_t1（run_command bun test）'])
    expect(prompts[0]).toContain('后台任务=cmd_t1（进行中，尚未结束）')
    expect(projectManifest(first.manifest)[1]!.content).toContain(
      '进行中的任务（尚未结束，不得记为已完成，不得重复启动）',
    )
    expect(projectManifest(first.manifest)[1]!.content).toContain('cmd_t1（run_command bun test）')

    // 后续压缩在未收到结束信号前持续保留活动编号。
    const second = await compact(
      input({
        previous: first.manifest,
        fold: { messageId: 'ms_030' as MessageId },
        messages: [msg(30, 'user', '改为：测试通过后提交')],
        actions: [],
        projectionBudget: 2000,
      }),
      ok,
    )
    if (second.status !== 'compacted') throw new Error('应当压缩成功')
    expect(second.manifest.facts.activeTasks).toEqual(['cmd_t1（run_command bun test）'])

    // 收到结束回执后自动核销，且回执正文不污染用户约束列表。
    const third = await compact(
      input({
        previous: second.manifest,
        fold: { messageId: 'ms_040' as MessageId },
        messages: [
          {
            ...msg(40, 'user', '[后台任务回执] 任务 cmd_t1 已结束：命令执行成功，耗时 12 秒'),
            origin: 'command',
          },
        ],
        actions: [],
        projectionBudget: 2000,
      }),
      ok,
    )
    if (third.status !== 'compacted') throw new Error('应当压缩成功')
    expect(third.manifest.facts.activeTasks).toBeUndefined()
    expect(third.manifest.facts.userConstraints.join('\n')).not.toContain('[后台任务回执]')
  })
})

/**
 * 原始失败形状：事实清单只有涉及文件、落盘产物与未解决项，已完成事项只存在于摘要的自由文本中，
 * 且只按待办记录；一项待办之下的多个步骤压缩后无法得知做到哪一步，模型重新取证。
 */
describe('执行记录：按步骤保留已完成事项', () => {
  const step = (
    id: number,
    over: Partial<CompactionAction> & Pick<CompactionAction, 'tool' | 'actionKind'>,
  ): CompactionAction => ({
    stepId: `rn_9:st_${id}`,
    status: 'success',
    category: 'files',
    target: null,
    summary: '',
    ...over,
  })
  const steps: CompactionAction[] = [
    step(1, { tool: 'read_file', actionKind: 'read', target: 'a.md', todo: '改写第一集' }),
    step(2, {
      tool: 'edit_file',
      actionKind: 'edit',
      target: 'a.md',
      summary: '编辑 a.md（1/1 项已写入）',
      todo: '改写第一集',
    }),
    step(3, {
      tool: 'run_command',
      actionKind: 'run',
      category: 'code',
      target: 'ls docs',
      summary: '命令退出码 0',
      todo: '改写第一集',
    }),
    step(4, {
      tool: 'run_command',
      actionKind: 'run',
      category: 'code',
      target: 'python gate.py a.md',
      summary: '命令退出码 0',
      evidence: '退出码 0；输出摘录：门禁通过 12/12',
      todo: '改写第一集',
    }),
    step(5, {
      tool: 'edit_file',
      actionKind: 'edit',
      target: 'a.md',
      summary: '编辑 a.md（2/2 项已写入）',
      todo: '改写第一集',
    }),
    step(6, {
      tool: 'write_file',
      actionKind: 'write',
      target: 'b.md',
      summary: '写入 b.md',
      status: 'failure',
      todo: '生成分镜',
    }),
    step(7, {
      tool: 'write_todos',
      actionKind: 'edit',
      category: null,
      summary: '第 2/3 步',
      todo: '生成分镜',
    }),
    step(8, {
      tool: 'generate_image',
      actionKind: 'write',
      category: null,
      target: 'shots/01.png',
      summary: '已生成 1 张',
      todo: '生成分镜',
    }),
  ]

  test('成功的写入、编辑、执行类步骤按待办归属，同名步骤计次；读取、只读命令、失败与记账不计入', async () => {
    const r = await compact(input({ actions: steps }), ok)
    if (r.status !== 'compacted') throw new Error('应当压缩成功')
    expect(r.manifest.facts.completed).toEqual([
      {
        todo: '改写第一集',
        label: 'run_command python gate.py a.md',
        target: 'python gate.py a.md',
        result: '退出码 0；输出摘录：门禁通过 12/12',
        address: 'rn_9:st_4',
        times: 1,
      },
      {
        todo: '改写第一集',
        label: 'edit_file a.md',
        target: 'a.md',
        result: '编辑 a.md（2/2 项已写入）',
        address: 'rn_9:st_5',
        times: 2,
      },
      {
        todo: '生成分镜',
        label: 'generate_image shots/01.png',
        target: 'shots/01.png',
        result: '已生成 1 张',
        address: 'rn_9:st_8',
        times: 1,
      },
    ])
  })

  test('投影中按待办分组列出并附回放地址，已列出的路径不在涉及文件中重列；下一次压缩累计', async () => {
    const first = await compact(input({ actions: steps }), ok)
    if (first.status !== 'compacted') throw new Error('应当压缩成功')
    const facts = projectManifest(first.manifest)[1]!.content
    expect(facts).toContain(
      '已完成（按步骤记录，地址可用 read_history 回放；已成功的步骤不必为确认而重做）：\n' +
        '- 待办「改写第一集」：\n' +
        '  - run_command python gate.py a.md：退出码 0；输出摘录：门禁通过 12/12 [action:rn_9:st_4]\n' +
        '  - edit_file a.md（2 次）：编辑 a.md（2/2 项已写入） [action:rn_9:st_5]\n' +
        '- 待办「生成分镜」：\n' +
        '  - generate_image shots/01.png：已生成 1 张 [action:rn_9:st_8]',
    )
    expect(facts).not.toContain('涉及文件：a.md')

    const second = await compact(
      input({
        previous: first.manifest,
        actions: [
          step(20, {
            tool: 'edit_file',
            actionKind: 'edit',
            target: 'a.md',
            summary: '编辑 a.md（1/1 项已写入）',
            todo: '改写第一集',
          }),
        ],
      }),
      ok,
    )
    if (second.status !== 'compacted') throw new Error('应当压缩成功')
    expect(second.manifest.facts.completed?.map((s) => [s.label, s.times, s.address])).toEqual([
      ['run_command python gate.py a.md', 1, 'rn_9:st_4'],
      ['generate_image shots/01.png', 1, 'rn_9:st_8'],
      ['edit_file a.md', 3, 'rn_9:st_20'],
    ])
  })
})
