import { utf8Length, type WireMessage } from '@qywork/ai/text'

export type VisibleSource = { start: number; rows: string[]; record: string }

/** 仅引用本次请求中已经逐字提供的文件行。grep 的命中行、顺序、路径及范围分隔符始终保留。 */
export function projectSearchContext(
  m: WireMessage,
  sources: ReadonlyMap<string, VisibleSource[]>,
): WireMessage {
  if (sources.size === 0 || typeof m.content !== 'string') return m
  let env: Record<string, unknown>
  try {
    env = JSON.parse(m.content)
  } catch {
    return m
  }
  if (
    !env ||
    env.tool !== 'grep' ||
    env.status !== 'success' ||
    !env.executed ||
    env.result_omitted
  )
    return m
  const result = env.result as Record<string, unknown> | undefined
  if (!Array.isArray(result?.matches) || result.context_sources) return m
  const refs = new Map<string, number>()
  const matches = result.matches.map((item: unknown) => {
    if (typeof item !== 'string') return item
    const [path, ...lines] = item.split('\n')
    if (!path) return item
    const spans = sources.get(path)
    if (!spans?.length) return item
    const out = [path]
    for (let i = 0; i < lines.length; ) {
      const line = lines[i++]!,
        row = /^(\d+)-(.*)$/u.exec(line)
      if (!row) {
        out.push(line)
        continue
      }
      const n = Number(row[1])
      const src = spans.findLast((s) => same(s, n, row[2]!))
      if (!src) {
        out.push(line)
        continue
      }
      let end = n
      while (i < lines.length) {
        const next = /^(\d+)-(.*)$/u.exec(lines[i]!)
        if (!next || Number(next[1]) !== end + 1 || !same(src, end + 1, next[2]!)) break
        end++
        i++
      }
      const id = refs.get(src.record) ?? refs.size + 1
      const pointer = `@${id}:${n}${n === end ? '' : `–${end}`}`
      if (pointer.length >= lines.slice(i - (end - n + 1), i).join('\n').length) {
        out.push(...lines.slice(i - (end - n + 1), i))
        continue
      }
      refs.set(src.record, id)
      out.push(pointer)
    }
    return out.join('\n')
  })
  if (!refs.size) return m
  const content = JSON.stringify({
    ...env,
    result: {
      ...result,
      matches,
      context_sources: [...refs.keys()],
      context_note:
        '@N:行号区间 表示这些邻域行的正文已在本次上下文的第 N 个来源记录（从 1 起）中给出。命中行保留原文。',
    },
  })
  return utf8Length(content) < utf8Length(m.content) ? { ...m, content } : m
}

function same(source: VisibleSource, n: number, displayed: string): boolean {
  const line = source.rows[n - source.start]
  if (line === undefined) return false
  const tab = line.indexOf('\t')
  return tab >= 0 && line.slice(tab + 1).trim() === displayed
}
