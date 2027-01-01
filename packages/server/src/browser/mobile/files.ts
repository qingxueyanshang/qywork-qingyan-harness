/** 安卓项目文件与私有浏览器的字节交接。授权树的逻辑路径不能交给系统文件接口。 */
import { createHash } from 'node:crypto'
import { constants, createReadStream, realpathSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { treeFs } from '@qywork/tools'
import { MobileError, type MobileFiles, type TransferFile } from './wire.ts'

async function verifyDirectory(dir: string) {
  for (let at = dir; ; at = dirname(at)) {
    try {
      if ((await realpath(at)) !== at) throw new MobileError('invalid_argument')
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || at === dirname(at)) throw err
    }
  }
}

async function digest(file: string, signal: AbortSignal) {
  if (!(await lstat(file)).isFile()) throw new MobileError('invalid_argument')
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(file, { signal })) {
    hash.update(chunk)
    bytes += chunk.length
  }
  return { hash: hash.digest('hex'), bytes }
}

function absolute(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new MobileError('invalid_argument')
}

export function androidFiles(home: string): MobileFiles {
  // 只解析受信宿主根的系统别名，交接目录及文件仍须逐项拒绝链接。
  const base = realpathSync(home)
  const dir = join(base, 'browser-transfer')
  const transfer = (id: string) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
      throw new MobileError('invalid_argument')
    return join(dir, id)
  }
  async function prepare() {
    await verifyDirectory(dir)
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  async function discard(id: string) {
    await unlink(transfer(id)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
  }
  async function check(path: string, signal: AbortSignal) {
    absolute(path)
    signal.throwIfAborted()
    await prepare()
    const tree = treeFs.owns(path)
    if (!tree) await verifyDirectory(dirname(path))
    try {
      if (tree) await treeFs.stat(path)
      else await lstat(path)
      throw new MobileError('download_blocked')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    signal.throwIfAborted()
  }
  return {
    discard,
    check,
    async stage(paths, signal) {
      const files: TransferFile[] = []
      const dispose = async () => {
        await Promise.all(files.map((f) => discard(f.id)))
      }
      try {
        await prepare()
        for (const path of paths) {
          signal.throwIfAborted()
          absolute(path)
          const id = crypto.randomUUID()
          const file = transfer(id)
          const copy = async (source: string) => {
            if ((await realpath(source)) !== source || !(await lstat(source)).isFile())
              throw new MobileError('invalid_argument')
            await copyFile(source, file, constants.COPYFILE_EXCL)
            const descriptor = { id, name: basename(path), bytes: 0 }
            files.push(descriptor)
            const staged = await digest(file, signal)
            if ((await digest(source, signal)).hash !== staged.hash)
              throw new MobileError('stale_ref')
            descriptor.bytes = staged.bytes
          }
          if (treeFs.owns(path)) {
            await treeFs.withFile(path, (local) =>
              copy(join(base, 'tree-transfer', basename(local))),
            )
          } else await copy(path)
        }
        for (const path of paths) {
          if (treeFs.owns(path) && (await treeFs.stat(path)).kind !== 'file')
            throw new MobileError('invalid_argument')
        }
        signal.throwIfAborted()
        return { files, dispose }
      } catch (err) {
        await dispose()
        throw err
      }
    },
    async save(id, path, bytes, signal) {
      const file = transfer(id)
      const source = await digest(file, signal)
      if (source.bytes !== bytes) throw new MobileError('download_blocked', true)
      await check(path, signal)
      const tree = treeFs.owns(path)
      if (tree) {
        await treeFs.mkdir(dirname(path), true)
        const content = await readFile(file, { signal })
        signal.throwIfAborted()
        await treeFs.write(path, content)
      } else {
        await mkdir(dirname(path), { recursive: true })
        await verifyDirectory(dirname(path))
        signal.throwIfAborted()
        await copyFile(file, path, constants.COPYFILE_EXCL)
      }
      const saved = tree
        ? await treeFs.withFile(path, (local) => digest(local, signal))
        : await digest(path, signal)
      if (saved.hash !== source.hash) throw new MobileError('download_blocked', true)
      return saved.bytes
    },
  }
}
