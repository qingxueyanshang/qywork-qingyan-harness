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
  indent: number
  hit: boolean
  role: number
}

// 仅用实际命中所在的位置区分定义、装配引用与其他文本；同名字符串与属性值不算定义。
function locationRole(path: string, raw: string, at: number): number {
  if (/\.css$/iu.test(path)) {
    const start = raw.trimStart()
    const brace = raw.indexOf('{')
    const property = /^\s*([\w-]+)\s*:/u.exec(raw)
    if (property && at >= raw.length - start.length && at < property[0].length) return 3
    if (/^(?:[.#@:\w-]|\[)/u.test(start) && brace > at && !raw.slice(0, brace).includes(';'))
      return 2
  } else if (/\.rs$/iu.test(path)) {
    const item =
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*((?:fn|const)\s+((?:r#)?[_\p{ID_Start}]\p{ID_Continue}*))/u.exec(
        raw,
      )
    if (item) {
      const end = item[0].length
      // 命中声明关键字或名称时优先；参数、返回类型与初始值中的同名引用不属于声明。
      if (at === end - item[1]!.length || (at >= end - item[2]!.length && at < end)) return 3
    }
  } else if (/\.[cm]?[jt]sx?$/iu.test(path)) {
    const decl =
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|enum|type|const|let)\s+([\w$]+)/u.exec(
        raw,
      )
    if (decl && at >= decl[0].length - decl[1]!.length && at < decl[0].length) {
      return /\b(?:function|class|interface|enum|type)\s/u.test(decl[0]) ? 3 : 2
    }
    if (/^\s*import\s/u.test(raw) || /<[A-Z][\w.$]*$/u.test(raw.slice(0, at + 1))) return 1
  }
  return 0
}

export interface GrepHit {
  path: string
  line: number
  rows: { line: number; body: string }[]
  opening?: { line: number; body: string }[]
  hintScore?: number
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
    private readonly showChild = false,
  ) {
    this.radius = Math.max(context, hints.length ? MAX_CONTEXT : showChild ? 2 : 0)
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
    this.rows.push({
      line,
      body: snippet(text, offset),
      indent: raw.length - raw.trimStart().length,
      clues,
      hit: match !== null,
      role: match === null ? 0 : locationRole(this.path, raw, match),
    })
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
      // 缩进退回同级后，前一个声明不再是当前行的外层。远处的普通正文不参与邻域评分。
      let depth = row.indent
      const owners: Row[] = []
      for (let i = this.next - 1; this.hints.length && depth > 0 && i >= 0; i--) {
        const prior = this.rows[i]!
        if (!prior.body || prior.indent >= depth) continue
        depth = prior.indent
        if (/[{:]$/u.test(prior.body) && prior.clues.some(Boolean)) owners.push(prior)
      }
      const score = relevance(
        this.pathClues,
        row.clues,
        near
          .filter((r) => Math.abs(r.line - row.line) <= Math.max(2, this.context))
          .map((r) => r.clues),
        owners.map((r) => r.clues),
      )
      // 相同的块入口可能散落在不同文件；首个子选择器或声明比再显示一段任意邻域更有辨识度。
      const child =
        this.showChild && row.body.endsWith('{')
          ? near.find((r) => r.line > row.line && r.body.length > 0)
          : undefined
      // 评分窗口已有块开头的正文；只在投递时为明确领先的候选展开，不扩大扫描范围。
      const opening: { line: number; body: string }[] = []
      if (child && child.indent > row.indent) {
        for (const r of near) {
          if (r.line <= child.line) continue
          if (r.body && r.indent <= row.indent) break
          if (r.body && child.body.endsWith('{') && r.indent <= child.indent) {
            if (r.body.startsWith('}')) opening.push({ line: r.line, body: r.body })
            break
          }
          opening.push({ line: r.line, body: r.body })
        }
      }
      // 业务用词常只出现在声明的文档注释中。用已有的两行邻域把文字命中关联到声明，
      // 不扩展正则的命中范围；显式 context=0 仍只返回命中行。
      const following = near.find((r) => r.line === row.line + 1)
      const docDeclaration =
        this.showChild &&
        /\.[cm]?[jt]sx?$/iu.test(this.path) &&
        /^(?:\/\*\*|\*)/u.test(row.body) &&
        row.body.endsWith('*/') &&
        following &&
        /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b|class\b|interface\b|enum\b|type\b|const\b)/u.test(
          following.body,
        )
          ? following
          : undefined
      const firstMember =
        docDeclaration && /[={]$/u.test(docDeclaration.body)
          ? near.find((r) => r.line === docDeclaration.line + 1 && r.indent > docDeclaration.indent)
          : undefined
      this.page.add([score, Math.max(row.role, docDeclaration ? 2 : 0), this.key, row.line], {
        path: this.path,
        line: row.line,
        hintScore: score,
        ...(opening.length ? { opening } : {}),
        rows: near
          .filter(
            (r) =>
              Math.abs(r.line - row.line) <= this.context ||
              r === child ||
              r === docDeclaration ||
              r === firstMember ||
              (this.showChild && owners.includes(r)),
          )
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
