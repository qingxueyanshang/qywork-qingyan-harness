/** 仅确定命令在会话流中的显示状态，不改变执行结果或模型回执。 */
import { statusWord } from '../step-view.ts'
import type { TranscriptItem } from '../store/state.ts'

/**
 * 只识别简单管道和由 && 连接的管道。引号内的分隔符属于参数。
 * && 可能短路，最后执行的管道不一定是命令文本的最后一条。
 */
function pipelines(command: string): string[][] {
  const groups: string[][] = [[]]
  let start = 0
  for (const match of command.matchAll(
    /'[^']*'|"(?:\\.|[^"\\$`])*"|\\.|&&|\|\||\||['"`$\\;&()<>#\r\n]/g,
  )) {
    const token = match[0]
    if (token.length > 1 && token !== '&&' && token !== '||') continue
    if (token !== '|' && token !== '&&') return []
    groups.at(-1)!.push(command.slice(start, match.index).trim())
    if (token === '&&') groups.push([])
    start = match.index! + token.length
  }
  groups.at(-1)!.push(command.slice(start).trim())
  return groups.some((parts) => parts.includes('')) ? [] : groups
}

function ordinarySearch(stage: string): boolean {
  return (
    /^(?:rg|grep)(?:\.exe)?[ \t]+/.test(stage) &&
    !/(?:^|\s)(?:--(?:files|files-without-match|invert-match|type-list|help|version|pre|generate)|-[a-zA-Z]*[vL][a-zA-Z]*)(?:\s|=|$)/.test(
      stage,
    )
  )
}

function noMatch(item: TranscriptItem): boolean {
  const out = item.outcome
  const command = item.args?.command
  if (
    item.toolName !== 'run_command' ||
    item.status !== 'failure' ||
    !out?.executed ||
    out.errorKind ||
    out.resultState ||
    out.data?.exitCode !== 1 ||
    out.data.stderr !== '' ||
    out.data.stderrCoverage ||
    typeof command !== 'string'
  )
    return false
  const exit = /^命令退出码 1(?:（管道各段退出码依次为 ([\d、]+)）)?$/.exec(out.message)
  if (!exit) return false
  const codes = exit[1]?.split('、') ?? ['1']
  const index = codes.indexOf('1')
  if (index < 0 || codes.some((code, i) => i !== index && code !== '0')) return false
  const possible = pipelines(command.trim()).filter((parts) => parts.length === codes.length)
  return possible.length > 0 && possible.every((parts) => ordinarySearch(parts[index]!))
}

/** 部分完成只在单条调用中显示；搜索无匹配不计入分组的失败次数。 */
export function toolStatus(item: TranscriptItem, grouped = false) {
  if (noMatch(item)) return { failed: false, word: '未找到匹配内容', tip: item.outcome?.message }
  const failed = item.status === 'failure'
  const word = statusWord(
    item.status,
    grouped && !failed ? undefined : item.outcome,
    item.imagesUndelivered,
  )
  return { failed, word, tip: undefined }
}
