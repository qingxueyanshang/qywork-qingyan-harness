/** 仓储与迁移共用的同步 SQLite 接口。事务内再次调用 transaction 时必须使用保存点。 */
type Scalar = number | string | null | Uint8Array
type Value = Scalar | Record<string, Scalar>
// 复用同步查询的单参数与参数元组推导，不引入驱动的运行时代码。
type Statement<Row, P extends Value | Value[]> = Pick<
  ReturnType<typeof import('bun:sqlite').Database.prototype.query<Row, P>>,
  'get' | 'all' | 'run' | 'finalize'
>

export interface Database {
  readonly filename?: string
  exec(sql: string): void
  run(sql: string): void
  query<Row = unknown, P extends Value | Value[] = Value[]>(sql: string): Statement<Row, P>
  prepare<Row = unknown, P extends Value | Value[] = Value[]>(sql: string): Statement<Row, P>
  transaction<T>(fn: () => T): { (): T; immediate(): T }
  close(): void
}

export interface Hasher {
  update(data: Uint8Array): void
  digest(encoding: 'hex'): string
}

export interface LedgerHost {
  enableWal(db: Database): void
  normalizeWorkspaceRoot(path: string): string
  /** null 仅用于进程独占的私有库，启动时不存在其他写入进程。 */
  process: { pid: number; pidAlive(pid: number): boolean } | null
}

/** 主库与正文库的写锁等待上限。 */
export const BUSY_TIMEOUT_MS = 5000
