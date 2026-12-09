#!/usr/bin/env bun
/**
 * 一轮对话取证过程的真实模型重放。
 *
 * 把会话截断到该轮开始处，按当前源码的系统提示与工具定义（可用 `--patch` 替换其中的片段）向会话原用的模型线路
 * 发送真实请求；只读工具在快照工作区中真实执行，模型第一次修改文件、给出不再调用工具的答复或请求数达到上限时停止。
 * 用于比较提示词改动前后「第一次修改之前」的取证次数、文件数、请求数与耗时。
 *
 * 不修改主账本与工作区：主账本与正文库以 `VACUUM INTO` 复制到 `.tmp/explore-replay/`，每个样本再复制一份；
 * 修改文件的工具不执行（第一次调用即停止），命令只执行只读的查询命令，其余会改变状态的工具返回失败。
 * 快照工作区由调用方准备（按该轮开始前的提交 `git worktree add`），`--ws` 指向其中的仓库根。
 *
 *   bun run scripts/explore-replay.ts --run=<runId> --ws=<快照仓库根> --out=<名称> --dry
 *   bun run scripts/explore-replay.ts --run=<runId> --ws=<快照仓库根> --out=<名称> --samples=2 [--patch=<json 文件>]
 *   bun run scripts/explore-replay.ts --report=<名称>,<名称>
 *
 * `--patch` 文件是 JSON 数组 `[{ "where": "system" | "context" | "tool:<名称>", "old": "…", "new": "…" }]`，
 * 每一项的 old 必须在目标中恰好出现一次，否则直接报错：替换静默落空时，两组结果比较的是同一份提示词。
 *
 * `--manifest=clear`（默认）清除会话的压缩记录，按未压缩的历史发送；`keep` 沿用账本中最新一版压缩记录，
 * 只在该记录的摘要线与收纳线都位于该轮之前时有意义。
 *
 * `--at=<压缩步骤 id>` 从该轮中途的压缩点开始：只删除该步骤所在决策及之后的记录，历史停在之前最后一批工具结果处；
 * 与 `--manifest=clear` 合用时只适用于会话内第一次压缩（首次压缩之前没有可沿用的历史摘要）。
 * `--percent=<比例>` 指定触发比例，使压缩在原压缩点触发；省略时按配置。
 * 环境变量 `REPLAY_ROOT` 指定账本快照目录，多个工作树可共用同一份快照。
 *
 * 压缩与应用相同：超过触发线时用同一模型与档位写摘要（`RuntimeCompaction` + `makeSummarizer`）。
 * 该轮开始时已超过触发线的场景先执行一次 `--precompact`：只完成发送前的压缩、不发出请求，结果另存为场景账本；
 * 之后各样本以 `--scene` 从同一份压缩结果开始，基线与候选的起点相同。
 *
 *   bun run scripts/explore-replay.ts --run=<runId> --ws=<快照仓库根> --precompact
 *   bun run scripts/explore-replay.ts --run=<runId> --ws=<快照仓库根> --scene --out=<名称> --samples=2
 */

import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { appendFile, mkdir, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  AgentLoop,
  type CompactionPort,
  type LoopPersistence,
  Ports,
  provide,
  runDensity,
  TodoPort,
  type ToolContextBase,
  ToolRegistry,
  type ToolSpec,
} from '@qywork/agent'
import {
  buildAdapter,
  estimateMessages,
  type LlmAdapter,
  modelContextPolicy,
  type ProviderProfile,
  type WireMessage,
} from '@qywork/ai'
import type { Attachment, ConversationId, MessageId, RunId } from '@qywork/core'
import {
  buildHistory,
  compactPercentFor,
  dataPath,
  listMediaModels,
  loadConfig,
  type ModelRef,
  makeSummarizer,
  type QyConfig,
  RuntimeCompaction,
  RuntimeSink,
  resolveModel,
} from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  conversationRejectsImages,
  getConversation,
  getRun,
  getWorkspace,
  latestTodos,
  Store,
} from '@qywork/store'
import {
  FileReadPort,
  HistoryPort,
  registerToolCatalog,
  SearchPort,
  SkillSourcePaths,
  TodoBroadcast,
} from '@qywork/tools'
import { makeSearchPort } from '../packages/runtime/src/search/port.ts'
import { withAttachments } from '../packages/runtime/src/session/attachments.ts'
import { historyPortFor } from '../packages/runtime/src/session/history-port.ts'
import { makePersistence } from '../packages/runtime/src/session/persistence.ts'
import { buildSessionSystemPrompt } from '../packages/runtime/src/session.ts'
import { makeLoadToolTool } from '../packages/tools/src/tool-pool.ts'

const ROOT = process.env.REPLAY_ROOT ?? join(import.meta.dir, '..', '.tmp', 'explore-replay')
const LEDGER = join(ROOT, 'ledger.sqlite3')
const CONTENT = join(ROOT, 'ledger_content.sqlite3')
const NL = String.fromCharCode(10)
const STOP = '重放已停止'
const SAMPLE_TIMEOUT_MS = 60 * 60_000

/** 第一次调用即视为开始修改、停止重放的工具。 */
const EDIT_TOOLS = new Set(['edit_file', 'write_file'])
/** 真实执行的只读工具。 */
const READ_TOOLS = new Set([
  'read_file',
  'grep',
  'glob',
  'list_dir',
  'read_resource',
  'read_history',
  'read_memory',
  'read_skill',
  'web_fetch',
  'web_search',
])
/** 真实执行、但不计入取证次数的工具。 */
const BOOKKEEPING_TOOLS = new Set(['load_tool', 'write_todos'])
/** 回放只允许固定的快照查询，不接受额外 shell 语句、工作目录或文件写入参数。 */
const READ_ONLY_COMMANDS = new Set([
  'pwd',
  'git status --short',
  'git status -sb',
  'git diff --stat',
  'git rev-parse HEAD',
  'git ls-files',
])

interface Patch {
  where: string
  old: string
  new: string
}

interface CallRecord {
  request: number
  name: string
  args: string
  executed: boolean
}

interface RequestRecord {
  index: number
  startedAt: number
  endedAt: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  text: string
  tools: string[]
}

interface Result {
  sample: number
  stop: 'edit' | 'answer' | 'cap' | 'error' | 'timeout'
  error: string | null
  wallMs: number
  modelMs: number
  requests: RequestRecord[]
  calls: CallRecord[]
  firstEdit: string | null
  definition: string
  /** 截断点之前本会话已经读取过的文件。 */
  prior?: string[]
  /** 重放开始时这次压缩的记录。 */
  compaction?: unknown
}

/** 该轮的场景账本：发送前压缩完成后的会话状态。 */
function scenePath(runId: string): string {
  return join(ROOT, 'scenes', `${runId}.sqlite3`)
}

function line(s: string): void {
  process.stdout.write(s + NL)
}

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit?.slice(name.length + 3)
}

/** 主账本与正文库各复制一份一致的快照。已存在时沿用，基线与候选使用同一份数据。 */
function snapshot(): void {
  if (existsSync(LEDGER) && existsSync(CONTENT)) return
  const main = dataPath()
  for (const [from, to] of [
    [main, LEDGER],
    [contentPathFor(main), CONTENT],
  ] as const) {
    const db = new Database(from, { readonly: true })
    db.run(`VACUUM INTO '${to.replaceAll("'", "''")}'`)
    db.close()
  }
}

/**
 * 把会话截断到该轮开始处：之后的消息与 run、本轮的全部 step 删除。
 * 指定 `at` 时只删除该步骤之前最后一条工具记录之后的 step：压缩所在决策的正文与思考一并删除，重放从该决策重新请求。
 */
function truncate(
  store: Store,
  runId: string,
  manifest: 'clear' | 'keep',
  at?: string,
): ConversationId {
  const run = getRun(store, runId as RunId)
  if (!run) throw new Error(`账本中没有 run ${runId}`)
  const cid = run.conversationId
  const bound = run.messageIdUpperBound ?? run.userMessageId
  let cutoffTime = run.createdAt
  let keepThrough = -1
  if (at) {
    const point = store.db
      .query<{ seq: number; created_at: number; rev: number }, [string, string]>(
        "SELECT seq, created_at, json_extract(payload,'$.manifestRevision') AS rev FROM steps WHERE id = ? AND run_id = ? AND kind='compaction' AND status='success'",
      )
      .get(at, runId)
    if (!point) throw new Error(`run ${runId} 中没有步骤 ${at}`)
    if (manifest !== 'clear' || point.rev !== 1)
      throw new Error('--at 只支持会话首次压缩的原始历史')
    cutoffTime = point.created_at
    const last = store.db
      .query<{ seq: number | null }, [string, number]>(
        "SELECT MAX(seq) AS seq FROM steps WHERE run_id = ? AND seq < ? AND kind = 'tool_action'",
      )
      .get(runId, point.seq)
    if (last?.seq == null) throw new Error(`步骤 ${at} 之前没有工具记录`)
    keepThrough = last.seq
  }
  store.tx(() => {
    store.db
      .query('DELETE FROM runs WHERE conversation_id = ? AND created_at > ?')
      .run(cid, run.createdAt)
    if (bound) {
      store.db.query('DELETE FROM messages WHERE conversation_id = ? AND id > ?').run(cid, bound)
    }
    store.db
      .query('DELETE FROM provider_requests WHERE run_id = ? AND created_at >= ?')
      .run(runId, cutoffTime)
    store.db.query('DELETE FROM steps WHERE run_id = ? AND seq > ?').run(runId, keepThrough)
    if (manifest === 'clear') {
      store.db.query('UPDATE conversations SET compaction_manifest = NULL WHERE id = ?').run(cid)
    }
  })
  return cid as ConversationId
}

/** 会话中已保留的记录里成功读取过的文件。 */
function priorReads(store: Store, cid: string): string[] {
  return store.db
    .query<{ path: string | null }, [string]>(
      "SELECT DISTINCT json_extract(s.payload, '$.args.path') AS path FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.conversation_id = ? AND s.tool_name = 'read_file' AND s.status = 'success'",
    )
    .all(cid)
    .map((row) => row.path)
    .filter((path): path is string => !!path)
}

/** 会话记录的接口配置了该模型时使用它；会话中途换过模型时，按模型 id 查找所属接口。 */
function targetFor(config: QyConfig, provider: string, model: string): ModelRef | string {
  return config.providers[provider]?.models[model] ? { provider, model } : model
}

function profileFor(config: QyConfig, target: ModelRef | string): ProviderProfile {
  const stored = resolveModel(config, target)
  if (!stored) throw new Error(`配置中没有模型 ${JSON.stringify(target)}`)
  return {
    kind: stored.kind,
    apiKey: stored.apiKey ?? '',
    model: stored.model,
    ...(stored.baseUrl ? { baseUrl: stored.baseUrl } : {}),
    ...(stored.headers ? { headers: stored.headers } : {}),
    ...(stored.spec ? { spec: stored.spec } : {}),
    ...(stored.transport ? { transport: stored.transport } : {}),
  }
}

/** 在目标文本中做一次替换；old 不是恰好出现一次时报错。 */
function replaceOnce(text: string, p: Patch, label: string): string {
  const count = text.split(p.old).length - 1
  if (count !== 1) throw new Error(`替换 ${label} 的片段出现 ${count} 次：${p.old.slice(0, 60)}`)
  return text.replace(p.old, () => p.new)
}

function applyContextPatch(history: WireMessage[], p: Patch): WireMessage[] {
  const hits = history.filter(
    (m) => m.role === 'context' && typeof m.content === 'string' && m.content.includes(p.old),
  )
  if (hits.length !== 1)
    throw new Error(`上下文中的片段出现在 ${hits.length} 条消息中：${p.old.slice(0, 60)}`)
  return history.map((m) =>
    m === hits[0] ? { ...m, content: replaceOnce(m.content as string, p, '上下文') } : m,
  )
}

function shortArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args).slice(0, 240)
}

/**
 * 工具表：注册与应用相同的完整目录（含按需工具），只替换执行实现。
 * 只读工具真实执行；修改文件的工具第一次调用即停止；其余会改变状态或依赖界面的工具返回失败，不执行。
 */
function replayRegistry(
  config: QyConfig,
  savedRoot: string,
  patches: Patch[],
  onCall: (spec: ToolSpec, args: Record<string, unknown>, executed: boolean) => void,
  onEdit: (spec: ToolSpec, args: Record<string, unknown>) => void,
): ToolRegistry {
  const catalog = new ToolRegistry()
  registerToolCatalog(
    catalog,
    config.mediaEnabled !== false
      ? [...new Set(listMediaModels(config).map((m) => m.output))]
      : null,
  )
  const registry = new ToolRegistry()
  for (const original of catalog.list()) {
    let spec = original
    for (const p of patches.filter((x) => x.where === `tool:${original.name}`)) {
      spec = { ...spec, description: replaceOnce(spec.description, p, original.name) }
    }
    if (spec.name === 'load_tool') {
      registry.register(makeLoadToolTool(registry))
      continue
    }
    const run = spec.fn
    registry.register({
      ...spec,
      fn: async (args, ctx) => {
        if (EDIT_TOOLS.has(spec.name)) {
          onCall(spec, args, false)
          onEdit(spec, args)
          return { status: 'failure', executed: false, message: STOP }
        }
        const command = spec.name === 'run_command' ? String(args.command ?? '') : ''
        const allowed =
          READ_TOOLS.has(spec.name) ||
          BOOKKEEPING_TOOLS.has(spec.name) ||
          (spec.name === 'run_command' &&
            READ_ONLY_COMMANDS.has(command.trim()) &&
            args.cwd == null &&
            args.probe_url == null &&
            args.files == null &&
            args.background !== true)
        if (!allowed) {
          onCall(spec, args, false)
          return {
            status: 'failure',
            executed: false,
            message: '重放环境不执行该操作：只执行读取文件、检索与只读的查询命令',
          }
        }
        if (['read_file', 'grep', 'glob', 'list_dir'].includes(spec.name)) {
          const root = realpathSync(ctx.workspaceRoot)
          const path = typeof args.path === 'string' ? args.path : '.'
          const sub = isAbsolute(path) ? relative(savedRoot, path) : path
          const target = resolve(root, sub)
          const rel = relative(root, existsSync(target) ? realpathSync(target) : target)
          if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
            onCall(spec, args, false)
            return { status: 'failure', executed: false, message: '快照中没有该路径' }
          }
          onCall(spec, args, true)
          return run({ ...args, path: target }, ctx)
        }
        onCall(spec, args, true)
        return run(args, ctx)
      },
    })
  }
  return registry
}

async function replay(
  config: QyConfig,
  runId: string,
  workspaceRoot: string,
  manifest: 'clear' | 'keep',
  patches: Patch[],
  dir: string,
  sample: number,
  maxRequests: number,
  dry: boolean,
  source: string,
  precompact: boolean,
  at?: string,
  percent?: number,
): Promise<Result> {
  const ledger = join(dir, `ledger-${sample}.sqlite3`)
  copyFileSync(source, ledger)
  const store = new Store({ path: ledger })
  const content = new ContentStore(CONTENT)
  try {
    const cid = truncate(store, runId, manifest, at)
    const prior = priorReads(store, cid)
    let compactionRecord: unknown = null
    const conversation = getConversation(store, cid)
    const run = getRun(store, runId as RunId)
    if (!conversation || !run) throw new Error(`账本中没有 ${runId}`)
    const target = targetFor(config, conversation.provider, run.model)
    const resolved = resolveModel(config, target)
    const adapter = buildAdapter(profileFor(config, target))
    const spec = adapter.spec

    const abort = new AbortController()
    let stop: Result['stop'] | null = null
    const calls: CallRecord[] = []
    const requests: RequestRecord[] = []
    let firstEdit: string | null = null
    // 一个样本需要数十分钟，结果只在结束时写入；中途进度只能从该文件查看。
    const progress = join(dir, `progress-${sample}.log`)
    const log = (s: string) =>
      appendFile(progress, `${new Date().toISOString().slice(11, 19)} ${s}${NL}`).catch(() => {})
    const halt = (reason: Result['stop']) => {
      stop ??= reason
      abort.abort(new Error(STOP))
    }
    const ws = getWorkspace(store, conversation.workspaceId)
    if (!ws) throw new Error('账本中没有该会话的工作区')
    const registry = replayRegistry(
      config,
      ws.rootPath,
      patches,
      (s, args, executed) => {
        calls.push({ request: requests.length, name: s.name, args: shortArgs(args), executed })
        void log(`  ${executed ? '' : '× '}${s.name} ${shortArgs(args).slice(0, 160)}`)
      },
      (s, args) => {
        firstEdit ??= `${s.name} ${String(args.path ?? '')}`
        halt('edit')
      },
    )
    let systemPrompt = buildSessionSystemPrompt(registry, spec)
    for (const p of patches.filter((x) => x.where === 'system')) {
      systemPrompt = replaceOnce(systemPrompt, p, '系统提示')
    }

    const preserveAssistantReasoning = spec.chatReasoningProtocol !== 'standard'
    const bound = (run.messageIdUpperBound ?? run.userMessageId) as MessageId | null
    let history: WireMessage[] = await buildHistory(
      store,
      cid,
      bound,
      (text, list) => withAttachments(workspaceRoot, text, list as Attachment[]),
      { preserveAssistantReasoning },
    )
    for (const p of patches.filter((x) => x.where === 'context')) {
      history = applyContextPatch(history, p)
    }
    const definition = Bun.hash(
      `${systemPrompt}${NL}${JSON.stringify(registry.schemas())}${NL}${JSON.stringify(patches)}`,
    ).toString(16)

    if (dry) {
      const density = runDensity(adapter)
      line(
        `模型 ${spec.id}（${resolved?.provider ?? conversation.provider}），思考档位 ${resolved?.effort ?? '默认'}`,
      )
      line(
        `工具 ${registry.list().length} 个，系统提示 ${systemPrompt.length} 字，定义指纹 ${definition}`,
      )
      line(`历史 ${history.length} 条，估算 ${estimateMessages(history, density)} token`)
      for (const m of history.filter((x) => x.role === 'context')) {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        line(
          `  context[${m._group ?? ''}] ${text.length} 字：${text.slice(0, 120).replace(/\s+/g, ' ')}`,
        )
      }
      const last = history.at(-1)
      line(
        `最后一条（${last?.role}）：${String(typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content)).slice(0, 200)}`,
      )
      return {
        sample,
        stop: 'answer',
        error: null,
        wallMs: 0,
        modelMs: 0,
        requests: [],
        calls: [],
        firstEdit: null,
        definition,
      }
    }

    const replayRunId = run.id
    // 与应用的装配相同（`session/turn/drive.ts`）：摘要使用本轮的模型规格与档位。
    const runtimeCompaction = new RuntimeCompaction({
      store,
      conversationId: cid,
      workspaceRoot,
      messageIdUpperBound: bound,
      // 正文登记行引用 runs 表：重放的 run id 不在账本中，登记会因外键失败，按原 run 登记。
      summarySink: new RuntimeSink(store, content, runId as RunId),
      summarize: makeSummarizer({
        profile: () => profileFor(config, target),
        effort: () => resolved?.effort,
        signal: abort.signal,
      }),
      preserveAssistantReasoning,
      pruneOldTurnReasoning: modelContextPolicy(spec).reasoning.prunableOnRebuild,
    })
    const compaction: CompactionPort = runtimeCompaction

    const recording: LlmAdapter = {
      ...(adapter.endpoint ? { endpoint: adapter.endpoint } : {}),
      kind: adapter.kind,
      spec,
      transmits: adapter.transmits,
      async *stream(req) {
        if (stop) throw new Error(STOP)
        // 场景准备只需发送前的压缩：第一次请求发出之前停止。
        if (precompact) {
          halt('answer')
          throw new Error(STOP)
        }
        if (requests.length >= maxRequests) {
          halt('cap')
          throw new Error(STOP)
        }
        const rec: RequestRecord = {
          index: requests.length + 1,
          startedAt: Date.now(),
          endedAt: 0,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          text: '',
          tools: [],
        }
        requests.push(rec)
        try {
          for await (const ev of adapter.stream(req)) {
            if (ev.type === 'text_delta') rec.text += ev.delta
            if (ev.type === 'tool_calls') rec.tools.push(...ev.calls.map((c) => c.name))
            if (ev.type === 'usage') {
              rec.inputTokens = ev.usage.inputTokens
              rec.cachedTokens = ev.usage.cachedTokens ?? 0
              rec.outputTokens = ev.usage.outputTokens
            }
            yield ev
          }
        } finally {
          rec.endedAt = Date.now()
          void log(
            `请求 ${rec.index}：${((rec.endedAt - rec.startedAt) / 1000).toFixed(1)} 秒，输入 ${rec.inputTokens}（缓存 ${rec.cachedTokens}），工具 ${rec.tools.join(',') || '无'}${rec.text.trim() ? `，正文：${rec.text.trim().slice(0, 120).replace(/\s+/g, ' ')}` : ''}`,
          )
        }
      },
    }

    const lastSeq = store.db
      .query<{ seq: number }, [string]>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM steps WHERE run_id = ?',
      )
      .get(run.id)!.seq
    const ledgerWrites = makePersistence({
      opts: { store, content, config, workspaceRoot, signal: abort.signal },
      seqCounter: new Map([[run.id, lastSeq]]),
    })
    let failure: string | null = null
    const lastTurn = store.db
      .query<{ n: number }, [string]>(
        'SELECT COALESCE(MAX(turn_index),-1) AS n FROM provider_requests WHERE run_id=?',
      )
      .get(run.id)!.n
    const persist: LoopPersistence = {
      ...ledgerWrites,
      openRequest: (row) =>
        ledgerWrites.openRequest({ ...row, turnIndex: row.turnIndex + lastTurn + 1 }),
      recordCompaction: (id, n, payload) => {
        ledgerWrites.recordCompaction(id, n, payload)
        if (payload.phase === 'done') compactionRecord ??= payload
        void log(`压缩：${JSON.stringify(payload)}`)
      },
      settleRequest: (...args) => {
        ledgerWrites.settleRequest(...args)
        const [, status, , code, , message] = args
        if (status !== 'received' && !String(message ?? '').includes(STOP)) {
          failure = `${status} ${code ?? ''} ${message ?? ''}`.trim()
        }
      },
    }
    const imagesRejected = conversationRejectsImages(
      store,
      cid,
      resolved?.provider ?? conversation.provider,
      spec.id,
    )
    const reads = new Map<string, string>()
    const cloudRoot = resolve(workspaceRoot, '..', 'qywork-cloud')
    const makeToolContext = (id: RunId): ToolContextBase => ({
      workspaceRoot,
      conversationId: cid,
      runId: id,
      model: run.model,
      contextWindow: spec.contextWindow,
      density: runDensity(adapter),
      vision: spec.vision,
      ...(adapter.transmits.mediaUploadAbove !== undefined
        ? { videoUploadAbove: adapter.transmits.mediaUploadAbove }
        : {}),
      ...(imagesRejected ? { imagesRejected: true as const } : {}),
      state: new Map(),
      signal: abort.signal,
      sink: new RuntimeSink(store, content, runId as RunId),
      port: new Ports([
        provide(FileReadPort, {
          seen: (path: string) => reads.get(path) ?? null,
          mark: (path: string, hash: string) => {
            reads.set(path, hash)
          },
        }),
        provide(TodoPort, { read: (r: RunId) => latestTodos(store, cid, r) }),
        provide(TodoBroadcast, () => {}),
        provide(HistoryPort, historyPortFor(store, content, cid)),
        provide(SearchPort, makeSearchPort(config)),
        provide(SkillSourcePaths, () => []),
      ]).get,
      ...(existsSync(cloudRoot) ? { additionalDirectories: [cloudRoot] } : {}),
      requestPermission: async () => ({ allowed: true }),
    })
    const loop = new AgentLoop({
      adapter: recording,
      registry,
      systemPrompt,
      makeToolContext,
      persist,
      compaction,
    })
    const startedAt = Date.now()
    const timer = setTimeout(() => {
      stop ??= 'timeout'
      abort.abort(new Error(STOP))
    }, SAMPLE_TIMEOUT_MS)
    try {
      for await (const ev of loop.run({
        runId: replayRunId,
        history,
        compactPercent: percent ?? compactPercentFor(config, spec),
        ...(resolved?.effort ? { effort: resolved.effort } : {}),
        // 各方案并行重放同一会话时按 `REPLAY_TAG` 区分缓存键，互不共用上游缓存。
        cacheKey: `${cid}-replay-${process.env.REPLAY_TAG ?? ''}${sample}-${definition}`,
        signal: abort.signal,
        ...(bound ? { userMessageId: bound } : {}),
        ...(imagesRejected ? { imagesRejected: true as const } : {}),
      })) {
        if (ev.type === 'run.error' && !String(ev.message).includes(STOP)) failure = ev.message
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!message.includes(STOP)) failure = message
    } finally {
      clearTimeout(timer)
    }
    const finalStop: Result['stop'] = stop ?? (failure ? 'error' : 'answer')
    return {
      sample,
      stop: finalStop,
      error: failure,
      wallMs: Date.now() - startedAt,
      modelMs: requests.reduce((s, r) => s + (r.endedAt - r.startedAt), 0),
      requests,
      calls,
      firstEdit,
      definition,
      prior,
      compaction: compactionRecord,
    }
  } finally {
    store.close()
  }
}

/** 一个样本的统计：第一次修改之前的取证次数、读取的不同文件数、同一文件的重复读取、请求数与耗时。 */
function summarize(r: Result) {
  const reads = r.calls.filter(
    (c) => READ_TOOLS.has(c.name) || (c.name === 'run_command' && c.executed),
  )
  const paths = reads
    .filter((c) => c.name === 'read_file')
    .map((c) =>
      String((JSON.parse(c.args.length < 240 ? c.args : '{}') as { path?: string }).path ?? '?'),
    )
  const distinct = new Set(paths)
  const prior = new Set(r.prior ?? [])
  const byTool = new Map<string, number>()
  for (const c of reads) byTool.set(c.name, (byTool.get(c.name) ?? 0) + 1)
  const firstText = r.requests[0]?.text.trim() ?? ''
  return {
    stop: r.stop,
    requests: r.requests.length,
    reads: reads.length,
    readFile: paths.length,
    distinctFiles: distinct.size,
    repeatReads: paths.length - distinct.size,
    priorRereads: paths.filter((p) => prior.has(p)).length,
    byTool: Object.fromEntries(byTool),
    wallMin: +(r.wallMs / 60_000).toFixed(1),
    modelMin: +(r.modelMs / 60_000).toFixed(1),
    inputTokens: r.requests.reduce((s, x) => s + x.inputTokens, 0),
    cachedTokens: r.requests.reduce((s, x) => s + x.cachedTokens, 0),
    answeredFirst: firstText.length > 0,
    firstText: firstText.slice(0, 160),
    firstEdit: r.firstEdit,
  }
}

function report(names: string[]): void {
  for (const name of names) {
    const file = join(ROOT, name, 'results.jsonl')
    if (!existsSync(file)) {
      line(`${name}：没有结果`)
      continue
    }
    const rows = readFileSync(file, 'utf8')
      .split(NL)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Result)
    line(`## ${name}（定义指纹 ${[...new Set(rows.map((r) => r.definition))].join(', ')}）`)
    for (const r of rows) {
      const s = summarize(r)
      line(
        `  #${r.sample} 停止于 ${s.stop}${r.error ? `（${r.error.slice(0, 100)}）` : ''}：请求 ${s.requests}，取证 ${s.reads}（读文件 ${s.readFile}，不同文件 ${s.distinctFiles}，重复 ${s.repeatReads}，重读压缩前已读 ${s.priorRereads}），` +
          `耗时 ${s.wallMin} 分（模型 ${s.modelMin} 分），输入 ${s.inputTokens}（缓存 ${s.cachedTokens}），先回答 ${s.answeredFirst ? '是' : '否'}`,
      )
      line(`     ${JSON.stringify(s.byTool)} 第一次修改：${s.firstEdit ?? '无'}`)
      if (r.compaction) line(`     压缩：${JSON.stringify(r.compaction).slice(0, 300)}`)
      if (s.firstText) line(`     首次正文：${s.firstText.replace(/\s+/g, ' ')}`)
    }
  }
}

async function main(): Promise<void> {
  const reportOf = arg('report')
  if (reportOf) return report(reportOf.split(','))
  const runId = arg('run')
  const ws = arg('ws')
  const out = arg('out')
  if (!runId || !ws) throw new Error('用法见文件头：--run、--ws 必填')
  // 输出目录在运行前整体删除：名称带分隔符或 `..` 时，`--out=../..` 指向仓库根目录。
  if (out && /[/\\]|\.\./.test(out)) throw new Error(`--out 只接受单个名称：${out}`)
  const workspaceRoot = resolve(ws)
  if (!existsSync(workspaceRoot)) throw new Error(`快照工作区不存在：${workspaceRoot}`)
  const precompact = process.argv.includes('--precompact')
  const fromScene = process.argv.includes('--scene')
  // 场景账本中的压缩记录就是该轮的起点，必须沿用。
  const manifest = fromScene || arg('manifest') === 'keep' ? 'keep' : 'clear'
  const patchFile = arg('patch')
  const patches = patchFile ? (JSON.parse(readFileSync(patchFile, 'utf8')) as Patch[]) : []
  const samples = Number(arg('samples') ?? 1)
  const maxRequests = Number(arg('max-requests') ?? 45)
  const dry = process.argv.includes('--dry')
  const at = arg('at')
  const percent = arg('percent') ? Number(arg('percent')) : undefined

  await mkdir(ROOT, { recursive: true })
  snapshot()
  if (precompact) {
    const dir = join(ROOT, 'scenes', `${runId}-work`)
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true })
    const r = await replay(
      await loadConfig(),
      runId,
      workspaceRoot,
      manifest,
      [],
      dir,
      0,
      1,
      false,
      LEDGER,
      true,
    )
    // 第一次请求在发出前被中止，请求行记为 uncertain，不是失败；场景是否可用只看压缩记录是否写入。
    const db = new Database(join(dir, 'ledger-0.sqlite3'), { readonly: true })
    const manifestRow = db
      .query<{ m: string | null }, [string]>(
        'SELECT c.compaction_manifest m FROM conversations c JOIN runs r ON r.conversation_id = c.id WHERE r.id = ?',
      )
      .get(runId)
    if (!manifestRow?.m) {
      db.close()
      throw new Error(`没有写入压缩记录：${r.error ?? '未触发压缩'}`)
    }
    const scene = scenePath(runId)
    await rm(scene, { force: true })
    db.run(`VACUUM INTO '${scene.replaceAll("'", "''")}'`)
    db.close()
    line(`场景账本：${scene}`)
    line(readFileSync(join(dir, 'progress-0.log'), 'utf8'))
    return
  }
  const source = fromScene ? scenePath(runId) : LEDGER
  if (!existsSync(source)) throw new Error(`没有场景账本，先执行 --precompact：${source}`)
  if (!out) throw new Error('用法见文件头：--out 必填')
  const dir = join(ROOT, out)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const config = await loadConfig()
  const results = join(dir, 'results.jsonl')
  // 同一变体的样本默认依次执行：并发发送相同前缀时，云端 Gemini 线路回报的输入量多次骤降（触发「会话历史未完整送达」），
  // 样本在取得结果之前即被中止。
  const parallel = Math.max(1, Number(arg('parallel') ?? 1))
  const queue = Array.from({ length: dry ? 1 : samples }, (_, i) => i + 1)
  const one = async (n: number) => {
    const r = await replay(
      config,
      runId,
      workspaceRoot,
      manifest,
      patches,
      dir,
      n,
      maxRequests,
      dry,
      source,
      false,
      at,
      percent,
    ).catch(
      (err): Result => ({
        sample: n,
        stop: 'error',
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
        wallMs: 0,
        modelMs: 0,
        requests: [],
        calls: [],
        firstEdit: null,
        definition: '',
      }),
    )
    if (dry) {
      if (r.error) line(`错误：${r.error}`)
      return
    }
    await appendFile(results, `${JSON.stringify(r)}${NL}`)
    const s = summarize(r)
    line(
      `  #${s.stop === 'error' ? `${r.sample} 错误：${String(r.error).slice(0, 300)}` : `${r.sample} 停止于 ${s.stop}：请求 ${s.requests}，取证 ${s.reads}，不同文件 ${s.distinctFiles}，耗时 ${s.wallMin} 分`}`,
    )
  }
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) await one(n)
    }),
  )
  if (!dry) line(`结果：${results}`)
}

await main()
