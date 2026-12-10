import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { openBatchBudget, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { listWorkspaces, removeWorkspace, Store, upsertWorkspace } from '@qywork/store'
import { registerBuiltinTools } from '@qywork/tools'
import { workspaceSessionPorts } from './session.ts'

test('同一会话写入指定的已登记项目：不切换项目，不覆盖同名记忆，不创建或恢复工作区', async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'qy-project-target-'))
  const store = new Store({ path: ':memory:' })
  const homeBefore = process.env.QYWORK_HOME
  try {
    const a = join(root, '甲')
    const b = join(root, '乙')
    const other = join(root, '未登记')
    const home = join(root, '用户目录')
    await Promise.all([a, b, other, home].map((p) => mkdir(p)))
    process.env.QYWORK_HOME = home
    upsertWorkspace(store, a, '甲')
    const target = upsertWorkspace(store, b, '乙')
    const ports = workspaceSessionPorts(a, undefined, store)
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, ports)
    let full = true
    const ctx: ToolContext = {
      workspaceRoot: a,
      conversationId: 'cv-test',
      runId: 'rn-test',
      model: 'test',
      contextWindow: 100_000,
      density: DEFAULT_DENSITY,
      vision: null,
      state: openBatchBudget(new Map(), Infinity, 0),
      signal: new AbortController().signal,
      sink: null,
      port: ports.get,
      emit: () => {},
      requestPermission: async () =>
        full ? { allowed: true, unrestrictedPaths: true } : { allowed: true },
    }
    const write = (content: string, extra: Record<string, unknown> = {}) =>
      registry.execute('write_memory', { key: '格式', content, ...extra }, ctx)
    const read = (dir: string) => readFile(join(dir, '.agents', 'memory', '格式.md'), 'utf8')
    expect((await write('甲原文')).status).toBe('success')
    const written = await write('只属于乙', { target_project: b })
    expect(written.status).toBe('success')
    expect(await read(b)).toContain('只属于乙')
    expect(await read(a)).toContain('甲原文')
    const looked = await registry.execute('read_memory', { key: '格式', target_project: b }, ctx)
    expect(looked.status).toBe('success')
    expect(looked.message).toContain('只属于乙')
    const isolated = await registry.execute('read_memory', { key: '格式' }, ctx)
    expect(isolated.message).toContain('甲原文')
    full = false
    expect((await write('不能覆盖', { target_project: b })).status).toBe('failure')
    expect(
      (await registry.execute('delete_memory', { key: '格式', target_project: b }, ctx)).status,
    ).toBe('failure')
    full = true
    expect((await write('不应写入', { target_project: other })).status).toBe('failure')
    expect((await write('不应写入', { target_project: '相对路径' })).status).toBe('failure')
    expect((await write('不应写入', { target_project: b, scope: 'global' })).status).toBe('failure')
    expect(
      listWorkspaces(store)
        .map((w) => w.rootPath)
        .sort(),
    ).toEqual([a, b].sort())
    expect(removeWorkspace(store, target.id)).toBe(true)
    expect((await write('不恢复已移除项目', { target_project: b })).status).toBe('failure')
    expect(listWorkspaces(store).map((w) => w.rootPath)).toEqual([a])
    expect(await read(b)).toContain('只属于乙')
    expect(await read(a)).toContain('甲原文')
    expect(ctx.workspaceRoot).toBe(a)
  } finally {
    store.close()
    if (homeBefore === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = homeBefore
    if (dirname(root) === temp && basename(root).startsWith('qy-project-target-'))
      await rm(root, { recursive: true, force: true })
  }
})
