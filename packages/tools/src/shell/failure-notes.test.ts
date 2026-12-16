/**
 * 覆盖 `shell/failure-notes.ts`：命令失败时附加的说明。
 * 原始失败形状取自 Mac 用户的会话导出：`python` 未找到（退出码 127）、沙箱拒绝启动工作区环境中的解释器、
 * 完全访问模式之外写入桌面被拒绝、缺少模块、包的处理器架构与解释器不一致。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FailureContext, failureNote } from './failure-notes.ts'

const WIN = process.platform === 'win32'
const ctx = (over: Partial<FailureContext> = {}): FailureContext => ({
  sandboxActive: true,
  cwd: '/work/subdir',
  python: '/Users/u/.qywork/python/bin/python3',
  restricted: true,
  writable: ['/Users/u/.qywork/workspaces/默认工作区'],
  officeRebuild: null,
  ...over,
})

let home: string | undefined
beforeEach(() => {
  home = process.env.QYWORK_HOME
})
afterEach(() => {
  if (home === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = home
})

test('仅在明确的内存分配错误后提示减少并发与单批用量', () => {
  for (const stderr of [
    'OpenBLAS error: Memory allocation still failed after 10 retries, giving up.\n',
    'Traceback (most recent call last):\r\nMemoryError\r\n',
    'numpy._core._exceptions._ArrayMemoryError: Unable to allocate 1.0 GiB',
  ]) {
    expect(failureNote(1, stderr, ctx())).toMatch(/内存分配失败.*GiB.*单进程分批/)
  }
  expect(failureNote(-1073740791, '', ctx())).toBe('')
  expect(failureNote(1, 'RuntimeError: see MemoryError handling', ctx())).toBe('')
})

test('文件缺失时给出启动目录，不根据命令输出推断最终路径', () => {
  for (const stderr of [
    'cat: missing: No such file or directory',
    'rg: lib/a.ts: 系统找不到指定的文件。 (os error 2)',
    "FileNotFoundError: [Errno 2] No such file or directory: 'a.txt'",
    "python: can't open file 'src/run.py': [Errno 2] No such file or directory",
  ]) {
    expect(failureNote(1, stderr, ctx())).toBe('。命令启动目录：/work/subdir。')
  }
  expect(failureNote(1, 'warning: No such file or directory', ctx())).toBe('')
})

describe('未找到命令', () => {
  test('退出码 127 且未找到 python3：写明本机的解释器路径', () => {
    expect(failureNote(127, '/bin/bash: python3: command not found\n', ctx())).toBe(
      '。未找到命令 python3。本机的 Python 解释器为 /Users/u/.qywork/python/bin/python3，命令中可使用该路径。',
    )
  })

  test('没有解释器或退出码不是 127 时不附加', () => {
    expect(failureNote(127, 'bash: python: command not found', ctx({ python: null }))).toBe('')
    expect(failureNote(1, 'bash: python: command not found', ctx())).toBe('')
  })
})

test('缺少模块：写明顶层模块名与以本机解释器安装的命令', () => {
  const stderr =
    "Traceback (most recent call last):\nModuleNotFoundError: No module named 'cv2.data'\n"
  expect(failureNote(1, stderr, ctx({ python: '/opt/my python/bin/python3' }))).toBe(
    '。缺少 Python 模块 cv2。确认对应的包名后，执行 "/opt/my python/bin/python3" -m pip install <包名> 安装。',
  )
})

describe('处理器架构不一致', () => {
  const arch = (file: string) =>
    `ImportError: dlopen(${file}, 0x0002): tried: '${file}' (mach-o file, but is an incompatible architecture (have 'x86_64', need 'arm64e' or 'arm64'))`

  test('文件在虚拟环境中：以基础解释器带 --clear 重建，保留继承全局包的设置', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-arch-'))
    const base = join(dir, 'base')
    const env = join(dir, 'ws', '.tmp', 'python')
    await mkdir(base, { recursive: true })
    await writeFile(join(base, 'python3'), '')
    await mkdir(join(env, 'lib'), { recursive: true })
    await writeFile(
      join(env, 'pyvenv.cfg'),
      `home = ${base}\ninclude-system-site-packages = true\nversion = 3.9.6\n`,
    )
    const file = join(env, 'lib', 'etree.so')
    expect(failureNote(1, arch(file), ctx())).toBe(
      `。${file} 的处理器架构与当前 Python 不一致（当前为 arm64）。执行以下命令重建 Python 环境：` +
        `${join(base, 'python3')} -m venv --clear --system-site-packages ${env}`,
    )
  })

  test('文件在文档库所在环境中：使用重建并安装文档库的命令', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-arch-office-'))
    process.env.QYWORK_HOME = dir
    const env = join(dir, 'python')
    await mkdir(join(env, 'lib'), { recursive: true })
    await writeFile(join(env, 'pyvenv.cfg'), 'home = /nonexistent\n')
    const file = join(env, 'lib', 'etree.so')
    const note = failureNote(1, arch(file), ctx({ officeRebuild: 'cd office && rebuild' }))
    expect(note).toEndWith('执行以下命令重建 Python 环境：cd office && rebuild')
  })

  test('文件不在虚拟环境中时没有可给出的命令，不附加', () => {
    expect(failureNote(1, arch('/nowhere/etree.so'), ctx())).toBe('')
  })
})

describe('沙箱拒绝', () => {
  test('全局数据目录中的启动被拒绝：写明原文，需由 QyWork 修复', () => {
    process.env.QYWORK_HOME = '/Users/u/.qywork'
    const line =
      ': realpath: /Users/u/.qywork/workspaces/默认工作区/.tmp/python/bin/: Operation not permitted'
    expect(failureNote(1, `${line}\n`, ctx())).toBe(
      '。系统安全策略拒绝了 /Users/u/.qywork/workspaces/默认工作区/.tmp/python/bin/ 的启动或文件访问' +
        `（原文：${line.trim()}）。该问题需由 QyWork 修复；将本条原文告知用户，并建议用户更新至最新版本。`,
    )
    const exec =
      "sandbox-exec: execvp() of '/Users/u/.qywork/python/bin/python3' failed: Operation not permitted"
    expect(failureNote(1, exec, ctx())).toContain(
      '拒绝了 /Users/u/.qywork/python/bin/python3 的启动',
    )
  })

  test('没有沙箱时不附加', () => {
    process.env.QYWORK_HOME = '/Users/u/.qywork'
    const line = ': realpath: /Users/u/.qywork/x/: Operation not permitted'
    expect(failureNote(1, line, ctx({ sandboxActive: false }))).toBe('')
  })

  test.skipIf(WIN)('其他凭证目录中的读取被拒绝：写明凭证目录不可读取', () => {
    const ssh = join(process.env.HOME ?? '/root', '.ssh', 'known_hosts')
    const note = failureNote(1, `cat: ${ssh}: Operation not permitted`, ctx())
    expect(note).toContain(`${ssh} 位于凭证目录`)
    expect(note).toContain('chmod 或 sudo 无法解除')
  })

  /** 原始失败形状：`mkdir ~/Desktop/…` 被沙箱拒绝，模型三次请用户在系统设置中授权桌面访问。 */
  test.skipIf(WIN)(
    '自动审批模式下写入可写根以外、QyWork 进程自身可写：写明写入边界与处理方式',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'qywork-denied-'))
      const target = join(dir, 'Desktop', 'MBTI_12页')
      const line = `mkdir: ${target}: Operation not permitted`
      const note = failureNote(1, line, ctx({ writable: ['/nonexistent-ws'] }))
      expect(note).toBe(
        `。自动审批模式下，命令只能写入工作区、设置中添加的额外目录与临时目录，${target} 不在其中，` +
          `写入被系统安全策略拒绝（原文：${line}）。如任务需要写入该位置，应调用 write_todos，` +
          '将对应待办项的状态设为 blocked，blocker 设为 user_only，need 填写「将权限模式更改为完全访问」，由用户完成更改。',
      )
      // 完全访问模式下沙箱不限制写入位置，同样的拒绝来自系统，不附加。
      expect(failureNote(1, line, ctx({ restricted: false, writable: ['/nonexistent-ws'] }))).toBe(
        '',
      )
    },
  )

  test.skipIf(WIN || process.getuid?.() === 0)(
    'QyWork 进程自身同样无法写入时，拒绝来自系统或文件权限，不附加',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'qywork-denied-ro-'))
      await chmod(dir, 0o500)
      try {
        const line = `mkdir: ${join(dir, 'x')}: Permission denied`
        expect(failureNote(1, line, ctx({ writable: ['/nonexistent-ws'] }))).toBe('')
      } finally {
        await chmod(dir, 0o700)
      }
    },
  )
})
