import { createSignal, onCleanup, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { closeOnBack } from '../../../lib/back-stack.ts'
import { highlightSvg } from '../../../lib/markdown.ts'
import { IconDownload, IconExpand, IconEye, IconImage, IconTerminal } from '../../Icons.tsx'

interface Drawing {
  source: string
  image: string
  width: number
  height: number
}

/** 只读取根元素的尺寸。预览以图片方式解码，不将文档中的节点、样式或脚本挂到应用页面。 */
function drawing(source: string): Drawing | null {
  const start = /^\s*(?:<\?xml\s[^?]*\?>\s*)?<svg(?=[\s/>])/.exec(source)
  if (!start || !/(?:<\/svg\s*>|\/>)\s*$/.test(source)) return null
  const opening = source.slice(start[0].length, source.indexOf('>', start[0].length))
  // 嵌入 HTML 的 SVG 可以省略命名空间，独立图片需要它。复制与下载保持原文。
  const image = /\sxmlns\s*=/.test(opening)
    ? source
    : `${start[0]} xmlns="http://www.w3.org/2000/svg"${source.slice(start[0].length)}`
  const root = new DOMParser().parseFromString(image, 'image/svg+xml').documentElement
  if (
    root.localName !== 'svg' ||
    root.namespaceURI !== 'http://www.w3.org/2000/svg' ||
    root.querySelector('parsererror')
  )
    return null
  const viewBox = root
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number)
  const size = (attr: string, index: number) => {
    const value = Number(root.getAttribute(attr)?.replace(/px$/, ''))
    return value > 0 ? value : (viewBox?.[index] ?? 0)
  }
  return { source, image, width: size('width', 2), height: size('height', 3) }
}

function SvgPreview(props: { drawing: Drawing }) {
  const { source, image, width, height } = props.drawing
  const url = URL.createObjectURL(new Blob([image], { type: 'image/svg+xml' }))
  const [code, setCode] = createSignal(false)
  const [large, setLarge] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let dialog!: HTMLDialogElement
  let card!: HTMLDivElement
  const sized = width > 0 && height > 0 && Number.isFinite(width / height)
  const label = () => (large() ? '还原' : '放大')

  function download() {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }))
    link.download = 'image.svg'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 0)
  }

  // 放大时移动同一个控件，原处保留高度，不改变会话的滚动位置。
  function expand() {
    if (large()) return dialog.close()
    dialog.parentElement!.style.height = `${card.offsetHeight}px`
    dialog.append(card)
    setLarge(true)
    dialog.showModal()
  }
  function restore() {
    if (!dialog.parentElement) return
    dialog.before(card)
    dialog.parentElement.style.height = ''
    setLarge(false)
  }
  closeOnBack(large, () => dialog.close())
  onCleanup(() => {
    URL.revokeObjectURL(url)
    if (dialog.open) dialog.close()
  })

  return (
    <>
      <div class="svg-card" ref={card}>
        <div class="svg-toolbar">
          <span class="svg-title">
            <IconImage size={16} /> SVG
            <Show when={sized}>
              <span>
                {width} × {height}
              </span>
            </Show>
          </span>
          <div class="svg-modes">
            <button
              type="button"
              aria-pressed={!code()}
              disabled={failed()}
              onClick={() => setCode(false)}
            >
              <IconEye size={14} />
              预览
            </button>
            <button type="button" aria-pressed={code()} onClick={() => setCode(true)}>
              <IconTerminal size={14} />
              源码
            </button>
          </div>
          <button type="button" class="code-copy" data-tip="复制源码" aria-label="复制源码" />
          <button
            type="button"
            class="icon-btn"
            data-tip="下载 SVG"
            aria-label="下载 SVG"
            onClick={download}
          >
            <IconDownload />
          </button>
          <button
            type="button"
            class="icon-btn"
            data-tip={label()}
            aria-label={label()}
            onClick={expand}
          >
            <IconExpand collapse={large()} />
          </button>
        </div>
        <div class="svg-stage" style={{ 'aspect-ratio': sized ? `${width} / ${height}` : '2 / 1' }}>
          <img
            src={url}
            alt="SVG 预览"
            draggable={false}
            hidden={code()}
            onError={() => {
              setFailed(true)
              setCode(true)
            }}
          />
          <pre hidden={!code()}>
            <Show when={code()} fallback={<code>{source}</code>}>
              <code innerHTML={highlightSvg(source)} />
            </Show>
          </pre>
        </div>
      </div>
      <dialog class="svg-dialog" ref={dialog} aria-label="SVG" onClose={restore} />
    </>
  )
}

/** 只在正文定稿后挂载；代码块的复制仍由会话根节点处理。 */
export function mountSvg(block: HTMLElement, source: string): boolean {
  const svg = drawing(source)
  if (!svg) return false
  block.replaceChildren()
  block.classList.add('svg-block')
  onCleanup(render(() => <SvgPreview drawing={svg} />, block))
  return true
}
