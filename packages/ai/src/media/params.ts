/**
 * 生成参数的本地校验，以及提供给大模型的参数表文字。
 *
 * 校验必须在发送请求之前：生成按次计费，字段名错误或取值越界的请求或被拒绝，或按接口默认值生成
 * 不符合预期的结果，两种情形均已计费。返回的消息中包含合法取值，供大模型在下一步自行修正。
 */

import {
  CLOUD_MEDIA_INPUT_BYTES,
  hasGenerationInput,
  isCloudMediaKind,
  type MediaOperation,
  type MediaParamSpec,
  mediaMentionProblems,
  mediaParamProblem,
  mediaParamValues,
  resolveMediaParam,
  shapeChoices,
} from '@qywork/core'
import type { MediaModelSpec } from './catalog.ts'
import type { MediaInput } from './types.ts'

const OPERATION_LABEL: Record<MediaOperation, string> = {
  generate: '生成',
  edit: '修改',
  text_to_video: '文生视频',
  image_to_video: '首帧生视频',
  first_last_frame: '首尾帧生视频',
  reference_to_video: '参考素材生视频',
  video_to_video: '参考视频（编辑、延长、参考）',
  speech: '音频生成',
}

/** 参数的取值说明，如「low | medium | high；默认 auto」。 */
export function describeParam(p: MediaParamSpec): string {
  const parts: string[] = []
  // 带对照表或预设的参数只列出其中的取值，与画布控件的选项一一对应；校验也只接受这些取值。
  if (p.shapes) parts.push(`取值为下列之一，括号内为参数面板中的显示：${shapeChoices(p)}`)
  else if (p.presets) parts.push(p.presets.join(' | '))
  else if (p.type === 'enum' && p.values) parts.push(p.values.join(' | '))
  else if (p.type === 'boolean') parts.push('true | false')
  else if (p.min !== undefined || p.max !== undefined) {
    const auto = p.auto === undefined ? '' : ` 或 ${p.auto}`
    parts.push(`${p.type === 'integer' ? '整数' : '数值'} ${p.min ?? ''}–${p.max ?? ''}${auto}`)
  } else parts.push(p.type === 'string' ? '字符串' : '数值')
  parts.push(p.description)
  if (p.inputUrl)
    parts.push(
      p.sourcePrompt === false
        ? '必填源文件 URL，不接受提示词'
        : p.sourcePrompt !== undefined
          ? '必填源文件 URL，提示词可不填'
          : '源文件 URL，提供时可省略提示词',
    )
  if (p.operations) parts.push(`仅${p.operations.map((o) => OPERATION_LABEL[o]).join('、')}时有效`)
  if (p.default !== undefined) parts.push(`默认 ${String(p.default)}`)
  return `${p.name}：${parts.join('；')}`
}

/** 操作的中文名称，用于快照与错误消息。 */
export function operationLabel(op: MediaOperation): string {
  return OPERATION_LABEL[op]
}

/** 校验用到的输入信息：用途、类型与字节数。云端校验时素材在磁盘上，不读入内存。 */
export interface MediaInputInfo {
  role: MediaInput['role']
  mime: string
  size: number
}

/** 内存中的输入对应的校验信息。 */
export const mediaInputInfo = (i: MediaInput): MediaInputInfo => ({
  role: i.role,
  mime: i.mime,
  size: i.bytes.length,
})

/**
 * 按目录校验一次调用。返回问题清单，空数组表示可以发送。
 *
 * 校验不改写调用参数。云端协议另按本机目录确定本次提交的基础参数。
 */
export function validateMediaCall(
  spec: MediaModelSpec,
  operation: MediaOperation,
  params: Record<string, unknown>,
  counts: {
    images: number
    videos: number
    audios?: number
    firstFrames?: number
    lastFrames?: number
  },
  content?: { prompt: string; inputs: readonly MediaInputInfo[] },
): string[] {
  const problems: string[] = []
  const values = mediaParamValues(spec.params, params)
  const resolved = spec.params.map((p) => resolveMediaParam(p, operation, values, counts.images))
  if (content) {
    if (content.prompt.trim() && resolved.some((p) => p.imageOnly && p.available !== false))
      problems.push('当前任务只接受图片，请省略提示词')
    if (!hasGenerationInput(content.prompt, params, resolved)) {
      const source = resolved.find(
        (p) => p.inputUrl && p.sourcePrompt !== undefined && p.available !== false,
      )
      problems.push(
        source
          ? `请填写有效的${source.label ?? '源素材网址'}`
          : '须提供提示词或该型号声明的源文件 URL',
      )
    }
    if (spec.maxPromptLength && [...content.prompt].length > spec.maxPromptLength)
      problems.push(`${spec.id} 提示词最多 ${spec.maxPromptLength} 个字符`)
    if (
      isCloudMediaKind(spec.kind) &&
      content.inputs.reduce((sum, input) => sum + input.size, 0) > CLOUD_MEDIA_INPUT_BYTES
    )
      problems.push(`素材合计超过 ${CLOUD_MEDIA_INPUT_BYTES / 1024 / 1024} MB`)
    const limits = spec.inputs
    const files = {
      reference: ['参考图', limits.imageMimeTypes, limits.maxImageBytes],
      video: ['参考视频', limits.videoMimeTypes, limits.maxVideoBytes],
      audio: ['参考音频', limits.audioMimeTypes, limits.maxAudioBytes],
    } as const
    const index = { reference: 0, video: 0, audio: 0 }
    for (const { role, mime, size } of content.inputs) {
      if (role === 'first_frame' || role === 'last_frame') continue
      const [label, types, bytes] = files[role]
      const name = `${label} ${++index[role]}`
      if (
        types &&
        !types.includes(mime) &&
        !(mime === 'audio/mp3' && types.includes('audio/mpeg'))
      ) {
        const formats = types.map((t) =>
          t === 'audio/mpeg' ? 'MP3' : t.split('/').pop()!.toUpperCase(),
        )
        problems.push(`${name} 的格式 ${mime} 不受支持，仅支持 ${formats.join('、')}`)
      }
      if (bytes !== undefined && size > bytes)
        problems.push(`${name} 不得超过 ${bytes / 1024 / 1024} MB`)
    }
    if (operation.endsWith('_to_video') || spec.mention) {
      problems.push(
        ...mediaMentionProblems(content.prompt, counts, spec.mention, limits.requiredMentions),
      )
    }
  }
  const first = counts.firstFrames ?? 0
  const last = counts.lastFrames ?? 0
  const audios = counts.audios ?? 0
  const total = counts.images + counts.videos + audios
  if (spec.inputs.maxReferences !== undefined && total > spec.inputs.maxReferences)
    problems.push(`参考素材合计最多 ${spec.inputs.maxReferences} 项，本次提供了 ${total} 项`)
  if (last && !first && !spec.inputs.lastFrameAlone) {
    problems.push('提供尾帧时必须同时提供首帧')
  }
  if (
    (first || last) &&
    (counts.images || counts.videos || audios) &&
    !spec.inputs.framesWithReferences &&
    !spec.inputs.combinations
  ) {
    problems.push('首尾帧不能与参考图、参考视频、参考音频同时提供')
  }
  if (audios && !counts.images && !counts.videos && spec.inputs.audioRequiresVisual) {
    problems.push('参考音频必须与参考图或参考视频同时提供')
  }
  if (spec.inputs.combinations) {
    const present = {
      first_frame: first,
      last_frame: last,
      reference: counts.images,
      video: counts.videos,
      audio: audios,
    }
    const allowed = spec.inputs.combinations.some(
      (combination) =>
        Object.entries(present).every(
          ([role, n]) => Boolean(n) === combination.roles.some((r) => r === role),
        ) &&
        (combination.maxImages === undefined || counts.images <= combination.maxImages) &&
        Object.entries(combination.params ?? {}).every(([key, value]) => values[key] === value),
    )
    if (!allowed) problems.push(`${spec.id} 不支持当前素材组合或数量`)
  }
  if (!spec.operations.includes(operation)) {
    problems.push(
      `${spec.id} 不支持${OPERATION_LABEL[operation]}；支持的操作：${spec.operations.map((o) => OPERATION_LABEL[o]).join('、')}`,
    )
  }
  if (counts.images > spec.inputs.maxImages) {
    problems.push(
      `${spec.id} 最多接受 ${spec.inputs.maxImages} 张参考图，本次提供了 ${counts.images} 张`,
    )
  }
  if (counts.videos > spec.inputs.maxVideos) {
    problems.push(
      `${spec.id} 最多接受 ${spec.inputs.maxVideos} 个参考视频，本次提供了 ${counts.videos} 个`,
    )
  }
  if ((counts.audios ?? 0) > (spec.inputs.maxAudios ?? 0)) {
    problems.push(
      spec.inputs.maxAudios
        ? `${spec.id} 最多接受 ${spec.inputs.maxAudios} 段参考音频，本次提供了 ${counts.audios} 段`
        : `${spec.id} 不接受参考音频`,
    )
  }
  const known = new Map(resolved.map((p) => [p.name, p]))
  for (const [name, value] of Object.entries(params)) {
    const p = known.get(name)
    if (!p) {
      problems.push(
        `${spec.id} 没有参数 ${name}；可用参数：${spec.params.map((q) => q.name).join('、') || '（无）'}`,
      )
      continue
    }
    if (p.operations && !p.operations.includes(operation)) {
      problems.push(
        `参数 ${name} 仅在${p.operations.map((o) => OPERATION_LABEL[o]).join('、')}时有效`,
      )
      continue
    }
    const bad = mediaParamProblem(p, value)
    if (bad)
      problems.push(`参数 ${name} 的值 ${JSON.stringify(value)} 不合法：${bad}；${p.description}`)
  }
  return problems
}
