/** 会话代码块只限制可见行数，复制、查找与展开始终使用完整正文。 */
import { mountSvg } from './SvgPreview.tsx'

const PREVIEW_LINES = 12

/** 活动区与高亮加载会重新生成节点，展开状态随同一条回复中代码块的次序保留。 */
export function presentCode(host: HTMLElement, live: boolean, expanded: Set<number>): void {
  host.querySelectorAll<HTMLElement>('.code-block').forEach((block, index) => {
    if (block.querySelector('.code-toggle')) return
    const code = block.querySelector('.code-body > code')
    if (!code) return
    const source = code.textContent ?? ''
    if (!live && source.includes('<svg')) {
      const lang = block.querySelector('.code-lang')?.textContent
      if ((!lang || lang === 'svg' || lang === 'xml') && mountSvg(block, source)) return
    }
    const lines = source.split('\n').length
    if (lines <= PREVIEW_LINES) return
    block.style.setProperty('--code-lines', String(PREVIEW_LINES))
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'code-toggle'
    const update = () => {
      const open = expanded.has(index)
      toggle.setAttribute('aria-expanded', String(open))
      toggle.textContent = open ? '收起' : `展开全部 · ${lines} 行`
    }
    toggle.onclick = () => {
      if (expanded.has(index)) expanded.delete(index)
      else expanded.add(index)
      update()
    }
    update()
    block.append(toggle)
  })
}
