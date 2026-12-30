/**
 * `open_in_panel`：在界面右侧面板打开工作区中的文件或已安装的工作台，与用户在界面上点击相同。
 *
 * 工具只核对目标并返回结果；打开由界面在收到本工具的成功结果后执行（`openFileInPanel` /
 * `openWorkbenchTab`）：画布打开为画布页签，其他文件进入文件预览，工作台打开为工作台页签。
 * 只注册给有服务端的顶层会话：成员会话的工具卡不显示在当前会话中，界面不会为它打开面板。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { definePort, globalScopeRoot, type ToolSpec } from '@qywork/agent'
import type { FollowUp } from '@qywork/core'
import { displayPath, resolveInWorkspace, rootsOf } from './paths.ts'

type Outcome = Awaited<ReturnType<ToolSpec['fn']>>

function invalid(message: string): Outcome {
  return { status: 'failure', executed: false, message, errorKind: 'invalid_tool_arguments' }
}

/**
 * 核对工作台已安装：读取已安装插件的清单，按 id 查找工作台并取得名称。
 * 插件安装目录即清单 id（`~/.qywork/plugins/<插件 id>/`），与服务端提供页面文件的位置相同。
 */
async function workbenchTitle(key: string): Promise<string | null> {
  const [plugin, panel, ...rest] = key.split('/')
  if (!plugin || !panel || rest.length > 0 || plugin.includes('..') || plugin.includes('\\'))
    return null
  const file = join(globalScopeRoot(), 'plugins', plugin, 'qywork.plugin.json')
  try {
    const manifest = JSON.parse(await readFile(file, 'utf8')) as {
      contributes?: { panels?: { id?: unknown; title?: unknown }[] }
    }
    const hit = manifest.contributes?.panels?.find((p) => p.id === panel)
    return typeof hit?.title === 'string' ? hit.title : null
  } catch {
    return null
  }
}

/** 按本轮用户消息倒序查询发送时的面板快照，后台回执不占序号。 */
export const ViewingPort = definePort<(previous: number) => FollowUp['viewing']>('viewing')

export const getViewingTool: ToolSpec = {
  name: 'get_viewing',
  description:
    '用户指代面板中的画布或文件且未给出路径时，查询本轮指定用户消息发送时的面板记录。仅返回路径和来源，不读取文件。',
  parameters: {
    type: 'object',
    properties: {
      previous: {
        type: 'integer',
        minimum: 0,
        description: '省略或 0 查询最新一条用户消息；1 查询本轮上一条，依此类推。',
      },
    },
    additionalProperties: false,
  },
  requires: [ViewingPort],
  verb: '查看',
  object: () => '当前文件',
  category: 'viewing',
  facet: '查看',
  summary: '查询发送消息时的面板文件',
  permissionEffect: 'read',
  parallelSafe: true,
  async fn(args, ctx) {
    const previous = typeof args.previous === 'number' ? args.previous : 0
    const view = ctx.port(ViewingPort)?.(previous)
    if (!view)
      return {
        status: 'success',
        message: '发送消息时没有可供查询的面板文件。',
        data: { path: null },
      }
    const label =
      view.source === 'visible'
        ? '发送消息时本端显示的文件'
        : '本会话最近查看的文件，未确认发送消息时是否仍在显示'
    return { status: 'success', message: `${label}：${view.path}`, data: { ...view } }
  },
}

export const openInPanelTool: ToolSpec = {
  name: 'open_in_panel',
  deferred: { brief: '应用户要求在右侧面板打开工作区文件或已安装的工作台，不读取内容' },
  description:
    '在界面右侧面板打开工作区中的一个文件或一个已安装的工作台，与用户在界面上点击相同。' +
    'path：*.canvas.json 打开为画布页签，网页、图片、视频、文档等进入文件预览。' +
    'workbench：插件清单 contributes.panels 中声明的工作台，写作「插件 id/工作台 id」，安装后即可打开。' +
    '用户要求打开、查看工作区中的画布、文件或工作台时使用。只打开，不读取内容；读取画布用 read_canvas，' +
    '读取文件用 read_file。界面未打开时没有效果。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '工作区中的文件路径，相对工作区；与 workbench 二选一' },
      workbench: {
        type: 'string',
        description: '已安装的工作台，「插件 id/工作台 id」；与 path 二选一',
      },
    },
    additionalProperties: false,
  },
  requireOneOf: [['path', 'workbench']],
  verb: '打开',
  // 不归入文件读写：本工具不读取也不写入文件，只让界面打开一页，目标还可以是工作台。
  category: 'panel',
  facet: '查看',
  summary: '在右侧面板打开文件或工作台',
  targetExtractor: (a) =>
    typeof a.path === 'string' ? a.path : typeof a.workbench === 'string' ? a.workbench : null,
  permissionEffect: 'read',
  parallelSafe: true,
  resourceKeys: () => ['panel:active'],
  async fn(args, ctx) {
    const path = typeof args.path === 'string' ? args.path.trim() : ''
    const workbench = typeof args.workbench === 'string' ? args.workbench.trim() : ''
    if (path && workbench) return invalid('path 与 workbench 只能提供一个')
    if (workbench) {
      const title = await workbenchTitle(workbench)
      if (!title) return invalid(`没有已安装的工作台：${workbench}`)
      return {
        status: 'success',
        message: `已请求界面在右侧面板打开工作台「${title}」`,
        data: { workbench, title },
      }
    }
    if (!path) return invalid('缺少 path 或 workbench')
    const abs = await resolveInWorkspace(rootsOf(ctx), path, { mustExist: true })
    const shown = displayPath(ctx.workspaceRoot, abs)
    // 面板按工作区相对路径读取文件，工作区外的文件无法在面板中打开。
    if (shown === abs || shown === '.') {
      return invalid(`不是工作区中的文件，无法在面板中打开：${path}`)
    }
    return {
      status: 'success',
      message: `已请求界面在右侧面板打开 ${shown}`,
      data: { path: shown },
    }
  },
}
