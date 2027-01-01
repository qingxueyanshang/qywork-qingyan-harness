/** 读取索引、提交与目录树。只比较普通文件的原始字节，不执行过滤器和钩子。 */
import {
  decode,
  type GitFiles,
  hex,
  objectBytes,
  objectId,
  objectReader,
  textLimit,
  view,
} from './objects.ts'
import { refs } from './refs.ts'

function indexEntries(files: GitFiles, bytes: Uint8Array) {
  const valid = (width: number) =>
    bytes.length >= 12 + width &&
    files.hash(bytes.subarray(0, -width), width) === hex(bytes.subarray(-width))
  const width = valid(20) ? 20 : valid(32) ? 32 : 0
  const dv = view(bytes)
  if (!width || dv.getUint32(0) !== 0x44495243) throw new Error('Git 索引无效或校验失败')
  const version = dv.getUint32(4)
  if (version !== 2 && version !== 3) throw new Error('仅支持 Git 索引版本 2 和 3')
  const count = dv.getUint32(8)
  const end = bytes.length - width
  let offset = 12
  const entries = []
  for (let i = 0; i < count; i++) {
    const hash = offset + 40
    if (hash + width + 2 >= end) throw new Error('Git 索引条目不完整')
    const flags = dv.getUint16(hash + width)
    const start = hash + width + (flags & 0x4000 ? 4 : 2)
    const stop = bytes.indexOf(0, start)
    if (stop <= start || stop >= end || (flags & 0xfff) !== Math.min(stop - start, 0xfff))
      throw new Error('无法识别 Git 索引路径')
    const path = decode(bytes.subarray(start, stop))
    if (
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git' ||
            /[:\\]/.test(part),
        )
    )
      throw new Error('Git 索引路径无效')
    const mode = dv.getUint32(offset + 24)
    entries.push({
      path,
      id: hex(bytes.subarray(hash, hash + width)),
      mode,
      conflict: Boolean(flags & 0x3000),
      regular: (mode & 0xf000) === 0x8000 && !(flags & 0x4000),
    })
    offset += Math.ceil((stop + 1 - offset) / 8) * 8
  }
  while (offset < end) {
    if (offset + 8 > end || !/^[A-Z]/.test(String.fromCharCode(bytes[offset]!)))
      throw new Error('不支持该 Git 索引扩展')
    offset += 8 + dv.getUint32(offset + 4)
  }
  if (offset !== end) throw new Error('Git 索引长度无效')
  return entries
}

function textChange(before: Uint8Array, current: Uint8Array) {
  if (before.includes(0) || current.includes(0)) return '二进制内容不同'
  let a: string[], b: string[]
  try {
    a = before.length ? decode(before).split('\n') : []
    b = current.length ? decode(current).split('\n') : []
  } catch {
    return '内容不同，无法按 UTF-8 读取'
  }
  let first = 0
  while (first < a.length && a[first] === b[first]) first++
  let lastA = a.length,
    lastB = b.length
  while (lastA > first && lastB > first && a[lastA - 1] === b[lastB - 1]) {
    lastA--
    lastB--
  }
  return [
    `@@ -${lastA === first ? first : first + 1},${lastA - first} +${lastB === first ? first : first + 1},${lastB - first} @@`,
    ...a.slice(first, lastA).map((s) => `-${s}`),
    ...b.slice(first, lastB).map((s) => `+${s}`),
  ].join('\n')
}

type Reader = ReturnType<typeof objectReader>
async function commit(read: Reader, id: string) {
  const text = decode(await read(id, 'commit'))
  const split = text.indexOf('\n\n')
  const header = text.slice(0, split).split('\n')
  const tree = header[0]?.slice(5)
  const parent = header.find((s) => s.startsWith('parent '))?.slice(7)
  if (
    split < 0 ||
    !header[0]?.startsWith('tree ') ||
    !tree ||
    !objectId.test(tree) ||
    (parent !== undefined && !objectId.test(parent))
  )
    throw new Error('提交格式无效')
  return { tree, parent, title: text.slice(split + 2).split('\n', 1)[0] }
}
export async function history(files: GitFiles, limit: number) {
  let { commit: id } = await refs(files, 'commit')
  const read = objectReader(files)
  const lines = []
  while (id && lines.length < limit) {
    const item = await commit(read, id)
    lines.push(`${id} ${item.title}`)
    id = item.parent
  }
  return lines.join('\n') || '当前分支没有提交'
}

async function headEntries(files: GitFiles, read: Reader, path?: string) {
  const { commit: id } = await refs(files, 'commit')
  const entries = new Map<string, { id: string; mode: number }>()
  if (!id) return entries
  const stack = [{ tree: (await commit(read, id)).tree, prefix: '' }]
  while (stack.length) {
    const { tree, prefix } = stack.pop()!
    const bytes = await read(tree, 'tree')
    let pos = 0
    while (pos < bytes.length) {
      const space = bytes.indexOf(32, pos),
        zero = bytes.indexOf(0, space + 1)
      if (space <= pos || zero <= space + 1 || zero + 1 + id.length / 2 > bytes.length)
        throw new Error('Git 目录树无效')
      const name = decode(bytes.subarray(space + 1, zero))
      if (name === '.' || name === '..' || name.toLowerCase() === '.git' || /[:/\\]/.test(name))
        throw new Error('Git 目录树路径无效')
      const file = prefix + name
      const mode = Number.parseInt(decode(bytes.subarray(pos, space)), 8)
      pos = zero + 1 + id.length / 2
      const oid = hex(bytes.subarray(zero + 1, pos))
      if (mode === 0o40000) {
        if (!path || path.startsWith(`${file}/`)) stack.push({ tree: oid, prefix: `${file}/` })
      } else if (!path || file === path) entries.set(file, { id: oid, mode })
    }
  }
  return entries
}

async function compare(files: GitFiles, path: string, id: string, details: boolean) {
  if (files.compare) return files.compare(path, id, details)
  const data = await files.read(path)
  if (!data) return null
  const changed = files.hash(objectBytes('blob', data), id.length / 2) !== id
  return { changed, content: changed && details && data.length <= textLimit ? data : null }
}

export async function indexChanges(files: GitFiles, path: string | undefined, staged: boolean) {
  const bytes = await files.read('.git/index')
  if (!bytes) throw new Error('项目中没有 Git 索引')
  const entries = indexEntries(files, bytes).filter((e) => path === undefined || e.path === path)
  const read = objectReader(files)
  const prior = staged ? await headEntries(files, read, path) : null
  if (path !== undefined && !entries.length && !prior?.has(path))
    throw new Error('Git 未跟踪该路径')
  const changes: string[] = []
  const conflicts = new Set<string>()
  for (const entry of entries) {
    files.signal.throwIfAborted()
    const old = prior?.get(entry.path)
    prior?.delete(entry.path)
    if (entry.conflict) {
      conflicts.add(entry.path)
      continue
    }
    if (!entry.regular) {
      changes.push(`未比较特殊条目 ${entry.path}`)
      continue
    }
    if (prior) {
      if (old?.id === entry.id && old.mode === entry.mode) continue
      changes.push(`${old ? '修改' : '新增'} ${entry.path}`)
      if (path && (!old || ((old.mode & 0xf000) === 0x8000 && old.id !== entry.id))) {
        files.check(path)
        const before = old ? await read(old.id, 'blob') : new Uint8Array()
        changes.push(textChange(before, await read(entry.id, 'blob')))
      }
      continue
    }
    files.check(entry.path)
    const result = await compare(files, entry.path, entry.id, path !== undefined)
    if (!result) {
      changes.push(`删除 ${entry.path}`)
      if (path) changes.push(textChange(await read(entry.id, 'blob'), new Uint8Array()))
    } else if (result.changed) {
      changes.push(`修改 ${entry.path}`)
      if (path)
        changes.push(
          result.content
            ? textChange(await read(entry.id, 'blob'), result.content)
            : '文件较大，仅比较字节标识',
        )
    }
  }
  if (prior)
    for (const [file, old] of prior) {
      changes.push(`删除 ${file}`)
      if (path && (old.mode & 0xf000) === 0x8000) {
        files.check(path)
        changes.push(textChange(await read(old.id, 'blob'), new Uint8Array()))
      }
    }
  for (const file of conflicts) changes.push(`未合并 ${file}`)
  return (
    changes.join('\n') || (staged ? '暂存区与当前提交一致' : '已跟踪普通文件的字节与暂存区一致')
  )
}
