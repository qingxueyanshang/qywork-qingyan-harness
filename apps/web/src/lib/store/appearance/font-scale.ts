/**
 * 字体大小：界面文字相对默认字号的比例，写入根元素的 `--font-scale`，`tokens.css` 的 `--fs-*` 按它计算。
 *
 * 只改变文字，不改变控件、间距与窗口布局。不要改为缩放整个 WebView：窗口最小尺寸、弹窗尺寸与
 * 原生子视图的摆放都按 100% 的布局推导。
 * 读取、推送与修改都经 `preferences.ts`。账号首屏字号与未登录时的设备记录隔离。
 * 终端使用固定字号，不随之变化：其列数由字符宽度推导。
 */

import { FONT_SCALE_RANGE } from '@qywork/core'
import { createSignal } from 'solid-js'

const FONT_SCALE_KEY = 'qywork.fontScale'

export function readFontScale(): number {
  try {
    const saved = Number(localStorage.getItem(FONT_SCALE_KEY))
    return saved >= FONT_SCALE_RANGE[0] && saved <= FONT_SCALE_RANGE[1] ? saved : 1
  } catch {
    return 1
  }
}

const [fontScale, setFontScaleSignal] = createSignal(readFontScale())

export { fontScale }

function apply(scale: number): void {
  const style = document.documentElement.style
  if (scale === 1) style.removeProperty('--font-scale')
  else style.setProperty('--font-scale', String(scale))
}

/** 将本机记录的比例写入 DOM。由入口在 `render()` 之前同步调用一次，理由同 `initTheme`。 */
export function initFontScale(): void {
  apply(fontScale())
}

/** 应用比例。仅设备偏好写入本机记录。 */
export function applyFontScale(scale: number, persist = true): void {
  apply(scale)
  setFontScaleSignal(scale)
  if (!persist) return
  try {
    localStorage.setItem(FONT_SCALE_KEY, String(scale))
  } catch {
    // 写入失败只影响下次启动时的首次渲染，本次修改已生效。
  }
}
