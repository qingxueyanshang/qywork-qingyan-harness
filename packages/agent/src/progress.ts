/** 工具调用与待办状态的周期指纹。连续重复由核心包统一判定。 */
import { wyhash } from '@qywork/ai/text'

/** 稳定序列化：对象键排序，保证相同内容得到相同字符串。 */
function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`).join(',')}}`
}

/**
 * 指纹一律为定长摘要，不保留原始字符串：参数可能包含整份文件内容，结果可能包含图片
 * base64，原始字符串会在证据数组中保留整个 run。判等语义与稳定序列化一致；
 * 非加密哈希，不承担安全语义。
 */
function digest(payload: string): string {
  return wyhash(payload).toString(36)
}

export function rejectedArguments(outcome: {
  status: string
  executed?: boolean
  errorKind?: string
}): boolean {
  return (
    outcome.status === 'failure' &&
    outcome.executed === false &&
    outcome.errorKind === 'invalid_tool_arguments'
  )
}

export function cycleFingerprint(
  toolName: string,
  args: Record<string, unknown>,
  outcome: {
    status: string
    executed?: boolean
    message?: string
    errorKind?: string
    data?: unknown
    resources?: readonly { resourceId: string }[]
  },
): string {
  // 只有明确未执行的参数校验失败可以忽略参数。缺参项或其他结果变化仍会改变指纹，
  // 修正后真正执行的调用也重新按完整参数比较；权限拒绝、外部执行失败等保持原口径。
  const invalid = rejectedArguments(outcome)
  // 建议参数中的路径和文本随输入变化，不是新的校验结论。其余返回内容仍参与比较。
  const data =
    invalid &&
    outcome.data &&
    typeof outcome.data === 'object' &&
    Object.hasOwn(outcome.data, `${toolName}_args`)
      ? Object.fromEntries(
          Object.entries(outcome.data).filter(([key]) => key !== `${toolName}_args`),
        )
      : outcome.data
  return digest(
    stable({
      tool: toolName,
      arguments: invalid ? null : args,
      status: outcome.status,
      executed: outcome.executed ?? null,
      errorKind: outcome.errorKind ?? null,
      summary: outcome.message ?? '',
      resources: outcome.resources?.map((r) => r.resourceId) ?? [],
      result: data ?? null,
    }),
  )
}
