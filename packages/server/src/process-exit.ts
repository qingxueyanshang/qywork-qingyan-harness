/**
 * 桌面外壳把上一个 qy serve 进程的终态交给恢复进程时使用的字段，只含必要字段。
 * 它随凭据经标准输入的那一行 JSON 交付（`previousExit`），不经环境变量：其中的 stderr 尾部
 * 可能含有任意输出，环境块由 serve 启动的全部子进程继承。
 */

import type { ProcessExitObservation } from '@qywork/store'
import { redactSecrets } from '@qywork/tools'

const KINDS = new Set<unknown>(['terminated', 'output_channel_closed'])

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 退出事实按进程归属。缺少进程编号、种类或时间时不能据此判断崩溃来源。
 */
export function processExitObservationOf(value: unknown): ProcessExitObservation | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const fields = value as Record<string, unknown>
  const observedAt = finiteNumber(fields.observedAtMs)
  const ownerPid = finiteNumber(fields.pid)
  if (
    !KINDS.has(fields.kind) ||
    observedAt === null ||
    ownerPid === null ||
    !Number.isSafeInteger(ownerPid) ||
    ownerPid <= 0
  )
    return undefined
  const memory = fields.memoryAtExit as Record<string, unknown> | undefined
  const availableBytes = finiteNumber(memory?.availableBytes)
  const physicalBytes = finiteNumber(memory?.physicalBytes)
  const committedBytes = finiteNumber(memory?.committedBytes)
  const commitLimitBytes = finiteNumber(memory?.commitLimitBytes)
  const result: ProcessExitObservation = {
    source: 'desktop_sidecar',
    ownerPid,
    observedAt,
    exitKind: fields.kind as ProcessExitObservation['exitKind'],
    exitCode: finiteNumber(fields.code),
    signal: finiteNumber(fields.signal),
    stderrTail: typeof fields.stderrTail === 'string' ? fields.stderrTail.trim() || null : null,
  }
  if (
    availableBytes !== null &&
    availableBytes >= 0 &&
    physicalBytes !== null &&
    physicalBytes > 0 &&
    committedBytes !== null &&
    committedBytes >= 0 &&
    commitLimitBytes !== null &&
    commitLimitBytes > 0
  ) {
    result.memoryAtExit = { availableBytes, physicalBytes, committedBytes, commitLimitBytes }
  }
  return result
}

/** 原生层无法读取 provider 配置；到 server 持久化边界才有完整的凭证集，可据此安全脱敏。 */
export function sanitizeProcessExitObservation(
  observation: ProcessExitObservation,
  secrets: { values: string[] },
): ProcessExitObservation {
  return {
    ...observation,
    stderrTail: observation.stderrTail
      ? redactSecrets(observation.stderrTail, secrets).slice(-8_192)
      : null,
  }
}
