/**
 * 覆盖范围：`subagent.ts`（派发单个子 agent、按 id 或名称解析子 agent）、`stop-subagent.ts`（停止子 agent）、
 * `wait-subagents.ts`（在本轮内等待回执）与 `workflow.ts`（派发编排图），
 * 以及它们在 `index.ts` 中的注册条件。
 *
 * 两个工具只返回「是否已派发」：产出与回执由派发通道在完成后作为消息送回，
 * 该部分由 `server/delegate.test.ts` 覆盖；产出的投递额度检查由 `sink.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import {
  DelegatePort,
  Ports,
  provide,
  type SubagentSummary,
  TodoPort,
  type ToolContext,
  ToolRegistry,
} from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { registerBuiltinTools, registerToolCatalog } from './index.ts'
import { stopSubagentTool } from './stop-subagent.ts'
import { subagentTool } from './subagent.ts'
import { waitSubagentsTool } from './wait-subagents.ts'
import { workflowTool } from './workflow.ts'

type Port = DelegatePort
type DispatchInput = Parameters<Port['dispatch']>[0]
type DispatchResult = Awaited<ReturnType<Port['dispatch']>>
type GraphResult = Awaited<ReturnType<Port['runGraph']>>

function ctx(delegate?: Port, todos?: TodoPort): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([
      ...(delegate ? [provide(DelegatePort, delegate)] : []),
      ...(todos ? [provide(TodoPort, todos)] : []),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
    stepId: 'st_test',
  }
}

const GRAPH_DONE: GraphResult = {
  ok: true,
  transition: { workflowId: 'st_test', dispatched: [] },
  completed: true,
}

/** 模拟端口中本会话已有的子 agent：用例按这些 id 续接、停止。 */
const KNOWN: SubagentSummary[] = [
  ['cv_1', '写手', 'running'],
  ['cv_2', '审查员', 'idle'],
  ['cv_cli', 'claude 代码审查', 'idle'],
  ['cv_r', '审查员', 'failed'],
].map(([id, name, status]) => ({
  id: id!,
  kind: 'temp',
  name: name!,
  provider: 'fake',
  model: 'm',
  status: status as SubagentSummary['status'],
  resumable: true,
}))

/** 模拟的派发端口：记录派发内容，返回预设结果。 */
function stub(result: DispatchResult) {
  const calls: DispatchInput[] = []
  const port: Port = {
    compact: async () => {
      throw new Error('本用例不应压缩子会话')
    },
    resolveModel: (name, provider) => ({
      provider: provider ?? 'fake',
      model: name,
      effortLevels: [],
    }),
    targets: async () => ({
      roles: [{ id: 'reviewer', name: '审查员', description: '代码审查' }],
      clis: [{ id: 'claude', vendor: 'Anthropic', connected: true }],
    }),
    subagents: async () => KNOWN,
    dispatch: async (input) => {
      calls.push(input)
      return result
    },
    runGraph: async () => GRAPH_DONE,
    inflight: () => [],
    awaitReceipt: async () => 'idle' as const,
    stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
  }
  return { calls, port }
}

const sent = (extra: Partial<DispatchResult> = {}): DispatchResult => ({
  ok: true,
  subagentId: 'cv_1',
  name: '查资料',
  kind: 'temp',
  created: true,
  ...extra,
})

/**
 * 原始失败形状：「留一盏灯」等会话中模型把子 agent id 写错一位（cv_0mvuo06700000mz0tj 写成 cv_0mvumoo0670000mz0tj），
 * 或把名称作为 id，报错只说「本会话中没有子 agent X」，模型继续推测 id。
 */
describe('按 id 或名称引用子 agent', () => {
  test('控制命令与任务文本分流，目标按本会话名称或 id 解析', async () => {
    const { port, calls } = stub(sent())
    const compacted: string[] = []
    port.compact = async (id) => {
      compacted.push(id)
      return { ok: true, phase: 'skipped', runId: 'maintenance', reasonCode: 'nothing_to_fold' }
    }
    const send = (args: Record<string, unknown>) => subagentTool.fn(args, ctx(port))
    for (const args of [
      { subagent: '写手', task: '/compact', command: 'compact' },
      { subagent: 'cv_1', command: 'unknown' },
      { subagent: '非本会话成员', command: 'compact' },
      { subagent: '审查员', command: 'compact' },
      { name: '新建', command: 'compact' },
    ])
      expect((await send(args)).status).toBe('failure')
    expect(await send({ subagent: '写手', command: 'compact' })).toMatchObject({
      status: 'success',
      subject: '写手',
      data: {
        subagentId: 'cv_1',
        name: '写手',
        phase: 'skipped',
        runId: 'maintenance',
        reasonCode: 'nothing_to_fold',
      },
    })
    expect(calls).toHaveLength(0)
    expect((await send({ subagent: 'cv_1', task: '/compact' })).status).toBe('success')
    expect(calls[0]?.task).toBe('/compact')
    expect(compacted).toEqual(['cv_1'])
  })
  test('名称唯一时解析为 id 后派发；id 原样派发', async () => {
    const s = stub(sent({ subagentId: 'cv_1', name: '写手', created: false }))
    expect((await subagentTool.fn({ subagent: '写手', task: '接着写' }, ctx(s.port))).status).toBe(
      'success',
    )
    expect(s.calls[0]?.target).toEqual({ subagent: 'cv_1' })
    await subagentTool.fn({ subagent: 'cv_2', task: '再看' }, ctx(s.port))
    expect(s.calls[1]?.target).toEqual({ subagent: 'cv_2' })
  })

  test('未找到时列出本会话子 agent 的名称、id 与状态，不派发', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn({ subagent: 'cv_l', task: '接着写' }, ctx(s.port))
    expect(res).toMatchObject({
      status: 'failure',
      message:
        '本会话中没有子 agent cv_l。本会话的子 agent：写手（cv_1，执行中）；审查员（cv_2，空闲）；' +
        'claude 代码审查（cv_cli，空闲）；审查员（cv_r，上次未成功）',
    })
    expect(s.calls).toHaveLength(0)
  })

  test('名称不唯一时要求改用 id，不替模型选择', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn({ subagent: '审查员', task: '再看' }, ctx(s.port))
    expect(res.status).toBe('failure')
    expect(res.message).toStartWith('本会话有 2 个名为「审查员」的子 agent，请改用 id。')
    expect(s.calls).toHaveLength(0)
  })

  test('停止与读取历史同样接受名称', async () => {
    const stopped: string[] = []
    const { port } = stub(sent())
    port.stop = (id) => {
      stopped.push(id)
      return { ok: true, name: '写手', dropped: [] }
    }
    expect((await stopSubagentTool.fn({ subagent: '写手' }, ctx(port))).status).toBe('success')
    expect(stopped).toEqual(['cv_1'])
    port.stop = () => ({ ok: true, name: '写手', dropped: ['改用第一人称'] })
    expect((await stopSubagentTool.fn({ subagent: 'cv_1' }, ctx(port))).message).toContain(
      '以下 1 条补充指令它尚未读取，随停止作废，需要时再次派发：\n- 改用第一人称',
    )
    const missing = await stopSubagentTool.fn({ subagent: 'backend' }, ctx(port))
    expect(missing.message).toStartWith(
      '本会话中没有子 agent backend。本会话的子 agent：写手（cv_1',
    )
    expect(stopped).toEqual(['cv_1'])
  })

  test('向正在执行的子 agent 派发时说明任务已作为补充指令送入', async () => {
    const s = stub(sent({ subagentId: 'cv_1', name: '写手', created: false, injected: true }))
    const res = await subagentTool.fn({ subagent: 'cv_1', task: '顺便改标题' }, ctx(s.port))
    expect(res).toMatchObject({
      status: 'success',
      message:
        '临时 写手（subagentId cv_1）正在执行，本次任务已作为补充指令送入它正在执行的一轮，在它的下一步生效；回执在它结束后送达',
    })
  })
})

describe('在本轮内等待回执', () => {
  const waiting = (result: 'received' | 'message' | 'timeout' | 'idle') => {
    const asked: number[] = []
    const { port } = stub(sent())
    port.awaitReceipt = async (ms) => {
      asked.push(ms)
      return result
    }
    port.inflight = () => [{ name: '写手' }]
    return { asked, port }
  }

  test('收到回执时只报告结果，回执内容由下一条消息送达', async () => {
    const { asked, port } = waiting('received')
    const res = await waitSubagentsTool.fn({}, ctx(port))
    expect(res).toMatchObject({ status: 'success', message: '已收到回执，内容见下一条消息' })
    expect(asked).toEqual([600_000])
  })

  test('用户发来调整方向的消息时结束等待，消息内容见下一条消息', async () => {
    expect((await waitSubagentsTool.fn({}, ctx(waiting('message').port))).message).toBe(
      '用户发来消息，内容见下一条消息',
    )
  })

  test('到期时列出仍在执行的子 agent；等待时长有上限；没有子 agent 时如实说明', async () => {
    const timeout = waiting('timeout')
    const res = await waitSubagentsTool.fn({ timeout_seconds: 7200 }, ctx(timeout.port))
    expect(res.message).toBe('等待 1800 秒未收到回执；仍在执行：写手')
    expect(timeout.asked).toEqual([1_800_000])
    const idle = waiting('idle')
    expect((await waitSubagentsTool.fn({ timeout_seconds: 30 }, ctx(idle.port))).message).toBe(
      '本会话没有正在执行的子 agent，也没有待送达的回执',
    )
    const bad = waiting('idle')
    expect((await waitSubagentsTool.fn({ timeout_seconds: 0 }, ctx(bad.port))).status).toBe(
      'failure',
    )
    expect(bad.asked).toEqual([])
  })
})

describe('停止子 agent', () => {
  test('按 id 停止，成功时说明会话保留、可按 id 续接', async () => {
    const stopped: string[] = []
    const { port } = stub(sent())
    port.stop = (id) => {
      stopped.push(id)
      return { ok: true, name: '写手', dropped: [] }
    }
    const res = await stopSubagentTool.fn({ subagent: 'cv_1' }, ctx(port))
    expect(stopped).toEqual(['cv_1'])
    expect(res.status).toBe('success')
    expect(res.message).toContain('再次派发即在原会话中继续')
  })

  test('没有在执行时返回失败并附原因；未填写 id 时不调用端口', async () => {
    const { port } = stub(sent())
    const res = await stopSubagentTool.fn({ subagent: 'cv_1' }, ctx(port))
    expect(res).toMatchObject({ status: 'failure', message: '没有正在执行的子 agent' })
    const empty = await stopSubagentTool.fn({ subagent: ' ' }, ctx(port))
    expect(empty.status).toBe('failure')
  })
})

describe('派发任务工具的注册条件', () => {
  test('没有派发通道时不注册', () => {
    const r = new ToolRegistry()
    registerBuiltinTools(r)
    expect(r.list().some((s) => s.name === 'subagent')).toBe(false)
  })

  test('有派发通道时注册', () => {
    const r = new ToolRegistry()
    registerBuiltinTools(r, new Ports([provide(DelegatePort, stub(sent()).port)]))
    const names = r.list().map((s) => s.name)
    expect(names).toContain('subagent')
    expect(names).toContain('stop_subagent')
    expect(names).toContain('wait_subagents')
    expect(names).toContain('workflow')
  })

  test('内置工具的 schema 只声明单一类型，可空由 strict 转换加入', () => {
    const r = new ToolRegistry()
    registerToolCatalog(r, ['image', 'video'])
    // 经 Anthropic 协议转接 Gemini 的端点以 HTTP 400 拒绝含类型数组的工具，整份请求随之失败。
    const offenders: string[] = []
    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== 'object') return
      // 数组的下标同样作为键遍历。
      for (const [key, value] of Object.entries(node)) {
        if (key === 'type' && Array.isArray(value)) offenders.push(path)
        walk(value, `${path}.${key}`)
      }
    }
    for (const entry of r.schemas()) walk(entry.parameters, entry.name)
    expect(offenders).toEqual([])
  })

  /**
   * workflow 按需：工具表中是桩，完整定义由 load_tool 返回，执行前按完整定义核对（`schemaProblems` 不支持 oneOf/anyOf）。
   * 因此判别字段保持扁平，检查对象是完整定义。
   */
  test('workflow 的完整定义使用扁平的判别字段，不依赖 oneOf/anyOf', () => {
    const r = new ToolRegistry()
    registerBuiltinTools(r, new Ports([provide(DelegatePort, stub(sent()).port)]))
    expect(r.schemas().find((entry) => entry.name === 'workflow')?.strict).toBe(false)
    const schema = r.get('workflow')
    expect(schema?.deferred).toBeDefined()
    const encoded = JSON.stringify(schema?.parameters)
    expect(encoded).not.toContain('oneOf')
    expect(encoded).not.toContain('anyOf')
    const properties = schema?.parameters.properties as Record<string, Record<string, unknown>>
    expect(properties.kind).toBeUndefined()
    expect(properties.decision?.type).toBe('string')
    expect(properties.decision?.enum).toEqual(['approve', 'revise'])
    const node = (properties.nodes?.items as Record<string, unknown>).properties as Record<
      string,
      Record<string, unknown>
    >
    expect(node.kind?.type).toBe('string')
    // kind 只标记检查点；子 agent 节点的种类由 role / cli / subagent / name 中填写的字段决定，不另设种类字段。
    expect(node.kind?.enum).toEqual(['checkpoint'])
    expect(node.subagent).toBeDefined()
    expect(node.agent).toBeUndefined()
    const single = r.schemas().find((entry) => entry.name === 'subagent')
    expect((single?.parameters.properties as Record<string, unknown>).kind).toBeUndefined()
  })
})

describe('派发单个子 agent', () => {
  /** 两个及以上子 agent 使用 workflow：每次调用只派发一个，同一轮中的多次调用串行执行。 */
  test('每次只派发一个，不并行执行', () => {
    expect(subagentTool.parallelSafe).toBe(false)
  })

  /** 派发后立即返回：本次调用只返回是否已派发，产出经回执送回。 */
  test('只填 name 时按名称新建临时子 agent，返回派发事实', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn({ name: '查资料', task: '去查一下' }, ctx(s.port))
    expect(res.status).toBe('success')
    expect(res.message).toBe('已派出临时 查资料（subagentId cv_1），回执会作为一条消息送到本会话')
    expect(s.calls).toEqual([
      {
        target: { kind: 'temp', name: '查资料' },
        task: '去查一下',
        runId: 'rn_test',
        stepId: 'st_test',
      },
    ])
    expect(res.data).toEqual({ subagentId: 'cv_1', kind: 'temp', name: '查资料' })
    // 结果中不含产出：工具返回时子 agent 尚未执行完毕。
    expect(res.data).not.toHaveProperty('output')
  })

  test('填 role 时按角色 id 创建', async () => {
    const s = stub(sent({ subagentId: 'cv_2', name: '审查员', kind: 'role' }))
    const res = await subagentTool.fn({ role: 'reviewer', task: '看一眼' }, ctx(s.port))
    expect(res.status).toBe('success')
    expect(s.calls[0]?.target).toEqual({ kind: 'role', role: 'reviewer' })
  })

  test('填写 subagent 表示续接，此时不能再填写种类字段，名称可选', async () => {
    const s = stub(sent({ subagentId: 'cv_2', name: '审查员', kind: 'role', created: false }))
    const res = await subagentTool.fn({ subagent: 'cv_2', task: '再看一遍' }, ctx(s.port))
    expect(res.status).toBe('success')
    expect(res.message).toContain('已派出角色 审查员')
    expect(s.calls[0]?.target).toEqual({ subagent: 'cv_2' })

    const renamed = await subagentTool.fn(
      { subagent: 'cv_2', name: '版式修复', task: '修复版式' },
      ctx(s.port),
    )
    expect(renamed.status).toBe('success')
    expect(s.calls[1]?.target).toEqual({ subagent: 'cv_2', name: '版式修复' })

    const both = await subagentTool.fn(
      { subagent: 'cv_2', role: 'reviewer', task: '再看一遍' },
      ctx(s.port),
    )
    expect(both.status).toBe('failure')
    expect(both.message).toBe('subagent、role、cli 只能填写一个，当前填写了 subagent、role')
    expect(s.calls).toHaveLength(2)
  })

  test('subagent、role、cli、name 都未填写时拒绝，不推测种类', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn({ task: '去查一下' }, ctx(s.port))
    expect(res).toMatchObject({
      status: 'failure',
      message:
        '需填写 subagent（续接本会话已有的子 agent）、role（按角色新建）、cli（派给外部 CLI）或 name（新建临时子 agent）之一',
    })
    expect(s.calls).toHaveLength(0)
  })

  /**
   * 原始失败形状：模型填了 name、model 与 task 而未填 kind，4 次被拒绝「必须填写 kind（role / temp / cli）或 subagent」。
   * 种类由字段决定后该组合即为新建临时子 agent；同时填写两种目标时仍无法确定，报错。
   */
  test('种类由填写的字段决定：只填 name 即临时子 agent；role 与 cli 同填时报错', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn(
      { name: 'Opus导演重新制作', model: 'claude-opus-5-5', provider: 'anthropic', task: '重做' },
      ctx(s.port),
    )
    expect(res.status).toBe('success')
    expect(s.calls[0]).toMatchObject({
      target: { kind: 'temp', name: 'Opus导演重新制作' },
      model: 'claude-opus-5-5',
      provider: 'anthropic',
    })
    const both = await subagentTool.fn({ role: 'reviewer', cli: 'codex', task: '做' }, ctx(s.port))
    expect(both.message).toBe('subagent、role、cli 只能填写一个，当前填写了 role、cli')
    expect(s.calls).toHaveLength(1)
  })

  /**
   * 复现原始失败形状：模型把「不填写该可选参数」写成字符串 `"null"`，
   * 该值通过 `typeof` 检查后被当作模型名派发，派发任务以「配置中没有模型 null」失败。
   * 按设计，未指定模型时沿用当前会话的模型，因此此处不得传出任何 model。
   */
  test('model 传入字符串 null 时视为未指定，沿用当前会话的模型', async () => {
    const temp = { name: 'x', task: '去查一下' }
    const s = stub(sent())
    const res = await subagentTool.fn({ ...temp, model: 'null' }, ctx(s.port))
    expect(res.status).toBe('success')
    expect(s.calls[0]).not.toHaveProperty('model')

    const s2 = stub(sent())
    await subagentTool.fn({ ...temp, model: 'undefined' }, ctx(s2.port))
    expect(s2.calls[0]).not.toHaveProperty('model')

    // 明确指定的模型照常传出，不要改成「丢弃所有 model」。
    const s3 = stub(sent())
    await subagentTool.fn(
      { ...temp, provider: '官方/接口', model: 'anthropic/claude-opus-5' },
      ctx(s3.port),
    )
    expect(s3.calls[0]).toHaveProperty('provider', '官方/接口')
    expect(s3.calls[0]).toHaveProperty('model', 'anthropic/claude-opus-5')
  })

  test('provider 与 model 必须成对提供，不把不完整的覆盖传给执行器', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn(
      { name: 'x', task: '去查一下', provider: '智谱接口' },
      ctx(s.port),
    )
    expect(res.status).toBe('failure')
    expect(res.message).toContain('同时指定 model')
    expect(s.calls).toHaveLength(0)
  })

  test('任务为空时不派发', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn({ role: 'reviewer', task: '  ' }, ctx(s.port))
    expect(res.status).toBe('failure')
    expect(s.calls).toHaveLength(0)
  })

  test('有未完成清单时必须逐字绑定唯一父待办', async () => {
    const todos = {
      read: () => [
        { id: 'todo_1', content: '服务端审计', status: 'in_progress' as const },
        { id: 'todo_2', content: '网页端审计', status: 'pending' as const },
      ],
    }
    const temp = { name: '审计', task: '审计服务端' }
    const missing = stub(sent())
    const missingResult = await subagentTool.fn(temp, ctx(missing.port, todos))
    expect(missingResult.status).toBe('failure')
    expect(missing.calls).toHaveLength(0)

    const wrong = stub(sent())
    const wrongResult = await subagentTool.fn(
      { ...temp, parentTodo: '服务端' },
      ctx(wrong.port, todos),
    )
    expect(wrongResult.status).toBe('failure')
    // 失败时列出当前未完成的待办，模型据此逐字复制。
    expect(wrongResult.message).toBe(
      'parentTodo 不在当前未完成清单中：服务端。当前未完成：「服务端审计」、「网页端审计」',
    )
    expect(wrong.calls).toHaveLength(0)

    const exact = stub(sent({ name: '审计', subagentId: 'cv_3' }))
    const exactResult = await subagentTool.fn(
      { ...temp, parentTodo: '服务端审计' },
      ctx(exact.port, todos),
    )
    expect(exactResult.status).toBe('success')
    // 结果只报告事实：父待办仍未完成。完成方式写在工具描述中，不在每条结果中重复。
    expect(exactResult.message).toContain('父待办 服务端审计 仍未完成')
    expect(exactResult.message).not.toContain('write_todos')
    expect(exact.calls).toHaveLength(1)
  })

  test('存在同名未完成条目时拒绝绑定，不推测应完成哪一条', async () => {
    const s = stub(sent())
    const result = await subagentTool.fn(
      { name: 'x', task: '执行', parentTodo: '重复项' },
      ctx(s.port, {
        read: () => [
          { id: 'todo_1', content: '重复项', status: 'in_progress' },
          { id: 'todo_2', content: '重复项', status: 'pending' },
        ],
      }),
    )
    expect(result.status).toBe('failure')
    expect(result.message).toContain('多条同名待办')
    expect(s.calls).toHaveLength(0)
  })

  /** 无法派发时必须带回端口给出的原因：模型据此调整做法，压缩为「执行出错」则无法调整。 */
  test('无法派发时带回原因', async () => {
    const s = stub({ ok: false, error: '本机没有识别到 claude' })
    const res = await subagentTool.fn({ cli: 'claude', task: '执行任务' }, ctx(s.port))
    expect(res.status).toBe('failure')
    expect(res.message).toContain('本机没有识别到 claude')
    expect(s.calls[0]?.target).toEqual({ kind: 'cli', cli: 'claude' })
  })

  /**
   * 进度事件必须关联到对应卡片才会显示，因此 `runId` 与 `stepId` 都必须传给端口：
   * 前者是事件的必填字段，后者是前端匹配卡片的依据。
   */
  test('把本轮 id 与卡片 id 一并传给端口', async () => {
    const s = stub(sent())
    await subagentTool.fn({ name: 'x', task: '去查一下' }, ctx(s.port))
    expect(s.calls[0]?.runId).toBe('rn_test')
    expect(s.calls[0]?.stepId).toBe('st_test')
  })

  /**
   * 无法取得卡片 id 时照常执行。与 `workflow` 不同：`workflow` 缺少它就无法渲染整张图的状态，因此拒绝执行；
   * `subagent` 的卡片形状来自调用参数，终态来自该 step 自身，缺少 id 只丢失运行期状态。
   */
  test('没有卡片 id 时照常派发', async () => {
    const s = stub(sent())
    const bare = ctx(s.port)
    delete bare.stepId
    const res = await subagentTool.fn({ name: 'x', task: '去查一下' }, bare)
    expect(res.status).toBe('success')
    expect(s.calls[0]?.stepId).toBeUndefined()
  })

  /** 派发时的附加事实接在消息之后：续接失败、角色已不存在。 */
  test('派发时的附加事实随消息返回', async () => {
    const s = stub(sent({ note: '这家 CLI 上次没有给会话号' }))
    const res = await subagentTool.fn({ subagent: 'cv_1', task: '接着做' }, ctx(s.port))
    expect(res.message).toContain('这家 CLI 上次没有给会话号')
  })
})

describe('推进编排图', () => {
  const graphPort = (result: GraphResult) => {
    const seen: { goal: string; count: number; stepId: string }[] = []
    const port: Port = {
      compact: async () => {
        throw new Error('本用例不应压缩子会话')
      },
      resolveModel: (name) => ({ provider: 'fake', model: name, effortLevels: [] }),
      targets: async () => ({ roles: [], clis: [] }),
      subagents: async () => [],
      dispatch: async () => sent(),
      inflight: () => [],
      awaitReceipt: async () => 'idle' as const,
      stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
      runGraph: async (input) => {
        if (input.call.kind === 'start') {
          seen.push({
            goal: input.call.goal,
            count: input.call.nodes.length,
            stepId: input.stepId,
          })
        }
        return result
      },
    }
    return { seen, port }
  }

  const graph = (nodes: Record<string, unknown>[]) => ({
    goal: '目标',
    nodes: [
      ...nodes,
      { id: 'cp', kind: 'checkpoint', label: '审查', needs: nodes.map((n) => n.id) },
    ],
  })

  test('空参数回执给出缺项和参数定义；按定义补传后才派发', async () => {
    const g = graphPort(GRAPH_DONE)
    const registry = new ToolRegistry()
    registry.register(workflowTool)
    const context = ctx(g.port)
    const rejected = await registry.execute('workflow', {}, context)
    expect(rejected).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'invalid_tool_arguments',
      message: expect.stringContaining('nodes'),
      data: { definition: expect.stringContaining('workflowId') },
    })
    expect(g.seen).toHaveLength(0)
    const accepted = await registry.execute(
      'workflow',
      graph([{ id: 'a', role: 'dev', task: '核对' }]),
      context,
    )
    expect(accepted.status).toBe('success')
    expect(g.seen).toHaveLength(1)
  })

  test('提交编排图时附带本次调用的 stepId', async () => {
    const g = graphPort(GRAPH_DONE)
    await workflowTool.fn(
      { ...graph([{ id: 'a', role: 'dev', task: '写' }]), goal: '做完这件事' },
      ctx(g.port),
    )
    expect(g.seen).toEqual([{ goal: '做完这件事', count: 2, stepId: 'st_test' }])
  })

  test('节点 id 重复时立即拒绝，不派发', async () => {
    const g = graphPort(GRAPH_DONE)
    const res = await workflowTool.fn(
      graph([
        { id: 'a', name: 'a', task: '一' },
        { id: 'a', name: 'a', task: '二' },
      ]),
      ctx(g.port),
    )
    expect(res.status).toBe('failure')
    expect(g.seen).toHaveLength(0)
  })

  /** 返回本次开始执行的节点，以及回执将经由消息送回这一事实。 */
  test('开始执行后返回已派发的节点，而不是回执', async () => {
    const g = graphPort({
      ok: true,
      transition: { workflowId: 'st_test', dispatched: ['a', 'b'] },
      completed: false,
    })
    const res = await workflowTool.fn(
      graph([
        { id: 'a', role: 'dev', task: '写' },
        { id: 'b', name: 'b', task: '也写' },
      ]),
      ctx(g.port),
    )
    expect(res.status).toBe('success')
    expect(res.message).toContain('已开始执行，运行中 2 个节点：a、b')
    expect(res.message).toContain('回执会作为消息送到本会话')
    expect(res.data).toEqual({ workflowId: 'st_test', dispatched: ['a', 'b'] })
  })

  test('全部批准且所有节点均为终态时报告已完成', async () => {
    const g = graphPort({
      ok: true,
      transition: {
        workflowId: 'wf_1',
        dispatched: [],
        review: { checkpointId: 'cp', decision: 'approve', note: '通过' },
      },
      completed: true,
    })
    const res = await workflowTool.fn(
      { workflowId: 'wf_1', checkpointId: 'cp', decision: 'approve', note: '通过' },
      ctx(g.port),
    )
    expect(res.status).toBe('success')
    expect(res.message).toContain('Workflow 已完成')
  })

  /** 批准时接受的失败节点必须逐一列出，否则结果与全部成功无法区分。 */
  test('逐条列出批准时接受的失败节点', async () => {
    const g = graphPort({
      ok: true,
      transition: {
        workflowId: 'wf_1',
        dispatched: ['b'],
        review: {
          checkpointId: 'cp',
          decision: 'approve',
          note: '先往下走',
          acceptedFailures: [{ nodeId: 'a', reason: '连不上' }],
        },
      },
      completed: false,
    })
    const res = await workflowTool.fn(
      { workflowId: 'wf_1', checkpointId: 'cp', decision: 'approve', note: '先往下走' },
      ctx(g.port),
    )
    expect(res.message).toContain('a（连不上）')
  })

  test('编排图不合法时带回推进器的原始错误信息', async () => {
    const g = graphPort({ ok: false, error: '节点 b 依赖不存在的节点 x' })
    const res = await workflowTool.fn(graph([{ id: 'b', role: 'dev', task: '写' }]), ctx(g.port))
    expect(res.status).toBe('failure')
    expect(res.message).toContain('依赖不存在的节点')
  })

  test('审查动作必须指定检查点，只提供 workflowId 时立即拒绝', async () => {
    const g = graphPort(GRAPH_DONE)
    const res = await workflowTool.fn({ workflowId: 'wf_1' }, ctx(g.port))
    expect(res.status).toBe('failure')
    expect(res.message).toContain('checkpointId')
  })

  test('节点的种类字段原样解析为派发目标', async () => {
    const seen: unknown[] = []
    const port: Port = {
      compact: async () => {
        throw new Error('本用例不应压缩子会话')
      },
      resolveModel: (name) => ({ provider: 'fake', model: name, effortLevels: [] }),
      targets: async () => ({ roles: [], clis: [] }),
      subagents: async () => [],
      dispatch: async () => sent(),
      inflight: () => [],
      awaitReceipt: async () => 'idle' as const,
      stop: () => ({ ok: false, error: '没有正在执行的子 agent' }),
      runGraph: async (input) => {
        if (input.call.kind === 'start') {
          seen.push(
            ...input.call.nodes
              .filter((node) => node.kind !== 'checkpoint')
              .map((node) => ('target' in node ? node.target : null)),
          )
        }
        return GRAPH_DONE
      },
    }
    const res = await workflowTool.fn(
      graph([
        { id: 'a', name: '查这个', task: '查这个' },
        { id: 'b', role: 'dev', task: '查那个' },
        { id: 'c', cli: 'codex', task: '改' },
        { id: 'd', subagent: 'cv_old', task: '再来' },
      ]),
      ctx(port),
    )
    expect(res.status).toBe('success')
    expect(seen).toEqual([
      { kind: 'temp', name: '查这个' },
      { kind: 'role', role: 'dev' },
      { kind: 'cli', cli: 'codex' },
      { subagent: 'cv_old' },
    ])
  })
})

/**
 * 称呼按种类确定。种类由派发端口提供：续派的参数中只有 id，
 * 工具一侧无法判定派发的是哪一种。
 */
describe('按种类称呼子 agent', () => {
  test('外部 CLI 无法派发时输出其种类与名称', async () => {
    const s = stub({
      ok: false,
      error: '本机没有识别到 claude',
      kind: 'cli',
      name: 'claude 代码审查',
    })
    const res = await subagentTool.fn({ subagent: 'cv_cli', task: '接着审' }, ctx(s.port))
    expect(res.status).toBe('failure')
    expect(res.message).toBe('外部 CLI claude 代码审查 无法派发：本机没有识别到 claude')
  })

  test('角色与临时子 agent 各用对应的称呼', async () => {
    const role = stub(sent({ subagentId: 'cv_r', name: '审查员', kind: 'role', created: false }))
    expect(
      (await subagentTool.fn({ subagent: 'cv_r', task: '再看一遍' }, ctx(role.port))).message,
    ).toBe('已派出角色 审查员（subagentId cv_r），回执会作为一条消息送到本会话')
    const temp = stub(sent({ subagentId: 'cv_t', name: '查资料', kind: 'temp' }))
    expect(
      (await subagentTool.fn({ name: '查资料', task: '去查一下' }, ctx(temp.port))).message,
    ).toBe('已派出临时 查资料（subagentId cv_t），回执会作为一条消息送到本会话')
  })
})

describe('同模型有意接续显式交接参数校验', () => {
  test('省略 handoff 时不传递任何交接对象，即使 task 提及同一文件路径', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn(
      { name: '助手', task: '请检查 src/app.ts 中的配置项' },
      ctx(s.port),
    )
    expect(res.status).toBe('success')
    expect(s.calls).toHaveLength(1)
    expect(s.calls[0]?.handoff).toBeUndefined()
  })

  test('合法的 continuation handoff 完整透传至派发端口', async () => {
    const s = stub(sent())
    const res = await subagentTool.fn(
      {
        name: '续作实现',
        task: '继续补齐字段校验',
        handoff: {
          mode: 'continuation',
          conclusions: ['  默认超时为 30 秒  '],
          files: [
            {
              path: ' src/config.ts ',
              lines: ' 12-40 ',
              version: ' sha256:abcdef012345 ',
              summary: ' DEFAULT_TIMEOUT = 30_000 ',
            },
          ],
        },
      },
      ctx(s.port),
    )
    expect(res.status).toBe('success')
    expect(s.calls[0]?.handoff).toEqual({
      mode: 'continuation',
      conclusions: ['默认超时为 30 秒'],
      files: [
        {
          path: 'src/config.ts',
          lines: '12-40',
          version: 'sha256:abcdef012345',
          summary: 'DEFAULT_TIMEOUT = 30_000',
        },
      ],
    })
  })

  test('非法 mode、空内容或缺少 path 在工具侧直接拒绝且不调用派发端口', async () => {
    const s = stub(sent())
    const badCases = [
      { mode: 'review', conclusions: ['结论'] },
      { mode: 'continuation' },
      { mode: 'continuation', conclusions: ['   '], files: [] },
      { mode: 'continuation', files: [{ path: '   ' }] },
      'invalid',
    ]
    for (const handoff of badCases) {
      const res = await subagentTool.fn({ name: '续作', task: '继续', handoff }, ctx(s.port))
      expect(res.status).toBe('failure')
      expect(res.executed).toBe(false)
      expect(res.errorKind).toBe('invalid_args')
    }
    expect(s.calls).toHaveLength(0)
  })
})
