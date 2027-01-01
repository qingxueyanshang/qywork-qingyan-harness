/** 覆盖 preferences/config.ts：配置白名单、设备能力、增量变更和型号选择。 */
import { expect, test } from 'bun:test'
import { deviceFeatures, parseAccountPreferencePatch } from '@qywork/core'
import type { RedactedConfig } from '../../settings.ts'
import { configChanges, configSettings, withAccountSettings } from './config.ts'

const computer = deviceFeatures('win32')
const phone = deviceFeatures('android')
const empty: RedactedConfig = { providers: {} }
const ref = (model: string, provider = 'main') => ({ provider, model })
const key = (model: string, provider = 'main') => JSON.stringify([provider, model])

function configured(): RedactedConfig {
  const local = {
    remote: true,
    officePython: '/local/python',
    sandboxNetwork: 'deny',
    additionalDirectories: ['/private'],
    envAllowList: ['PRIVATE_VARIABLE'],
    deviceControl: true,
    password: 'not-for-sync',
  }
  const owner = {
    kind: 'openai_responses',
    baseUrl: 'https://api.example.com',
    headers: { Authorization: 'private-header' },
    apiKey: 'private-key',
    hasApiKey: true,
  }
  const active = { ...ref('chat'), token: 'private-token' }
  return {
    ...local,
    updates: { autoCheck: false, autoDownload: true },
    compactPercent: { large: 35, medium: 50, small: 65 },
    idleCompaction: false,
    idleCompactionMinTokens: 300_000,
    mode: 'full',
    desktopEnabled: false,
    desktopForeground: false,
    browserEnabled: false,
    officeEnabled: false,
    mediaEnabled: false,
    active,
    mediaDefaults: { image: ref('still'), video: ref('motion'), audio: ref('sound') },
    catalog: { 'chat|openai_responses': { effortLevels: ['low', 'high'], contextWindow: 500_000 } },
    providers: {
      main: {
        ...owner,
        models: {
          chat: { effort: 'low', maxOutputTokens: 1024, transport: { effort: true } },
          other: { transport: { effortLevels: ['medium', 'high'] } },
          unavailable: { delisted: true, effort: 'medium' },
        },
        media: {
          still: { kind: 'openai_images' },
          motion: { kind: 'openai_videos' },
          sound: { kind: 'openai_speech' },
          retired: { kind: 'openai_images', delisted: true },
        },
      },
      'alt/one': {
        ...owner,
        kind: 'anthropic_messages',
        models: { 'path/"id"': { effort: 'max' }, chat: {} },
      },
    },
  }
}

test('首次导入只包含有效设置、默认引用和已选档位，不复制接口或授权内容', () => {
  const settings = configSettings(configured(), computer)
  expect(settings).toEqual({
    autoCheck: false,
    autoDownload: true,
    compactLarge: 35,
    compactMedium: 50,
    compactSmall: 65,
    idleCompaction: false,
    idleCompactionMinTokens: 300_000,
    mode: 'full',
    desktopEnabled: false,
    desktopForeground: false,
    browserEnabled: false,
    officeEnabled: false,
    mediaEnabled: false,
    activeModel: ref('chat'),
    imageModel: ref('still'),
    videoModel: ref('motion'),
    audioModel: ref('sound'),
    modelEfforts: { [key('chat')]: 'low', [key('path/"id"', 'alt/one')]: 'max' },
  })
  expect(parseAccountPreferencePatch(settings).ok).toBe(true)
})

test('未配置时按界面缺省值导入，手机不上传受限设置或空型号', () => {
  expect(configSettings(empty, phone)).toEqual({
    autoCheck: true,
    autoDownload: true,
    compactLarge: 45,
    compactMedium: 80,
    compactSmall: 80,
    idleCompaction: true,
    idleCompactionMinTokens: 200_000,
    mediaEnabled: true,
    officeEnabled: true,
  })
  expect(configSettings(empty, computer)).toEqual({
    ...configSettings(empty, phone),
    mode: 'auto',
    desktopEnabled: true,
    desktopForeground: true,
    browserEnabled: true,
    officeEnabled: true,
  })
  const defaults = { ...empty, mode: 'auto', compactPercent: { large: 45 } } as const
  expect(configChanges(empty, defaults, computer)).toEqual({})
  const limited = { ...empty, desktopForeground: false, mode: 'full' } as const
  expect(configChanges(empty, limited, phone)).toEqual({})
})

test('增量按单项比较，型号引用按值比较，其他接口资料不参与同步', () => {
  const before = configured()
  const after = structuredClone(before)
  after.updates!.autoDownload = false
  delete after.compactPercent!.large
  after.providers.main!.apiKey = 'another-key'
  after.providers.main!.models.chat!.effort = 'high'
  delete after.providers['alt/one']!.models['path/"id"']!.effort
  const patch = configChanges(before, after, computer)
  expect(patch).toEqual({
    autoDownload: false,
    compactLarge: 45,
    modelEfforts: { [key('chat')]: 'high', [key('path/"id"', 'alt/one')]: null },
  })
  expect(parseAccountPreferencePatch(patch).ok).toBe(true)
})

test('仅明确取消默认时发送 null，设备缺少型号、移除接口或型号下架均不清除账号选择', () => {
  const before = configured()
  const after = structuredClone(before)
  delete after.active
  delete after.mediaDefaults!.video
  expect(configChanges(before, after, computer)).toEqual({ activeModel: null, videoModel: null })
  delete after.providers.main!.models.chat
  after.providers.main!.media!.motion!.delisted = true
  expect(configChanges(before, after, computer)).toEqual({})
  expect(configChanges(before, { ...before, providers: {} }, computer)).toEqual({})
  delete after.providers.main
  delete after.mediaDefaults
  expect(configChanges(before, after, computer)).toEqual({})
})

test('回填全部选项后再次应用保持同一对象，显式默认值不产生多余写入', () => {
  const settings = configSettings(configured(), computer)
  const changed = withAccountSettings(empty, settings, computer)
  expect(changed).toEqual({
    providers: {},
    updates: { autoCheck: false, autoDownload: true },
    compactPercent: { large: 35, medium: 50, small: 65 },
    idleCompaction: false,
    idleCompactionMinTokens: 300_000,
    mode: 'full',
    browserEnabled: false,
    desktopEnabled: false,
    desktopForeground: false,
    officeEnabled: false,
    mediaEnabled: false,
  })
  expect(withAccountSettings(changed, settings, computer)).toBe(changed)
  expect(withAccountSettings(empty, configSettings(empty, computer), computer)).toBe(empty)
  const config = configured()
  expect(withAccountSettings(config, configSettings(config, computer), computer)).toBe(config)
})

test('本端没有相应能力时忽略开关和新会话默认权限，保留受限设备的实际配置', () => {
  const settings = {
    browserEnabled: true,
    desktopEnabled: true,
    desktopForeground: true,
    officeEnabled: true,
    mode: 'full',
  } as const
  const restricted: RedactedConfig = { ...configured(), mode: 'auto' }
  const limited = { ...phone, mobileOffice: false }
  expect(withAccountSettings(restricted, settings, limited)).toBe(restricted)
  const browserOnly = { ...limited, browser: true }
  expect(withAccountSettings(restricted, settings, browserOnly)).toEqual({
    ...restricted,
    browserEnabled: true,
  })
  const account = { ...settings, mediaEnabled: true, autoDownload: false, compactMedium: 75 }
  const mobile = withAccountSettings(restricted, account, phone)
  expect(mobile).toEqual({
    ...restricted,
    updates: { autoCheck: false, autoDownload: false },
    compactPercent: { large: 35, medium: 75, small: 65 },
    officeEnabled: true,
    mediaEnabled: true,
  })
  expect(configChanges(restricted, mobile, phone)).toEqual({
    autoDownload: false,
    compactMedium: 75,
    officeEnabled: true,
    mediaEnabled: true,
  })
})

test('默认型号必须匹配接口、型号和输出类别，缺失或下架时不替换、不删除现有选择', () => {
  const config = configured()
  const unavailable = {
    activeModel: ref('chat', 'absent'),
    imageModel: ref('retired'),
    videoModel: ref('still'),
    audioModel: ref('missing'),
    modelEfforts: { [key('chat', 'absent')]: 'high', [key('unavailable')]: null },
  }
  expect(withAccountSettings(config, unavailable, computer)).toBe(config)
  expect(withAccountSettings(config, { activeModel: ref('unavailable') }, computer)).toBe(config)
  expect(withAccountSettings(config, { activeModel: ref('constructor') }, computer)).toBe(config)
  expect(withAccountSettings(empty, unavailable, computer)).toBe(empty)
  const applied = withAccountSettings(config, configSettings(empty, computer), computer)
  expect(applied.active).toBe(config.active)
  expect(applied.mediaDefaults).toBe(config.mediaDefaults)
  expect(applied.providers).toBe(config.providers)
})

test('同名型号按接口分别匹配，修改或删除档位不会切换默认型号，也不更改其他规格', () => {
  const config = configured()
  const before = structuredClone(config)
  const modelEfforts = {
    [key('chat')]: 'high',
    [key('other')]: 'medium',
    [key('path/"id"', 'alt/one')]: null,
    [key('chat', 'alt/one')]: 'high',
  }
  const changed = withAccountSettings(config, { modelEfforts }, phone)
  const expected = structuredClone(config)
  expected.providers.main!.models.chat!.effort = 'high'
  expected.providers.main!.models.other!.effort = 'medium'
  delete expected.providers['alt/one']!.models['path/"id"']!.effort
  expect(changed).toEqual(expected)
  expect(config).toEqual(before)
  expect(changed.active).toBe(config.active)
  expect(changed.mediaDefaults).toBe(config.mediaDefaults)
  expect(changed.providers.main!.media).toBe(config.providers.main!.media)
  expect(changed.catalog).toBe(config.catalog)
  expect(withAccountSettings(changed, { modelEfforts }, phone)).toBe(changed)
})

test('取消和重新设置各类别默认型号可双向同步，引用只保留接口名与型号', () => {
  const config = configured()
  const cleared = { activeModel: null, imageModel: null, videoModel: null, audioModel: null }
  const unset = withAccountSettings(config, cleared, phone)
  expect(Object.hasOwn(unset, 'active')).toBe(false)
  expect(Object.hasOwn(unset, 'mediaDefaults')).toBe(false)
  expect(configChanges(config, unset, phone)).toEqual(cleared)
  expect(withAccountSettings(unset, cleared, computer)).toBe(unset)
  const choices = {
    activeModel: ref('chat', 'alt/one'),
    imageModel: ref('still'),
    videoModel: ref('motion'),
    audioModel: ref('sound'),
  }
  const incoming = {
    ...choices,
    activeModel: { ...choices.activeModel, headers: { Authorization: 'ignore' } },
    imageModel: { ...choices.imageModel, baseUrl: 'https://api.example.com' },
  }
  const restored = withAccountSettings(unset, incoming, computer)
  expect(restored).toEqual({ ...config, active: choices.activeModel })
  expect(restored.providers).toBe(config.providers)
  expect(configChanges(unset, restored, computer)).toEqual(choices)
  const partial = withAccountSettings(restored, { audioModel: null }, computer)
  expect(partial.mediaDefaults).toEqual({ image: ref('still'), video: ref('motion') })
})

test('按型号协议和端点校准的交集回填，不能以合法档位名或允许透传代替支持清单', () => {
  const config = configured()
  const main = config.providers.main!
  main.models.chat!.transport = { effortLevels: ['low', 'medium'] }
  const alternate = config.providers['alt/one']!
  alternate.models.chat = { kind: 'openai_responses', transport: { effortLevels: ['high'] } }
  alternate.models.unknown = { transport: { effort: true } }
  alternate.models.disabled = { transport: { effort: false, effortLevels: ['high'] } }
  const unsupported = {
    [key('chat')]: 'medium',
    [key('chat', 'alt/one')]: 'low',
    [key('unknown', 'alt/one')]: 'low',
    [key('disabled', 'alt/one')]: 'high',
    [key('other')]: 'invalid',
    [key('path/"id"', 'alt/one')]: 'high',
    'not-a-pair': null,
  }
  expect(withAccountSettings(config, { modelEfforts: unsupported }, computer)).toBe(config)
  const patch = { [key('chat')]: 'high', [key('chat', 'alt/one')]: 'high' }
  const changed = withAccountSettings(config, { modelEfforts: patch }, computer)
  expect(changed.providers.main).toBe(main)
  expect(configChanges(config, changed, computer)).toEqual({
    modelEfforts: { [key('chat', 'alt/one')]: 'high' },
  })
})

test('协议不支持传递档位或端点已禁用时，保留本端配置且不导出失效档位', () => {
  const config = configured()
  config.catalog!['chat|openai_responses']!.thinking = 'none'
  config.providers.main!.models.other = { effort: 'high', transport: { effort: false } }
  const patch = { modelEfforts: { [key('chat')]: 'high', [key('other')]: null } }
  expect(withAccountSettings(config, patch, computer)).toBe(config)
  expect(configSettings(config, computer).modelEfforts).toEqual({
    [key('path/"id"', 'alt/one')]: 'max',
  })
})

test('修改更新、压缩和模块开关时不写入其他设置或本机授权，保留配置中的其他字段', () => {
  const config = configured()
  const other = {
    remote: false,
    envAllowList: [],
    additionalDirectories: [],
    deviceControl: false,
    password: 'ignore',
    providers: {},
    catalog: {},
    petVisible: true,
    compactLarge: 37,
    compactMedium: 85,
    compactSmall: 50,
    idleCompactionMinTokens: 123_456,
  }
  expect(withAccountSettings(config, other, computer)).toBe(config)
  const patch = {
    autoCheck: true,
    autoDownload: false,
    idleCompaction: true,
    idleCompactionMinTokens: 800_000,
    compactSmall: 60,
    browserEnabled: true,
    desktopEnabled: true,
    desktopForeground: true,
    officeEnabled: true,
    mode: 'auto',
  } as const
  const changed = withAccountSettings(config, { ...other, ...patch }, computer)
  expect(changed).toEqual({
    ...config,
    updates: { autoCheck: true, autoDownload: false },
    idleCompaction: true,
    idleCompactionMinTokens: 800_000,
    compactPercent: { large: 35, medium: 50, small: 60 },
    browserEnabled: true,
    desktopEnabled: true,
    desktopForeground: true,
    officeEnabled: true,
    mode: 'auto',
  })
  expect(configChanges(config, changed, computer)).toEqual(patch)
  expect(withAccountSettings(changed, patch, computer)).toBe(changed)
})
