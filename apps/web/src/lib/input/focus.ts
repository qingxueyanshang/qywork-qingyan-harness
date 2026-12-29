/**
 * 浏览器会在按下 Escape 后将点击过的按钮重新标为 :focus-visible，点击同一按钮也不一定触发 focusin。
 * 在捕获阶段区分指针与键盘导航，不改变焦点、文字选区或按键的默认行为。
 */
export function installFocusNavigation(doc: Document): () => void {
  const root = doc.documentElement
  const pointer = () => root.toggleAttribute('data-pointer-focus', true)
  const navigate = (event: KeyboardEvent) => {
    const { key, target } = event
    if (key !== 'Tab') {
      if (!key.startsWith('Arrow') && key !== 'Home' && key !== 'End') return
      // 在编辑区移动光标不属于控件导航。
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches('input, textarea'))
      )
        return
    }
    root.removeAttribute('data-pointer-focus')
  }
  doc.addEventListener('pointerdown', pointer, true)
  doc.addEventListener('keydown', navigate, true)
  return () => {
    doc.removeEventListener('pointerdown', pointer, true)
    doc.removeEventListener('keydown', navigate, true)
    root.removeAttribute('data-pointer-focus')
  }
}
