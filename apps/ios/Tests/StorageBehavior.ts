// 覆盖真实驱动的双库隔离、嵌套事务、二进制绑定及关闭重开。
import { database } from '../Local/database.ts'

const db = database(0)
const content = database(1)
function check(condition: unknown) {
  if (!condition) throw new Error('本机数据库行为不符')
}
const read = db.query('SELECT * FROM samples')
if (!db.query("SELECT name FROM sqlite_master WHERE name='samples'").get()) {
  db.exec('CREATE TABLE samples (id INTEGER PRIMARY KEY, data BLOB, note TEXT);')
  content.exec('CREATE TABLE samples (name TEXT)')
  const insert = db.prepare('INSERT INTO samples(data,note) VALUES(?,?)')
  const inner = db.transaction(() => {
    insert.run(null, '不应保留')
    throw new Error('回滚')
  })
  db.transaction(() => {
    const result = insert.run(new Uint8Array([9, 0, 255]).subarray(1), '中文\0🍎')
    check(result.changes === 1 && result.lastInsertRowid === 1)
    try {
      inner.immediate()
    } catch (error) {
      check((error as Error).message === '回滚')
    }
    db.transaction(() => insert.run(new Uint8Array(0), null)).immediate()
  }).immediate()
  insert.finalize()
  let rejected = false
  try {
    db.exec("ATTACH 'outside.db' AS outside")
  } catch {
    rejected = true
  }
  check(rejected)
  content.run('INSERT INTO samples VALUES (?)', '正文')
}
for (const note of ['', '\ufeff中文', '正文\0🍎', '\ufffeabc', '\0\ufffe\0\0🍎\0']) {
  check(db.query('SELECT ? AS note').get(note)?.note === note)
}
const rows = read.all()
check(rows.length === 2 && rows[0]?.note === '中文\0🍎' && rows[1]?.note === null)
check(String(rows[0]?.data) === '0,255' && (rows[1]?.data as Uint8Array).byteLength === 0)
check(content.query('SELECT * FROM samples').get()?.name === '正文')
check(db.query('PRAGMA foreign_keys').get()?.foreign_keys === 1)
check(db.query('PRAGMA synchronous').get()?.synchronous === 2)
check(db.query('PRAGMA journal_mode').get()?.journal_mode === 'wal')
content.close()
db.close()
