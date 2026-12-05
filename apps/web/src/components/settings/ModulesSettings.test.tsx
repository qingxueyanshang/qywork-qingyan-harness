/**
 * 「模块」页的网页控制、电脑控制、文档读写、画布控制与媒体生成五组：分组标题中的开关读取并写入
 * `browserEnabled` / `desktopEnabled` / `officeEnabled` / `mediaEnabled`。
 *
 * 覆盖范围：`ModulesSettings.tsx` 的分组标题开关、工具行分组与「会话读取」组的自动压缩比例滑块、
 * `OnOff.tsx` 的两项开关。
 *
 * 「字段缺失视为启用」由本文件与 `server/src/desktop/assembly.test.ts` 分别锁定一端：
 * 本文件锁定界面显示，后者锁定工具是否注册。两端判据必须一致，否则界面显示
 * 「启用」而模型没有这组工具。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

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

/** 「会话读取」组中某一档的滑块。 */
function sliderOf(host: HTMLElement, label: string): HTMLInputElement | null {
  return host.querySelector<HTMLInputElement>(`input[type="range"][aria-label="${label}"]`)
}

/** 设置滑块的值并发出事件。`input` 冒泡到 Solid 在文档上的委托监听，`change` 直接绑定在元素上。 */
function slide(input: HTMLInputElement, type: 'input' | 'change', value: number) {
  input.value = String(value)
  input.dispatchEvent(new Event(type, { bubbles: true }))
}

test('自动压缩比例：三档滑块的范围取自分档定义，拖动中只更新读数，松开时写入一次', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { config, reloadConfig } = await import('./configStore.ts')
  const { ModulesSettings } = await import('./ModulesSettings.tsx')

  let stored: Record<string, unknown> = { providers: {}, compactPercent: { small: 70 } }
  let puts = 0
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/tools') return TOOLS as T
    if (path === '/api/config' && init?.method === 'PUT') {
      puts++
      stored = (JSON.parse(String(init.body)) as { config: Record<string, unknown> }).config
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
  await reloadConfig()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModulesSettings />, host as unknown as HTMLElement)
  try {
    expect(await until(() => sliderOf(host, '256K') !== null)).toBe(true)
    expect(host.textContent).toContain('compactPercent')
    expect(host.textContent).not.toContain('TRIGGER_RATIO')
    const ranges = ['1M', '500K', '256K'].map((label) => {
      const input = sliderOf(host, label)!
      return [label, input.min, input.max, input.step, input.value]
    })
    expect(ranges).toEqual([
      ['1M', '30', '80', '5', '80'],
      ['500K', '30', '80', '5', '80'],
      ['256K', '60', '80', '5', '70'],
    ])

    const large = sliderOf(host, '1M')!
    const readout = () => large.parentElement?.querySelector('.personal-slider-value')?.textContent
    slide(large, 'input', 60)
    slide(large, 'input', 50)
    expect(readout()).toBe('50%')
    expect(puts).toBe(0)

    slide(large, 'change', 50)
    expect(config()?.compactPercent).toEqual({ small: 70, large: 50 })
    expect(await until(() => puts === 1)).toBe(true)
    expect(stored.compactPercent).toEqual({ small: 70, large: 50 })
    expect(readout()).toBe('50%')

    const idleSwitch = host.querySelector(
      'input[role="switch"][aria-label="闲时压缩"]',
    ) as HTMLInputElement | null
    expect(idleSwitch).not.toBeNull()
    expect(idleSwitch!.checked).toBe(false)
    idleSwitch!.checked = true
    idleSwitch!.dispatchEvent(new Event('change', { bubbles: true }))
    expect(await until(() => puts === 2)).toBe(true)
    expect(stored.idleCompaction).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})
