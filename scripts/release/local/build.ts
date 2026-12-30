/** 原生编译只使用本次解开的源码。Cargo 缓存按仓库与平台隔离，外壳与 worker 仍使用不同的目标目录。 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { bundler } from './bundler.ts'
import { type Configuration, packages, type System } from './contract.ts'
import { inspect } from './inspect.ts'
import { execute, tools } from './process.ts'

export interface Job {
  system: System
  config: Configuration
  version: string
  archiveHash: string
  transfer: string
  project: string
}

function sign(cwd: string, env: NodeJS.ProcessEnv, config: Configuration, path: string) {
  execute(
    cwd,
    { ...env, ...config.signing },
    ['node', 'apps/desktop/node_modules/@tauri-apps/cli/tauri.js', 'signer', 'sign', path],
    'Tauri 签名',
    true,
  )
  execute(
    cwd,
    { ...env, QYWORK_UPDATER_PUBLIC_KEY: config.compile.QYWORK_UPDATER_PUBLIC_KEY },
    ['node', 'scripts/release/local/verify.mjs', path],
    '更新包验签',
    true,
  )
}

function bundle(cwd: string, transfer: string, cache: string, job: Job) {
  const { system, version, config } = job
  const target = system === 'windows' ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu'
  const tmp = join(cwd, '.tmp')
  const cargo = join(cache, '.tmp', 'cargo-target')
  const env = {
    ...tools(),
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    CARGO_TARGET_DIR: cargo,
    CARGO_NET_OFFLINE: 'true',
  }
  const bundleTools = bundler(system)
  const rust = execute(cwd, env, ['rustc', '-vV'], '检查 Rust 工具链')
  if (process.arch !== 'x64' || !rust.split(/\r?\n/).includes(`host: ${target}`))
    throw new Error('需要目标平台的 x86_64 原生工具链')
  if (
    JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).packageManager !==
    `bun@${Bun.version}`
  )
    throw new Error('构建端 Bun 版本不符')
  console.log(`${system} · Bun ${Bun.version} · ${rust.split(/\r?\n/)[0]} · ${cache}`)
  const bun = process.execPath
  execute(cwd, env, [bun, 'run', 'scripts/sync-version.ts', '--check'], '检查版本')
  // Windows 上开发版的 esbuild 可能正在运行。复制依赖，避免与开发目录共用被占用的硬链接。
  execute(
    cwd,
    env,
    [bun, 'install', '--frozen-lockfile', '--offline', '--backend=copyfile'],
    '离线安装锁定依赖',
  )
  // 私钥只交给独立签名进程。编译前使用快照内的版本文件确认密码与公钥匹配。
  sign(cwd, env, config, join(cwd, 'VERSION'))
  console.log(`${system} · 构建并自检 sidecar`)
  execute(cwd, env, [bun, 'run', 'build:agent'], '构建 sidecar')
  const output = join(cargo, target, 'release', 'bundle')
  if (!cache || !output.startsWith(join(cache, '.tmp', 'cargo-target', target)))
    throw new Error('打包目录无效')
  rmSync(output, { recursive: true, force: true })
  writeFileSync(
    join(tmp, 'updater-config.json'),
    JSON.stringify({ plugins: { updater: { pubkey: config.compile.QYWORK_UPDATER_PUBLIC_KEY } } }),
  )
  const buildEnv = {
    ...env,
    ...config.compile,
    ...bundleTools,
  }
  console.log(`${system} · 编译外壳并打包`)
  execute(
    cwd,
    buildEnv,
    [
      bun,
      'run',
      '--cwd',
      'apps/desktop',
      'tauri',
      'build',
      '--ci',
      '--target',
      target,
      '--bundles',
      system === 'windows' ? 'nsis' : 'deb,appimage',
      '--config',
      '../../.tmp/updater-config.json',
      '--',
      '--locked',
    ],
    'Tauri 构建',
  )
  for (const { name, dir } of packages(system, version)) {
    const path = join(output, dir, name)
    if (!existsSync(path)) throw new Error(`缺少指定版本的安装包：${name}`)
    inspect(cwd, env, path, dir, version, config.compile.QYWORK_UPDATER_PUBLIC_KEY)
    sign(cwd, env, config, path)
    copyFileSync(path, join(transfer, name))
    copyFileSync(`${path}.sig`, join(transfer, `${name}.sig`))
    console.log(`${name} · 版本、架构、许可文件与更新签名已核对`)
  }
}

export async function build(job: Job, wsl = false) {
  const root = join(import.meta.dir, '../../..')
  if (!/^[a-f0-9]{16}$/.test(job.project) || !/^source-[\w-]+$/.test(job.transfer))
    throw new Error('构建目录无效')
  const transfer = join(root, '.tmp/local-release', job.transfer)
  const cache = wsl
    ? join(homedir(), '.cache/qywork-release', job.project)
    : join(root, '.tmp/local-release', job.system)
  const archive = readFileSync(join(transfer, 'source.tar'))
  if (createHash('sha256').update(archive).digest('hex') !== job.archiveHash)
    throw new Error('源文件归档校验失败')
  const cargo = join(cache, '.tmp', 'cargo-target')
  mkdirSync(cargo, { recursive: true })
  const lock = join(cache, 'build.lock')
  try {
    mkdirSync(lock)
  } catch {
    throw new Error(`缓存正在使用，无法同时构建：${cache}`)
  }
  try {
    const cwd = mkdtempSync(join(cache, 'src-'))
    try {
      await new Bun.Archive(archive).extract(cwd)
      mkdirSync(join(cwd, '.tmp'))
      const link = join(cwd, '.tmp', 'cargo-target')
      symlinkSync(cargo, link, process.platform === 'win32' ? 'junction' : 'dir')
      try {
        bundle(cwd, transfer, cache, job)
      } finally {
        unlinkSync(link)
      }
    } finally {
      if (dirname(cwd) === cache && basename(cwd).startsWith('src-'))
        rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  } finally {
    rmSync(lock, { recursive: true })
  }
}

if (import.meta.main) {
  try {
    const job: Job = JSON.parse(await Bun.stdin.text())
    if (process.platform !== 'linux' || job.system !== 'linux')
      throw new Error('需要 Linux 构建环境')
    await build(job, true)
  } catch (error) {
    console.error(error instanceof SyntaxError ? '构建参数无效' : (error as Error).message)
    process.exitCode = 1
  }
}
