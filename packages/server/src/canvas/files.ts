/** 画布与素材共用的文件访问。授权目录的绝对路径只标识原件，不能用于本机文件操作。 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { treeFs } from '@qywork/tools'

export async function readTextFile(abs: string): Promise<string> {
  return treeFs.owns(abs) ? (await treeFs.read(abs)).toString('utf8') : readFile(abs, 'utf8')
}

export async function fileInfo(abs: string) {
  if (treeFs.owns(abs)) {
    const info = await treeFs.stat(abs)
    return info.kind === 'file' ? info : null
  }
  const info = await stat(abs)
  return info.isFile() ? info : null
}

export async function createDocument(abs: string, text: string) {
  if (treeFs.owns(abs)) {
    await treeFs.mkdir(dirname(abs), true)
    await treeFs.write(abs, text)
  } else {
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, text, { flag: 'wx' })
  }
}
