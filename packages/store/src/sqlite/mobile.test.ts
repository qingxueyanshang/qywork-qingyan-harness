/** 覆盖注入式双库、迁移与事务、逻辑根、跨连接正文和运行恢复。测试连接使用本机 SQLite。 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyBreakdown, emptyOmitted } from '@qywork/core'
import { MIGRATIONS } from '../migrations/index.ts'
import { CHUNK_BYTES } from './content.ts'
import {
  appendStep,
  createConversation,
  createRun,
  findRunByClientRequest,
  getRun,
  listProviderRequests,
  listSteps,
  listWorkspaces,
  markProviderRequestSent,
  markRunRunning,
  markStepExecuting,
  openMobileStore,
  openProviderRequest,
  upsertWorkspace,
  workspaceOf,
} from './mobile.ts'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qy-mobile-db-'))
  return {
    open: () =>
      openMobileStore({
        db: new Database(join(root, 'main.sqlite3'), { create: true }),
        content: new Database(join(root, 'content.sqlite3'), { create: true }),
        createSHA256: () => createHash('sha256'),
      }),
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('两库采用同步 WAL，分批迁移完成，嵌套事务仅撤销失败的范围', () => {
  using db = fixture()
  const { store, content, close } = db.open()
  try {
    for (const connection of [store.db, content.db]) {
      expect(connection.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(connection.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
      expect(connection.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    }
    expect(store.db.query('SELECT id, name FROM _migrations ORDER BY id').all()).toEqual(
      MIGRATIONS.map(({ id, name }) => ({ id, name })),
    )
    expect(() => upsertWorkspace(store, '/projects/../file', '越界')).toThrow()
    const root = `/projects/${crypto.randomUUID()}`
    const project = store.tx(() => {
      const project = upsertWorkspace(store, root, '项目甲')
      expect(() =>
        store.tx(() => {
          upsertWorkspace(store, root, '未提交')
          throw new Error('终止事务')
        }),
      ).toThrow('终止事务')
      return project
    })
    expect(listWorkspaces(store)).toEqual([project])
    expect(() =>
      store.tx(() => {
        store.tx(() => upsertWorkspace(store, root, '未提交'))
        throw new Error('撤销外层')
      }),
    ).toThrow('撤销外层')
    expect(listWorkspaces(store)).toEqual([project])
  } finally {
    close()
  }
})

test('关闭重开后保留正文和会话，未知执行与请求不重放，独占库不写入进程号', () => {
  using db = fixture()
  const data = new Uint8Array(CHUNK_BYTES + 3).fill(255)
  data[CHUNK_BYTES] = 0
  const root = `/projects/${crypto.randomUUID()}`
  const first = db.open()
  const seed = () => {
    const { store, content } = first
    const workspaceId = upsertWorkspace(store, root, '项目甲').id
    const model = { provider: 'example', model: 'example-text' }
    const conversationId = createConversation(store, { workspaceId, ...model }).id
    const create = (clientRequestId: string) =>
      store.tx(() =>
        createRun(store, {
          workspaceId,
          conversationId,
          ...model,
          clientRequestId,
          userMessageId: null,
          messageIdUpperBound: null,
          contextSnapshot: [],
        }),
      )
    const run = create('send')
    markRunRunning(store, run.id)
    expect(store.db.query('SELECT owner_pid FROM runs WHERE id = ?').get(run.id)).toEqual({
      owner_pid: null,
    })
    const step = appendStep(store, {
      runId: run.id,
      seq: 1,
      kind: 'tool_action',
      toolName: 'write_file',
      status: 'running',
    })
    markStepExecuting(store, step.id)
    const request = openProviderRequest(store, {
      runId: run.id,
      turnIndex: 0,
      retryIndex: 0,
      model: model.model,
      measuredInputTokens: 1,
      sentCategories: emptyBreakdown(),
      omittedCategories: emptyOmitted(),
      payloadHash: 'sample',
    })
    markProviderRequestSent(store, request.id)
    const id = content.beginWrite('write')
    content.appendChunk(id, data.subarray(0, 1))
    content.appendChunk(id, data.subarray(1))
    const { contentHash } = content.finishWrite(id)
    expect(contentHash).toBe(`sha256:${createHash('sha256').update(data).digest('hex')}`)
    return { run, contentHash }
  }
  const { run, contentHash } = (() => {
    try {
      return seed()
    } finally {
      first.close()
    }
  })()
  const { store, content, close } = db.open()
  try {
    expect(workspaceOf(store, run.conversationId)).toMatchObject({ name: '项目甲', rootPath: root })
    expect(findRunByClientRequest(store, run.conversationId, 'send')?.id).toBe(run.id)
    expect(getRun(store, run.id)).toMatchObject({
      status: 'interrupted',
      stopReason: 'internal_guard',
    })
    expect(listSteps(store, run.id).some((step) => step.status === 'running')).toBe(false)
    expect(listProviderRequests(store, run.id).map((row) => row.status)).toEqual(['uncertain'])
    const actual = content.readAll(contentHash)
    expect(actual?.byteLength).toBe(data.byteLength)
    expect(actual?.every((byte, index) => byte === data[index])).toBe(true)
    expect([...content.readRange(contentHash, CHUNK_BYTES - 1, 3)]).toEqual([255, 0, 255])
  } finally {
    close()
  }
})
