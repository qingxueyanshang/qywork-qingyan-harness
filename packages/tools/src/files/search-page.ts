/** 全范围检索的有界分页：游标仅包含排序位置，不保存搜索结果。 */
import { createHash } from 'node:crypto'
import type { ToolOutcome } from '@qywork/agent'
import { redactSecrets, type SecretSet } from '../secrets.ts'
import { SCAN_LIMITS, type Scan, truncationNote } from './scan.ts'

export const pageParameters = {
  timeout_ms: {
    type: 'integer',
    minimum: 1,
    maximum: 2147483647,
    description: '本地遍历时限（毫秒），缺省 30000。超时时可保留原范围并延长时限重新扫描。',
  },
  hints: {
    type: 'array',
    items: { type: 'string' },
    description: '相关性线索（字面文本）。只影响排序，不限制命中范围。',
  },
  cursor: { type: 'string', description: '上一页的 next_cursor；其余搜索参数须保持不变' },
} as const

type SortKey = [score: number, mtime: number, path: string, line: number]

// 前两项决定相关性；路径与行号只用于稳定分页，不用于选择读取目标。
export function comparePriority(a: SortKey, b: SortKey): number {
  return b[0] - a[0] || b[1] - a[1]
}

function compare(a: SortKey, b: SortKey): number {
  return comparePriority(a, b) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0) || a[3] - b[3]
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 排序键中的路径已脱敏。摘要用于区分脱敏后同名的路径。 */
export function pathKey(path: string, secrets: SecretSet): string {
  return `${redactSecrets(path, secrets)}\0${digest(path)}`
}

export function invalidPage(): ToolOutcome {
  return {
    status: 'failure',
    message: 'hints、cursor 或 timeout_ms 无效；续取时须保持检索条件不变',
    errorKind: 'invalid_args',
  }
}

interface PageOptions {
  hints: string[]
  timeMs: number
  fingerprint: string
  after: SortKey | null
}

export function pageOptions(args: Record<string, unknown>, query: unknown): PageOptions | null {
  if (
    args.hints != null &&
    (!Array.isArray(args.hints) || args.hints.some((h) => typeof h !== 'string'))
  )
    return null
  const hints = [
    ...new Set(((args.hints ?? []) as string[]).map((h) => h.trim().toLowerCase()).filter(Boolean)),
  ]
  const timeMs = args.timeout_ms ?? SCAN_LIMITS.timeMs
  if (
    typeof timeMs !== 'number' ||
    !Number.isSafeInteger(timeMs) ||
    timeMs < 1 ||
    timeMs > 2147483647
  )
    return null
  const fingerprint = digest(JSON.stringify([query, hints]))
  if (args.cursor == null) return { hints, fingerprint, timeMs, after: null }
  if (typeof args.cursor !== 'string') return null
  try {
    const [id, key] = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')) as [
      string,
      SortKey,
    ]
    if (
      id !== fingerprint ||
      !Array.isArray(key) ||
      key.length !== 4 ||
      !Number.isFinite(key[0]) ||
      !Number.isFinite(key[1]) ||
      typeof key[2] !== 'string' ||
      !Number.isSafeInteger(key[3]) ||
      key[3] < 0
    )
      return null
    return { hints, fingerprint, timeMs, after: key }
  } catch {
    return null
  }
}

export function clueMatches(text: string, hints: readonly string[]): boolean[] {
  if (hints.length === 0) return []
  const lower = text.toLowerCase()
  return hints.map((hint) => lower.includes(hint))
}

/** 每项线索按其最精确的命中位置计分，优先覆盖更多不同线索。 */
export function relevance(
  path: readonly boolean[],
  row: readonly boolean[],
  nearby: readonly (readonly boolean[])[],
  owners: readonly (readonly boolean[])[],
): number {
  let count = 0
  let specificity = 0
  for (let i = 0; i < path.length; i++) {
    const weight = row[i]
      ? 4
      : owners.some((s) => s[i])
        ? 3
        : nearby.some((ns) => ns[i])
          ? 2
          : path[i]
            ? 1
            : 0
    if (weight) count++
    specificity += weight
  }
  return count * (4 * path.length + 1) + specificity
}

interface Entry<T> {
  key: SortKey
  value: T
}

/** 任意页只保留排序最靠前的一页。每次续取重新搜索同一范围，适用于内容未改变的文件树。 */
export class SearchPage<T> {
  readonly entries: Entry<T>[] = []
  total = 0
  private eligible = 0

  constructor(private readonly options: PageOptions) {}

  add(key: SortKey, value: T): void {
    this.total++
    if (this.options.after && compare(key, this.options.after) <= 0) return
    this.eligible++
    const entries = this.entries
    if (entries.length === SCAN_LIMITS.results && compare(key, entries.at(-1)!.key) >= 0) return
    let lo = 0
    let hi = entries.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (compare(key, entries[mid]!.key) < 0) hi = mid
      else lo = mid + 1
    }
    entries.splice(lo, 0, { key, value })
    if (entries.length > SCAN_LIMITS.results) entries.pop()
  }

  finish(kept: number, complete: boolean) {
    const more = this.eligible > kept
    const next =
      complete && more && kept > 0
        ? Buffer.from(
            JSON.stringify([this.options.fingerprint, this.entries[kept - 1]!.key]),
          ).toString('base64url')
        : undefined
    return {
      total: this.total,
      scanComplete: complete,
      truncated: !complete || more,
      ...(next ? { next_cursor: next } : {}),
    }
  }
}

export function pageNote(
  scan: Scan,
  meta: ReturnType<SearchPage<unknown>['finish']>,
  trimmed: boolean,
  upstreamIncomplete = false,
): string {
  const narrow = '可缩小 path 或使用更具体的模式重新检索'
  const notes: string[] = []
  if (scan.stopped)
    notes.push(
      truncationNote(
        scan.stopped,
        false,
        SCAN_LIMITS.results,
        '可增大 timeout_ms，在相同范围重新检索',
        scan.timeMs,
      ).slice(1),
    )
  if (scan.skipped) notes.push('部分文件、目录或超长记录未能完整检索；结果不代表全范围')
  if (upstreamIncomplete) notes.push('云端检索结果不完整，受云端返回范围限制')
  if (trimmed) notes.push('已按上下文剩余空间截断')
  if (meta.scanComplete) notes.push(`全范围命中 ${meta.total} 条`)
  else notes.push(`本次仅确认 ${meta.total} 条命中`)
  if (meta.next_cursor)
    notes.push(
      `单页最多 ${SCAN_LIMITS.results} 条；保持其他参数不变，传入 next_cursor 作为 cursor 续取`,
    )
  else if (!meta.scanComplete && !scan.stopped) notes.push(narrow)
  return notes.length ? `，${notes.join('；')}` : ''
}
