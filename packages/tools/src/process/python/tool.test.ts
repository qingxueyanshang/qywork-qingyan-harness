/** 验证 run_python 的注册条件、裁决、标准输入、退出码、脱敏与解释器生命周期。 */
import { expect, test } from 'bun:test'
import { openBatchBudget, Ports, provide, ToolRegistry } from '@qywork/agent'
import { baseCtx } from '@qywork/agent/fixtures.test-helper'
import { openPackagedPython, outputLimit } from './host.ts'
import { MobilePythonPort, mobilePythonTool } from './tool.ts'

const dir = process.env.QYWORK_TEST_WASI
const registry = new ToolRegistry()
registry.register(mobilePythonTool)
function run(code: string, ports: Ports, allow = true, stdin?: string) {
  return registry.execute(
    'run_python',
    { code, ...(stdin === undefined ? {} : { stdin }) },
    {
      ...baseCtx('python'),
      emit: () => {},
      port: ports.get,
      state: openBatchBudget(new Map(), Infinity, 0),
      secrets: { values: ['private-sample-123'] },
      requestPermission: async () =>
        allow
          ? { allowed: true as const }
          : { allowed: false as const, reason: '当前角色未获授权' },
    },
  )
}

test('解释器端口未接入、角色未授权、宿主不符时均不执行', async () => {
  expect(mobilePythonTool.requires).toEqual([MobilePythonPort])
  expect(mobilePythonTool.permissionEffect).toBe('execute')
  let count = 0
  const ports = new Ports([
    provide(MobilePythonPort, {
      async run() {
        count++
        throw Error('不应调用')
      },
    }),
  ])
  expect((await run('pass', new Ports())).executed).toBe(false)
  expect((await run('pass', ports, false)).errorKind).toBe('permission_denied')
  if (process.platform !== 'android') expect((await run('pass', ports)).executed).toBe(false)
  expect(count).toBe(0)
})

test.skipIf(!dir)(
  '包内 Python 实际执行源码、处理标准输入和错误，宿主关闭后拒绝新调用',
  async () => {
    const lifetime = new AbortController()
    const python = await openPackagedPython(dir!, lifetime.signal)
    const ports = new Ports([provide(MobilePythonPort, python)])
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'android' })
      expect((await run('   ', ports)).executed).toBe(false)
      const result = await run(
        'import sys;print(len(sys.stdin.read()),42);print("private-sample-123")',
        ports,
        true,
        '好'.repeat(9000),
      )
      expect(result.status).toBe('success')
      expect(result.message).toContain('9000 42')
      expect(result.message).not.toContain('private-sample-123')
      const failure = await run('raise ValueError("示例")', ports)
      expect(failure.status).toBe('failure')
      expect(failure.message).toContain('ValueError: 示例')
      expect(failure.data?.exitCode).toBe(1)
      lifetime.abort()
      await expect(python.run('pass', '', new AbortController().signal)).rejects.toThrow()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      lifetime.abort()
    }
  },
  30000,
)

test.skipIf(!dir)(
  '输出达到上限即停止进程，之后的死循环不会遗留在后台',
  async () => {
    const lifetime = new AbortController()
    try {
      const host = await openPackagedPython(dir!, lifetime.signal)
      const result = await host.run(
        `print('x'*${outputLimit + 10})\nwhile True: pass`,
        '',
        AbortSignal.timeout(10000),
      )
      expect(result.stdout.length).toBe(outputLimit)
      expect(result.exitCode).not.toBe(0)
    } finally {
      lifetime.abort()
    }
  },
  30000,
)
