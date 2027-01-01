/** 只有通过自检且允许本机运行的会话才提供此端口。源码和标准输入不交给系统命令解释器。 */
import { boundExecutedOutcome, definePort, type ToolSpec } from '@qywork/agent'
import { redactSecrets } from '../../secrets.ts'
import { type MobilePython, outputLimit } from './host.ts'

export const MobilePythonPort = definePort<Pick<MobilePython, 'run'>>('mobilePython')

export const mobilePythonTool: ToolSpec = {
  name: 'run_python',
  description:
    '在本机隔离的 CPython 中执行源码。仅接收 code 和可选的标准输入，每次从空环境开始。不能访问项目、宿主文件、网络或进程，不能安装依赖。',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Python 源码' },
      stdin: { type: 'string', description: '标准输入，换行须写出，传完即关闭' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  requires: [MobilePythonPort],
  verb: '运行',
  object: () => 'Python',
  category: 'code',
  facet: '执行',
  summary: '在本机隔离环境运行 Python',
  permissionEffect: 'execute',
  parallelSafe: false,
  async fn(args, ctx) {
    const host = ctx.port(MobilePythonPort)
    if (!host || process.platform !== 'android')
      return { status: 'failure', executed: false, message: '本机未提供隔离 Python' }
    if (ctx.signal.aborted) return { status: 'failure', executed: false, message: '已取消' }
    if (
      typeof args.code !== 'string' ||
      !args.code.trim() ||
      args.code.includes('\0') ||
      (args.stdin !== undefined && typeof args.stdin !== 'string')
    )
      return { status: 'failure', executed: false, message: '需要 Python 源码和可选的文本标准输入' }
    const { exitCode, stdout, stderr } = await host.run(args.code, args.stdin ?? '', ctx.signal)
    const limited = stdout.length >= outputLimit || stderr.length >= outputLimit
    const reason = ctx.signal.aborted
      ? '已取消'
      : limited
        ? '输出超过限制，已停止运行'
        : `退出码 ${exitCode}`
    const message = redactSecrets(
      [reason, stdout && `标准输出：\n${stdout}`, stderr && `标准错误：\n${stderr}`]
        .filter(Boolean)
        .join('\n'),
      ctx.secrets ?? { values: [] },
    )
    return boundExecutedOutcome(
      ctx,
      {
        status: exitCode === 0 && !limited && !ctx.signal.aborted ? 'success' : 'failure',
        executed: true,
        message,
        data: { exitCode },
      },
      { toolName: 'run_python', sourceType: 'python' },
    )
  },
}
