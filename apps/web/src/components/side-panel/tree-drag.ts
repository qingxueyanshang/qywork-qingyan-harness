/**
 * 从文件树拖出文件：以指针事件实现。按下后移动超过 `DRAG_THRESHOLD` 即开始拖动，指针旁显示文件名，
 * 经过与松开时交给拖放的接收方（`registerDropSink`：输入区与画布区）。Esc 取消拖动。
 *
 * 不要改用 HTML5 拖放（`draggable` 与 `ondrop`）：桌面外壳截获拖放以取得系统文件的绝对路径，
 * Windows 上页面内部的 HTML5 拖放随之不触发 `drop` 事件。触屏不拖动：长按用于打开菜单。
 */
import { browserViewBounds } from '../../lib/browser.ts'
import { switchingDevice } from '../../lib/store/devices.ts'
import { dropFile, hoverDropSinks, workspace } from '../../lib/store/index.ts'

/** 按下后移动超过该距离（CSS 像素）才开始拖动，更小的移动按点击处理。 */
const DRAG_THRESHOLD = 4

export function attachTreeDrag(el: HTMLElement, file: () => { path: string; name: string } | null) {
  el.addEventListener('pointerdown', (down) => {
    if (down.button !== 0 || down.pointerType === 'touch') return
    const source = file()
    if (!source || switchingDevice()) return
    const owner = workspace()?.id
    let ghost: HTMLElement | null = null

    const finish = (drop: { x: number; y: number } | null) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      if (!ghost) return
      ghost.remove()
      hoverDropSinks(null)
      swallowClick(el)
      if (drop && !switchingDevice() && workspace()?.id === owner) dropFile(source.path, drop)
    }
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== down.pointerId) return
      if (!ghost) {
        if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_THRESHOLD) return
        // 捕获指针：经过预览中的 iframe 时事件仍然送达本元素。
        el.setPointerCapture(down.pointerId)
        ghost = document.createElement('div')
        ghost.className = 'tree-drag-ghost'
        ghost.textContent = source.name
        document.body.append(ghost)
      }
      const right = browserViewBounds()?.left ?? window.innerWidth
      const x = Math.max(0, Math.min(e.clientX + 12, right - ghost.offsetWidth - 8))
      ghost.style.transform = `translate(${x}px, ${e.clientY + 8}px)`
      hoverDropSinks({ x: e.clientX, y: e.clientY })
    }
    const onUp = (e: PointerEvent) => {
      if (e.pointerId === down.pointerId) finish({ x: e.clientX, y: e.clientY })
    }
    const onCancel = (e: PointerEvent) => {
      if (e.pointerId === down.pointerId) finish(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !ghost) return
      e.stopPropagation()
      finish(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  })
}

/**
 * 拖动结束后紧接着到达的 click 不按点击处理：否则松开时该行被选中并打开文件。
 * 只拦截当前任务中的那一次：松开处不在本行时 click 不会到达，监听在下一个任务中移除，不影响之后的点击。
 */
function swallowClick(el: HTMLElement) {
  const stop = (e: MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
  }
  el.addEventListener('click', stop, { capture: true, once: true })
  setTimeout(() => el.removeEventListener('click', stop, { capture: true }), 0)
}
