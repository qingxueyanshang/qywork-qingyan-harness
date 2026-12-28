/**
 * 云端生成协议（`qywork_images` / `qywork_videos` / `qywork_speech`）：请求提交到云端的生成任务接口，
 * 云端以上游接口运行原协议的适配器并按计量 × 单价扣费。
 *
 * 提交 `POST {base}/v1/media/jobs`（multipart：`request` JSON 与 `input.<用途>` 素材），任务号由本机生成并随 `request` 提交；
 * 查询 `GET {base}/v1/media/jobs/{id}`，结果 `GET {base}/v1/media/jobs/{id}/files/{n}`，撤销 `POST {base}/v1/media/jobs/{id}/cancel`。
 * 云端任务的终态：成功、失败（云端已退回）、已撤销、结果不明（云端已全额退回）。后三者都不计费，连同原因返回调用方。
 * 查询时云端答复任务不存在（404）同为终态：任务没有建立，没有扣费。
 * 金额取云端回报的扣费（`billed`，积分）：云端按请求参数计量，本地不另行计算。
 */

import {
  cloudMediaParams,
  log,
  type MediaPhase,
  mediaParamValues,
  type RetryWait,
  resolveMediaParam,
} from '@qywork/core'
import type { MediaModelSpec } from '../catalog.ts'
import {
  confirmedRejected,
  download,
  getJson,
  reportingRetries,
  runLogFields,
  sendJson,
} from '../http.ts'
import { afterSubmit, postTask, taskPhase, waitTask } from '../task.ts'
import {
  type MediaAdapter,
  type MediaCancel,
  MediaError,
  type MediaProfile,
  type MediaRequest,
  type MediaResult,
  type MediaRunOptions,
} from '../types.ts'

/** 云端任务结果不明时向用户显示的原因。 */
const UNKNOWN_REASON: Record<string, string> = {
  stuck: '等待期内未取得生成结果',
  query_failed: '查询或下载结果持续失败',
  submit_lost: '提交未收到有效回执，无法确认是否已创建任务',
}

/** 云端答复任务不存在时的结果。 */
const NOT_ESTABLISHED = '任务未建立，未扣费'

/** 云端任务号的格式：`mj_` 加 16 位十六进制。本机提交时生成，云端按同一格式校验并以它为预扣流水的引用。 */
export const CLOUD_JOB_ID = /^mj_[0-9a-f]{16}$/

/** 生成一个云端任务号（`CLOUD_JOB_ID`）。 */
export function newCloudJobId(): string {
  return `mj_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
}

/** 云端答复任务不存在（404）。 */
function notFound(err: unknown): boolean {
  return err instanceof MediaError && err.status === 404 && err.responseCode === 'not_found'
}

function jobPath(base: string, id: string): string {
  return `${base}/v1/media/jobs/${encodeURIComponent(id)}`
}

interface CloudJob {
  /** 云端任务状态不能证明模型服务已经受理。 */
  status: string
  taskCreated: boolean
  failureStage: 'upload' | 'submit' | 'generation' | 'processing' | null
  refunded: boolean
  /** 云端实际执行阶段。 */
  phase?: string | null
  /** 上游拒绝后云端正在等待重试；不在等待时为 null。 */
  retry?: RetryWait | null
  error: string | null
  unknownReason: string | null
  credits: number
  files: number
}

function progress(job: CloudJob): MediaPhase {
  const phase = typeof job.phase === 'string' ? taskPhase(job.phase) : null
  if (phase === 'downloading' || phase === 'saving' || phase === 'pending') return phase
  if (job.taskCreated === true)
    return phase === 'queued' || phase === 'running' || phase === 'requerying' ? phase : 'created'
  if (phase === 'checking' || phase === 'uploading' || phase === 'preparing') return phase
  return 'submitting'
}

/** 只使用云端实际结算回执，不从失败原因或预扣金额推断退款。 */
function settlement(job: CloudJob): string {
  if (job.refunded === true && job.credits === 0) return '，积分已退回'
  if (job.refunded === false && job.credits === 0) return '，未扣费'
  return ''
}

export class CloudMediaAdapter implements MediaAdapter {
  constructor(
    private readonly profile: MediaProfile,
    readonly spec: MediaModelSpec,
  ) {}

  get kind() {
    return this.profile.kind
  }

  /** 云端接口的地址是站点根地址（如 `https://qywork.io`），不按 OpenAI 兼容地址补 `/v1`。 */
  private base(): string {
    const base = this.profile.baseUrl?.replace(/\/+$/, '')
    if (!base) throw new MediaError('接口缺少地址')
    return base
  }

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.profile.apiKey}`, ...this.profile.headers }
  }

  async run(req: MediaRequest, opts: MediaRunOptions): Promise<MediaResult> {
    const base = this.base()
    const auth = this.auth()
    const taskId = opts.resumeTaskId ?? (await this.submit(base, auth, req, opts))
    const path = jobPath(base, taskId)
    return afterSubmit(
      taskId,
      opts.signal,
      async () => {
        let reportedRetry = false
        let last: MediaPhase = opts.resumeTaskId ? 'querying' : 'submitting'
        let created = false
        const done = await waitTask<{ job: CloudJob }>(
          async () => {
            // 重试提示只保留到下一次查询开始，等待响应期间不能确认云端仍在等待重试。
            if (reportedRetry) {
              reportedRetry = false
              opts.onRetry?.(null)
            }
            const job = (await getJson(path, auth, opts.signal).catch((err: unknown) => {
              if (!created && notFound(err)) return null
              throw err
            })) as CloudJob | null
            if (!job) {
              log.warn('media', `云端答复任务不存在，判为${NOT_ESTABLISHED}`, {
                ...runLogFields(),
                job: taskId,
              })
              return {
                state: 'failed',
                message: NOT_ESTABLISHED,
                verbatim: true,
                outcome: 'rejected',
              }
            }
            if (job.status === 'succeeded') {
              if (
                !Number.isSafeInteger(job.files) ||
                job.files < 1 ||
                !Number.isFinite(job.credits)
              )
                throw new MediaError('云端未返回有效结果信息')
              return { state: 'done', job }
            }
            if (job.status === 'queued' || job.status === 'running') {
              if (job.retry) {
                reportedRetry = true
                opts.onRetry?.(job.retry)
              }
              created = job.taskCreated === true
              last = progress(job)
              return { state: 'pending', status: last }
            }
            if (job.status === 'unknown') {
              const reason = UNKNOWN_REASON[job.unknownReason ?? ''] ?? '未能确认生成结果'
              return {
                state: 'failed',
                outcome: 'unknown',
                verbatim: true,
                message: `已结束：${reason}${settlement(job)}`,
              }
            }
            if (job.status === 'cancelled')
              return {
                state: 'failed',
                message: `已确认取消${settlement(job)}`,
                verbatim: true,
                cancelled: true,
              }
            if (job.status !== 'failed') throw new MediaError('无法确认云端任务状态')
            const rejected = job.failureStage === 'submit' || job.failureStage === 'upload'
            const label =
              job.failureStage === 'upload'
                ? '上传失败'
                : job.failureStage === 'processing'
                  ? '处理失败'
                  : rejected
                    ? '提交失败'
                    : '生成失败'
            const detail = job.error && job.error !== label ? `：${job.error}` : ''
            return {
              state: 'failed',
              message: `${label}${settlement(job)}${detail}`,
              verbatim: true,
              ...(rejected ? { outcome: 'rejected' as const } : {}),
            }
          },
          opts,
          (interrupted) => {
            if (!interrupted) return last
            if (created) return 'requerying'
            return last === 'checking' ? 'checking' : 'querying'
          },
        )
        const files = []
        for (let n = 0; n < done.job.files; n++) {
          files.push(await download(`${path}/files/${n}`, opts.signal, auth))
        }
        return {
          files,
          usage: {
            ...(this.spec.kind === 'qywork_images' ? { images: files.length } : {}),
            billed: { amount: done.job.credits, currency: 'CREDIT' },
          },
        }
      },
      true,
    )
  }

  /**
   * 提交任务，返回任务号。任务号由本机生成，云端已有该任务号的任务时不重复建立、不重复扣费。
   * 提交后没有收到有效应答（连接在发出后断开、网关的 5xx、响应无法解析）时按任务号查询一次：
   * 云端已建立任务则按已提交继续等待；答复任务不存在则判为未受理，可以重新提交；查询失败时带任务号结束等待，之后取回时再查询。
   * 查询之前先向调用方提供任务号（`onTask`）：确认期间停止或查询失败时，任务记录中已有任务号。
   * 提交请求已发出、应答到达之前停止时同样先提供任务号再结束：云端可能已建立任务并扣费，之后按任务号取回或确认未建立。
   * 被拒绝后等待重试期间停止时不提供：上一次请求已被答复拒绝，下一次尚未发出，云端没有该任务，任务记录随之删除。
   * 发出之前由 onSubmit 保存查询编号，以便进程退出后核对。onTask 只在收到答复或需要核对时通知调用方。
   * 确认的发起（带原始失败的诊断）与结论各写一行日志，带任务号：已扣费而本机判为未建立时，据此与云端的任务记录对照。
   */
  private async submit(
    base: string,
    auth: Record<string, string>,
    req: MediaRequest,
    opts: MediaRunOptions,
  ): Promise<string> {
    const id = newCloudJobId()
    const form = new FormData()
    const images = req.inputs.filter((i) => i.role === 'reference').length
    const values = mediaParamValues(this.spec.params, req.params)
    const resolved = this.spec.params.map((p) =>
      resolveMediaParam(p, req.operation, values, images),
    )
    // 素材类型随请求正文提交，与 `input.<用途>` 文件按顺序对应：Bun 1.4.2 解析 multipart 时不读取各部分的
    // Content-Type，只按文件名扩展名与 PNG / JPEG 文件头判定，WAV、MP3 等素材的类型为空。
    form.set(
      'request',
      JSON.stringify({
        id,
        model: this.profile.model,
        operation: req.operation,
        prompt: req.prompt,
        params: cloudMediaParams(resolved, req.params),
        mimes: req.inputs.map((i) => i.mime),
      }),
    )
    for (const input of req.inputs) {
      form.append(`input.${input.role}`, new Blob([input.bytes], { type: input.mime }), 'blob')
    }
    // 提交请求已发出、尚未得到答复：每次发出时为 true，被拒绝而进入重试等待、收到任务号时为 false。
    let pending = false
    const watched: MediaRunOptions = {
      ...opts,
      onSubmit: async () => {
        await opts.onSubmit?.(id)
        pending = true
      },
      onRetry: (retry, failure) => {
        if (retry) pending = false
        opts.onRetry?.(retry, failure)
      },
      onTask: async (taskId) => {
        pending = false
        await opts.onTask?.(taskId)
      },
    }
    try {
      return (
        await reportingRetries(watched, () =>
          postTask(`${base}/v1/media/jobs`, form, auth, watched, (body) => body.id),
        )
      ).taskId
    } catch (err) {
      if (opts.signal.aborted) {
        const rejected = err instanceof MediaError && err.diagnostic?.outcome === 'rejected'
        if (pending && !rejected) await opts.onTask?.(id)
        throw err
      }
      if (!(err instanceof MediaError) || err.diagnostic?.outcome !== 'unknown') throw err
      const fields = { ...runLogFields(), job: id }
      log.warn('media', `提交结果未知，按任务号查询云端是否已建立任务：${err.message}`, {
        ...fields,
        diagnostic: err.diagnostic,
      })
      opts.onPhase?.('checking')
      await afterSubmit(id, opts.signal, async () => opts.onTask?.(id), true)
      const established = await afterSubmit(
        id,
        opts.signal,
        () =>
          getJson(jobPath(base, id), auth, opts.signal).then(
            () => true,
            (query: unknown) => {
              if (notFound(query)) return false
              if (!opts.signal.aborted) {
                const reason = query instanceof Error ? query.message : String(query)
                log.warn('media', `按任务号确认失败，带任务号结束等待：${reason}`, fields)
              }
              throw query
            },
          ),
        true,
      )
      if (!established) {
        log.warn('media', `云端答复任务不存在，判为未受理：${NOT_ESTABLISHED}`, fields)
        throw confirmedRejected(err, NOT_ESTABLISHED)
      }
      log.info('media', '云端已建立该任务，按已提交继续等待', fields)
      return id
    }
  }

  /**
   * 撤销任务。以答复中的任务状态判定：`cancelled` 为已撤销，其余状态与 409（上游已开始、不支持撤销、任务已结束）均为 `started`。
   * 不要按 HTTP 状态判定：云端对已成功的任务可能以 200 答复该任务，判为已撤销时调用方删除任务记录，已扣费的结果无法取回。
   */
  async cancel(taskId: string, signal: AbortSignal): Promise<MediaCancel> {
    try {
      const job = await sendJson(
        `${this.base()}/v1/media/jobs/${encodeURIComponent(taskId)}/cancel`,
        { method: 'POST', headers: this.auth() },
        signal,
      )
      return job.status === 'cancelled' ? 'cancelled' : 'started'
    } catch (err) {
      // 按结果计费（成功计费、失败退回），与「无法撤销」同义。
      if (err instanceof MediaError && err.status === 409) return 'started'
      throw err
    }
  }
}
