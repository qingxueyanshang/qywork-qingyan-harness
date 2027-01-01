/**
 * Office 执行程序的宿主侧：查找 Python 解释器与 worker、探测本机能力、向会话提供端口。
 *
 * 服务端与 CLI 在进程启动时各创建一个，探测一次后缓存；会话按 `port()` 是否有值决定是否注册
 * `office`。开关（`officeEnabled`）在取得端口时与每次调用前各判定一次：关闭后本轮之后的调用被拒绝，
 * 下一轮起不再注册。
 * 探测结果同时供设置页的「Office 文档」分组与「运行环境」中的两行显示，三处读取同一份结果。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { currentPath, definePort, globalPythonDir } from '@qywork/agent'
import { collectProcess, type OfficePort, scrubbedEnv } from '@qywork/tools'
import { collectSecrets, configDir, type QyConfig } from './config.ts'

const PROBE_TIMEOUT_MS = 60_000

type AppStatus = OfficePort['apps']['docx']

export interface OfficeStatus {
  enabled: boolean
  available: boolean
  /** 不可用时的原因；可用时为空串。 */
  reason: string
  python: string | null
  version: string | null
  /** 解释器低于文档库的最低版本（`install.py` 的 `MIN_PYTHON`）。为真时不提供安装：安装必然失败。 */
  pythonTooOld: boolean
  /** 必需而缺失的 Python 包。 */
  missing: string[]
  /**
   * 环境中按另一种处理器架构编译的包（`have`）与当前解释器的架构（`need`）；没有时为 null。
   * 为真时安装命令带 `--clear` 重建环境（`officeInstallCommand` 的 `rebuild`）：只重装时 pip 认为包已安装，不更换。
   */
  archMismatch: { package: string; have: string; need: string } | null
  /** 视频解码库 av 是否已安装。该库为可选依赖：缺少时仅视频抽帧不可用，不计入 `missing`。 */
  videoDecoder: boolean
  apps: OfficePort['apps'] | null
}

export interface OfficeHost {
  /** 重新探测。设置页安装依赖后调用；探测进行中再次调用时复用同一次探测。 */
  refresh(): Promise<OfficeStatus>
  status(): OfficeStatus
  /** 本轮可用时返回端口，否则返回 `undefined`（不注册工具）。 */
  port(): OfficePort | undefined
  /** 解码只依赖同一次探测得到的解释器、脚本和视频库，不读取文档启用开关。 */
  decoder?(): Pick<OfficePort, 'python' | 'worker'> | undefined
}

/**
 * worker 所在目录（资源根下的 `office/`）。
 *
 * 启动方显式指定时使用指定值（桌面外壳与开发脚本都设置 `QYWORK_OFFICE_DIR`）；否则按本程序的位置查找：
 * 安装目录中 `qy` 所在的目录，或源码运行时的 `packages/runtime/office/`。
 */
export function officeDir(): string | null {
  const candidates = [
    process.env.QYWORK_OFFICE_DIR,
    join(dirname(process.execPath), 'office'),
    join(import.meta.dir, '..', 'office'),
  ]
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'worker.py'))) return dir
  }
  return null
}

/**
 * Python 解释器：配置中指定时使用指定值，其次是 QyWork 的虚拟环境（`globalPythonDir`），最后在 `currentPath()` 中查找。
 * 每次调用重新查找，安装 Python 后无需重启即可找到。
 *
 * Windows 上排除 `WindowsApps` 目录：该目录中的 `python.exe` 是商店别名，未安装 Python 时
 * 运行它会打开商店页面而不是报错。
 */
export function findPython(config: QyConfig): string | null {
  if (config.officePython) return existsSync(config.officePython) ? config.officePython : null
  const venv = join(
    globalPythonDir(),
    process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python3'),
  )
  if (existsSync(venv)) return venv
  const names = process.platform === 'win32' ? ['python.exe'] : ['python3', 'python']
  for (const dir of currentPath().split(delimiter)) {
    if (!dir || /[\\/]WindowsApps[\\/]?$/i.test(dir)) continue
    for (const name of names) {
      const full = join(dir, name)
      if (existsSync(full)) return full
    }
  }
  return null
}

/**
 * 文档库的当前状态，供运行环境一节写给模型（`describeEnvironment`）。不可用时同样提供，
 * 模型据此得知原因与安装方式；`OfficePort` 只在可用时提供。未提供时运行环境中没有这一行。
 */
export const OfficeStatusPort = definePort<{ status(): OfficeStatus }>('office-status')

/**
 * 安装文档库的命令：用选定的解释器执行 office 目录中的 `install.py`（安装规则只在该文件中定义），
 * 在 office 目录中执行。设置页的安装窗口执行 `argv`；`display` 是写给模型的同一条命令。
 *
 * - Windows：系统解释器安装到用户目录（`--user`，无需管理员权限）；虚拟环境（解释器所在目录或上一级目录有
 *   `pyvenv.cfg`）安装到环境本身，虚拟环境中 pip 拒绝 `--user`。脚本使用相对路径：解释器与脚本路径都含空格时
 *   命令行有四个引号，`cmd /k` 会去掉首尾两个，命令被拆开。同一样由于这一规则，必需与可选的包由脚本内部分步安装，
 *   不在命令行中以 `&` 连接两条命令。
 * - macOS 与 Linux：先建立 QyWork 的虚拟环境（`globalPythonDir`）再安装到其中，`findPython` 随后取用它；
 *   已在虚拟环境中的解释器直接安装。系统 Python 标记为外部管理时 `pip install --user` 被拒绝。
 * - `rebuild`（环境中的包按另一种处理器架构编译，`OfficeStatus.archMismatch`）：macOS 与 Linux 上以 `--clear`
 *   重建解释器所在的虚拟环境（解释器不在虚拟环境中时为 `globalPythonDir`）再安装。不要省略 `--clear`：
 *   原有的包仍在时 pip 认为已安装，不更换。
 * - `python` 为命令名（尚未安装 Python 时写给模型的命令）时按不在虚拟环境中处理：相对路径按当前目录判定，结果不确定。
 */
export function officeInstallCommand(
  python: string,
  platform: string = process.platform,
  rebuild = false,
): { argv: string[]; display: string } {
  const dir = dirname(python)
  const venvRoot = isAbsolute(python)
    ? ([dir, dirname(dir)].find((d) => existsSync(join(d, 'pyvenv.cfg'))) ?? null)
    : null
  const shown = (s: string) => (/[\s'"]/.test(s) ? `"${s}"` : s)
  if (platform === 'win32' || (venvRoot && !rebuild)) {
    const argv = [python, 'install.py', ...(platform === 'win32' && !venvRoot ? ['--user'] : [])]
    return { argv, display: argv.map(shown).join(' ') }
  }
  const env = venvRoot ?? globalPythonDir()
  const base = venvRoot ? venvBase(venvRoot, python) : python
  const envPython = join(env, 'bin', 'python3')
  const clear = rebuild ? ' --clear' : ''
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  return {
    argv: ['sh', '-c', `${q(base)} -m venv${clear} ${q(env)} && ${q(envPython)} install.py`],
    display: `${shown(base)} -m venv${clear} ${shown(env)} && ${shown(envPython)} install.py`,
  }
}

/**
 * 重建文档库所在环境并安装文档库的完整命令，含进入安装脚本目录：命令失败的说明中使用（tools 的 `failureNote`）。
 * Windows 上文档库不在 QyWork 的虚拟环境中，没有重建命令，为 null。
 */
export function officeRebuildCommand(config: QyConfig): string | null {
  const python = findPython(config)
  const dir = officeDir()
  if (process.platform === 'win32' || !python || !dir) return null
  const shown = /[\s'"]/.test(dir) ? `"${dir}"` : dir
  return `cd ${shown} && ${officeInstallCommand(python, process.platform, true).display}`
}

/**
 * 虚拟环境的基础解释器：`pyvenv.cfg` 的 `home` 目录中的 `python3`，其次为环境中解释器链接的目标。
 * 不要以环境自身的解释器重建：`--clear` 先删除该解释器。
 */
function venvBase(root: string, python: string): string {
  try {
    const home = /^\s*home\s*=\s*(.+?)\s*$/m.exec(
      readFileSync(join(root, 'pyvenv.cfg'), 'utf8'),
    )?.[1]
    if (home && existsSync(join(home, 'python3'))) return join(home, 'python3')
    return realpathSync(python)
  } catch {
    return python
  }
}

const UNPROBED: OfficeStatus = {
  enabled: true,
  available: false,
  reason: '尚未探测',
  python: null,
  version: null,
  pythonTooOld: false,
  missing: [],
  archMismatch: null,
  videoDecoder: false,
  apps: null,
}

interface ProbeResult {
  python?: string
  /** 解释器是否不低于 `min_python`。 */
  supported?: boolean
  min_python?: string
  missing?: string[]
  arch_mismatch?: { package: string; have: string; need: string } | null
  packages?: Record<string, string | null>
  apps?: Record<string, { available?: boolean; reason?: string }>
}

async function probe(python: string, dir: string, cfg: QyConfig): Promise<ProbeResult> {
  const callDir = join(configDir(), 'office', 'probe')
  await mkdir(callDir, { recursive: true })
  const reqPath = join(callDir, 'probe-request.json')
  await writeFile(
    reqPath,
    JSON.stringify({ action: 'probe', call_dir: callDir, workspace: callDir, cache_dir: callDir }),
    'utf8',
  )
  const proc = Bun.spawn([python, join(dir, 'worker.py'), reqPath], {
    cwd: callDir,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    // 探测只导入依赖、读取注册表，不执行模型代码；环境与执行模型代码的 worker 经同一个剥离判定
    // （`scrubbedEnv`，含配置的放行名单），探测与执行取得的变量相同。
    env: {
      ...scrubbedEnv({
        secrets: collectSecrets(cfg),
        ...(cfg.envAllowList ? { envAllowList: cfg.envAllowList } : {}),
      }),
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
    },
  })
  const got = await collectProcess(proc, { timeoutMs: PROBE_TIMEOUT_MS })
  if (got.timedOut) throw new Error('探测超时')
  const res = JSON.parse(await readFile(join(callDir, 'response.json'), 'utf8')) as {
    probe?: ProbeResult
  }
  if (!res.probe) throw new Error(`探测未返回结果：${got.stderr.slice(-400)}`)
  return res.probe
}

function appsOf(p: ProbeResult): OfficePort['apps'] {
  const one = (k: string): AppStatus => ({
    available: p.apps?.[k]?.available === true,
    reason: p.apps?.[k]?.reason ?? '',
  })
  return { docx: one('docx'), xlsx: one('xlsx'), pptx: one('pptx') }
}

export function createOfficeHost(config: () => QyConfig): OfficeHost {
  let current: OfficeStatus = UNPROBED
  let pending: Promise<OfficeStatus> | null = null
  let worker: string | null = null

  const enabled = () => config().officeEnabled !== false

  const run = async (): Promise<OfficeStatus> => {
    const dir = officeDir()
    const python = findPython(config())
    const base = { ...UNPROBED, enabled: enabled(), python }
    if (!dir) return { ...base, reason: '未找到 Office 执行程序（office/worker.py）' }
    if (!python) return { ...base, reason: '未找到 Python' }
    try {
      const p = await probe(python, dir, config())
      worker = join(dir, 'worker.py')
      const missing = p.missing ?? []
      const pythonTooOld = p.supported === false
      const arch = p.arch_mismatch ?? null
      return {
        ...base,
        available: !pythonTooOld && missing.length === 0 && !arch,
        reason: pythonTooOld
          ? `Python ${p.python} 版本过低，需要 ${p.min_python} 及以上`
          : missing.length
            ? `缺少 Python 包：${missing.join('、')}`
            : arch
              ? `Python 环境的处理器架构（${arch.have}）与 QyWork 不一致（${arch.need}）`
              : '',
        version: p.python ?? null,
        pythonTooOld,
        missing,
        archMismatch: arch,
        videoDecoder: typeof p.packages?.av === 'string',
        apps: appsOf(p),
      }
    } catch (err) {
      return {
        ...base,
        reason: `Python 探测失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  return {
    refresh() {
      pending ??= run().then((s) => {
        current = s
        pending = null
        return s
      })
      return pending
    },
    status: () => ({ ...current, enabled: enabled() }),
    decoder: () =>
      current.videoDecoder &&
      current.python &&
      worker &&
      !current.pythonTooOld &&
      !current.archMismatch
        ? { python: current.python, worker }
        : undefined,
    port() {
      if (!enabled() || !current.available || !current.python || !worker || !current.apps) {
        return undefined
      }
      return {
        python: current.python,
        worker,
        apps: current.apps,
        videoDecoder: current.videoDecoder,
        enabled,
      }
    },
  }
}
