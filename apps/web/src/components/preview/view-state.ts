/**
 * 文件预览的视图状态（缩放与阅读位置），按项目、会话与文件路径记录。切换到其他文件再切回、文件被改写后重新加载、
 * 整页刷新后，同一文件按记录恢复。各预览类型共用这一份记录，状态的结构由各类型自定。
 *
 * 只保留最近查看的 `LIMIT` 个文件：记录随刷新写入 sessionStorage，不限制时会随查看的文件数持续增长。
 */

import { readSession, writeSession } from '../../lib/session.ts'
import { panelScope } from '../../lib/store/ui.ts'

const KEY = 'qywork.file.views'
const LIMIT = 50

/** 按最近写入的先后排列：最后一项是最近查看的文件。 */
type Views = [path: string, view: unknown][]

function views(): Views {
  return readSession<Views>(KEY) ?? []
}

/** 在组件创建时确定归属。卸载或异步回调时当前会话可能已经改变。 */
export function fileViews() {
  const scope = panelScope()
  const key = (path: string) => `${scope}:${path}`

  function readView<T>(path: string): T | undefined {
    const id = key(path)
    return views().find(([p]) => p === id)?.[1] as T | undefined
  }

  function writeView(path: string, view: unknown): void {
    const id = key(path)
    const next = views().filter(([p]) => p !== id)
    next.push([id, view])
    writeSession(KEY, next.slice(-LIMIT))
  }

  function patchView(path: string, patch: object): void {
    writeView(path, { ...readView<object>(path), ...patch })
  }

  return { readView, writeView, patchView }
}
