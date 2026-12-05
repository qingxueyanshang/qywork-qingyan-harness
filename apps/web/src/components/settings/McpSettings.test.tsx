/**
 * 设置页「MCP」：已连接 / 未连接分组归并、空态展示与删除交互。
 *
 * 覆盖范围：`McpSettings.tsx` 的列表过滤、失败合并、空态判定与删除动作。
 *
 * 原始失败形状：全局层配置了一个启动失败的 server，前端 `missing()` 未排除已在 `failures()`
 * 中的项，导致「未连接」下出现一空一错两张同名卡片；同时上方空态框重复渲染「导入」「新增」按钮，
 * 且卡片上没有删除入口。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { McpPayload } from '../../lib/store/index.ts'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

function click(el: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (el as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) delegated.call(el, event)
  else el.dispatchEvent(event)
}

async function until(ok: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (ok()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return ok()
}

function basePayload(over: Partial<McpPayload> = {}): McpPayload {
  return {
    configPath: '.agents/mcp.json',
    files: [
      { scope: 'project', path: '/ws/.agents/mcp.json' },
      { scope: 'global', path: '/home/.qywork/mcp.json' },
    ],
    servers: [],
    failures: [],
    configured: [],
    error: null,
    ...over,
  }
}

async function mount(
  initial: McpPayload,
  options: {
    initialScope?: 'project' | 'global'
    onDelete?: (path: string) => Promise<{ ok: boolean }>
  } = {},
) {
  const { render } = await import('solid-js/web')
  const { writeSession } = await import('../../lib/session.ts')
  const store = await import('../../lib/store/index.ts')
  const { default: McpSettings } = await import('./McpSettings.tsx')

  sessionStorage.clear()
  writeSession('qywork.settings.mcp.scope', options.initialScope)

  let payload = initial
  const calls: { path: string; method: string }[] = []
  const previousApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ path, method })
    if (path === '/api/mcp' && method === 'GET') return payload as T
    if (path.startsWith('/api/mcp/') && method === 'DELETE') {
      if (options.onDelete) return (await options.onDelete(path)) as T
      return { ok: true } as T
    }
    throw new Error(`unexpected ${method} ${path}`)
  }

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <McpSettings />, host as unknown as HTMLElement)
  await until(() => host.querySelector('.scope-tabs') !== null)

  const cards = () =>
    Array.from(host.querySelectorAll<HTMLElement>('.entry-card')).map((el) => ({
      name: el.querySelector('.entry-name')?.textContent ?? '',
      desc: el.querySelector('.entry-desc')?.textContent ?? '',
      extras: Array.from(el.querySelectorAll<HTMLElement>('.entry-extra')).map(
        (e) => e.textContent ?? '',
      ),
      deleteBtn: el.querySelector<HTMLButtonElement>('button[aria-label^="删除 MCP 服务 "]'),
    }))

  const switchTab = (label: '全局' | '项目') => {
    const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('.scope-tab')).find(
      (b) => b.textContent?.trim() === label,
    )
    if (!tab) throw new Error(`missing tab ${label}`)
    click(tab)
  }

  return {
    host,
    calls,
    cards,
    switchTab,
    setPayload: (next: McpPayload) => {
      payload = next
    },
    sections: () =>
      Array.from(host.querySelectorAll<HTMLElement>('.settings-block-head h3')).map(
        (h) => h.textContent ?? '',
      ),
    notices: () =>
      Array.from(host.querySelectorAll<HTMLElement>('.settings-notices')).map(
        (n) => n.textContent ?? '',
      ),
    done: () => {
      dispose()
      host.remove()
      store.client.api = previousApi
      writeSession('qywork.settings.mcp.scope', undefined)
      sessionStorage.clear()
    },
  }
}

test('连接失败的服务只渲染一张卡片，不显示空态框，且可点击删除', async () => {
  const page = await mount(
    basePayload({
      configured: [{ name: 'broken', scope: 'global' }],
      failures: [{ server: 'broken', reason: 'MCP server 退出 code=1: missing API key' }],
    }),
    {
      initialScope: 'global',
      onDelete: async () => {
        page.setPayload(basePayload())
        return { ok: true }
      },
    },
  )
  try {
    expect(page.sections()).toEqual(['未连接'])
    expect(page.host.querySelector('.empty-box')).toBeNull()
    const list = page.cards()
    expect(list).toHaveLength(1)
    expect(list[0]?.name).toBe('broken')
    expect(list[0]?.extras).toEqual(['MCP server 退出 code=1: missing API key'])
    expect(list[0]?.deleteBtn).not.toBeNull()

    click(list[0]?.deleteBtn as HTMLButtonElement)
    expect(await until(() => page.cards().length === 0)).toBe(true)
    expect(
      page.calls.some((c) => c.method === 'DELETE' && c.path === '/api/mcp/broken?scope=global'),
    ).toBe(true)
    expect(page.host.querySelector('.empty-box')?.textContent).toContain('暂无服务')
    // 空态框内不重复放置「导入」「新增」按钮。
    expect(page.host.querySelectorAll('.empty-box button')).toHaveLength(0)
  } finally {
    page.done()
  }
})

test('停用与待确认服务各自只显示一张卡片，同名全局已连接服务不遮蔽项目层待确认项', async () => {
  const page = await mount(
    basePayload({
      servers: [
        {
          name: 'demo',
          scope: 'global',
          serverInfo: {},
          protocolVersion: '2025-06-18',
          unsupported: [],
          tools: [{ name: 'ping', description: '' }],
        },
      ],
      configured: [
        { name: 'demo', scope: 'global' },
        { name: 'off', scope: 'global', disabled: true },
        { name: 'demo', scope: 'project', pendingCommand: 'npx demo-mcp' },
      ],
    }),
    { initialScope: 'global' },
  )
  try {
    expect(page.sections()).toEqual(['已连接', '未连接'])
    const globalCards = page.cards()
    expect(globalCards.map((c) => [c.name, c.extras])).toEqual([
      ['demo', ['ping']],
      ['off', ['已停用']],
    ])

    page.switchTab('项目')
    expect(await until(() => page.cards().length === 1)).toBe(true)
    const projectCards = page.cards()
    expect(projectCards[0]?.name).toBe('demo')
    expect(projectCards[0]?.desc).toBe('npx demo-mcp')
    expect(projectCards[0]?.extras).toEqual(['未启用'])
    expect(projectCards[0]?.deleteBtn).not.toBeNull()
  } finally {
    page.done()
  }
})

test('已连接服务的工具重名报错归入对应卡片，与顶层重复的配置文件报错不重复渲染', async () => {
  const page = await mount(
    basePayload({
      servers: [
        {
          name: 'docs',
          scope: 'project',
          serverInfo: {},
          protocolVersion: '2025-06-18',
          unsupported: [],
          tools: [{ name: 'read', description: '' }],
        },
      ],
      configured: [{ name: 'docs', scope: 'project' }],
      failures: [
        { server: 'docs', reason: '工具名冲突：mcp__docs__dup' },
        { server: '.agents/mcp.json', reason: '配置文件解析失败' },
        { server: 'cleanup', reason: '旧连接关闭失败' },
      ],
      error: '配置文件解析失败',
    }),
    { initialScope: 'project' },
  )
  try {
    expect(page.notices()).toEqual(['配置文件解析失败'])
    expect(page.sections()).toEqual(['已连接', '未连接'])
    const list = page.cards()
    expect(list).toHaveLength(2)
    expect(list[0]?.name).toBe('docs')
    expect(list[0]?.extras).toEqual(['read', '工具名冲突：mcp__docs__dup'])
    expect(list[0]?.deleteBtn).not.toBeNull()
    // 无法归属到具体已配置服务的失败照常展示，不提供删除按钮。
    expect(list[1]?.name).toBe('cleanup')
    expect(list[1]?.extras).toEqual(['旧连接关闭失败'])
    expect(list[1]?.deleteBtn).toBeNull()
  } finally {
    page.done()
  }
})

test('删除失败时显示报错且保留原卡片', async () => {
  const page = await mount(
    basePayload({
      configured: [{ name: 'broken', scope: 'global' }],
      failures: [{ server: 'broken', reason: '启动失败' }],
    }),
    {
      initialScope: 'global',
      onDelete: async () => {
        throw new Error('mcp.json 无法解析')
      },
    },
  )
  try {
    click(page.cards()[0]?.deleteBtn as HTMLButtonElement)
    expect(await until(() => page.notices().length === 1)).toBe(true)
    expect(page.notices()[0]).toContain('mcp.json 无法解析')
    expect(page.cards()).toHaveLength(1)
  } finally {
    page.done()
  }
})
