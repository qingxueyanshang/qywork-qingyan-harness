/**
 * 命令失败时附在退出码之后的说明：按输出中的失败形状写明原因与下一步。只在能确定原因时附加，否则为空串。
 *
 * - 未找到 python、python3、pip、pip3、py：写明本机的解释器路径。
 * - 沙箱拒绝（Operation not permitted、Permission denied、Read-only file system）：被拒绝的路径位于全局数据目录中时，
 *   是 QyWork 的沙箱规则未覆盖的启动或读取；位于其他凭证目录中时，是对凭证目录的屏蔽；自动审批模式下写入可写根以外、
 *   且 QyWork 进程自身可以写入该位置时，是该模式的写入边界。其余拒绝来自系统或文件权限，不附加说明：
 *   说明写错原因时，模型会请用户执行无效的操作。
 * - 处理器架构不一致：写明文件、当前架构与重建该文件所在虚拟环境的命令。
 * - 缺少 Python 模块：写明模块名与安装命令。
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
import { freemem, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { globalPythonDir, globalScopeRoot } from '@qywork/agent'
import { defaultMaskPaths } from '../process/sandbox.ts'

export interface FailureContext {
  /** 本次命令是否运行在内核沙箱中。 */
  sandboxActive: boolean
  /** 进程启动目录，命令内部可能切换目录。 */
  cwd: string
  /** 命令中的 `python` 实际运行的解释器（工作区环境或本机解释器）；未找到时为 null。 */
  python: string | null
  /** 自动审批模式：写入限于可写根与临时目录。 */
  restricted: boolean
  /** 可写根：工作区与额外目录。 */
  writable: readonly string[]
  /** 重建 Office 文档库所在环境的命令；不适用时为 null。 */
  officeRebuild: string | null
}

const NOT_FOUND = [
  /(?:^|[\s:])(python3?|pip3?|py): (?:command )?not found/m,
  /command not found: (python3?|pip3?|py)\b/m,
  /The term '(python3?|pip3?|py)' is not recognized/m,
]
const DENIED = /Operation not permitted|Permission denied|Read-only file system/
const ARCH = /incompatible architecture \(have '([^']+)', need ([^)]+)\)/
const MODULE = /ModuleNotFoundError: No module named '([^']+)'/
/** 临时目录：两个沙箱后端都放行写入。macOS 的 `/var` 是 `/private/var` 的链接，报错中两种写法都会出现。 */
const TEMP_DIRS = ['/tmp', '/private/tmp', '/private/var/folders', '/var/folders']

/** 失败说明，以「。」开头；没有可确定的原因时为空串。 */
export function failureNote(exitCode: number, stderr: string, ctx: FailureContext): string {
  if (
    /^(?:OpenBLAS error: Memory allocation (?:still )?failed\b|(?:numpy\.\S+\._Array|builtins\.)?MemoryError(?:\s*$|:))/m.test(
      stderr,
    )
  ) {
    return `。内存分配失败，命令结束时可用物理内存约 ${(freemem() / 2 ** 30).toFixed(1)} GiB。改为单进程分批处理，减少每批数据量，避免同时保留全部帧。`
  }
  const text = arch(stderr, ctx) ?? missingModule(stderr, ctx) ?? notFound(exitCode, stderr, ctx)
  if (text) return `。${text}`
  const denied = sandboxDenied(stderr, ctx)
  if (denied) return denied
  if (
    /^(?:FileNotFoundError:|(?:rg|grep|cat|ls|sed|cp|mv|bash|sh): .+?(?:No such file or directory|系统找不到指定的(?:文件|路径))|.+?: can't open file .+?\[Errno 2\])/m.test(
      stderr,
    )
  ) {
    return `。命令启动目录：${ctx.cwd}。`
  }
  return ''
}

function notFound(exitCode: number, stderr: string, ctx: FailureContext): string | null {
  if (!ctx.python) return null
  for (const re of NOT_FOUND) {
    const m = re.exec(stderr)
    if (m && (exitCode === 127 || re === NOT_FOUND[2])) {
      return `未找到命令 ${m[1]}。本机的 Python 解释器为 ${ctx.python}，命令中可使用该路径。`
    }
  }
  return null
}

function missingModule(stderr: string, ctx: FailureContext): string | null {
  const m = MODULE.exec(stderr)
  if (!m || !ctx.python) return null
  const name = m[1]!.split('.')[0]
  return `缺少 Python 模块 ${name}。确认对应的包名后，执行 ${quoted(ctx.python)} -m pip install <包名> 安装。`
}

function arch(stderr: string, ctx: FailureContext): string | null {
  const m = ARCH.exec(stderr)
  const need = m ? [...m[2]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!) : []
  if (!m || !need.length) return null
  const file = /tried: '([^']+)'/.exec(stderr)?.[1] ?? /dlopen\(([^,]+),/.exec(stderr)?.[1]
  if (!file) return null
  const command = rebuildCommand(file, ctx)
  if (!command) return null
  return `${file} 的处理器架构与当前 Python 不一致（当前为 ${need.at(-1)}）。执行以下命令重建 Python 环境：${command}`
}

/**
 * 重建 `file` 所在虚拟环境的命令。Office 文档库所在环境使用 runtime 给出的命令（重建后安装文档库）；
 * 其余虚拟环境以基础解释器 `--clear` 重建，保留「继承全局包」的设置。不在虚拟环境中时为 null。
 */
function rebuildCommand(file: string, ctx: FailureContext): string | null {
  let root: string | null = null
  for (let d = dirname(file); d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, 'pyvenv.cfg'))) {
      root = d
      break
    }
  }
  if (!root) return null
  if (ctx.officeRebuild && samePath(root, globalPythonDir())) return ctx.officeRebuild
  let cfg = ''
  try {
    cfg = readFileSync(join(root, 'pyvenv.cfg'), 'utf8')
  } catch {
    return null
  }
  const home = /^\s*home\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1]
  const base = home && existsSync(join(home, 'python3')) ? join(home, 'python3') : null
  if (!base) return null
  const inherit = /^\s*include-system-site-packages\s*=\s*true\s*$/im.test(cfg)
  return `${quoted(base)} -m venv --clear${inherit ? ' --system-site-packages' : ''} ${quoted(root)}`
}

function sandboxDenied(stderr: string, ctx: FailureContext): string {
  if (!ctx.sandboxActive) return ''
  const line = stderr.split(/\r?\n/).find((l) => DENIED.test(l))
  const path = line ? deniedPath(line) : null
  if (!line || !path) return ''
  const original = line.trim()
  const qywork = [join(homedir(), '.qywork'), globalScopeRoot()]
  if (qywork.some((m) => within(m, path))) {
    return `。系统安全策略拒绝了 ${path} 的启动或文件访问（原文：${original}）。该问题需由 QyWork 修复；将本条原文告知用户，并建议用户更新至最新版本。`
  }
  const credentials = defaultMaskPaths().find((m) => within(m, path))
  if (credentials) {
    return (
      `。${path} 位于凭证目录 ${credentials} 中，内核沙箱禁止命令读取凭证目录（原文：${original}）。` +
      '这不是文件权限问题，chmod 或 sudo 无法解除；需要其中的凭证时，由用户经环境变量传入命令。'
    )
  }
  const allowed = [...ctx.writable, ...TEMP_DIRS].some((r) => within(r, path))
  if (ctx.restricted && !allowed && hostCanWrite(path)) {
    return (
      `。自动审批模式下，命令只能写入工作区、设置中添加的额外目录与临时目录，${path} 不在其中，写入被系统安全策略拒绝（原文：${original}）。` +
      '如任务需要写入该位置，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，' +
      'need 填写「将权限模式更改为完全访问」，由用户完成更改。'
    )
  }
  return ''
}

/**
 * 报错行中被拒绝的绝对路径：引号中的路径（`execvp() of '…'`、`cannot open \`…'`、Python 的 `: '…'`），
 * 其次是「程序: 路径: 原因」格式中原因之前的一段。
 */
function deniedPath(line: string): string | null {
  const q = /[`'"](\/[^`'"]+)['"]/.exec(line)
  if (q) return q[1]!
  const parts = line.split(': ')
  const at = parts.findIndex((p) => DENIED.test(p))
  const before = at > 0 ? parts[at - 1]!.trim() : ''
  return before.startsWith('/') ? before : null
}

/** QyWork 进程自身能否写入 `path`（不存在时按最近的已存在上级目录判定）。 */
function hostCanWrite(path: string): boolean {
  for (let p = path; ; p = dirname(p)) {
    if (existsSync(p)) {
      try {
        accessSync(p, constants.W_OK)
        return true
      } catch {
        return false
      }
    }
    if (p === dirname(p)) return false
  }
}

function within(dir: string, path: string): boolean {
  const d = dir.replace(/\/+$/, '')
  return path === d || path.startsWith(`${d}/`)
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  return real(a) === real(b)
}

function quoted(s: string): string {
  return /[\s'"]/.test(s) ? `"${s}"` : s
}
