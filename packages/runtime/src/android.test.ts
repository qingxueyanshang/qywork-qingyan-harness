/** 覆盖安卓宿主的工具目录、扩展、授权文件与项目边界。此处只模拟平台判据，不替代 APK 验收。 */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolRegistry } from '@qywork/agent'
import {
  commandShell,
  registerToolCatalog,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
} from '@qywork/tools'
import { loadScopedMcpConfig } from './extensions.ts'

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
    const registry = new ToolRegistry()
    registerToolCatalog(registry, ['image'])
    const tools = registry.list().map((spec) => spec.name)
    expect(tools).toContain('read_file')
    expect(tools).toContain('write_file')
    for (const name of [
      'run_command',
      'background_command',
      'write_office',
      'install_plugin',
      'write_mcp_server',
      'desktop_windows',
      'browser_tabs',
      'export_timeline',
    ])
      expect(tools).not.toContain(name)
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
