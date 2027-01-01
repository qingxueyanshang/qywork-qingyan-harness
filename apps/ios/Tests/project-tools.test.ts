/** 通过正式工具注册表和原生消息协议验证项目边界与版本；不访问真实项目。 */
import { afterEach, expect, test } from 'bun:test'
import { openBatchBudget, Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { skillReference } from '@qywork/core'
import { FileReadPort } from '@qywork/tools/file-reads'
import { deliver } from '../Local/native.ts'
import { projectSkillIndex, projectSkillTools } from '../Local/project-tools.ts'

const root = '/projects/one'
const path = '.agents/skills/报告/SKILL.md'
const args = { name: '报告', description: '整理项目报告', content: '仅在技能正文中可见。' }
const markdown = '---\nname: 报告\ndescription: >-\n  项目\n  报告\n---\n\n原始内容'

afterEach(() => {
  Reflect.deleteProperty(globalThis, '__qyNative')
})

function session() {
  const seen = new Map<string, string>()
  const ports = new Ports([
    provide(FileReadPort, {
      mark: (p, v) => seen.set(p, v),
      seen: (p) => seen.get(p) ?? null,
    }),
  ])
  const ctx: ToolContext = {
    ...baseCtx('run'),
    workspaceRoot: root,
    emit() {},
    port: ports.get,
    state: openBatchBudget(new Map(), Infinity, 0),
  }
  const registry = new ToolRegistry()
  for (const tool of projectSkillTools) registry.register(tool)
  return {
    ctx,
    seen,
    read: (name: string) => registry.execute('read_skill', { name }, ctx),
    write: (extra = {}) => registry.execute('write_skill', { ...args, ...extra }, ctx),
  }
}

function storage() {
  const files = new Map<string, string>()
  const writes: (string | null)[] = []
  let race = false
  const versions = new Map<string, string>()
  function hash(text: string) {
    if (!versions.has(text)) versions.set(text, (versions.size + 1).toString(16).padStart(64, '0'))
    return versions.get(text)!
  }
  Object.assign(globalThis, {
    __qyNative(raw: string) {
      const q = JSON.parse(raw)
      expect(q.root).toBe(root)
      expect(q.path).not.toContain('..')
      const ok = (value: unknown) =>
        queueMicrotask(() => deliver(q.id, JSON.stringify({ done: true, value })))
      const fail = (code: string) => JSON.stringify({ failure: { code, message: code } })
      if (q.op === 'list') {
        const prefix = q.path === '.' ? '' : `${q.path}/`
        const dirs = new Set<string>()
        for (const key of files.keys()) {
          if (key.startsWith(prefix)) dirs.add(key.slice(prefix.length).split('/')[0]!)
        }
        ok([...dirs].map((name) => ({ name, kind: 'dir' })))
      } else if (q.op === 'read') {
        const text = files.get(q.path)
        if (!text) return fail('ENOENT')
        ok({ text, version: hash(text) })
      } else if (q.op === 'write') {
        writes.push(q.expected)
        if (race) files.set(q.path, `${markdown}并发修改`)
        const old = files.get(q.path)
        if (old && q.expected === null) return fail('EEXIST')
        if ((old ? hash(old) : null) !== q.expected) return fail('ESTALE')
        files.set(q.path, q.text)
        ok({ path: q.path, version: hash(q.text) })
      } else throw new Error(q.op)
      return '{}'
    },
  })
  return {
    files,
    writes,
    hash,
    changeOnCommit: () => {
      race = true
    },
  }
}

test('新建项目技能后索引只含名称与描述，读取和连续更新使用当前会话的版本', async () => {
  const { files, writes, hash } = storage()
  const s = session()
  expect(await projectSkillIndex(root, s.ctx.signal)).toBe('')
  expect(await s.write()).toMatchObject({
    status: 'success',
    data: { replaced: false, scope: 'project' },
    fileChanges: [{ path, changeType: 'created' }],
  })
  const first = files.get(path)!
  const index = await projectSkillIndex(root, s.ctx.signal)
  expect(index).toContain('- 报告：整理项目报告')
  expect(index).not.toContain(args.content)
  const other = session()
  expect((await other.write()).errorKind).toBe('stale_write')
  expect(await s.write({ content: '修改一次' })).toMatchObject({
    status: 'success',
    data: { replaced: true },
  })
  expect(writes).toEqual([null, hash(first)])
  expect((await other.read('报告')).message).toBe(files.get(path)!)
  expect(other.seen.get(path)).toBe(hash(files.get(path)!))
  expect((await other.write({ content: '修改两次' })).status).toBe('success')
  expect((await s.write()).errorKind).toBe('stale_write')
  expect(files.get(path)).toContain('修改两次')
})

test('按项目引用读取真实目录，扫描不授权覆盖；写入期间的变化不覆盖', async () => {
  const { files, writes, hash, changeOnCommit } = storage()
  const dir = '.agents/skills/old-name'
  const main = `${dir}/SKILL.md`
  files.set(main, markdown)
  files.set(`${dir}/附录.txt`, '附录')
  files.set('.agents/skills/invalid/SKILL.md', '无元信息')
  files.set('.agents/skills/empty/other.md', '不是主文件')
  const s = session()
  expect(await projectSkillIndex(root, s.ctx.signal)).toContain('报告：项目报告')
  expect(s.seen.size).toBe(0)
  expect((await s.write()).errorKind).toBe('stale_write')
  expect(
    (await s.read(skillReference({ scope: 'project', name: '报告', dir: '../other' }))).status,
  ).toBe('failure')
  expect(await s.read(skillReference({ scope: 'project', name: '报告', dir }))).toMatchObject({
    message: markdown,
    data: { name: '报告', dir, scope: 'project' },
  })
  changeOnCommit()
  expect((await s.write()).errorKind).toBe('stale_write')
  expect(writes).toEqual([hash(markdown)])
  expect(files.get(main)).toBe(`${markdown}并发修改`)
  expect(files.has(path)).toBe(false)
  expect(files.get(`${dir}/附录.txt`)).toBe('附录')
})

test('拒绝跨项目、非项目层、无效名称、附带文件和权限不足的调用', async () => {
  const { files, writes } = storage()
  const s = session()
  expect(
    (await s.read(skillReference({ scope: 'global', name: '报告', dir: '外部' }))).status,
  ).toBe('failure')
  for (const extra of [
    { scope: 'global' },
    { target_project: '/projects/two' },
    { name: '../外部' },
    { name: 'CON' },
    { files: [{ path: 'x', content: 'y' }] },
  ]) {
    expect((await s.write(extra)).status).toBe('failure')
  }
  s.ctx.requestPermission = async () => ({ allowed: false, reason: '未授权' })
  expect((await s.write()).errorKind).toBe('permission_denied')
  expect((await s.read('报告')).errorKind).toBe('permission_denied')
  expect(files.size).toBe(0)
  expect(writes.length).toBe(0)
})
