import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enableWal, Store } from './db.ts'
import { MIGRATIONS, SCHEMA_VERSION } from './migrations/index.ts'

test('安卓的 WAL 在事务提交时同步，桌面端仍使用 NORMAL', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  const db = new Database(':memory:')
  try {
    for (const platform of ['android', 'win32']) {
      Object.defineProperty(process, 'platform', { value: platform })
      enableWal(db)
      expect(db.query('PRAGMA synchronous').values()[0]?.[0]).toBe(platform === 'android' ? 2 : 1)
    }
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
    db.close()
  }
})

test('写事务在回调前取得写锁，不从读事务升级后直接返回 SQLITE_BUSY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qywork-store-tx-'))
  const path = join(dir, 'ledger.sqlite3')
  const store = new Store({ path })
  const other = new Database(path)

  try {
    store.db.exec('PRAGMA busy_timeout = 0')
    other.exec('BEGIN IMMEDIATE')
    let entered = false

    expect(() =>
      store.tx(() => {
        entered = true
      }),
    ).toThrow('database is locked')
    expect(entered).toBe(false)
  } finally {
    other.exec('ROLLBACK')
    other.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('库中存在本程序无法识别的迁移时拒绝打开，且不补执行任何迁移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qywork-store-ahead-'))
  const path = join(dir, 'ledger.sqlite3')
  const raw = new Database(path, { create: true })
  raw.exec(
    'CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)',
  )
  raw
    .query('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)')
    .run(SCHEMA_VERSION + 1, 'from_a_newer_build', 0)
  raw.close()

  try {
    expect(() => new Store({ path })).toThrow(String(SCHEMA_VERSION + 1))

    const after = new Database(path)
    const ids = after
      .query<{ id: number }, []>('SELECT id FROM _migrations ORDER BY id')
      .all()
      .map((r) => r.id)
    after.close()
    expect(ids).toEqual([SCHEMA_VERSION + 1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('空库与已迁移到当前版本的库照常打开', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qywork-store-open-'))
  const path = join(dir, 'ledger.sqlite3')
  try {
    const first = new Store({ path })
    first.close()
    const again = new Store({ path })
    const max = again.db
      .query<{ top: number }, []>('SELECT MAX(id) AS top FROM _migrations')
      .get()?.top
    again.close()
    // 分批迁移在服务开始之后执行（`migrateInBackground`），打开时登记到最后一条同步迁移。
    expect(max).toBe(Math.max(...MIGRATIONS.filter((m) => !m.background).map((m) => m.id)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
