/** 命令卡片的错误摘要。只使用本次回执，原始输出与模型收到的消息不变。 */
import { collapseCarriageReturns } from '../step-view.ts'
import type { TranscriptItem } from '../store/state.ts'

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g')

/** 从带有明确诊断标记的行提取原因，不以普通日志、命令回显或进度行代替错误。 */
function reason(line: string, location: string): string | undefined {
  if (/^(?:(?:warning|warn|note|info|提示|警告)[ :：]|\$ )/i.test(line)) return
  const missing =
    /^(?:rg|grep|cat|ls|sed|bash|sh): (.+?): (?:No such file or directory|系统找不到指定的文件。?|系统找不到指定的路径。?)(?: \(os error [23]\))?$/i.exec(
      line,
    )
  if (missing) {
    const path = missing[1]!.split(': IO error for operation on ')[0]
    return `未找到指定的文件：${path}`
  }
  const command = /(?:^|: )([^:]+): command not found$|^.*?command not found: (.+)$/i.exec(line)
  if (command) return `未找到命令：${command[1] ?? command[2]}`
  const denied =
    /^(?:rg|grep|cat|ls|sed|bash|sh): (.+): (?:Permission denied|拒绝访问。?)(?: \(os error \d+\))?$/i.exec(
      line,
    )
  if (denied) return `无权访问：${denied[1]}`
  const conflict = /^CONFLICT \([^)]+\): Merge conflict in (.+)$/.exec(line)
  if (conflict) return `合并冲突：${conflict[1]}`
  const port = /\bEADDRINUSE\b.*:(\d+)\b/.exec(line)
  if (port) return `端口 ${port[1]} 已被占用`
  if (/^[\w.]+(?:Error|Exception|Interrupt|Exit)(?::|$)/.test(line)) {
    return location ? `${line}，${location}` : line
  }
  if (
    /^(?:fatal|error|panic|exception|失败|错误|致命错误)(?:\[[^\]]+\])?[:：]|^CONFLICT \(|^curl: \(\d+\)|^npm (?:error|ERR!) |^\S+: (?:error|fatal):/i.test(
      line,
    )
  )
    return line
  if (
    /(?:^|: | - )error TS\d+:|: (?:No such file or directory|Permission denied|Operation not permitted|Read-only file system|系统找不到指定的文件|拒绝访问)|\b(?:EACCES|ENOENT|ECONNREFUSED|EADDRINUSE)\b/i.test(
      line,
    )
  )
    return line
  if (
    /(?:^|: )(?:unknown|invalid|unrecognized|unexpected|illegal) (?:argument|option|flag|parameter)\b|^rg: (?:regex parse error|IO error)|^(?:bash|sh): .*syntax error|^\S+: (?:failed to |cannot |unable to |refusing to )/i.test(
      line,
    )
  )
    return line
}

interface Diagnostic {
  text: string
  raw: string
}

/** 测试报告可能重复列出失败用例，以报告的失败数为准。 */
function testFailures(lines: string[]): Diagnostic | undefined {
  const reports: Diagnostic[] = []
  let expected = ''
  let received = ''
  let location = ''
  for (const line of lines) {
    const total = /^([1-9]\d*) fail$/.exec(line)
    if (total && reports.length) {
      const cases = reports.slice(0, Number(total[1]))
      return {
        text: `${total[1]} 项测试未通过：${cases[0]!.text}`,
        raw: cases.map((c) => c.raw).join('\n'),
      }
    }
    if (line.startsWith('Expected: ')) expected = line.slice(10)
    if (line.startsWith('Received: ')) received = line.slice(10)
    if (!location && line.startsWith('at ')) {
      location = /(?:^|[/\\( ])([^/\\(]+\.test\.\w+:\d+:\d+)\)?$/.exec(line)?.[1] ?? ''
    }
    if (line.startsWith('(fail) ')) {
      const name = line.slice(7).replace(/ \[[\d.]+ms\]$/, '')
      const values = expected && received && !/[{[]$/.test(expected) && !/[{[]$/.test(received)
      const diff = values ? `，预期 ${expected}，实际 ${received}` : ''
      const where = location ? `${location} · ` : ''
      reports.push({ text: where + name.split(' > ').at(-1) + diff, raw: where + name + diff })
    }
    if (line.startsWith('(fail) ') || line.startsWith('(pass) ')) {
      expected = received = location = ''
    }
  }
}

function diagnostics(stream: string) {
  const lines = collapseCarriageReturns(stream)
    .split('\n')
    .map((line) => line.replace(ANSI, '').trim())
  const tests = lines.some((line) => line.startsWith('error: expect(')) && testFailures(lines)
  if (tests) return [tests]
  const found = new Map<string, Diagnostic>()
  let location = ''
  let format = ''
  for (const [index, line] of lines.entries()) {
    const header = /^(.+) format ━+$/.exec(line)
    if (header) format = header[1]!
    if (format && line.startsWith('× Formatter would have printed')) {
      let file = format
      for (let i = index + 1; i < lines.length; i++) {
        const row = lines[i]!
        if (!row) continue
        if (!row.includes('│')) break
        const change = /^(\d+)\s+│ -/.exec(row)
        if (change) {
          file += `:${change[1]}`
          break
        }
      }
      const text = `文件格式不符合要求：${file}`
      found.set(text, { text, raw: `${file} · ${line}` })
      format = ''
      continue
    }
    const frame = /^File "(.+)", line (\d+)/.exec(line)
    if (frame) {
      location = `${frame[1]} 第 ${frame[2]} 行`
      continue
    }
    const text = reason(line, location)
    if (!text) continue
    found.set(text, { text, raw: text.startsWith(line) ? text : line })
    location = ''
  }
  return [...found.values()]
}

export function commandError(item: TranscriptItem) {
  const outcome = item.outcome
  if (
    item.toolName !== 'run_command' ||
    item.status !== 'failure' ||
    !outcome?.executed ||
    outcome.errorKind ||
    outcome.resultState
  )
    return
  const { message, data } = outcome
  const code = data?.exitCode
  if (typeof code !== 'number' || code === 0) return
  const simple = `命令退出码 ${code}`
  const stderr = typeof data?.stderr === 'string' ? data.stderr : ''
  const stdout = typeof data?.stdout === 'string' ? data.stdout : ''
  // 脚本退出行只复述结果，有实际诊断时不参与错误计数。
  const causes = (entries: Diagnostic[]) =>
    entries.filter((e) => !/^error: script ".+" exited with code \d+$/.test(e.text))
  const fromStderr = diagnostics(stderr)
  let errors = causes(fromStderr)
  if (!errors.length) {
    const fromStdout = diagnostics(stdout)
    errors = causes(fromStdout)
    if (!errors.length) errors = fromStderr.length ? fromStderr : fromStdout
  }
  const first = errors[0]
  if (!first) {
    const text = message.replace(/（管道各段退出码依次为 [\d、]+）/, '').trim() || simple
    return { text, suffix: '', detail: message }
  }
  const more = errors.length > 1 ? `另有 ${errors.length - 1} 条错误，` : ''
  const detail = [...errors.map((e) => e.raw), message].join('\n')
  return { text: first.text, suffix: `（${more}退出码 ${code}）`, detail }
}
