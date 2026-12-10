/** 点选技能的消息引用。目录仅用于与当前可用清单比对，不用作读取路径。 */
export interface SkillReference {
  scope: 'project' | 'global' | 'builtin'
  name: string
  dir: string
}

export function skillReference(s: SkillReference): string {
  return `#[read_skill(name="skill:${s.scope}:${encodeURIComponent(s.name)}|${encodeURIComponent(s.dir)}")]`
}

export function parseSkillReference(text: string): SkillReference | null {
  const key =
    text.startsWith('#[read_skill(name="') && text.endsWith('")]')
      ? text.slice('#[read_skill(name="'.length, -3)
      : text
  const m = /^skill:(project|global|builtin):([^|\]\s"]+)\|([^|\]\s"]+)$/u.exec(key)
  if (!m) return null
  try {
    return {
      scope: m[1] as SkillReference['scope'],
      name: decodeURIComponent(m[2]!),
      dir: decodeURIComponent(m[3]!),
    }
  } catch {
    return null
  }
}
