// 驱动只持有本上下文固定的主库和正文库。每次调用都在原生侧释放语句。
declare const __qySQL: { execute<T>(db: number, mode: number, sql: string, ...args: unknown[]): T }

export function database(id: 0 | 1) {
  let depth = 0
  const exec = (sql: string) => __qySQL.execute(id, 0, sql)
  function prepare<T = Record<string, unknown>, Args extends unknown[] = unknown[]>(sql: string) {
    let closed = false
    function send<Result>(mode: number, args: Args): Result {
      if (closed) throw new Error('数据库语句已关闭')
      return __qySQL.execute<Result>(id, mode, sql, ...args)
    }
    return {
      get: (...args: Args): T | null => send(1, args),
      all: (...args: Args): T[] => send(2, args),
      run: (...args: Args): { changes: number; lastInsertRowid: number } => send(3, args),
      finalize() {
        closed = true
      },
    }
  }
  function transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    const invoke =
      (mode: string) =>
      (...args: A): R => {
        const nested = depth > 0
        const point = `qy_${depth}`
        exec(nested ? `SAVEPOINT ${point}` : `BEGIN ${mode}`)
        depth++
        try {
          const result = fn(...args)
          if (result instanceof Promise) throw new Error('数据库事务必须同步执行')
          exec(nested ? `RELEASE ${point}` : 'COMMIT')
          return result
        } catch (error) {
          exec(nested ? `ROLLBACK TO ${point}; RELEASE ${point}` : 'ROLLBACK')
          throw error
        } finally {
          depth--
        }
      }
    return Object.assign(invoke('DEFERRED'), { immediate: invoke('IMMEDIATE') })
  }
  return {
    filename: id ? 'qywork_content.sqlite3' : 'qywork.sqlite3',
    exec,
    prepare,
    query: prepare,
    transaction,
    run: (sql: string, ...args: unknown[]) => prepare(sql).run(...args),
    close: () => __qySQL.execute(id, 4, ''),
  }
}
