/**
 * 画布检索面板：打开已有画布或新建画布。左栏底部的「无限画布」与看板的「无限画布」行共用。
 *
 * - 列表来自 `/api/canvas/list`（工作区中的全部画布与修改时间，最近修改的在前），打开时读取一次；按名称筛选在本组件中进行。
 * - 分两组：「本会话」是本会话操作过的画布（与概要面板同源，`/api/conversations/:id/board`，最近使用的在前），
 *   「本工作区」是其余画布。每行显示名称、所在目录、修改时间，已在右侧打开的画布标「已打开」。
 * - 新建的画布位于工作区根目录：输入了文字时以它命名，否则按时间命名。画布只按所在工作区识别，不记录会话。
 * - Enter 打开第一个匹配的画布，没有匹配时新建。
 * 尺寸固定，结果在框内滚动；样式为独立的 `.canvas-entry-picker` 规则，不与其他浮层共用选择器。
 */

import type { ConversationBoardResponse } from '@qywork/core'
import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { closeOnBack } from '../../lib/back-stack.ts'
import { touchPrimary } from '../../lib/long-press.ts'
import { loaded } from '../../lib/resource.ts'
import {
  CANVAS_SUFFIX,
  canvasTitle,
  client,
  createCanvas,
  explainApiError,
  holdOverlay,
  listCanvases,
  openFileInPanel,
  panelTabs,
  state,
} from '../../lib/store/index.ts'
import { fmtWhen } from '../../lib/when.ts'
import { IconCanvas, IconPlus, IconX } from '../Icons.tsx'

interface Row {
  path: string
  modifiedAt: number | null
}

export function CanvasPicker(props: { onClose: () => void }) {
  // 内置浏览器页是原生子视图，渲染在所有 DOM 之上；浮层打开时需先将其移出可视区。
  holdOverlay(() => true)
  closeOnBack(
    () => true,
    () => props.onClose(),
  )
  const [text, setText] = createSignal('')
  const [createError, setCreateError] = createSignal<string | null>(null)
  const [all] = createResource(listCanvases)
  const [session] = createResource(
    () => state.activeConversation,
    async (id) =>
      (await client.api<ConversationBoardResponse>(`/api/conversations/${id}/board`)).canvases,
  )

  const query = () => text().trim().toLowerCase()
  const matches = (path: string) => path.toLowerCase().includes(query())
  const modified = createMemo(
    () => new Map((loaded(all) ?? []).map((c) => [c.path, c.modifiedAt] as const)),
  )
  const sessionRows = (): Row[] =>
    (loaded(session) ?? [])
      .filter(matches)
      .map((path) => ({ path, modifiedAt: modified().get(path) ?? null }))
  const workspaceRows = (): Row[] => {
    const shown = new Set(loaded(session) ?? [])
    return (loaded(all) ?? []).filter((c) => !shown.has(c.path) && matches(c.path))
  }
  const opened = (path: string) => panelTabs().some((t) => t.kind === 'canvas' && t.path === path)

  const open = (path: string) => {
    props.onClose()
    openFileInPanel(path)
  }
  const create = async () => {
    const name = text().trim()
    try {
      open(
        await createCanvas(
          name ? (name.endsWith(CANVAS_SUFFIX) ? name : name + CANVAS_SUFFIX) : undefined,
        ),
      )
    } catch (e) {
      setCreateError(explainApiError(e, '无法新建画布'))
    }
  }
  const submit = () => {
    const first = sessionRows()[0] ?? workspaceRows()[0]
    if (first && query()) open(first.path)
    else void create()
  }

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      props.onClose()
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => window.removeEventListener('keydown', onKey))
  })

  const row = (r: Row) => {
    const dir = r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : ''
    return (
      <button
        class="canvas-entry-picker-row"
        type="button"
        data-tip={r.path}
        onClick={() => open(r.path)}
      >
        <IconCanvas size={14} />
        <span class="canvas-entry-picker-name truncate">{canvasTitle(r.path)}</span>
        <Show when={dir}>
          <span class="canvas-entry-picker-dir truncate">{dir}</span>
        </Show>
        <Show when={opened(r.path)}>
          <span class="canvas-entry-picker-open">已打开</span>
        </Show>
        <Show when={r.modifiedAt !== null}>
          <span class="canvas-entry-picker-time">{fmtWhen(r.modifiedAt as number)}</span>
        </Show>
      </button>
    )
  }

  return (
    <>
      <button class="backdrop-close" type="button" aria-label="取消" onClick={props.onClose} />
      <div class="sheet-backdrop pass-through">
        <div class="canvas-entry-picker" role="dialog" aria-modal="true" aria-label="无限画布">
          <button
            class="icon-btn canvas-entry-picker-close"
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
          >
            <IconX size={15} />
          </button>
          <header class="canvas-entry-picker-head">
            <h2>无限画布</h2>
          </header>
          <input
            type="search"
            placeholder="搜索或输入新画布名称"
            spellcheck={false}
            // 触屏上不自动聚焦：键盘弹出后覆盖贴底显示的列表。
            ref={(el) => queueMicrotask(() => touchPrimary() || el.focus())}
            onInput={(e) => {
              setText(e.currentTarget.value)
              setCreateError(null)
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.isComposing) return
              e.preventDefault()
              submit()
            }}
          />
          <div class="canvas-entry-picker-list">
            <button class="canvas-entry-picker-new" type="button" onClick={() => void create()}>
              <IconPlus size={14} />
              <span class="truncate">
                {text().trim() ? `新建「${text().trim()}」` : '新建画布'}
              </span>
            </button>
            <Show
              when={createError() ?? (all.error ? explainApiError(all.error, '读取失败') : null)}
            >
              {(m) => <div class="canvas-entry-picker-error">{m()}</div>}
            </Show>
            <Show when={sessionRows().length > 0}>
              <div class="canvas-entry-picker-group">本会话</div>
              <For each={sessionRows()}>{row}</For>
            </Show>
            <Show when={workspaceRows().length > 0}>
              <div class="canvas-entry-picker-group">本工作区</div>
              <For each={workspaceRows()}>{row}</For>
            </Show>
          </div>
        </div>
      </div>
    </>
  )
}
