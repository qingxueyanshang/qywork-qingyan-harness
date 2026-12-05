/** 模型在本轮已知的上下文，以及跟进消息注入时与之比较的变化。 */

import { MEDIA_OUTPUTS } from '@qywork/core'
import { MEDIA_TOOLS } from '@qywork/tools'
import { listMediaModels } from '../../config.ts'
import { mediaCatalog, viewingLine } from '../../prompt.ts'
import type { SessionState } from '../types.ts'

/**
 * 模型在本轮已知的上下文：生成模型目录的内容版本与面板文件。
 * 轮次开始时取自快照，跟进消息告知变化后随之更新。
 */
export interface KnownContext {
  mediaVersion: string | undefined
  viewing?: string
}

export const MEDIA_CHANGED_HEADING = '可用的生成模型（本轮进行中配置已更改，以下为当前配置）'

/** 画布编辑可选择各类别的模型；只有对应生成工具确实能加载时，才用入口代替参数表。 */
export function registeredMediaCatalog(
  { opts, registry }: Pick<SessionState, 'opts' | 'registry'>,
  changedHeading?: string,
) {
  const models = listMediaModels(opts.config).filter(
    (m) => registry.has(MEDIA_TOOLS[m.output].name) || registry.has('edit_canvas'),
  )
  if (!models.length) return undefined
  const loadable = MEDIA_OUTPUTS.filter(
    (output) => registry.has('load_tool') && registry.get(MEDIA_TOOLS[output].name)?.deferred,
  )
  return mediaCatalog(models, new Set(loadable), changedHeading)
}

/**
 * 跟进消息注入时，与模型已知内容不同的上下文：生成模型清单（配置在本轮进行中被修改）与右侧面板打开的文件。
 * 有变化时返回要告知模型的文字并更新 `known`；没有变化时返回 null。
 * 模型只在轮次开始时取得快照；不告知变化时，模型无法得知轮次进行中新增的型号，只能经界面查找。
 */
export function changedContext(
  session: Pick<SessionState, 'opts' | 'registry'>,
  known: KnownContext,
  viewing: string | undefined,
): string | null {
  const out: string[] = []
  const media = registeredMediaCatalog(session, MEDIA_CHANGED_HEADING)
  if (media?.version !== known.mediaVersion) {
    known.mediaVersion = media?.version
    out.push(media?.note ?? `## ${MEDIA_CHANGED_HEADING}\n当前没有可用的生成模型。`)
  }
  if (viewing && viewing !== known.viewing) {
    known.viewing = viewing
    out.push(viewingLine(viewing))
  }
  return out.length ? out.join('\n\n') : null
}
