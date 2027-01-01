/**
 * MCP 配置接口：导入、删除与停用状态。
 *
 * 覆盖范围：`api/mcp.ts` 的 `GET /api/mcp`（停用项标记）、`POST /api/mcp/import` 与 `DELETE /api/mcp/:name`。
 *
 * 锁定三种静默失败：它们都不报错，界面也没有任何变化。
 *
 * - 指定了错误的文件（其中无法解析出任何 server）必须返回 422，不能报告导入成功而列表不变。
 * - 同名 server 必须返回 409，不能覆盖：覆盖会删除用户自行配置的条目。
 * - 写回时必须使用本层已在使用的键：解析器同时识别 `servers` 与 `mcpServers`，
 *   但只取其中一个且 `servers` 优先，写错键时合并进来的条目会被整体忽略。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleMcpApi } from './mcp.ts'
import type { ApiRequestDeps } from './types.ts'

const dirs: string[] = []

afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => {})
})

function call(root: string, path: string, init?: RequestInit): Promise<Response | null> {
  const url = new URL(`http://x${path}`)
  return handleMcpApi(url, new Request(url.href, init), {
    workspaceRoot: root,
  } as unknown as ApiRequestDeps)
}

/** 一个工作区及其项目层的 `mcp.json` 路径。 */
async function workspace(): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), 'qywork-mcpws-'))
  dirs.push(root)
  await mkdir(join(root, '.agents'), { recursive: true })
  return { root, file: join(root, '.agents', 'mcp.json') }
}

/** 使用临时目录隔离全局配置根，避免读取或改写本机 `~/.qywork`。 */
async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const before = process.env.QYWORK_HOME
  const home = await mkdtemp(join(tmpdir(), 'qywork-mcphome-'))
  dirs.push(home)
  process.env.QYWORK_HOME = home
  try {
    return await fn(home)
  } finally {
    if (before === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = before
  }
}

/** 放在本机其他位置的现有配置，模拟从其他客户端复制来的配置文件。 */
async function incoming(body: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qywork-mcpsrc-'))
  dirs.push(dir)
  const file = join(dir, 'mcp.json')
  await writeFile(file, JSON.stringify(body), 'utf8')
  return file
}

const ONE = { mcpServers: { fs: { command: 'fixture-disabled', enabled: false } } }
/** 读取写入磁盘的配置。第二层是 server 名到配置的映射，测试只比对这一层。 */
const read = (f: string): Promise<Record<string, Record<string, unknown>>> =>
  readFile(f, 'utf8').then((t) => JSON.parse(t) as Record<string, Record<string, unknown>>)

describe('导入现有的 MCP 配置', () => {
  test('未提供路径时返回 400', async () => {
    const { root } = await workspace()
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({}),
    })
    expect(res!.status).toBe(400)
  })

  test('无法读取指定文件时返回 422', async () => {
    const { root } = await workspace()
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: join(root, 'nope.json') }),
    })
    expect(res!.status).toBe(422)
  })

  test('未解析出任何 server 时拒绝，不报告导入成功而列表不变', async () => {
    const { root, file } = await workspace()
    // 既没有 command 也没有 url，解析器会忽略整个条目。
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming({ mcpServers: { bad: {} } }) }),
    })
    expect(res!.status).toBe(422)
    expect(await readFile(file, 'utf8').catch(() => null)).toBe(null)
  })

  test('本层尚无配置时直接创建', async () => {
    const { root, file } = await workspace()
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming(ONE) }),
    })
    expect(res!.status).toBe(200)
    expect(await res!.json()).toMatchObject({ ok: true, names: ['fs'] })
    expect((await read(file)).mcpServers).toEqual(ONE.mcpServers)
  })

  test('合并到已有配置，原有条目保持不变', async () => {
    const { root, file } = await workspace()
    await writeFile(
      file,
      JSON.stringify({ mcpServers: { old: { command: 'echo', enabled: false } } }),
      'utf8',
    )
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming(ONE) }),
    })
    expect(res!.status).toBe(200)
    expect(Object.keys((await read(file)).mcpServers ?? {})).toEqual(['old', 'fs'])
  })

  test('同名时返回 409，本层配置保持不变', async () => {
    const { root, file } = await workspace()
    const mine = { mcpServers: { fs: { command: '我自己配的' } } }
    await writeFile(file, JSON.stringify(mine), 'utf8')

    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming(ONE) }),
    })
    expect(res!.status).toBe(409)
    expect((await read(file)).mcpServers).toEqual(mine.mcpServers)
  })

  /*
   * 解析器同时识别 `servers` 与 `mcpServers`，但只取其中一个且 `servers` 优先
   * （`packages/mcp/src/load.ts` 的 `obj.servers ?? obj.mcpServers`）。因此本层原文使用
   * `servers` 时，写入 `mcpServers` 等于写入一个永远不会被读取的键：
   * 界面不报任何错误，列表也不变。
   */
  test('本层使用 servers 键时写入 servers，不另建 mcpServers', async () => {
    const { root, file } = await workspace()
    await writeFile(
      file,
      JSON.stringify({ servers: { old: { command: 'echo', enabled: false } } }),
      'utf8',
    )
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming(ONE) }),
    })
    expect(res!.status).toBe(200)
    const saved = await read(file)
    expect(Object.keys(saved.servers ?? {})).toEqual(['old', 'fs'])
    expect(saved.mcpServers).toBeUndefined()
  })

  test('本层原文无法解析时只报错，不覆盖', async () => {
    const { root, file } = await workspace()
    await writeFile(file, '{ 这不是 JSON', 'utf8')
    const res = await call(root, '/api/mcp/import?scope=project', {
      method: 'POST',
      body: JSON.stringify({ path: await incoming(ONE) }),
    })
    expect(res!.status).toBe(422)
    expect(await readFile(file, 'utf8')).toBe('{ 这不是 JSON')
  })
})

test('安卓设置仅返回受支持的 MCP 服务，拒绝本机导入和删除 stdio，保留原文件', async () => {
  await withTempHome(async (home) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const { root, file } = await workspace()
    const local = { command: 'fixture-not-runnable' }
    const probe = { url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'fixture-token' } }
    const off = { ...probe, enabled: false }
    const original = JSON.stringify({ servers: { local, probe, off } })
    await writeFile(file, original)
    await writeFile(join(home, 'mcp.json'), JSON.stringify({ servers: { machine: local } }))
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      const res = await call(root, '/api/mcp')
      const info = await res!.json()
      expect(info).toMatchObject({
        servers: [],
        failures: [],
        configured: [
          { name: 'off', scope: 'project', disabled: true },
          { name: 'probe', scope: 'project', pendingCommand: probe.url },
        ],
      })
      expect(JSON.stringify(info)).not.toContain('fixture-token')
      expect(
        (
          await call(root, '/api/mcp/import', {
            method: 'POST',
            body: JSON.stringify({ path: file }),
          })
        )?.status,
      ).toBe(403)
      expect((await call(root, '/api/mcp/local', { method: 'DELETE' }))?.status).toBe(422)
      expect(await readFile(file, 'utf8')).toBe(original)
      expect((await call(root, '/api/mcp/probe', { method: 'DELETE' }))?.status).toBe(200)
      expect(await read(file)).toEqual({ servers: { local, off } })
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })
})

describe('删除 MCP 配置与停用状态', () => {
  test('删除项目层指定服务时保留其余条目', async () => {
    const { root, file } = await workspace()
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          keep: { command: 'echo', enabled: false },
          drop: { command: 'echo', enabled: false },
        },
      }),
      'utf8',
    )
    const res = await call(root, '/api/mcp/drop?scope=project', { method: 'DELETE' })
    expect(res!.status).toBe(200)
    expect(await res!.json()).toEqual({ ok: true })
    expect(Object.keys((await read(file)).mcpServers ?? {})).toEqual(['keep'])
  })

  test('指定 global 时只删除全局层的服务', async () => {
    await withTempHome(async (home) => {
      const { root, file: projectFile } = await workspace()
      const globalFile = join(home, 'mcp.json')
      await writeFile(
        projectFile,
        JSON.stringify({ mcpServers: { demo: { command: 'echo', enabled: false } } }),
        'utf8',
      )
      await writeFile(
        globalFile,
        JSON.stringify({ mcpServers: { demo: { command: 'echo', enabled: false } } }),
        'utf8',
      )
      const res = await call(root, '/api/mcp/demo?scope=global', { method: 'DELETE' })
      expect(res!.status).toBe(200)
      expect(Object.keys((await read(globalFile)).mcpServers ?? {})).toEqual([])
      expect(Object.keys((await read(projectFile)).mcpServers ?? {})).toEqual(['demo'])
    })
  })

  test('删除不存在的服务或原型链键名时返回 404', async () => {
    const { root, file } = await workspace()
    await writeFile(file, JSON.stringify({ mcpServers: {} }), 'utf8')
    const missing = await call(root, '/api/mcp/nope?scope=project', { method: 'DELETE' })
    expect(missing!.status).toBe(404)
    const proto = await call(root, '/api/mcp/toString?scope=project', { method: 'DELETE' })
    expect(proto!.status).toBe(404)
  })

  test('不可写作用域或非法编码的服务名返回 400', async () => {
    const { root } = await workspace()
    const builtin = await call(root, '/api/mcp/demo?scope=builtin', { method: 'DELETE' })
    expect(builtin!.status).toBe(400)
    const badEncoding = await call(root, '/api/mcp/%E0%A4%A?scope=project', { method: 'DELETE' })
    expect(badEncoding!.status).toBe(400)
  })

  test('本层配置文件无法解析时删除返回 422 且不覆写原文件', async () => {
    const { root, file } = await workspace()
    await writeFile(file, '{ 坏的', 'utf8')
    const res = await call(root, '/api/mcp/demo?scope=project', { method: 'DELETE' })
    expect(res!.status).toBe(422)
    expect(await readFile(file, 'utf8')).toBe('{ 坏的')
  })

  test('GET /api/mcp 为 enabled: false 的服务标注 disabled', async () => {
    await withTempHome(async (home) => {
      const { root } = await workspace()
      await writeFile(
        join(home, 'mcp.json'),
        JSON.stringify({ mcpServers: { off: { command: 'echo', enabled: false } } }),
        'utf8',
      )
      const res = await call(root, '/api/mcp', { method: 'GET' })
      expect(res!.status).toBe(200)
      const body = (await res!.json()) as {
        servers: unknown[]
        failures: unknown[]
        configured: { name: string; scope: string; disabled?: boolean }[]
      }
      expect(body.servers).toEqual([])
      expect(body.failures).toEqual([])
      expect(body.configured).toEqual([{ name: 'off', scope: 'global', disabled: true }])
    })
  })
})
