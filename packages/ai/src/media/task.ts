/**
 * 异步生成任务的等待：提交后按间隔查询，直到远端报告成功或失败，或用户停止。
 *
 * 不设总时长上限：远端每次查询都报告任务所处阶段，排队与生成的耗时由远端决定。
 * 任务号提供给调用方之后的其余失败（查询被拒绝、下载失败、进程停止）均不是终态：远端任务仍存在，
 * 可在服务商规定的结果保留期内用同一任务号接续取回。只有远端明确报告失败才是终态。
 */

import { log, type MediaDiagnostic, type MediaPhase } from '@qywork/core'
import { quotaExhausted } from '../errors.ts'
import {
  type RequestPolicy,
  recordingAnswers,
  runLogFields,
  sendJson,
  transientFailure,
} from './http.ts'
import { MediaError, type MediaRunOptions, type MediaUsage } from './types.ts'

const FIRST_INTERVAL_MS = 5_000
const MAX_INTERVAL_MS = 15_000
/**
 * 查询连续失败的容忍时长。等待中的画布卡片计入服务器的忙碌状态（阻止应用更新与系统睡眠），
 * 启动时又会自动取回：服务商长期不可达时不设上限会使应用持续处于忙碌状态。
 */
const MAX_FAILING_MS = 600_000

/**
 * 提交只执行一次；任务号缺失或为空时沿用 HTTP 诊断标为结果未知，不能当作明确拒绝后重发。
 * `upstream`：在正文中给出错误码的上游，见 `RequestPolicy.upstream`。
 */
export async function postTask(
  url: string,
  payload: unknown,
  auth: Record<string, string>,
  opts: MediaRunOptions,
  idOf: (body: Record<string, unknown>) => unknown,
  upstream?: RequestPolicy['upstream'],
): Promise<{ body: Record<string, unknown>; taskId: string }> {
  let taskId = ''
  opts.signal.throwIfAborted()
  const body = await sendJson(
    url,
    {
      method: 'POST',
      headers: payload instanceof FormData ? auth : { 'content-type': 'application/json', ...auth },
      body: payload instanceof FormData ? payload : JSON.stringify(payload),
    },
    opts.signal,
    {
      ...(upstream ? { upstream } : {}),
      validate(body) {
        const id = idOf(body)
        if (typeof id !== 'string' || !id.trim()) {
          const error = body.error as { code?: unknown; message?: unknown } | undefined
          const reason = failureDetail(error?.code ?? body.code, error?.message ?? body.message, '')
          return `接口没有返回有效任务号${reason ? `：${reason}` : ''}`
        }
        taskId = id
      },
    },
  )
  // 保存回执失败时仍将已收到的任务号返回上层，不能把已提交误当作尚未提交。
  await afterSubmit(taskId, opts.signal, async () => opts.onTask?.(taskId))
  return { body, taskId }
}

interface TaskOutput {
  url: string
  extra?: string[]
  usage?: MediaUsage
}

export type TaskState<T = TaskOutput> =
  | { state: 'pending'; status: string }
  /** `extra`：结果地址之外随任务返回的产物地址（方舟的尾帧图），与视频一同下载、一同落盘。 */
  | ({ state: 'done' } & T)
  /** `verbatim`：`message` 已是完整的报错文字，不加「远端任务失败」前缀（云端任务的失败原因即上游一侧的报错）。 */
  | {
      state: 'failed'
      message: string
      verbatim?: true
      outcome?: 'unknown' | 'rejected'
      cancelled?: boolean
    }

/** 传输阶段与已核实的任务进度。 */
export type TaskPhase = MediaPhase

const PHASES: Record<string, TaskPhase> = {
  preparing: 'preparing',
  uploading: 'uploading',
  submitting: 'submitting',
  checking: 'checking',
  querying: 'querying',
  requerying: 'requerying',
  downloading: 'downloading',
  created: 'created',
  submitted: 'created',
  pending: 'pending',
  saving: 'saving',
  queued: 'queued',
  running: 'running',
  in_progress: 'running',
  processing: 'running',
}

/** 将协议状态与本地执行阶段归并为显示阶段，无法识别时不推断进度。 */
export function taskPhase(status: string): TaskPhase | null {
  // 百炼 PENDING 明确表示排队；其他协议的 pending 不说明所处阶段。
  if (status === 'PENDING') return 'queued'
  const key = status.toLowerCase()
  return Object.hasOwn(PHASES, key) ? PHASES[key]! : null
}

/** 只接受该协议声明的进行中状态；响应异常交给 afterSubmit 保留任务，不能编造排队或终态失败。 */
export function pendingTask(
  status: string,
  allowed: readonly string[],
): Extract<TaskState, { state: 'pending' }> {
  if (!allowed.includes(status))
    throw new MediaError(`无法确认远端任务状态：${status || '接口未返回状态'}`)
  return { state: 'pending', status }
}

/**
 * 远端报告失败时显示的原因：错误码与错误信息原文；两者都没有时使用该状态的说明。
 * 不显示 `failed` / `FAILED` 等状态值本身，它与「远端任务失败」重复。
 */
export function failureDetail(code: unknown, message: unknown, fallback: string): string {
  const parts = [code, message].flatMap((v) =>
    (typeof v === 'string' && v.trim()) || typeof v === 'number' ? [String(v).trim()] : [],
  )
  return parts.length ? parts.join('：').slice(0, 500) : fallback
}

/** 任务完成：结果地址与查询结果中的计量。 */
export type TaskDone<T = TaskOutput> = Extract<TaskState<T>, { state: 'done' }>

/** 远端明确报告失败：终态，任务号不再用于接续。 */
class RemoteTaskFailed extends MediaError {}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

/**
 * 等待任务完成，返回结果地址与计量。首次查询不等待：接续取回时任务通常已完成。
 * 查询遇到可重发的失败（`transientFailure`：连接中断、静默超时、被限流或暂时不可用）时按间隔继续查询，
 * 连续失败超过 `MAX_FAILING_MS` 才结束本地等待；不按次数计算，短时的网络波动不结束等待。
 * 其余查询错误立即结束本地等待，其中包括错误码为额度用尽的 429（各适配器的查询带 `RequestPolicy.upstream`，按该上游的错误码归类）。
 * 两种情况都由 `afterSubmit` 附带任务号供取回；持续失败而结束时，报错带最后一次查询失败的诊断与失败码。
 * 状态变化时经 `onStatus` 回报一次并写一行日志（带 `reportingRetries` 登记的日志标识），不按查询次数回报。
 */
export async function waitTask<T = TaskOutput>(
  check: () => Promise<TaskState<T>>,
  opts: MediaRunOptions,
  // 云端编号只供查询，须由云端另行确认是否已取得模型服务任务号。
  queryPhase: (interrupted: boolean) => MediaPhase = (interrupted) =>
    interrupted || opts.resumeTaskId ? 'requerying' : 'created',
): Promise<TaskDone<T>> {
  opts.signal.throwIfAborted()
  opts.onPhase?.(queryPhase(false))
  let interval = FIRST_INTERVAL_MS
  let last = ''
  let failingSince: number | undefined
  for (;;) {
    opts.signal.throwIfAborted()
    const seen: { last?: MediaDiagnostic } = {}
    const s = await recordingAnswers(seen, check).catch((err: unknown) => {
      if (opts.signal.aborted) throw err
      if (failingSince === undefined) opts.onPhase?.(queryPhase(true))
      last = ''
      if (!transientFailure(err)) throw err
      const reason = err instanceof Error ? err.message : String(err)
      failingSince ??= Date.now()
      if (Date.now() - failingSince >= MAX_FAILING_MS)
        throw new MediaError(
          `任务查询连续失败超过 ${MAX_FAILING_MS / 1000} 秒，已停止等待：${reason}`,
          {
            cause: err,
            ...(err instanceof MediaError && err.diagnostic ? { diagnostic: err.diagnostic } : {}),
            ...(err instanceof MediaError && err.code ? { code: err.code } : {}),
          },
        )
      log.warn('media', `${reason}；继续查询原任务`, runLogFields())
      return null
    })
    if (s) failingSince = undefined
    if (s?.state === 'done') return s
    // 上游报告的失败原因提及额度或余额用尽时记为额度用尽：云端据此替换运营方一侧的原文（`MediaError.code`）。
    // 诊断取自报告失败的那次查询的答复，结果为 `failed`（远端受理后报告失败）。
    if (s?.state === 'failed')
      throw new RemoteTaskFailed(
        s.verbatim ? s.message : s.cancelled ? '已确认取消' : `远端任务失败：${s.message}`,
        {
          ...(s.cancelled ? { cancelled: true } : {}),
          ...(quotaExhausted(s.message) ? { code: 'insufficient_quota' as const } : {}),
          ...(seen.last
            ? {
                diagnostic: {
                  ...seen.last,
                  stage: 'query',
                  kind: 'http',
                  outcome: s.outcome ?? 'failed',
                },
              }
            : {}),
        },
      )
    if (s && s.status !== last) {
      last = s.status
      log.info('media', `上游任务状态：${s.status}`, runLogFields())
      opts.onStatus?.(s.status)
    }
    await sleep(interval, opts.signal)
    interval = Math.min(Math.round(interval * 1.5), MAX_INTERVAL_MS)
  }
}

/**
 * 包装任务号提供给调用方之后的全部步骤：远端失败与用户停止原样抛出；其余失败附带任务号，
 * 调用方据此保留任务记录，之后接续取回，不重新提交。
 * 包装保留原错误的诊断与失败码，诊断的结果记为 `available`（远端任务仍在、可按任务号取回）。
 * 不要保留查询请求自身的 `rejected`：调用方按该值判定生成没有被受理（`runtime` 的生成端口据此允许本轮重新提交）。
 */
export async function afterSubmit<T>(
  taskId: string,
  signal: AbortSignal,
  step: () => Promise<T>,
  queryOnly = false,
): Promise<T> {
  try {
    return await step()
  } catch (err) {
    if (signal.aborted || err instanceof RemoteTaskFailed) throw err
    if (err instanceof MediaError && err.pendingTaskId) throw err
    const reason = err instanceof Error ? err.message : String(err)
    const facts = err instanceof MediaError ? err : undefined
    const notice = queryOnly
      ? `可按原编号 ${taskId} 继续查询，请勿重复提交`
      : `远端任务 ${taskId} 仍可取回`
    throw new MediaError(`${reason}（${notice}）`, {
      pendingTaskId: taskId,
      ...(facts?.diagnostic
        ? { diagnostic: { ...facts.diagnostic, outcome: 'available' as const } }
        : {}),
      ...(facts?.code ? { code: facts.code } : {}),
    })
  }
}
