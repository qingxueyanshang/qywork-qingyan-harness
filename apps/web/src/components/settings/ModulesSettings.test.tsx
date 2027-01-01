/**
 * 「模块」页的网页控制、电脑控制、文档读写、画布控制与媒体生成五组：分组标题中的开关读取并写入
 * `browserEnabled` / `desktopEnabled` / `officeEnabled` / `mediaEnabled`。
 *
 * 覆盖范围：`ModulesSettings.tsx` 的分组标题开关、工具行分组、「会话读取」组跳转至通用页而非重复渲染压缩控件、
 * `OnOff.tsx` 的两项开关。
 *
 * 「字段缺失视为启用」由本文件与 `server/src/desktop/assembly.test.ts` 分别锁定一端：
 * 本文件锁定界面显示，后者锁定工具是否注册。两端判据必须一致，否则界面显示
 * 「启用」而模型没有这组工具。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { capabilitiesFor } from '../../lib/devices/page.test-helper.ts'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

function click(button: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (button as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) delegated.call(button, event)
  else button.dispatchEvent(event)
}

const TOOLS = {
  tools: [
    {
      name: 'desktop_windows',
      category: 'desktop',
      facet: '桌面控件',
      summary: '列出可操作的桌面窗口',
      permissionEffect: 'desktop',
      params: [],
      source: 'builtin',
    },
    {
      name: 'browser_tabs',
      category: 'browser',
      facet: '页面',
      summary: '列出、新建、接管或关闭标签页',
      permissionEffect: 'browser',
      params: [],
      source: 'builtin',
    },
    {
      name: 'read_canvas',
      category: 'canvas',
      facet: '生成',
      summary: '读取画布或列出工作区里的画布',
      permissionEffect: 'read',
      params: [],
      source: 'builtin',
    },
    {
      name: 'generate_image',
      category: 'generate',
      facet: '生成',
      summary: '用图像生成模型生成或编辑图片',
      permissionEffect: 'write',
      params: [],
      source: 'builtin',
    },
    {
      name: 'read_history',
      category: 'context',
      facet: '上下文',
      summary: '读取被压缩折叠的会话历史原文',
      permissionEffect: 'read',
      params: [],
      source: 'builtin',
    },
  ],
}

/** 指定分组标题中的两项开关按钮。 */
function switchOf(host: HTMLElement, title = '电脑控制'): HTMLInputElement | null {
  const head = Array.from(host.querySelectorAll<HTMLElement>('.settings-block-head')).find((h) =>
    h.querySelector('h3')?.textContent?.includes(title),
  )
  return head?.querySelector<HTMLInputElement>('.switch') ?? null
}

function isOn(host: HTMLElement, title = '电脑控制'): boolean | undefined {
  return switchOf(host, title)?.checked
}

/** 等待条件成立。配置、工具清单与 PUT 各自异步完成，不要改为固定时长的 sleep。 */
async function until(ok: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (ok()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return ok()
}

test('开关读数：字段缺失视为启用，仅显式 false 为关闭', async () => {
  const { desktopSwitchOn } = await import('./ModulesSettings.tsx')
  expect(desktopSwitchOn(null)).toBe(true)
  expect(desktopSwitchOn({})).toBe(true)
  expect(desktopSwitchOn({ desktopEnabled: true })).toBe(true)
  expect(desktopSwitchOn({ desktopEnabled: false })).toBe(false)
  const { officeSwitchOn } = await import('./ModulesSettings.tsx')
  expect(officeSwitchOn(null)).toBe(true)
  expect(officeSwitchOn({ officeEnabled: true })).toBe(true)
  expect(officeSwitchOn({ officeEnabled: false })).toBe(false)
  const { browserSwitchOn } = await import('./ModulesSettings.tsx')
  expect(browserSwitchOn(null)).toBe(true)
  expect(browserSwitchOn({ browserEnabled: true })).toBe(true)
  expect(browserSwitchOn({ browserEnabled: false })).toBe(false)
  const { mediaSwitchOn } = await import('./ModulesSettings.tsx')
  expect(mediaSwitchOn(null)).toBe(true)
  expect(mediaSwitchOn({ mediaEnabled: true })).toBe(true)
  expect(mediaSwitchOn({ mediaEnabled: false })).toBe(false)
})

test('分组标题开关：缺省视为启用，单击后写入 desktopEnabled', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { config, reloadConfig } = await import('./configStore.ts')
  const { ModulesSettings } = await import('./ModulesSettings.tsx')

  let stored: Record<string, unknown> = { providers: {} }
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/tools') return TOOLS as T
    if (path === '/api/config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { config: Record<string, unknown> }
      stored = body.config
      return { ok: true } as T
    }
    if (path === '/api/config') {
      return {
        path: 'config.json',
        config: stored,
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      } as T
    }
    throw new Error(`unexpected ${path}`)
  }
  // `ensureConfig` 在整个进程中只请求一次，共享配置可能来自先运行的测试文件。
  await reloadConfig()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModulesSettings />, host as unknown as HTMLElement)
  try {
    expect(await until(() => switchOf(host) !== null)).toBe(true)

    // 工具行来自 /api/tools。
    expect(host.textContent).toContain('desktop_windows')
    // 该分组不显示 desktopEnabled 与 dispatch 两条说明行。
    expect(host.textContent).not.toContain('desktopEnabled')
    expect(host.textContent).not.toContain('dispatch')

    // 字段缺失视为启用。true / false 两种读数由 `desktopSwitchOn` 的单元测试锁定。
    expect(isOn(host)).toBe(true)

    click(switchOf(host) as HTMLInputElement)
    expect(config()?.desktopEnabled).toBe(false)
    expect(isOn(host)).toBe(false)
    expect(await until(() => stored.desktopEnabled === false)).toBe(true)

    click(switchOf(host) as HTMLInputElement)
    expect(config()?.desktopEnabled).toBe(true)
    expect(isOn(host)).toBe(true)
    expect(await until(() => stored.desktopEnabled === true)).toBe(true)

    // 文档读写分组：开关形式相同，写入 officeEnabled，不改变电脑控制的开关。
    expect(isOn(host, '文档读写')).toBe(true)
    click(switchOf(host, '文档读写') as HTMLInputElement)
    expect(config()?.officeEnabled).toBe(false)
    expect(await until(() => stored.officeEnabled === false)).toBe(true)
    expect(stored.desktopEnabled).toBe(true)

    // 画布控制分组：分组标题中是开关而不是「去配置」，写入 mediaEnabled；媒体生成分组的开关读写同一个字段。
    const media = Array.from(host.querySelectorAll<HTMLElement>('.settings-block-head')).find(
      (h) => h.querySelector('h3')?.textContent === '画布控制',
    )
    expect(media?.querySelector('.module-console')).toBeNull()
    expect(isOn(host, '画布控制')).toBe(true)
    expect(isOn(host, '媒体生成')).toBe(true)
    click(switchOf(host, '画布控制') as HTMLInputElement)
    expect(config()?.mediaEnabled).toBe(false)
    expect(await until(() => stored.mediaEnabled === false)).toBe(true)
    expect(isOn(host, '媒体生成')).toBe(false)
    expect(stored.officeEnabled).toBe(false)

    // 网页控制分组：开关形式相同，写入 browserEnabled。
    expect(isOn(host, '网页控制')).toBe(true)
    click(switchOf(host, '网页控制') as HTMLInputElement)
    expect(config()?.browserEnabled).toBe(false)
    expect(await until(() => stored.browserEnabled === false)).toBe(true)
    expect(stored.mediaEnabled).toBe(false)
  } finally {
    dispose()
    host.remove()
  }
})

test('移动文档开关仅控制读写，HTTP MCP 与只读 Git 不依赖桌面程序', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { reloadConfig } = await import('./configStore.ts')
  const { ModulesSettings } = await import('./ModulesSettings.tsx')
  const { settingsAvailable } = await import('./pages.ts')
  const previous = store.state.capabilities
  const original = store.client.api
  const requests: string[] = []
  let saved: Record<string, unknown> = { providers: {} }
  const device = capabilitiesFor('android')
  store.setState({ capabilities: device })
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    requests.push(path)
    if (path === '/api/tools')
      return {
        tools: ['office', 'mcp', 'mcp_call', 'plugin_call', 'plugins', 'code'].map((category) => ({
          ...TOOLS.tools[0],
          name: category === 'code' ? 'run_python' : `${category}_tool`,
          category,
        })),
      } as T
    if (path !== '/api/config') throw new Error(path)
    if (init?.method === 'PUT') saved = JSON.parse(String(init.body)).config
    return { config: saved, notices: [], problems: [], defaultEnvAllowList: [] } as T
  }
  await reloadConfig()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModulesSettings />, host)
  try {
    expect(await until(() => host.textContent!.includes('mcp_tool'))).toBe(true)
    expect(isOn(host, '文档读写')).toBe(true)
    expect(host.textContent).toContain('office_tool')
    expect(host.textContent).toContain('部分公式重算')
    expect(host.textContent).toContain('本机渲染窗口在线')
    expect(host.textContent).not.toMatch(
      /安装 Python|文档库|仅支持 Windows|WPS|plugin_call_tool|plugins_tool/,
    )
    expect(host.textContent).toContain('只读查看')
    expect(settingsAvailable('mcp')).toBe(true)
    expect(settingsAvailable('plugins')).toBe(false)
    expect(host.textContent).toContain('mcp_call_tool')
    expect(host.textContent).not.toContain('run_python')
    store.setState('capabilities', {
      ...device,
      features: { ...device.features!, mobilePython: true },
    })
    expect(host.textContent).toContain('run_python')
    expect(host.textContent).toContain('不访问目录或网络')
    expect(host.textContent).not.toMatch(/bash|PowerShell|无内核沙箱|run_command/)
    click(switchOf(host, '文档读写')!)
    expect(await until(() => saved.officeEnabled === false)).toBe(true)
    store.setState({
      capabilities: {
        ...device,
        features: { ...device.features!, mobileOffice: false, mcpHttp: false, gitRead: false },
      },
    })
    expect(switchOf(host, '文档读写')).toBeNull()
    expect(settingsAvailable('mcp')).toBe(false)
    expect(host.textContent).not.toMatch(/版本控制|mcp_tool|office_tool/)
    expect(requests).not.toContain('/api/host/environment')
  } finally {
    dispose()
    host.remove()
    store.client.api = original
    store.setState({ capabilities: previous })
  }
})

test('开启电脑控制被拒时仅本组显示错误，重新保存成功后清除', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { configBusy, reloadConfig } = await import('./configStore.ts')
  const { ModulesSettings } = await import('./ModulesSettings.tsx')
  const { ApiError } = await import('../../lib/client.ts')
  const message = '设置校验失败'
  let reject = true
  let config = { providers: {}, desktopEnabled: false }
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/tools') return TOOLS as T
    if (path !== '/api/config') throw new Error(`unexpected ${path}`)
    if (init?.method === 'PUT') {
      if (reject) throw new ApiError(422, path, JSON.stringify({ problems: [message] }))
      config = JSON.parse(String(init.body)).config
    }
    return { config, notices: [], problems: [], defaultEnvAllowList: [] } as T
  }
  await reloadConfig()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModulesSettings />, host)
  try {
    expect(await until(() => isOn(host) === false)).toBe(true)
    click(switchOf(host)!)
    expect(await until(() => !configBusy())).toBe(true)
    expect(isOn(host)).toBe(false)
    expect(host.querySelectorAll('[role=alert]')).toHaveLength(1)
    const error = switchOf(host)?.parentElement?.querySelector('[role=alert]')
    expect(error?.textContent).toBe(message)
    expect(error?.getAttribute('data-tip')).toBe(message)
    reject = false
    click(switchOf(host)!)
    expect(await until(() => !configBusy())).toBe(true)
    expect(isOn(host)).toBe(true)
    expect(host.querySelector('[role=alert]')).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

test('会话读取分组只提供「去配置」跳转通用页，不重复渲染压缩比例与闲时压缩控件', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { reloadConfig } = await import('./configStore.ts')
  const { ModulesSettings } = await import('./ModulesSettings.tsx')

  store.client.api = async <T,>(path: string) => {
    if (path === '/api/tools') return TOOLS as T
    if (path === '/api/config') {
      return {
        path: 'config.json',
        config: { providers: {}, compactPercent: { small: 70 } },
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      } as T
    }
    throw new Error(`unexpected ${path}`)
  }
  await reloadConfig()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModulesSettings />, host as unknown as HTMLElement)
  try {
    expect(await until(() => host.textContent?.includes('read_history') === true)).toBe(true)
    expect(host.querySelector('input[type="range"]')).toBeNull()
    expect(host.textContent).not.toContain('compactPercent')
    expect(host.textContent).not.toContain('闲时')
    const contextHead = Array.from(host.querySelectorAll<HTMLElement>('.settings-block-head')).find(
      (h) => h.querySelector('h3')?.textContent === '会话读取',
    )
    const jump = contextHead?.querySelector<HTMLButtonElement>('.module-console')
    expect(jump?.textContent).toContain('去配置')
    store.setSettingsPage('modules')
    click(jump!)
    expect(store.settingsPage()).toBe('general')
  } finally {
    dispose()
    host.remove()
  }
})
