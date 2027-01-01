/** 覆盖安卓宿主的工具目录、扩展、授权文件与项目边界。此处只模拟平台判据，不替代 APK 验收。 */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, ToolRegistry } from '@qywork/agent'
import { detectClis } from '@qywork/team'
import {
  commandShell,
  McpConfigPort,
  MobileOfficePort,
  MobilePythonPort,
  PetPort,
  PluginPort,
  registerBuiltinTools,
  registerToolCatalog,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
  SquarePort,
} from '@qywork/tools'
import { loadScopedMcpConfig } from './extensions.ts'
import { buildSystemPrompt } from './prompt.ts'

test('安卓仅开放项目文件与已授权的只读附件，不向模型提供宿主执行入口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mobile-'))
  const workspaceRoot = join(dir, 'workspace')
  const file = join(dir, 'attach.txt')
  const outside = join(dir, 'sibling.txt')
  await mkdir(join(workspaceRoot, '.agents'), { recursive: true })
  await writeFile(
    join(workspaceRoot, '.agents', 'mcp.json'),
    JSON.stringify({ mcpServers: { local: { command: 'example' } } }),
  )
  await writeFile(file, 'attachment')
  await writeFile(outside, 'private')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    const prompt = buildSystemPrompt(new Set(['browser_tabs', 'view_office']))
    expect(prompt).toContain('交还后重新观察')
    expect(prompt).not.toContain('登录状态保存在应用的浏览器配置中')
    expect(prompt).toContain('不支持查看 PDF')
    const registry = new ToolRegistry()
    registerToolCatalog(registry, ['image'])
    const tools = registry.list().map((spec) => spec.name)
    expect(tools).toContain('read_file')
    expect(tools).toContain('write_file')
    for (const name of [
      'write_mcp_server',
      'enable_mcp_server',
      'move_mcp_server',
      'square',
      'read_git',
    ])
      expect(tools).toContain(name)
    const none = new ToolRegistry()
    registerBuiltinTools(none)
    expect(none.has('write_mcp_server')).toBe(false)
    expect(none.has('square')).toBe(false)
    expect(none.has('write_office')).toBe(false)
    expect(none.has('run_python')).toBe(false)
    const py = new ToolRegistry()
    const isolated = new Ports([
      provide(MobilePythonPort, {
        async run() {
          throw Error('注册不应启动进程')
        },
      }),
    ])
    registerBuiltinTools(py, isolated)
    expect(py.has('run_python')).toBe(true)
    const assistant = new ToolRegistry()
    registerBuiltinTools(assistant, isolated, { member: true })
    expect(assistant.has('run_python')).toBe(false)
    const catalog = new ToolRegistry()
    registerToolCatalog(catalog, null, { python: true })
    expect(catalog.has('run_python')).toBe(true)
    for (const name of ['run_command', 'background_command', 'install_plugin']) {
      expect(py.has(name)).toBe(false)
      expect(catalog.has(name)).toBe(false)
    }
    const docs = new ToolRegistry()
    registerBuiltinTools(docs, new Ports([provide(MobileOfficePort, { enabled: () => true })]))
    expect(docs.has('write_office')).toBe(true)
    expect(docs.has('view_office')).toBe(false)
    expect(docs.has('export_office_pdf')).toBe(false)
    expect(docs.has('run_command')).toBe(false)
    expect(docs.has('run_python')).toBe(false)
    const account = new ToolRegistry()
    registerBuiltinTools(account, new Ports([provide(SquarePort, {} as SquarePort)]))
    expect(account.has('square')).toBe(true)
    expect(account.has('write_mcp_server')).toBe(false)
    const member = new ToolRegistry()
    registerBuiltinTools(member, new Ports([provide(SquarePort, {} as SquarePort)]), {
      member: true,
    })
    expect(member.has('square')).toBe(false)
    const libraries = new ToolRegistry()
    registerBuiltinTools(
      libraries,
      new Ports([provide(PetPort, {} as PetPort), provide(PluginPort, {} as PluginPort)]),
    )
    expect(libraries.has('pet')).toBe(false)
    expect(libraries.has('install_plugin')).toBe(false)
    const mcp = new ToolRegistry()
    registerBuiltinTools(mcp, new Ports([provide(McpConfigPort, {} as McpConfigPort)]))
    expect(mcp.has('write_mcp_server')).toBe(true)
    expect(mcp.has('square')).toBe(false)
    expect(mcp.has('run_python')).toBe(false)
    expect(JSON.stringify(mcp.get('write_mcp_server')?.parameters)).not.toContain('stdio')
    expect(await detectClis({ PATH: dir })).toEqual([])
    for (const name of [
      'run_command',
      'run_python',
      'background_command',
      'export_office_pdf',
      'install_plugin',
      'pet',
      'desktop_windows',
      'view_office',
    ])
      expect(tools).not.toContain(name)
    expect(none.has('browser_tabs')).toBe(false)
    expect(none.has('export_timeline')).toBe(false)
    expect(commandShell()).toBeNull()
    expect(await loadScopedMcpConfig(workspaceRoot)).toMatchObject({ servers: {}, pending: [] })
    const roots = rootsOf({
      workspaceRoot,
      additionalDirectories: [dir],
      readOnlyRoots: [file],
      unrestrictedPaths: true,
    })
    expect(await resolveInWorkspace(roots, file, { mustExist: true })).toBe(file)
    expect(await resolveWritablePath(roots, 'inside.txt')).toBe(join(workspaceRoot, 'inside.txt'))
    await expect(resolveInWorkspace(roots, outside)).rejects.toThrow('超出项目范围')
    await expect(resolveWritablePath(roots, file)).rejects.toThrow('超出项目范围')
    await expect(resolveWritablePath(roots, '../other.txt')).rejects.toThrow('超出项目范围')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
