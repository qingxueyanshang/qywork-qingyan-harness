/** 远程文件接口与浏览器预览共用的宿主文件边界。参数必须是已按项目解析的真实路径。 */
import { realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { isOutsideRelative, mentionsCredentialFile } from '@qywork/agent'
import { configDir } from '@qywork/runtime'
import { treeFs } from '@qywork/tools'

/** 只有通过 treeFs 访问原件的读写入口可以使用授权目录的登记路径。file:// 不能读取该路径。 */
export async function protectedRemoteFile(
  path: string,
  access: 'native' | 'read' | 'modify' = 'native',
): Promise<boolean> {
  const modifying = access === 'modify'
  // 改名含凭证的目录会使文件失去原有路径标识。
  if (
    modifying &&
    /[\\/](?:\.agents|\.aws|\.kube|\.docker|\.config|\.config[\\/]gcloud)$/i.test(path)
  )
    return true
  if (
    mentionsCredentialFile(path) ||
    /(?:^|[\\/])(?:\.qy|\.ssh|\.agents[\\/]mcp\.json)(?:[\\/]|$)/i.test(path)
  )
    return true
  if (treeFs.owns(path)) return access === 'native'
  // 项目可能包含整个主目录。应用数据目录只允许访问其中的私有工作区。
  const home = await realpath(configDir()).catch(() => configDir())
  if (modifying && !isOutsideRelative(relative(path, home))) return true
  return (
    !isOutsideRelative(relative(home, path)) &&
    isOutsideRelative(relative(join(home, 'workspaces'), path))
  )
}
