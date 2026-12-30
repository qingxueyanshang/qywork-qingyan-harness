#!/usr/bin/env bun
/** 本机桌面打包。只生成当前平台的更新附件和清单，不安装、不上传。 */
import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { build, type Job } from './local/build.ts'
import { configuration, manifest, packages } from './local/contract.ts'
import { execute, tools } from './local/process.ts'
import { snapshot } from './local/snapshot.ts'

function empty(path: string) {
  if (existsSync(path) && (!lstatSync(path).isDirectory() || readdirSync(path).length))
    throw new Error('输出目录必须为空或尚未创建')
}

function collect(root: string, dir: string, out: string, job: Job) {
  empty(out)
  mkdirSync(out, { recursive: true })
  const assets: Record<string, { signature: string; bytes: number; sha256: string }> = {}
  const paths: string[] = []
  for (const { name } of packages(job.system, job.version)) {
    for (const file of [name, `${name}.sig`])
      copyFileSync(join(dir, file), join(out, file), constants.COPYFILE_EXCL)
    const path = join(out, name)
    const data = readFileSync(path)
    paths.push(path)
    assets[name] = {
      signature: readFileSync(`${path}.sig`, 'utf8').trim(),
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    }
  }
  execute(
    root,
    { ...tools(), QYWORK_UPDATER_PUBLIC_KEY: job.config.compile.QYWORK_UPDATER_PUBLIC_KEY },
    ['node', 'scripts/release/local/verify.mjs', ...paths],
    '复核交付文件签名',
    true,
  )
  const latest = manifest(job.system, job.version, job.config.metadata, assets)
  writeFileSync(join(out, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`, { flag: 'wx' })
}

async function main() {
  const [system, directory] = Bun.argv.slice(2)
  if (Bun.argv.length !== 4 || (system !== 'windows' && system !== 'linux') || !directory?.trim())
    throw new Error('用法：bun scripts/release/local.ts windows|linux <输出目录>')
  if (process.platform !== 'win32' && !(system === 'linux' && process.platform === 'linux'))
    throw new Error('Windows 需要本机 Windows；Linux 需要 Linux 或 Windows 的 WSL Ubuntu')
  const root = realpathSync(join(import.meta.dir, '../..'))
  const out = resolve(directory)
  empty(out)
  const source = snapshot(root, tools())
  const config = configuration(process.env, source.commit)
  console.log(
    `HEAD ${source.commit} · ${source.dirty ? '含未提交改动' : '已提交'} · 快照 SHA-256 ${source.sha256}`,
  )
  const parent = join(root, '.tmp/local-release')
  mkdirSync(parent, { recursive: true })
  const dir = mkdtempSync(join(parent, 'source-'))
  try {
    const archive = await new Bun.Archive(source.files).bytes()
    writeFileSync(join(dir, 'source.tar'), archive)
    const job: Job = {
      system,
      config,
      version: source.version,
      transfer: basename(dir),
      project: createHash('sha256').update(root).digest('hex').slice(0, 16),
      archiveHash: createHash('sha256').update(archive).digest('hex'),
    }
    if (process.platform === 'win32' && system === 'linux') {
      // WSL 只从匿名管道读取参数，命令行和 WSLENV 均不携带签名密钥或内测凭据。
      const script =
        'export PATH="$HOME/qy-ci/bun-$1/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"; exec bun --no-env-file scripts/release/local/build.ts'
      const proc = Bun.spawnSync(
        ['wsl.exe', '-d', 'Ubuntu', '--cd', root, '-e', 'bash', '-c', script, 'local', Bun.version],
        {
          env: tools(),
          stdin: Buffer.from(JSON.stringify(job)),
          stdout: 'inherit',
          stderr: 'inherit',
          windowsHide: true,
        },
      )
      if (proc.exitCode !== 0) throw new Error('WSL Ubuntu 构建失败')
    } else await build(job)
    collect(root, dir, out, job)
    console.log(`${system} ${job.version} · 构建 ${config.metadata.build} · ${out}`)
  } finally {
    if (dirname(dir) === parent && basename(dir).startsWith('source-'))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main)
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
