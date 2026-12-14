/**
 * 完整工具目录在三种线协议下的前缀稳定性、按需加载与 Anthropic 缓存断点回归。
 *
 * 覆盖范围：桌面完整端口装配下全部内置工具（常驻与按需）经 `Session` 与三种适配器
 * （`openai_responses`、`openai_chat_completions`、`anthropic_messages`）序列化后的请求体：
 * - `load_tool` 前后与跨轮重建时，系统提示词与工具表逐字节不变；
 * - `load_tool` 仅经工具结果返回完整参数与模型清单，不改写工具表；
 * - Anthropic 协议下每次请求显式 `cache_control` 不超过 4 个，且工具定义不含 `defer_loading` 与 `strict`；
 * - 未显式配置压缩比例时触发线为窗口的默认 60%，阶梯价不调低触发线；显式配置时以用户设置为准。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegatePort, Ports, provide, stepStamp } from '@qywork/agent'
import type { ConversationId, ProviderKind } from '@qywork/core'
import { type QyConfig, Session } from '@qywork/runtime'
import {
  ContentStore,
  listProviderRequests,
  listRuns,
  listSteps,
  Store,
  setCompactionManifest,
} from '@qywork/store'
import {
  BrowserPort,
  CanvasPort,
  CommandPort,
  ConversationPort,
  DesktopPort,
  OfficePort,
  PersonalizationPort,
  PetPort,
  PluginPort,
  SquarePort,
} from '@qywork/tools'

const PROTOCOLS: { provider: string; kind: ProviderKind; model: string }[] = [
  { provider: 'anthropic', kind: 'anthropic_messages', model: 'claude-opus-5-5' },
  { provider: 'chat', kind: 'openai_chat_completions', model: 'deepseek-flash' },
  { provider: 'responses', kind: 'openai_responses', model: 'gpt-6.2-astra' },
]

function sse(events: Record<string, unknown>[], named: boolean): string {
  return (
    events
      .map((e) => `${named ? `event: ${String(e.type)}\n` : ''}data: ${JSON.stringify(e)}\n\n`)
      .join('') + (named ? '' : 'data: [DONE]\n\n')
  )
}

function reply(
  kind: ProviderKind,
  step: number,
  call: [string, Record<string, unknown>] | null,
): string {
  const id = `call_${step}`
  const args = call ? JSON.stringify(call[1]) : ''
  if (kind === 'openai_chat_completions') {
    const delta = call
      ? {
          tool_calls: [
            { index: 0, id, type: 'function', function: { name: call[0], arguments: args } },
          ],
        }
      : { content: '完成' }
    return sse(
      [
        { choices: [{ index: 0, delta }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } },
      ],
      false,
    )
  }
  if (kind === 'openai_responses') {
    const item = call
      ? {
          type: 'function_call',
          id: `fc_${step}`,
          call_id: id,
          name: call[0],
          arguments: args,
          status: 'completed',
        }
      : {
          type: 'message',
          id: `msg_${step}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: '完成', annotations: [] }],
        }
    return sse(
      [
        { type: 'response.created', response: { id: `resp_${step}`, status: 'in_progress' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...item, ...(call ? { arguments: '' } : { content: [] }) },
        },
        call
          ? {
              type: 'response.function_call_arguments.done',
              item_id: `fc_${step}`,
              output_index: 0,
              arguments: args,
            }
          : {
              type: 'response.output_text.delta',
              item_id: `msg_${step}`,
              output_index: 0,
              content_index: 0,
              delta: '完成',
            },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: `resp_${step}`,
            status: 'completed',
            usage: { input_tokens: 1000, output_tokens: 20 },
          },
        },
      ],
      true,
    )
  }
  return sse(
    [
      {
        type: 'message_start',
        message: {
          id: `msg_${step}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1000, output_tokens: 1 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: call
          ? { type: 'tool_use', id, name: call[0], input: {} }
          : { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: call
          ? { type: 'input_json_delta', partial_json: args }
          : { type: 'text_delta', text: '完成' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 20 },
      },
      { type: 'message_stop' },
    ],
    true,
  )
}

/** 桌面完整工具表面所需的最小占位端口，用于检验全目录请求装配与序列化。 */
function fullDesktopPorts(): Ports {
  return new Ports([
    provide(BrowserPort, { release: async () => {} } as never),
    provide(DesktopPort, { release: async () => {} } as never),
    provide(CanvasPort, {} as never),
    provide(CommandPort, { list: () => [], heldRuns: () => [] } as never),
    provide(ConversationPort, {} as never),
    provide(PluginPort, {} as never),
    provide(OfficePort, { videoDecoder: true, enabled: () => true } as never),
    provide(PersonalizationPort, {} as never),
    provide(PetPort, {} as never),
    provide(SquarePort, {} as never),
    provide(DelegatePort, {
      inflight: () => [],
      subagents: async () => [],
      targets: async () => ({ roles: [], clis: [] }),
      dispatch: async () => ({ ok: false, message: 'unused' }),
    } as never),
  ])
}

function envelopeOf(
  kind: ProviderKind,
  raw: string,
): { system: string; tools: string; obj: Record<string, unknown> } {
  const obj = JSON.parse(raw) as Record<string, unknown>
  const tools = JSON.stringify(obj.tools ?? [])
  if (kind === 'openai_responses') {
    const first = (obj.input as { role?: string }[])[0]
    expect(first?.role).toBe('developer')
    expect(obj.instructions).toBe('遵循开发者消息中的指令。')
    return { system: JSON.stringify(first), tools, obj }
  }
  if (kind === 'anthropic_messages') {
    return { system: JSON.stringify(obj.system ?? []), tools, obj }
  }
  const msgs = (obj.messages as { role?: string }[] | undefined) ?? []
  return { system: JSON.stringify(msgs[0] ?? null), tools, obj }
}

function countCacheControls(node: unknown): number {
  if (!node || typeof node !== 'object') return 0
  if (Array.isArray(node)) return node.reduce((n, item) => n + countCacheControls(item), 0)
  let total = 'cache_control' in node ? 1 : 0
  for (const val of Object.values(node)) total += countCacheControls(val)
  return total
}

let root = ''
let server: ReturnType<typeof Bun.serve>
let activeKind: ProviderKind = 'anthropic_messages'
let queue: ([string, Record<string, unknown>] | null)[] = []
let step = 0
const bodies: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'ctx-prefix-proto-'))
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push(await req.text())
      const next = queue.shift() ?? null
      const body = reply(activeKind, step++, next)
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
})

afterAll(async () => {
  server.stop(true)
  if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('完整工具目录在三种协议下 load_tool 前后及跨轮重建时 system 与 tools 逐字节不变，Anthropic 断点不超过 4 个', async () => {
  for (const p of PROTOCOLS) {
    const ws = await mkdtemp(join(root, `ws-${p.provider}-`))
    await writeFile(join(ws, 'sample.txt'), '第一行\n第二行\n')
    const store = new Store({ path: ':memory:' })
    const content = new ContentStore(':memory:')
    const config: QyConfig = {
      active: { provider: p.provider, model: p.model },
      providers: {
        [p.provider]: {
          kind: p.kind,
          apiKey: 'test-key',
          baseUrl: `http://127.0.0.1:${server.port}`,
          models: {
            [p.model]: {},
            'deepseek-flash': {},
          },
          media: {
            'img-demo': { kind: 'openai_images' },
            'vid-demo': { kind: 'openai_videos' },
          },
        },
      },
      officePython: join(root, 'no-python.exe'),
    }
    activeKind = p.kind
    step = 0
    bodies.length = 0
    queue = [
      ['read_file', { path: 'sample.txt' }],
      ['load_tool', { names: ['browser_observe', 'generate_image', 'subagent'] }],
      ['load_tool', { names: ['browser_observe', 'generate_image', 'subagent'] }],
      null,
      ['read_file', { path: 'sample.txt' }],
      null,
    ]
    const session = new Session({
      content,
      store,
      config,
      workspaceRoot: ws,
      signal: new AbortController().signal,
      ports: fullDesktopPorts(),
    })
    let conversationId: ConversationId | undefined
    const errors: unknown[] = []
    for await (const ev of session.ask('检查样本并按需查看工具')) {
      if (ev.type === 'run.started') conversationId = ev.conversationId
      if (ev.type === 'run.error') errors.push(ev)
    }
    if (!conversationId) throw new Error('缺少会话编号')
    const [run] = listRuns(store, conversationId)
    const firstLoad = listSteps(store, run!.id).find((s) => s.toolName === 'load_tool')!
    for await (const ev of session.ask('第二轮继续读取样本', conversationId)) {
      if (ev.type === 'run.error') errors.push(ev)
    }
    // 固定摘要线，使第一个完整回执被折叠，第二次调用留在保留区。
    setCompactionManifest(store, conversationId, {
      revision: 1,
      createdAt: 1,
      compactedMessageCount: 1,
      summaries: [
        {
          text: '已读取工具定义。',
          through: {
            messageId: run!.messageIdUpperBound!,
            step: stepStamp(run!.id, firstLoad.seq),
          },
        },
      ],
      facts: { filesTouched: [], openItems: [], userConstraints: [] },
    })
    for await (const ev of session.ask('按摘要继续。', conversationId)) {
      if (ev.type === 'run.error') errors.push(ev)
    }
    await session.dispose()
    store.close()
    content.close()

    expect(errors).toEqual([])
    expect(bodies).toHaveLength(7)

    const first = envelopeOf(p.kind, bodies[0]!)
    const toolList = first.obj.tools as Record<string, unknown>[]
    expect(toolList.length).toBeGreaterThanOrEqual(66)

    // 首包未内联生成模型与可分配模型明细。
    expect(bodies[0]).not.toContain('img-demo')
    expect(bodies[0]).not.toContain('vid-demo')
    // load_tool 之后的请求收到完整参数与模型明细。
    expect(bodies[2]).toContain('optionsFor')
    expect(bodies[2]).toContain('img-demo')
    expect(bodies[2]).toContain('deepseek-flash')
    // 新一轮从步骤记录重建后，仍只有一份参数表，后续回执引用它。
    for (const raw of bodies.slice(3, 6)) {
      expect(raw.split('img-demo')).toHaveLength(bodies[2]!.split('img-demo').length)
      expect(raw).toContain('完整定义与前文最近一次完整加载的结果相同。')
      expect(raw).not.toContain('definitionVersion')
    }

    // Anthropic 将带断点的字符串展开为文本块。比较模型可见的前缀，保留角色、块顺序和全部正文。
    const protocolMessages = (raw: string): unknown[] => {
      if (p.kind !== 'anthropic_messages') {
        const body = JSON.parse(raw)
        return body.input ?? body.messages
      }
      const body = JSON.parse(raw, (key, value) => (key === 'cache_control' ? undefined : value))
      return body.messages.map((m: { role: string; content: unknown }) => ({
        ...m,
        content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content,
      }))
    }
    const prefix = protocolMessages(bodies[3]!)
    expect(JSON.stringify(protocolMessages(bodies[4]!).slice(0, prefix.length))).toBe(
      JSON.stringify(prefix),
    )
    expect(bodies[6]).toContain('已读取工具定义。')
    expect(bodies[6]).toContain('img-demo')
    expect(bodies[6]).not.toContain('完整定义与前文最近一次完整加载的结果相同。')

    for (const raw of bodies) {
      const cur = envelopeOf(p.kind, raw)
      expect(cur.system).toBe(first.system)
      expect(cur.tools).toBe(first.tools)
      if (p.kind === 'anthropic_messages') {
        expect(countCacheControls(cur.obj)).toBeLessThanOrEqual(4)
        const tools = cur.obj.tools as Record<string, unknown>[]
        for (const t of tools) {
          expect('defer_loading' in t).toBe(false)
          expect('strict' in t).toBe(false)
        }
      }
    }
  }
}, 60_000)

test('阶梯价模型未显式配置比例时按默认 60% 触发，不按阶梯价调低；显式配置时以用户设置为准', async () => {
  const ws = await mkdtemp(join(root, 'ws-econ-'))
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const runOnce = async (compactPercent?: QyConfig['compactPercent']) => {
    const config: QyConfig = {
      active: { provider: 'openai', model: 'gpt-6.2-sol' },
      providers: {
        openai: {
          kind: 'openai_responses',
          apiKey: 'test-key',
          baseUrl: `http://127.0.0.1:${server.port}`,
          models: { 'gpt-6.2-sol': {} },
        },
      },
      ...(compactPercent ? { compactPercent } : {}),
      officePython: join(root, 'no-python.exe'),
    }
    activeKind = 'openai_responses'
    step = 0
    queue = [null]
    const session = new Session({
      content,
      store,
      config,
      workspaceRoot: ws,
      signal: new AbortController().signal,
    })
    let cid = ''
    for await (const ev of session.ask('检查触发线')) {
      if (ev.type === 'run.started') cid = ev.conversationId
    }
    await session.dispose()
    const reqs = listRuns(store, cid as never).flatMap((r) => listProviderRequests(store, r.id))
    return reqs[0]?.configuration
  }

  const defaulted = await runOnce()
  expect(defaulted?.contextWindow).toBe(1_050_000)
  // 阶梯价阈值 272,001 不影响触发线。
  expect(defaulted?.compactAt).toBe(630_000)

  const explicit = await runOnce({ large: 50 })
  expect(explicit?.contextWindow).toBe(1_050_000)
  expect(explicit?.compactAt).toBe(525_000)

  store.close()
  content.close()
})
