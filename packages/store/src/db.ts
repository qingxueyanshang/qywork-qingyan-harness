/** 共享进程使用 Bun SQLite、系统路径和进程存活检查。 */
import { Database } from 'bun:sqlite'
import { normalizeWorkspaceRoot } from './repos/workspaces.ts'
import { BUSY_TIMEOUT_MS, type Database as Connection } from './sqlite/driver.ts'
import { Store as Ledger, type RunOwner } from './sqlite/store.ts'

export { executeMigration, type RunOwner } from './sqlite/store.ts'

export interface StoreOptions {
  /** 数据库文件路径；':memory:' 用于测试。 */
  path: string
  /** 会创建轮次的进程入口必须提供；只读账本的命令（导出、用量、体检）与测试不提供，记为未声明。 */
  owner?: RunOwner
}

/**
 * 把连接切换到 WAL。
 *
 * 切换日志模式需要取得排他锁，而 SQLite 在这一步不调用 busy handler：全新库被多个进程同时打开时，
 * 后到的连接在 0 毫秒时即收到 SQLITE_BUSY，构造函数立即抛出。此处按 `BUSY_TIMEOUT_MS` 同一时长重试，
 * 补足 busy_timeout 在该语句上缺失的等待。库已是 WAL 时该语句是空操作，不会进入重试。
 */
export function enableWal(db: Connection): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      break
    } catch (err) {
      const code = String((err as { code?: unknown }).code ?? '')
      if (!code.startsWith('SQLITE_BUSY') || Date.now() >= deadline) throw err
      Bun.sleepSync(10)
    }
  }
  // 安卓设备突然断电时，NORMAL 允许回退尚未同步的 WAL 提交。两份库必须在回执前同步。
  db.exec(
    process.platform === 'android' ? 'PRAGMA synchronous = FULL' : 'PRAGMA synchronous = NORMAL',
  )
}

export class Store extends Ledger<Database> {
  constructor(opts: StoreOptions) {
    const db = new Database(opts.path, { create: true })
    try {
      super(
        db,
        { enableWal, normalizeWorkspaceRoot, process: { pid: process.pid, pidAlive } },
        opts.owner,
      )
    } catch (error) {
      db.close()
      throw error
    }
  }
}

function pidAlive(pid: number): boolean {
  try {
    // 信号 0 不投递信号，只做存在性与权限检查。
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}
