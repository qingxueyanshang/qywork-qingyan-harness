/**
 * 覆盖范围：`paths/env-path.ts`（查找与启动外部程序所用的 PATH）。
 *
 * 原始失败形状：本进程启动后安装的程序只出现在注册表的 `Path` 中，启动时缓存的 PATH 没有它，重启之前设置页、命令与各项工具
 * 都无法找到它。以只含一个空目录的 PATH 代替启动时的 PATH，System32 等目录此时只存在于注册表中；期望值由 PowerShell 读取注册表得出。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentEnv, currentPath, whichCurrent } from './env-path.ts'

const WIN = process.platform === 'win32'
const saved = process.env.PATH

afterEach(() => {
  process.env.PATH = saved
})

/** 注册表中系统与用户的 `Path`（展开后的值），按系统在前的顺序。 */
function registryDirs(): string[] {
  const script =
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
    "[Environment]::GetEnvironmentVariable('Path', 'Machine'); " +
    "[Environment]::GetEnvironmentVariable('Path', 'User')"
  const out = Bun.spawnSync(['powershell.exe', '-NoProfile', '-Command', script], {
    stdout: 'pipe',
  }).stdout.toString()
  return out
    .split(/\r?\n/)
    .flatMap((line) => line.split(';'))
    .filter((dir) => dir.trim())
}

describe.if(WIN)('Windows', () => {
  test('本进程 PATH 之后追加注册表中有、本进程 PATH 中没有的目录，变量已展开', () => {
    const empty = mkdtempSync(join(tmpdir(), 'qywork-env-path-'))
    process.env.PATH = empty
    const dirs = currentPath().split(';')
    expect(dirs[0]).toBe(empty)
    const key = (dir: string) => dir.replace(/[\\/]+$/, '').toLowerCase()
    expect(dirs.slice(1).map(key)).toEqual([...new Set(registryDirs().map(key))])
    expect(currentPath().toLowerCase()).toContain('\\system32')
    expect(currentPath()).not.toContain('%')
  })

  test('已在本进程 PATH 中的目录不重复，顺序不变', () => {
    const [first] = registryDirs()
    process.env.PATH = `${first!.toUpperCase()}\\`
    const dirs = currentPath().split(';')
    expect(dirs[0]).toBe(`${first!.toUpperCase()}\\`)
    expect(dirs.slice(1).map((d) => d.toLowerCase())).not.toContain(first!.toLowerCase())
  })

  test('只在注册表 Path 中的程序可以找到，并按该 PATH 启动', () => {
    process.env.PATH = mkdtempSync(join(tmpdir(), 'qywork-env-path-'))
    const whoami = whichCurrent('whoami')
    expect(whoami?.toLowerCase()).toEndWith('\\system32\\whoami.exe')
    const env = currentEnv()
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toHaveLength(1)
    expect(Bun.spawnSync(['whoami'], { env, stdout: 'ignore' }).exitCode).toBe(0)
  })
})

test.if(!WIN)('Windows 以外的平台为本进程的 PATH', () => {
  process.env.PATH = '/usr/bin:/bin'
  expect(currentPath()).toBe('/usr/bin:/bin')
  expect(currentEnv().PATH).toBe('/usr/bin:/bin')
})
