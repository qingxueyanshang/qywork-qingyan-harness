/**
 * 生成面板中选择素材的弹出框：`@`、素材栏的「+」、首尾帧空位共用。
 *
 * `@` 只筛选当前卡片已连接的节点，不提供工作区文件与上传（`files` 为假）。添加素材时同时筛选画布节点与工作区文件，
 * 并提供上传入口；文件由调用方添加到画布后建立连接。尺寸固定，结果在框内滚动。
 */

import {
  type CanvasFileKind,
  type CanvasNode,
  canvasFileKind,
  displayNameOf,
  hasGenerationInput,
  type MediaParamDefinition,
} from '@qywork/core'
import { createSignal, For, type JSX, Show } from 'solid-js'
import { createFileSearch } from '../../lib/file-search.ts'
import FileTypeIcon from '../FileTypeIcon.tsx'
import { IconUpload } from '../Icons.tsx'

/** 没有画面的文件卡（文本、音频）的路径，其余为 null：图片与视频卡显示缩略图。 */
function iconPathOf(n: CanvasNode): string | null {
  if (n.type !== 'file') return null
  const kind = canvasFileKind(n.path)
  return kind === 'image' || kind === 'video' ? null : n.path
}

/** 源链接只在确认后写入型号声明的输入参数。 */
export function SourceLinkPicker(props: {
  param: MediaParamDefinition & { label: string }
  value: string
  onSave: (value: string) => void
}) {
  let field!: HTMLInputElement
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const value = field.value.trim()
        if (!hasGenerationInput('', { [props.param.name]: value }, [props.param])) {
          field.setCustomValidity('源链接不符合当前型号的要求')
          field.reportValidity()
          return
        }
        props.onSave(value)
      }}
    >
      <label>
        {props.param.label}
        <input
          type="url"
          required
          spellcheck={false}
          placeholder="https://"
          maxLength={props.param.maxLength}
          value={props.value}
          ref={(el) => {
            field = el
            queueMicrotask(() => el.focus())
          }}
          onInput={() => field.setCustomValidity('')}
        />
      </label>
      <button class="btn-primary" type="submit">
        确定
      </button>
    </form>
  )
}

export function SourcePicker(props: {
  /** 可选的画布节点，已按用途过滤。 */
  nodes: CanvasNode[]
  /** 是否提供工作区文件与上传；为假时只筛选画布节点。 */
  files: boolean
  /** 列出的工作区文件类别。 */
  kinds: readonly CanvasFileKind[]
  /** 在类别之外的附加筛选：所需范围比类别窄时提供。 */
  accepts?: (path: string) => boolean
  /** 上传框的 `accept`。 */
  accept: string
  single?: boolean
  thumb: (nodeId: string) => JSX.Element
  onNode: (id: string) => void
  onFile: (path: string) => void
  onUpload: (files: File[]) => void
}) {
  const [query, setQuery] = createSignal('')
  const files = createFileSearch(
    () => ({ kinds: props.kinds }),
    (path) => props.accepts?.(path) ?? true,
  )
  if (props.files) files.search('')
  let upload!: HTMLInputElement

  const nodes = () => {
    const q = query().trim().toLowerCase()
    return q ? props.nodes.filter((n) => displayNameOf(n).toLowerCase().includes(q)) : props.nodes
  }

  return (
    <>
      <input
        type="search"
        placeholder="搜索素材"
        spellcheck={false}
        ref={(el) => queueMicrotask(() => el.focus())}
        onInput={(e) => {
          setQuery(e.currentTarget.value)
          if (props.files) files.search(e.currentTarget.value)
        }}
      />
      <div class="canvas-pick-list">
        <For each={nodes()}>
          {(n) => (
            <button type="button" onClick={() => props.onNode(n.id)}>
              {/* 文本、音频等没有画面的文件卡显示文件类型图标，与下方的工作区文件相同；缩略图框在没有画面时只显示深色背景。 */}
              <Show
                when={iconPathOf(n)}
                fallback={<span class="canvas-menu-thumb">{props.thumb(n.id)}</span>}
              >
                {(path) => (
                  <span class="canvas-pick-file">
                    <FileTypeIcon name={path()} />
                  </span>
                )}
              </Show>
              <span class="truncate">{displayNameOf(n)}</span>
            </button>
          )}
        </For>
        <Show when={props.files && files.error()}>
          {(m) => <div class="canvas-picker-error">{m()}</div>}
        </Show>
        <For each={props.files ? files.hits() : []}>
          {(path) => (
            <button type="button" data-tip={path} onClick={() => props.onFile(path)}>
              <span class="canvas-pick-file">
                <FileTypeIcon name={path} />
              </span>
              <span class="truncate">{path}</span>
            </button>
          )}
        </For>
      </div>
      <Show when={props.files}>
        <button class="canvas-pick-upload" type="button" onClick={() => upload.click()}>
          <IconUpload size={16} stroke={1.8} />
          从设备上传
        </button>
        <input
          ref={upload}
          type="file"
          multiple={!props.single}
          hidden
          accept={props.accept}
          onChange={(e) => {
            const picked = [...(e.currentTarget.files ?? [])]
            if (picked.length) props.onUpload(picked)
            e.currentTarget.value = ''
          }}
        />
      </Show>
    </>
  )
}
