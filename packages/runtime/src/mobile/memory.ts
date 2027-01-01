/** 项目记忆与普通文件共享宿主的路径边界、版本和原子提交。 */
import type { ToolOutcome, ToolSpec } from '@qywork/agent/loop'
import { FileReadPort, redactByShape } from '@qywork/tools/file-reads'
import {
  deliverReadable,
  MAX_ENTRIES,
  MAX_ENTRY_CHARS,
  MEMORY_DIR,
  memoryKey,
} from '@qywork/tools/mobile'
import type { MobileFiles } from './host.ts'

async function namesOf(files: MobileFiles, root: string, signal: AbortSignal) {
  let dir = '.'
  // 缺少目录是空索引；已有目录的授权或读取错误不得误报为没有记忆。
  for (const name of MEMORY_DIR.split('/')) {
    const entry = (await files.list(root, dir, signal)).find((e) => e.name === name)
    if (!entry) return []
    if (entry.kind !== 'dir') throw Error('项目记忆路径不是目录')
    dir = dir === '.' ? name : `${dir}/${name}`
  }
  return (await files.list(root, dir, signal))
    .flatMap(({ name, kind }) => {
      const key = name.slice(0, -3)
      return kind === 'file' && name.endsWith('.md') && memoryKey(key) === key ? [key] : []
    })
    .sort()
}

export async function memoryIndex(files: MobileFiles, root: string, signal: AbortSignal) {
  const lines: string[] = []
  for (const key of await namesOf(files, root, signal)) {
    signal.throwIfAborted()
    const { text } = await files.read(root, `${MEMORY_DIR}/${key}.md`, signal)
    const first =
      redactByShape(text)
        .split('\n')
        .find((line) => line.trim())
        ?.trim()
        .slice(0, 100) ?? ''
    lines.push(`- ${key}：${first}`)
  }
  return lines.length ? `## 本项目长期记忆（用 read_memory 读取全文）\n${lines.join('\n')}` : ''
}

function failure(message: string, errorKind = 'invalid_tool_arguments'): ToolOutcome {
  return { status: 'failure', executed: false, message, errorKind }
}

export function memoryPath(args: Record<string, unknown>) {
  const key = typeof args.key === 'string' ? memoryKey(args.key) : null
  return key &&
    (args.scope === undefined || args.scope === 'project') &&
    args.target_project === undefined
    ? `${MEMORY_DIR}/${key}.md`
    : null
}

export function memoryTools(files: MobileFiles): ToolSpec[] {
  const description = {
    read_memory: '读取当前项目记忆全文，并核对版本。',
    write_memory:
      '保存用户纠正或认可、适用于后续任务且无法从项目文件取得的规则。首行为完整摘要，不保存任务进度。更新已有条目前先用 read_memory 核对。',
    delete_memory: '删除本项目已用 read_memory 核对且版本未变化的记忆。',
  }
  return (Object.keys(description) as (keyof typeof description)[])
    .filter((name) => name !== 'delete_memory' || files.remove)
    .map((name): ToolSpec => {
      const writing = name === 'write_memory'
      const reading = name === 'read_memory'
      return {
        name,
        category: 'memory',
        facet: '记忆',
        verb: reading ? '读取' : writing ? '保存' : '删除',
        permissionEffect: reading ? 'read' : writing ? 'write' : 'delete',
        summary: description[name],
        description: `${description[name]} 仅限当前项目。`,
        targetExtractor: (args) => (typeof args.key === 'string' ? args.key : null),
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            ...(writing ? { content: { type: 'string', maxLength: MAX_ENTRY_CHARS } } : {}),
          },
          required: writing ? ['key', 'content'] : ['key'],
          additionalProperties: false,
        },
        async fn(args, ctx) {
          const path = memoryPath(args)
          if (!path) return failure('仅支持当前项目的有效记忆标识')
          const key = memoryKey(String(args.key))!
          const { workspaceRoot: root, signal } = ctx
          const versions = ctx.port(FileReadPort)!
          const keys = await namesOf(files, root, signal)
          const exists = keys.includes(key)
          if (!exists && !writing) return failure('项目记忆不存在', 'not_found')
          const data = { key, scope: 'project', path }
          if (reading) {
            const { text, version } = await files.read(root, path, signal)
            signal.throwIfAborted()
            versions.mark(path, version)
            const body = redactByShape(text)
            return deliverReadable(ctx, {
              toolName: name,
              sourceType: 'memory',
              body,
              whole: { message: body, data },
              partial: (head, note) => ({
                message: head + note,
                data: { ...data, truncated: true },
              }),
            })
          }
          const expected = exists ? versions.seen(path) : null
          if (exists && !expected)
            return failure('请先使用 read_memory 核对现有记忆', 'stale_write')
          signal.throwIfAborted()
          try {
            if (!writing) {
              await files.remove!(root, path, expected!, signal)
              return {
                status: 'success',
                message: `已删除项目记忆 ${key}`,
                data,
                fileChanges: [{ path, changeType: 'deleted' }],
              }
            }
            const content = typeof args.content === 'string' ? args.content.trim() : ''
            if (!content || content.length > MAX_ENTRY_CHARS)
              return failure(`记忆正文须为 1 到 ${MAX_ENTRY_CHARS} 个字符`)
            if (!exists && keys.length >= MAX_ENTRIES)
              return failure(`项目记忆已达 ${MAX_ENTRIES} 条上限`)
            const saved = await files.write(root, path, `${content}\n`, expected, signal)
            versions.mark(path, saved.version)
            return {
              status: 'success',
              message: `已写入项目记忆 ${key}`,
              data: { ...data, replaced: exists },
              fileChanges: [{ path, changeType: exists ? 'modified' : 'created' }],
            }
          } catch (err) {
            if (['ESTALE', 'EEXIST'].includes((err as { code: string }).code))
              return failure('项目记忆已变化，请重新读取', 'stale_write')
            throw err
          }
        },
      }
    })
}
