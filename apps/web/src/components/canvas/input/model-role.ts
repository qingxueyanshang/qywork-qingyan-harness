/** 面板、连线与新建后续卡使用同一选定型号：显式选择优先，其次为本类别的可用默认项。 */
import {
  type CanvasEdgeRole,
  canvasGenerationParams,
  canvasInputSlot,
  type GenerateOutput,
  isChatOutput,
  type MediaInputRole,
} from '@qywork/core'
import { type MediaModelOption, modelCatalog } from '../../../lib/store/index.ts'

export function selectedCardModel<
  T extends { provider: string; id: string; isDefault?: boolean; delisted?: true },
>(rows: readonly T[], provider?: string, model?: string): T | undefined {
  if (provider && model) return rows.find((m) => m.provider === provider && m.id === model)
  return rows.find((m) => !m.delisted && m.isDefault) ?? rows.find((m) => !m.delisted)
}

export function cardInputRole(
  output: GenerateOutput,
  kind: 'text' | 'image' | 'video' | 'audio',
  existing: readonly MediaInputRole[],
  params: Record<string, unknown>,
  provider?: string,
  model?: string,
  preferFirst = false,
): CanvasEdgeRole | null {
  if (isChatOutput(output))
    return kind === 'text'
      ? 'text'
      : kind === 'image'
        ? 'reference'
        : kind === 'video'
          ? 'video'
          : null
  const spec = selectedCardModel<MediaModelOption>(
    (modelCatalog()?.media ?? []).filter((m) => m.output === output),
    provider,
    model,
  )
  if (kind === 'text')
    return canvasGenerationParams(output, existing, params, spec?.params).acceptsPrompt
      ? 'text'
      : null
  if (!spec) return null
  const base = kind === 'image' ? 'reference' : kind
  const slot = (role: MediaInputRole) => canvasInputSlot(spec, role, existing, params)
  const can = (role: MediaInputRole) => {
    const r = slot(role)
    return r.visible && !r.disabledReason
  }
  // 从图片新建后续视频沿用首帧；普通连线默认是参考，不能因参考已满就改作帧。
  if (kind === 'image' && output === 'video' && preferFirst && can('first_frame'))
    return 'first_frame'
  if (slot(base).visible) return can(base) ? base : null
  if (kind === 'image' && output === 'video') {
    if (can('first_frame')) return 'first_frame'
    if (can('last_frame')) return 'last_frame'
  }
  return null
}
