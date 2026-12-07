/** grep 的流式逐行检索、相关性评分和邻域片段。 */
import { createReadStream } from 'node:fs'
import { redactSecrets, type SecretSet } from '../secrets.ts'
import type { Scan } from './scan.ts'
import { clueMatches, pathKey, relevance, type SearchPage } from './search-page.ts'

const MAX_MATCH_CHARS = 400
export const MAX_LINE_CHARS = 8 * 1024 * 1024
export const MAX_CONTEXT = 10

/** 任意正则需要完整逻辑行。超长记录超过工作内存上限时标记检索不完整，而非报告无命中。 */
export class LineReader {
  private pending = ''
  private dropping = false
  private readonly decoder = new TextDecoder()

  constructor(
    private readonly maxChars: number,
    private readonly scan: Scan,
  ) {}

  *push(bytes: Uint8Array, end = false): Generator<string | null> {
    const text = this.decoder.decode(bytes, { stream: !end })
    let start = 0
    for (;;) {
      const lf = text.indexOf('\n', start)
      const last = lf < 0
      const part = text.slice(start, last ? text.length : lf)
      if (!this.dropping) {
        if (this.pending.length + part.length > this.maxChars) {
          this.scan.skip()
          this.dropping = true
          this.pending = ''
        } else this.pending += part
      }
      if (!last || (end && (this.pending.length || this.dropping))) {
        yield this.dropping ? null : this.pending.replace(/\r$/, '')
        this.pending = ''
        this.dropping = false
      }
      if (last) break
      start = lf + 1
    }
  }
}

interface Row {
  line: number
  body: string
  clues: boolean[]
  hit: boolean
}

export interface GrepHit {
  path: string
  line: number
  rows: { line: number; body: string }[]
}

function snippet(text: string, offset: number): string {
  if (text.length <= MAX_MATCH_CHARS) return text.trim()
  const start = Math.max(
    0,
    Math.min(offset - Math.floor(MAX_MATCH_CHARS / 3), text.length - MAX_MATCH_CHARS),
  )
  const end = start + MAX_MATCH_CHARS
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

/** 只保留评分与输出所需的固定邻域，原文在进入邻域前脱敏并裁剪。 */
export class GrepWindow {
  private readonly radius: number
  private readonly pathClues: boolean[]
  private readonly key: string
  private rows: Row[] = []
  private next = 0

  constructor(
    private readonly path: string,
    private readonly context: number,
    private readonly hints: readonly string[],
    private readonly secrets: SecretSet,
    private readonly page: SearchPage<GrepHit>,
  ) {
    this.radius = Math.max(context, hints.length ? 2 : 0)
    this.pathClues = clueMatches(redactSecrets(path, secrets), hints)
    this.key = pathKey(path, secrets)
  }

  row(line: number, raw: string, match: number | null): void {
    if (this.radius === 0 && match === null) return
    const previous = this.rows.at(-1)
    if (previous && line !== previous.line + 1) this.flush()
    const text = redactSecrets(raw, this.secrets)
    const clues = clueMatches(text, this.hints)
    // 脱敏可能改变字符偏移。只对已脱敏正文取片段，避免截断凭证后再脱敏。
    const offset =
      match === null
        ? 0
        : text === raw
          ? match
          : redactSecrets(raw.slice(0, match), this.secrets).length
    this.rows.push({ line, body: snippet(text, offset), clues, hit: match !== null })
    while (this.next < this.rows.length - this.radius) this.advance()
  }

  flush(): void {
    while (this.next < this.rows.length) this.advance()
    this.rows = []
    this.next = 0
  }

  private advance(): void {
    const row = this.rows[this.next]!
    if (row.hit) {
      const near = this.rows.slice(
        Math.max(0, this.next - this.radius),
        this.next + this.radius + 1,
      )
      const score = relevance(
        this.pathClues,
        row.clues,
        near.map((r) => r.clues),
      )
      this.page.add([score, 0, this.key, row.line], {
        path: this.path,
        line: row.line,
        rows: near
          .filter((r) => Math.abs(r.line - row.line) <= this.context)
          .map((r) => ({ line: r.line, body: r.body })),
      })
    }
    this.next++
    if (this.next > this.radius) {
      this.rows.shift()
      this.next--
    }
  }
}

/** 逐块读取普通文件；文件大小不限制搜索范围。 */
export async function grepFile(
  abs: string,
  re: RegExp,
  window: GrepWindow,
  scan: Scan,
): Promise<void> {
  const reader = new LineReader(MAX_LINE_CHARS, scan)
  let line = 0
  const consume = (rows: Iterable<string | null>) => {
    for (const row of rows) {
      if (!scan.next()) return false
      line++
      if (row === null) {
        window.flush()
        continue
      }
      const match = re.exec(row)
      window.row(line, row, match?.index ?? null)
    }
    return true
  }
  const stream = createReadStream(abs, { signal: scan.signal })
  try {
    for await (const chunk of stream) {
      if (!scan.next() || !consume(reader.push(chunk as Buffer))) return
    }
    consume(reader.push(new Uint8Array(), true))
  } catch {
    scan.signal.throwIfAborted()
    scan.skip()
  } finally {
    stream.destroy()
    window.flush()
  }
}
