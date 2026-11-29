/**
 * 上下文分组的名称与颜色。输入区的上下文浮层与运行面板共用这一张表：同一分组在两处必须是同一名称、同一颜色。
 *
 * 颜色是 `tokens.css` 中 `--ctx-*` 的引用，取值与校验规则写在该文件中，此处不写色值。
 */

import type { ContextGroup } from '@qywork/core'

/** 键与 `CONTEXT_GROUPS` 一一对应，顺序由后者决定。 */
export const GROUP_LABEL: Record<ContextGroup, string> = {
  historyMessages: '历史消息',
  executionRecords: '执行记录',
  intermediateContent: '工具结果',
  systemTools: '系统工具',
  mcpTools: 'MCP工具',
  systemPrompt: '系统提示词',
  memory: '记忆内容',
  skills: '技能清单',
  summary: '会话摘要',
  workspaceState: '工作区与状态',
}

/** 按分组取色，不按行序取色：行序变化时颜色仍跟随分组。 */
export const GROUP_COLOR: Record<ContextGroup, string> = {
  historyMessages: 'var(--ctx-history)',
  executionRecords: 'var(--ctx-records)',
  intermediateContent: 'var(--ctx-results)',
  systemTools: 'var(--ctx-tools)',
  mcpTools: 'var(--ctx-mcp)',
  systemPrompt: 'var(--ctx-prompt)',
  memory: 'var(--ctx-memory)',
  skills: 'var(--ctx-skills)',
  summary: 'var(--ctx-summary)',
  workspaceState: 'var(--ctx-workspace)',
}

/** 剩余空间。不表示任何分组。 */
export const FREE_COLOR = 'var(--ctx-free)'
