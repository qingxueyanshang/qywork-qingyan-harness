import { onCleanup, onMount } from 'solid-js'

/** 浮层相对按钮向上展开，仅在右侧空间不足时向左移。以工具栏为边界，避免跨入相邻的浏览器面板。 */
export function fitComposerPopup(popup: HTMLElement) {
  onMount(() => {
    const anchor = popup.parentElement!
    const bar = anchor.parentElement!
    const fit = () => {
      const { right } = bar.getBoundingClientRect()
      const { left } = anchor.getBoundingClientRect()
      const { width, bottom } = popup.getBoundingClientRect()
      popup.style.left = `${Math.min(0, right - left - width)}px`
      popup.style.setProperty('--popup-room', `${Math.max(0, bottom - 8)}px`)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(document.documentElement)
    observer.observe(bar)
    // 权限、上下文和剩余空间的宽度变化也会移动按钮，工具栏本身不一定变宽。
    for (const item of bar.children) observer.observe(item)
    observer.observe(popup)
    fit()
    onCleanup(() => observer.disconnect())
  })
}
