/** 生成面板与画布连线共用的媒体输入能力。 */
import type { GenerateOutput, MediaInputLimits, MediaInputRole, MediaOutput } from './media.ts'
import {
  activeMediaParams,
  type MediaOperation,
  type MediaParamDefinition,
  type MediaParamValue,
  mediaOperationFor,
  mediaParamValues,
  resolveMediaParam,
} from './media-params.ts'

/** 当前输入组合实际使用的参数与源链接控件；卡片上保存的其他偏好不变。 */
export function canvasGenerationParams<T extends MediaParamDefinition>(
  output: GenerateOutput,
  roles: readonly MediaInputRole[],
  params: Record<string, unknown>,
  specs: readonly T[] | undefined,
) {
  const operation = mediaOperationFor(output, roles)
  const refs = roles.filter((r) => r === 'reference').length
  const active = specs ? activeMediaParams(specs, operation, params, refs) : params
  const values = mediaParamValues(specs ?? [], active)
  const resolved = (specs ?? []).map((p) => resolveMediaParam(p, operation, values, refs))
  const source = resolved.find((p) => p.inputUrl && p.available !== false)
  const acceptsPrompt =
    source?.sourcePrompt !== false && !resolved.some((p) => p.imageOnly && p.available !== false)
  return { operation, active, resolved, source, acceptsPrompt }
}

export interface CanvasInputModel
  extends Pick<
    MediaInputLimits,
    | 'maxImages'
    | 'maxVideos'
    | 'maxAudios'
    | 'maxReferences'
    | 'framesWithReferences'
    | 'lastFrameAlone'
    | 'combinations'
  > {
  output: MediaOutput
  operations: readonly MediaOperation[]
  params?: readonly MediaParamDefinition[]
  /** 组合条件引用、但不在面板参数表中的参数默认值。 */
  inputParamDefaults?: Readonly<Record<string, MediaParamValue>>
}

const frame = (role: MediaInputRole) => role === 'first_frame' || role === 'last_frame'

const LIMIT_REASON: Record<MediaInputRole, string> = {
  reference: '参考图数量已达上限',
  video: '参考视频数量已达上限',
  audio: '参考音频数量已达上限',
  first_frame: '已连接首帧',
  last_frame: '已连接尾帧',
}

/** 判断是否可再连接一个指定用途的素材。编辑时只要求能够补齐组合，不要求输入已经满足提交条件。 */
export function canvasInputSlot(
  model: CanvasInputModel,
  role: MediaInputRole,
  existingRoles: readonly MediaInputRole[],
  params: Record<string, unknown> = {},
): { visible: boolean; disabledReason?: string } {
  const limits: Record<MediaInputRole, number> = {
    reference: model.maxImages,
    video: model.maxVideos,
    audio: model.maxAudios ?? 0,
    first_frame: model.output === 'video' ? 1 : 0,
    last_frame: model.output === 'video' ? 1 : 0,
  }
  const supports = (roles: readonly MediaInputRole[]) =>
    model.operations.includes(mediaOperationFor(model.output, roles))
  const combinations = model.combinations?.filter(
    (c) =>
      c.roles.includes(role) &&
      c.roles.every((r) => limits[r] > 0) &&
      !(c.roles.includes('reference') && c.maxImages === 0) &&
      (model.lastFrameAlone ||
        !c.roles.includes('last_frame') ||
        c.roles.includes('first_frame')) &&
      supports(c.roles),
  )
  const supported = combinations
    ? combinations.length > 0
    : supports([role]) || (role === 'first_frame' && model.operations.includes('first_last_frame'))
  if (!limits[role] || !supported) return { visible: false }
  const next = [...existingRoles, role]
  if (
    !frame(role) &&
    model.maxReferences !== undefined &&
    next.filter((r) => !frame(r)).length > model.maxReferences
  )
    return { visible: true, disabledReason: '参考素材总数已达上限' }
  for (const r of new Set(next)) {
    if (next.filter((input) => input === r).length > limits[r]) {
      return { visible: true, disabledReason: LIMIT_REASON[r] }
    }
  }
  if (combinations) {
    const values = mediaParamValues(model.params ?? [], { ...model.inputParamDefaults, ...params })
    const images = next.filter((r) => r === 'reference').length
    if (
      !combinations.some(
        (c) =>
          next.every((r) => c.roles.includes(r)) &&
          (c.maxImages === undefined || images <= c.maxImages) &&
          Object.entries(c.params ?? {}).every(([key, value]) => values[key] === value),
      )
    )
      return { visible: true, disabledReason: '当前素材组合、数量或参数不支持此输入' }
  } else if (!model.framesWithReferences && next.some(frame) && next.some((r) => !frame(r))) {
    return { visible: true, disabledReason: '此模型不能同时使用首尾帧与参考素材' }
  }
  return { visible: true }
}
