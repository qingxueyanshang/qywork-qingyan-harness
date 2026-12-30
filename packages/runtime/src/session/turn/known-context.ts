/** 模型在本轮已知的上下文，以及跟进消息注入时与之比较的变化。 */

import { type FollowUp, MEDIA_OUTPUTS, type PermissionMode } from '@qywork/core'
import { MEDIA_TOOLS } from '@qywork/tools'
import { listMediaModels } from '../../config.ts'
import { mediaCatalog, operatorNote, permissionNote } from '../../prompt.ts'
import type { SessionState } from '../types.ts'

/**
 * 模型在本轮已知的上下文：生成模型目录的内容版本与最近一条用户消息的操作端。
 * 轮次开始时取自快照，跟进消息告知变化后随之更新。
 */
export interface KnownContext {
  mediaVersion: string | undefined
  operator: FollowUp['operator']
  mode: PermissionMode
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
 * 跟进消息注入时，按消息顺序追加变化的事实。后台回执不改变最近一条用户指令的来源。
 * 有变化时返回要告知模型的文字并更新 `known`；没有变化时返回 null。
 * 模型只在轮次开始时取得快照；不告知变化时，模型无法得知轮次进行中新增的型号，只能经界面查找。
 */
export function changedContext(
  session: Pick<SessionState, 'opts' | 'registry'>,
  known: KnownContext,
  message?: FollowUp,
  mode = known.mode,
): string | null {
  const facts: string[] = []
  if (
    message &&
    !message.origin &&
    (message.operator?.entry !== known.operator?.entry ||
      message.operator?.remote !== known.operator?.remote)
  ) {
    known.operator = message.operator
    facts.push(`本条消息的${operatorNote(known.operator)}。执行设备和工作区不变。`)
  }
  if (mode !== known.mode) {
    known.mode = mode
    facts.push(`执行端权限已更改。${permissionNote(mode, session.registry.has('run_command'))}`)
  }
  const media = registeredMediaCatalog(session, MEDIA_CHANGED_HEADING)
  if (media?.version !== known.mediaVersion) {
    known.mediaVersion = media?.version
    facts.push(media?.note ?? `## ${MEDIA_CHANGED_HEADING}\n当前没有可用的生成模型。`)
  }
  return facts.join('\n\n') || null
}
