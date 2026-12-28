/**
 * 云端技能的完整链路：`read_file` 读取 `SKILL.md` → 按行段读取 → 请求中出现标记块 → 网关替换 → 压缩收纳后标记被移除；
 * 会话中途权益被取消时的终态；含标记的请求被容量拒绝后的恢复；内置技能读取与跨账号历史回放。
 *
 * 覆盖范围：`cloud/skills/port.ts`、`runtime/session/tool-context.ts` 的云端技能通道、`tools/cloud-skills/source.ts`、
 * `tools/skills.ts` 的内置技能索引与 `read_skill`、`runtime/session/turn/prepare.ts` 的技能索引，
 * 以及经真实 `Session`、真实 Chat Completions 适配器、真实 `Store` 与 `RuntimeCompaction` 的请求装配、
 * 错误分类（`ai/errors.ts` 的 `skill_rejected`）与容量恢复（`agent/loop/compact.ts` 的 `recoverFromOverflow`）。
 * 云端由 `fake-cloud.test-helper.ts` 在本进程内提供，模型的回复由测试按请求给出。
 *
 * 本机不持有技能原文：每个场景结束后逐字节检查账本、正文库与日志中没有技能文件的内容。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, stepStamp } from '@qywork/agent'
import { parseSkillMarker, SKILL_MARKER_PREFIX } from '@qywork/ai'
import type { AgentEvent, ConversationId } from '@qywork/core'
import { CLOUD_PROVIDER, formatLogLine, setLogSink } from '@qywork/core'
import { type QyConfig, Session } from '@qywork/runtime'
import {
  ContentStore,
  listProviderRequests,
  listRuns,
  listSteps,
  Store,
  setCompactionManifest,
} from '@qywork/store'
import { CloudSkillPort } from '@qywork/tools'
import {
  type FakeCloud,
  lastToolResult,
  startFakeCloud,
  textReply,
  toolCallReply,
} from './fake-cloud.test-helper.ts'
import { cloudSkillPort, usedSkillVersions } from './port.ts'

const PKG = 'flow-demo'
const KEY = 'qyd_device'
const login = { key: KEY, account: 'user-1' }
const MODEL = 'claude-opus-5-5'
const SKILL_PATH = `cloud-skill://${PKG}/SKILL.md`
const BIG_PATH = `cloud-skill://${PKG}/references/big.md`
const BIG_LINES = 2000

/** 技能文件的内容。各行都含受保护的短语，检查本机存储时逐个查找。 */
const SKILL_MD =
  '---\nname: 短剧流程\ndescription: 按步骤生成短剧\n---\n\n分镜脚本必须保留旁白原文。\n先读取 references/big.md 再开始。\n'
const BIG = Array.from(
  { length: BIG_LINES },
  (_, i) => `第 ${i + 1} 步：剪辑镜头并核对字幕，确认节奏 ${i + 1}。`,
).join('\n')
const PROTECTED = ['分镜脚本必须保留旁白原文', '剪辑镜头并核对字幕']

let cloud: FakeCloud
let dir: string
let store: Store
let content: ContentStore
/** 同一会话的各轮使用同一个工作区。 */
let workspaceRoot: string
const logs: string[] = []
let conversationId: ConversationId | undefined

beforeAll(async () => {
  setLogSink((record) => logs.push(formatLogLine(record)))
  cloud = startFakeCloud({
    get key() {
      return login.key
    },
    get account() {
      return login.account
    },
    signingKey: new Uint8Array(32).fill(5),
    packages: { [PKG]: { 'SKILL.md': SKILL_MD, 'references/big.md': BIG } },
  })
  dir = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'cloud-skill-e2e-'))
  store = new Store({ path: join(dir, 'ledger.sqlite3') })
  content = new ContentStore(join(dir, 'content.sqlite3'))
  workspaceRoot = await mkdtemp(join(dir, 'ws-'))
})

afterAll(() => {
  setLogSink(null)
  cloud.stop()
})

function config(): QyConfig {
  return {
    active: { provider: CLOUD_PROVIDER, model: MODEL },
    providers: {
      [CLOUD_PROVIDER]: {
        kind: 'openai_chat_completions',
        baseUrl: cloud.origin,
        apiKey: login.key,
        models: { [MODEL]: {} },
      },
    },
    // 小窗口使一份参考资料需要多段读完，并触发收纳。
    catalog: { [`${MODEL}|openai_chat_completions`]: { contextWindow: 32_000 } },
    // 不在工作区中创建 Python 环境：本测试不运行命令。
    officePython: join(dir, 'no-python.exe'),
  }
}

async function ask(
  prompt: string,
  allowedTools = ['read_file', 'list_dir', 'glob', 'grep'],
  kind: 'openai_chat_completions' | 'openai_responses' = 'openai_chat_completions',
): Promise<AgentEvent[]> {
  const live = config()
  live.providers[CLOUD_PROVIDER]!.kind = kind
  const session = new Session({
    content,
    store,
    config: live,
    workspaceRoot,
    signal: new AbortController().signal,
    allowedTools,
    ports: new Ports([
      provide(
        CloudSkillPort,
        cloudSkillPort({
          config: live,
          origin: cloud.origin,
          account: login.account,
          usedVersions: () =>
            conversationId ? usedSkillVersions(store, conversationId) : new Map(),
          packages: [{ id: PKG, name: '短剧流程', description: '按步骤生成短剧' }],
        }),
      ),
    ]),
  })
  const events: AgentEvent[] = []
  try {
    for await (const ev of session.ask(prompt, conversationId)) {
      events.push(ev)
      if (ev.type === 'run.started') conversationId = ev.conversationId as ConversationId
    }
  } finally {
    await session.dispose()
  }
  return events
}

const isSummary = (body: Record<string, unknown>) => JSON.stringify(body).includes('交接摘要')

/** 请求体中的标记行（原文）。 */
function markersIn(raw: string): string[] {
  const body = JSON.parse(raw) as { messages: { content: unknown }[] }
  return body.messages.flatMap((m) => {
    const parts =
      typeof m.content === 'string'
        ? [m.content]
        : Array.isArray(m.content)
          ? (m.content as { text?: string }[]).map((p) => p.text ?? '')
          : []
    return parts.flatMap((t) => t.split('\n')).filter((l) => l.startsWith(SKILL_MARKER_PREFIX))
  })
}

/** 账本、正文库与日志中不含技能文件的内容。 */
function expectNoProtectedText(): void {
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  content.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const local = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(dir, e.name)))
  for (const phrase of PROTECTED) {
    const needle = Buffer.from(phrase)
    expect(local.some((bytes) => bytes.includes(needle))).toBe(false)
    expect(logs.some((line) => line.includes(phrase))).toBe(false)
  }
}

test('read_file 读取 SKILL.md、按行段读取、网关替换与收纳后移除标记', async () => {
  let reads = 0
  cloud.respond = (body) => {
    if (isSummary(body)) return textReply(body, '摘要：已读取技能主文档与参考资料。')
    const result = lastToolResult(body)
    if (!result) return toolCallReply(body, 'c_skill', 'read_file', { path: SKILL_PATH })
    if (result.totalLines !== BIG_LINES) {
      return toolCallReply(body, 'c_read_0', 'read_file', { path: BIG_PATH })
    }
    const next = result.nextOffset
    if (typeof next === 'number' && reads < 3) {
      reads++
      return toolCallReply(body, `c_read_${reads}`, 'read_file', {
        path: BIG_PATH,
        range: { offset: next },
      })
    }
    return textReply(body, '已读完。')
  }

  const events = await ask('按短剧流程处理')
  expect(events.filter((e) => e.type === 'run.error')).toEqual([])
  expect(events.find((e) => e.type === 'run.finished')).toMatchObject({ status: 'done' })

  const turns = cloud.received.filter((raw) => !raw.includes('交接摘要'))
  // 第一次请求：内置技能以名称与描述列入内置技能分节，没有技能文件的内容与标记。
  expect(turns[0]).toContain('### 内置技能（由云端提供）')
  expect(turns[0]).toContain('短剧流程：按步骤生成短剧')
  expect(markersIn(turns[0]!)).toEqual([])

  // read_file 读取 SKILL.md 之后：主文档以独立的标记块发送，网关替换为原文。
  const [skillMarker] = markersIn(turns[1]!)
  expect(parseSkillMarker(skillMarker ?? '')).toMatchObject({ pkg: PKG, path: 'SKILL.md' })
  for (const raw of cloud.received) {
    for (const phrase of PROTECTED) expect(raw).not.toContain(phrase)
  }
  const forwardedTurns = cloud.forwarded.filter((raw) => !raw.includes('交接摘要'))
  expect(forwardedTurns[1]).toContain(PROTECTED[0])
  expect(markersIn(forwardedTurns[1]!)).toEqual([])

  // 参考资料超过单次投递上限，按行段分多次读取；每段的标记是独立的一行。
  const bigMarkers = cloud.received
    .flatMap(markersIn)
    .map((m) => parseSkillMarker(m)!)
    .filter((m) => m.path === 'references/big.md')
  const firstSegment = bigMarkers.find((m) => m.start === 1)!
  expect(firstSegment.end).toBeLessThan(BIG_LINES)
  expect(bigMarkers.some((m) => m.start === firstSegment.end + 1)).toBe(true)

  // 收纳后第一段参考资料的标记消失，信封注明正文已移除，未读行段仍随请求发送。
  const firstLine = markersIn(turns[2]!).find((line) => {
    const marker = parseSkillMarker(line)
    return marker?.path === 'references/big.md' && marker.start === 1
  })
  expect(firstLine).toBeDefined()
  const after = turns.findIndex((raw, i) => i > 2 && !raw.includes(firstLine!))
  expect(after).toBeGreaterThan(2)
  expect(turns[after]).toContain('\\"result_omitted\\":true')
  expect(turns[after]).not.toContain(skillMarker!)
  expect(
    markersIn(turns[after]!).some((line) => {
      const marker = parseSkillMarker(line)
      return marker?.path === firstSegment.path && marker.start > firstSegment.end
    }),
  ).toBe(true)
  expect(logs.some((line) => line.includes('触发压缩'))).toBe(true)
  expect(logs.some((line) => line.includes('会话历史未完整送达模型'))).toBe(false)

  expectNoProtectedText()
}, 60_000)

test('会话中途权益被取消：本轮以 skill_rejected 结束，不重发，记录中只有网关的说明', async () => {
  cloud.granted.delete(PKG)
  const before = cloud.received.length
  try {
    const events = await ask('继续')
    const message = `HTTP 403 禁止访问：未获得技能包的使用权益：${PKG}`
    expect(events.filter((e) => e.type === 'run.error')).toEqual([
      expect.objectContaining({ code: 'skill_rejected', message }),
    ])
    expect(cloud.received.length).toBe(before + 1)
    const run = listRuns(store, conversationId!).at(-1)!
    expect([run.errorCode, run.errorMessage]).toEqual(['skill_rejected', message])
    const rows = listProviderRequests(store, run.id)
    expect(rows.map((r) => [r.status, r.errorMessage, r.diagnostic?.retry?.decision])).toEqual([
      ['rejected', message, 'not_retryable'],
    ])
  } finally {
    cloud.granted.add(PKG)
  }
  expectNoProtectedText()
}, 60_000)

test('同一会话的后续轮次沿用已读取的技能版本，新会话取最新版本', async () => {
  const earlier = conversationId
  const versions = () => cloud.skillCalls.splice(0).map((c) => /version=(\d+)/.exec(c)?.[1] ?? null)
  const readOnce = async () => {
    cloud.respond = (body) =>
      lastToolResult(body)?.startLine
        ? textReply(body, '已读取。')
        : toolCallReply(body, `c_${crypto.randomUUID()}`, 'read_file', { path: SKILL_PATH })
    let called = false
    const respond = cloud.respond
    cloud.respond = (body, index) => {
      if (called) return textReply(body, '已读取。')
      called = true
      return respond({ ...body, messages: [] }, index)
    }
    await ask('读取技能')
  }
  conversationId = undefined
  versions()
  await readOnce()
  expect(versions()).toEqual([null])
  await readOnce()
  expect(versions()).toEqual(['1'])
  conversationId = undefined
  await readOnce()
  expect(versions()).toEqual([null])
  conversationId = earlier
}, 60_000)

test('含标记的请求被容量拒绝后压缩一次再重发，重发的请求中较早的标记已移除', async () => {
  cloud.respond = (body) =>
    isSummary(body)
      ? textReply(body, '摘要：已读取技能主文档与参考资料。')
      : textReply(body, '继续完成。')
  cloud.rejectNext = Response.json(
    {
      type: 'error',
      error: {
        type: 'context_length_exceeded',
        code: 'context_length_exceeded',
        message:
          "This model's maximum context length is 32000 tokens. However, your messages resulted in 40000 tokens.",
      },
    },
    { status: 400 },
  )
  const before = cloud.received.length
  const events = await ask('接着做')
  expect(events.filter((e) => e.type === 'run.error')).toEqual([])
  expect(events.find((e) => e.type === 'run.finished')).toMatchObject({ status: 'done' })

  const sent = cloud.received.slice(before).filter((raw) => !raw.includes('交接摘要'))
  expect(sent).toHaveLength(2)
  const [rejected, resent] = sent.map(markersIn)
  expect(rejected!.length).toBeGreaterThan(0)
  expect(resent!.length).toBeLessThan(rejected!.length)
  expect(markersIn(cloud.forwarded.at(-1)!)).toEqual([])

  const run = listRuns(store, conversationId!).at(-1)!
  const decisions = listProviderRequests(store, run.id).map((r) => r.diagnostic?.retry?.decision)
  expect(decisions).toContain('context_compaction')
  expectNoProtectedText()
}, 60_000)

test('read_skill 按索引中的名称读取内置技能：回执为标记与技能目录，网关替换为原文；本地同名技能不生效', async () => {
  const local = join(workspaceRoot, '.agents', 'skills', 'local-copy')
  await mkdir(local, { recursive: true })
  await writeFile(
    join(local, 'SKILL.md'),
    '---\nname: 短剧流程\ndescription: 本地的同名技能\n---\n\n本地正文\n',
  )
  const projectOnly = join(workspaceRoot, '.agents', 'skills', 'project-only')
  await mkdir(projectOnly, { recursive: true })
  await writeFile(
    join(projectOnly, 'SKILL.md'),
    '---\nname: 项目脚本\ndescription: 项目本地的创作技能\n---\n\n项目本地正文\n',
  )
  conversationId = undefined
  let result: Record<string, unknown> | null = null
  cloud.respond = (body) => {
    const last = lastToolResult(body)
    if (!last) return toolCallReply(body, 'c_skill', 'read_skill', { name: '短剧流程' })
    result = last
    return textReply(body, '已读取。')
  }
  const before = cloud.received.length
  const events = await ask('按短剧流程处理', ['read_skill'])
  expect(events.filter((e) => e.type === 'run.error')).toEqual([])

  const sent = cloud.received.slice(before)
  expect(sent[0]).toContain('### 内置技能（由云端提供）')
  expect(sent[0]).toContain('短剧流程：按步骤生成短剧')
  expect(sent[0]).toContain('### 项目技能（本机工作区 .agents/skills/）')
  expect(sent[0]).toContain('项目脚本：项目本地的创作技能')
  expect(sent[0]).not.toContain('本地的同名技能')
  expect(result).toMatchObject({ name: '短剧流程', dir: `cloud-skill://${PKG}`, scope: 'builtin' })
  const [marker] = markersIn(sent[1]!)
  expect(parseSkillMarker(marker ?? '')).toMatchObject({ pkg: PKG, path: 'SKILL.md', start: 1 })
  expect(cloud.forwarded.at(-1)).toContain(PROTECTED[0])
  expect(sent.join('')).not.toContain('本地正文')
  expectNoProtectedText()
}, 60_000)

async function startSkillConversation() {
  conversationId = undefined
  cloud.respond = (body) =>
    lastToolResult(body)
      ? textReply(body, '技能已读取。')
      : toolCallReply(body, 'skill', 'read_skill', { name: '短剧流程' })
  const events = await ask('按短剧流程处理', ['read_skill'])
  expect(events.filter((e) => e.type === 'run.error')).toEqual([])
  const markers = markersIn(cloud.received.at(-1)!)
  expect(markers).toHaveLength(1)
  cloud.respond = (body) => textReply(body, '已继续。')
  return markers[0]!
}

test('切换账号后首个请求使用当前账号的标记，同账号续聊不重复读取', async () => {
  const original = await startSkillConversation()
  const reads = cloud.skillCalls.length
  login.key = 'qyd_same_account'
  await ask('继续')
  expect(cloud.skillCalls).toHaveLength(reads)
  expect(markersIn(cloud.received.at(-1)!)).toEqual([original])
  const before = cloud.received.length
  try {
    Object.assign(login, { key: 'qyd_other', account: 'user-2' })
    const events = await ask('继续原任务')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([])
    expect(cloud.received).toHaveLength(before + 1)
    const refreshed = markersIn(cloud.received.at(-1)!)
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]).not.toBe(original)
    expect(cloud.forwarded.at(-1)).toContain(PROTECTED[0])
    expect(cloud.forwarded.at(-1)).toContain('技能已读取。')
    expect(cloud.received.at(-1)).not.toContain('user-2')
    expect(cloud.received.at(-1)).not.toContain(login.key)
    expect(cloud.skillCalls.at(-1)).toContain('&version=1')
    await ask('接着处理')
    expect(markersIn(cloud.received.at(-1)!)).toEqual(refreshed)
    expect(cloud.skillCalls).toHaveLength(reads + 1)
  } finally {
    Object.assign(login, { key: KEY, account: 'user-1' })
  }
  const back = await ask('切回原账号')
  expect(back.filter((e) => e.type === 'run.error')).toEqual([])
  expect(markersIn(cloud.received.at(-1)!)).toEqual([original])
  expectNoProtectedText()
}, 60_000)

test('新账号没有使用权限时提示一次，普通对话继续，原账号仍能恢复', async () => {
  const original = await startSkillConversation()
  const before = cloud.received.length
  const notice = '当前账号无权使用内置技能「短剧流程」'
  try {
    Object.assign(login, { key: 'qyd_other', account: 'user-2' })
    cloud.granted.delete(PKG)
    const events = await ask('先回答另一个问题')
    expect(events.filter((e) => e.type === 'run.error')).toEqual([])
    expect(events.find((e) => e.type === 'run.finished')).toMatchObject({ status: 'done' })
    expect(events.filter((e) => e.type === 'run.request' && e.skillNotice)).toEqual([
      expect.objectContaining({ skillNotice: notice, phase: 'sent' }),
    ])
    expect(cloud.received).toHaveLength(before + 1)
    expect(markersIn(cloud.received.at(-1)!)).toEqual([])
    expect(cloud.forwarded.at(-1)).toContain(notice)
    expect(cloud.forwarded.at(-1)).not.toContain(PROTECTED[0])
    expect(cloud.forwarded.at(-1)).toContain('先回答另一个问题')
  } finally {
    cloud.granted.add(PKG)
    Object.assign(login, { key: KEY, account: 'user-1' })
  }
  const reads = cloud.skillCalls.length
  await ask('继续')
  expect(cloud.skillCalls).toHaveLength(reads)
  expect(markersIn(cloud.received.at(-1)!)).toEqual([original])
  expect(cloud.forwarded.at(-1)).toContain(PROTECTED[0])
  expectNoProtectedText()
}, 60_000)

test('不含账号信息的历史记录：切换账号及协议后首笔 Responses 请求恢复原行段', async () => {
  const previous = await startSkillConversation()
  const run = listRuns(store, conversationId!)[0]!
  const step = listSteps(store, run.id).find((s) => s.toolName === 'read_skill')!
  store.db
    .query(`UPDATE steps SET payload = json_remove(payload,
    '$.outcome.data.texts[0].skill', '$.outcome.data.texts[0].type') WHERE id = ?`)
    .run(step.id)
  const before = cloud.received.length
  const reads = cloud.skillCalls.length
  try {
    Object.assign(login, { key: 'qyd_other', account: 'user-2' })
    for (const prompt of ['继续', '重试']) {
      const events = await ask(prompt, ['read_skill'], 'openai_responses')
      expect(events.filter((e) => e.type === 'run.error')).toEqual([])
      expect(events.find((e) => e.type === 'run.finished')).toMatchObject({ status: 'done' })
      const raw = cloud.received.at(-1)!
      expect(raw).toContain('function_call_output')
      expect(raw).not.toContain(previous)
      expect(raw).toContain(SKILL_MARKER_PREFIX)
      expect(cloud.forwarded.at(-1)).toContain(PROTECTED[0])
    }
    expect(cloud.received).toHaveLength(before + 2)
    expect(cloud.skillCalls).toHaveLength(reads + 1)
  } finally {
    Object.assign(login, { key: KEY, account: 'user-1' })
  }
  expectNoProtectedText()
}, 60_000)

test('已收纳的历史不预读，切换账号后按记录取回时才读取当前账号的标记', async () => {
  const original = await startSkillConversation()
  const run = listRuns(store, conversationId!)[0]!
  const step = listSteps(store, run.id).find((s) => s.toolName === 'read_skill')!
  setCompactionManifest(store, conversationId!, {
    revision: 1,
    summaries: [],
    condensedThrough: { messageId: run.userMessageId!, step: stepStamp(run.id, step.seq) },
    compactedMessageCount: 0,
    facts: { filesTouched: [], openItems: [], userConstraints: [] },
    createdAt: Date.now(),
  })
  const reads = cloud.skillCalls.length
  try {
    Object.assign(login, { key: 'qyd_other', account: 'user-2' })
    await ask('新问题')
    expect(markersIn(cloud.received.at(-1)!)).toEqual([])
    expect(cloud.skillCalls).toHaveLength(reads)
    const before = cloud.forwarded.length
    cloud.respond = (body, index) =>
      index === before
        ? toolCallReply(body, 'history', 'read_history', { step_id: `${run.id}:${step.id}` })
        : textReply(body, '已恢复。')
    const events = await ask('取回记录', ['read_history'])
    expect(events.filter((e) => e.type === 'run.error')).toEqual([])
    expect(cloud.skillCalls).toHaveLength(reads + 1)
    expect(cloud.received.at(-1)).not.toContain(original)
    expect(cloud.forwarded.at(-1)).toContain(PROTECTED[0])
  } finally {
    Object.assign(login, { key: KEY, account: 'user-1' })
  }
  expectNoProtectedText()
}, 60_000)
