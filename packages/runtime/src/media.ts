/**
 * 生成端口的实现：选择模型、由输入推断操作、按目录校验参数、调用生成接口。读取输入与写入产物由工具负责（`tools/generate.ts`）。
 * 使用对话模型的类别按 `CHAT_GENERATORS` 分派：`art` 写出 HTML 页面，`text` 写出文本。
 *
 * 失败一律返回 `{ ok: false, message }`，消息直接提供给大模型阅读，须写明修改方法：可选的模型、合法的取值。
 * 用户停止时 signal 中止，异常原样抛出，由工具波次按中断处理收尾。
 */

import { join } from 'node:path'
import {
  buildMediaAdapter,
  isLocalEndpoint,
  lookupMediaModel,
  type MediaCancel,
  MediaError,
  type MediaImageResult,
  type MediaInput,
  type MediaModelSpec,
  type MediaOperation,
  type MediaUsage,
  mediaCost,
  mediaInputInfo,
  operationLabel,
  validateMediaCall,
} from '@qywork/ai'
import {
  type ChatOutput,
  isChatOutput,
  log,
  type MediaKind,
  type MediaOutput,
  type MediaSpend,
  mediaOperationFor,
  modelMention,
} from '@qywork/core'
import type { MediaCall, MediaCallResult, MediaPort, OfficePort } from '@qywork/tools'
import { generateArt } from './art.ts'
import type { ChatDeps } from './chat-generate/run.ts'
import { generateText } from './chat-generate/text.ts'
import {
  configDir,
  listMediaModels,
  type ModelRef,
  type QyConfig,
  resolveMediaModel,
  savedDisplayName,
} from './config.ts'

/** 结果下载的临时文件目录，位于全局数据目录下（`DownloadOptions.dir`）。 */
const DOWNLOAD_DIR = 'downloads'

import { mediaParameterTable } from './prompt.ts'

const OUTPUT_LABEL: Record<MediaOutput, string> = { image: '图像', video: '视频', audio: '音频' }

/** 使用对话模型的类别各自的实现，不经生成目录。 */
const CHAT_GENERATORS: Record<
  ChatOutput,
  (
    config: QyConfig,
    call: MediaCall,
    signal: AbortSignal,
    deps: ChatDeps,
  ) => Promise<MediaCallResult>
> = { art: generateArt, text: generateText }

/**
 * 由输入推断操作。操作不由大模型选择：可减少一个易填错的枚举参数，也避免出现选择了图生视频却未提供图片的情况。
 * 输入组合本身无效时返回 `problem`，直接拒绝。
 */
export function operationOf(
  type: MediaOutput,
  inputs: MediaInput[],
): { operation: MediaOperation } | { problem: string } {
  const count = (role: MediaInput['role']) => inputs.filter((i) => i.role === role).length
  if (type === 'audio') {
    return inputs.some((i) => i.role !== 'audio')
      ? { problem: '音频生成只接受参考音频' }
      : { operation: 'speech' }
  }
  const first = count('first_frame')
  const last = count('last_frame')
  if (first > 1 || last > 1) return { problem: '首帧、尾帧各只能提供一张' }
  return {
    operation: mediaOperationFor(
      type,
      inputs.map((i) => i.role),
    ),
  }
}

/**
 * 一次成功生成的花费。数量按类别取接口返回的张数、秒数或字符数，金额由 `mediaCost` 计算。
 * 图片在服务商返回产物时计量，下载是否成功不改变该次计量。
 */
function spendOf(
  spec: MediaModelSpec,
  usage: MediaUsage,
  output: MediaOutput,
  target: { kind: MediaKind; provider: string; model: string },
): MediaSpend {
  const { cost, currency } = mediaCost(spec, usage)
  const quantity =
    output === 'image' ? usage.images : output === 'video' ? usage.seconds : usage.characters
  return {
    kind: target.kind,
    provider: target.provider,
    model: target.model,
    output,
    quantity: quantity ?? null,
    cost,
    currency,
    at: Date.now(),
  }
}

/**
 * `onSpend`：服务商返回生成结果时传出花费，由调用方记入账本。
 * `office`：Office 端口，使用对话模型的类别在模型不接受原生视频时据此抽帧；没有时这类视频无法发送。
 */
export function makeMediaPort(
  config: QyConfig,
  onSpend?: (spend: MediaSpend, taskId?: string) => void,
  office?: OfficePort,
  rememberTask?: (task: { taskId: string; provider: string; model: string }) => void,
): MediaPort {
  // 端口按一轮执行创建；结果未知或待取回时，本轮只允许恢复该类产物，避免自动重发计费请求。
  const unresolved = new Set<MediaOutput>()
  return {
    displayName: (type, provider, model) => savedDisplayName(config, type, { provider, model }),
    parameterTable: (output) => mediaParameterTable(listMediaModels(config), output),
    async generate(call: MediaCall, signal: AbortSignal): Promise<MediaCallResult> {
      if (isChatOutput(call.type)) {
        return CHAT_GENERATORS[call.type](config, call, signal, {
          ...(onSpend ? { onSpend } : {}),
          ...(office ? { office } : {}),
        })
      }
      if (unresolved.has(call.type) && !call.resumeImageResult && !call.resumeTaskId) {
        log.warn('media', '本轮结果尚未确认，未提交新的生成', {
          type: call.type,
          ...call.logFields,
        })
        return {
          ok: false,
          executed: false,
          message: `本轮${call.type === 'image' ? '图片' : OUTPUT_LABEL[call.type]}结果尚未确认，本轮不再提交新的生成；已有任务记录时请取回原结果。用户在下一条消息中要求重新生成后，方可再次提交。`,
        }
      }
      const type = call.type
      const label = OUTPUT_LABEL[type]
      // 消息同时提供给用户阅读：模型一律按 `modelMention` 提及，大模型按清单中的名称对应 provider 与 model。
      const mention = (ref: ModelRef) => modelMention(ref, savedDisplayName(config, type, ref))
      const candidates = listMediaModels(config).filter((m) => m.output === type)
      const choices =
        candidates
          .filter((m) => !m.delisted)
          .map(mention)
          .join('、') || '（无）'
      const ref =
        call.provider !== undefined && call.model !== undefined
          ? { provider: call.provider, model: call.model }
          : undefined
      const target = resolveMediaModel(config, type, ref)
      if (!target) {
        return {
          ok: false,
          executed: false,
          message: ref
            ? `未找到该${label}模型：${mention(ref)}。可选：${choices}`
            : `没有默认的${label}模型，请通过 provider 与 model 指定。可选：${choices}`,
        }
      }
      // 本机地址不要求 key，与对话请求相同（`isLocalEndpoint`）。
      if (!target.onDevice && !target.apiKey && !isLocalEndpoint(target.baseUrl)) {
        return {
          ok: false,
          executed: false,
          message: `接口 ${target.provider} 未配置 API Key，请在设置 → 模型中填写`,
        }
      }
      // 渠道已不再计费该型号，提交必然被拒绝；已提交的任务仍可取回。
      if (target.delisted && !call.resumeTaskId && !call.resumeImageResult) {
        return {
          ok: false,
          executed: false,
          message: `${mention(target)} 已下架，未发出请求。可选：${choices}`,
        }
      }

      const inferred = operationOf(type, call.inputs)
      if ('problem' in inferred)
        return { ok: false, executed: false, message: `未发出请求：${inferred.problem}` }
      const op = inferred.operation
      const spec = lookupMediaModel(target.model, target.kind, target.spec)
      // 接续取回不会重新提交，参数与输入均不发出，因此不校验。
      if (!call.resumeTaskId && !call.resumeImageResult) {
        const problems = validateMediaCall(
          spec,
          op,
          call.params,
          {
            images: call.inputs.filter((i) => i.role === 'reference').length,
            videos: call.inputs.filter((i) => i.role === 'video').length,
            audios: call.inputs.filter((i) => i.role === 'audio').length,
            firstFrames: call.inputs.filter((i) => i.role === 'first_frame').length,
            lastFrames: call.inputs.filter((i) => i.role === 'last_frame').length,
          },
          { prompt: call.prompt, inputs: call.inputs.map(mediaInputInfo) },
        )
        if (problems.length > 0) {
          const others = candidates
            .filter((m) => m.provider !== target.provider || m.model !== target.model)
            .filter(
              (m) =>
                !m.delisted && lookupMediaModel(m.model, m.kind, m.spec).operations.includes(op),
            )
            .map(mention)
          return {
            ok: false,
            executed: false,
            message:
              `未发出请求：\n- ${problems.join('\n- ')}` +
              (others.length && !spec.operations.includes(op)
                ? `\n支持${operationLabel(op)}的其他模型：${others.join('、')}`
                : ''),
          }
        }
      }

      const adapter = buildMediaAdapter({
        kind: target.kind,
        model: target.model,
        apiKey: target.apiKey ?? '',
        ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
        ...(target.headers ? { headers: target.headers } : {}),
        ...(target.spec ? { spec: target.spec } : {}),
      })
      let receivedImage = false
      let taskId = call.resumeTaskId
      const remember = (id: string) => {
        const task = { taskId: id, provider: target.provider, model: target.model }
        if (!call.resumeTaskId && id !== taskId) rememberTask?.(task)
        taskId = id
        return task
      }
      let spendReported = false
      const reportSpend = (usage: MediaUsage) => {
        if (target.onDevice || spendReported || call.resumeImageResult) return
        spendReported = true
        const spend = spendOf(adapter.spec, usage, type, target)
        onSpend?.(spend, taskId)
        call.onSpend?.(spend)
      }
      const transfer = {
        ...(call.onStatus ? { onPhase: call.onStatus } : {}),
        ...(call.logFields ? { logFields: call.logFields } : {}),
        // 临时文件按下载地址命名，取回同一任务时可续传。
        download: {
          dir: join(configDir(), DOWNLOAD_DIR),
          ...(call.onDownload ? { onProgress: call.onDownload } : {}),
        },
      }
      try {
        if (call.resumeImageResult) {
          if (!adapter.resumeImage)
            return { ok: false, executed: false, message: '该协议不支持取回图片结果' }
          const result = await adapter.resumeImage(call.resumeImageResult, { signal, ...transfer })
          return { ok: true, provider: target.provider, model: target.model, ...result }
        }
        // 画布会省略默认值；水印必须显式发送目录默认值，避免远端缺省开启。
        const params = { ...call.params }
        const watermark = adapter.spec.params.find((p) => p.name === 'watermark')
        if (params.watermark === undefined && watermark?.default !== undefined)
          params.watermark = watermark.default
        const result = await adapter.run(
          {
            operation: op,
            prompt: call.prompt,
            inputs: call.inputs,
            params,
          },
          {
            signal,
            ...transfer,
            onSubmit: (id) => {
              const task = id ? remember(id) : undefined
              return call.onSubmit?.(task)
            },
            ...(type === 'image'
              ? {
                  onImageResult: async (result: MediaImageResult) => {
                    receivedImage = true
                    reportSpend(result.usage ?? {})
                    await call.onImageResult?.(result, target.provider, target.model)
                  },
                }
              : {}),
            onTask: (id) => {
              const task = remember(id)
              return call.onTask?.(task)
            },
            ...(call.onStatus ? { onStatus: call.onStatus } : {}),
            ...(call.onRetry ? { onRetry: call.onRetry } : {}),
            ...(call.resumeTaskId ? { resumeTaskId: call.resumeTaskId } : {}),
          },
        )
        reportSpend(result.usage ?? {})
        return {
          ok: true,
          provider: target.provider,
          model: target.model,
          files: result.files,
          ...(result.warning ? { warning: result.warning } : {}),
        }
      } catch (err) {
        // 图片只在结果未知或仍可取回时限制本轮的新提交。被拒绝、远端受理后报告失败、请求发出之前的失败与
        // 接口答复中没有图片都是终态，远端没有可取回的结果：不要记入 `unresolved`，否则本轮既不能提交也无结果可取回。
        const open =
          !(err instanceof MediaError) ||
          !!err.pendingTaskId ||
          err.diagnostic?.outcome === 'unknown' ||
          err.diagnostic?.outcome === 'available'
        if (type === 'image' && (receivedImage || call.resumeImageResult || open))
          unresolved.add(type)
        if (
          type !== 'image' &&
          (!(err instanceof MediaError) ||
            err.pendingTaskId ||
            err.diagnostic?.outcome === 'unknown')
        )
          unresolved.add(type)
        if (signal.aborted || !(err instanceof MediaError)) throw err
        // 诊断带上失败码（`MediaError.code`）：画布运行记录与工具结果据此说明为什么没有重试、为什么显示这句话。
        const diagnostic = err.diagnostic && {
          ...err.diagnostic,
          ...(err.code ? { errorCode: err.code } : {}),
        }
        // 每次失败的生成写一行：重试与状态变化之外，终态失败只在此处进入日志。
        const reason =
          diagnostic?.stage === 'generate'
            ? diagnostic.outcome === 'rejected'
              ? `提交失败：${err.message}`
              : diagnostic.outcome === 'unknown'
                ? `已结束：${err.message}，请勿重复提交`
                : err.message
            : err.message
        log.warn('media', diagnostic || err.pendingTaskId ? reason : `生成失败：${reason}`, {
          provider: target.provider,
          model: target.model,
          ...(err.pendingTaskId ? { task: err.pendingTaskId } : {}),
          ...(diagnostic ? { diagnostic } : {}),
          ...call.logFields,
        })
        return {
          ok: false,
          message: `${mention(target)}：${reason}`,
          ...(err.cancelled ? { cancelled: true as const } : {}),
          ...(err.pendingTaskId ? { pendingTaskId: err.pendingTaskId } : {}),
          ...(receivedImage || call.resumeImageResult ? { recoverable: true } : {}),
          ...(diagnostic ? { diagnostic } : {}),
        }
      }
    },
  }
}

/**
 * 撤销已提交的远端任务（视频，以及经由云端的图片与音频生成）。`type` 是生成类别，按它取得模型的配置。
 * `unsupported`：该接口不支持撤销，任务无法撤回，按结果计费。
 * 模型已从配置中删除或没有密钥时抛出异常：此时无法确定能否撤销，不能视为无法撤回。
 */
export async function cancelMediaTask(
  config: QyConfig,
  task: { provider: string; model: string; taskId: string; type: MediaOutput },
  signal: AbortSignal,
): Promise<MediaCancel | 'unsupported'> {
  const target = resolveMediaModel(config, task.type, {
    provider: task.provider,
    model: task.model,
  })
  if (!target || (!target.apiKey && !isLocalEndpoint(target.baseUrl))) {
    throw new MediaError(
      `${modelMention(task, savedDisplayName(config, task.type, task))} 不在配置中或未配置 API Key，未执行撤销`,
    )
  }
  const adapter = buildMediaAdapter({
    kind: target.kind,
    model: target.model,
    apiKey: target.apiKey ?? '',
    ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
    ...(target.headers ? { headers: target.headers } : {}),
    ...(target.spec ? { spec: target.spec } : {}),
  })
  return adapter.cancel ? adapter.cancel(task.taskId, signal) : 'unsupported'
}
