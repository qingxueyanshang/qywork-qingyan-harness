import { describe, expect, test } from 'bun:test'
import { Ports, ToolRegistry } from '@qywork/agent'
import { CLOUD_PROVIDER, type ConversationId } from '@qywork/core'
import { type OfficeHost, type OfficeStatus, OfficeStatusPort } from '@qywork/runtime'
import {
  BrowserPort,
  BrowserSearchPort,
  CloudSkillPort,
  LockedSkillsPort,
  MobileOfficePort,
  OfficePort,
  registerBuiltinTools,
} from '@qywork/tools'
import { createMobileBrowser, type MobileFiles } from './browser/mobile/index.ts'
import { builtinSkillPortOf, hostPortsOf } from './deps.ts'

const port: CloudSkillPort = {
  scope: 'account',
  packages: [{ id: 'ppt', name: '演示文稿', description: '制作演示文稿' }],
  files: async () => ({ ok: true, value: [] }),
  read: async () => ({ ok: false, code: 'unavailable', message: '' }),
  search: async () => ({ ok: true, value: { matches: [], snippets: [], truncated: false } }),
  script: async () => ({ ok: false, code: 'unavailable', message: '' }),
  refused: () => {},
}

const CONVERSATION = 'cv_1' as ConversationId

describe('内置技能端口', () => {
  test('读取端口只在本轮经云端接口发送时提供：标记只由云端网关替换', () => {
    const deps = { builtinSkills: () => port }
    const cloud = new Ports(builtinSkillPortOf(deps, CLOUD_PROVIDER, CONVERSATION))
    expect(cloud.get(CloudSkillPort)).toBe(port)
    expect(cloud.get(LockedSkillsPort)).toBeNull()
  })

  test('经其他接口发送时只提供技能清单，模型据此告知用户切换到账号订阅的模型', () => {
    const deps = { builtinSkills: () => port }
    for (const provider of ['mine', undefined]) {
      const ports = new Ports(builtinSkillPortOf(deps, provider, CONVERSATION))
      expect(ports.get(CloudSkillPort)).toBeNull()
      expect(ports.get(LockedSkillsPort)?.packages).toEqual(port.packages)
    }
  })

  test('账号的技能清单为空时仍可识别历史标记，未登录或未配置云端时不提供端口', () => {
    const empty = { ...port, packages: [] }
    const ports = new Ports(
      builtinSkillPortOf({ builtinSkills: () => empty }, CLOUD_PROVIDER, CONVERSATION),
    )
    expect(ports.get(CloudSkillPort)).toBe(empty)
    expect(builtinSkillPortOf({ builtinSkills: () => null }, CLOUD_PROVIDER, CONVERSATION)).toEqual(
      [],
    )
    expect(builtinSkillPortOf({}, CLOUD_PROVIDER, CONVERSATION)).toEqual([])
  })
})

/**
 * 原始失败形状：模型以命令装好文档库之后，宿主仍缓存着启动时「缺少包」的探测结果，
 * 直到重启或打开设置页都不注册 `office`。
 */
describe('Office 端口', () => {
  const officePort = { python: 'python', worker: 'worker.py' } as OfficePort
  const config = { providers: {} }
  /** 第 `readyAfter` 次探测起可用的宿主。 */
  const host = (readyAfter: number, enabled = true) => {
    let probes = 0
    const status = (): OfficeStatus =>
      ({ enabled, available: probes >= readyAfter, reason: '' }) as OfficeStatus
    const office: OfficeHost = {
      refresh: async () => {
        probes += 1
        return status()
      },
      status,
      port: () => (status().available ? officePort : undefined),
    }
    return { office, probes: () => probes }
  }

  test('不可用时先重新探测，刚装好的文档库在本轮即注册', async () => {
    const h = host(1)
    const ports = new Ports(await hostPortsOf({ office: h.office, config }, CONVERSATION, 'ws_1'))
    expect(h.probes()).toBe(1)
    expect(ports.get(OfficePort)).toBe(officePort)
    expect(ports.get(OfficeStatusPort)?.status().available).toBe(true)
  })

  test('可用时不重新探测；仍不可用时只提供状态；开关关闭时不探测', async () => {
    const ready = host(0)
    await hostPortsOf({ office: ready.office, config }, CONVERSATION, 'ws_1')
    expect(ready.probes()).toBe(0)

    const broken = host(Number.POSITIVE_INFINITY)
    const ports = new Ports(
      await hostPortsOf({ office: broken.office, config }, CONVERSATION, 'ws_1'),
    )
    expect(broken.probes()).toBe(1)
    expect(ports.get(OfficePort)).toBeNull()
    expect(ports.get(OfficeStatusPort)?.status().available).toBe(false)

    const off = host(Number.POSITIVE_INFINITY, false)
    await hostPortsOf({ office: off.office, config }, CONVERSATION, 'ws_1')
    expect(off.probes()).toBe(0)

    expect(await hostPortsOf({ config }, CONVERSATION, 'ws_1')).toEqual([])
  })
})

test('安卓只提供已接通的网页和文档端口，成员不共用页面控制权，关闭或丢失授权后不再注册', async () => {
  const platform = process.platform
  let ready = false
  const config = { providers: {}, officeEnabled: true, browserEnabled: true }
  const mobileBrowser = createMobileBrowser(
    async ({ requestId }) => ({
      requestId,
      ok: true,
      data: { ready, isolated: true, epoch: 'native-session' },
    }),
    {} as MobileFiles,
    () => config.browserEnabled,
  )
  async function open(member = false) {
    const ports = new Ports(await hostPortsOf({ config, mobileBrowser }, CONVERSATION, 'ws_1'))
    const tools = new ToolRegistry()
    registerBuiltinTools(tools, ports, { member })
    return { ports, tools }
  }
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const initial = await open()
    expect(initial.tools.has('browser_tabs')).toBe(false)
    expect(initial.tools.has('write_office')).toBe(true)
    expect(initial.ports.has(OfficePort)).toBe(false)
    expect(initial.tools.has('view_office')).toBe(false)
    ready = true
    const main = await open()
    const member = await open(true)
    for (const { ports, tools } of [main, member]) {
      expect(tools.list().filter((t) => t.name.startsWith('browser_'))).toHaveLength(7)
      expect(ports.has(BrowserSearchPort)).toBe(false)
    }
    expect(main.ports.get(BrowserPort)).not.toBe(member.ports.get(BrowserPort))
    config.officeEnabled = false
    config.browserEnabled = false
    expect(main.ports.get(MobileOfficePort)?.enabled()).toBe(false)
    const off = await open()
    expect(off.tools.has('browser_tabs')).toBe(false)
    expect(off.tools.has('read_office')).toBe(false)
    config.browserEnabled = true
    ready = false
    expect((await open()).ports.has(BrowserPort)).toBe(false)
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
    await mobileBrowser.stop()
  }
})
