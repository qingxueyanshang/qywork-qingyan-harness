/** 当前可以使用的设置页。 */

import { awaitingDevice, targetFeatures } from '../../lib/store/devices.ts'
import { type SettingsPage, settingsPage } from '../../lib/store/index.ts'

/** 只按目标设备的实际能力筛选。网页尚未选择设备时只能修改显示偏好。 */
export function settingsAvailable(id: SettingsPage): boolean {
  if (awaitingDevice()) return id === 'general'
  const f = targetFeatures()
  if (id === 'access') return f.fullAccess || f.shell || f.desktop || f.browser
  if (id === 'plugins') return f.extensions
  if (id === 'mcp') return f.mcpHttp || f.mcpStdio
  return true
}

/** 弹窗显示的页面。刷新或切换设备前打开的页面此时不可用时改为「通用」。 */
export function shownSettingsPage(): SettingsPage | null {
  const page = settingsPage()
  return page && !settingsAvailable(page) ? 'general' : page
}
