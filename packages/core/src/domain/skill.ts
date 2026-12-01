/**
 * 技能目录中 `SKILL.md` 的前置元信息。电脑端扫描与安装技能、云端列出内置技能都经由本文件解析，
 * 两侧对同一个 `SKILL.md` 给出相同的名称与描述。
 */

/** YAML 块标量的引导符：`|`、`>`，可带保留/去除末尾换行的 `+`、`-` 与缩进位数。 */
const BLOCK_INDICATOR = /^[|>][+-]?\d?$/

/** 中日韩文字与全角标点：两侧都是这类字符时，相邻两行直接拼接，不插入空格。 */
const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/

function joinLines(parts: readonly string[]): string {
  let out = ''
  for (const part of parts) {
    if (!part) continue
    const tight = out !== '' && CJK.test(out.at(-1)!) && CJK.test(part[0]!)
    out += out === '' || tight ? part : ` ${part}`
  }
  return out
}

/**
 * 解析 YAML 前置元信息。
 *
 * 只识别 `name` 和 `description` 两个标量键，不引入 YAML 库：技能元信息只有这两个字段，
 * 为此引入解析器（及其攻击面）得不偿失。其他键会被忽略：
 * 此处保持宽松，将来增加字段时旧技能不会因此报错。
 * 只读取顶层键（行首无缩进）：`metadata` 等嵌套映射中的同名键（如环境变量的 `description`）不是技能的元信息。
 *
 * 值可以跨行：键之后缩进的行都属于该值，覆盖块标量（`|`、`>`、`>-` 等）、多行的引号字符串与多行纯标量。
 * 各行去除首尾空白后以空格合并为一行（两侧都是中日韩文字时不加空格）：description 在技能索引中只占一行，
 * 块标量中的换行不保留。
 */
export function parseSkillFrontmatter(text: string): { name: string; description: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return { name: '', description: '' }

  const out = { name: '', description: '' }
  const lines = m[1]!.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description)\s*:\s*(.*)$/.exec(lines[i]!)
    if (!kv) continue
    const head = kv[2]!.trim()
    const parts = BLOCK_INDICATOR.test(head) ? [] : [head]
    while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1]!)) {
      parts.push(lines[++i]!.trim())
    }
    let value = joinLines(parts)
    // 去除可选的引号。
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    out[kv[1] as 'name' | 'description'] = value
  }
  return out
}

/**
 * description 能否作为技能索引的一行：非空，且不是 YAML 块标量的引导符（`|`、`>-` 等）。
 * description 是模型判断何时使用该技能的唯一依据，不满足时该技能不会被使用。
 */
export function isSkillDescription(description: string): boolean {
  return description !== '' && !BLOCK_INDICATOR.test(description)
}
