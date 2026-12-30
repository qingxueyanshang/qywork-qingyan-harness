/** 账号设置在本机的投影。只由本机宿主导入历史和应用配置，不写到远程项目。 */
import {
  type AccountSettings,
  DEFAULT_PERSONALIZATION,
  deviceFeatures,
  isDefaultPersonalization,
  type PersonalizationEntry,
  type PetEntry,
} from '@qywork/core'
import { androidHost, host } from '../../../devices/target.ts'
import { homeClient } from '../../client.ts'
import type { ConfigPayload } from '../../settings.ts'
import { applyAccountAppearance } from '../personalization.ts'
import { applyAccountPet, devicePetVisible } from '../pet.ts'
import { configSettings, withAccountSettings } from './config.ts'

const features = deviceFeatures(androidHost ? 'android' : 'desktop')
const defaults = configSettings({ providers: {} }, features)
const readConfig = () => homeClient.api<ConfigPayload>('/api/config', { cache: 'no-store' })

export async function desktopSettings(): Promise<AccountSettings> {
  const [{ config }, personal, pet] = await Promise.all([
    readConfig(),
    homeClient.api<PersonalizationEntry>('/api/personalization'),
    homeClient.api<PetEntry | null>('/api/personalization/pet'),
  ])
  const options = configSettings(config, features)
  for (const key of Object.keys(options) as (keyof AccountSettings)[]) {
    if (options[key] === defaults[key]) delete options[key]
  }
  if (personal.updatedAt && !isDefaultPersonalization(personal.personalization))
    Object.assign(options, personal.personalization)
  if (pet) options.petId = pet.id
  if (!devicePetVisible()) options.petVisible = false
  return options
}

export function clearAccountSettings() {
  applyAccountAppearance()
  void applyAccountPet({ petVisible: devicePetVisible() }, () => true)
}

export async function applyAccountSettings(
  settings: AccountSettings,
  deviceId: string | null,
  current: () => boolean,
) {
  applyAccountAppearance({ ...DEFAULT_PERSONALIZATION, ...settings })
  await applyAccountPet({ petVisible: true, ...settings }, current)
  if (!current() || host !== 'local' || !deviceId) return
  const { config, version } = await readConfig()
  if (!current()) return
  // 空账号按本端支持的选项恢复默认，不把上一账号的设置当作设备历史。
  const next = withAccountSettings(config, { ...defaults, ...settings }, features)
  if (next !== config) {
    await homeClient.api('/api/config', {
      method: 'PUT',
      headers: { 'X-QyWork-Device-Id': deviceId },
      body: JSON.stringify({ config: next, baseVersion: version }),
    })
  }
}
