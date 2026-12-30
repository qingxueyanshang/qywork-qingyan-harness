/** 当前项目与桌面外壳的关系。 */

import { isDesktopShell } from '../store/shell.ts'
import { remoteTarget } from './target.ts'

/**
 * 桌面外壳可以直接操作当前项目：终端、内置浏览器的原生页面与系统文件管理器都在本机执行。
 *
 * 项目在另一台设备上时为假。不要改用 `isDesktopShell()`：外壳会把另一台设备的路径当作本机路径打开，
 * 路径恰好存在时操作的是本机的同名文件。
 */
export function nativeProject(): boolean {
  return remoteTarget === null && isDesktopShell()
}
