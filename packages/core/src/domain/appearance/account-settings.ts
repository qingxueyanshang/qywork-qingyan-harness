/** 账号可同步的设置。只包含显示值、选项和型号引用，不接受完整配置或本机资源。 */
import { COMPACT_TIERS, isCompactPercent } from '../compaction/compact-percent.ts'
import { isIdleCompactionMinTokens } from '../compaction/idle-compaction.ts'
import { isEffortLevel, type PermissionMode } from '../model.ts'
import {
  DEFAULT_PERSONALIZATION,
  type Personalization,
  parsePersonalization,
} from './personalization.ts'
import { isPetId } from './pet.ts'
import {
  DEFAULT_UI_PREFERENCES,
  parseUiPreferences,
  type UiPreferences,
  type UiPreferencesEntry,
} from './preferences.ts'

type ModelChoice = { provider: string; model: string } | null
export interface AccountSettings extends Partial<Personalization> {
  petVisible?: boolean
  petId?: string | null
  autoCheck?: boolean
  autoDownload?: boolean
  compactLarge?: number
  compactMedium?: number
  compactSmall?: number
  idleCompaction?: boolean
  idleCompactionMinTokens?: number
  mode?: PermissionMode
  browserEnabled?: boolean
  desktopEnabled?: boolean
  desktopForeground?: boolean
  officeEnabled?: boolean
  mediaEnabled?: boolean
  activeModel?: ModelChoice
  imageModel?: ModelChoice
  videoModel?: ModelChoice
  audioModel?: ModelChoice
  modelEfforts?: Record<string, string | null>
}

export type AccountPreferencePatch = Partial<UiPreferences> & AccountSettings

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }
const invalid = { ok: false, error: '账号设置无效' } as const
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const name = (v: unknown) => typeof v === 'string' && !!v.trim() && !v.includes('\0')
const choice = (v: unknown) =>
  v === null || (record(v) && Object.keys(v).length === 2 && name(v.provider) && name(v.model))

function efforts(v: unknown): boolean {
  if (!record(v)) return false
  for (const [key, level] of Object.entries(v)) {
    if (level !== null && !isEffortLevel(level)) return false
    try {
      const pair: unknown = JSON.parse(key)
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !pair.every(name) ||
        JSON.stringify(pair) !== key
      )
        return false
    } catch {
      return false
    }
  }
  return true
}

const flag = (v: unknown) => typeof v === 'boolean'
const valid: Record<
  Exclude<keyof AccountSettings, keyof Personalization>,
  (v: unknown) => boolean
> = {
  petVisible: flag,
  petId: (v) => v === null || (typeof v === 'string' && isPetId(v)),
  autoCheck: flag,
  autoDownload: flag,
  compactLarge: (v) => isCompactPercent(COMPACT_TIERS[0]!, v),
  compactMedium: (v) => isCompactPercent(COMPACT_TIERS[1]!, v),
  compactSmall: (v) => isCompactPercent(COMPACT_TIERS[2]!, v),
  idleCompaction: flag,
  idleCompactionMinTokens: isIdleCompactionMinTokens,
  mode: (v) => v === 'auto' || v === 'full',
  browserEnabled: flag,
  desktopEnabled: flag,
  desktopForeground: flag,
  officeEnabled: flag,
  mediaEnabled: flag,
  activeModel: choice,
  imageModel: choice,
  videoModel: choice,
  audioModel: choice,
  modelEfforts: efforts,
}

/** 验证部分字段时只借用默认值校验，不把默认值写入未修改的字段。 */
export function parseAccountPreferencePatch(raw: unknown): Parsed<AccountPreferencePatch> {
  if (!record(raw) || !Object.keys(raw).length) return invalid
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) return invalid
    if (Object.hasOwn(DEFAULT_UI_PREFERENCES, key)) {
      const result = parseUiPreferences({ ...DEFAULT_UI_PREFERENCES, [key]: value })
      if (!result.ok) return result
    } else if (Object.hasOwn(DEFAULT_PERSONALIZATION, key)) {
      const result = parsePersonalization({ ...DEFAULT_PERSONALIZATION, [key]: value })
      if (!result.ok) return result
    } else if (!Object.hasOwn(valid, key) || !valid[key as keyof typeof valid](value)) {
      return invalid
    }
  }
  return { ok: true, value: raw }
}

/** 界面显示值始终完整；其他设置只返回账号中已保存的字段。 */
export function accountPreferencesEntry(
  raw: AccountPreferencePatch,
  updatedAt: number,
  desktopImported: boolean,
): UiPreferencesEntry {
  const { theme, fontScale, followUpMode, hideChatCredits, ...settings } = {
    ...DEFAULT_UI_PREFERENCES,
    ...raw,
  }
  return {
    preferences: { theme, fontScale, followUpMode, hideChatCredits },
    settings,
    updatedAt,
    desktopImported,
  }
}

export function parseAccountPreferencesEntry(raw: unknown): Parsed<UiPreferencesEntry> {
  if (!record(raw)) return invalid
  const { settings, updatedAt, desktopImported } = raw
  const parsed = parseUiPreferences(raw.preferences)
  if (!parsed.ok || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0)
    return invalid
  if (desktopImported !== undefined && typeof desktopImported !== 'boolean') return invalid
  const value: UiPreferencesEntry = { preferences: parsed.value, updatedAt }
  if (settings !== undefined) {
    if (
      !record(settings) ||
      Object.keys(settings).some((key) => Object.hasOwn(DEFAULT_UI_PREFERENCES, key))
    )
      return invalid
    if (Object.keys(settings).length && !parseAccountPreferencePatch(settings).ok) return invalid
    value.settings = settings
  }
  const version = raw.petVersion
  if (version !== undefined) {
    if (!value.settings?.petId) return invalid
    if (
      version !== null &&
      (typeof version !== 'number' || !Number.isFinite(version) || version <= 0)
    )
      return invalid
    value.petVersion = version
  }
  if (desktopImported !== undefined) value.desktopImported = desktopImported
  return { ok: true, value }
}
