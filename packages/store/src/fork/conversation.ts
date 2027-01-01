import {
  type Conversation,
  type ConversationId,
  type Message,
  newConversationId,
  newMessageId,
  newProviderRequestId,
  newResourceId,
  newRunId,
  newStepId,
  type RunContextSegment,
  type Step,
} from '@qywork/core'
import type { ContentStore } from '../content.ts'
import type { Store } from '../db.ts'
import { forkGoalEvents } from '../goals.ts'
import {
  createConversation,
  getConversation,
  permissionModeOf,
  setCompactionManifest,
} from '../repos/conversations.ts'
import { listMessages } from '../repos/messages.ts'
import { rowToStep } from '../repos/steps.ts'
import type { IntermediateResourceRow, RunRow, StepRow } from '../rows.ts'
import { readJson, writeJson } from '../sqlite/json.ts'
import { SnapshotReferences, snapshotPayload } from './references.ts'
import { listConversationTreeIds } from './tree.ts'

export interface ForkConversationOptions {
  id?: ConversationId
  /** 已准备附件的全部源、目标会话 id。事务中的树与此清单不一致时不创建副本。 */
  conversationIds?: ReadonlyMap<string, ConversationId>
  mapAttachmentPath?: (path: string) => string
  /** 完整摘要可能包含账本地址；复制已落盘的完整摘要时须提供其正文库。 */
  content?: ContentStore
}

/** 原子复制整棵会话树。调用方须先从成员注册表确认无正在执行的子 agent，此处不以历史卡片推断运行状态。 */
export function forkConversation(
  store: Store,
  sourceId: ConversationId,
  title: string,
  options: ForkConversationOptions = {},
): Conversation {
  return store.tx(() => {
    const tree = listConversationTreeIds(store, sourceId)
    if (!tree.length) throw new Error(`会话不存在：${sourceId}`)
    const prepared = options.conversationIds
    if (prepared && (prepared.size !== tree.length || tree.some((id) => !prepared.get(id))))
      throw new Error('会话树已变更，附件清单与当前会话树不一致')
    if (prepared && options.id && options.id !== prepared.get(sourceId))
      throw new Error('分支根会话 id 不一致')
    const refs = new SnapshotReferences()
    const pairs = tree.map((id) => {
      const source = getConversation(store, id)!
      const root = id === sourceId
      const target = createConversation(store, {
        id: prepared?.get(id) ?? (root && options.id ? options.id : newConversationId()),
        workspaceId: source.workspaceId,
        provider: source.provider,
        model: source.model,
        title: root ? title : source.title,
        mode: root ? permissionModeOf(store, id) : source.mode,
        ...(!root
          ? {
              parentConversationId: refs.require(source.parentConversationId!) as ConversationId,
              source: source.source,
              ...(source.sourceRef !== null ? { sourceRef: source.sourceRef } : {}),
            }
          : {}),
      })
      refs.ids.set(id, target.id)
      forkGoalEvents(store, id, target.id, refs.ids)
      return { source, target }
    })
    const members = JSON.stringify(tree)
    const scope = 'IN (SELECT value FROM json_each(?))'
    const db = store.db
    const runs = db
      .query<RunRow, [string]>(`SELECT * FROM runs WHERE conversation_id ${scope} ORDER BY id`)
      .all(members)
    const stepRows = db
      .query<Pick<StepRow, 'id' | 'provider_batch_id'>, [string]>(
        `SELECT s.id,s.provider_batch_id FROM steps s JOIN runs r ON r.id=s.run_id WHERE r.conversation_id ${scope} ORDER BY s.rowid`,
      )
      .all(members)
    const resources = db
      .query<IntermediateResourceRow, [string]>(
        `SELECT i.* FROM intermediate_resources i JOIN runs r ON r.id=i.run_id WHERE r.conversation_id ${scope} ORDER BY i.id`,
      )
      .all(members)
    const batches = new Map<string, string>()
    for (const r of runs) refs.ids.set(r.id, newRunId())
    for (const s of stepRows) {
      refs.ids.set(s.id, newStepId())
      if (s.provider_batch_id && !batches.has(s.provider_batch_id))
        batches.set(s.provider_batch_id, newProviderRequestId())
    }
    for (const r of resources) refs.ids.set(r.id, newResourceId())
    const messages = pairs.flatMap(({ source }) => listMessages(store, source.id))
    for (const m of messages) refs.ids.set(m.id, newMessageId())
    const pathMap = new Map<string, string>()
    const mapPath = (path: string) => {
      if (!pathMap.has(path)) pathMap.set(path, options.mapAttachmentPath?.(path) ?? path)
      return pathMap.get(path)!
    }
    for (const m of messages) copyMessage(store, refs, m, mapPath)
    const root = pairs[0]!.target
    for (const r of runs) copyRun(store, refs, r, root.createdAt)
    // 文件变更按步骤的写入顺序折叠，父子轮次可能交错；勿按轮次分组写入。
    const stepOf = db.query<StepRow, [string]>('SELECT * FROM steps WHERE id=?')
    for (const { id } of stepRows)
      copyStep(store, refs, rowToStep(stepOf.get(id)!), batches, mapPath)
    for (const r of resources) copyResource(store, r, refs, options.content)
    for (const { source, target } of pairs) {
      if (source.compactionManifest)
        setCompactionManifest(store, target.id, refs.manifest(source.compactionManifest))
      db.query(
        'INSERT INTO conversation_loaded_tools (conversation_id,tool_name,loaded_at) SELECT ?,tool_name,loaded_at FROM conversation_loaded_tools WHERE conversation_id=?',
      ).run(target.id, source.id)
      for (const f of db
        .query<{ path: string; hash: string; read_at: number }, [string]>(
          'SELECT path,hash,read_at FROM file_reads WHERE conversation_id=?',
        )
        .all(source.id))
        db.query('INSERT INTO file_reads (conversation_id,path,hash,read_at) VALUES (?,?,?,?)').run(
          target.id,
          pathMap.get(f.path) ?? f.path,
          f.hash,
          f.read_at,
        )
    }
    return getConversation(store, root.id)!
  })
}

function copyMessage(
  store: Store,
  refs: SnapshotReferences,
  m: Message,
  mapPath: (path: string) => string,
): void {
  const attachments = m.attachments.map((a) => ({ ...a, path: mapPath(a.path) }))
  store.db
    .query(
      'INSERT INTO messages (id,conversation_id,role,content,attachments,origin,created_at) VALUES (?,?,?,?,?,?,?)',
    )
    .run(
      refs.require(m.id),
      refs.require(m.conversationId),
      m.role,
      m.origin ? refs.markers(m.content) : m.content,
      writeJson(attachments),
      m.origin,
      m.createdAt,
    )
}

function copyRun(store: Store, refs: SnapshotReferences, r: RunRow, at: number): void {
  const active = r.status === 'queued' || r.status === 'running'
  const snapshot =
    r.context_snapshot === null
      ? null
      : readJson<RunContextSegment[]>(r.context_snapshot, [], 'runs.context_snapshot').map((s) => ({
          ...s,
          content: refs.markers(s.content),
        }))
  const dispatch = r.dispatch_step_id && refs.ids.get(r.dispatch_step_id)
  store.db
    .query(`INSERT INTO runs
    (id, conversation_id, workspace_id, user_message_id, message_id_upper_bound, provider, model, client_request_id,
    inherited, status, stop_reason, step_count, error_message, error_code, context_snapshot, created_at, finished_at, dispatch_step_id, dispatch_node_id)
    VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      refs.require(r.id),
      refs.require(r.conversation_id),
      r.workspace_id,
      r.user_message_id && refs.require(r.user_message_id),
      r.message_id_upper_bound && refs.require(r.message_id_upper_bound),
      r.provider,
      r.model,
      crypto.randomUUID(),
      active ? 'interrupted' : r.status,
      active ? null : r.stop_reason,
      r.step_count,
      r.error_message,
      r.error_code,
      writeJson(snapshot),
      r.created_at,
      r.finished_at ?? at,
      dispatch ?? null,
      dispatch ? r.dispatch_node_id : null,
    )
}

function copyStep(
  store: Store,
  refs: SnapshotReferences,
  s: Step,
  batches: ReadonlyMap<string, string>,
  mapPath: (path: string) => string,
): void {
  let payload = snapshotPayload(refs, s, mapPath)
  if (s.status === 'running' && s.kind === 'tool_action') {
    payload = {
      ...(payload?.kind === 'tool_call' ? payload : {}),
      kind: 'tool_result',
      outcome: {
        status: 'failure',
        executed: s.executionStartedAt !== null,
        message: '创建分支时尚无工具结果',
        errorKind: 'interrupted',
        ...(s.executionStartedAt !== null ? { resultState: 'unknown' as const } : {}),
      },
    }
  } else if (s.status === 'running' && payload?.kind === 'compaction') {
    payload = {
      ...payload,
      phase: 'failed',
      reasonCode: 'aborted',
      message: '创建分支时压缩尚未完成',
    }
  }
  const cited =
    s.kind === 'text' || (payload?.kind === 'user' && (payload.origin || payload.notice))
  store.db
    .query(`INSERT INTO steps (id,run_id,seq,kind,tool_name,tool_call_id,provider_batch_id,call_index,execution_wave_index,content,payload,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      refs.require(s.id),
      refs.require(s.runId),
      s.seq,
      s.kind,
      s.toolName,
      s.toolCallId,
      s.providerBatchId && batches.get(s.providerBatchId)!,
      s.callIndex,
      s.executionWaveIndex,
      cited && s.content ? refs.markers(s.content) : s.content,
      writeJson(payload),
      s.status === 'running' ? 'failure' : s.status,
      s.createdAt,
    )
}

/** 不可变的工具正文共享哈希。完整摘要中的地址按副本重写，原始摘要仍由原会话引用。 */
function copyResource(
  store: Store,
  r: IntermediateResourceRow,
  refs: SnapshotReferences,
  content?: ContentStore,
): void {
  let hash = r.content_hash,
    size = r.size_bytes
  if (hash && r.source_type === 'summary') {
    if (!content) throw new Error('复制已落盘的完整摘要需要正文库')
    const raw = content.readAll(hash)
    if (!raw) throw new Error(`无法读取历史正文：${r.id}`)
    const text = Buffer.from(raw).toString('utf8'),
      mapped = refs.markers(text)
    if (mapped !== text) {
      const blob = content.put(Buffer.from(mapped))
      hash = blob.contentHash
      size = blob.originalBytes
    }
  }
  store.db
    .query(`INSERT INTO intermediate_resources (id,run_id,step_id,tool_name,source_type,status,content_hash,size_bytes,mime_type,coverage,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      refs.require(r.id),
      refs.require(r.run_id),
      r.step_id && refs.require(r.step_id),
      r.tool_name,
      r.source_type,
      r.status,
      hash,
      size,
      r.mime_type,
      r.coverage,
      r.created_at,
    )
}
