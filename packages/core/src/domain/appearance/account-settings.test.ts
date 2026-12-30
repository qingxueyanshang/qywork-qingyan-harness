/** 账号字段白名单、稀疏修改和设备与账号界面值的边界。 */
import { expect, test } from 'bun:test'
import {
  accountPreferencesEntry,
  parseAccountPreferencePatch,
  parseAccountPreferencesEntry,
} from './account-settings.ts'
import { DEFAULT_UI_PREFERENCES } from './preferences.ts'

test('账号保存只包含修改的字段，读取补齐界面值并保留其他设置', () => {
  const settings = {
    petVisible: false,
    petId: 'whale',
    accent: '#334455',
    compactMedium: 50,
    idleCompactionMinTokens: 250000,
    activeModel: { provider: 'work', model: 'chat' },
    modelEfforts: { '["work","chat"]': 'high' },
  }
  const patch = { ...settings, followUpMode: 'steer' as const }
  expect(parseAccountPreferencePatch(patch)).toEqual({ ok: true, value: patch })
  const entry = accountPreferencesEntry(patch, 7, true)
  expect(entry).toEqual({
    preferences: { ...DEFAULT_UI_PREFERENCES, followUpMode: 'steer' },
    settings,
    updatedAt: 7,
    desktopImported: true,
  })
  expect(parseAccountPreferencesEntry({ ...entry, other: 1 })).toEqual({ ok: true, value: entry })
})

test('账号设置不接受凭据、授权目录、远程开关、额外模型参数和无效值', () => {
  for (const patch of [
    { apiKey: 'hidden' },
    { headers: {} },
    { providers: {} },
    { remote: true },
    { additionalDirectories: [] },
    { envAllowList: ['SECRET'] },
    { desktopImported: true },
    { activeModel: { provider: 'work', model: 'chat', apiKey: 'hidden' } },
    { modelEfforts: { x: 'high' } },
    { modelEfforts: { '["a","b"]': 1 } },
    { compactSmall: 30 },
    { idleCompactionMinTokens: 12345 },
    { mode: 'unknown' },
    { petId: '../file' },
    { petVisible: 1 },
    { fog: {} },
    { accent: 'not-a-color' },
    { ['__proto__']: {} },
    { constructor: 'x' },
  ]) {
    expect(parseAccountPreferencePatch({ ...patch, theme: 'dark' }).ok).toBe(false)
  }
  const entry = accountPreferencesEntry({}, 0, false)
  expect(parseAccountPreferencesEntry({ ...entry, settings: { theme: 'light' } }).ok).toBe(false)
  expect(parseAccountPreferencesEntry({ ...entry, settings: { key: 'hidden' } }).ok).toBe(false)
})
