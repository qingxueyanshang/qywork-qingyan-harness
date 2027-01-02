/**
 * 运行环境说明：本机 Python、已安装的包、ffmpeg、工作区中的包目录与已下载的模型。每轮开始前读取目录生成，
 * 写入运行上下文。只读取目录，不启动进程；唯一的例外是 auto 模式下工作区 Python 环境缺失时创建它
 * （`ensureWorkspacePython`）。
 *
 * 包名取自 `*.dist-info` 目录，只列出带 `REQUESTED` 标记的包（主动安装，不含作为依赖装入的包）。
 * 模型取自 Hugging Face 缓存的 `models--组织--名称` 目录。
 */

import { existsSync } from 'node:fs'
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { availableParallelism, homedir, totalmem } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { whichCurrent } from '@qywork/agent'
import { deviceFeatures, type PermissionMode } from '@qywork/core'
import { displayPath, withFileLocks, workspacePythonBin, workspacePythonDir } from '@qywork/tools'
import { type OfficeStatus, officeDir, officeInstallCommand } from './office.ts'
import { installedSpeech, speechSupported } from './speech/engine.ts'
import { speechInstallState } from './speech/install.ts'

/** 列出的包目录与模型的上限：超出部分只写数量，避免运行上下文随工作区的历史产物增长。 */
const MAX_DIRS = 20
const MAX_MODELS = 20

/** 读取目录项，按名称排序；目录不存在或无权读取时为空。`readdir` 的顺序随文件系统而异，Linux 上不按名称。 */
async function entries(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names.sort()
}

/** `pyvenv.cfg` 的键值。 */
async function venvConfig(dir: string): Promise<Record<string, string> | null> {
  const text = await readFile(join(dir, 'pyvenv.cfg'), 'utf8').catch(() => null)
  if (text === null) return null
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}

/**
 * 工作区环境中 `pip` / `pip3` 的启动脚本：以本环境的解释器运行 `-m pip`，安装的包位于本环境中。
 * Windows 上同时写 `.cmd`（PowerShell 与 cmd 按 PATHEXT 解析）与无扩展名的 sh 脚本（Git Bash 只识别后者）。
 */
function pipLaunchers(bin: string): { path: string; text: string }[] {
  const win = process.platform === 'win32'
  const sh = `#!/bin/sh\nexec "$(dirname "$0")/${win ? 'python.exe' : 'python'}" -m pip "$@"\n`
  return ['pip', 'pip3'].flatMap((name) => [
    { path: join(bin, name), text: sh },
    ...(win ? [{ path: join(bin, `${name}.cmd`), text: '@"%~dp0python.exe" -m pip %*\r\n' }] : []),
  ])
}

/** 工作区 Python 环境带有 pip 启动脚本：此时命令中单独的 `pip` 解析到本环境（auto 模式的权限规则据此判定全局安装）。 */
export function workspacePythonReady(workspaceRoot: string): boolean {
  return pipLaunchers(workspacePythonBin(workspaceRoot)).every((l) => existsSync(l.path))
}

/**
 * 工作区环境 `own` 另行继承的虚拟环境：解释器 `python` 所在虚拟环境的根目录与 site-packages；`python` 不在虚拟环境中时为 null。
 * macOS 与 Linux 上 QyWork 把文档库装在自己的虚拟环境中（`globalPythonDir`），`python` 即该环境的解释器。
 * `python` 是 `own` 自身的解释器时（启动 QyWork 的进程 PATH 以该工作区环境开头）同样为 null：
 * 指向自身 site-packages 的 `.pth` 使 `site.addsitedir` 无限递归，该环境每次启动都输出 RecursionError。
 */
async function inheritedEnv(
  python: string,
  own: string,
): Promise<{ root: string; site: string } | null> {
  const root = dirname(dirname(python))
  if (relative(root, own) === '') return null
  const cfg = await venvConfig(root)
  return cfg ? { root, site: sitePackages(root, cfg.version_info ?? cfg.version) } : null
}

/**
 * 工作区环境中加入 `site` 的 `.pth` 文件：以 `site.addsitedir` 加入，`site` 中的 `.pth` 同样生效；工作区环境自身的包排在前面。
 * 路径中的非 ASCII 字符写为 Python 的 `\u`、`\U` 转义：Python 按区域设置的编码读取 `.pth`。
 */
function inheritPth(site: string): string {
  const literal = JSON.stringify(site).replace(/[\u0080-\u{10ffff}]/gu, (c) => {
    const code = c.codePointAt(0) as number
    return code > 0xffff
      ? `\\U${code.toString(16).padStart(8, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`
  })
  return `import site; site.addsitedir(${literal})\n`
}

/** `inheritPth` 写入的目录；内容不是该格式时为 null。 */
function inheritedSite(text: string): string | null {
  const m = /^import site; site\.addsitedir\(("(?:[^"\\]|\\.)*")\)\n$/.exec(text)
  if (!m) return null
  // `\U` 转义不属于 JSON，先换回字符；逐个匹配转义序列，`\\U` 中的第二个反斜杠不被当作转义开头。
  const literal = m[1]!.replace(/\\(U[0-9a-f]{8}|.)/g, (all, e: string) =>
    e.length === 9 ? String.fromCodePoint(Number.parseInt(e.slice(1), 16)) : all,
  )
  try {
    return JSON.parse(literal) as string
  } catch {
    return null
  }
}

/** 工作区环境继承 `python` 所在虚拟环境的包时写入的 `.pth` 文件名。 */
const INHERIT_PTH = 'qywork-inherit.pth'

/**
 * 确保工作区 Python 环境存在：基于 `python` 创建，继承其全部包（`--system-site-packages`），不另装 pip，
 * 写入 pip 启动脚本（`pipLaunchers`），命令中单独的 `pip` 因此同样装入本环境。基础解释器目录已不存在时原地升级。
 * 不要改为带 pip 创建：安装 pip 需 2.5–4.7 秒，每个新工作区的首轮都要等待；继承全局包时基础解释器的 pip 可以导入，
 * 以本环境的解释器运行即装入本环境。
 *
 * `python` 本身在虚拟环境中时（macOS 与 Linux 上 QyWork 的 Python 环境），`--system-site-packages` 继承的是该环境的
 * 基础解释器的包，不含该环境中的包：另写 `INHERIT_PTH` 把该环境的 site-packages 加入导入路径。缺少该文件时，
 * 自动审批模式下命令中的 python 无法导入文档库（Pillow、python-pptx），技能脚本以缺少 Python 模块失败。
 * 每次调用都补写缺少的文件：环境被重建（`venv --clear`）后同样恢复。已有的 `INHERIT_PTH` 指向本环境自身的 site-packages 时删除：
 * 它使 `site.addsitedir` 无限递归，该环境每次启动都输出 RecursionError。返回失败原因；成功或无需处理时为 null。
 */
export async function ensureWorkspacePython(
  workspaceRoot: string,
  python: string,
): Promise<string | null> {
  const dir = workspacePythonDir(workspaceRoot)
  return withFileLocks([dir], async () => {
    const cfg = await venvConfig(dir)
    if (!cfg?.home || !existsSync(cfg.home)) {
      const proc = Bun.spawn(
        [
          python,
          '-m',
          'venv',
          '--system-site-packages',
          '--without-pip',
          ...(cfg ? ['--upgrade'] : []),
          dir,
        ],
        { stdout: 'ignore', stderr: 'pipe' },
      )
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      if (code !== 0) return err.trim().split(/\r?\n/).at(-1) || `退出码 ${code}`
    }
    for (const l of pipLaunchers(workspacePythonBin(workspaceRoot))) {
      if (!existsSync(l.path)) await writeFile(l.path, l.text, { mode: 0o755 })
    }
    const own = await venvConfig(dir)
    const site = sitePackages(dir, own?.version_info ?? own?.version)
    const pth = join(site, INHERIT_PTH)
    const written = await readFile(pth, 'utf8').catch(() => null)
    const target = written === null ? null : inheritedSite(written)
    if (target !== null && relative(target, site) === '') {
      await unlink(pth).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
      })
    }
    const inherited = await inheritedEnv(python, dir)
    if (inherited && !existsSync(pth)) await writeFile(pth, inheritPth(inherited.site))
    return null
  })
}

/** `*.dist-info` 目录中主动安装的包名。 */
async function requestedIn(dir: string): Promise<string[]> {
  const names: string[] = []
  for (const name of await entries(dir)) {
    const m = /^(.+?)-\d[^-]*\.dist-info$/.exec(name)
    if (m && existsSync(join(dir, name, 'REQUESTED'))) names.push(m[1]!)
  }
  return names.sort((a, b) => a.localeCompare(b))
}

/** 解释器前缀下的 site-packages：Windows 为 `Lib/site-packages`，其他平台为 `lib/python3.X/site-packages`。 */
function sitePackages(prefix: string, version: string | undefined): string {
  if (process.platform === 'win32') return join(prefix, 'Lib', 'site-packages')
  const short = version?.split('.').slice(0, 2).join('.') ?? '3'
  return join(prefix, 'lib', `python${short}`, 'site-packages')
}

/** 用户目录中的 site-packages（`pip install --user` 的位置）。 */
function userSitePackages(version: string | undefined): string | null {
  const [major, minor] = version?.split('.') ?? []
  if (!major || !minor) return null
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA
    return appData ? join(appData, 'Python', `Python${major}${minor}`, 'site-packages') : null
  }
  return join(homedir(), '.local', 'lib', `python${major}.${minor}`, 'site-packages')
}

/** imageio-ffmpeg 自带的 ffmpeg 可执行文件。 */
async function bundledFfmpeg(sites: string[]): Promise<string | null> {
  for (const site of sites) {
    const dir = join(site, 'imageio_ffmpeg', 'binaries')
    const exe = (await entries(dir)).find((n) => /^ffmpeg/i.test(n) && !/\.md$/i.test(n))
    if (exe) return join(dir, exe)
  }
  return null
}

/** Hugging Face 缓存目录中的模型，`组织/名称` → 所在的缓存目录。 */
async function hubModels(dir: string, into: Map<string, string[]>, label: string): Promise<void> {
  for (const name of await entries(dir)) {
    const m = /^models--(.+?)--(.+)$/.exec(name)
    if (!m) continue
    const repo = `${m[1]}/${m[2]}`
    into.set(repo, [...(into.get(repo) ?? []), label])
  }
}

function capped(items: string[], max: number): string {
  return items.length > max
    ? `${items.slice(0, max).join('；')}；另有 ${items.length - max} 项`
    : items.join('；')
}

/**
 * Office 文档库一行。不可用时写明原因与安装方式，模型据此处理，不推测解释器或设置项。
 * 安装命令与设置页的「安装」是同一条（`officeInstallCommand`）；它写入用户目录（Windows 的 `--user` 目录
 * 或 QyWork 的虚拟环境），「自动审批」模式下这类写入被拒绝，由用户在设置页安装。
 *
 * 未找到 Python 时同样给出安装命令，解释器写为命令名：`findPython` 每次调用重新查找
 * （Windows 上含注册表中的 `Path`），本轮中安装的 Python 在后续命令中即为 `python`（`commandEnv`）。
 */
export function officeLine(office: OfficeStatus, mode: PermissionMode): string {
  if (!office.enabled)
    return '- Office 文档库：用户已在设置中关闭「Office 文档」，本轮没有 office 工具。'
  if (office.available)
    return `- Office 文档库：可用（Python ${office.version}，${office.python}）。`
  const head = `- Office 文档库：不可用（${office.reason}），本轮没有 office 工具。`
  const settings = '「设置 › 通用 › 运行环境」'
  const dir = officeDir()
  if (office.pythonTooOld || !dir) {
    return `${head}需要用户安装更高版本的 Python 后，在${settings}中安装文档库。`
  }
  const arch = office.archMismatch
  const command = officeInstallCommand(
    office.python ?? (process.platform === 'win32' ? 'python' : 'python3'),
    process.platform,
    arch !== null,
  ).display
  const cause = !office.python
    ? `${head}安装 Python 后，本轮后续命令中的 python 即指向它（Windows 上安装时须加入 PATH）；` +
      `随后执行以下命令安装文档库（在 ${dir} 中执行）：${command}`
    : arch
      ? '- Office 文档库：不可用，本轮没有 office 工具。' +
        `Python 环境的处理器架构（${arch.have}）与 QyWork 不一致（${arch.need}），环境中的包无法加载。` +
        `执行以下命令重建环境（在 ${dir} 中执行）：${command}`
      : office.missing.length
        ? '- Office 文档库：不可用，本轮没有 office 工具。' +
          `Python 环境缺少必需的包：${office.missing.join('、')}。执行以下命令安装（在 ${dir} 中执行）：${command}`
        : `${head}安装命令（在 ${dir} 中执行）：${command}`
  return (
    `${cause}；也可由用户在${settings}中点击「安装」。安装完成后下一轮起提供 office 工具。` +
    (mode === 'auto'
      ? '「自动审批」模式下写入用户目录的命令会被拒绝，此时由用户在设置中安装。'
      : '') +
    '文档库不可用时，按运行环境一节给出的原因与命令修复；修复失败时，将原因告知用户。'
  )
}

/**
 * 运行上下文中的「运行环境」一节。`python` 为基础解释器（office 的 `findPython`），未找到时为 null；
 * `venvError` 为创建工作区 Python 环境的失败原因（只在 auto 模式下创建）。
 * 安装位置按权限模式写明可选的范围，不替模型选择：auto 只能装入工作区环境，完全访问时全局与工作区均可。
 * `office` 为文档库的当前状态（`OfficeStatusPort`）；未提供时没有文档库一行。
 */
export async function describeEnvironment(
  workspaceRoot: string,
  python: string | null,
  venvError: string | null,
  mode: PermissionMode,
  office?: OfficeStatus,
): Promise<string> {
  if (!deviceFeatures(process.platform).shell) return ''
  const lines: string[] = ['## 运行环境（本轮开始时读取本机目录）']
  const shown = (p: string) => displayPath(workspaceRoot, p)
  const tmp = join(workspaceRoot, '.tmp')
  const venvDir = workspacePythonDir(workspaceRoot)
  const venv = python && !venvError ? await venvConfig(venvDir) : null
  const version = venv?.version_info ?? venv?.version
  const sites: string[] = []

  if (!python) {
    lines.push('- Python：未找到。')
  } else {
    // `python` 在虚拟环境中时，工作区环境继承的是该环境的包（`ensureWorkspacePython` 的 `INHERIT_PTH`）。
    const inherited = await inheritedEnv(python, venvDir)
    const prefix = inherited?.root ?? venv?.home ?? dirname(python)
    const base =
      inherited?.site ??
      sitePackages(existsSync(join(prefix, 'Lib')) ? prefix : dirname(prefix), version)
    const user = userSitePackages(version)
    const venvSite = sitePackages(venvDir, version)
    const venvPython = join(
      workspacePythonBin(workspaceRoot),
      process.platform === 'win32' ? 'python.exe' : 'python',
    )
    sites.push(...(venv ? [venvSite] : []), base, ...(user ? [user] : []))
    if (mode === 'auto')
      lines.push(
        venv
          ? `- Python${version ? ` ${version}` : ''}：自动审批模式下，Python 包只能安装至工作区环境 ${shown(venvDir)}；` +
              `命令中的 python 与 pip 均指向该环境，该环境继承 ${prefix} 的全部包。安装后，后续的命令与会话可直接导入，` +
              '安装的命令行工具位于 PATH 最前。全局环境不可写入。'
          : `- Python：${python}。工作区环境 ${shown(venvDir)} 创建失败（${venvError ?? '未知原因'}），` +
              '自动审批模式下无法安装 Python 包；命令中的 python 指向该解释器。',
      )
    else
      lines.push(
        `- Python：${python}。命令中的 python 与 pip 均指向该解释器。完全访问模式下，Python 包可安装至全局环境` +
          `（所有工作区共用），也可安装至工作区环境 ${shown(venvDir)}（继承全局环境的全部包，仅在本工作区生效）；` +
          (venv
            ? `工作区环境已存在，以 ${shown(venvPython)} 运行。`
            : `工作区环境尚未创建，可执行 python -m venv --system-site-packages ${shown(venvDir)} 创建。`),
      )
    const global = [
      ...new Set([...(await requestedIn(base)), ...(user ? await requestedIn(user) : [])]),
    ]
    if (global.length)
      lines.push(`- 已安装的包（主动安装的 ${global.length} 个，不含依赖）：${global.join('、')}`)
    if (venv) {
      const own = await requestedIn(venvSite)
      if (own.length) lines.push(`- 工作区环境中的包：${own.join('、')}`)
    }
  }

  lines.push(
    `- 本机资源：物理内存 ${(totalmem() / 2 ** 30).toFixed(1)} GiB，可用逻辑处理器 ${availableParallelism()} 个。` +
      '多进程渲染先以单进程试算，按当前可用内存和单进程峰值确定并发数，为系统和编码器预留内存。' +
      '各进程限制数值计算库和编码器的线程数，内存不足时改为串行分段处理。',
  )

  // 工作区中以 --target 装入的包目录：不在导入路径上，加入 PYTHONPATH 后可导入。
  const children = (await entries(tmp)).filter((n) => !n.startsWith('.') && n !== 'python')
  const targets: string[] = []
  const models = new Map<string, string[]>()
  for (const name of children) {
    const dir = join(tmp, name)
    const inner = await entries(dir)
    if (inner.some((n) => n.endsWith('.dist-info'))) {
      const pkgs = await requestedIn(dir)
      if (pkgs.length) targets.push(`${shown(dir)}：${pkgs.join('、')}`)
      sites.push(dir)
    }
    await hubModels(dir, models, shown(dir))
    if (inner.includes('hub')) await hubModels(join(dir, 'hub'), models, shown(dir))
    if (name === 'models') {
      for (const sub of inner) {
        const subDir = join(dir, sub)
        await hubModels(subDir, models, shown(subDir))
        await hubModels(join(subDir, 'hub'), models, shown(subDir))
      }
    }
  }
  if (targets.length)
    lines.push(
      `- 工作区其他目录中的包（不在导入路径上，需加入 PYTHONPATH）：${capped(targets, MAX_DIRS)}`,
    )

  const onPath = whichCurrent('ffmpeg')
  const bundled = onPath ? null : await bundledFfmpeg(sites)
  lines.push(
    onPath
      ? `- ffmpeg：${onPath}`
      : bundled
        ? `- ffmpeg：不在 PATH 中；imageio-ffmpeg 提供 ${shown(bundled)}，直接以该路径调用。`
        : '- ffmpeg：未找到。',
  )
  if (python && (onPath || bundled)) {
    lines.push(
      '- Python 逐帧渲染可用内置 qy_render（需 psutil），自动分段续渲并按实测峰值调度。在脚本主入口调用 ' +
        'qy_render.render(frame, output, size=(宽,高), fps=帧率, frames=帧数, inputs=源码和素材文件路径列表, key=影响画面的参数)。' +
        '顶层函数 frame(i) 按帧号返回 RGBA 字节或 uint8 数组；输出无声 MP4，最后单独合成音频。',
    )
  }
  if (office) lines.push(officeLine(office, mode))
  if (speechSupported()) {
    const device = installedSpeech()
    const state = speechInstallState()
    const status = device
      ? `Qwen3-TTS 已安装，${device === 'cpu' ? 'CPU' : 'GPU'} 推理，不消耗积分。`
      : state
        ? 'failed' in state
          ? '安装失败。'
          : '安装中。'
        : `${python ? '未安装' : '需先安装 Python'}，用户可在「设置 → 通用 → 运行环境」选装 Qwen3-TTS（音色设计、声音克隆）。`
    lines.push(`- 语音合成：${status}`)
  }

  const hfHome = process.env.HF_HOME ?? join(homedir(), '.cache', 'huggingface')
  const globalHub = process.env.HF_HUB_CACHE ?? join(hfHome, 'hub')
  await hubModels(globalHub, models, globalHub)
  const listed = [...models].map(([repo, at]) => `${repo}（${at.join('、')}）`)
  lines.push(
    `- 已下载的模型：${listed.length ? capped(listed, MAX_MODELS) : '无'}。` +
      (mode === 'auto'
        ? `「自动审批」模式下新下载的模型放在 ${shown(join(tmp, 'models'))} 下。`
        : `新下载的模型可以放在全局缓存 ${globalHub}，也可以放在 ${shown(join(tmp, 'models'))} 下。`),
  )
  return lines.join('\n')
}
