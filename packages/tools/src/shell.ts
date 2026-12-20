/**
 * shell 工具。
 *
 * 这是权限模型中风险最高的工具：一条命令可执行的操作没有上界。设计取舍是
 * 不依赖字符串检查保证安全：命令注入的黑名单无法覆盖所有构造方式。
 * 实际的防线是：
 *
 * 1. 每次调用都经过权限检查（`auto` 模式下由硬边界与静态规则裁决，不弹出确认框）。
 * 2. cwd 的范围与写入相同：根目录（工作区 + 显式配置的额外目录）之外位于家目录或系统目录中的位置拒绝。
 * 3. 凭证不进入子进程，输出中出现的凭证明文也要屏蔽，见下。
 * 4. 命令不因没有输出而被终止：长时间没有输出且进程树空闲时转入后台并通知模型，输出经投递限制后交给模型，
 *    防止耗尽上下文；转入后台的命令由服务进程级的任务表持有（`CommandPort`），由模型、用户或应用退出结束，
 *    每条输出流只保留最近的一段。
 * 5. 不对 shell 解释符做「安全化」处理，原样执行裁决过的命令。
 * 6. 在有内核沙箱的平台上再加一层（`process/sandbox.ts`）：这一层不检查命令文本，
 *    它弥补的正是前五条无法覆盖的部分，即未预料到的写法。
 *
 * 第 3 条是一道独立的防线：子进程环境不得是 `env: { ...process.env }`，否则模型生成的命令会继承
 * 完整环境，包括 `ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY`。模型的输出是不可信输入：它读取的网页、
 * 依赖的 README、`AGENTS.md` 中一句提示注入即可造成泄露。
 *
 * 仅靠操作系统级沙箱不够：沙箱是否存在取决于平台，原生 Windows 上目前没有
 * （`process/sandbox.ts` 会如实报告）。剥离环境变量在所有平台上都成立，
 * 因此它不是沙箱的替代，而是沙箱之下的保底：无法取得明文，泄露就不会离开本机。
 *
 * 剥离输入的同时输出侧也要屏蔽：只处理输入侧时，一句 `cat .env` 仍会把 key
 * 写入上下文再发给 provider。屏蔽发生在落盘与回传之前：
 * 先落盘再屏蔽，磁盘上的副本仍是明文。
 *
 * agent 使用管道而不是 PTY：交互式终端面板使用 Tauri 的 portable-pty，
 * 面向用户操作，与本文件无关。
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import {
  currentEnv,
  deliveredTokens,
  recordBatchSpent,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from '@qywork/agent'
import type { FileChange, IntermediateResourceRef } from '@qywork/core'
import { idArg } from './args.ts'
import { builtinScript } from './cloud-skills/script.ts'
import { writeWholeFile } from './files.ts'
import { fontRoots } from './fonts/roots.ts'
import { classifyAddress } from './net-safety.ts'
import {
  conversationTempDir,
  PROTECTED_DIRS,
  pythonLauncherDir,
  resolveCommandDir,
  rootsOf,
  workspacePythonBin,
  workspacePythonDir,
} from './paths.ts'
import { type CollectedProcess, collectProcess } from './process/collect.ts'
import type { CommandShell } from './process/command-shell.ts'
import { defaultReadablePaths, type SandboxPolicy } from './process/sandbox.ts'
import { spawnGuarded } from './process/spawn.ts'
import { killTree, treeBusy } from './process/tree.ts'
import type { ProcessInput, ProcessLike } from './runner.ts'
import { createStreamRedactor, scrubEnv } from './secrets.ts'
import { type FailureContext, failureNote } from './shell/failure-notes.ts'
import { type CommandOutput, CommandPort, PythonPort } from './shell/port.ts'
import { deliver, excerptBytes } from './sink.ts'
import { openChangeWindow } from './workspace-watch.ts'

const DEFAULT_TIMEOUT_MS = 120_000

/**
 * 单条命令运行时长的上限。
 *
 * 导出是因为本机单次工具执行的时长上限只应有一个值。外部 CLI 自身也执行
 * 构建与测试，它一侧的静默时限取同一个值；各写一份必然出现偏差。
 */
export const MAX_TIMEOUT_MS = 600_000

/**
 * 命令已退出，但其派生的后代进程仍持有输出管道。
 *
 * 必须告知模型：模型据此才能得知后台留有进程（启动服务的脚本即属此类），
 * 且该进程此后的输出不会进入本次结果，只能查看它自己的日志。
 * 不告知时，这一事实在结果中完全不可见，而它是这类命令唯一关键的事实。
 */
const BACKGROUND_HELD =
  '。注意：命令已退出，但命令遗留的后台进程仍在运行并持有输出管道；' +
  '本次结果只含命令自身的输出，不含该进程此后的输出。'

/**
 * 工作区观察器收尾时在途事件未全部交付、忽略判定执行失败，或收尾扫描达到上限而停止。
 *
 * 必须说明：否则一次未执行完的过滤与一次确实没有改动的执行，在结果中完全相同。
 */
const WATCH_INCOMPLETE =
  '。注意：本次文件改动的观察范围不完整，清单可能有遗漏，也可能混入了被忽略的产物。'

/**
 * 后台命令每条输出流至少保留的字符数，超出后从头部按块丢弃（`RecentOutput`）。
 *
 * 取值依据：本仓库全量测试的完整输出实测约 24 万字节，此值能完整容纳一次长时间构建或测试的输出；
 * 超出它的是持续运行的服务日志，有用的是最近的部分。每次读取都把保留的内容整份写入正文库，此值同时限制单次写入量。
 */
const KEPT_OUTPUT_CHARS = 1 << 20
/** 丢弃的单位：保留量在上限与上限加一块之间，每片输出不触发对整串的切分。 */
const KEPT_BLOCK_CHARS = 1 << 16

/**
 * 一条输出流最近的一段。末块未满时并入末块，去除首块后仍不少于上限时整块丢弃首块。
 * 收到的文字按块长切分后写入：管道一次传入的文字可以超过上限，整段作为一块时没有可丢弃的首块，保留量不受上限约束。
 */
export class RecentOutput {
  private readonly blocks: string[] = []
  private size = 0
  /** 已从头部丢弃的字符数。 */
  dropped = 0

  push(text: string): void {
    for (let at = 0; at < text.length; at += KEPT_BLOCK_CHARS) {
      this.add(text.slice(at, at + KEPT_BLOCK_CHARS))
    }
  }

  private add(text: string): void {
    const tail = this.blocks.at(-1)
    if (tail !== undefined && tail.length < KEPT_BLOCK_CHARS) {
      this.blocks[this.blocks.length - 1] = tail + text
    } else {
      this.blocks.push(text)
    }
    this.size += text.length
    while (this.blocks.length > 1) {
      const head = this.blocks[0] as string
      if (this.size - head.length < KEPT_OUTPUT_CHARS) break
      this.blocks.shift()
      this.size -= head.length
      this.dropped += head.length
    }
  }

  text(): string {
    return this.blocks.join('')
  }
}

/** 后台命令丢弃过输出时的说明：模型据此得知读取到的不是全文。没有丢弃时为空串。 */
function droppedNote(dropped: { stdout: number; stderr: number }): string {
  const parts = (['stdout', 'stderr'] as const)
    .filter((channel) => dropped[channel] > 0)
    .map((channel) => `${channel} 已丢弃最早的 ${dropped[channel]} 个字符`)
  return parts.length
    ? `。注意：后台命令每条输出流只保留最近的约 ${KEPT_OUTPUT_CHARS} 个字符，${parts.join('，')}`
    : ''
}

/**
 * 本轮已报告的工作区相对路径，存放在 `ctx.state`（run 级，每条消息一个）。
 *
 * 观察器用它对账：删除整个目录时递归 watch 只为目录产生一条事件，其中的文件
 * 在事件与扫描两条来源中都不可见，不对账就停留在最后一次观察到的状态。
 */
const REPORTED_PATHS_KEY = 'shell.reportedPaths'

function turnReported(state: Map<string, unknown>): Set<string> {
  const known = state.get(REPORTED_PATHS_KEY)
  if (known instanceof Set) return known as Set<string>
  const fresh = new Set<string>()
  state.set(REPORTED_PATHS_KEY, fresh)
  return fresh
}

function trackReported(reported: Set<string>, changes: FileChange[]): void {
  for (const c of changes) {
    if (c.changeType === 'deleted') reported.delete(c.path)
    else reported.add(c.path)
  }
}

/**
 * 剥离凭证后的本进程环境。会执行模型可写内容的子进程共用此判据：`run_command` 与 `office`（经 `commandEnv`），
 * 以及 git（仓库中的钩子与 `core.fsmonitor` 等配置项可由模型写入，git 执行它们时传入的即为这份环境）。
 * 缺少 `secrets` 时按没有已知凭证处理，缺少 `envAllowList` 时放行 `DEFAULT_ENV_ALLOW`。
 * PATH 取 `currentEnv()` 中的值：本进程启动后安装的程序在子进程中同样可用，子进程按它解析命令名。
 */
export function scrubbedEnv(
  opts: Pick<ToolContext, 'secrets' | 'envAllowList'>,
): Record<string, string> {
  return scrubEnv(currentEnv(), opts.secrets ?? { values: [] }, {
    allow: opts.envAllowList ?? DEFAULT_ENV_ALLOW,
  })
}

/**
 * 执行模型代码的子进程所用的环境变量：剥离凭证、加入非交互设置、临时目录指向工作区 `.tmp`。
 *
 * `run_command` 与 `office` 共用此函数：两处各自拼装时，一处遗漏凭证剥离不会产生任何报错。
 * Windows 上为直接启动进程的调用提供 Bun 可执行文件，不能将 npm 的 `bun.cmd` 当作 `bun.exe`。
 * NON_INTERACTIVE_ENV 放在剥离之后：它由本文件注入，不含凭证，也不应被变量名规则误删。
 */
export async function commandEnv(
  ctx: Pick<
    ToolContext,
    'secrets' | 'envAllowList' | 'workspaceRoot' | 'conversationId' | 'unrestrictedPaths'
  > &
    Partial<Pick<ToolContext, 'port'>>,
): Promise<Record<string, string>> {
  const env = {
    ...scrubbedEnv(ctx),
    ...NON_INTERACTIVE_ENV,
    ...(await tmpEnv(conversationTempDir(ctx.workspaceRoot, ctx.conversationId))),
    // 字体目录：技能脚本按同一份清单查找字体文件，与渲染器可绘制的字体一致。
    QYWORK_FONT_DIRS: fontRoots().join(delimiter),
  }
  const withBun = process.platform === 'win32' ? withWindowsBun(env) : env
  // auto 模式下工作区环境创建失败时同样指向本机解释器：运行环境一节写明「命令中的 python 指向该解释器」。
  const venv = ctx.unrestrictedPaths ? null : withWorkspacePython(withBun, ctx.workspaceRoot)
  if (venv) return venv
  const python = ctx.port?.(PythonPort)?.interpreter() ?? null
  return python ? withGlobalPython(withBun, ctx.workspaceRoot, python) : withBun
}

/** 安装版运行时名为 qy.exe。仅当 PATH 解析到 npm 启动脚本时补入已安装的二进制目录，不覆盖现有程序。 */
function withWindowsBun(env: Record<string, string>): Record<string, string> {
  const result = prependPath(env, [dirname(process.execPath)])
  if (basename(process.execPath).toLowerCase() === 'bun.exe') return result
  const key = pathKey(result)
  const path = result[key]!
  const launcher = Bun.which('bun', { PATH: path })
  if (!launcher || !isAbsolute(launcher) || basename(launcher).toLowerCase() !== 'bun.cmd') {
    return result
  }
  const bin = join(dirname(launcher), 'node_modules', 'bun', 'bin')
  if (existsSync(join(bin, 'bun.exe'))) result[key] = path + delimiter + bin
  return result
}

/** Windows 上变量名不区分大小写，另写一个 `PATH` 会传入两份。 */
function pathKey(env: Record<string, string>): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
}

function prependPath(env: Record<string, string>, dirs: readonly string[]): Record<string, string> {
  const key = pathKey(env)
  return { ...env, [key]: [...dirs, ...(env[key] ? [env[key]] : [])].join(delimiter) }
}

/**
 * 命令中的 `python`、`pip` 指向 `python`（本机解释器），包安装到它的环境中：完全访问模式，
 * 以及 auto 模式下工作区环境不存在时（此时全局安装由命令规则拒绝）。
 *
 * - Windows：解释器所在目录与其中的 `Scripts`（pip 所在）放在 PATH 最前。不要改为 `.cmd` 启动脚本：
 *   PowerShell 经 cmd.exe 运行 `.cmd`，参数中的 `%`、`^` 被改写。
 * - macOS 与 Linux：解释器所在目录可能没有 `python` 与 `pip`（系统的 `/usr/bin` 只有 `python3`），
 *   且不能整体放在 PATH 最前（其中的其他程序会遮盖用户安装的版本），因此写入 `python`、`python3`、`pip`、`pip3`
 *   四个以 `exec` 运行解释器的脚本（`pythonLauncherDir`）。写入失败时不调整 PATH。
 */
async function withGlobalPython(
  env: Record<string, string>,
  workspaceRoot: string,
  python: string,
): Promise<Record<string, string>> {
  if (process.platform === 'win32') {
    const dir = dirname(python)
    const scripts = join(dir, 'Scripts')
    return prependPath(env, existsSync(scripts) ? [dir, scripts] : [dir])
  }
  const dir = pythonLauncherDir(workspaceRoot)
  const quoted = `'${python.replaceAll("'", `'\\''`)}'`
  const launchers = [
    ['python', `exec ${quoted} "$@"`],
    ['python3', `exec ${quoted} "$@"`],
    ['pip', `exec ${quoted} -m pip "$@"`],
    ['pip3', `exec ${quoted} -m pip "$@"`],
  ] as const
  try {
    await mkdir(dir, { recursive: true })
    for (const [name, line] of launchers) {
      const path = join(dir, name)
      const text = `#!/bin/sh\n${line}\n`
      if ((await readFile(path, 'utf8').catch(() => null)) !== text) {
        await writeFile(path, text, { mode: 0o755 })
      }
    }
  } catch {
    return env
  }
  return prependPath(env, [dir])
}

/**
 * 命令失败说明（`failureNote`）所需的本次调用的事实：命令中的 `python` 实际运行的解释器取自与 `commandEnv` 相同的判定。
 */
function failureContext(ctx: ToolContext, sandboxActive: boolean, cwd: string): FailureContext {
  const venv = join(
    workspacePythonBin(ctx.workspaceRoot),
    process.platform === 'win32' ? 'python.exe' : 'python',
  )
  const port = ctx.port(PythonPort)
  return {
    sandboxActive,
    cwd,
    python: !ctx.unrestrictedPaths && existsSync(venv) ? venv : (port?.interpreter() ?? null),
    restricted: !ctx.unrestrictedPaths,
    writable: [ctx.workspaceRoot, ...(ctx.additionalDirectories ?? [])],
    officeRebuild: port?.officeRebuild() ?? null,
  }
}

/**
 * 执行模型代码的子进程所用的沙箱策略：`run_command` 与 `office` 共用。
 *
 * 根目录与只读根取自文件工具使用的同一份清单（`additionalDirectories`、`readOnlyRoots`）。只接入一侧时，
 * 一侧放行而另一侧拒绝：文件工具可读的技能目录与会话附件，命令以 Operation not permitted 无法读取；
 * 额外目录只接入路径层时，模型收到 EACCES 并尝试 chmod。
 * 完全访问模式（`unrestrictedPaths`）下写入不限位置，与文件工具的路径层一致；凭证目录的屏蔽两种模式相同。
 */
export function commandPolicy(
  ctx: Pick<
    ToolContext,
    | 'workspaceRoot'
    | 'additionalDirectories'
    | 'readOnlyRoots'
    | 'denyNetwork'
    | 'unrestrictedPaths'
  >,
): SandboxPolicy {
  return {
    workspaceRoot: ctx.workspaceRoot,
    ...(ctx.additionalDirectories?.length ? { writableRoots: ctx.additionalDirectories } : {}),
    readOnlySubdirs: PROTECTED_DIRS,
    readablePaths: [...defaultReadablePaths(), ...(ctx.readOnlyRoots ?? [])],
    ...(ctx.denyNetwork ? { denyNetwork: true } : {}),
    ...(ctx.unrestrictedPaths ? { writeAnywhere: true } : {}),
  }
}

/**
 * auto 模式下激活工作区 Python 环境：可执行目录放在 PATH 最前并设置 `VIRTUAL_ENV`，命令中的 `python`、`pip`
 * 与安装的命令行工具都取自该环境，包只安装到工作区。环境不存在时为 null。
 * 完全访问模式不调用：安装到全局还是工作区由模型选择。
 */
function withWorkspacePython(
  env: Record<string, string>,
  workspaceRoot: string,
): Record<string, string> | null {
  const bin = workspacePythonBin(workspaceRoot)
  if (!existsSync(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'))) return null
  return { ...prependPath(env, [bin]), VIRTUAL_ENV: workspacePythonDir(workspaceRoot) }
}

/**
 * bash 读入的设置文件与管道各段退出码的记录文件（`bashPrelude`），位于本会话临时目录：
 * 内核沙箱中工作区可写、宿主可读，观察器固定排除 `.tmp`，两者都不进入变更清单。
 * `read` 取回记录并删除两个文件，命令以任何方式结束后都调用一次；未写入记录时返回 null。
 * shell 不提供 `prelude`（PowerShell）时返回 null，命令照原样执行。
 */
async function pipeStatusFiles(
  shell: CommandShell,
  env: Record<string, string>,
  dir: string,
): Promise<{ env: Record<string, string>; read(): Promise<number[] | null> } | null> {
  if (!shell.prelude) return null
  const base = join(dir, `qy-bash-${randomUUID()}`)
  const preludePath = `${base}.sh`
  const statusPath = `${base}.status`
  const bashEnv = process.platform === 'win32' ? preludePath.replaceAll('\\', '/') : preludePath
  const startup: Record<string, string> = { ...env, BASH_ENV: bashEnv }
  let prelude = shell.prelude(statusPath, env.BASH_ENV)
  // Git Bash 以首个进程的 TMP 挂载共享 /tmp。挂载不随会话清理，执行命令前恢复会话目录。
  if (process.platform === 'win32') {
    startup.TMP = tmpdir()
    prelude = `export TMP="$TMPDIR"\n${prelude}`
  }
  await writeFile(preludePath, prelude, 'utf8')
  return {
    env: startup,
    async read() {
      const text = (await readFile(statusPath, 'utf8').catch(() => '')).trim()
      await Promise.all([rm(preludePath, { force: true }), rm(statusPath, { force: true })])
      const statuses = text ? text.split(/\s+/).map(Number) : []
      return statuses.length && statuses.every(Number.isInteger) ? statuses : null
    },
  }
}

/**
 * 前段写入已被后段关闭的管道时，python 在 stderr 末行写出的报错：Windows 上为 Errno 22，其他平台为 Errno 32。
 * 行尾不带文件名；打开文件失败的 Errno 22 带文件名，不会命中。
 */
const BROKEN_PIPE_LINE =
  /^(?:BrokenPipeError: \[Errno 32\] Broken pipe|OSError: \[Errno 22\] Invalid argument)$/

/**
 * 按命令最后一条管道各段的退出码确定命令的退出码与附加说明。
 *
 * pipefail 下前段失败即整条失败（`bashPrelude`），此处只处理一种例外：前段被后段提前结束
 * （`| head` 读取所需行数后退出）。这时前段的退出码有三种：被 SIGPIPE 终止的 MSYS 与 POSIX 工具为 141；
 * python 退出时刷新 stdout 失败为 120；python 写入时出错为 1，stderr 末行是写入已关闭管道的报错。
 * 最后一段为 0、前段只有这几种退出码时不计为失败，说明中写明 bash 仍按失败处理该管道：
 * 其后以 `&&` 连接的命令没有执行。
 *
 * 其余情况按 pipefail 的结果报告，并列出各段退出码：`crash.py | tail -3` 中 tail 成功、crash.py 失败，
 * 模型据此得知失败的是哪一段。命令的退出码不等于这条管道的 pipefail 结果时（其后还有 `exit 7` 等），
 * 退出码不来自这条管道，按原退出码报告，不附加说明。
 */
function pipelineExit(
  exitCode: number,
  statuses: readonly number[] | null,
  stderr: string,
): { exitCode: number; note: string } {
  if (exitCode === 0 || !statuses || statuses.length < 2) return { exitCode, note: '' }
  if ((statuses.findLast((s) => s !== 0) ?? 0) !== exitCode) return { exitCode, note: '' }
  const lastLine = stderr.trimEnd().split('\n').at(-1)?.trim() ?? ''
  const cutShort = (s: number) =>
    s === 0 || s === 141 || s === 120 || (s === 1 && BROKEN_PIPE_LINE.test(lastLine))
  const segments = statuses.join('、')
  if (statuses.at(-1) === 0 && statuses.slice(0, -1).every(cutShort)) {
    return {
      exitCode: 0,
      note:
        `。注意：管道前段在后段提前结束（如 head 读取所需行数后退出）后被中止（各段退出码依次为 ${segments}），不计为失败；` +
        'bash 仍按失败处理这条管道，其后以 && 连接的命令没有执行。',
    }
  }
  return { exitCode, note: `（管道各段退出码依次为 ${segments}）` }
}

/** `files` 参数的一项。 */
interface FileToWrite {
  path: string
  content: string
}

/** 解析 `files` 参数，未提供时为空数组。不合法时返回说明。 */
function filesArg(value: unknown): FileToWrite[] | string {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    const received = typeof value === 'string' ? '字符串' : value === null ? 'null' : typeof value
    return `命令未启动：files 收到${received}，需要数组，例如 [{"path":"check.py","content":"print(1)"}]。`
  }
  const files: FileToWrite[] = []
  for (const [i, item] of value.entries()) {
    const { path, content } = (item ?? {}) as Record<string, unknown>
    if (typeof path !== 'string' || !path.trim() || typeof content !== 'string') {
      return `files 第 ${i + 1} 项必须包含字符串 path 与 content`
    }
    files.push({ path, content })
  }
  return files
}

/**
 * 执行命令前依次写入 `files`。每项经 `writeWholeFile`，与 `write_file` 同一实现：路径不存在时新建，已存在时按覆盖修改执行。
 *
 * 某项失败时不再写入其后的项，返回失败结果，命令不执行。已写入的项不回滚，其变更明细随失败结果返回；
 * 这些文件已记入读取记录，修正后重新调用即可覆盖。没有任何写入时结果为未执行（`executed: false`）。
 */
async function writeFiles(
  ctx: ToolContext,
  files: readonly FileToWrite[],
): Promise<{ changes: FileChange[]; notes: string[] } | ToolOutcome> {
  const changes: FileChange[] = []
  const notes: string[] = []
  for (const [i, file] of files.entries()) {
    // 路径越界等判定以带 `errorKind` 的异常抛出，在此转为本项的失败，使已写入项的明细随结果返回。
    const out = await writeWholeFile(ctx, file.path, file.content, 'create', 'overwrite').catch(
      (err: unknown): ToolOutcome => {
        const declared = (err as { errorKind?: unknown } | null)?.errorKind
        return {
          status: 'failure',
          message: err instanceof Error ? err.message : String(err),
          errorKind: typeof declared === 'string' ? declared : 'tool_exception',
        }
      },
    )
    if (out.status !== 'success') {
      return {
        status: 'failure',
        message: [
          ...notes,
          `files 第 ${i + 1} 项 ${file.path} 未写入，命令未执行：${out.message}`,
        ].join('\n'),
        ...(changes.length ? { fileChanges: changes } : { executed: false }),
        ...(out.errorKind ? { errorKind: out.errorKind } : {}),
      }
    }
    changes.push(...(out.fileChanges ?? []))
    notes.push(out.message)
  }
  return { changes, notes }
}

/**
 * 子进程的临时目录，即本会话的临时目录（`conversationTempDir`）。
 *
 * 观察器固定排除 `.tmp`，因此其中的缓存与中间产物不进入变更清单。
 * 必须排在 `scrubEnv` 之后：这三个变量原本就在环境中，不覆盖时仍指向系统临时目录。
 */
async function tmpEnv(dir: string): Promise<Record<string, string>> {
  await mkdir(dir, { recursive: true })
  return { TMP: dir, TEMP: dir, TMPDIR: dir }
}

/**
 * 本次调用实际被强制终止前的毫秒数。
 *
 * 导出是因为裁决层需要使用同一个值。超时到达时无条件终止进程树，且完成判据是进程退出、
 * 而不是管道 EOF（见 `collectProcess`），因此「命令是否会一直挂起」在本工具中有确定的答案。
 * 裁决层无法取得这个值时只能按命令文本判定，会把带 3 秒超时的
 * `python -m http.server` 当作不会自行退出的服务器而拒绝。
 *
 * 两处各算一次必然出现偏差，结果是裁决时声明的值与实际生效的值不一致，
 * 这比不提供该值更糟。
 */
export function resolveCommandTimeout(timeoutMs: unknown): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(timeoutMs ?? DEFAULT_TIMEOUT_MS)))
}

/**
 * `run_command` 的规格。语法提示由传入的 shell 决定，且位于描述的第一句。
 *
 * 写成工厂而不是常量，是因为执行所用的 shell 是一种能力状态（`commandShell()`
 * 三选一或返回 null）：没有 shell 时不应创建此 spec，注册处直接跳过。
 * 参数是 shell 对象本身，而不是在此处重新获取：重新获取会形成两本账，
 * 偏差的结果是说明中的 shell 与实际执行的 shell 不一致。
 *
 * 语法提示位于第一句，bash 也不例外：`run_command` 这个名称不携带语法，模型的默认输出是
 * bash，因此语法信息只能来自描述；放在第三句即失去作用（前两句先说明「执行一条 shell
 * 命令」「用于构建、测试、包管理」，模型读取到第三句时已按默认语法生成命令）。
 *
 * 不写成「仅非 bash 时前置」：那是一条按语法分叉的排版规则，分叉的风险是某一档
 * 遗漏前置，且只在对应的机器上才能发现。三档共用同一份排版。
 *
 * `background` 为真时规格带 `background` 参数与后台命令的说明：注册方在提供了 `CommandPort` 时传入，
 * 没有端口时该参数无法兑现。
 */
/**
 * 启动图形应用的写法，按平台给出。图形应用不自行退出，直接执行时命令一直等待；以 `background` 启动时应用被登记为
 * 后台命令，界面显示一条可停止的后台命令，停止它即关闭应用。以下写法启动后立即返回，应用与命令无关联。
 * Windows 上不要改为 `cmd /c start` 或末尾加 `&`：实测应用继承命令的输出管道，命令不返回。
 * Windows 上程序名带扩展名：bash 外层的 PATH 以 Git 的 `usr/bin` 开头，其中的 `notepad` 是无扩展名的 shell 脚本，
 * `Start-Process notepad` 解析到它后以 InvalidOperationException 失败；`notepad.exe` 与完整路径在两种外层下都可用。
 */
const LAUNCH_APP =
  process.platform === 'win32'
    ? '`powershell -NoProfile -Command "Start-Process \'notepad.exe\'"`（替换为应用的完整路径或带 .exe 的程序名）'
    : process.platform === 'darwin'
      ? '`open -a 应用名`'
      : '`nohup 应用 >/dev/null 2>&1 &`'

export function makeShellTool(shell: CommandShell, opts: { background?: boolean } = {}): ToolSpec {
  return {
    name: 'run_command',
    description:
      `${shell.hint}` +
      // 这一句放在此处而不是三档 hint 中：它与 shell 种类无关，
      // 三档各写一遍必然出现偏差。bash 直接执行 `.ps1`、PowerShell 直接执行 `.sh`、
      // 两者直接执行 `.py`，都会失败并报告命令未找到。
      '构建、测试、检查或启动项目时，优先采用项目约定的命令。执行方式不明确时查阅项目说明或配置，参数不确定时查阅命令帮助。' +
      '独立任务分次调用，启动程序与无关检索不要串联。有依赖的步骤仅在前一步成功后执行。' +
      '路径不确定时先用 glob 或项目配置定位，构建产物以实际输出目录为准。rg 用 -g 指定文件名模式，不把通配符当作路径。' +
      '跨解释器的多行代码或含变量、反引号的脚本用 files 写入，再通过对应解释器执行。' +
      'files.path 相对工作区根目录，独立于 cwd；command 从 cwd 执行，执行文件时须使两者指向同一文件。' +
      (process.platform === 'win32'
        ? 'Start-Process 或 Python 子进程直接启动程序时，先确认可执行文件路径，不将 .cmd 名称改为 .exe。' +
          '参数含 |、% 等特殊字符时，优先直接调用对应的程序或解释器，避免经批处理脚本转发。'
        : '') +
      'rg 与 grep 退出码 1 表示无匹配，不要重复提交相同检索。' +
      '退出码来自进程；修改文件后核对目标内容，不仅检查文件存在。SQL 涉及的表或字段不明确时，先查实际表结构再编写查询。' +
      '在工作区执行构建、测试等命令，流式返回 stdout/stderr 和退出码。脚本或配置需写入后立即执行时使用 files；仅在全部写入成功后执行。' +
      (opts.background
        ? '默认在前台等待；超过 wait_seconds、用户发来消息或连续 timeout_ms 无输出且进程树空闲时转入后台，返回任务编号与已有输出。' +
          '转入后台后无输出且空闲时通知，结束时发送回执。按编号用 background_command 读取输出；本轮需要结果时优先用 wait_seconds 等待。' +
          '根据输出与用时判断，无法在合理时间内完成时停止并调整做法。'
        : '') +
      `启动图形应用用 ${LAUNCH_APP}，不使用 background；命令立即返回，应用继续运行。` +
      '读取图片、音频或视频时，优先使用 read_file，避免通过命令输出文件的 Base64 编码。' +
      '输出自动限长，超出部分按 resource id 用 read_resource 取回。不要为限长追加 `| tail` / `| head`，后台进程持有管道时可能无法等到 EOF。' +
      '轮询其他后台任务用带退出条件的循环，不要固定长时间 sleep。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令' },
        files: {
          type: 'array',
          description:
            '文件对象数组，不传序列化后的字符串。执行前依次写入；files.path 相对工作区根目录，不受 cwd 影响。' +
            '路径不存在时新建；已存在时覆盖，要求本会话此前读取或写入过该文件且之后未被修改，与 write_file 的 overwrite 相同。' +
            'command 从 cwd 执行；执行文件时核对命令中的路径与 files.path 指向同一文件。' +
            '任一文件写入失败时不执行命令，结果写明失败的文件与原因。',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '工作区相对路径' },
              content: { type: 'string', description: '文件完整内容' },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
        cwd: {
          type: 'string',
          description: '工作目录：相对工作区的路径或绝对路径，默认工作区根',
        },
        timeout_ms: {
          type: 'integer',
          description:
            `无输出时限（毫秒），默认 ${DEFAULT_TIMEOUT_MS}，上限 ${MAX_TIMEOUT_MS}，超过按上限执行。` +
            '命令在该时长内没有输出时检查它的进程树：仍在占用 CPU 或读写磁盘就继续等待，' +
            '两者都没有时转入后台或以消息告知，命令继续运行，不被终止。命令本身不限总时长',
        },
        probe_url: {
          type: 'string',
          description:
            '要验证的本机地址（只接受 localhost / 127.x / ::1，端口任意）。' +
            '提供该参数时，执行流程变为「启动服务 → 等待就绪 → 获取一次响应 → 关闭」：' +
            '命令无需自行退出，探测成功即停止。用于验证 dev server、静态服务器能否启动、页面能否打开。',
        },
        ...(opts.background
          ? {
              background: {
                type: 'boolean',
                description:
                  '为 true 时命令启动后立即返回任务编号，命令在后台继续运行，标准输入保持打开，' +
                  '可用 background_command 的 input 写入（与 REPL、命令行向导等交互程序交互）。' +
                  '用于开发服务器、监听进程、交互程序等不自行退出的命令。' +
                  '构建、测试、安装、远程命令等会自行结束的命令优先不指定：等待超过 wait_seconds 或用户发来消息时命令自动转入后台。' +
                  '以 background 启动的命令不做 timeout_ms 的无输出检查；其余命令转入后台之后仍做该检查。不能与 probe_url 同时使用',
              },
              wait_seconds: {
                type: 'number',
                description:
                  `前台最长等待秒数，缺省 ${FOREGROUND_WAIT_SECONDS}，上限 ${MAX_WAIT_SECONDS}。` +
                  '到达该秒数时命令仍未结束则转入后台继续运行，本次结果给出任务编号与已产生的输出。' +
                  '预计耗时较长的构建与完整测试可设为预计时长。不能与 background、probe_url 同时使用',
              },
            }
          : {}),
      },
      required: ['command'],
      additionalProperties: false,
    },
    verb: '运行',
    category: 'code',
    facet: '执行',
    summary: '在工作区中执行一条命令',
    targetExtractor: (a) => (typeof a.command === 'string' ? a.command : null),
    permissionEffect: 'execute',
    commandLine: (a) => String(a.command ?? ''),
    // 不并行执行：命令之间的顺序几乎总是携带意图（先安装依赖再构建）。
    parallelSafe: false,
    async fn(args, ctx) {
      const command = String(args.command ?? '').trim()
      if (!command) return { status: 'failure', executed: false, message: '命令为空' }
      // 内置技能的脚本：从云端取得原文，经标准输入交给解释器，不写成文件（`cloud-skills/script.ts`）。
      const skillScript = await builtinScript(ctx, command)
      if (skillScript && 'status' in skillScript) return skillScript

      const cwd = await resolveCommandDir(rootsOf(ctx), String(args.cwd ?? '.'))
      const timeout = resolveCommandTimeout(args.timeout_ms)

      /*
       * 探测地址只允许回环地址，无法确定时按未提供处理。
       *
       * 这是本仓库第二条能发起出站请求的路径；第一条 `web_fetch` 有意拒绝本机地址
       * （见 `net-safety.ts` 文件头：127.0.0.1 上可能运行 qy 自身的 API）。
       * 此处方向相反、边界也相反：只允许回环地址，其余一律拒绝。
       * 任何放宽都会使它成为绕开 SSRF 防护的第二条网络访问通道。
       */
      const probeRaw = typeof args.probe_url === 'string' ? args.probe_url.trim() : ''
      let probeUrl: URL | null = null
      if (probeRaw) {
        const checked = loopbackTarget(probeRaw)
        if (!checked.ok)
          return {
            status: 'failure',
            executed: false,
            message: checked.why,
            errorKind: 'bad_request',
          }
        probeUrl = checked.url
      }

      // 没有端口时规格中不含 `background` 与 `wait_seconds`，参数即使出现也按前台等到命令退出。转入后台之后的文件改动归属本次调用的 step，
      // 没有 step id（直接构造 ToolContext 的测试夹具）时同样只能前台执行。
      const port = ctx.port(CommandPort)
      const owner = port && ctx.stepId !== undefined ? { port, stepId: ctx.stepId } : null
      const background = owner !== null && args.background === true
      if (background && probeUrl !== null) {
        return {
          status: 'failure',
          executed: false,
          message: 'background 与 probe_url 不能同时使用：probe_url 在获取一次响应后结束命令',
          errorKind: 'bad_request',
        }
      }
      const waitArg = owner !== null ? args.wait_seconds : undefined
      if (waitArg !== undefined) {
        const why =
          typeof waitArg !== 'number' || !Number.isFinite(waitArg) || waitArg <= 0
            ? 'wait_seconds 必须是正数'
            : background || probeUrl !== null
              ? 'wait_seconds 不能与 background、probe_url 同时使用'
              : null
        if (why)
          return { status: 'failure', executed: false, message: why, errorKind: 'bad_request' }
      }
      const waitSeconds = Math.min(
        typeof waitArg === 'number' ? waitArg : FOREGROUND_WAIT_SECONDS,
        MAX_WAIT_SECONDS,
      )
      const files = filesArg(args.files)
      if (typeof files === 'string') {
        return { status: 'failure', executed: false, message: files, errorKind: 'bad_request' }
      }

      // 缺少 secrets 时按空集合处理：含义是没有已知凭证，而不是无需剥离。
      const secrets = ctx.secrets ?? { values: [] }

      const policy = commandPolicy(ctx)

      const env = await commandEnv(ctx)
      // 仅向命令提供随应用分发的渲染模块，保留用户已有的搜索顺序。
      const pythonPath =
        Object.keys(env).find((key) => key.toUpperCase() === 'PYTHONPATH') ?? 'PYTHONPATH'
      env[pythonPath] = [env[pythonPath], join(import.meta.dir, 'python')]
        .filter(Boolean)
        .join(delimiter)
      // Windows 上每个 Python 子进程均会初始化独立的 OpenBLAS 线程池。保留显式线程设置。
      if (
        process.platform === 'win32' &&
        !Object.keys(env).some((key) => key.toUpperCase() === 'OPENBLAS_NUM_THREADS')
      ) {
        env.OPENBLAS_NUM_THREADS = '1'
      }
      // 已收到停止时不写入文件、不启动命令，也不打开观察窗口。
      ctx.signal.throwIfAborted()
      const written = await writeFiles(ctx, files)
      if ('status' in written) return written
      // 写入的明细排在观察器的结果之前：命令随后改动同一文件时，按先后顺序折叠（`foldFileChanges`）。
      const withWritten = (observed: FileChange[]) => {
        const changes = [...written.changes, ...observed]
        return changes.length ? { fileChanges: changes } : {}
      }
      const wrote = written.notes.map((note) => `${note}\n`).join('')
      const afterWriteFailure = (stage: '命令执行' | '服务探测') =>
        written.changes.length ? `文件写入已完成；失败发生在后续${stage}阶段。\n` : ''
      const pipe = await pipeStatusFiles(
        shell,
        env,
        conversationTempDir(ctx.workspaceRoot, ctx.conversationId),
      )

      // 命令修改了哪些文件由工作区观察器提供：shell 没有精确明细，路径与变更类型是能取得的全部信息。
      // 必须先打开观察窗口再启动进程：窗口起点之前写入的文件无法判定为本命令新建。
      // `files` 在窗口打开之前写入，观察器不报告这些写入，明细取自写入结果。
      const reported = turnReported(ctx.state)
      const changeWindow = openChangeWindow(ctx.workspaceRoot, { reported, env })
      const closeWindow = async () => {
        const observed = await changeWindow.close()
        trackReported(reported, observed.changes)
        return observed
      }

      // spawn 抛错时关闭观察窗口：不关闭则它始终排在最前，此后的窗口无法收到任何事件。
      // 以 background 启动的命令保留标准输入，之后经 `background_command` 的 `input` 写入；前台命令不保留：
      // 读取输入的程序立即读取到输入结束，不会无人响应地等待。
      const spawned = await spawnGuarded({
        shell,
        command: skillScript?.command ?? command,
        cwd,
        policy,
        env: pipe?.env ?? env,
        ...(background || skillScript ? { input: true } : {}),
      }).catch(async (e: unknown): Promise<ToolOutcome> => {
        const observed = await closeWindow()
        await pipe?.read()
        const declared = (e as { errorKind?: unknown } | null)?.errorKind
        const reason = e instanceof Error ? e.message : String(e)
        return {
          status: 'failure',
          executed: false,
          message:
            wrote +
            (written.changes.length ? '文件写入已完成；命令启动失败。\n' : '') +
            `命令未能启动：${reason}`,
          ...(written.changes.length || observed.changes.length
            ? { fileChanges: [...written.changes, ...observed.changes] }
            : {}),
          errorKind: typeof declared === 'string' ? declared : 'tool_exception',
        }
      })
      if ('status' in spawned) return spawned
      const { proc, sandbox, input } = spawned
      // 脚本原文写入解释器的标准输入后关闭：解释器读取到输入结束才开始执行。
      if (skillScript && input) {
        input.write(new TextEncoder().encode(skillScript.source))
        input.end()
      }

      // 每条流使用一个脱敏器：脱敏器各自持有跨分片缓冲，共用会使两条流的末尾相互混合。
      const redactors = {
        stdout: createStreamRedactor(secrets),
        stderr: createStreamRedactor(secrets),
      }
      /*
       * 命令的中止信号。前台等待期间随本轮的停止而中止（结束进程树）；转入后台之后与本轮解除关联，
       * 只由任务表中止。不要把 `ctx.signal` 直接交给 `collectProcess`：否则本轮停止时后台命令也被结束。
       */
      const halt = new AbortController()
      const haltWithRun = () => halt.abort()
      ctx.signal.addEventListener('abort', haltWithRun, { once: true })
      // 启动进程的 await 期间收到的停止不再派发 abort 事件，注册之后须补查一次。
      if (ctx.signal.aborted) haltWithRun()
      // 转入后台之后：输出不再回传到本次调用的工具卡。
      let detached = false
      // 至今的输出（已脱敏），每条流只保留最近的一段；转入后台时随结果返回，之后按任务编号读取。
      const recent = { stdout: new RecentOutput(), stderr: new RecentOutput() }
      const keptOutput = () => ({
        stdout: recent.stdout.text(),
        stderr: recent.stderr.text(),
        dropped: { stdout: recent.stdout.dropped, stderr: recent.stderr.dropped },
      })
      // 回传发生在脱敏之后：先回传再脱敏等于先发出明文再补救。转入后台之后返回空串：
      // `collectProcess` 不再累加第二份，读取与回执使用 `recent`。
      const emit = (channel: 'stdout' | 'stderr', text: string): string => {
        if (!text) return text
        recent[channel].push(text)
        if (detached) return ''
        ctx.emit(channel, text)
        return text
      }

      /*
       * 无输出检查：连续 `timeout` 没有输出、且进程树没有占用 CPU 或读写磁盘时交给模型判断，不终止命令。
       * 没有输出且进程树空闲不能证明命令已失效：等待网络应答的命令同样如此，终止它会丢失即将到达的结果。
       * 前台等待中出现时结束等待、转入后台（`foregroundWait` 的 `stalled`），本次结果写明情况；已在后台时
       * 经任务表投递一条消息（`CommandPort.notify`），发起一轮。同一段无输出只处理一次（`collectProcess`）。
       * 以 background 启动的命令（服务进程、监听进程）长时间无输出是常态，不检查；前台启动的命令声明了
       * 会自行结束，转入后台之后仍检查：阻塞于等待的命令在后台永不结束，需要由模型停止。
       * 转入后台的过程中（`detached` 已置位、任务编号尚未取得）出现的一次记入 `stallDue`，取得编号后投递。
       */
      let stalled: () => void = () => {}
      const stalledInForeground = new Promise<'stalled'>((resolve) => {
        stalled = () => resolve('stalled')
      })
      let notify: (() => void) | null = null
      let stallDue = false
      const onIdle = () => {
        if (!detached) stalled()
        else if (notify) notify()
        else stallDue = true
      }

      // 等待与收尾的规则集中在 `collectProcess` 中：完成判据是进程退出而不是管道 EOF，中断时终止进程树。
      // 此处只负责把字节转换为结果。命令本身不设总时长：按总时长判定时，一条仍在逐页处理的长任务与一条
      // 阻塞的命令在同一时刻被同样终止，已完成的输出随之丢失（实测一套 25 页 PPT 的重建需要 15–20 分钟）。
      const collecting = collectProcess(proc, {
        ...(background ? {} : { idle: { ms: timeout, busy: () => treeBusy(proc.pid), onIdle } }),
        signal: halt.signal,
        onText: (channel, text) => emit(channel, redactors[channel].push(text)),
        // 不调用 flush 会静默丢弃输出末尾，这比泄露更难发现，因为无人逐字节核对。
        onEnd: (channel) => emit(channel, redactors[channel].flush()),
      }).catch((error: unknown) => {
        // 执行器可能在探测或移交后台期间退出。保留已有输出，不能推断命令的退出码。
        if (probeUrl) halt.abort()
        const reason = error instanceof Error ? error.message : String(error)
        return { interrupted: `命令执行中断，结果未知：${reason}`, ...keptOutput() }
      })
      const probe = probeUrl ? await probeThenKill(probeUrl, proc, timeout, halt.signal) : null

      /*
       * 等待在五种情况下结束：命令退出；`background` 为真（不等待）；等待到达 `waitSeconds`；等待期间本会话收到用户的
       * 「调整方向」消息；无输出检查触发。后四种命令继续运行，句柄交给任务表，本次结果写明任务编号与已产生的输出。
       */
      const ended =
        owner === null || background || probe
          ? null
          : await foregroundWait(owner.port, collecting, waitSeconds * 1000, stalledInForeground)
      if (owner !== null && !probe && ended !== 'exited') {
        ctx.signal.removeEventListener('abort', haltWithRun)
        detached = true
        // 观察窗口转为后台观察：至今的改动随本次结果返回，之后的改动在命令结束时追加到本次调用的 step。
        // 不要改为关闭窗口：关闭后转入后台之后的改动不进入任何清单。后台观察不占用队列，之后打开的窗口照常收到事件。
        const { observed: watched, background: lateWindow } = await changeWindow.detach()
        trackReported(reported, watched.changes)
        const id = owner.port.adopt({
          command,
          stepId: owner.stepId,
          runId: ctx.runId,
          output: keptOutput,
          input: input ? textInput(input) : null,
          stop: () => halt.abort(),
          settled: collecting.then(async (got) => {
            const late = await lateWindow.close()
            trackReported(reported, late.changes)
            const statuses = (await pipe?.read()) ?? null
            if (halt.signal.aborted) return { receipt: null, fileChanges: late.changes }
            if ('interrupted' in got) {
              return {
                receipt: receiptBody(ctx, got.interrupted, got, null),
                fileChanges: late.changes,
              }
            }
            // `got` 只含转入后台之前的输出，判定与回执使用保留的那份：`pipelineExit` 与 `failureNote` 读取 stderr。
            const out = keptOutput()
            const kept = { ...got, stdout: out.stdout, stderr: out.stderr }
            const summary = settledSummary(kept, statuses, failureContext(ctx, sandbox.active, cwd))
            const notes = droppedNote(out.dropped) + (late.incomplete ? WATCH_INCOMPLETE : '')
            return {
              receipt: receiptBody(
                ctx,
                (summary.ok ? '' : afterWriteFailure('命令执行')) + summary.message + notes,
                kept,
                summary.exitCode,
              ),
              fileChanges: late.changes,
            }
          }),
        })
        const stallNote = `${stallFact(timeout, args.timeout_ms)}，命令仍在运行。需要时用 background_command 读取输出、继续等待或停止`
        notify = () => owner.port.notify(id, stallNote)
        if (stallDue) notify()
        const now = keptOutput()
        const delivered = deliverStreams(ctx, now.stdout, now.stderr)
        return {
          status: 'success',
          message:
            wrote +
            detachedHead(ended, waitSeconds, stallFact(timeout, args.timeout_ms)) +
            `，任务编号 ${id}；结束时结果作为回执消息送达，已产生的输出见 stdout / stderr` +
            droppedNote(now.dropped) +
            (watched.incomplete ? WATCH_INCOMPLETE : ''),
          data: { taskId: id, ...delivered.data },
          ...withWritten(watched.changes),
          ...(delivered.resources.length ? { resources: delivered.resources } : {}),
        }
      }

      // 前台等待期间保持与本轮停止的关联，命令退出之后才解除。
      const got = await collecting
      ctx.signal.removeEventListener('abort', haltWithRun)
      const statuses = (await pipe?.read()) ?? null
      const watched = await closeWindow()
      const delivered = deliverStreams(ctx, got.stdout, got.stderr)
      const evidence = {
        ...withWritten(watched.changes),
        ...(delivered.resources.length ? { resources: delivered.resources } : {}),
      }
      const watchNote = watched.incomplete ? WATCH_INCOMPLETE : ''
      if ('interrupted' in got) {
        return {
          ...evidence,
          status: 'failure',
          executed: true,
          resultState: 'unknown',
          errorKind: 'interrupted',
          message: wrote + got.interrupted + watchNote,
          data: delivered.data,
        }
      }
      const summary =
        probe ?? settledSummary(got, statuses, failureContext(ctx, sandbox.active, cwd))
      return {
        ...evidence,
        status: summary.ok ? 'success' : 'failure',
        message:
          wrote +
          (summary.ok ? '' : afterWriteFailure(probe ? '服务探测' : '命令执行')) +
          summary.message +
          (probe && got.backgroundHeld ? BACKGROUND_HELD : '') +
          watchNote,
        data: {
          ...('data' in summary ? summary.data : { exitCode: summary.exitCode }),
          ...delivered.data,
        },
        ...(probe && !probe.ok ? { errorKind: 'probe_failed' } : {}),
      }
    },
  }
}

/**
 * 无输出检查触发时的事实陈述。`requested` 是调用参数中的 `timeout_ms` 原值。
 *
 * 请求的时限超过上限时必须说明：实测模型传 2400000 后在 600 秒收到结果，
 * 不说明时它无从得知是上限所致。
 */
function stallFact(timeout: number, requested: unknown): string {
  const asked = Number(requested)
  const capped =
    asked > MAX_TIMEOUT_MS ? `（请求的 ${asked}ms 超过上限，按 ${MAX_TIMEOUT_MS}ms 执行）` : ''
  return `命令连续 ${timeout / 1000} 秒没有输出${capped}，检查时它的进程树也没有占用 CPU、没有读写磁盘`
}

/** 转入后台时结果的第一句，按前台等待的结束原因给出；`ended` 为 null 表示以 background 启动。 */
function detachedHead(
  ended: 'waited' | 'message' | 'stalled' | null,
  waitSeconds: number,
  stall: string,
): string {
  if (ended === 'waited') return `命令在 ${waitSeconds} 秒内没有结束，已转入后台继续运行`
  if (ended === 'message') return '等待期间用户发来新消息，命令转入后台继续运行'
  if (ended === 'stalled') return `${stall}，已转入后台继续运行`
  return '命令已在后台启动'
}

/**
 * 前台等待：命令退出时为 `exited`，到达 `waitMs` 时为 `waited`，本会话收到用户的「调整方向」消息时为 `message`，
 * 无输出检查触发时为 `stalled`。后三种由调用方把命令转入后台。
 *
 * `steered` 只因本函数的中止而拒绝；其他原因的拒绝不结束等待，命令不因端口故障失去持有方，等待仍由退出或上限结束。
 */
async function foregroundWait(
  port: CommandPort,
  collecting: Promise<unknown>,
  waitMs: number,
  stalled: Promise<'stalled'>,
): Promise<'exited' | 'waited' | 'message' | 'stalled'> {
  const done = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      collecting.then(() => 'exited' as const),
      port.steered(done.signal).then(
        () => 'message' as const,
        () => new Promise<never>(() => {}),
      ),
      new Promise<'waited'>((resolve) => {
        timer = setTimeout(() => resolve('waited'), waitMs)
      }),
      stalled,
    ])
  } finally {
    clearTimeout(timer)
    done.abort()
  }
}

/** 命令结束后的判定与说明：前台结果与后台回执共用。观察范围与输出丢弃的说明不在此处，由两处各自附加。 */
function settledSummary(
  got: CollectedProcess,
  statuses: readonly number[] | null,
  failure: FailureContext,
): { ok: boolean; message: string; exitCode: number } {
  const held = got.backgroundHeld ? BACKGROUND_HELD : ''
  const exit = pipelineExit(got.exitCode, statuses, got.stderr)
  return {
    ok: exit.exitCode === 0,
    exitCode: exit.exitCode,
    message: `命令退出码 ${exit.exitCode}${exit.note}${exit.exitCode === 0 ? '' : failureNote(exit.exitCode, got.stderr, failure)}${held}`,
  }
}

/**
 * 后台命令结束时的回执正文：判定说明、退出码与两条输出流的摘录。
 *
 * 摘录尺寸与前台结果的默认摘录相同，超出部分写入正文库，正文中保留定位符。
 * 不计入投递额度（不调用 `recordBatchSpent`）：回执在任何一次决策之外产生，理由同 `deliverAgentOutput`。
 */
function receiptBody(
  ctx: ToolContext,
  summary: string,
  got: Pick<CollectedProcess, 'stdout' | 'stderr'>,
  exitCode: number | null,
): string {
  const encoder = new TextEncoder()
  const lines = [exitCode === 0 ? `${summary}（退出码 0）` : summary]
  for (const [channel, text] of [
    ['stdout', got.stdout],
    ['stderr', got.stderr],
  ] as const) {
    if (!text) continue
    const landed = deliver(ctx.sink, {
      toolName: 'run_command',
      sourceType: `shell:${channel}`,
      body: encoder.encode(text),
      mimeType: 'text/plain',
    })
    lines.push(`${channel}：\n${landed.text}`)
  }
  return lines.join('\n')
}

/**
 * `run_command` 与 `background_command` 的 `wait_seconds` 的上限（秒）。等待期间本轮保持运行，
 * 到达上限后由模型决定继续等待还是先做其他工作。
 */
const MAX_WAIT_SECONDS = 1800

/**
 * `run_command` 前台等待的缺省上限（秒），到达时命令转入后台、控制权交回模型。
 * 取值依据：本机账本 60 天前台命令 16,957 次中 97.1% 在 120 秒内结束；取 30 秒时 8.5% 的命令多一次模型请求，
 * 取 300 秒时一条在 900 秒内无法完成的命令只交回 2 次控制权。
 */
const FOREGROUND_WAIT_SECONDS = 120

/**
 * 在本轮内等待一条后台命令结束：命令结束、本轮有待送达的消息或任务回执、到达 `timeoutMs` 三者中最先发生的一项。
 * `signal` 中止时以中止原因拒绝。端口的 `steered` 因其他原因拒绝时继续等待其余两项。
 */
async function endedFirst(
  port: CommandPort,
  ended: Promise<boolean>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<'receipt' | 'stopped' | 'message' | 'timeout'> {
  signal.throwIfAborted()
  const done = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort = () => {}
  try {
    return await Promise.race([
      ended.then((receipt) => (receipt ? ('receipt' as const) : ('stopped' as const))),
      port.steered(done.signal, true).then(
        () => 'message' as const,
        () => new Promise<never>(() => {}),
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
      }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    done.abort()
  }
}

/** 写入输入之后，输出连续该时长没有变化即视为程序已作出回应。 */
const INPUT_QUIET_MS = 500
/** 写入输入之后等待输出稳定的上限。 */
const INPUT_WAIT_MS = 10_000

/** 把进程输入写端包装为按文本写入并记录是否已关闭的形式（`CommandPort.adopt` 的 `input`）。 */
function textInput(input: ProcessInput): { write(text: string): boolean; end(): void } {
  const encoder = new TextEncoder()
  let open = true
  return {
    write: (text) => {
      if (!open) return false
      if (text) input.write(encoder.encode(text))
      return true
    },
    end: () => {
      if (!open) return
      open = false
      input.end()
    },
  }
}

/**
 * 写入输入之后等待程序回应：输出连续 `INPUT_QUIET_MS` 没有变化时为 `quiet`，命令结束时为 `ended`，
 * 到达 `INPUT_WAIT_MS` 时为 `limit`。按输出量判断是否变化：保留的输出只截去头部，长度与截去量之和只增不减。
 */
async function outputSettled(
  port: CommandPort,
  id: string,
  signal: AbortSignal,
): Promise<'quiet' | 'ended' | 'limit'> {
  const size = (o: CommandOutput) =>
    o.stdout.length + o.stderr.length + o.dropped.stdout + o.dropped.stderr
  const started = Date.now()
  let changedAt = started
  let last = -1
  for (;;) {
    signal.throwIfAborted()
    const now = port.output(id)
    if (now === null) return 'ended'
    if (size(now) !== last) {
      last = size(now)
      changedAt = Date.now()
    }
    if (Date.now() - changedAt >= INPUT_QUIET_MS) return 'quiet'
    if (Date.now() - started >= INPUT_WAIT_MS) return 'limit'
    await new Promise((r) => setTimeout(r, 100))
  }
}

/**
 * 读取、等待或停止本会话的一条后台命令。
 *
 * 只经由端口访问本会话的任务表：其他会话的后台命令不可见，无法读取或停止。
 * 读取到的是至今保留的输出（每条流最近的一段），经过与 `run_command` 相同的投递限制。
 * 等待只报告命令已结束，不返回回执内容：回执只经由队列送达，工具结果中再写一份时模型会收到两次。
 */
export const backgroundCommandTool: ToolSpec = {
  name: 'background_command',
  description:
    '读取本会话一条后台命令至今的输出（stdout / stderr）；stop 为 true 时结束该命令的进程树，返回停止前的输出；' +
    'input 向以 background 启动的命令写入标准输入，用于与 REPL、命令行向导等交互程序交互。' +
    '后台命令由 run_command 或生成、导出、制作文档等工具转入后台，任务编号见其结果。命令结束时结果作为回执消息送达，被停止的命令不发送回执。' +
    '本轮后续工作需要该命令的结果时，用 wait_seconds 在本轮内等待它结束；等待期间不调用模型。',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: '转入后台时结果中的任务编号' },
      stop: { type: 'boolean', description: '为 true 时停止该命令' },
      wait_seconds: {
        type: 'number',
        description:
          `最长等待秒数，上限 ${MAX_WAIT_SECONDS}。提供时等待该命令结束后返回，回执作为下一条消息送达；` +
          '收到其他任务回执、用户调整方向或到达该秒数时返回至今的输出，命令继续运行。不能与 stop 同时使用',
      },
      input: {
        type: 'string',
        description:
          '写入该命令标准输入的文本，换行须写出（如 "print(1)\\n"）。只有以 background 启动的命令可写入。' +
          `未提供 wait_seconds 时，写入之后等待输出连续 ${INPUT_QUIET_MS / 1000} 秒没有变化（至多 ${INPUT_WAIT_MS / 1000} 秒）再返回至今的输出。` +
          '不能与 stop 同时使用',
      },
      close_input: {
        type: 'boolean',
        description:
          '为 true 时（在写入 input 之后）关闭标准输入，程序随之读取到输入结束。不能与 stop 同时使用',
      },
    },
    required: ['task_id'],
    additionalProperties: false,
  },
  verb: (a) =>
    a.stop === true
      ? '停止'
      : typeof a.input === 'string' || a.close_input === true
        ? '输入'
        : typeof a.wait_seconds === 'number'
          ? '等待'
          : '读取',
  // 显示任务说明（命令原文）而不是任务编号；任务已结束、不在任务表中时显示编号。
  object: (a, ctx) => {
    const id = typeof a.task_id === 'string' ? a.task_id : null
    if (id === null) return null
    return (
      ctx
        ?.port(CommandPort)
        ?.list()
        .find((t) => t.id === id)?.command ?? `任务 ${id}`
    )
  },
  category: 'code',
  facet: '执行',
  summary: '读取、等待、停止后台命令或写入其输入',
  targetExtractor: (a) => (typeof a.task_id === 'string' ? a.task_id : null),
  // 只读取、停止或写入本会话自己转入后台的命令；命令启动时已经过权限判定。写入的输入与先写入脚本文件再执行等价，
  // 有内核沙箱的平台上它随命令的进程在同一沙箱中执行。
  permissionEffect: 'internal_control',
  parallelSafe: false,
  requires: [CommandPort],

  async fn(args, ctx) {
    const port = ctx.port(CommandPort)
    if (!port) {
      // 正常情况下不会执行到此处：没有后台命令通道时本工具不注册。
      return { status: 'failure', message: '当前执行不支持后台命令' }
    }
    const id = idArg(args.task_id)
    const found = id ? port.output(id) : null
    // 刚结束的命令：回执可能尚未送达，答复已结束，不答复「没有该命令」。
    const ended = !found && id ? port.ended(id) : null
    if (ended) {
      return {
        status: 'success',
        message: (await ended)
          ? `后台命令 ${id} 已结束，结果见回执消息`
          : `后台命令 ${id} 已被停止，没有回执`,
        data: { taskId: id },
      }
    }
    if (!found) {
      const running = port.list().map((c) => c.id)
      return {
        status: 'failure',
        message: `本会话没有运行中的后台命令 ${id}；运行中：${running.join('、') || '无'}`,
      }
    }
    const stopping = args.stop === true
    const wait = args.wait_seconds
    const text = args.input
    const closing = args.close_input === true
    if (text !== undefined && typeof text !== 'string') {
      return {
        status: 'failure',
        executed: false,
        message: 'input 必须是字符串',
        errorKind: 'bad_request',
      }
    }
    const writing = text !== undefined || closing
    if (writing && stopping) {
      return {
        status: 'failure',
        executed: false,
        message: 'input、close_input 与 stop 不能同时使用',
        errorKind: 'bad_request',
      }
    }
    if (wait !== undefined) {
      if (stopping) {
        return {
          status: 'failure',
          executed: false,
          message: 'wait_seconds 与 stop 不能同时使用',
          errorKind: 'bad_request',
        }
      }
      if (typeof wait !== 'number' || !Number.isFinite(wait) || wait <= 0) {
        return {
          status: 'failure',
          executed: false,
          message: 'wait_seconds 必须是正数',
          errorKind: 'bad_request',
        }
      }
    }
    let state = '仍在运行，输出为至今的内容'
    let latest = found
    if (writing) {
      const written = port.write(id, text ?? '', closing)
      if (written === 'no_input') {
        return {
          status: 'failure',
          executed: false,
          message: `后台命令 ${id} 由前台转入后台，启动时没有输入通道，无法写入；需要交互时以 background 重新启动`,
          errorKind: 'bad_request',
        }
      }
      if (written === 'closed') {
        return {
          status: 'failure',
          executed: false,
          message: `后台命令 ${id} 的标准输入已关闭，无法写入`,
          errorKind: 'bad_request',
        }
      }
      if (written === null) {
        return {
          status: 'success',
          message: `后台命令 ${id} 已结束，未写入；结果见回执消息`,
          data: { taskId: id },
        }
      }
      if (wait === undefined) {
        const settled = await outputSettled(port, id, ctx.signal)
        const now = port.output(id)
        if (settled === 'ended' || now === null) {
          return {
            status: 'success',
            message: `已写入；后台命令 ${id} 随后结束，结果见下一条回执消息`,
            data: { taskId: id },
          }
        }
        latest = now
        state =
          settled === 'quiet'
            ? `已写入${closing ? '并关闭输入' : ''}，输出已稳定，仍在运行，输出为至今的内容`
            : `已写入${closing ? '并关闭输入' : ''}，${INPUT_WAIT_MS / 1000} 秒内输出仍在变化，仍在运行，输出为至今的内容`
      }
    }
    if (typeof wait === 'number') {
      const seconds = Math.min(wait, MAX_WAIT_SECONDS)
      const ended = port.ended(id)
      let result = ended ? await endedFirst(port, ended, seconds * 1000, ctx.signal) : 'receipt'
      const current = port.output(id)
      if (!current && ended) result = (await ended) ? 'receipt' : 'stopped'
      if (result === 'receipt') {
        return {
          status: 'success',
          message: `后台命令 ${id} 已结束，结果见下一条回执消息`,
          data: { taskId: id },
        }
      }
      if (result === 'stopped') {
        return {
          status: 'success',
          message: `后台命令 ${id} 已被停止，没有回执`,
          data: { taskId: id },
        }
      }
      latest = current ?? found
      state =
        result === 'message'
          ? '仍在运行，已有消息待处理；输出为至今的内容'
          : `在等待的 ${seconds} 秒内没有结束，仍在运行，输出为至今的内容`
    }
    if (stopping) port.stop(id)
    const delivered = deliverStreams(ctx, latest.stdout, latest.stderr)
    return {
      status: 'success',
      message:
        (stopping ? `已停止后台命令 ${id}，输出为停止前的内容` : `后台命令 ${id}，${state}`) +
        droppedNote(latest.dropped),
      data: { taskId: id, ...delivered.data },
      ...(delivered.resources.length ? { resources: delivered.resources } : {}),
    }
  },
}

/**
 * 默认放行的环境变量名。
 *
 * `SSH_AUTH_SOCK` 命中变量名规则（含 `AUTH`）会被剥离，剥离后 `git push` 直接失败。
 * 这是极常见的操作，一旦失败，用户会倾向于关闭整套剥离机制。
 *
 * 从威胁模型看放行它也成立：它是套接字路径，不是可外泄的明文。
 * 把它发给他人没有任何用途，风险只在本机滥用，而本机滥用的前提是
 * 命令能够运行，这由裁决层负责，不由脱敏层负责。
 *
 * 脱敏层防范的是离开本机的泄露，按此标准 `SSH_AUTH_SOCK` 不在范围内。
 */
export const DEFAULT_ENV_ALLOW = ['SSH_AUTH_SOCK']

/** 使常见 CLI 不输出进度条、不启用分页器、不发起交互询问。 */
const NON_INTERACTIVE_ENV: Record<string, string> = {
  CI: '1',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  NO_COLOR: '1',
  TERM: 'dumb',
  npm_config_yes: 'true',
  DEBIAN_FRONTEND: 'noninteractive',
  /*
   * python 的 stdout 编码。
   *
   * 不设置时 Windows 上按系统代码页编码（实测本机为 GBK），模型编写的脚本中
   * 一个 `✓` 就会抛出 `UnicodeEncodeError` 使整条命令失败，该步骤的产出全部丢失，
   * 而不只是显示异常。此项只影响 python 写入 stdout 的编码，不涉及 argv 语义。
   *
   * 不要额外设置 `LC_ALL=C.UTF-8`：它改变的是 MSYS 把 argv 转给原生程序时使用的字符集，
   * 设为 UTF-8 会使 `cmd /c type 中文.txt` 这类调用收到原生程序无法解析的字节。
   */
  PYTHONIOENCODING: 'utf-8',
  /*
   * python 的 UTF-8 模式：`open()` 未指定 encoding 时按 UTF-8 读写。
   *
   * 不设置时 Windows 上按系统代码页读取（实测本机为 GBK），模型脚本中常见的 `json.load(open(p))`
   * 读取 UTF-8 文件即抛出 `UnicodeDecodeError: 'gbk' codec`；`PYTHONIOENCODING` 只作用于 stdout，不作用于文件。
   * 放在这里而不是 `withWorkspacePython`：auto 与完全访问两种模式都需要，Office worker 经 `commandEnv` 同样取得。
   */
  PYTHONUTF8: '1',
  /*
   * python 输出不缓冲。
   *
   * stdout 接到管道时 python 按 8 KB 整块输出：逐页打印进度的脚本运行十分钟也可能没有输出任何字节，
   * `timeout_ms` 按无输出判定，会把它当作停滞终止。界面上的流式输出也因此停滞。
   */
  PYTHONUNBUFFERED: '1',
}

/**
 * 把两条输出流交给投递入口。
 *
 * 不能只用 `clamp()`（超长时丢弃中间部分）：命令输出不可重放，
 * 一次 `npm test` 的失败详情丢失后无法恢复，模型只能凭首尾推测，
 * 或请用户重新运行。
 *
 * 超出预算的部分写入正文库，模型取得 resource id 后可以用 `read_resource`
 * 读取中间部分。stdout 和 stderr 分别落盘：合并后会丢失
 * 「某一行是错误输出还是正常输出」这一信息，而它是排查时最关键的区分。
 */
function deliverStreams(
  ctx: ToolContext,
  out: string,
  err: string,
): { data: Record<string, unknown>; resources: IntermediateResourceRef[] } {
  const encoder = new TextEncoder()
  const resources: IntermediateResourceRef[] = []
  const data: Record<string, unknown> = {}

  for (const [channel, text] of [
    ['stdout', out],
    ['stderr', err],
  ] as const) {
    if (!text) {
      data[channel] = ''
      continue
    }
    const landed = deliver(ctx.sink, {
      toolName: 'run_command',
      sourceType: `shell:${channel}`,
      body: encoder.encode(text),
      mimeType: 'text/plain',
      budget: excerptBytes(ctx),
    })

    // 摘录计入本次决策的额度：`deliver` 已把它限制在 8 KB 与剩余额度之内，一次决策中多次执行合计仍为一笔。
    // 必须使用 `recordBatchSpent` 而不是 `chargeBatchBudget`：命令已执行、摘录已投递，
    // 超额时后者不累加，同一决策中其余读取工具会按不存在的余额准入。
    recordBatchSpent(ctx, deliveredTokens(landed.text, ctx.density))
    data[channel] = landed.text
    // 覆盖事实必须写入 data：模型读取 message 和 data，缺少 coverage 时无法判断取得的内容占全文的多少。
    if (landed.coverage.truncated) data[`${channel}Coverage`] = landed.coverage
    if (landed.resourceId) {
      resources.push({
        resourceId: landed.resourceId as never,
        status: landed.status,
        contentHash: null,
        sizeBytes: landed.coverage.totalBytes ?? 0,
        mimeType: 'text/plain',
        coverage: landed.coverage,
      })
    }
  }

  return { data, resources }
}

/**
 * 只接受本机回环地址。
 *
 * 主机名一律不做 DNS 解析。解析等于把名称的指向交给外部决定：
 * `dev.example.com` 今天解析到 127.0.0.1、明天可能解析到公网，而是否放行在解析时
 * 才确定，等于没有边界。因此只接受字面量：`localhost`（含子域）与回环 IP。
 *
 * IP 判定复用 `classifyAddress`，不另写匹配：`::ffff:127.0.0.1` 与
 * `::ffff:7f00:1` 是同一个地址，按写法枚举总会遗漏某种写法（该函数的注释中有同一结论）。
 */
function loopbackTarget(raw: string): { ok: true; url: URL } | { ok: false; why: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, why: `probe_url 不是合法 URL：${raw}` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, why: `probe_url 只支持 http/https，收到 ${url.protocol}` }
  }
  // URL 会把 IPv6 主机放在方括号中，判定前先去除方括号。
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const named = host === 'localhost' || host.endsWith('.localhost')
  const loop = isIP(host) !== 0 && classifyAddress(host)?.reason === 'loopback'
  if (!named && !loop) {
    return {
      ok: false,
      why:
        `probe_url 只接受本机回环地址（localhost / 127.x / ::1），收到 ${host}。` +
        '访问外部地址用 web_fetch，该工具有独立的 SSRF 检查。',
    }
  }
  return { ok: true, url }
}

/** 两次探测之间的间隔：短到用户无法察觉，长到不会使刚启动的服务过载。 */
const PROBE_INTERVAL_MS = 200

/**
 * 轮询直到服务就绪，获取一次响应，然后无条件终止进程树。
 *
 * 这是一次调用内完成的操作：进程生命周期不超出本函数，探测结束即终止，因此与 `background` 互斥。
 * 「启动服务 → 检查页面能否打开」只需一次响应时使用本流程。需要服务持续运行（修改代码 → 热重载
 * → 再次查看）时由 `background` 启动：进程交给服务进程级的后台命令任务表持有（见 `CommandPort`），
 * 不随本轮或 Session 结束，由模型、用户或应用退出结束。
 *
 * 失败时也要带回进程输出。探测失败时最有用的信息通常在服务器自己的 stderr 中（端口被占用、
 * 模块缺失）。调用方收到 `ok:false` 后仍会把 out/err 拼入结果，因此此处只返回判定。
 */
async function probeThenKill(
  url: URL,
  proc: ProcessLike,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ ok: boolean; message: string; data: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs
  let attempts = 0
  let lastError = ''
  try {
    while (Date.now() < deadline && !signal.aborted) {
      const exitCode = proc.exitCode
      if (exitCode !== null && exitCode !== 0) {
        return {
          ok: false,
          message: `启动命令已退出，退出码 ${exitCode}，未取得服务响应`,
          data: { exitCode, probe: { url: url.href, status: null, attempts } },
        }
      }
      attempts += 1
      try {
        // 单次请求也需要上限，否则一个不响应的端口会耗尽全部等待时间。
        const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' })
        const body = await res.text().catch(() => '')
        return {
          // 状态码不参与成败判定：4xx/5xx 说明服务已启动并返回了响应，
          // 这正是需要告知模型的事实。只有无法连接时才判定失败。
          ok: true,
          message: `服务已就绪：${url.href} 返回 ${res.status}（等待约 ${attempts * PROBE_INTERVAL_MS}ms），已获取响应并关闭进程`,
          data: {
            probe: { url: url.href, status: res.status, body: clipBody(body) },
          },
        }
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
      await Bun.sleep(PROBE_INTERVAL_MS)
    }
    return {
      ok: false,
      message:
        `${timeoutMs}ms 内未能连接 ${url.href}（最后一次：${lastError || '无响应'}）。` +
        '进程输出附在下方，端口被占用、依赖缺失等原因通常记录在其中。',
      data: { probe: { url: url.href, status: null, attempts } },
    }
  } finally {
    // 无论成败都终止全部进程：本工具保证进程不超出本次调用。
    killTree(proc)
  }
}

/** 探测响应只保留开头部分。需要全文时由模型调用 web_fetch，该工具支持分页与落盘。 */
function clipBody(body: string): string {
  const LIMIT = 2000
  return body.length <= LIMIT ? body : `${body.slice(0, LIMIT)}…（剩余 ${body.length - LIMIT} 字）`
}
