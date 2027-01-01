/** 使用构建目录中的真实 CPython 与系统管道；缺少随包资源时仅检查拒绝路径。 */
import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from '@qywork/core/until.test-helper'
import { startCommandRunner } from '../../runner.ts'
import { setCommandRunner } from '../spawn.ts'
import { detectMobilePython, launchPython, openPackagedPython, probePython } from './host.ts'

const dir = process.env.QYWORK_TEST_WASI
const signal = new AbortController().signal
test('桌面或远程页面没有移动解释器，包不完整时不启动任何程序', async () => {
  expect(await detectMobilePython(true, signal)).toBeNull()
  if (process.platform !== 'android') expect(await detectMobilePython(false, signal)).toBeNull()
  const invalid = await mkdtemp(join(tmpdir(), 'invalid-wasi-'))
  await writeFile(join(invalid, 'python.wasm'), '无效')
  await expect(launchPython(invalid, 'print(1)', signal)).rejects.toThrow('校验失败')
  await expect(launchPython(invalid, 'print(1)', AbortSignal.abort())).rejects.toThrow()
})

test.skipIf(!dir)(
  '隔离脚本只收到显式输入，不能访问宿主文件、环境、命令或网络',
  async () => {
    await probePython(dir!, signal)
    const command = await launchPython(
      dir!,
      `import math, sys, os, socket, subprocess
print(input(), math.factorial(8), sys.platform, len(os.environ))
for f in (lambda:open('python.wasm'), lambda:open('/etc/hosts'), lambda:open('/tmp/test','w'), lambda:socket.socket(), lambda:subprocess.run(['ls'])):
    try: f()
    except Exception: print('denied')
    else: raise RuntimeError('意外获得宿主权限')`,
      signal,
    )
    command.write('测试\n')
    command.end()
    const result = await command.done
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      '测试 40320 wasi 0',
      ...Array(5).fill('denied'),
    ])
  },
  30000,
)

test.skipIf(!dir)(
  '服务执行器能交付交互输入，关闭宿主后原终端停止且不能重开',
  async () => {
    const runner = startCommandRunner([
      process.execPath,
      '-e',
      `import {runCommandRunner} from ${JSON.stringify(Bun.fileURLToPath(new URL('../../runner.ts', import.meta.url)))}; runCommandRunner()`,
    ])
    setCommandRunner(runner)
    const life = new AbortController()
    try {
      const python = await openPackagedPython(dir!, life.signal)
      let output = ''
      const terminal = await python.terminal(signal, (_, text) => {
        output += text
      })
      await until(() => output.includes('>>>'), '通过服务执行器交互')
      terminal.write('x=input()\n一行中文\nprint(x*2)\n')
      await until(() => output.includes('一行中文一行中文'), '服务执行器返回计算结果')
      life.abort()
      expect((await terminal.done).exitCode).not.toBe(0)
      expect(() => terminal.write('1')).toThrow('输入已关闭')
      await expect(python.terminal(signal, () => {})).rejects.toThrow()
    } finally {
      life.abort()
      setCommandRunner(null)
      runner.stop()
    }
  },
  30000,
)

test.skipIf(!dir)(
  '交互解释器保留变量，关闭输入后退出；中止不结束的脚本能回收子进程',
  async () => {
    let output = ''
    const terminal = await launchPython(dir!, null, signal, (_channel, text) => {
      output += text
    })
    try {
      await until(() => output.includes('>>>'), 'CPython 交互提示符')
      terminal.write('x=17\n')
      terminal.write('print(x*3)\n')
      await until(() => output.includes('51'), '复用变量')
      terminal.end()
      expect((await terminal.done).exitCode).toBe(0)
      expect(() => terminal.write('1')).toThrow('输入已关闭')
    } finally {
      await terminal.stop()
    }
    const abort = new AbortController()
    const loop = await launchPython(
      dir!,
      `print('active')\nwhile True: pass`,
      abort.signal,
      (_c, s) => {
        output += s
      },
    )
    loop.end()
    try {
      await until(() => output.includes('active'), '脚本进入执行')
      abort.abort()
      expect((await loop.done).exitCode).not.toBe(0)
    } finally {
      await loop.stop()
    }
  },
  30000,
)
