import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAdapter, CLOUD_MAX_REQUEST_BYTES, priceAt } from '@qywork/ai'
import type { CloudModelSpec } from '@qywork/core'
import {
  catalogKey,
  collectSecrets,
  configNotices,
  diagnoseConfig,
  diagnoseRunnable,
  listMediaModels,
  loadConfig,
  profileOf,
  type QyConfig,
  resolveMediaModel,
  resolveModel,
  saveConfig,
  type UnitModelPrice,
} from './config.ts'

function cfg(over: Partial<QyConfig> = {}): QyConfig {
  return {
    active: { provider: 'ds', model: 'deepseek-v4-flash' },
    providers: {
      ds: {
        kind: 'openai_chat_completions',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-deepseek-configured',
        models: { 'deepseek-v4-flash': {} },
      },
    },
    ...over,
  }
}

/**
 * 原始失败形状：会话所用的云端型号下架后，请求照常发出，云端以「模型不可用：qy-…」拒绝，用户无从判断是哪一个模型；
 * 裸模型名配置在两个非默认接口下时，报错写的是「没有名为 <默认接口> 的接口」，而该接口存在。
 */
describe('一次对话请求的接口画像', () => {
  const cloud = (): QyConfig =>
    cfg({
      providers: {
        ...cfg().providers,
        qywork: {
          kind: 'anthropic_messages',
          apiKey: 'qyd_x',
          models: {
            'qy-b041c7d2e5f60918': { displayName: 'Claude Opus 5.5', delisted: true },
            'qy-e0786e2614754b92': { displayName: 'Claude Opus 5.5' },
          },
        },
      },
    })

  test('已下架的型号以 model_not_found 拒绝并按名称提及；未下架的型号照常返回画像', () => {
    let thrown: unknown
    try {
      profileOf(cloud(), { provider: 'qywork', model: 'qy-b041c7d2e5f60918' })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toMatchObject({ code: 'model_not_found' })
    expect(String((thrown as Error).message)).toBe('「Claude Opus 5.5」已下架，请换用其他模型')
    expect(profileOf(cloud(), { provider: 'qywork', model: 'qy-e0786e2614754b92' })).toMatchObject({
      kind: 'anthropic_messages',
      apiKey: 'qyd_x',
      model: 'qy-e0786e2614754b92',
    })
  })

  test('仅自营云端的 Anthropic Messages 型号带原生延迟工具加载标记', () => {
    const config = cfg({
      providers: {
        qywork: {
          kind: 'anthropic_messages',
          apiKey: 'qyd_x',
          models: {
            'qy-claude': {
              kind: 'anthropic_messages',
              group: { id: 'value', name: '自营分组' },
            },
            'qy-gpt': { kind: 'openai_responses', group: { id: 'value', name: '自营分组' } },
            'qy-claude-3': {
              kind: 'anthropic_messages',
              group: { id: 'performance', name: '三方分组' },
            },
          },
        },
        自接: {
          kind: 'anthropic_messages',
          apiKey: 'sk-x',
          models: { 'claude-opus-5-6': {} },
        },
      },
    })
    expect(profileOf(config, { provider: 'qywork', model: 'qy-claude' }).nativeToolDeferral).toBe(
      true,
    )
    expect(
      profileOf(config, { provider: 'qywork', model: 'qy-gpt' }).nativeToolDeferral,
    ).toBeUndefined()
    expect(
      profileOf(config, { provider: 'qywork', model: 'qy-claude-3' }).nativeToolDeferral,
    ).toBeUndefined()
    expect(
      profileOf(config, { provider: '自接', model: 'claude-opus-5-6' }).nativeToolDeferral,
    ).toBeUndefined()
  })

  test('同名、同地址的接口只按实际选中的接口标识决定网关上限，不按默认接口或型号判断', () => {
    const model = 'gpt-6.3-astra'
    const entry = {
      kind: 'openai_responses' as const,
      baseUrl: 'http://127.0.0.1/v1',
      models: { [model]: {} },
    }
    const config = cfg({
      providers: { qywork: entry, 自接: entry },
      active: { provider: '自接', model },
    })
    expect(profileOf(config, { provider: 'qywork', model }).maxRequestBytes).toBe(
      CLOUD_MAX_REQUEST_BYTES,
    )
    expect(profileOf(config, model).maxRequestBytes).toBeUndefined()
    config.active = { provider: 'qywork', model }
    expect(profileOf(config).maxRequestBytes).toBe(CLOUD_MAX_REQUEST_BYTES)
    expect(profileOf(config, { provider: '自接', model }).maxRequestBytes).toBeUndefined()
  })

  test('无法解析时写明原因：接口不存在、模型配置在多个接口下', () => {
    expect(() => profileOf(cfg(), { provider: '甲', model: 'm' })).toThrow(
      '配置中没有名为「甲」的接口',
    )
    const ds = cfg().providers.ds!
    const twice = cfg({
      providers: {
        ds,
        甲: { ...ds, models: { shared: {} } },
        乙: { ...ds, models: { shared: {} } },
      },
    })
    expect(() => profileOf(twice, 'shared')).toThrow('模型 shared 同时配置在多个接口下（甲、乙）')
  })
})

/** 原始失败形状：手工编辑留下一处语法错误后，读取得到默认配置，下一次保存以默认配置覆盖原文件。 */
test('配置文件无法解析或无法读取时抛出并写明路径；文件不存在时为默认配置', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qy-config-broken-'))
  const previousHome = process.env.QYWORK_HOME
  const file = join(home, 'config.json')
  try {
    process.env.QYWORK_HOME = home
    expect((await loadConfig()).providers).toEqual({})

    await writeFile(file, '{ "providers": x }', 'utf8')
    await expect(loadConfig()).rejects.toThrow(`配置文件无法解析`)
    await expect(loadConfig()).rejects.toThrow(file)

    // `providers` 不是对象时同样停止，不清空模型配置后继续。
    await writeFile(file, '{ "profiles": {}, "providers": [] }', 'utf8')
    await expect(loadConfig()).rejects.toThrow('providers 必须是对象')

    // 不是「文件不存在」的读取失败（此处为同名目录）同样停止。
    await rm(file)
    await mkdir(file)
    await expect(loadConfig()).rejects.toThrow('无法读取配置文件')
  } finally {
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('保存的默认权限原样读取，非法权限值不能通过校验', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qy-default-permission-save-'))
  const previousHome = process.env.QYWORK_HOME
  try {
    process.env.QYWORK_HOME = home
    const selected = cfg({ mode: 'full' })
    await saveConfig(selected)
    expect(await loadConfig()).toEqual(selected)
    expect(diagnoseConfig(cfg({ mode: 'invalid' as never }))).toContain(
      '新对话默认权限必须是 auto 或 full',
    )
  } finally {
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('生成型号只能保存对应型号或云端规格，协议须为有效值', () => {
  const bad = (spec: unknown, kind = 'openai_videos') =>
    diagnoseConfig(
      cfg({
        providers: {
          ds: {
            kind: 'openai_chat_completions',
            models: { 'deepseek-v4-flash': {} },
            media: { v: { kind, ...(spec === undefined ? {} : { spec }) } as never },
          },
        },
      }),
    )
  // 渠道规格不保存在电脑端的配置中。
  const channel = { channel: 'example', seconds: [5], ratios: ['16:9'], resolutions: ['720p'] }
  expect(bad(channel)[0]).toContain('只能保存对应型号（base）')
  expect(bad(channel, 'openai_images')[0]).toContain('只能保存对应型号（base）')
  expect(bad(undefined, 'example_videos')[0]).toContain('生成协议 "example_videos" 不是有效值')
  expect(bad(undefined)).toEqual([])

  // 对应型号：任一协议均可保存，必须是同类别的生成目录 id，且不能混入其他字段。
  expect(bad({ base: 'gpt-image-2.5-sunburst' }, 'openai_images')).toEqual([])
  expect(bad({ base: 'gemini-3-pro-image' }, 'openai_images')).toEqual([])
  expect(bad({ base: 'gpt-image-2.5-sunburst' }, 'openai_videos')[0]).toContain(
    'base 必须是生成目录中与该型号同类别的型号',
  )
  expect(bad({ base: 'not-in-catalog' }, 'openai_images')[0]).toContain('base 必须是')
  expect(bad({ ...channel, base: 'doubao-seedance-2-5-260628' })[0]).toContain(
    '对应型号只能包含 base',
  )
})

test('已落盘的旧参数模式不能覆盖模型库的协议策略', async () => {
  const model = 'mimo-v2.6-pro'
  const config = cfg({
    active: { provider: 'mimo', model },
    providers: {
      mimo: { kind: 'openai_chat_completions', apiKey: 'test', models: { [model]: {} } },
    },
  })
  const home = await mkdtemp(join(tmpdir(), 'qy-tool-schema-'))
  const previousHome = process.env.QYWORK_HOME
  try {
    process.env.QYWORK_HOME = home
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({
        ...config,
        catalog: {
          [catalogKey(model, 'openai_chat_completions')]: { chatToolSchema: 'openai_strict' },
        },
      }),
    )
    const loaded = await loadConfig()
    const target = resolveModel(loaded)!
    expect(buildAdapter({ ...target, apiKey: target.apiKey! }).spec.chatToolSchema).toBe('native')
    expect(diagnoseConfig(loaded)).toEqual([])
  } finally {
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

/**
 * 「接口 → 模型」两层结构下的解析。
 *
 * 本组测试覆盖单层结构无法实现的三项行为：
 * 能力按模型分别存储、同名模型时当前接口优先、凭证只保存一份。
 */
describe('模型解析', () => {
  const two = cfg({
    providers: {
      ds: {
        kind: 'openai_chat_completions',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds',
        models: {
          'deepseek-v4-flash': { effort: 'high' },
          'deepseek-v4-pro': {},
        },
      },
      mirror: {
        kind: 'openai_chat_completions',
        baseUrl: 'https://mirror.example/v1',
        apiKey: 'sk-mirror',
        models: { 'deepseek-v4-flash': {} },
      },
    },
  })

  /**
   * 原始失败形状：模型网关在同一个地址上按 Anthropic Messages 提供 Claude、按 Responses 提供 GPT，
   * 而一个接口只有一种协议，另一家的型号只能经网关转换协议。
   */
  test('模型带协议时按模型的协议解析与查询模型库，未带时取接口的协议', () => {
    const mixed = cfg({
      providers: {
        gateway: {
          kind: 'openai_responses',
          baseUrl: 'https://api.example.com',
          apiKey: 'qyd_x',
          models: { 'claude-sonnet-5-5': { kind: 'anthropic_messages' }, 'gpt-5': {} },
        },
      },
    })
    mixed.catalog = { 'claude-sonnet-5-5|anthropic_messages': { contextWindow: 123_456 } }
    const claude = resolveModel(mixed, { provider: 'gateway', model: 'claude-sonnet-5-5' })!
    expect(claude.kind).toBe('anthropic_messages')
    expect(claude.spec).toEqual({ contextWindow: 123_456 })
    expect(buildAdapter({ ...claude, apiKey: 'qyd_x' }).kind).toBe('anthropic_messages')
    expect(resolveModel(mixed, { provider: 'gateway', model: 'gpt-5' })!.kind).toBe(
      'openai_responses',
    )
  })

  test('模型的协议不在词表中时配置诊断报告该模型', () => {
    const bad = cfg({
      providers: {
        g: { kind: 'openai_responses', apiKey: 'k', models: { m: { kind: 'gemini' as never } } },
      },
    })
    expect(diagnoseConfig(bad).join('\n')).toContain('g / m 的协议 "gemini" 不是有效值')
  })

  test('接口价格只合成进该接口的覆盖对象，同名同协议的其他接口不受影响', () => {
    const priced = structuredClone(two)
    priced.catalog = { 'deepseek-v4-flash|openai_chat_completions': { contextWindow: 500_000 } }
    priced.providers.mirror!.models['deepseek-v4-flash'] = {
      price: { input: 1.04, output: 4.16, cacheRead: 0.02, cacheWrite: 1.04, currency: 'CNY' },
    }
    expect(resolveModel(priced, { provider: 'mirror', model: 'deepseek-v4-flash' })?.spec).toEqual({
      contextWindow: 500_000,
      input: 1.04,
      output: 4.16,
      cacheRead: 0.02,
      cacheWrite: 1.04,
      currency: 'CNY',
    })
    expect(resolveModel(priced, { provider: 'ds', model: 'deepseek-v4-flash' })?.spec).toEqual({
      contextWindow: 500_000,
    })
    expect(diagnoseConfig(priced)).toEqual([])
    priced.providers.mirror!.models['deepseek-v4-flash'] = {
      price: { input: -1, output: 1, cacheRead: 0, cacheWrite: 0, currency: 'CNY' },
    }
    expect(diagnoseConfig(priced)[0]).toContain('price 必须包含非负数')
  })

  test('接口价格的分时段折扣替换模型库中的折扣，计价按该接口的高峰时段', () => {
    const priced = structuredClone(two)
    const offPeak = {
      rate: 0.5,
      peakWindowsUtc: [[12, 14]] as [number, number][],
      peakWeekdaysUtc: [0, 1, 2, 3, 4, 5, 6],
    }
    priced.providers.mirror!.models['deepseek-v4-flash'] = {
      price: {
        input: 1.04,
        output: 4.16,
        cacheRead: 0.02,
        cacheWrite: 0,
        currency: 'CNY',
        offPeak,
      },
    }
    expect(diagnoseConfig(priced)).toEqual([])
    const target = resolveModel(priced, { provider: 'mirror', model: 'deepseek-v4-flash' })!
    const spec = buildAdapter({ ...target, apiKey: target.apiKey! }).spec
    // 2026-10-21 是周三。模型库中 DeepSeek 的高峰含 UTC 02:00、不含 UTC 12:00，该接口相反。
    expect(priceAt(spec, { now: Date.UTC(2026, 9, 21, 12) }).input).toBe(1.04)
    expect(priceAt(spec, { now: Date.UTC(2026, 9, 21, 2) }).input).toBe(0.52)
    ;(priced.providers.mirror!.models['deepseek-v4-flash']!.price as UnitModelPrice).offPeak = {
      ...offPeak,
      rate: 2,
    }
    expect(diagnoseConfig(priced)[0]).toContain('price.offPeak 必须包含')
  })

  test('接口价格的 1 小时档写入价进入计价，缺省时取 5 分钟档的写入价，取值不合法时诊断报告', () => {
    const priced = structuredClone(two)
    const model = priced.providers.mirror!.models
    const price: UnitModelPrice = {
      input: 1.04,
      output: 4.16,
      cacheRead: 0.02,
      cacheWrite: 1.3,
      currency: 'CNY',
    }
    const pricingOf = () => {
      const target = resolveModel(priced, { provider: 'mirror', model: 'deepseek-v4-flash' })!
      return buildAdapter({ ...target, apiKey: target.apiKey! }).spec.pricing
    }
    model['deepseek-v4-flash'] = { price }
    expect(diagnoseConfig(priced)).toEqual([])
    expect(pricingOf().cacheWrite1h).toBe(1.3)
    model['deepseek-v4-flash'] = { price: { ...price, cacheWrite1h: 2.08 } }
    expect(diagnoseConfig(priced)).toEqual([])
    expect(pricingOf().cacheWrite1h).toBe(2.08)
    model['deepseek-v4-flash'] = { price: { ...price, cacheWrite1h: -1 } }
    expect(diagnoseConfig(priced)[0]).toContain('price.cacheWrite1h 必须是非负数')
  })

  test('对应型号必须在模型库中', () => {
    const mapped = cfg({
      catalog: { 'deepseek-v4.1-flash|openai_chat_completions': { base: 'deepseek-flash' } },
    })
    expect(diagnoseConfig(mapped)).toEqual([])
    mapped.catalog!['deepseek-v4.1-flash|openai_chat_completions']!.base = 'not-in-catalog'
    expect(diagnoseConfig(mapped)[0]).toContain('对应型号 "not-in-catalog" 不在模型库中')
  })

  test('同接口下切换模型，凭证与端点随接口确定', () => {
    const r = resolveModel(two, 'deepseek-v4-pro')
    expect(r?.provider).toBe('ds')
    expect(r?.apiKey).toBe('sk-ds')
    expect(r?.baseUrl).toBe('https://api.deepseek.com/v1')
  })

  /*
   * 思考档位是偏好，按「接口 × 模型」分别存储。未在该项选择过的模型不会沿用
   * 同接口另一个模型选择的档位：沿用会把模型 A 的选择应用到模型 B，且不产生任何提示。
   */
  test('未在该项选择过的思考档位不会应用到其他模型', () => {
    expect(resolveModel(two, 'deepseek-v4-flash')?.effort).toBe('high')
    expect(resolveModel(two, 'deepseek-v4-pro')?.effort).toBeUndefined()
    expect(resolveModel(two, '完全没配过的模型')?.effort).toBeUndefined()
  })

  /*
   * 同一个模型 id 配置在两个接口下（官方接口与第三方接口）是常见配置。使用
   * `Object.values().find()` 时结果取决于对象键的枚举顺序：用户选择 A 时请求可能发往 B，
   * 且重新保存一次后顺序改变，结果随之改变。
   */
  test('两个接口都有该模型时，当前接口优先', () => {
    expect(resolveModel(two, 'deepseek-v4-flash')?.provider).toBe('ds')
    const onMirror = { ...two, active: { provider: 'mirror', model: 'deepseek-v4-flash' } }
    expect(resolveModel(onMirror, 'deepseek-v4-flash')?.provider).toBe('mirror')
  })

  test('当前接口没有该模型时归入声明了该模型的接口', () => {
    const elsewhere = { ...two, active: { provider: 'mirror', model: 'deepseek-v4-flash' } }
    expect(resolveModel(elsewhere, 'deepseek-v4-pro')?.provider).toBe('ds')
  })

  test('裸模型名属于多个接口且均不是当前接口时返回 undefined，不按枚举顺序选择', () => {
    // flash 同时属于 ds 与 mirror，active 指向不含 flash 的第三个接口。
    const third = cfg({
      providers: {
        ds: two.providers.ds!,
        mirror: two.providers.mirror!,
        other: { kind: 'openai_chat_completions', models: { x: {} } },
      },
      active: { provider: 'other', model: 'x' },
    })
    expect(resolveModel(third, 'deepseek-v4-flash')).toBeUndefined()
    // 已明确指定接口的 ModelRef 不受影响，正常解析。
    expect(resolveModel(third, { provider: 'mirror', model: 'deepseek-v4-flash' })?.provider).toBe(
      'mirror',
    )
  })

  /** 传入 ref 表示已指定接口，不再推测：会话记录的接口与模型、生成调用指定的接口与模型按此方式解析。 */
  test('传入 ModelRef 时接口已明确指定，不参与推测', () => {
    const r = resolveModel(two, { provider: 'mirror', model: 'deepseek-v4-pro' })
    expect(r?.provider).toBe('mirror')
    expect(r?.apiKey).toBe('sk-mirror')
  })

  test('接口不存在时返回 undefined，而不是回退到其他接口', () => {
    expect(resolveModel(two, { provider: '不存在', model: 'x' })).toBeUndefined()
  })
})

describe('配置诊断', () => {
  const noKey = () =>
    cfg({
      providers: {
        ds: {
          kind: 'openai_chat_completions',
          baseUrl: 'https://api.deepseek.com/v1',
          models: { 'deepseek-v4-flash': {} },
        },
      },
    })

  test('未配置 key 是运行前置条件，不阻止保存', () => {
    // 阻止运行的是 diagnoseRunnable，并附带配置文件路径与最小示例。
    const [p] = diagnoseRunnable(noKey())
    expect(p).toBeDefined()
    expect(p).toContain('config.json')
    expect(p).toContain('qy init')
    // 只说明未配置不够：用户需要知道应写入何种形状的配置。
    expect(p).toContain('"apiKey"')
    // diagnoseConfig 放行：缺少 key 是配置中间态，阻止保存将使「新增接口 → 新增模型 → 再填写 key」这一流程无法完成。
    expect(diagnoseConfig(noKey())).toEqual([])
  })

  test('已配置 key 时没有问题', () => {
    expect(diagnoseConfig(cfg())).toEqual([])
    expect(diagnoseRunnable(cfg())).toEqual([])
  })

  test('active 指向不存在的接口时列出现有接口', () => {
    const [p] = diagnoseConfig(cfg({ active: { provider: '打错了', model: 'm' } }))
    expect(p).toContain('打错了')
    expect(p).toContain('ds')
  })

  /** 原始失败形状：默认模型只配置在另一个接口下时，新会话把它发往默认接口的地址与 key。 */
  test('默认模型须配置在其接口下', () => {
    const [p] = diagnoseConfig(cfg({ active: { provider: 'ds', model: 'gpt-6-sol' } }))
    expect(p).toContain('默认模型 "ds / gpt-6-sol" 不在该接口的模型中')
  })

  /** 原始失败形状：接口级协议写错时保存返回 200，之后每一轮都以「未知 provider」失败。 */
  test('接口级协议须为有效值；缺少模型表时报告为不合格项，不抛出', () => {
    const ds = cfg().providers.ds!
    expect(
      diagnoseConfig(cfg({ providers: { ds: { ...ds, kind: 'openai' as never } } }))[0],
    ).toContain('接口 ds 的协议 "openai" 不是有效值')
    const missing = { ...ds, models: undefined as never }
    expect(diagnoseConfig(cfg({ providers: { ds: missing } }))).toContain(
      '接口 ds 的 models 必须是对象',
    )
  })

  /** 非布尔值落盘后按真值判定，关闭状态会被读取为开启。 */
  test('两个电脑控制开关只接受布尔值，缺省时放行', () => {
    expect(diagnoseConfig(cfg({ desktopEnabled: true, desktopForeground: false }))).toEqual([])
    expect(diagnoseConfig(cfg())).toEqual([])
    expect(diagnoseConfig(cfg({ desktopForeground: 'yes' as unknown as boolean }))).toEqual([
      'desktopForeground 必须是 true 或 false',
    ])
    expect(diagnoseConfig(cfg({ desktopEnabled: 1 as unknown as boolean }))).toEqual([
      'desktopEnabled 必须是 true 或 false',
    ])
  })

  test('浏览器控制开关只接受布尔值，缺省时放行', () => {
    expect(diagnoseConfig(cfg({ browserEnabled: false }))).toEqual([])
    expect(diagnoseConfig(cfg({ browserEnabled: 'off' as unknown as boolean }))).toEqual([
      'browserEnabled 必须是 true 或 false',
    ])
  })

  test('Office 与画布生成开关只接受布尔值，解释器只接受绝对路径', () => {
    const abs = process.platform === 'win32' ? 'C:\\Python312\\python.exe' : '/usr/bin/python3'
    expect(diagnoseConfig(cfg({ officeEnabled: false, officePython: abs }))).toEqual([])
    expect(diagnoseConfig(cfg({ officeEnabled: 'no' as unknown as boolean }))).toEqual([
      'officeEnabled 必须是 true 或 false',
    ])
    expect(diagnoseConfig(cfg({ officePython: 'python.exe' }))).toEqual([
      'officePython 必须是 Python 解释器的绝对路径',
    ])
    expect(diagnoseConfig(cfg({ mediaEnabled: false }))).toEqual([])
    expect(diagnoseConfig(cfg({ mediaEnabled: 'off' as unknown as boolean }))).toEqual([
      'mediaEnabled 必须是 true 或 false',
    ])
  })

  test('没有任何接口时不崩溃', () => {
    expect(diagnoseConfig({ active: { provider: 'x', model: 'm' }, providers: {} })).toHaveLength(1)
  })

  test('本机模型服务不要求 key', () => {
    const local = cfg({
      active: { provider: 'ds', model: 'qwen3' },
      providers: {
        ds: {
          kind: 'openai_chat_completions',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: { qwen3: {} },
        },
      },
    })
    expect(diagnoseRunnable(local)).toEqual([])
  })

  test('不验证 key 是否有效：只有 provider 能判定', () => {
    expect(
      diagnoseConfig(
        cfg({
          providers: {
            ds: {
              kind: 'openai_chat_completions',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: '显然不是一个真 key',
              models: { 'deepseek-v4-flash': {} },
            },
          },
        }),
      ),
    ).toEqual([])
  })
})

/**
 * 收集凭证。
 *
 * 这是「凭证不进子进程」这项防护的输入端：遗漏任何一个 key，
 * 脱敏层即使正确也无法拦截它。因此本组测试全部针对收集是否完整。
 */
describe('收集凭证', () => {
  /**
   * 只收集 active 接口的 key 不够：用户配置了三个服务商就有三个 key 存在于环境中，
   * 模型能读取哪一个与当前使用的模型无关。
   */
  test('收集全部接口的 key，不只是 active 接口', () => {
    const s = collectSecrets(
      cfg({
        providers: {
          ds: {
            kind: 'openai_chat_completions',
            apiKey: 'sk-deepseek-plaintext',
            models: { m: {} },
          },
          cl: { kind: 'anthropic_messages', apiKey: 'sk-anthropic-plaintext', models: { m: {} } },
        },
      }),
    )
    expect(s.values).toContain('sk-deepseek-plaintext')
    expect(s.values).toContain('sk-anthropic-plaintext')
  })

  test('未配置 key 的接口不收集空串：空串会使按值匹配命中所有内容', () => {
    const s = collectSecrets(
      cfg({ providers: { ds: { kind: 'anthropic_messages', models: { m: {} } } } }),
    )
    expect(s.values).not.toContain('')
  })

  test('同一个 key 配置在多个接口下只出现一次', () => {
    const s = collectSecrets(
      cfg({
        providers: {
          a: { kind: 'anthropic_messages', apiKey: 'sk-same-key-everywhere', models: { m: {} } },
          b: { kind: 'anthropic_messages', apiKey: 'sk-same-key-everywhere', models: { m: {} } },
        },
      }),
    )
    expect(s.values.filter((v) => v === 'sk-same-key-everywhere')).toHaveLength(1)
  })

  /** 原始失败形状：凭证写在请求头中时不进入凭证集合，命令输出中的令牌不被脱敏。 */
  test('接口请求头中形似凭证的值去除认证方案后收集，其余请求头不收集', () => {
    const s = collectSecrets(
      cfg({
        providers: {
          relay: {
            kind: 'openai_chat_completions',
            headers: {
              Authorization: 'Bearer tok-in-authorization',
              'x-api-key': 'tok-in-x-api-key',
              'x-region': 'cn-north',
            },
            models: { m: {} },
          },
        },
      }),
    )
    expect(s.values).toContain('tok-in-authorization')
    expect(s.values).toContain('tok-in-x-api-key')
    expect(s.values).not.toContain('cn-north')
  })

  test('MCP server 的 env 与 headers 中形似凭证的值一并收集', () => {
    const s = collectSecrets(cfg({ providers: {} }), {
      gh: { env: { GITHUB_TOKEN: 'ghp-mcp-env-token', LOG_LEVEL: 'debug' } },
      remote: { headers: { Authorization: 'Bearer mcp-header-token' } },
    })
    expect(s.values).toContain('ghp-mcp-env-token')
    expect(s.values).toContain('mcp-header-token')
    expect(s.values).not.toContain('debug')
  })
})

describe('配置提醒', () => {
  test('额外根目录：相对路径被拒绝并说明原因', () => {
    const n = configNotices(cfg({ additionalDirectories: ['notes'] }))
    expect(n.join('\n')).toContain('绝对路径')
  })

  test('额外根目录：合法时每次都提醒已开放工作区之外的目录', () => {
    // 模型可以读写工作区之外的这些目录，这一事实必须每次说明，
    // 而不是配置一次后即被遗忘的开关。
    // 使用正斜杠：`isAbsolute` 接受两种写法，而反斜杠在 TS 字符串中是转义序列
    // （`\d` → `d`、`\n` → 换行），在源码中无法察觉。
    const abs = process.platform === 'win32' ? 'C:/data/notes' : '/data/notes'
    const n = configNotices(cfg({ additionalDirectories: [abs] })).join('\n')
    expect(n).toContain('工作区之外')
    // `resolve()` 会把分隔符规范化为本平台的形式，因此比对时同样规范化。
    expect(n.replace(/\\/g, '/')).toContain(abs)
  })

  test('未配置额外根目录时不产生提醒', () => {
    // 提醒过多会被忽略。未配置时不输出任何内容。
    expect(configNotices(cfg()).some((s) => s.includes('工作区之外'))).toBe(false)
  })

  test('模型不在内置目录时说明两项后果', () => {
    /*
     * `lookupModel` 对未收录的模型回退到
     * `unknownModel()`，其 `thinking: 'none'` 使适配器从不请求推理，
     * 计价全零使 `qy usage` 报告 $0。两项后果都没有任何提示。
     *
     * 保守默认值正确，错误在于不提示，见 ARCHITECTURE §27（不能把「未测试」写成「不支持」）。
     */
    const n = configNotices(
      cfg({
        active: { provider: 'x', model: '某个没收录的模型' },
        providers: {
          x: { kind: 'openai_responses', apiKey: 'sk-a', models: { 某个没收录的模型: {} } },
        },
      }),
    ).join('\n')
    expect(n).toContain('不在内置目录')
    expect(n).toContain('思考')
    expect(n).toContain('计价')
    expect(n).toContain('端点探测')
    expect(n).toContain('无法取得窗口与价格')
  })

  test('内置目录中的模型不提醒', () => {
    const n = configNotices(
      cfg({
        active: { provider: 'x', model: 'claude-opus-5' },
        providers: {
          x: { kind: 'anthropic_messages', apiKey: 'sk-a', models: { 'claude-opus-5': {} } },
        },
      }),
    ).join('\n')
    expect(n).not.toContain('不在内置目录')
  })

  test('模型库中已明确补录该条目时不提醒', () => {
    const n = configNotices(
      cfg({
        active: { provider: 'x', model: '某个没收录的模型' },
        providers: {
          x: { kind: 'openai_responses', apiKey: 'sk-a', models: { 某个没收录的模型: {} } },
        },
        catalog: {
          [catalogKey('某个没收录的模型', 'openai_responses')]: {
            thinking: 'reasoning_effort',
            effortLevels: ['low', 'high'],
          },
        },
      }),
    ).join('\n')
    expect(n).not.toContain('不在内置目录')
  })

  /** 键的第二维是协议：补录 responses 的规格，不等于补录兼容协议的规格。 */
  test('另一协议下的条目不计入', () => {
    const n = configNotices(
      cfg({
        active: { provider: 'x', model: '某个没收录的模型' },
        providers: {
          x: { kind: 'openai_responses', apiKey: 'sk-a', models: { 某个没收录的模型: {} } },
        },
        catalog: {
          [catalogKey('某个没收录的模型', 'openai_chat_completions')]: { thinking: 'none' },
        },
      }),
    ).join('\n')
    expect(n).toContain('不在内置目录')
  })
})

/**
 * 档位存储在「接口 × 模型」项上。
 *
 * 不能使用全局值：只接入一家厂商的模型时档位集合一致，一个全局字段即可满足；本产品同时
 * 接入多家厂商（Claude 五档、DeepSeek 三档，也有模型没有档位，同一个模型换用另一种协议时
 * 档位集合也会变化），且 Agent Team 的每个角色各使用一个模型（`team-run.ts` 的
 * `backend.model`），应用全局值必然错配。
 */
describe('按「接口 × 模型」取档位', () => {
  const two = cfg({
    active: { provider: 'ds', model: 'deepseek-v4-flash' },
    providers: {
      ds: {
        kind: 'openai_chat_completions',
        apiKey: 'sk-ds',
        models: { 'deepseek-v4-flash': { effort: 'max' }, 'deepseek-v4-pro': {} },
      },
      claude: {
        kind: 'anthropic_messages',
        apiKey: 'sk-c',
        models: { 'claude-opus-5': { effort: 'xhigh' } },
      },
    },
  })

  test('各模型分别取自己的档位', () => {
    expect(resolveModel(two, 'deepseek-v4-flash')?.effort).toBe('max')
    // xhigh 在 DeepSeek 上不存在，却是 Claude 的合法值：
    // 全局单一取值无法容纳这一差异。
    expect(resolveModel(two, 'claude-opus-5')?.effort).toBe('xhigh')
  })

  /** 同接口的另一个模型不随之改变：按接口存储会把模型 A 的选择应用到模型 B。 */
  test('同接口的另一个模型不受影响', () => {
    expect(resolveModel(two, 'deepseek-v4-pro')?.effort).toBeUndefined()
  })

  /** 未选择时为 undefined，不代为选择档位：「第一档」在两个模型上含义不同。 */
  test('未选择时为 undefined，不构造默认档位', () => {
    expect(resolveModel(cfg(), 'deepseek-v4-flash')?.effort).toBeUndefined()
  })
})

/**
 * 词表校验必须位于配置写入的校验环节。
 *
 * 不拦截时，任何客户端 PUT 一个词表外的值都会直接落盘，下一轮原样发给 provider，
 * 返回 400，而错误信息中只有 provider 的原文。
 */
describe('思考档位校验', () => {
  // 只检查档位：夹具没有 key，其他问题与本组无关。
  const effortProblems = (c: QyConfig) => diagnoseConfig(c).filter((p) => p.includes('思考强度'))

  const withEffort = (effort: unknown): QyConfig =>
    cfg({
      providers: {
        ds: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-x',
          models: { 'deepseek-v4-flash': { effort: effort as never } },
        },
      },
    })

  /**
   * 校验必须位于配置写入的校验环节，否则任何客户端 PUT 一个词表外的值都会直接落盘，
   * 下一轮原样发给 provider 并返回 400。
   */
  test('词表外的值属于致命问题（422 且不落盘）', () => {
    expect(effortProblems(withEffort('ultra'))).toHaveLength(1)
  })

  test('词表中的值放行', () => {
    expect(effortProblems(withEffort('max'))).toEqual([])
  })

  test('旧的关闭命令 none 不再是可选档位', () => {
    expect(effortProblems(withEffort('none'))).toHaveLength(1)
  })

  /** 未选择表示不发送思考字段，使用模型自身的默认值，不属于问题。 */
  test('未选择不属于问题', () => {
    expect(effortProblems(cfg())).toEqual([])
  })

  /** 报错必须指明是哪个接口下的哪个模型：多家模型并存时，不指明则无法定位。 */
  test('报错指明接口与模型', () => {
    expect(effortProblems(withEffort('ultra'))[0]).toContain('ds / deepseek-v4-flash')
  })
})

/**
 * 模型库枚举字段的校验。
 *
 * 与思考档位使用同一校验环节、同一理由，但后果更隐蔽：档位写错时下一轮返回
 * provider 的 400，而这三个字段写错时通常没有任何可见现象：`thinking` 写错会使
 * `effortIsTransmittable` 恒为 false（该模型的 effort 从此不再发送），
 * `cacheRouting` 写错会使缓存路由字段不再发送，两者都不报错。
 */
describe('模型库枚举校验', () => {
  const withEntry = (entry: Record<string, unknown>, key = 'deepseek-v4-flash|openai_responses') =>
    cfg({
      providers: {
        ds: {
          kind: 'openai_responses',
          apiKey: 'sk-x',
          models: { 'deepseek-v4-flash': {} },
        },
      },
      catalog: { [key]: entry as never },
    })

  test('三个枚举各自的词表外值都属于致命问题', () => {
    expect(diagnoseConfig(withEntry({ thinking: 'anthropic_effort' }))).toHaveLength(1)
    expect(diagnoseConfig(withEntry({ reasoningEcho: '要' }))).toHaveLength(1)
    expect(diagnoseConfig(withEntry({ cacheRouting: '发' }))).toHaveLength(1)
    expect(diagnoseConfig(withEntry({ chatReasoningProtocol: 'unknown' }))).toHaveLength(1)
  })

  test('词表中的值放行', () => {
    expect(
      diagnoseConfig(
        withEntry({
          thinking: 'reasoning_effort',
          reasoningEcho: 'reasoning_text',
          cacheRouting: 'prompt_cache_key',
        }),
      ),
    ).toEqual([])
    expect(diagnoseConfig(withEntry({ cacheRouting: 'x_grok_conv_id' }))).toEqual([])
    expect(diagnoseConfig(withEntry({ chatReasoningProtocol: 'deepseek_preserved' }))).toEqual([])
    expect(diagnoseConfig(withEntry({ chatReasoningProtocol: 'preserved' }))).toEqual([])
    expect(diagnoseConfig(withEntry({ reasoningEcho: 'reasoning_text_object' }))).toEqual([])
    expect(diagnoseConfig(withEntry({ reasoningEcho: 'encrypted_content' }))).toEqual([])
  })

  /** 未填写表示沿用内置值，不属于问题。 */
  test('未填写的字段不属于问题', () => {
    expect(diagnoseConfig(withEntry({ contextWindow: 1024 }))).toEqual([])
  })

  /**
   * 键的第二维写错时，该覆盖永远不会匹配任何请求（`resolveModel` 按
   * `catalogKey(model, provider.kind)` 取值），是另一种静默失效。
   */
  test('键中的协议不在词表中同样属于问题', () => {
    const [p] = diagnoseConfig(withEntry({ contextWindow: 1024 }, 'deepseek-v4-flash|openai_v2'))
    expect(p).toContain('openai_v2')
  })

  /** 拦截时必须说明修改位置：该校验会使 `qy exec` 直接退出。 */
  test('报错包含修改位置', () => {
    const [p] = diagnoseConfig(withEntry({ thinking: 'anthropic_effort' }))
    expect(p).toContain('模型库')
    expect(p).toContain('config.json')
  })
})

/**
 * 模型库的覆盖值必须能被 `resolveModel` 取得。
 *
 * 若只有可编辑的界面而修改无法到达 `resolveModel`，该链路有生产者而无消费者：
 * 修改后的价格不会出现在任何请求或账本中。
 */
describe('模型库覆盖', () => {
  const withCatalog = () =>
    cfg({
      catalog: {
        [catalogKey('deepseek-v4-flash', 'openai_chat_completions')]: { input: 9, output: 19 },
      },
    })

  test('按「模型 id × 接口的协议」取值', () => {
    expect(resolveModel(withCatalog())?.spec).toEqual({ input: 9, output: 19 })
  })

  /** 模型未在该接口下声明时同样可以取得：参数是模型在该协议上的属性。 */
  test('接口下未声明该模型时同样可以取得', () => {
    const r = resolveModel(withCatalog(), 'deepseek-v4-flash')
    expect(r?.spec?.input).toBe(9)
  })

  test('模型库中没有该条目时不带 spec，不放入空对象', () => {
    expect(resolveModel(cfg())?.spec).toBeUndefined()
  })

  /**
   * 同一个模型 id 在两种协议下分别取各自的条目。
   *
   * 一维键会把一份参数应用到两条 seed 上，而目录中 deepseek 的同一 id 恰有两条：
   * 使用 chat/completions 时无法控制思考，使用 Responses 时 `effort:'none'` 可以关闭思考。
   */
  test('同一个模型 id 在两种协议下分别取各自的条目', () => {
    const both = cfg({
      active: { provider: 'compat', model: 'deepseek-v4-flash' },
      providers: {
        compat: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-a',
          models: { 'deepseek-v4-flash': {} },
        },
        resp: {
          kind: 'openai_responses',
          apiKey: 'sk-b',
          models: { 'deepseek-v4-flash': {} },
        },
      },
      catalog: {
        [catalogKey('deepseek-v4-flash', 'openai_chat_completions')]: { maxOutputTokens: 111 },
        [catalogKey('deepseek-v4-flash', 'openai_responses')]: { maxOutputTokens: 222 },
      },
    })
    expect(resolveModel(both)?.spec?.maxOutputTokens).toBe(111)
    expect(
      resolveModel(both, { provider: 'resp', model: 'deepseek-v4-flash' })?.spec?.maxOutputTokens,
    ).toBe(222)
  })
})

/**
 * 出厂默认：不预设任何模型。首次启动没有配置文件时，返回空接口表且没有 active，
 * 由界面引导用户配置，发送在启动 run 之前被拒绝，而不是回退到一个用户未配置过的模型。
 */
describe('出厂默认不预设模型', () => {
  let home: string
  const prevHome = process.env.QYWORK_HOME

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'qy-default-'))
    process.env.QYWORK_HOME = home
  })
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = prevHome
    await rm(home, { recursive: true, force: true }).catch(() => {})
  })

  test('没有配置文件时没有 active，接口表为空', async () => {
    const fresh = await loadConfig()
    expect(fresh.active).toBeUndefined()
    expect(fresh.providers).toEqual({})
    expect(fresh.mode).toBe('auto')
  })

  test('没有 active 不是致命问题：诊断不报 problem，也不阻断保存', async () => {
    const fresh = await loadConfig()
    // 空 active 是合法的中间态（删除最后一个模型后也会进入此状态）。报成 problem 会使
    // `/api/config` PUT 返回 422，用户将无法删除最后一个模型。
    expect(diagnoseConfig(fresh)).toEqual([])
  })

  test('没有 active 时 resolveModel 返回 undefined，不推测接口', async () => {
    const fresh = await loadConfig()
    expect(resolveModel(fresh)).toBeUndefined()
  })
})

describe('生成模型', () => {
  const withMedia = (over: Partial<QyConfig> = {}): QyConfig => {
    const base = cfg()
    return {
      ...base,
      providers: {
        ...base.providers,
        qwen: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-qwen',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          models: {},
          media: { 'qwen-image-3.0': { kind: 'dashscope_images' } },
        },
      },
      mediaDefaults: { image: { provider: 'qwen', model: 'qwen-image-3.0' } },
      ...over,
    }
  }

  test('未指定模型时取该类别的默认模型，并带上接口的凭证与地址', () => {
    const r = resolveMediaModel(withMedia(), 'image')
    expect(r).toMatchObject({
      provider: 'qwen',
      model: 'qwen-image-3.0',
      kind: 'dashscope_images',
      output: 'image',
      apiKey: 'sk-qwen',
    })
  })

  /** 已指定模型时不替换：生成按次计费，替换等于代替调用方修改选择。 */
  test('指定的模型不存在时解析失败，不回退到默认模型', () => {
    expect(resolveMediaModel(withMedia(), 'image', { provider: 'qwen', model: '没有' })).toBe(
      undefined,
    )
    expect(resolveMediaModel(withMedia({ mediaDefaults: {} }), 'image')).toBeUndefined()
  })

  /** 对话解析只读取 `models`：生成表中的 id 不会使其解析到该接口。 */
  test('对话模型不在生成清单中，对话解析也不读取生成表', () => {
    expect(listMediaModels(withMedia()).map((m) => m.model)).toEqual(['qwen-image-3.0'])
    expect(resolveModel(withMedia(), 'qwen-image-3.0')?.provider).toBe('ds')
  })

  test('协议不在词表中、默认模型指向不存在的模型均被拦截', () => {
    const bad = withMedia()
    bad.providers.qwen!.media = { x: { kind: 'dalle' as never } }
    const problems = diagnoseConfig(bad)
    expect(problems.some((p) => p.includes('生成协议 "dalle"'))).toBe(true)
    expect(problems.some((p) => p.includes('默认生成模型 "qwen / qwen-image-3.0"'))).toBe(true)
    expect(diagnoseConfig(withMedia())).toEqual([])
  })

  const cloudSpec = (): CloudModelSpec => ({
    operations: ['text_to_video', 'reference_to_video'],
    inputs: { maxImages: 9, maxVideos: 0, maxAudios: 0, transport: 'multipart' },
    params: [
      {
        name: 'resolution',
        label: '分辨率',
        type: 'enum',
        values: ['480p', '720p'],
        default: '480p',
        description: '可选 480p、720p',
      },
    ],
    meter: { seconds: 'duration', resolution: 'resolution' },
  })
  const withCloud = (spec: unknown): QyConfig => {
    const config = withMedia()
    config.providers.qywork = {
      kind: 'anthropic_messages',
      apiKey: 'qyd_key',
      models: {},
      media: { 'qy-1a2b3c4d5e6f7a8b': { kind: 'qywork_videos', spec: spec as never } },
    }
    return config
  }

  test('云端规格：只接受云端下发的参数表、计费单位与单价；操作须属于该型号的类别', () => {
    const ok = {
      cloud: { spec: cloudSpec(), unit: 'request', unitPrice: { '480p': 1, '720p': 2 } },
    }
    expect(diagnoseConfig(withCloud(ok))).toEqual([])
    const official = { spec: cloudSpec(), unit: null, unitPrice: null, ratio: 1.25 }
    expect(diagnoseConfig(withCloud({ cloud: official }))).toEqual([])
    for (const bad of [{ ratio: 0 }, { ratio: null }, { unit: 'image' }, { unitPrice: 0.5 }])
      expect(diagnoseConfig(withCloud({ cloud: { ...official, ...bad } }))).not.toEqual([])
    const problem = (change: (s: ReturnType<typeof cloudSpec>) => unknown, unit = 'request') =>
      diagnoseConfig(withCloud({ cloud: { spec: change(cloudSpec()), unit, unitPrice: 1 } }))[0]
    expect(problem(() => undefined)).toContain('缺少 spec')
    expect(problem((s) => ({ ...s, operations: ['generate'] }))).toContain(
      'operations 必须是该类别的生成操作',
    )
    expect(
      problem((s) => ({ ...s, inputs: { maxImages: -1, maxVideos: 0, transport: 'json' } })),
    ).toContain('inputs 必须包含')
    expect(problem((s) => ({ ...s, params: [{ name: 'resolution', type: 'enum' }] }))).toContain(
      'params 中的每个参数必须有',
    )
    expect(problem((s) => ({ ...s, params: [...s.params, ...s.params] }))).toContain(
      'params 中的每个参数必须有',
    )
    expect(problem((s) => ({ ...s, meter: { seconds: 5 } }))).toContain('meter 必须是')
    expect(problem((s) => s, 'minute')).toContain('计费单位不是有效值')
  })

  /** 原始失败形状：带上游协议的云端规格（`cloud.kind`、渠道规格）留在配置中，配置文件中可以读出云端的上游渠道。 */
  test('加载配置时删除带上游协议的云端生成型号及指向它的默认模型，其余生成型号保留', async () => {
    const home = await mkdtemp(join(tmpdir(), 'qy-cloud-media-'))
    const previousHome = process.env.QYWORK_HOME
    try {
      process.env.QYWORK_HOME = home
      const config = withMedia()
      config.providers.qywork = {
        kind: 'anthropic_messages',
        apiKey: 'qyd_key',
        models: {},
        media: {
          'video-upstream-a': {
            kind: 'qywork_videos',
            spec: {
              cloud: {
                kind: 'example_videos',
                spec: {
                  channel: 'example',
                  label: '示例视频',
                  seconds: [4, 5],
                  ratios: ['16:9'],
                  resolutions: ['480p', '720p'],
                  maxImages: 9,
                  maxVideos: 0,
                  maxAudios: 0,
                },
                unit: 'request',
                unitPrice: { '480p': 1, '720p': 2 },
              },
            } as never,
          },
          'qy-1a2b3c4d5e6f7a8b': {
            kind: 'qywork_videos',
            spec: { cloud: { spec: cloudSpec(), unit: 'request', unitPrice: 1 } },
          },
        },
      }
      config.mediaDefaults = {
        image: { provider: 'qwen', model: 'qwen-image-3.0' },
        video: { provider: 'qywork', model: 'video-upstream-a' },
      }
      await writeFile(join(home, 'config.json'), JSON.stringify(config))
      const loaded = await loadConfig()
      expect(Object.keys(loaded.providers.qywork?.media ?? {})).toEqual(['qy-1a2b3c4d5e6f7a8b'])
      expect(loaded.mediaDefaults).toEqual({ image: { provider: 'qwen', model: 'qwen-image-3.0' } })
      expect(loaded.providers.qwen?.media).toEqual(config.providers.qwen?.media)
      expect(diagnoseConfig(loaded)).toEqual([])
      await saveConfig(loaded)
      expect(await readFile(join(home, 'config.json'), 'utf8')).not.toContain('example_videos')
    } finally {
      if (previousHome === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    }
  })

  /**
   * 原始失败形状：配置中留有电脑端不支持的生成协议或渠道规格时，配置校验报告结构问题，保存被拒绝，
   * 用户无法在设置页修改任何一项。
   */
  test('加载配置时删除协议不是有效值或保存了渠道规格的生成型号及指向它们的默认模型', async () => {
    const home = await mkdtemp(join(tmpdir(), 'qy-channel-media-'))
    const previousHome = process.env.QYWORK_HOME
    try {
      process.env.QYWORK_HOME = home
      const config = withMedia()
      config.providers.relay = {
        kind: 'openai_chat_completions',
        apiKey: 'sk-relay',
        baseUrl: 'https://relay.example.com/v1',
        models: {},
        media: {
          'video-a': { kind: 'example_videos' as never },
          'video-b': {
            kind: 'openai_videos',
            spec: { channel: 'example', seconds: [5] } as never,
          },
          'image-a': { kind: 'openai_images', spec: { channel: 'example' } as never },
          'video-c': { kind: 'openai_videos' },
        },
      }
      config.mediaDefaults = {
        image: { provider: 'relay', model: 'image-a' },
        video: { provider: 'relay', model: 'video-a' },
      }
      await writeFile(join(home, 'config.json'), JSON.stringify(config))
      const loaded = await loadConfig()
      expect(loaded.providers.relay?.media).toEqual({ 'video-c': { kind: 'openai_videos' } })
      expect(loaded.mediaDefaults).toEqual({})
      expect(loaded.providers.qwen?.media).toEqual(config.providers.qwen?.media)
      expect(diagnoseConfig(loaded)).toEqual([])
    } finally {
      if (previousHome === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    }
  })

  test('对话与生成型号的显示名称只接受非空字符串；生成型号的显示名称随清单列出', () => {
    const named = withMedia()
    named.providers.ds!.models['deepseek-v4-flash'] = { displayName: '对话一号' }
    named.providers.qwen!.media!['qwen-image-3.0'] = {
      kind: 'dashscope_images',
      displayName: '图像一号',
    }
    expect(diagnoseConfig(named)).toEqual([])
    expect(listMediaModels(named)[0]?.displayName).toBe('图像一号')
    named.providers.ds!.models['deepseek-v4-flash'] = { displayName: '' }
    named.providers.qwen!.media!['qwen-image-3.0'] = {
      kind: 'dashscope_images',
      displayName: 7 as never,
    }
    expect(diagnoseConfig(named)).toEqual([
      'ds / deepseek-v4-flash 的 displayName 必须是非空字符串。',
      'qwen / qwen-image-3.0 的 displayName 必须是非空字符串。',
    ])
  })
})
