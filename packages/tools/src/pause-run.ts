import type { ToolSpec } from '@qywork/agent'

export const pauseRunTool: ToolSpec = {
  name: 'pause_run',
  description:
    '仅在用户明确要求现在暂停整个当前任务时调用。保留待办，不用于普通插问、引用暂停指令或只停止一个子任务。',
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  verb: '停止',
  object: () => '当前任务',
  category: 'planning',
  facet: '执行控制',
  summary: '按用户指令暂停本轮执行',
  permissionEffect: 'internal_control',
  interruptsRun: true,
  async fn(args) {
    if (Object.keys(args).length)
      return { status: 'failure', executed: false, message: 'pause_run 不接受参数。' }
    return { status: 'success', message: '本轮执行已暂停，待办进度未更改。' }
  },
}
