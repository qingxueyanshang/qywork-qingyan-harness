import { describe, expect, test } from 'bun:test'
import { isSkillDescription, parseSkillFrontmatter } from './skill.ts'

describe('技能前置元信息', () => {
  test('解析 name 与 description', () => {
    expect(parseSkillFrontmatter('---\nname: 发版\ndescription: 发布一个版本\n---\n正文')).toEqual({
      name: '发版',
      description: '发布一个版本',
    })
  })

  test('去除可选引号', () => {
    expect(parseSkillFrontmatter('---\nname: "带引号"\n---').name).toBe('带引号')
    expect(parseSkillFrontmatter("---\nname: '单引号'\n---").name).toBe('单引号')
  })

  test('无前置元信息时返回空，不抛出异常', () => {
    expect(parseSkillFrontmatter('直接是正文')).toEqual({ name: '', description: '' })
  })

  test('未知键被忽略：新增字段时已有技能不会报错', () => {
    const m = parseSkillFrontmatter('---\nname: a\nversion: 3\nauthor: b\n---')
    expect(m.name).toBe('a')
  })

  test('只读取顶层键：嵌套映射中的同名键不覆盖技能的 name 与 description', () => {
    const m = parseSkillFrontmatter(
      '---\nname: review\ndescription: 文献综述\nmetadata:\n  name: 作者\n  env:\n    - key: API_KEY\n      description: 接口密钥\n---',
    )
    expect(m).toEqual({ name: 'review', description: '文献综述' })
  })

  test('块标量与多行引号字符串合并为一行，紧接的顶层键不计入', () => {
    for (const indicator of ['|', '|-', '>', '>-']) {
      const m = parseSkillFrontmatter(
        `---\nname: demo\ndescription: ${indicator}\n  第一行。\n\n  Use when asked.\nlicense: MIT\n---`,
      )
      expect(m).toEqual({ name: 'demo', description: '第一行。 Use when asked.' })
    }
    expect(
      parseSkillFrontmatter('---\ndescription:\n  "Solve problems, as in\n  \'prove this\'."\n---')
        .description,
    ).toBe("Solve problems, as in 'prove this'.")
    expect(parseSkillFrontmatter('---\ndescription: plain\n  scalar\n---').description).toBe(
      'plain scalar',
    )
  })

  test('相邻两行都是中文时直接拼接，与英文相邻时加空格', () => {
    expect(
      parseSkillFrontmatter(
        '---\ndescription: >\n  扫描磁盘，找出\n  占空间大户。\n  Use when\n  磁盘满了\n---',
      ).description,
    ).toBe('扫描磁盘，找出占空间大户。 Use when 磁盘满了')
  })

  test('没有内容的块标量为空描述', () => {
    expect(parseSkillFrontmatter('---\nname: a\ndescription: |\n---').description).toBe('')
  })

  test('空描述与块标量的引导符不能作为索引', () => {
    expect(isSkillDescription('')).toBe(false)
    expect(isSkillDescription('|')).toBe(false)
    expect(isSkillDescription('>-')).toBe(false)
    expect(isSkillDescription('发布一个版本')).toBe(true)
  })
})
