/** 移动文档与渲染产物共用的原件读写和独占提交。 */
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { ToolContext } from '@qywork/agent'
import { treeFs } from '../files/tree-fs.ts'
import { syncAndroidPath } from '../files.ts'
import type { DocumentFormat } from './mobile-create.ts'

export const sha = (data: Uint8Array) => new Bun.CryptoHasher('sha256').update(data).digest('hex')
export const load = (abs: string) => (treeFs.owns(abs) ? treeFs.read(abs) : readFile(abs))

export function formatOf(abs: string): DocumentFormat {
  const format = extname(abs).slice(1).toLowerCase()
  if (format === 'docx' || format === 'pptx' || format === 'xlsx') return format
  throw Object.assign(new Error('仅支持 .docx、.pptx 和 .xlsx'), {
    errorKind: 'invalid_tool_arguments',
  })
}

export function conflict() {
  return Object.assign(new Error('文件已变化，请重新用 read_office 读取后再修改'), {
    errorKind: 'file_changed',
  })
}

/** 安卓应用目录不允许创建硬链接。新建独占文件名，修改先写同目录副本，再核对原件并替换。 */
export async function commit(
  ctx: ToolContext,
  abs: string,
  bytes: Uint8Array,
  expected: string | undefined,
  beforeSubmit?: () => Promise<void>,
) {
  const dir = dirname(abs)
  ctx.signal.throwIfAborted()
  if (treeFs.owns(abs)) {
    if (!expected) await treeFs.mkdir(dir, true)
    await beforeSubmit?.()
    await treeFs.write(abs, bytes, expected, ctx.signal)
    return
  }
  if (!expected) {
    await mkdir(dir, { recursive: true })
    await beforeSubmit?.()
    ctx.signal.throwIfAborted()
  }
  const temp = expected ? join(dir, `.${crypto.randomUUID()}.part`) : abs
  const file = await open(temp, 'wx', 0o600)
  let committed = false
  try {
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
    if (expected) {
      await beforeSubmit?.()
      if (sha(await readFile(abs)) !== expected) throw conflict()
    }
    ctx.signal.throwIfAborted()
    if (expected) await rename(temp, abs)
    committed = true
  } finally {
    if (!committed) await unlink(temp)
  }
  await syncAndroidPath(dir)
}
