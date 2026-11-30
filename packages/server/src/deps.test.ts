import { describe, expect, test } from 'bun:test'
import { Ports } from '@qywork/agent'
import { CloudSkillPort, LockedSkillsPort } from '@qywork/tools'
import { CLOUD_PROVIDER } from './cloud/account.ts'
import { builtinSkillPortOf } from './deps.ts'

const port: CloudSkillPort = {
  packages: [{ id: 'ppt', name: '演示文稿', description: '制作演示文稿' }],
  files: async () => ({ ok: true, value: [] }),
  read: async () => ({ ok: false, code: 'unavailable', message: '' }),
  search: async () => ({ ok: true, value: { matches: [], truncated: false } }),
  script: async () => ({ ok: false, code: 'unavailable', message: '' }),
}

describe('内置技能端口', () => {
  test('读取端口只在本轮经云端接口发送时提供：标记只由云端网关替换', () => {
    const deps = { builtinSkills: () => port }
    const cloud = new Ports(builtinSkillPortOf(deps, CLOUD_PROVIDER))
    expect(cloud.get(CloudSkillPort)).toBe(port)
    expect(cloud.get(LockedSkillsPort)).toBeNull()
  })

  test('经其他接口发送时只提供技能清单，模型据此告知用户切换到账号订阅的模型', () => {
    const deps = { builtinSkills: () => port }
    for (const provider of ['mine', undefined]) {
      const ports = new Ports(builtinSkillPortOf(deps, provider))
      expect(ports.get(CloudSkillPort)).toBeNull()
      expect(ports.get(LockedSkillsPort)?.packages).toEqual(port.packages)
    }
  })

  test('未登录、清单中没有内置技能或未配置云端时不提供', () => {
    expect(builtinSkillPortOf({ builtinSkills: () => null }, CLOUD_PROVIDER)).toEqual([])
    expect(builtinSkillPortOf({}, CLOUD_PROVIDER)).toEqual([])
  })
})
