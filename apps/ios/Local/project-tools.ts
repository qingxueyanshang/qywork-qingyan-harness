/** 项目技能的索引和工具共用同一目录扫描。扫描不授予覆盖权限。 */
import type { ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import { isSkillDescription, parseSkillFrontmatter, parseSkillReference } from '@qywork/core'
import { FileReadPort, redactByShape } from '@qywork/tools/file-reads'
import { deliverReadable, memoryKey } from '@qywork/tools/mobile'
import { file } from './native.ts'

export { cloudWebTools } from './project-web.ts'

const directory = '.agents/skills'
const markdown = (dir: string) => `${dir}/SKILL.md`
const target = (args: Record<string, unknown>) =>
  typeof args.name === 'string' ? args.name.trim() : ''
const local = (args: Record<string, unknown>) =>
  args.target_project == null && (args.scope == null || args.scope === 'project')

function reject(message: string, errorKind = 'invalid_tool_arguments'): ToolOutcome {
  return { status: 'failure', executed: false, message, errorKind }
}

function list(root: string, path: string, signal: AbortSignal) {
  return file<{ name: string; kind: 'file' | 'dir' }[]>('list', { root, path }, signal)
}

async function* skills(root: string, signal: AbortSignal) {
  // 缺少技能目录是空索引，根目录或授权失效则由宿主报告错误。
  let parent = '.'
  for (const part of directory.split('/')) {
    const entry = (await list(root, parent, signal)).find((item) => item.name === part)
    if (!entry) return
    if (entry.kind !== 'dir') throw new Error('项目技能路径不是目录')
    parent = parent === '.' ? part : `${parent}/${part}`
  }
  const entries = await list(root, directory, signal)
  for (const { name, kind } of entries.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    signal.throwIfAborted()
    if (kind !== 'dir' || !name || name === '.' || name === '..' || /[/\\\0]/.test(name)) continue
    const dir = `${directory}/${name}`
    const path = markdown(dir)
    const source = await file<{ text: string; version: string }>(
      'read',
      { root, path },
      signal,
    ).catch((error) => {
      if (['ENOENT', 'EACCES', 'unsupported_encoding'].includes(error.code)) return null
      throw error
    })
    signal.throwIfAborted()
    if (!source) continue
    const meta = parseSkillFrontmatter(source.text)
    const title = meta.name || name
    if (!isSkillDescription(meta.description) || /[\r\n\0]/.test(title)) continue
    yield { name: title, description: meta.description, dir, path, ...source }
  }
}

/** 作为本轮 skills 上下文段注入。只包含名称与描述，不保留技能正文或容器路径。 */
export async function projectSkillIndex(root: string, signal: AbortSignal): Promise<string> {
  const lines = new Map<string, string>()
  for await (const { name, description } of skills(root, signal)) {
    if (!lines.has(name)) lines.set(name, redactByShape(`- ${name}：${description}`))
  }
  return lines.size
    ? `## 可用技能（需要完整步骤时用 read_skill 读取）\n### 项目技能（本机工作区 .agents/skills/）\n${[...lines.values()].join('\n')}`
    : ''
}

const read: ToolSpec = {
  name: 'read_skill',
  category: 'skills',
  facet: '技能',
  verb: '读取',
  permissionEffect: 'read',
  summary: '读取本项目技能',
  description: '按名称读取当前项目技能的完整操作步骤，登记文件版本。仅支持项目技能。',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: '技能名称' } },
    required: ['name'],
    additionalProperties: false,
  },
  targetExtractor: target,
  parallelSafe: true,
  resourceKeys: (args) => [`skill:project:${target(args)}`],
  requires: [FileReadPort],
  async fn(args, ctx) {
    const wanted = target(args)
    const ref = parseSkillReference(wanted)
    if (!local(args) || (ref && ref.scope !== 'project')) return reject('仅支持当前项目的技能')
    if (!wanted) return reject('缺少技能名称')
    for await (const { name, dir, path, text, version } of skills(ctx.workspaceRoot, ctx.signal)) {
      // 引用中的目录只用于核对，不能作为宿主读取的路径。
      if (
        ref
          ? ref.name !== name || ref.dir !== dir
          : wanted !== name && dir !== `${directory}/${wanted}`
      )
        continue
      ctx.port(FileReadPort)!.mark(path, version)
      const body = redactByShape(text)
      const data = { name, dir, scope: 'project' }
      return deliverReadable(ctx, {
        toolName: 'read_skill',
        sourceType: 'skill',
        body,
        whole: { message: body, data },
        partial: (head, note) => ({ message: head + note, data: { ...data, truncated: true } }),
      })
    }
    return reject(`未找到本项目技能 ${wanted}`, 'not_found')
  },
}

const write: ToolSpec = {
  name: 'write_skill',
  category: 'skills',
  facet: '技能',
  verb: '保存',
  permissionEffect: 'write',
  summary: '创建或更新本项目技能',
  deferred: { brief: '新增或更新当前项目的单文件技能' },
  description:
    '在本项目创建或更新 SKILL.md。更新前先用 read_skill 核对版本。content 仅填操作指南正文，不含前置元信息。不能写入其他项目、全局目录或附带文件。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名称' },
      description: { type: 'string', description: '一句话说明适用场景' },
      content: { type: 'string', description: '操作指南正文' },
      scope: { type: 'string', enum: ['project'], description: '仅支持项目层，默认 project' },
    },
    required: ['name', 'description', 'content'],
    additionalProperties: false,
  },
  targetExtractor: target,
  parallelSafe: false,
  resourceKeys: (args) => [`skill:project:${target(args)}`],
  requires: [FileReadPort],
  async fn(args, ctx) {
    if (!local(args)) return reject('仅支持当前项目的技能')
    if (args.files != null && (!Array.isArray(args.files) || args.files.length))
      return reject('仅支持写入 SKILL.md，不支持附带文件')
    const name = target(args)
    const slug = memoryKey(name)
    if (
      !slug ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(slug) ||
      /[/\\\0\r\n]/.test(name) ||
      parseSkillReference(name)
    )
      return reject('技能名称无效')
    const description = typeof args.description === 'string' ? args.description.trim() : ''
    const content = typeof args.content === 'string' ? args.content.trim() : ''
    if (!isSkillDescription(description) || !content)
      return reject('请提供有效的技能描述和操作指南')
    const text = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}\n`
    const meta = parseSkillFrontmatter(text)
    if (meta.name !== name || meta.description !== description)
      return reject('技能名称或描述无法原样保存，请使用单行纯文本')
    const { workspaceRoot: root, signal } = ctx
    const versions = ctx.port(FileReadPort)!
    let current: { dir: string; version: string } | undefined
    for await (const skill of skills(root, signal)) {
      if (skill.name !== name) continue
      if (current) return reject('本项目存在同名技能，无法确定更新目录', 'conflict')
      current = skill
    }
    const dir = current?.dir ?? `${directory}/${slug}`
    const replaced = current !== undefined
    const path = markdown(dir)
    const expected = versions.seen(path)
    const stale = () => reject('请使用 read_skill 重新核对项目技能版本', 'stale_write')
    // 即使扫描时版本相同，提交时仍由宿主在写入锁内复核。
    if (expected !== (current?.version ?? null)) return stale()
    signal.throwIfAborted()
    let saved: { path: string; version: string }
    try {
      saved = await file('write', { root, path, text, expected }, signal)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'EEXIST') return reject('技能目录已被占用，未覆盖已有文件', 'conflict')
      if (code === 'ESTALE' || code === 'ENOENT') return stale()
      throw error
    }
    versions.mark(saved.path, saved.version)
    const effective = { name, description, dir, scope: 'project' }
    return {
      status: 'success',
      message: `已${replaced ? '更新' : '创建'}项目技能 ${name}：${path}`,
      data: { name, scope: 'project', dir, replaced, active: true, effective, files: ['SKILL.md'] },
      fileChanges: [{ path, changeType: replaced ? 'modified' : 'created' }],
    }
  },
}

export const projectSkillTools: ToolSpec[] = [read, write]
