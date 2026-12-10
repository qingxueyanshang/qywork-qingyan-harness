/** 覆盖 memory.ts、skills.ts、define-role.ts：从当前会话管理目标项目的本地资源。 */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  globalScopeRoot,
  openBatchBudget,
  Ports,
  provide,
  type ToolContext,
  ToolRegistry,
} from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { CloudSkillPort, LockedSkillsPort } from '../cloud-skills/port.ts'
import { defineRoleTool } from '../define-role.ts'
import {
  deleteMemoryTool,
  MEMORY_DIR,
  moveMemoryTool,
  readMemoryTool,
  writeMemoryTool,
} from '../memory.ts'
import { ProjectTargetPort } from '../project-target.ts'
import {
  importSkillTool,
  moveSkillTool,
  readSkillTool,
  SKILLS_DIR,
  writeSkillTool,
} from '../skills.ts'

async function fixture() {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'project-resources-'))
  const a = join(base, 'A')
  const b = join(base, 'B')
  await Promise.all([mkdir(a), mkdir(b)])
  const registry = new ToolRegistry()
  for (const spec of [
    readMemoryTool,
    writeMemoryTool,
    moveMemoryTool,
    deleteMemoryTool,
    readSkillTool,
    writeSkillTool,
    moveSkillTool,
    importSkillTool,
    defineRoleTool,
  ])
    registry.register(spec)
  const ctx: ToolContext = {
    ...baseCtx('test'),
    workspaceRoot: a,
    emit: () => {},
    state: openBatchBudget(new Map(), Infinity, 0),
    port: new Ports([provide(ProjectTargetPort, { registeredRoot: (p) => (p === b ? b : null) })])
      .get,
    requestPermission: async () => ({ allowed: true, unrestrictedPaths: true }),
  }
  const run = (name: string, args: Record<string, unknown>) => registry.execute(name, args, ctx)
  const target = (name: string, args: Record<string, unknown>) =>
    run(name, { ...args, target_project: b })
  return { a, b, ctx, run, target }
}

const skill = { name: 'review', description: '审查文件时使用', content: '项目正文' }
const role = { id: 'review', name: '审查员', description: '审查文件', systemPrompt: '只读' }
const up = { from_scope: 'project', to_scope: 'global' }
const down = { from_scope: 'global', to_scope: 'project' }

async function material(root: string, text: string) {
  await mkdir(join(root, 'material'))
  await writeFile(
    join(root, 'material', 'SKILL.md'),
    `---\nname: material\ndescription: 测试导入路径\n---\n${text}`,
  )
}

test('记忆迁移和删除使用目标项目，回执的变更路径不属于当前项目', async () => {
  const { a, b, run, target } = await fixture()
  const key = 'format'
  const file = join(b, MEMORY_DIR, `${key}.md`)
  await run('write_memory', { key, content: 'A' })
  expect((await target('write_memory', { key, content: 'B' })).fileChanges?.[0]?.path).toBe(file)
  expect((await target('move_memory', { key, ...up })).data).toMatchObject({
    from_path: file,
    to_path: join(globalScopeRoot(), 'memory', 'format.md'),
  })
  expect((await target('read_memory', { key })).errorKind).toBe('not_found')
  expect((await run('read_memory', { key, scope: 'global' })).message).toBe('B\n')
  expect((await target('move_memory', { key, ...down })).data).toMatchObject({ to_path: file })
  expect((await target('delete_memory', { key })).fileChanges?.[0]?.path).toBe(file)
  expect(await Bun.file(file).exists()).toBe(false)
  expect(await readFile(join(a, MEMORY_DIR, 'format.md'), 'utf8')).toBe('A\n')
})

test('技能从当前会话的相对目录导入，项目层写入、读取及双向迁移均以目标为准', async () => {
  const { a, b, run, target } = await fixture()
  await material(a, '来源 A')
  await material(b, '来源 B')
  const imported = await target('import_skill', { path: 'material' })
  expect(imported.data?.installed).toMatchObject([{ dir: join(b, SKILLS_DIR, 'material') }])
  expect((await target('read_skill', { name: 'material' })).message).toContain('来源 A')
  expect(await Bun.file(join(a, SKILLS_DIR, 'material', 'SKILL.md')).exists()).toBe(false)
  await run('write_skill', { ...skill, content: '保留 A' })
  const dir = join(b, SKILLS_DIR, skill.name)
  expect((await target('write_skill', skill)).data).toMatchObject({ dir })
  expect((await target('move_skill', { name: skill.name, ...up })).data).toMatchObject({
    from_dir: dir,
    to_dir: join(globalScopeRoot(), 'skills', skill.name),
  })
  expect((await target('read_skill', { name: skill.name })).errorKind).toBe('not_found')
  expect((await target('move_skill', { name: skill.name, ...down })).data).toMatchObject({
    to_dir: dir,
  })
  expect((await target('read_skill', { name: skill.name })).message).toContain('项目正文')
  expect((await run('read_skill', { name: skill.name })).message).toContain('保留 A')
})

test('指定项目的技能查询不访问会话的内置技能端口，也不回退到当前项目', async () => {
  const { ctx, run, target } = await fixture()
  const get = ctx.port
  ctx.port = (key) => {
    if (key === CloudSkillPort || key === LockedSkillsPort)
      throw new Error('本地项目查询不应使用内置技能端口')
    return get(key)
  }
  await run('write_skill', skill)
  for (const name of [skill.name, '远端示例', '远端示例/参考文档']) {
    expect((await target('read_skill', { name })).errorKind).toBe('not_found')
  }
  expect((await target('write_skill', skill)).status).toBe('success')
  expect((await target('read_skill', { name: skill.name })).message).toContain('项目正文')
})

test('显式读取由本次权限裁决决定，没有项目端口不能读取其他项目', async () => {
  const { ctx, run, target } = await fixture()
  await run('write_memory', { key: 'k', content: 'A' })
  await target('write_memory', { key: 'k', content: 'B' })
  await target('write_skill', skill)
  ctx.requestPermission = async () => ({ allowed: false, reason: '拒绝读取' })
  expect((await run('read_memory', { key: 'k' })).message).toBe('A\n')
  for (const [tool, args] of [
    ['read_memory', { key: 'k' }],
    ['read_skill', { name: skill.name }],
  ] as const) {
    expect((await target(tool, args)).errorKind).toBe('permission_denied')
  }
  ctx.requestPermission = async () => ({ allowed: true, unrestrictedPaths: true })
  ctx.port = () => null
  expect((await target('read_memory', { key: 'k' })).status).toBe('failure')
  expect((await target('read_skill', { name: skill.name })).status).toBe('failure')
})

test('角色只替换目标项目中相同 id 的角色，保留规则和其他角色', async () => {
  const { a, b, target } = await fixture()
  await mkdir(join(b, '.qy'))
  const path = join(b, '.qy', 'team.json')
  const rules = { shared: '保留规则' }
  await writeFile(
    path,
    JSON.stringify({ rules, roles: [{ id: 'other' }, { ...role, name: '原名称' }] }),
  )
  expect((await target('define_role', role)).data).toMatchObject({ path, replaced: true })
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    rules,
    roles: [{ id: 'other' }, role],
  })
  expect(await Bun.file(join(a, '.qy', 'team.json')).exists()).toBe(false)
})

test('目标的 .agents 与 .qy 指向项目外时拒绝操作，外部目录保持不变', async () => {
  const { a, b, target } = await fixture()
  await material(a, '来源')
  const external = await mkdtemp(join(await realpath(tmpdir()), 'outside-resources-'))
  for (const dir of ['.agents', '.qy']) await symlink(external, join(b, dir), 'junction')
  const calls = [
    ['define_role', role],
    ['write_memory', { key: 'k', content: 'B' }],
    ['delete_memory', { key: 'k' }],
    ['move_memory', { key: 'k', ...down }],
    ['write_skill', skill],
    ['import_skill', { path: 'material' }],
    ['move_skill', { name: skill.name, ...down }],
  ] as const
  for (const [name, args] of calls)
    expect((await target(name, args)).errorKind).toBe('path_out_of_workspace')
  expect(await readdir(external)).toEqual([])
})

test('目标技能中的目录联接不能将附带文件写到技能之外', async () => {
  const { a, b, target } = await fixture()
  await target('write_skill', skill)
  await symlink(a, join(b, SKILLS_DIR, skill.name, 'templates'), 'junction')
  const updated = await target('write_skill', {
    ...skill,
    files: [{ path: 'templates/demo.txt', content: '不应写出' }],
  })
  expect(updated.status).toBe('failure')
  expect(await Bun.file(join(a, 'demo.txt')).exists()).toBe(false)
  expect((await target('move_skill', { name: skill.name, ...up })).status).toBe('failure')
  expect(await Bun.file(join(b, SKILLS_DIR, skill.name, 'SKILL.md')).exists()).toBe(true)
})
