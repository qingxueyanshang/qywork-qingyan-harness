/** 桌面与安卓进程保留原生 SQLite 类型和语句接口。 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { ContentStore, Store } from '../index.ts'

test('两库保留原生驱动、数组绑定、列值与嵌套写事务', () => {
  const store: Store = new Store({ path: ':memory:' })
  const content: ContentStore = new ContentStore(':memory:')
  try {
    for (const db of [store.db, content.db]) {
      const connection: Database = db
      expect(connection).toBeInstanceOf(Database)
      connection.run('CREATE TABLE sample (n INTEGER, text TEXT)')
      const insert = connection.transaction(() => {
        expect(connection.inTransaction).toBe(true)
        return db.run('INSERT INTO sample VALUES (?, ?)', [1, '正文'])
      })
      expect(connection.transaction(() => insert()).immediate().changes).toBe(1)
      expect(db.query('SELECT text, n FROM sample WHERE n = ?').values(1)).toEqual([['正文', 1]])
    }
  } finally {
    store.close()
    content.close()
  }
})
