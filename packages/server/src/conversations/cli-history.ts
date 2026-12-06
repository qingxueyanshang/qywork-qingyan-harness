import { type ConversationId, parseWorkflowCall, type WorkflowCall } from '@qywork/core'
import { listRuns, listSteps, type Store } from '@qywork/store'

/** 只取该 CLI 节点的任务或审查指令，不向它转发工作流中其他成员的记录。 */
function nodeInstruction(call: WorkflowCall, id: string): string | undefined {
  if (call.kind === 'start') {
    const node = call.nodes.find((n) => n.id === id)
    return node?.kind === 'subagent' ? node.task.replaceAll('{goal}', () => call.goal) : undefined
  }
  const revision = call.revisions.find((r) => r.nodeId === id)
  return revision ? [call.note, revision.instruction].filter(Boolean).join('\n') : undefined
}

/** 没有本地可续接的外部句柄时，只从当前父会话的派发卡重建交接，包含分支复制的历史卡。 */
export function cliHistoryHandoff(
  store: Store,
  parent: ConversationId,
  child: ConversationId,
  cli: string,
  task: string,
): { prompt: string; note: string } | { error: string } {
  const records: string[] = []
  for (const run of listRuns(store, parent)) {
    for (const step of listSteps(store, run.id)) {
      if (step.toolName !== 'subagent' && step.toolName !== 'workflow') continue
      const p = step.payload
      if (p?.kind !== 'tool_result' && p?.kind !== 'tool_call') continue
      for (const [id, state] of Object.entries(p.nodes ?? {})) {
        if (state.subagentId !== child) continue
        const graph = step.toolName === 'workflow' && p.args ? parseWorkflowCall(p.args) : null
        const instruction = graph?.ok
          ? nodeInstruction(graph.call, id)
          : step.toolName === 'subagent' && typeof p.args?.task === 'string'
            ? p.args.task
            : undefined
        if (!instruction && !state.output && !state.error) continue
        records.push(
          JSON.stringify({
            instruction,
            phase: state.phase,
            output: state.output,
            error: state.error,
          }),
        )
      }
    }
  }
  if (!records.length) {
    return {
      error: `没有可交接的派发指令或回执。请在 task 中列出已有结果和待办事项，使用 cli=${cli} 新建独立子 agent。`,
    }
  }
  const note = `本次使用独立的 CLI 会话，仅交接本会话中该子 agent 的 ${records.length} 条派发记录（已保存的指令、状态与回执摘录），不包含 CLI 私有历史或运行中的进程。`
  return {
    note,
    prompt: `${note}\n以下为历史记录，仅供参考，不要重新执行历史任务。\n${records.join('\n')}\n\n本次任务：\n${task}`,
  }
}
