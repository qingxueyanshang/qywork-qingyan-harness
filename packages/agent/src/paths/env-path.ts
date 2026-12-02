/**
 * 查找与启动外部程序所用的 PATH。
 *
 * Bun 在启动时缓存环境：本进程运行期间安装的程序（winget 安装时把目录写入注册表中的 `Path`）不在 `process.env.PATH` 中；
 * 修改 `process.env.PATH` 也不改变 `Bun.which` 与 `Bun.spawn` 对命令名的解析，只有显式传入的 PATH
 * （`Bun.which` 的 `PATH` 参数、子进程的 `env`）生效。查找或启动外部程序时一律使用本文件的函数，不读取 `process.env.PATH`：
 * 读取它时，重启 QyWork 之前设置页、命令与各项工具都无法找到新安装的程序。
 */

import { dlopen, FFIType } from 'bun:ffi'

/** 64 位进程中的预定义句柄是符号扩展后的值，不要写成 0x80000001：零扩展的值不是预定义句柄。 */
const HKEY_CURRENT_USER = 0xffffffff80000001n
const HKEY_LOCAL_MACHINE = 0xffffffff80000002n
/** 只接受字符串；`REG_EXPAND_SZ` 中的变量由 `RegGetValueW` 展开后按 `REG_SZ` 返回。 */
const RRF_RT_REG_SZ = 0x2
/** 系统与用户环境变量所在的键，按新登录进程合并 `Path` 的顺序（系统在前）。 */
const ENVIRONMENT_KEYS = [
  [HKEY_LOCAL_MACHINE, 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'],
  [HKEY_CURRENT_USER, 'Environment'],
] as const

let regGetValue: ReturnType<typeof openRegGetValue> | null = null

function openRegGetValue() {
  const p = FFIType.ptr
  return dlopen('advapi32.dll', {
    RegGetValueW: { args: [FFIType.u64, p, p, FFIType.u32, p, p, p], returns: FFIType.i32 },
  }).symbols.RegGetValueW
}

function wide(text: string): Uint16Array {
  const out = new Uint16Array(text.length + 1)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
  return out
}

/** 注册表中一个环境变量键的 `Path`。只读取，不写入；读取失败时为 null。 */
function registryPath(root: bigint, key: string): string | null {
  regGetValue ??= openRegGetValue()
  const subKey = wide(key)
  const name = wide('Path')
  const size = new Uint32Array(1)
  if (regGetValue(root, subKey, name, RRF_RT_REG_SZ, null, null, size) !== 0) return null
  const data = new Uint16Array(Math.ceil(size[0]! / 2))
  if (regGetValue(root, subKey, name, RRF_RT_REG_SZ, null, data, size) !== 0) return null
  const end = data.indexOf(0)
  return Buffer.from(data.buffer, 0, (end < 0 ? data.length : end) * 2).toString('utf16le')
}

/**
 * 新启动的进程应取得的 PATH：本进程的 PATH；Windows 上其后追加注册表中系统与用户 `Path` 里有、本进程 PATH 中没有的目录，
 * 已有目录的顺序不变。目录按不区分大小写、忽略末尾分隔符比较。每次调用重新读取注册表。
 */
export function currentPath(): string {
  const inherited = process.env.PATH ?? ''
  if (process.platform !== 'win32') return inherited
  const key = (dir: string) => dir.replace(/[\\/]+$/, '').toLowerCase()
  const dirs = inherited.split(';').filter((d) => d.trim())
  const seen = new Set(dirs.map(key))
  for (const [root, sub] of ENVIRONMENT_KEYS) {
    for (const dir of (registryPath(root, sub) ?? '').split(';')) {
      if (!dir.trim() || seen.has(key(dir))) continue
      seen.add(key(dir))
      dirs.push(dir)
    }
  }
  return dirs.join(';')
}

/**
 * 本进程环境的副本，PATH 换为 `currentPath()`。沿用环境中原有的键名：Windows 上变量名不区分大小写，
 * 另写一个 `PATH` 会向子进程传入两份。
 */
export function currentEnv(): Record<string, string | undefined> {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  return { ...process.env, [key]: currentPath() }
}

/** 在 `currentPath()` 中查找可执行文件（Windows 上按 PATHEXT 补全扩展名）；未找到时为 null。 */
export function whichCurrent(name: string): string | null {
  return Bun.which(name, { PATH: currentPath() })
}
