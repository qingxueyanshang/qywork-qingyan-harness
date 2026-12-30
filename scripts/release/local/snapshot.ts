/** 仅收录桌面构建输入。文件清单取自 Git，内容取自工作区，包括未暂存和未跟踪的文件。 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

const inputs = [
  '.cargo/config.toml',
  'VERSION',
  'bun.lock',
  'bunfig.toml',
  'package.json',
  'tsconfig.base.json',
  'tsconfig.json',
  'LICENSE',
  'COMMERCIAL.md',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'licenses',
  'apps/desktop',
  'apps/web',
  'packages',
  'scripts/build-sidecar.ts',
  'scripts/external-bin.ts',
  'scripts/sync-version.ts',
  'scripts/check-bundle-licenses.py',
  'scripts/release/local.ts',
  'scripts/release/local',
]

export function snapshot(root: string, env: NodeJS.ProcessEnv) {
  function git(...args: string[]) {
    const proc = Bun.spawnSync(['git', '--no-optional-locks', ...args], {
      cwd: root,
      env,
      stdin: 'ignore',
    })
    if (proc.exitCode !== 0) throw new Error('无法读取 Git 源码清单')
    return proc.stdout.toString()
  }
  const commit = git('rev-parse', '--verify', 'HEAD').trim()
  const names = git('ls-files', '-co', '--exclude-standard', '-z', '--', ...inputs)
    .split('\0')
    .filter(Boolean)
    .sort()
  const content = inputsAt(root, names)
  const dirty = !!git('status', '--porcelain', '--untracked-files=all', '--', ...inputs)
  if (commit !== git('rev-parse', '--verify', 'HEAD').trim())
    throw new Error('生成快照期间提交发生变化')
  return { commit, dirty, ...content }
}

export function inputsAt(root: string, names: string[]) {
  const digest = createHash('sha256')
  const files: Record<string, Buffer> = Object.create(null)
  for (const name of names) {
    if (/(^|\/)\.env(?:\.|$)|\.(?:pem|key|pfx|p12)$/i.test(name)) continue
    const path = join(root, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile() || relative(root, realpathSync(path)).replaceAll('\\', '/') !== name)
      throw new Error('源码快照不接受符号链接或仓库外的路径')
    const data = readFileSync(path)
    digest.update(`${name}\0${data.length}\0`).update(data)
    files[name] = data
  }
  const version = files.VERSION?.toString().trim()
  if (!version || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version))
    throw new Error('VERSION 无效')
  const manager = JSON.parse(files['package.json']!.toString()).packageManager
  if (manager !== `bun@${Bun.version}`) throw new Error('请使用 package.json 固定的 Bun 版本')
  return { version, sha256: digest.digest('hex'), files }
}
