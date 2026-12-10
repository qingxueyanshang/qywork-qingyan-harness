import { expect, test } from 'bun:test'
import { skillReference } from '@qywork/core'
import { editSkillMentionText, skillMentionText } from './skill-mention-text.ts'

test('编辑引用前后文字仍保留所选目录，编辑引用内部则移除原绑定', () => {
  const first = skillReference({ scope: 'project', name: '同名', dir: '/a/1' })
  const second = skillReference({ scope: 'project', name: '同名', dir: '/a/2' })
  const label = skillMentionText(first)
  const raw = `${first} ${second}`
  expect(editSkillMentionText(raw, label, 0)).toBe(second)
  expect(editSkillMentionText(raw, label, label.length)).toBe(first)
  expect(editSkillMentionText(raw, `前 ${label} ${label}`, 2)).toBe(`前 ${raw}`)
  expect(editSkillMentionText(raw, `#改名 ${label}`, 3)).toBe(`#改名 ${second}`)
})
