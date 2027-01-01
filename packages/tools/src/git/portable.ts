/** 仅使用宿主限定的项目相对路径与摘要接口，不访问进程或网络。 */
import type { ToolSpec } from '@qywork/agent/loop'
import { redactSecrets } from '../secrets.ts'
import { history, indexChanges } from './changes.ts'
import type { GitFiles } from './objects.ts'
import { refs } from './refs.ts'

export function gitTool(open: (root: string, signal: AbortSignal) => GitFiles): ToolSpec {
  return {
    name: 'read_git',
    description:
      '只读访问项目根目录内的普通 Git 仓库。branches 列出本地分支；log 按第一父提交列出历史；staged 比较当前提交与暂存区；diff 按原始字节比较暂存区与已跟踪普通文件。不执行 Git 命令、过滤器或钩子。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['branches', 'log', 'staged', 'diff'] },
        path: {
          type: 'string',
          description: 'staged 或 diff 可选的项目相对路径，指定时显示普通文本文件的修改内容',
        },
        limit: { type: 'integer', minimum: 1, description: 'log 的提交数，默认 10' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    category: 'files',
    facet: '检索',
    summary: '只读查看 Git 分支、提交历史、暂存和工作树差异',
    verb: '读取',
    object: (a) =>
      a.action === 'branches' ? 'Git 分支' : a.action === 'log' ? 'Git 历史' : 'Git 差异',
    permissionEffect: 'read',
    parallelSafe: true,
    async fn(args, ctx) {
      try {
        ctx.signal.throwIfAborted()
        const files = open(ctx.workspaceRoot, ctx.signal)
        const path = typeof args.path === 'string' ? args.path : undefined
        if (path !== undefined) files.check(path)
        let text: string
        switch (args.action) {
          case 'branches':
            text =
              (await refs(files, 'branches')).branches
                .map((b) => `${b.current ? '*' : ' '} ${b.name}`)
                .join('\n') || '没有本地分支'
            break
          case 'log': {
            const limit = args.limit ?? 10
            if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
              throw new Error('limit 须为正整数')
            text = await history(files, limit)
            break
          }
          case 'staged':
          case 'diff':
            text = await indexChanges(files, path, args.action === 'staged')
            break
          default:
            return { status: 'failure', executed: false, message: '不支持该 Git 操作' }
        }
        ctx.signal.throwIfAborted()
        return { status: 'success', message: redactSecrets(text, ctx.secrets ?? { values: [] }) }
      } catch (error) {
        return {
          status: 'failure',
          executed: false,
          message: ctx.signal.aborted
            ? '已取消读取 Git'
            : error instanceof Error && !('code' in error)
              ? error.message
              : '无法读取项目中的 Git 数据，请核对目录授权和仓库格式',
        }
      }
    },
  }
}
