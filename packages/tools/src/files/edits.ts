import { dominantEol, eolInsensitivePattern, fromLf, toLf } from '../eol.ts'
import { matchQuoteStyle, quoteInsensitive, straightQuotes } from './quotes.ts'

export function applyEdits(
  current: string,
  edits: Record<string, unknown>[],
  versionError: string | null,
) {
  /*
   * 定位时不区分行尾，在原文上执行。
   *
   * 模型看到的正文经过归一（`read_file` 返回时去除了 CR），它复述的
   * `old_string` 必然是 LF；而 CRLF 文件中各行之间是 `\r\n`。用原串精确匹配时，
   * 跨行的 old_string 在 CRLF 文件上始终无法匹配，而目标仓库的行尾不受本仓库控制。
   *
   * 只替换命中的片段，其余字节原样保留：混合行尾的文件不会因一次单行编辑
   * 被整份重写。
   *
   * 定位时同样不区分直双引号与弯双引号，替换文本按命中原文的引号写法改写（`files/quotes.ts`）。
   *
   * 各项逐一生效，未命中的项跳过。不要改为整组不写入：一项未命中即须重发全部项。
   */
  const eol = dominantEol(current)
  let next = current
  const skipped: {
    index: number
    message: string
    errorKind: 'no_match' | 'ambiguous_match' | 'invalid_tool_arguments' | 'stale_write'
  }[] = []
  edits.forEach((edit, index) => {
    const oldStr = edit?.old_string
    const newStr = edit?.new_string
    if (typeof oldStr !== 'string' || oldStr.length === 0 || typeof newStr !== 'string') {
      skipped.push({
        index,
        message:
          typeof oldStr !== 'string' || oldStr.length === 0
            ? '必须提供非空字符串 old_string'
            : '必须提供字符串 new_string；删除原文时请显式传入空字符串',
        errorKind: 'invalid_tool_arguments',
      })
      return
    }
    const replaceAll = edit.replace_all === true
    if (replaceAll && versionError) {
      skipped.push({ index, message: versionError, errorKind: 'stale_write' })
      return
    }
    const pattern = new RegExp(quoteInsensitive(eolInsensitivePattern(oldStr)), 'g')
    const hits: { at: number; text: string }[] = []
    let count = 0
    for (let m = pattern.exec(next); m; m = pattern.exec(next)) {
      count++
      if (replaceAll || count === 1) hits.push({ at: m.index, text: m[0] })
      // 局部定位须计入重叠命中；行首的 CRLF 只算一个换行。
      if (!replaceAll) pattern.lastIndex = m.index + (m[0].startsWith('\r\n') ? 2 : 1)
    }
    if (hits.length === 0) {
      skipped.push({
        index,
        message: `未找到待替换的原文，请重新读取相关内容后修改${mismatchAt(next, oldStr)}。`,
        errorKind: 'no_match',
      })
      return
    }
    if (count > 1 && !replaceAll) {
      skipped.push({
        index,
        message: `待替换的原文匹配 ${count} 处，请补充上下文以明确修改位置。`,
        errorKind: 'ambiguous_match',
      })
      return
    }
    // 替换片段按文件的主导行尾编码。从后向前拼接：从前向后拼接时，前一次替换会使后续下标全部偏移。
    const replacement = fromLf(newStr, eol)
    for (let i = (replaceAll ? hits.length : 1) - 1; i >= 0; i--) {
      const hit = hits[i]
      if (!hit) continue
      next =
        next.slice(0, hit.at) +
        matchQuoteStyle(replacement, oldStr, hit.text) +
        next.slice(hit.at + hit.text.length)
    }
  })

  return { next, skipped }
}

/** 指出不一致位置所需的最短一致前缀；更短的前缀在文件中多处出现的可能大，给出的位置不可靠。 */
const MISMATCH_MIN_PREFIX = 10

/**
 * old_string 未命中时，指出它与原文从哪里开始不一致。模型复述数百字的原文时常有一至两个字的出入，
 * 回执只写未找到时，它无从得知差异所在，会带着同一处出入重发。
 * 取 old_string 在文件中能找到的最长前缀；前缀过短或在文件中不止一处时不给出位置，返回空串。
 */
function mismatchAt(content: string, oldStr: string): string {
  // 比较时引号统一为直引号，与定位的规则一致；引号写法不同不是不一致之处。显示时取原文。
  const raw = toLf(content)
  const rawOld = toLf(oldStr)
  const text = straightQuotes(raw)
  const old = straightQuotes(rawOld)
  let lo = 0
  let hi = old.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (text.includes(old.slice(0, mid))) lo = mid
    else hi = mid - 1
  }
  const prefix = old.slice(0, lo)
  const at = text.indexOf(prefix)
  if (lo < MISMATCH_MIN_PREFIX || text.indexOf(prefix, at + 1) >= 0) return ''
  const line = text.slice(0, at + lo).split('\n').length
  const quote = (t: string) => JSON.stringify(t.slice(0, 24))
  return `。前 ${lo} 字与原文一致，第 ${line} 行此后的原文为 ${quote(raw.slice(at + lo))}，old_string 为 ${quote(rawOld.slice(lo))}`
}
