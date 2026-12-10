import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { definePort, type ToolContext } from '@qywork/agent'

/** 由宿主查找尚未移除的项目，不因工具调用注册目录或切换会话。 */
export interface ProjectTargetPort {
  registeredRoot(absoluteRoot: string): string | null
}
export const ProjectTargetPort = definePort<ProjectTargetPort>('projectTarget')

export const projectTargetProperty = {
  type: 'string',
  description:
    '用户明确指定的目标项目绝对根路径。省略时使用当前项目；跨项目仅限完全访问和已登记的本机项目。不能与单独的全局操作混用。',
}

/** 只解析项目资源的归属；附件、相对素材和会话状态仍由原会话解析。 */
export async function resolveProjectTarget(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<string> {
  const requested = args.target_project
  if (requested == null) return ctx.workspaceRoot
  if (typeof requested !== 'string' || !isAbsolute(requested) || requested.includes('\0')) {
    throw new Error('target_project 必须是项目的绝对根路径')
  }
  if (args.scope === 'global') throw new Error('全局操作不能同时指定目标项目')
  const path = resolve(requested)
  if (!relative(ctx.workspaceRoot, path)) return ctx.workspaceRoot
  if (!ctx.unrestrictedPaths) throw new Error('跨项目资源操作需要完全访问，未更改任何项目')
  const root = ctx.port(ProjectTargetPort)?.registeredRoot(path)
  if (!root || relative(path, root)) throw new Error('目标不是已登记且可用的项目根目录')
  const actual = await realpath(root)
  if (relative(root, actual) || !(await stat(actual)).isDirectory()) {
    throw new Error('目标项目根目录已变更，请核对实际目录')
  }
  return root
}
