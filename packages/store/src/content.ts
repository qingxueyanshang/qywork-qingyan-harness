/** 正文库的文件目录、连接与增量摘要由本机进程提供。 */
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { enableWal } from './db.ts'
import { ContentStore as Blobs } from './sqlite/content.ts'

export { type BlobInfo, CHUNK_BYTES, ContentStoreError } from './sqlite/content.ts'

/** 正文库与主账本位于同一目录：`qywork.sqlite3` → `qywork_content.sqlite3`。 */
export function contentPathFor(agentDbPath: string): string {
  if (agentDbPath === ':memory:') return ':memory:'
  return agentDbPath.replace(/(\.sqlite3?|\.db)?$/i, '_content$1')
}

export class ContentStore extends Blobs<Database> {
  constructor(path: string, opts?: { vacuumLimitBytes?: number }) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    const db = new Database(path, { create: true })
    try {
      super(db, () => new Bun.CryptoHasher('sha256'), enableWal, opts)
    } catch (error) {
      db.close()
      throw error
    }
  }
}
