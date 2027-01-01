/** 只遍历原生项目接口返回的目录，不把匹配表达式用作宿主路径。 */
import {
  deliveryCap,
  outcomeTokens,
  recordBatchSpent,
  type ToolOutcome,
  type ToolSpec,
} from '@qywork/agent/loop'
import { wyhash } from '@qywork/ai/text'
import { fromLf, redactByShape } from '@qywork/tools/file-reads'
import type { MobileFiles } from './host.ts'

export function projectPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !/^[a-z]:/i.test(path) &&
    path
      .split('/')
      .every((part) => part && part !== '.' && part !== '..' && !/^\.qy(?:$|-stage-)/i.test(part))
  )
}

function wildcard(pattern: string) {
  if (!projectPath(pattern) || /[[\]{}]/.test(pattern))
    throw Error('请使用相对路径与 *、?、** 通配符')
  const parts = pattern.split('/').map((part) =>
    part === '**'
      ? null
      : new RegExp(
          `^${part.startsWith('.') ? '' : '(?!\\.)'}${part
            .replace(/[.+^$()|]/g, '\\$&')
            .replace(/\*+/g, '.*')
            .replaceAll('?', '.')}$`,
          'u',
        ),
  )
  return (path: string) => {
    const states = new Set([0])
    for (const name of path.split('/')) {
      const next = new Set<number>()
      for (const index of states) {
        const part = parts[index]
        if (part === null) {
          states.add(index + 1)
          if (!name.startsWith('.')) next.add(index)
        } else if (part?.test(name)) next.add(index + 1)
      }
      states.clear()
      for (const index of next) states.add(index)
    }
    for (const index of states) if (parts[index] === null) states.add(index + 1)
    return states.has(parts.length)
  }
}

function invalid(message: string): ToolOutcome {
  return { status: 'failure', executed: false, errorKind: 'invalid_args', message }
}

export function searchTool(name: 'glob' | 'grep', files: MobileFiles): ToolSpec {
  const grep = name === 'grep'
  return {
    name,
    category: 'files',
    facet: '检索',
    verb: grep ? '搜索' : '查找',
    permissionEffect: 'read',
    parallelSafe: true,
    summary: grep ? '搜索项目文本' : '查找项目文件',
    description: `${grep ? '按正则逐行搜索项目内 UTF-8 文本。可用 glob 过滤文件。' : '按项目相对路径查找文件，*、? 匹配名称，** 跨目录。'} 默认从项目根开始，按路径和行号返回。续查时传入 next_cursor，保持其他参数不变。`,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string', description: grep ? '目录或文件' : '目录' },
        cursor: { type: 'string' },
        ...(grep
          ? {
              glob: { type: 'string' },
              case_insensitive: { type: 'boolean' },
              context: { type: 'integer', minimum: 0, maximum: 10 },
            }
          : {}),
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    targetExtractor: (args) => String(args.pattern ?? ''),
    async fn(args, ctx) {
      const { pattern, glob, context = 0, case_insensitive: ignore = false } = args
      if (
        typeof pattern !== 'string' ||
        !pattern ||
        typeof context !== 'number' ||
        !Number.isInteger(context) ||
        context < 0 ||
        context > 10 ||
        typeof ignore !== 'boolean' ||
        (glob !== undefined && typeof glob !== 'string')
      )
        return invalid('请核对检索模式与上下文行数')
      const radius = context
      const root = ctx.workspaceRoot
      const path = String(args.path ?? '.')
      const key = wyhash(
        JSON.stringify([root, name, path, pattern, glob, context, ignore]),
      ).toString(36)
      const cursor = String(args.cursor ?? `${key}:0`)
      const skip = Number(cursor.split(':')[1])
      if (!Number.isSafeInteger(skip) || skip < 0 || cursor !== `${key}:${skip}`)
        return invalid('续查位置与检索条件不匹配')
      let match: ReturnType<typeof wildcard>
      let regex: RegExp | undefined
      try {
        match = wildcard(grep ? ((glob as string | undefined) ?? '**/*') : pattern)
        if (grep) regex = new RegExp(pattern, ignore ? 'iu' : 'u')
      } catch (err) {
        return invalid(err instanceof Error ? err.message : '检索模式无效')
      }
      const { signal } = ctx
      let skipped = 0
      async function* walk(dir: string, relative: string): AsyncGenerator<string> {
        signal.throwIfAborted()
        const entries = await files.list(root, dir, signal)
        for (const { name, kind } of entries.sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        )) {
          signal.throwIfAborted()
          if (!projectPath(name) || name.includes('/')) continue
          const rel = relative ? `${relative}/${name}` : name
          const full = dir === '.' ? name : `${dir}/${name}`
          if (kind === 'dir') {
            if (!['node_modules', '.git', 'dist'].includes(name)) yield* walk(full, rel)
          } else if (match(grep && glob && !String(glob).includes('/') ? name : rel)) yield full
        }
      }
      async function* lines() {
        const split = path.lastIndexOf('/')
        const leaf = path.slice(split + 1)
        const single =
          grep &&
          path !== '.' &&
          (await files.list(root, split < 0 ? '.' : path.slice(0, split), signal)).some(
            (r) => r.name === leaf && r.kind === 'file',
          )
        for await (const file of single ? (match(leaf) ? [path] : []) : walk(path, '')) {
          const shown = redactByShape(file)
          if (!regex) {
            yield shown
            continue
          }
          let text: string
          try {
            text = (await files.read(root, file, signal)).text
          } catch (error) {
            if ((error as { code?: string }).code !== 'unsupported_encoding') throw error
            skipped++
            continue
          }
          signal.throwIfAborted()
          if (text.includes('\0')) {
            skipped++
            continue
          }
          const rows = redactByShape(fromLf(text, '\n')).split('\n')
          if (rows.at(-1) === '') rows.pop()
          for (let i = 0; i < rows.length; i++) {
            const at = rows[i]!.search(regex)
            if (at < 0) continue
            const start = Math.max(0, i - radius)
            yield rows
              .slice(start, i + radius + 1)
              .map((row, j) => {
                const pos = start + j
                const left = pos === i ? Math.max(0, at - 160) : 0
                return `${shown}:${pos + 1}${pos === i ? ':' : '-'}${left ? '…' : ''}${row.slice(left, left + 512)}${row.length > left + 512 ? '…' : ''}`
              })
              .join('\n')
          }
        }
      }
      const results: string[] = []
      let seen = 0,
        spent = 0,
        more = false
      for await (const value of lines()) {
        if (seen++ < skip) continue
        const tokens = outcomeTokens({ message: value }, ctx.density)
        if (results.length && spent + tokens > deliveryCap(ctx)) {
          more = true
          break
        }
        spent += tokens
        results.push(value)
      }
      signal.throwIfAborted()
      const message = `${grep ? '命中' : '匹配'} ${results.length} ${grep ? '行' : '个文件'}${more ? '，可用 next_cursor 续查' : ''}${skipped ? `，跳过 ${skipped} 个非文本文件` : ''}`
      const data = {
        [grep ? 'matches' : 'files']: results,
        scanComplete: !more,
        ...(more ? { next_cursor: `${key}:${skip + results.length}` } : {}),
      }
      recordBatchSpent(ctx, outcomeTokens({ message, data }, ctx.density))
      return { status: 'success', message, data }
    },
  }
}
