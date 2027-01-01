/** 仅供原生本机项目使用；宿主逐级拒绝链接与项目外文件。 */
import { gitTool } from '../../../packages/tools/src/git/portable.ts'
import { call, file } from './native.ts'

function missing(error: unknown) {
  if ((error as { code?: string }).code !== 'ENOENT') throw error
  return null
}

export const gitReadTool = gitTool((root, signal) => ({
  signal,
  check(path) {
    if (
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            /[:\\\0]/.test(part) ||
            /^\.(?:git|qy|qywork|ssh|aws|kube|docker|config|npmrc|netrc|pgpass)$|^id_(?:rsa|ed25519|ecdsa)\b/i.test(
              part,
            ),
        ) ||
      /(?:^|\/)\.agents\/mcp\.json$/i.test(path)
    )
      throw new Error('Git 文件不在允许读取的范围内')
  },
  async read(path) {
    const result = await file<{ bytes: number[] }>('readBytes', { root, path }, signal).catch(
      missing,
    )
    return result ? new Uint8Array(result.bytes) : null
  },
  async list(path) {
    return (
      (await file<{ name: string; kind: 'file' | 'dir' }[]>('list', { root, path }, signal).catch(
        missing,
      )) ?? []
    )
  },
  hash(data, width) {
    return call<string>('git.digest', { bytes: Array.from(data), width })
  },
}))
