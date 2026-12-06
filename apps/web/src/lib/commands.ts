/**
 * 输入区的斜杠命令表。
 *
 * 此处只放输入过程中需要使用的动作。
 * 设置与面板各有可见入口，不为它们另建搜索导航。
 */

import { ROLE_COMMAND } from '@qywork/core'
import type { JSX } from 'solid-js'
import {
  IconBranch,
  IconNewChat,
  IconSpinner,
  IconTarget,
  IconUsers,
} from '../components/Icons.tsx'
import { slashQuery } from './slash.ts'
import {
  compactContext,
  explainApiError,
  forkConversation,
  newConversation,
  sendMessage,
  setGoal,
  setState,
  state,
} from './store/index.ts'

export interface Command {
  id: string
  label: string
  /** 输入框中使用的斜杠命令名。 */
  slash: string
  /** 用一句话说明代价或结果去向。 */
  hint?: string
  icon: (p: { size?: number }) => JSX.Element
  /**
   * 该命令接受参数。选中时只把 `/名字 ` 填入草稿，由用户输入参数后回车提交。
   * `optional` 为 true 时参数可省略：不写参数直接回车即执行。
   */
  arg?: { placeholder: string; optional?: true; verbatim?: true }
  /** 异步命令返回未发送参数应保存到的会话 id；null 表示已发送。 */
  run(arg?: string): undefined | Promise<string | null>
}

export function buildCommands(): Command[] {
  return [
    {
      id: 'new',
      label: '新对话',
      slash: 'new',
      hint: '当前对话保留在列表中',
      icon: IconNewChat,
      // 参数是新会话的第一条消息：回车后新建会话并发送；不写参数直接回车只新建会话。
      arg: { placeholder: '新会话的第一条消息', optional: true },
      run: (message) =>
        void newConversation()
          .then(() => {
            if (message) sendMessage(message)
          })
          .catch((e: unknown) =>
            setState('notice', {
              reason: 'new_conversation_failed',
              message: `无法新建会话：${explainApiError(e, '请求失败')}`,
            }),
          ),
    },
    {
      id: 'fork',
      label: '创建会话分支',
      slash: 'fork',
      hint: '复制会话和子 agent，正在执行的任务仍在原会话运行',
      icon: IconBranch,
      arg: { placeholder: '新对话', verbatim: true },
      run: (title) => forkConversation(title ?? ''),
    },
    {
      id: 'compact',
      // 标题显示当前占用：用户依据该数值决定是否压缩，放在别处会迫使用户另行查询。
      label: state.context ? `压缩上下文（当前 ${state.context.percent}%）` : '压缩上下文',
      slash: 'compact',
      hint: '早期轮次压缩为摘要，模型不再读取原文',
      icon: IconSpinner,
      run: () => void compactContext(),
    },
    {
      id: 'goal',
      label: '设定目标',
      slash: 'goal',
      // 边界：该命令会自动逐轮执行。
      hint: '逐轮自动执行，直到完成或点击停止',
      arg: { placeholder: '描述要达成的目标' },
      icon: IconTarget,
      run: (objective) => void setGoal(objective ?? ''),
    },
    {
      id: 'role',
      label: '创建角色',
      slash: ROLE_COMMAND.slice(1),
      hint: '写入当前项目的 Agent Team，之后可通过 @ 调用',
      arg: { placeholder: '描述角色的职责与工作方式' },
      icon: IconUsers,
      // 原文作为用户消息进入当前会话；提示词依据该前缀将其识别为明确的创建角色请求。
      // 角色是持久定义，不是本次任务的子 agent。
      run: (description) => void sendMessage(`${ROLE_COMMAND} ${description ?? ''}`.trimEnd()),
    },
  ]
}

export function matchSlash(draft: string): Command[] {
  const q = slashQuery(draft)
  if (q === null) return []
  return buildCommands().filter((c) => c.slash.startsWith(q))
}
