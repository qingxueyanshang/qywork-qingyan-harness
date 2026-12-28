/** 生成参数的声明与条件约束；目录、服务端校验和画布控件共用。 */
import {
  type ChatOutput,
  type GenerateOutput,
  isChatOutput,
  type MediaInputRole,
  type MediaOutput,
} from './media.ts'

/**
 * 生成操作。由调用时提供的输入推定，不由大模型选择。
 *
 * 图像：`generate` 按提示词生成，`edit` 在参考图上修改。
 * 视频：`text_to_video` 文生视频，`image_to_video` 首帧生视频，`first_last_frame` 首尾帧生视频，
 * `reference_to_video` 参考素材生视频，`video_to_video` 以参考视频为输入（编辑、延长或参考由模型的原生参数或提示词决定）。
 * 语音：`speech` 文字转语音。
 */
export type MediaOperation =
  | 'generate'
  | 'edit'
  | 'text_to_video'
  | 'image_to_video'
  | 'first_last_frame'
  | 'reference_to_video'
  | 'video_to_video'
  | 'speech'

/**
 * 从输入用途推导生成模式；素材组合是否合法仍由生成入口校验。使用对话模型的类别只有一种模式，取值为类别本身，
 * 参数表（`CHAT_OUTPUT_PARAMS`）不按模式区分。
 */
export function mediaOperationFor(
  output: MediaOutput,
  roles: readonly MediaInputRole[],
): MediaOperation
export function mediaOperationFor(
  output: GenerateOutput,
  roles: readonly MediaInputRole[],
): MediaOperation | ChatOutput
export function mediaOperationFor(
  output: GenerateOutput,
  roles: readonly MediaInputRole[],
): MediaOperation | ChatOutput {
  if (isChatOutput(output)) return output
  if (output === 'image') return roles.length ? 'edit' : 'generate'
  if (output === 'audio') return 'speech'
  if (roles.includes('video')) return 'video_to_video'
  if (roles.includes('reference') || roles.includes('audio')) return 'reference_to_video'
  if (roles.includes('last_frame')) return 'first_last_frame'
  if (roles.includes('first_frame')) return 'image_to_video'
  return 'text_to_video'
}

export type MediaParamValue = string | number | boolean

/** 只使用图片的任务由已解析的输入条件决定，不要求提示词或源链接。 */
export function hasGenerationInput(
  prompt: string,
  params: Record<string, unknown>,
  specs: readonly MediaParamDefinition[],
): boolean {
  if (specs.some((p) => p.imageOnly && p.available !== false)) return true
  const sources = specs.filter((p) => p.inputUrl && p.type === 'string' && p.available !== false)
  const valid = (p: MediaParamDefinition) => {
    const v = params[p.name]
    return (
      typeof v === 'string' &&
      /^https?:\/\//i.test(v.trim()) &&
      URL.canParse(v) &&
      mediaParamProblem(p, v) === null
    )
  }
  const required = sources.filter((p) => p.sourcePrompt !== undefined)
  return required.length ? required.every(valid) : !!prompt.trim() || sources.some(valid)
}

export interface MediaSizeLimits {
  minPixels: number
  maxPixels: number
  maxRatio: number
  maxSide?: number
  multiple?: number
  /** 接口支持的尺寸简写及其像素面积。 */
  tiers?: Readonly<Record<string, number>>
}

export interface MediaParamLimits {
  default?: MediaParamValue
  values?: readonly MediaParamValue[]
  min?: number
  max?: number
  sizeLimits?: MediaSizeLimits
  available?: boolean
  /** 仅以已连接的图片为输入，不接受提示词。 */
  imageOnly?: true
}

export interface MediaParamDefinition extends MediaParamLimits {
  name: string
  label?: string
  /** 界面文案与原生取值分开；提交仍使用 values 中的值。 */
  valueLabels?: Readonly<Record<string, string>>
  /** 选项的补充说明和官方试听，仅用于展示，不参与参数校验或提交。 */
  valueDescriptions?: Readonly<Record<string, string>>
  valueSamples?: Readonly<Record<string, { url: string; label?: string }>>
  type: 'enum' | 'integer' | 'number' | 'string' | 'boolean'
  /** 源文件的 HTTP(S) 地址；显式提供该参数时可省略提示词。 */
  inputUrl?: true
  /** 必填源链接的提示词用途：字符串是选填说明的占位文字，false 表示任务不接受提示词。 */
  sourcePrompt?: string | false
  auto?: number
  pattern?: string
  presets?: readonly string[]
  shapes?: readonly { ratio?: string; tier?: string; value?: string }[]
  default?: MediaParamValue
  operations?: readonly string[]
  advanced?: boolean
  maxLength?: number
  /** 所有条件同时满足才收紧限制；未填参数按目录缺省值判断。 */
  rules?: readonly (MediaParamLimits & {
    when: {
      operations?: readonly string[]
      params?: Readonly<Record<string, readonly MediaParamValue[]>>
      imageCount?: number
    }
  })[]
}

/** 型号参数表中的一个参数：取值约束加上供大模型阅读的说明。生成目录与云端型号清单使用同一形状。 */
export interface MediaParamSpec extends MediaParamDefinition {
  /** 参数的含义与约束，用一句话写成，供大模型阅读。 */
  description: string
  /** 仅在这些操作下有效。省略时对全部操作有效。 */
  operations?: readonly MediaOperation[]
}

export function mediaParamValues(
  specs: readonly MediaParamDefinition[],
  params: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      specs.filter((p) => p.default !== undefined).map((p) => [p.name, p.default]),
    ),
    ...params,
  }
}

/** 云端报价与提交使用相同的基础参数。按当前操作解析后再取默认值，未选的高级参数和源链接保持省略。 */
export function cloudMediaParams(
  resolved: readonly MediaParamDefinition[],
  params: Record<string, unknown>,
): Record<string, unknown> {
  return mediaParamValues(
    resolved.filter((p) => p.available !== false && !p.advanced && !p.inputUrl),
    params,
  )
}

/** 只解析控件和约束，不修改调用方的参数、不向请求补充默认值。 */
export function resolveMediaParam<T extends MediaParamDefinition>(
  spec: T,
  operation: string,
  values: Record<string, unknown>,
  imageCount = 0,
): T {
  let result = spec
  for (const { when, ...limits } of spec.rules ?? []) {
    if (when.imageCount !== undefined && when.imageCount !== imageCount) continue
    if (when.operations && !when.operations.includes(operation)) continue
    if (
      when.params &&
      !Object.entries(when.params).every(([key, allowed]) =>
        allowed.includes(values[key] as MediaParamValue),
      )
    )
      continue
    result = { ...result, ...limits }
  }
  if (spec.operations && !spec.operations.includes(operation))
    result = { ...result, available: false }
  if (result.shapes && result.sizeLimits) {
    result = {
      ...result,
      shapes: result.shapes.filter(
        (s) => s.value === undefined || mediaSizeProblem(s.value, result.sizeLimits!) === null,
      ),
    }
  }
  return result
}

export function mediaSizeProblem(value: string, limits: MediaSizeLimits): string | null {
  if (value === 'auto') return null
  const tier = limits.tiers?.[value]
  if (tier !== undefined)
    return tier <= limits.maxPixels && tier >= limits.minPixels
      ? null
      : '当前生成模式不支持该分辨率档位'
  const match = /^(\d+)[x*](\d+)$/.exec(value)
  if (!match) return '尺寸格式不合法'
  const w = Number(match[1])
  const h = Number(match[2])
  if (!(w > 0 && h > 0) || w * h < limits.minPixels || w * h > limits.maxPixels)
    return `总像素须在 ${limits.minPixels}–${limits.maxPixels} 之间`
  if (Math.max(w / h, h / w) > limits.maxRatio) return `长宽比不能超过 ${limits.maxRatio}:1`
  if (limits.maxSide && Math.max(w, h) > limits.maxSide) return `单边不能超过 ${limits.maxSide}`
  if (limits.multiple && (w % limits.multiple || h % limits.multiple))
    return `宽高须为 ${limits.multiple} 的倍数`
  return null
}

/** 返回用户能直接修正的错误；空值通过删除参数来表达，不把空串或 NaN 发给接口。 */
export function mediaParamProblem(p: MediaParamDefinition, value: unknown): string | null {
  if (p.available === false) return '当前生成模式或参数组合不支持此参数'
  if (p.values && !p.values.includes(value as MediaParamValue))
    return `可选 ${p.values.join(' | ')}`
  if (p.type === 'boolean') return typeof value === 'boolean' ? null : '须为 true 或 false'
  if (p.type === 'enum') return p.values ? null : '缺少可选值'
  if (p.type === 'integer' || p.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '须为数字'
    if (p.type === 'integer' && !Number.isInteger(value)) return '须为整数'
    if (value === p.auto) return null
    if ((p.min !== undefined && value < p.min) || (p.max !== undefined && value > p.max))
      return `范围 ${p.min ?? ''}–${p.max ?? ''}${p.auto === undefined ? '' : `，或 ${p.auto}`}`
    return null
  }
  if (typeof value !== 'string') return '须为字符串'
  if (p.maxLength !== undefined && Array.from(value).length > p.maxLength)
    return `最多 ${p.maxLength} 字`
  if (p.pattern && !new RegExp(p.pattern).test(value)) return '格式不合法'
  // 带对照表或预设的参数只接受其中的取值：画布控件只显示这些项，其他取值填入后控件无一选中。
  // 对照表已按当前模式的 `sizeLimits` 过滤（`resolveMediaParam`），不要改为按 `sizeLimits` 接受任意宽高。
  if (p.shapes) return p.shapes.some((s) => s.value === value) ? null : `可选 ${shapeChoices(p)}`
  if (p.presets) return p.presets.includes(value) ? null : `可选 ${p.presets.join(' | ')}`
  return p.sizeLimits ? mediaSizeProblem(value, p.sizeLimits) : null
}

/**
 * 对照表中的全部取值，每项写成「取值（参数面板中的显示）」，如「1360x768（16:9 · 1K）」「auto（自动宽高比）」。
 * 大模型读取的参数说明与校验报错共用；括号内与参数面板底栏的文字相同。
 * 不要把面板的显示写在取值前面（如「16:9 1K 1360x768」）：大模型会把整串当作取值填写。
 */
export function shapeChoices(p: MediaParamDefinition): string {
  return (p.shapes ?? [])
    .flatMap((s) =>
      s.value === undefined
        ? []
        : [`${s.value}（${[s.ratio ?? '自动宽高比', s.tier].filter(Boolean).join(' · ')}）`],
    )
    .join('、')
}

const RATIO_RE = /^\d+:\d+$/

/**
 * 取值决定的宽高比：带对照表的尺寸取表中对应项的宽高比，取值列表中含比例的参数（视频的宽高比）取取值本身；
 * 由模型决定时返回 `auto`，参数与宽高比无关（分辨率、张数）或取值不在表中时返回 `null`。
 * 界面预览空卡与模型创建卡片共用：两处由同一取值得到同一形状。
 */
export function ratioOf(p: MediaParamDefinition, v: unknown): string | null {
  if (p.shapes) {
    const at = p.shapes.find((s) => s.value === v)
    return at ? (at.ratio ?? 'auto') : null
  }
  if (!(p.values ?? []).some((x) => RATIO_RE.test(String(x)))) return null
  return typeof v === 'string' && RATIO_RE.test(v) ? v : 'auto'
}

/**
 * 尺寸取值换用对照表的分隔符：同一型号的原生协议写「宽*高」、兼容协议写「宽x高」（如百炼图像与 OpenAI Images），
 * 型号改用另一协议后，画布与提交中保存的取值按对照表替换为当前写法，不因格式不符被丢弃或拒绝。
 * 只改对照表中有对应项的取值，其余原样返回。
 */
export function alignSizeSeparator(
  specs: readonly MediaParamDefinition[],
  params: Record<string, unknown>,
): Record<string, unknown> {
  let out = params
  for (const p of specs) {
    const value = params[p.name]
    if (!p.shapes || typeof value !== 'string' || !/^\d+[*x]\d+$/.test(value)) continue
    if (p.shapes.some((s) => s.value === value)) continue
    const swapped = value.includes('*') ? value.replace('*', 'x') : value.replace('x', '*')
    if (p.shapes.some((s) => s.value === swapped)) out = { ...out, [p.name]: swapped }
  }
  return out
}

/** 画布保存选择偏好，只发送当前模式允许的值；直接生成工具仍逐项报错。 */
export function activeMediaParams(
  specs: readonly MediaParamDefinition[],
  operation: string,
  params: Record<string, unknown>,
  imageCount = 0,
): Record<string, unknown> {
  let active = alignSizeSeparator(specs, params)
  // 每轮只删除键；某个偏好被隐藏后，其余参数再按实际缺省值校验。
  for (;;) {
    const values = mediaParamValues(specs, active)
    const next = Object.fromEntries(
      specs.flatMap((p) => {
        const value = active[p.name]
        return value !== undefined &&
          !mediaParamProblem(resolveMediaParam(p, operation, values, imageCount), value)
          ? [[p.name, value]]
          : []
      }),
    )
    if (Object.keys(next).length === Object.keys(active).length) return next
    active = next
  }
}
