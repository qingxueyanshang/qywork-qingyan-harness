/** 只解析工作区内的本地分支，不跟随外部工作树、子模块或任意符号引用。 */
import { decode, type GitFiles, objectId } from './objects.ts'

const prefix = 'refs/heads/'
function branchName(ref: string) {
  if (!ref.startsWith(prefix)) return null
  const name = ref.slice(prefix.length)
  if (
    !name ||
    name.includes('..') ||
    name.includes('@{') ||
    name.endsWith('.') ||
    /[\s~^:?*[\\\p{Cc}]/u.test(name)
  )
    return null
  return name.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
    ? null
    : name
}
export async function refs(files: GitFiles, mode: 'head' | 'branches' | 'commit') {
  const read = async (path: string) => {
    const data = await files.read(`.git/${path}`)
    return data ? decode(data).trim() : null
  }
  const head = await read('HEAD')
  if (!head) throw new Error('未找到项目根目录的 Git 仓库')
  const current = head.startsWith('ref: ') ? branchName(head.slice(5)) : null
  if (!current && !objectId.test(head)) throw new Error('无法识别 Git HEAD')
  const names = new Map<string, string>()
  if (mode !== 'head') {
    const packed = await read('packed-refs')
    for (const line of packed?.split(/\r?\n/) ?? []) {
      const space = line.indexOf(' ')
      if (space < 0 || !objectId.test(line.slice(0, space))) continue
      const name = branchName(line.slice(space + 1))
      if (name) names.set(name, line.slice(0, space))
    }
  }
  if (mode === 'commit' && current) {
    const id = await read(prefix + current)
    if (id !== null) {
      if (!objectId.test(id)) throw new Error('当前分支引用无效')
      names.set(current, id)
    }
  }
  const dirs = mode === 'branches' ? ['refs/heads'] : []
  while (dirs.length) {
    files.signal.throwIfAborted()
    const dir = dirs.pop()!
    for (const entry of await files.list(`.git/${dir}`)) {
      files.signal.throwIfAborted()
      const ref = `${dir}/${entry.name}`
      const name = branchName(ref)
      if (!name || entry.name.includes('/')) continue
      if (entry.kind === 'dir') dirs.push(ref)
      else {
        const id = await read(ref)
        if (id && objectId.test(id)) names.set(name, id)
      }
    }
  }
  const commit = current ? names.get(current) : head
  if (current && !commit) names.set(current, '')
  return {
    commit,
    branches: [...names.keys()].sort().map((name) => ({ name, current: name === current })),
  }
}
