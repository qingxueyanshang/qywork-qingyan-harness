/** 账号设置只传递选项和型号引用。设备配置中的凭证、授权和型号规格均留在执行端。 */
import {
  type AccountSettings,
  COMPACT_TIERS,
  type DeviceFeatures,
  type EffortLevel,
  idleCompactionMinTokensOf,
  isCompactPercent,
  isEffortLevel,
  isIdleCompactionMinTokens,
  isMediaKind,
  MEDIA_OUTPUTS,
  type MediaOutput,
  mediaKindOutput,
} from '@qywork/core'
import type { ModelRef, RedactedConfig, RedactedModel, RedactedProvider } from '../../settings.ts'

const COMPACT_FIELDS = {
  large: 'compactLarge',
  medium: 'compactMedium',
  small: 'compactSmall',
} as const
const MODEL_FIELDS = {
  chat: 'activeModel',
  image: 'imageModel',
  video: 'videoModel',
  audio: 'audioModel',
} as const
const OUTPUTS = ['chat', ...MEDIA_OUTPUTS] as const

/** mediaExport 只控制成片导出，不限制画布与媒体生成。 */
function switches(features: DeviceFeatures) {
  return [
    ['idleCompaction', true],
    ['mediaEnabled', true],
    ['browserEnabled', features.browser],
    ['desktopEnabled', features.desktop],
    ['desktopForeground', features.desktop],
    ['officeEnabled', features.office || features.mobileOffice],
  ] as const
}

function options(config: RedactedConfig, features: DeviceFeatures): AccountSettings {
  const settings: AccountSettings = {
    autoCheck: config.updates?.autoCheck !== false,
    autoDownload: config.updates?.autoDownload !== false,
  }
  for (const [key, supported] of switches(features)) {
    if (supported) settings[key] = config[key] !== false
  }
  const mode = config.mode ?? 'auto'
  if (features.fullAccess && (mode === 'auto' || mode === 'full')) settings.mode = mode
  for (const tier of COMPACT_TIERS) {
    const value = config.compactPercent?.[tier.key] ?? tier.default
    if (isCompactPercent(tier, value)) settings[COMPACT_FIELDS[tier.key]] = value
  }
  const tokens = idleCompactionMinTokensOf(config.idleCompactionMinTokens)
  if (isIdleCompactionMinTokens(tokens)) settings.idleCompactionMinTokens = tokens
  return settings
}

type Output = 'chat' | MediaOutput

function selected(config: RedactedConfig, output: Output) {
  return output === 'chat' ? config.active : config.mediaDefaults?.[output]
}

function sameModel(a?: ModelRef | null, b?: ModelRef | null): boolean {
  return a?.provider === b?.provider && a?.model === b?.model
}

function validName(value: string): boolean {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

function available(config: RedactedConfig, output: Output, ref: ModelRef): boolean {
  const { provider, model } = ref
  if (!validName(provider) || !validName(model) || !Object.hasOwn(config.providers, provider))
    return false
  const owner = config.providers[provider]!
  if (output === 'chat') return Object.hasOwn(owner.models, model) && !owner.models[model]!.delisted
  if (!owner.media || !Object.hasOwn(owner.media, model)) return false
  const entry = owner.media[model]!
  return !entry.delisted && isMediaKind(entry.kind) && mediaKindOutput(entry.kind) === output
}

/** 端点校准只能缩小目录声明的范围。缺少两份清单时可导出已选值，但不能据此写入新档位。 */
function supportsEffort(
  config: RedactedConfig,
  owner: RedactedProvider,
  id: string,
  model: RedactedModel,
  level: EffortLevel,
): boolean | undefined {
  const transport = model.transport
  if (transport?.effort === false) return false
  const kind = model.kind ?? owner.kind
  const spec = config.catalog?.[`${id}|${kind}`]
  const thinking = spec?.thinking ?? transport?.thinking
  if (
    thinking !== undefined &&
    kind !== 'anthropic_messages' &&
    thinking !== 'reasoning_effort' &&
    !(kind === 'openai_chat_completions' && thinking === 'deepseek_thinking')
  )
    return false
  const calibrated = transport?.effortLevels
  if (calibrated && !calibrated.includes(level)) return false
  const declared = spec?.effortLevels
  if (declared !== undefined) return Array.isArray(declared) && declared.includes(level)
  return calibrated ? true : undefined
}

function readSettings(
  config: RedactedConfig,
  features: DeviceFeatures,
  previous?: RedactedConfig,
): AccountSettings {
  const settings = options(config, features)
  if (previous) {
    const before = options(previous, features)
    for (const key of Object.keys(settings) as (keyof AccountSettings)[]) {
      if (settings[key] === before[key]) delete settings[key]
    }
  }

  // 只有型号仍在本机可选时，取消默认才表示用户清除了选择。删除接口或下架不影响其他设备。
  for (const output of OUTPUTS) {
    const ref = selected(config, output)
    const before = previous && selected(previous, output)
    const target = ref ?? before
    if (!target || sameModel(ref, before) || !available(config, output, target)) continue
    settings[MODEL_FIELDS[output]] = ref ? { provider: ref.provider, model: ref.model } : null
  }

  for (const [provider, owner] of Object.entries(config.providers)) {
    if (!validName(provider)) continue
    for (const [id, model] of Object.entries(owner.models)) {
      const before = previous?.providers[provider]?.models?.[id]?.effort
      if (model.delisted || model.effort === before || !validName(id)) continue
      const level = model.effort ?? before
      if (!isEffortLevel(level) || supportsEffort(config, owner, id, model, level) === false)
        continue
      settings.modelEfforts ??= {}
      settings.modelEfforts[JSON.stringify([provider, id])] = model.effort ?? null
    }
  }
  return settings
}

export function configSettings(config: RedactedConfig, features: DeviceFeatures): AccountSettings {
  return readSettings(config, features)
}

export function configChanges(
  previous: RedactedConfig,
  next: RedactedConfig,
  features: DeviceFeatures,
): AccountSettings {
  return readSettings(next, features, previous)
}

/** 只遍历本端已有型号；账号中的键不能创建接口、添加型号或改变型号规格。 */
function withEfforts(config: RedactedConfig, efforts: AccountSettings['modelEfforts']) {
  let providers = config.providers
  if (!efforts) return providers
  for (const [provider, owner] of Object.entries(config.providers)) {
    let models = owner.models
    for (const [id, model] of Object.entries(owner.models)) {
      const level = efforts[JSON.stringify([provider, id])]
      if (model.delisted || level === undefined || level === (model.effort ?? null)) continue
      const target = level ?? model.effort
      if (!isEffortLevel(target)) continue
      const supported = supportsEffort(config, owner, id, model, target)
      if (supported === false || (level !== null && !supported)) continue
      const entry = { ...model }
      if (level === null) delete entry.effort
      else entry.effort = target
      if (models === owner.models) models = { ...models }
      models[id] = entry
    }
    if (models === owner.models) continue
    if (providers === config.providers) providers = { ...providers }
    providers[provider] = { ...owner, models }
  }
  return providers
}

/** 只修改本端可用且取值不同的配置项。mode 是新会话默认值，不涉及已有会话的授权。 */
export function withAccountSettings(
  config: RedactedConfig,
  settings: AccountSettings,
  features: DeviceFeatures,
): RedactedConfig {
  let result: RedactedConfig | undefined
  function edit() {
    result ??= { ...config }
    return result
  }
  const current = options(config, features)
  for (const key of ['autoCheck', 'autoDownload'] as const) {
    const value = settings[key]
    if (typeof value !== 'boolean' || value === current[key]) continue
    const next = edit()
    next.updates = { autoCheck: true, autoDownload: true, ...next.updates, [key]: value }
  }
  for (const [key, supported] of switches(features)) {
    const value = settings[key]
    if (supported && typeof value === 'boolean' && value !== current[key]) edit()[key] = value
  }
  const { mode, idleCompactionMinTokens: tokens } = settings
  if (features.fullAccess && (mode === 'auto' || mode === 'full') && mode !== current.mode)
    edit().mode = mode
  if (isIdleCompactionMinTokens(tokens) && tokens !== current.idleCompactionMinTokens)
    edit().idleCompactionMinTokens = tokens
  for (const tier of COMPACT_TIERS) {
    const key = COMPACT_FIELDS[tier.key]
    const value = settings[key]
    if (!isCompactPercent(tier, value) || value === current[key]) continue
    const next = edit()
    next.compactPercent = { ...next.compactPercent, [tier.key]: value }
  }

  for (const output of OUTPUTS) {
    const ref = settings[MODEL_FIELDS[output]]
    if (ref === undefined) continue
    const before = selected(config, output)
    const target = ref ?? before
    if (!target || sameModel(ref, before) || !available(config, output, target)) continue
    const next = edit()
    const choice = ref && { provider: ref.provider, model: ref.model }
    if (output === 'chat') {
      if (choice) next.active = choice
      else delete next.active
    } else {
      const defaults = { ...next.mediaDefaults }
      if (choice) defaults[output] = choice
      else delete defaults[output]
      if (Object.keys(defaults).length) next.mediaDefaults = defaults
      else delete next.mediaDefaults
    }
  }
  const providers = withEfforts(config, settings.modelEfforts)
  if (providers !== config.providers) edit().providers = providers
  return result ?? config
}
