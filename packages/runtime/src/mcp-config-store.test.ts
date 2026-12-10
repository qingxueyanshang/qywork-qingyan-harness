/** 覆盖 MCP 配置写入端口、模型工具的跨项目保存回执与项目审批隔离。 */
import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ports, provide, ToolRegistry } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { McpConfigPort, ProjectTargetPort, registerBuiltinTools } from '@qywork/tools'
import { loadScopedMcpConfig } from './extensions.ts'
import { makeMcpConfigPort } from './mcp-config-store.ts'

async function workspace(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)))
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const before = process.env.QYWORK_HOME
  const home = await workspace('qywork-mcp-config-home-')
  process.env.QYWORK_HOME = home
  try {
    return await fn(home)
  } finally {
    if (before === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = before
  }
}

async function servers(file: string): Promise<Record<string, unknown>> {
  const root = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  return (root.servers ?? root.mcpServers ?? {}) as Record<string, unknown>
}

describe('MCP 配置写入与迁移', () => {
  test('跨项目保存只改目标文件，同名同内容也不沿用当前项目的批准', async () => {
    await withTempHome(async (home) => {
      const current = await workspace('qywork-mcp-current-')
      const target = await workspace('qywork-mcp-target-')
      const port = makeMcpConfigPort(current)
      const ports = new Ports([
        provide(McpConfigPort, port),
        provide(ProjectTargetPort, { registeredRoot: (path) => (path === target ? target : null) }),
      ])
      const registry = new ToolRegistry()
      registerBuiltinTools(registry, ports)
      const config = { command: 'fixture-command', enabled: false }
      const args = { name: 'docs', config_json: config, target_project: target }
      const ctx = { ...baseCtx('rn'), workspaceRoot: current, port: ports.get, emit: () => {} }
      const full: typeof ctx = {
        ...ctx,
        requestPermission: async () => ({ allowed: true, unrestrictedPaths: true }),
      }
      const write = (overrides: Record<string, unknown> = {}, context = full) =>
        registry.execute('write_mcp_server', { ...args, ...overrides }, context)
      const targetFile = join(target, '.agents', 'mcp.json')
      const currentFile = join(current, '.agents', 'mcp.json')
      const approvalsFile = join(home, 'mcp-approvals.json')
      const local = await write({ target_project: current }, ctx)
      expect(local.status).toBe('success')
      expect(local.data).toHaveProperty('activation')
      const currentBytes = await readFile(currentFile)
      const approvedBytes = await readFile(approvalsFile)

      for (const rejected of [
        await write({}, ctx),
        await write({ target_project: join(target, 'unregistered') }),
        await write({ scope: 'global' }),
        await write({ target_project: current, scope: 'global' }),
        await write({ target_project: 'relative' }),
        await write({
          config_json: { command: 'fixture-command', url: 'https://example.com/mcp' },
        }),
      ])
        expect(rejected.status).toBe('failure')
      expect(await Bun.file(targetFile).exists()).toBe(false)

      const saved = await write()
      expect(saved.status).toBe('success')
      expect(saved.message).toContain(targetFile)
      expect(saved.message).toContain('仅保存配置')
      expect(saved.data).toMatchObject({
        saved: true,
        savedOnly: true,
        replaced: false,
        path: targetFile,
        target_project: target,
      })
      expect(saved.data).not.toHaveProperty('activation')
      expect(await servers(targetFile)).toEqual({ docs: config })
      const targetConfig = await loadScopedMcpConfig(target)
      expect(targetConfig.servers).toEqual({})
      expect(targetConfig.pending.map((item) => item.name)).toEqual(['docs'])
      expect((await loadScopedMcpConfig(current)).servers).toHaveProperty('docs')
      const updated = await write({ config_json: { command: 'another-fixture', enabled: false } })
      expect(updated.data).toMatchObject({ savedOnly: true, replaced: true, path: targetFile })
      expect(await servers(targetFile)).toHaveProperty('docs.command', 'another-fixture')
      expect(await readFile(approvalsFile)).toEqual(approvedBytes)
      expect(await readFile(currentFile)).toEqual(currentBytes)
      expect(await Bun.file(join(home, 'mcp.json')).exists()).toBe(false)
    })
  })

  test('不同会话写入同一目标时保留两项配置，无法解析目标文件时保留原文', async () => {
    await withTempHome(async () => {
      const target = await workspace('qywork-mcp-target-')
      const file = join(target, '.agents', 'mcp.json')
      const ports = await Promise.all(
        ['a', 'b'].map(async () => makeMcpConfigPort(await workspace('qywork-mcp-current-'))),
      )
      const write = (port: McpConfigPort, name: string) =>
        port.writeServer({
          targetProject: target,
          scope: 'project',
          name,
          configJson: '{"command":"fixture","enabled":false}',
        })
      const results = await Promise.all(ports.map((port, i) => write(port, `docs${i}`)))
      expect(results.every((r) => r.ok && r.savedOnly)).toBe(true)
      expect(Object.keys(await servers(file)).sort()).toEqual(['docs0', 'docs1'])
      await writeFile(file, '{')
      expect((await write(ports[0]!, 'docs0')).ok).toBe(false)
      expect(await readFile(file, 'utf8')).toBe('{')
    })
  })

  test('显式目标的配置文件或父目录链接指向项目外时拒绝保存', async () => {
    await withTempHome(async (home) => {
      const port = makeMcpConfigPort(await workspace('qywork-mcp-current-'))
      const globalFile = join(home, 'mcp.json')
      const initial = '{"servers":{}}'
      await writeFile(globalFile, initial)
      for (const linkFile of [true, false]) {
        const target = await workspace('qywork-mcp-target-')
        const dir = join(target, '.agents')
        if (linkFile) {
          await mkdir(dir)
          await symlink(globalFile, join(dir, 'mcp.json'), 'file')
        } else {
          await symlink(home, dir, 'junction')
        }
        const result = await port.writeServer({
          targetProject: target,
          name: 'docs',
          scope: 'project',
          configJson: '{"command":"fixture","enabled":false}',
        })
        expect(result.ok).toBe(false)
        expect(await readFile(globalFile, 'utf8')).toBe(initial)
        expect(await readFile(join(dir, 'mcp.json'), 'utf8')).toBe(initial)
      }
      expect(await Bun.file(join(home, 'mcp-approvals.json')).exists()).toBe(false)
    })
  })

  test('明确指定 global 时只写入全局 mcp.json', async () => {
    await withTempHome(async (home) => {
      const root = await workspace('qywork-mcp-config-ws-')
      const port = makeMcpConfigPort(root)
      const result = await port.writeServer({
        name: 'docs',
        configJson: JSON.stringify({ url: 'https://example.com/mcp', enabled: false }),
        scope: 'global',
      })
      expect(result.ok).toBe(true)
      expect(await servers(join(home, 'mcp.json'))).toHaveProperty('docs')
      expect(await Bun.file(join(root, '.agents', 'mcp.json')).exists()).toBe(false)
    })
  })

  test('迁移成功后删除来源层的配置，只保留目标层', async () => {
    await withTempHome(async (home) => {
      const root = await workspace('qywork-mcp-config-ws-')
      const port = makeMcpConfigPort(root)
      await port.writeServer({
        name: 'local',
        configJson: JSON.stringify({ command: 'bun', args: ['x.ts'], enabled: false }),
        scope: 'project',
      })
      const moved = await port.moveServer({
        name: 'local',
        fromScope: 'project',
        toScope: 'global',
      })
      expect(moved.ok).toBe(true)
      expect(await servers(join(root, '.agents', 'mcp.json'))).not.toHaveProperty('local')
      expect(await servers(join(home, 'mcp.json'))).toHaveProperty('local')
    })
  })

  test('目标层存在同名服务时拒绝迁移，两层原配置均不修改', async () => {
    await withTempHome(async (home) => {
      const root = await workspace('qywork-mcp-config-ws-')
      const port = makeMcpConfigPort(root)
      await port.writeServer({
        name: 'same',
        configJson: JSON.stringify({ command: 'project-command', enabled: false }),
        scope: 'project',
      })
      await port.writeServer({
        name: 'same',
        configJson: JSON.stringify({ command: 'global-command', enabled: false }),
        scope: 'global',
      })
      const moved = await port.moveServer({
        name: 'same',
        fromScope: 'project',
        toScope: 'global',
      })
      expect(moved.ok).toBe(false)
      expect(await servers(join(root, '.agents', 'mcp.json'))).toHaveProperty('same')
      expect(await servers(join(home, 'mcp.json'))).toHaveProperty('same')
    })
  })
})
