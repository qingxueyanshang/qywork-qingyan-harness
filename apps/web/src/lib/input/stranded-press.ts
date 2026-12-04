/**
 * 窗口管理器接管一次按下之后，补发页面没有收到的 `pointerdown`。
 *
 * Linux 上页面以 `start_dragging` 把按下交给窗口管理器移动窗口（顶栏的拖动区、宠物窗口），对应的松开由窗口
 * 管理器接收，WebKitGTK 没有收到，仍认为左键处于按下状态：下一次按下被报告为 `button` 为 0、`buttons` 为 1 的
 * `pointermove`，而不是 `pointerdown`，`pointerup` 与 `click` 照常派发。依赖 `pointerdown` 的控件因此遗漏
 * 移动窗口之后的第一次按下：宠物交替出现拖不动、单击无反应。
 *
 * 按 Pointer Events 规范，鼠标的 `pointermove` 不会出现 `button` 为 0 且 `buttons` 恰为 1：只按下左键是
 * `pointerdown`，与其他键组合时 `buttons` 还有其他位。因此在捕获阶段停止这样的移动继续传播，在同一目标上派发
 * 本应收到的 `pointerdown`。每次按下只补发一次。
 *
 * 补发的这次按下若又交给窗口管理器移动窗口，页面同样没有收到 `pointerup`，下一次按下仍被报告为移动。
 * 两次按下之间的悬停移动 `buttons` 为 0（WebKitGTK 按系统的按键状态填写），以它作为上一次按下已结束的标志；
 * 完全没有悬停移动时，由 `pointerup`、`pointercancel` 与窗口失去焦点重新计数。宠物窗口不获得焦点，不能只依赖后三者。
 */

/** 被报告为移动的左键按下对应的 `pointerdown`；`e` 不是这种移动时返回 null。 */
export function strandedPressAsPointerDown(e: PointerEvent): PointerEvent | null {
  if (e.type !== 'pointermove' || e.pointerType !== 'mouse') return null
  if (e.button !== 0 || e.buttons !== 1) return null
  return new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: e.view,
    detail: e.detail,
    screenX: e.screenX,
    screenY: e.screenY,
    clientX: e.clientX,
    clientY: e.clientY,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    metaKey: e.metaKey,
    button: 0,
    buttons: 1,
    pointerId: e.pointerId,
    pointerType: e.pointerType,
    isPrimary: e.isPrimary,
    width: e.width,
    height: e.height,
    pressure: e.pressure,
  })
}

/** 在 `win` 上安装补发。返回卸载函数。 */
export function installStrandedPressFix(win: Window): () => void {
  // 本次按下是否已补发：同一次按下之后的移动同样带 `button` 0，只有第一次补发。
  let recovered = false
  let dispatching = false
  const onMove = (e: PointerEvent) => {
    if (dispatching) return
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      recovered = false
      return
    }
    if (recovered) return
    const down = strandedPressAsPointerDown(e)
    if (!down || !e.target) return
    e.stopImmediatePropagation()
    recovered = true
    dispatching = true
    try {
      e.target.dispatchEvent(down)
    } finally {
      dispatching = false
    }
  }
  // 真实的按下说明浏览器已恢复正常，之后若再次丢失松开，仍须补发。
  const onDown = () => {
    if (!dispatching) recovered = false
  }
  const onEnd = () => {
    recovered = false
  }
  win.addEventListener('pointermove', onMove, true)
  win.addEventListener('pointerdown', onDown, true)
  win.addEventListener('pointerup', onEnd, true)
  win.addEventListener('pointercancel', onEnd, true)
  // 冒泡阶段：只收到窗口本身的 blur，捕获阶段还会收到每个元素失去焦点的 blur。
  win.addEventListener('blur', onEnd)
  return () => {
    win.removeEventListener('pointermove', onMove, true)
    win.removeEventListener('pointerdown', onDown, true)
    win.removeEventListener('pointerup', onEnd, true)
    win.removeEventListener('pointercancel', onEnd, true)
    win.removeEventListener('blur', onEnd)
  }
}
