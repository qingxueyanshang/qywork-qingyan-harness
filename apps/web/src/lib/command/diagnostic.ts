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

function diagnostics(stream: string) {
  const found: { text: string; raw: string }[] = []
  let location = ''
  for (const raw of collapseCarriageReturns(stream).split('\n')) {
    const line = raw.replace(ANSI, '').trim()
    const frame = /^File "(.+)", line (\d+)/.exec(line)
    if (frame) {
      location = `${frame[1]} 第 ${frame[2]} 行`
      continue
    }
    const text = reason(line, location)
    if (!text) continue
    found.push({ text, raw: text.startsWith(line) ? text : line })
    location = ''
  }
  return found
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
  const fromStderr = diagnostics(stderr)
  const errors = fromStderr.length ? fromStderr : diagnostics(stdout)
  const first = errors[0]
  if (!first) {
    const text = message.replace(/（管道各段退出码依次为 [\d、]+）/, '').trim() || simple
    return { text, suffix: '', detail: message }
  }
  const more = errors.length > 1 ? `另有 ${errors.length - 1} 条错误，` : ''
  const detail = [...errors.map((e) => e.raw), message].join('\n')
  return { text: first.text, suffix: `（${more}退出码 ${code}）`, detail }
}
