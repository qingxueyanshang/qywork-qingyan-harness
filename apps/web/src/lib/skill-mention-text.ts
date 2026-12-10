import { parseSkillReference } from '@qywork/core'

const labels = { project: '项目技能', global: '全局技能', builtin: '内置技能' } as const

/** 草稿、队列与消息共用原文；输入区和会话气泡只显示名称与归属。 */
function project(raw: string) {
  const spans: { at: number; end: number; token: string }[] = []
  let delta = 0
  const text = raw.replace(
    /#\[read_skill\(name="skill:[^\]\s"]+"\)\]/gu,
    (token: string, offset: number) => {
      const s = parseSkillReference(token)
      if (!s) return token
      const label = `#${s.name}〔${labels[s.scope]}〕`
      const at = offset + delta
      spans.push({ at, end: at + label.length, token })
      delta += label.length - token.length
      return label
    },
  )
  return { text, spans }
}

export function skillMentionText(raw: string): string {
  return raw.includes('#[read_skill(') ? project(raw).text : raw
}

/** 只保留编辑范围之外的引用；改动标签本身后，该段成为普通文字。 */
export function editSkillMentionText(raw: string, next: string, caret: number): string {
  if (!raw.includes('#[read_skill(')) return next
  const { text, spans } = project(raw)
  if (text === next) return raw
  let prefix = 0
  while (prefix < Math.min(caret, text.length, next.length) && text[prefix] === next[prefix])
    prefix++
  let suffix = 0
  while (
    suffix < text.length - prefix &&
    suffix < next.length - caret &&
    text[text.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix++
  let out = next
  const shift = next.length - text.length
  for (const { at, end, token } of spans.reverse()) {
    const d = end <= prefix ? 0 : at >= text.length - suffix ? shift : null
    if (d !== null) out = out.slice(0, at + d) + token + out.slice(end + d)
  }
  return out
}
