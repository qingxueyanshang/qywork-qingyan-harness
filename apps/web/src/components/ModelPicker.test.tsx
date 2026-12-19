/**
 * 推理等级选择器的产品边界：不支持时没有入口；支持时只能选择真实的强度档位。
 * 覆盖 ModelPicker、ModeChip 与输入区工具栏的窄屏样式。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ activeConversation: null, conversations: [], busyConversations: [], views: {} })
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

function click(button: HTMLButtonElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (button as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) delegated.call(button, event)
  else button.dispatchEvent(event)
}

test('不支持时隐藏；支持时只显示并保存真实强度档位', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { ModelPicker } = await import('./ModelPicker.tsx')
  const originalApi = store.client.api
  let saved: Record<string, unknown> | null = null
  const catalog = {
    active: { provider: 'p', model: 'plain' },
    library: [],
    providers: [
      {
        name: 'p',
        models: [
          {
            id: 'plain',
            label: 'plain',
            effortLevels: [],
            effort: null,
            currency: 'USD',
            vision: null,
            video: false,
            known: true,
          },
          {
            id: 'reasoning',
            label: 'reasoning',
            effortLevels: ['low', 'high'],
            effort: 'high',
            currency: 'USD',
            vision: null,
            video: false,
            known: true,
          },
        ],
      },
    ],
  }
  const config = {
    active: { provider: 'p', model: 'reasoning' },
    providers: {
      p: {
        kind: 'openai_chat_completions',
        hasApiKey: true,
        models: { plain: {}, reasoning: { effort: 'high' } },
      },
    },
  }

  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models') return catalog as T
    if (path === '/api/config' && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body)) as Record<string, unknown>
      catalog.providers[0]!.models[1]!.effort = 'low'
      return { ok: true } as T
    }
    if (path === '/api/config') {
      return {
        path: 'config.json',
        config,
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      } as T
    }
    throw new Error(`unexpected ${path}`)
  }

  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider: 'p', model: 'plain' } as never],
    busyConversations: [],
    views: {},
  })
  await store.reloadModelCatalog()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelPicker />, host as unknown as HTMLElement)
  try {
    click(host.querySelector('.mode-chip') as HTMLButtonElement)
    expect(host.textContent).not.toContain('推理等级')
    expect(host.textContent).not.toContain('不支持')

    store.setState('conversations', 0, 'model', 'reasoning')
    expect(host.textContent).toContain('推理等级')
    const effortEntry = Array.from(host.querySelectorAll<HTMLButtonElement>('.model-entry')).find(
      (button) => button.textContent?.includes('推理等级'),
    )!
    click(effortEntry)
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('.model-sub .model-item')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['low', 'high'])
    expect(host.textContent).not.toContain('none')

    const low = Array.from(host.querySelectorAll<HTMLButtonElement>('.model-item')).find(
      (button) => button.textContent === 'low',
    )!
    click(low)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(saved).not.toBeNull()
    const body = saved as unknown as { config: typeof config }
    expect(body.config.providers.p.models.reasoning.effort).toBe('low')
  } finally {
    dispose()
    store.client.api = originalApi
    host.remove()
  }
})

test('窄屏下分组型号与档位保持单行，两种权限模式均只显示图标且可双向切换', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { ModeChip } = await import('./ModeChip.tsx')
  const { ModelPicker } = await import('./ModelPicker.tsx')
  const { happyDOM } = window as unknown as import('happy-dom').Window
  const width = window.innerWidth
  const { api, send } = store.client
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
  const host = document.createElement('div')
  const model = { id: 'a', label: '模型 A', group: { id: 'g', name: '分组' }, effort: 'high' }
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  store.client.api = async <T,>() => ({ providers: [{ name: 'p', models: [model] }] }) as T
  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider: 'p', model: model.id, mode: 'full' } as never],
  })
  await store.reloadModelCatalog()
  document.body.append(host)
  const dispose = render(
    () => (
      <div class="composer-bar">
        <ModeChip />
        <ModelPicker />
      </div>
    ),
    host,
  )
  try {
    happyDOM.setViewport({ width: 390 })
    document.head.append(style)
    const access = host.querySelector<HTMLButtonElement>('.access')!
    const text = access.querySelector('span')!
    expect(access.getAttribute('aria-label')).toBe('完全访问')
    expect(access.querySelector('svg')).not.toBeNull()
    expect(getComputedStyle(text).display).toBe('none')
    expect(getComputedStyle(host.querySelector('.truncate')!).whiteSpace).toBe('nowrap')
    expect(getComputedStyle(host.querySelector('.model-chip-effort')!).whiteSpace).toBe('nowrap')
    click(access)
    expect(commands).toEqual([{ type: 'conversation.setMode', conversationId: 'cv', mode: 'auto' }])
    store.setState('conversations', 0, 'mode', 'auto')
    expect(access.getAttribute('aria-label')).toBe('自动审批')
    expect(access.querySelector('svg')).not.toBeNull()
    expect(getComputedStyle(text).display).toBe('none')
    click(access)
    expect(commands.at(-1)).toEqual({
      type: 'conversation.setMode',
      conversationId: 'cv',
      mode: 'full',
    })

    // happy-dom 切换视口后需重新挂载样式表以更新媒体查询。
    style.remove()
    happyDOM.setViewport({ width: 821 })
    document.head.append(style)
    expect(text.textContent).toBe('自动审批')
    expect(getComputedStyle(text).display).not.toBe('none')
    store.setState('conversations', 0, 'mode', 'full')
    expect(text.textContent).toBe('完全访问')
    expect(getComputedStyle(text).display).not.toBe('none')
  } finally {
    dispose()
    host.remove()
    style.remove()
    happyDOM.setViewport({ width })
    store.client.api = api
    store.client.send = send
  }
})

test('未配置任何模型时 chip 显示「选择模型」，模型面板给出前往设置的引导', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { ModelPicker } = await import('./ModelPicker.tsx')
  const originalApi = store.client.api

  // 出厂状态：没有 active，也没有任何接口。
  const catalog = { library: [], providers: [] as unknown[] }
  store.client.api = async <T,>(path: string) => {
    if (path === '/api/models') return catalog as T
    throw new Error(`unexpected ${path}`)
  }
  // 会话的 provider/model 为空串：服务端在未配置模型时以此创建会话。
  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider: '', model: '' } as never],
    busyConversations: [],
    views: {},
  })
  await store.reloadModelCatalog()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelPicker />, host as unknown as HTMLElement)
  try {
    const chip = host.querySelector('.mode-chip') as HTMLButtonElement
    expect(chip.textContent).toContain('选择模型')
    // 未在运行且有会话 → 入口可点击，不是无效按钮。
    expect(chip.disabled).toBe(false)

    click(chip)
    const modelEntry = Array.from(host.querySelectorAll<HTMLButtonElement>('.model-entry')).find(
      (button) => button.textContent?.includes('模型'),
    )!
    click(modelEntry)
    expect(host.textContent).toContain('尚未配置模型')
    // 没有任何档位的模型不显示「推理等级」入口。
    expect(host.textContent).not.toContain('推理等级')
    const { placeBrowserView, parkBrowserView } = await import('../lib/browser.ts')
    const menu = host.querySelector<HTMLElement>('.model-menu')!
    const sub = host.querySelector<HTMLElement>('.model-sub')!
    menu.getBoundingClientRect = () => new DOMRect(440, 404, 212, 47)
    Object.defineProperty(sub, 'offsetWidth', { value: 240 })
    try {
      placeBrowserView('browser', { x: 743, y: 105, width: 537, height: 715 })
      expect(sub.classList.contains('open-left')).toBe(true)
      placeBrowserView('html', { x: 952, y: 105, width: 328, height: 715 })
      expect(sub.classList.contains('open-left')).toBe(false)
      menu.getBoundingClientRect = () => new DOMRect(208, 404, 212, 47)
      placeBrowserView('browser', { x: 511, y: 105, width: 769, height: 715 })
      expect(sub.classList.contains('open-above')).toBe(true)
    } finally {
      parkBrowserView()
    }
    expect(sub.classList.contains('open-above')).toBe(false)
    window.dispatchEvent(new Event('blur'))
    expect(host.querySelector('.model-menu')).toBeNull()
  } finally {
    dispose()
    store.client.api = originalApi
    host.remove()
  }
})

/** 原始失败形状：会话所用的云端型号下架后，模型目录去掉了这一行，选择器显示的是型号的对外编号。 */
test('会话所用的型号已下架：显示名称并标出「（已下架）」，模型面板不列为可选', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { ModelPicker } = await import('./ModelPicker.tsx')
  const originalApi = store.client.api
  const row = (id: string, label: string) => ({
    id,
    label,
    effortLevels: [],
    effort: null,
    currency: 'USD',
    vision: null,
    video: false,
    known: false,
  })
  const catalog = {
    library: [],
    providers: [
      {
        name: 'qywork',
        models: [
          row('qy-e0786e2614754b92', 'Claude Opus 5.5'),
          { ...row('qy-b041c7d2e5f60918', 'Claude Opus 5.5'), delisted: true },
        ],
      },
    ],
  }
  store.client.api = async <T,>(path: string) => {
    if (path === '/api/models') return catalog as T
    throw new Error(`unexpected ${path}`)
  }
  store.setState({
    activeConversation: 'cv',
    conversations: [{ id: 'cv', provider: 'qywork', model: 'qy-b041c7d2e5f60918' } as never],
    busyConversations: [],
    views: {},
  })
  await store.reloadModelCatalog()

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelPicker />, host as unknown as HTMLElement)
  try {
    const chip = host.querySelector('.mode-chip') as HTMLButtonElement
    expect(chip.textContent).toContain('Claude Opus 5.5（已下架）')
    expect(chip.textContent).not.toContain('qy-b041c7d2e5f60918')
    click(chip)
    const modelEntry = Array.from(host.querySelectorAll<HTMLButtonElement>('.model-entry')).find(
      (button) => button.textContent?.includes('模型'),
    )!
    click(modelEntry)
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('.model-sub .model-item')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['Claude Opus 5.5自定义'])
  } finally {
    dispose()
    store.client.api = originalApi
    host.remove()
  }
})

/** 原始失败形状：切换推理等级时整份写回不带版本号，读取与写入之间的云端同步被覆盖。 */
test('切换推理等级带读取时的版本号；配置已被其他写入方修改时按最新配置重放', async () => {
  const store = await import('../lib/store/index.ts')
  const { ApiError } = await import('../lib/client.ts')
  const originalApi = store.client.api
  const versions = ['v1', 'v2']
  const puts: { baseVersion?: string; config: { providers: Record<string, unknown> } }[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models') return { library: [], providers: [] } as T
    if (path === '/api/config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as (typeof puts)[number]
      puts.push(body)
      if (body.baseVersion === 'v1') throw new ApiError(409, path, '{"error":"conflict"}')
      return { ok: true } as T
    }
    if (path === '/api/config') {
      const version = versions.shift() ?? 'v2'
      return {
        path: 'config.json',
        version,
        config: {
          providers: {
            p: { kind: 'openai_chat_completions', hasApiKey: true, models: { m: {} } },
            // 第二次读取时多出的接口代表期间由云端同步写入的内容。
            ...(version === 'v2'
              ? { qywork: { kind: 'anthropic_messages', hasApiKey: true, models: { x: {} } } }
              : {}),
          },
        },
        notices: [],
        problems: [],
        defaultEnvAllowList: [],
      } as T
    }
    throw new Error(`unexpected ${path}`)
  }
  try {
    await store.setEffort('p', 'm', 'high')
    expect(puts.map((p) => p.baseVersion)).toEqual(['v1', 'v2'])
    expect(Object.keys(puts[1]!.config.providers)).toEqual(['p', 'qywork'])
    expect(puts[1]!.config.providers.p).toMatchObject({ models: { m: { effort: 'high' } } })
  } finally {
    store.client.api = originalApi
  }
})
