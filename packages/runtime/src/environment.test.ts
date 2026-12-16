/**
 * 覆盖 `environment.ts`：运行环境一节的内容，与工作区 Python 环境的创建。
 *
 * 原始失败形状：模型按 `import faster_whisper` 与 `ffmpeg -version` 失败断定没有能力，而 faster-whisper
 * 已由此前的会话安装在 `.tmp/asr`、ffmpeg 由 imageio-ffmpeg 提供；同一个包在三个目录各安装一次，
 * 同一个模型下载四次。说明中必须出现这些已有的包、ffmpeg 路径与模型位置，并按权限模式写明包可以装入的位置。
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeBash } from '@qywork/tools'
import type { QyConfig } from './config.ts'
import {
  describeEnvironment,
  ensureWorkspacePython,
  officeLine,
  workspacePythonReady,
} from './environment.ts'
import { findPython, type OfficeStatus } from './office.ts'

const WIN = process.platform === 'win32'
const saved = {
  PATH: process.env.PATH,
  HF_HUB_CACHE: process.env.HF_HUB_CACHE,
  APPDATA: process.env.APPDATA,
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

/** 在 `dir` 中放一个 dist-info 目录；`requested` 为真时带 REQUESTED 标记。 */
async function distInfo(dir: string, name: string, requested: boolean) {
  await mkdir(join(dir, `${name}.dist-info`), { recursive: true })
  if (requested) await writeFile(join(dir, `${name}.dist-info`, 'REQUESTED'), '')
}

/** 模拟的基础解释器与工作区：基础解释器安装了 numpy（主动）、six（依赖）与 imageio-ffmpeg 自带的 ffmpeg。 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'qy-env-'))
  const prefix = join(root, 'py')
  const site = WIN
    ? join(prefix, 'Lib', 'site-packages')
    : join(prefix, 'lib', 'python3.12', 'site-packages')
  await distInfo(site, 'numpy-2.1.0', true)
  await distInfo(site, 'six-1.16.0', false)
  await mkdir(join(site, 'imageio_ffmpeg', 'binaries'), { recursive: true })
  await writeFile(join(site, 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v7.1.exe'), '')
  await writeFile(join(site, 'imageio_ffmpeg', 'binaries', 'README.md'), '')
  const bin = WIN ? prefix : join(prefix, 'bin')
  await mkdir(bin, { recursive: true })
  const python = join(bin, WIN ? 'python.exe' : 'python3')
  await writeFile(python, '')

  const ws = join(root, 'ws')
  const tmp = join(ws, '.tmp')
  await distInfo(join(tmp, 'asr'), 'faster_whisper-1.2.1', true)
  await distInfo(join(tmp, 'asr'), 'ctranslate2-4.8.2', false)
  await mkdir(join(tmp, 'asr-models', 'models--Systran--faster-whisper-base'), { recursive: true })
  await mkdir(join(tmp, 'asr-models', '.locks', 'models--Systran--faster-whisper-base'), {
    recursive: true,
  })
  await mkdir(join(tmp, 'asr-cache', 'hub', 'models--Systran--faster-whisper-small'), {
    recursive: true,
  })
  await mkdir(join(tmp, 'models', 'whisper', 'models--Systran--faster-whisper-small'), {
    recursive: true,
  })
  const hub = join(root, 'hf-hub')
  await mkdir(join(hub, 'models--Systran--faster-whisper-medium'), { recursive: true })

  process.env.PATH = join(root, 'empty-bin')
  process.env.HF_HUB_CACHE = hub
  process.env.APPDATA = join(root, 'appdata')
  return { root, prefix, python, ws, hub }
}

describe('运行环境', () => {
  test('列出主动安装的包、工作区其他目录中的包、imageio-ffmpeg 自带的 ffmpeg 与各处已下载的模型', async () => {
    const f = await fixture()
    await mkdir(join(f.ws, '.tmp', 'python'), { recursive: true })
    await writeFile(
      join(f.ws, '.tmp', 'python', 'pyvenv.cfg'),
      `home = ${WIN ? f.prefix : join(f.prefix, 'bin')}\ninclude-system-site-packages = true\nversion_info = 3.12.10\n`,
    )
    const venvSite = WIN
      ? join(f.ws, '.tmp', 'python', 'Lib', 'site-packages')
      : join(f.ws, '.tmp', 'python', 'lib', 'python3.12', 'site-packages')
    await distInfo(venvSite, 'pyjokes-0.8.3', true)

    const text = await describeEnvironment(f.ws, f.python, null, 'auto')
    const lines = text.split('\n')
    expect(lines[0]).toBe('## 运行环境（本轮开始时读取本机目录）')
    expect(lines[1]).toStartWith(
      '- Python 3.12.10：自动审批模式下，Python 包只能安装至工作区环境 .tmp/python；命令中的 python 与 pip 均指向该环境',
    )
    expect(lines[1]).toEndWith('全局环境不可写入。')
    expect(text).toContain('- 已安装的包（主动安装的 1 个，不含依赖）：numpy\n')
    expect(text).toContain('- 工作区环境中的包：pyjokes\n')
    expect(text).toMatch(/物理内存 \d+\.\d GiB，可用逻辑处理器 \d+ 个/)
    expect(text).toContain('按当前可用内存和单进程峰值确定并发数')
    expect(text).toContain('qy_render.render(frame, output')
    expect(text).toContain('inputs=源码和素材文件路径列表')
    expect(text).toContain(
      '- 工作区其他目录中的包（不在导入路径上，需加入 PYTHONPATH）：.tmp/asr：faster_whisper\n',
    )
    expect(text).toContain('imageio-ffmpeg 提供')
    expect(text).toContain('ffmpeg-win-x86_64-v7.1.exe，直接以该路径调用。')
    expect(text).toContain('Systran/faster-whisper-base（.tmp/asr-models）')
    expect(text).toContain('Systran/faster-whisper-small（.tmp/asr-cache、.tmp/models/whisper）')
    expect(text).toContain(`Systran/faster-whisper-medium（${f.hub}）`)
    expect(text).toEndWith('「自动审批」模式下新下载的模型放在 .tmp/models 下。')
    expect(text).not.toContain('six')
    expect(text).not.toContain('ctranslate2')

    // 完全访问模式写明全局与工作区两处均可，不替模型选择；已有的工作区环境给出其解释器。
    const full = await describeEnvironment(f.ws, f.python, null, 'full')
    const venvPython = WIN ? '.tmp/python/Scripts/python.exe' : '.tmp/python/bin/python'
    expect(full).toContain(
      `- Python：${f.python}。命令中的 python 与 pip 均指向该解释器。完全访问模式下，Python 包可安装至全局环境` +
        '（所有工作区共用），也可安装至工作区环境 .tmp/python（继承全局环境的全部包，仅在本工作区生效）；' +
        `工作区环境已存在，以 ${venvPython} 运行。`,
    )
    expect(full).toContain('- 工作区环境中的包：pyjokes\n')
    expect(full).toEndWith(`新下载的模型可以放在全局缓存 ${f.hub}，也可以放在 .tmp/models 下。`)
    expect(full).not.toContain('不可写入')

    // 原始失败形状：Linux 的 readdir 不按名称返回，同一模型的位置写成「.tmp/models/whisper、.tmp/asr-cache」。
    // 目录项倒序返回时说明不变。
    const original = fsp.readdir as (path: string) => Promise<string[]>
    const reversed = async (path: string) => (await original(path)).reverse()
    const spy = spyOn(fsp, 'readdir').mockImplementation(reversed as unknown as typeof readdir)
    try {
      expect(await describeEnvironment(f.ws, f.python, null, 'auto')).toBe(text)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  test('没有 Python 时写明未找到；工作区环境创建失败时写明原因；完全访问模式下没有工作区环境时写明创建方法', async () => {
    const f = await fixture()
    const missing = await describeEnvironment(f.ws, null, null, 'auto')
    expect(missing).toContain('- Python：未找到。')
    expect(missing).not.toContain('qy_render.render')
    const failed = await describeEnvironment(f.ws, f.python, 'Error: [WinError 5] 拒绝访问', 'auto')
    expect(failed).toContain(
      `- Python：${f.python}。工作区环境 .tmp/python 创建失败（Error: [WinError 5] 拒绝访问），` +
        '自动审批模式下无法安装 Python 包；命令中的 python 指向该解释器。',
    )
    expect(await describeEnvironment(f.ws, f.python, null, 'full')).toContain(
      '工作区环境尚未创建，可执行 python -m venv --system-site-packages .tmp/python 创建。',
    )
  })

  /**
   * 原始失败形状：运行环境中没有文档库一行，模型不知道 office 工具为什么不在，
   * 建议用户「在设置里选择 Python 解释器」这类不存在的选项。
   */
  describe('文档库一行', () => {
    const status = (over: Partial<OfficeStatus>): OfficeStatus => ({
      enabled: true,
      available: false,
      reason: '',
      python: 'C:\\Python312\\python.exe',
      version: '3.12.0',
      pythonTooOld: false,
      missing: [],
      archMismatch: null,
      videoDecoder: false,
      apps: null,
      ...over,
    })

    test('可用、开关关闭、未传入各自写明', async () => {
      expect(officeLine(status({ available: true }), 'full')).toBe(
        '- Office 文档库：可用（Python 3.12.0，C:\\Python312\\python.exe）。',
      )
      expect(officeLine(status({ enabled: false }), 'full')).toContain('关闭「Office 文档」')
      const f = await fixture()
      expect(await describeEnvironment(f.ws, f.python, null, 'full')).not.toContain('Office 文档库')
    })

    test('缺少包时写明原因与安装命令，「自动审批」模式下另写明由用户在设置中安装', () => {
      const dir = join(import.meta.dir, '..', 'office')
      const prev = process.env.QYWORK_OFFICE_DIR
      process.env.QYWORK_OFFICE_DIR = dir
      try {
        const missing = status({ reason: '缺少 Python 包：lxml', missing: ['lxml'] })
        const full = officeLine(missing, 'full')
        expect(full).toContain(
          '- Office 文档库：不可用，本轮没有 office 工具。Python 环境缺少必需的包：lxml。',
        )
        expect(full).toContain(`执行以下命令安装（在 ${dir} 中执行）：`)
        expect(full).toContain('修复失败时，将原因告知用户。')
        expect(full).toContain('install.py')
        expect(full).toContain('安装完成后下一轮起提供 office 工具。')
        expect(full).not.toContain('会被拒绝')
        expect(officeLine(missing, 'auto')).toContain(
          '「自动审批」模式下写入用户目录的命令会被拒绝',
        )
      } finally {
        if (prev === undefined) delete process.env.QYWORK_OFFICE_DIR
        else process.env.QYWORK_OFFICE_DIR = prev
      }
    })

    /** 原始失败形状：探测只读取版本，按另一种处理器架构编译的包计为已安装，制作脚本导入时才失败。 */
    test('处理器架构不一致时写明两种架构与重建命令', () => {
      const dir = join(import.meta.dir, '..', 'office')
      const prev = process.env.QYWORK_OFFICE_DIR
      process.env.QYWORK_OFFICE_DIR = dir
      try {
        const line = officeLine(
          status({
            reason: 'Python 环境的处理器架构（x86_64）与 QyWork 不一致（arm64）',
            archMismatch: { package: 'lxml', have: 'x86_64', need: 'arm64' },
          }),
          'full',
        )
        expect(line).toStartWith(
          '- Office 文档库：不可用，本轮没有 office 工具。Python 环境的处理器架构（x86_64）与 QyWork 不一致（arm64），' +
            `环境中的包无法加载。执行以下命令重建环境（在 ${dir} 中执行）：`,
        )
        expect(line).toEndWith(
          '文档库不可用时，按运行环境一节给出的原因与命令修复；修复失败时，将原因告知用户。',
        )
      } finally {
        if (prev === undefined) delete process.env.QYWORK_OFFICE_DIR
        else process.env.QYWORK_OFFICE_DIR = prev
      }
    })

    test('Python 版本过低时不给出必然失败的安装命令', () => {
      const old = status({
        reason: 'Python 3.8.20 版本过低，需要 3.9 及以上',
        version: '3.8.20',
        pythonTooOld: true,
      })
      const line = officeLine(old, 'full')
      expect(line).toContain('不可用（Python 3.8.20 版本过低，需要 3.9 及以上）')
      expect(line).toContain('需要用户安装更高版本的 Python')
      expect(line).not.toContain('install.py')
    })

    /**
     * 原始失败形状：未找到 Python 时只写由用户安装，不给出文档库的安装命令；模型自行安装 Python 后
     * 以自拟的 pip 命令安装依赖，不经 `install.py`。
     */
    test('未找到 Python 时写明安装 Python 后的安装命令，解释器写为命令名', () => {
      const dir = join(import.meta.dir, '..', 'office')
      const prev = process.env.QYWORK_OFFICE_DIR
      process.env.QYWORK_OFFICE_DIR = dir
      try {
        const line = officeLine(status({ python: null, reason: '未找到 Python' }), 'full')
        expect(line).toStartWith(
          '- Office 文档库：不可用（未找到 Python），本轮没有 office 工具。' +
            '安装 Python 后，本轮后续命令中的 python 即指向它（Windows 上安装时须加入 PATH）；' +
            `随后执行以下命令安装文档库（在 ${dir} 中执行）：`,
        )
        expect(line).toContain(WIN ? 'python install.py --user；' : 'python3 -m venv ')
        expect(line).toContain('安装完成后下一轮起提供 office 工具。')
      } finally {
        if (prev === undefined) delete process.env.QYWORK_OFFICE_DIR
        else process.env.QYWORK_OFFICE_DIR = prev
      }
    })
  })

  const python = findPython({ providers: {} } as unknown as QyConfig)
  test.skipIf(!python)(
    '首次创建工作区 Python 环境并继承基础解释器的包，单独的 pip 装入本环境；已存在时不改动；缺少 pip 启动脚本时补写；基础解释器目录不存在时原地升级',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'qy-venv-'))
      expect(await ensureWorkspacePython(root, python!)).toBeNull()
      expect(workspacePythonReady(root)).toBe(true)
      const dir = join(root, '.tmp', 'python')
      const bin = join(dir, WIN ? 'Scripts' : 'bin')
      const proc = Bun.spawn(
        [
          join(bin, WIN ? 'python.exe' : 'python'),
          '-c',
          'import sys, site; print(sys.prefix != sys.base_prefix, site.ENABLE_USER_SITE)',
        ],
        { stdout: 'pipe' },
      )
      expect((await new Response(proc.stdout).text()).trim()).toBe('True True')

      // 单独的 pip 经启动脚本以本环境的解释器运行：本环境中的包对它可见，即装入的位置是本环境。
      const lib = join(dir, WIN ? 'Lib' : 'lib')
      const site = WIN
        ? join(lib, 'site-packages')
        : join(lib, (await readdir(lib))[0]!, 'site-packages')
      await mkdir(join(site, 'qyfake-0.0.1.dist-info'), { recursive: true })
      await writeFile(
        join(site, 'qyfake-0.0.1.dist-info', 'METADATA'),
        'Metadata-Version: 2.1\nName: qyfake\nVersion: 0.0.1\n',
      )
      // 无扩展名的脚本以命令实际使用的 bash（Git for Windows）运行。不要改用 PATH 上的 bash：
      // 在 PowerShell 中它常是 System32 的 WSL 启动器，会删除路径中的反斜杠，脚本无法打开。
      const bash = WIN ? probeBash().path : null
      const runs = WIN
        ? [
            ['cmd.exe', '/d', '/c', join(bin, 'pip.cmd')],
            ...(bash ? [[bash, join(bin, 'pip')]] : []),
          ]
        : [[join(bin, 'pip')]]
      for (const run of runs) {
        const show = Bun.spawn([...run, 'show', 'qyfake'], { stdout: 'pipe', stderr: 'ignore' })
        expect(await new Response(show.stdout).text()).toContain(`Location: ${site}`)
      }

      const cfg = join(dir, 'pyvenv.cfg')
      const written = await readFile(cfg, 'utf8')
      const mtime = statSync(cfg).mtimeMs
      expect(await ensureWorkspacePython(root, python!)).toBeNull()
      expect(statSync(cfg).mtimeMs).toBe(mtime)

      // 没有启动脚本的环境（命令中单独的 pip 会安装到全局环境）：补写，不重建环境。
      await rm(join(bin, 'pip'))
      expect(workspacePythonReady(root)).toBe(false)
      expect(await ensureWorkspacePython(root, python!)).toBeNull()
      expect(workspacePythonReady(root)).toBe(true)
      expect(statSync(cfg).mtimeMs).toBe(mtime)

      await writeFile(cfg, written.replace(/^home = .*$/m, `home = ${join(root, '已卸载')}`))
      expect(await ensureWorkspacePython(root, python!)).toBeNull()
      expect(await readFile(cfg, 'utf8')).toContain(written.match(/^home = .*$/m)![0])
    },
    // 启动 Python 与 pip 共五次，负载高时单次可达数秒。
    30_000,
  )

  /**
   * 原始失败形状：macOS 与 Linux 上 QyWork 的 Python 是一个虚拟环境，文档库装在其中；工作区环境以它的解释器创建，
   * `--system-site-packages` 只继承其基础解释器的包，自动审批模式下技能脚本报「缺少 Python 模块 PIL」。
   * 路径含中文，验证 `.pth` 中的转义。
   */
  test.skipIf(!python)(
    'python 在虚拟环境中时，工作区环境可导入该环境中的包，运行环境一节写明继承该环境',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'qy-venv-中文-'))
      const base = join(root, '全局环境')
      const made = Bun.spawnSync([python!, '-m', 'venv', '--without-pip', base])
      expect(made.exitCode).toBe(0)
      const basePython = join(base, WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python3')
      const lib = join(base, WIN ? 'Lib' : 'lib')
      const site = WIN
        ? join(lib, 'site-packages')
        : join(lib, (await readdir(lib))[0]!, 'site-packages')
      await writeFile(join(site, 'qy_inherit_marker.py'), 'VALUE = 42\n')

      const ws = join(root, 'ws')
      await mkdir(ws)
      expect(await ensureWorkspacePython(ws, basePython)).toBeNull()
      const own = join(ws, '.tmp', 'python', WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python')
      const run = Bun.spawnSync([
        own,
        '-c',
        'import qy_inherit_marker; print(qy_inherit_marker.VALUE)',
      ])
      expect([run.exitCode, run.stdout.toString().trim()]).toEqual([0, '42'])

      const text = await describeEnvironment(ws, basePython, null, 'auto')
      expect(text).toContain(`该环境继承 ${base} 的全部包`)
    },
    30_000,
  )

  /**
   * 原始失败形状：启动 QyWork 的进程 PATH 以工作区环境开头时，`findPython` 返回该环境自身的解释器；
   * 写入的继承文件指向自身的 site-packages，该环境每次启动 Python 都输出 RecursionError。
   */
  test.skipIf(!python)(
    'python 是工作区环境自身的解释器时不写入继承文件，该环境启动时没有报错',
    async () => {
      const ws = await mkdtemp(join(tmpdir(), 'qy-venv-self-'))
      const dir = join(ws, '.tmp', 'python')
      // 不经 `ensureWorkspacePython` 创建：`python` 本身在虚拟环境中时，它先写入指向该环境的继承文件，下一次调用不再重写。
      const made = Bun.spawnSync([
        python!,
        '-m',
        'venv',
        '--system-site-packages',
        '--without-pip',
        dir,
      ])
      expect(made.exitCode).toBe(0)
      const own = join(dir, WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python')
      expect(await ensureWorkspacePython(ws, own)).toBeNull()

      const run = Bun.spawnSync([own, '-c', 'print(1)'])
      expect([run.exitCode, run.stdout.toString().trim(), run.stderr.toString()]).toEqual([
        0,
        '1',
        '',
      ])
      const text = await describeEnvironment(ws, own, null, 'auto')
      expect(text).not.toContain(`该环境继承 ${dir} 的全部包`)
    },
    30_000,
  )

  /**
   * 原始失败形状：工作区环境中已有指向自身 site-packages 的继承文件；只阻止新写入时该文件保留，
   * 该环境每次启动 Python 仍输出 RecursionError。Windows 上文件中的路径大小写与工作区路径不同。
   */
  test.skipIf(!python)(
    '已有指向工作区环境自身的继承文件时删除，该环境启动时没有报错',
    async () => {
      const ws = await mkdtemp(join(tmpdir(), 'qy-venv-stale-'))
      const dir = join(ws, '.tmp', 'python')
      const made = Bun.spawnSync([
        python!,
        '-m',
        'venv',
        '--system-site-packages',
        '--without-pip',
        dir,
      ])
      expect(made.exitCode).toBe(0)
      const lib = join(dir, WIN ? 'Lib' : 'lib')
      const site = WIN
        ? join(lib, 'site-packages')
        : join(lib, (await readdir(lib))[0]!, 'site-packages')
      const pth = join(site, 'qywork-inherit.pth')
      const target = WIN ? site.toUpperCase() : site
      await writeFile(pth, `import site; site.addsitedir(${JSON.stringify(target)})\n`)
      const own = join(dir, WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python')
      expect(Bun.spawnSync([own, '-c', 'print(1)']).stderr.toString()).toContain('RecursionError')

      const sessions = Array.from({ length: 8 }, () => ensureWorkspacePython(ws, own))
      expect(await Promise.all(sessions)).toEqual(Array(8).fill(null))
      expect(existsSync(pth)).toBe(false)
      const run = Bun.spawnSync([own, '-c', 'print(1)'])
      expect([run.exitCode, run.stdout.toString().trim(), run.stderr.toString()]).toEqual([
        0,
        '1',
        '',
      ])
    },
    30_000,
  )
})
