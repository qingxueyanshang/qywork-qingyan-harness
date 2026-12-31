/** 本机最近一次确认的账号显示值。仅供首屏使用，不参与设备历史导入、身份判定或配置写入。 */
import {
  DEFAULT_PERSONALIZATION,
  parsePersonalization,
  parseUiPreferences,
  type UiPreferencesEntry,
} from '@qywork/core'

const KEY = 'qywork.preferences.account'

export function readAccountScreen() {
  try {
    const record = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    const deviceId: unknown = record?.deviceId
    if (typeof deviceId !== 'string' || !deviceId) return null
    const ui = parseUiPreferences(record.preferences)
    const appearance = parsePersonalization(record.appearance)
    if (ui.ok && appearance.ok)
      return { deviceId, preferences: ui.value, appearance: appearance.value }
  } catch {}
  return null
}

export function saveAccountScreen(deviceId: string, entry: UiPreferencesEntry) {
  // 只保留界面字段，不缓存账号资料、型号、授权选项或设备资源。
  const { background, fog, opacity, accent, flow } = {
    ...DEFAULT_PERSONALIZATION,
    ...entry.settings,
  }
  const appearance = { background, fog, opacity, accent, flow }
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({ deviceId, preferences: entry.preferences, appearance }),
    )
  } catch {}
}

export function clearAccountScreen() {
  try {
    localStorage.removeItem(KEY)
  } catch {}
}
