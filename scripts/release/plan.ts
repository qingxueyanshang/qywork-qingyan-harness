/** 同一份提交按各端已交付的标签分别比较。本机预览包含未跟踪的源码，不改版本或标签。 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stableVersion } from '../update/git.ts'

export const systems = ['windows', 'linux', 'macos', 'android', 'ios'] as const
export type System = (typeof systems)[number]
export type Baselines = Partial<Record<System, string>>
const desktop = ['windows', 'linux', 'macos'] as const
const installed = [...desktop, 'android'] as const
const root = join(import.meta.dir, '../..')

/** iOS 加载站点工作区。网页变化需要验证原生容器，不等于重新送审。 */
export function affected(path: string): readonly System[] {
  if (
    /^(?:docs\/|\.claude\/|\.agents\/|generated\/|\.github\/release-notes\/|scripts\/config-samples\/|VERSION$)/.test(
      path,
    ) ||
    /(?:\.test\.[^/]+|\.md|\.gitignore)$/.test(path)
  )
    return []
  if (path.startsWith('apps/android/') || path === '.github/workflows/release-android.yml')
    return ['android']
  if (path.startsWith('apps/ios/') || path === '.github/workflows/ios.yml') return ['ios']
  if (path.startsWith('apps/web/')) return systems
  for (const os of desktop) {
    if (path.startsWith(`apps/desktop/native/computer-host/src/${os}/`)) return [os]
  }
  if (path.startsWith('apps/desktop/') || path.startsWith('scripts/update/')) return desktop
  for (const os of desktop) if (path === `.github/workflows/release-${os}.yml`) return [os]
  if (path.startsWith('.github/actions/macos-signing/')) return ['macos']
  if (path.startsWith('.github/actions/release-prepare/')) return desktop
  if (/^packages\/(core|ai|ooxml)\//.test(path)) return systems
  if (
    path.startsWith('packages/') ||
    path === 'scripts/build-sidecar.ts' ||
    path.startsWith('.github/actions/setup-build/')
  )
    return installed
  if (['bun.lock', 'package.json', 'tsconfig.base.json'].includes(path)) return systems
  return []
}

function git(...args: string[]) {
  const run = Bun.spawnSync(['git', ...args], { cwd: root })
  if (run.exitCode !== 0) throw new Error(run.stderr.toString() || '无法核对发布基线')
  return run.stdout.toString()
}

/** 只消除版本同步脚本写入的字段；同文件中的依赖和打包参数仍参与比较。 */
export function normalize(path: string, text: string): string {
  text = text.replaceAll('\r\n', '\n')
  if (path === 'bun.lock') return text.replace(/^( {6}"version": )"[^"]*"/gm, '$1""')
  if (path.endsWith('Cargo.lock'))
    return text.replace(/(name = "(?:qywork|qy-computer-host)"\nversion = )"[^"]*"/g, '$1""')
  if (path.endsWith('Cargo.toml')) return text.replace(/^version\s*=\s*"[^"]*"/m, 'version = ""')
  return text.replace(/^(\s*"version"\s*:\s*)"[^"]*"/m, '$1""')
}

function changes(base: string): string[] {
  if (base !== `v${stableVersion(base)}`) throw new Error('基线必须是正式版本标签')
  const ref = `refs/tags/${base}`
  git('merge-base', '--is-ancestor', ref, 'HEAD')
  const tracked = git('diff', '--no-renames', '--name-only', '-z', ref, '--')
  const added = git(
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    'apps',
    'packages',
    'scripts',
    '.github',
  )
  return (tracked + added).split('\0').filter((path) => {
    if (!affected(path).length) return false
    if (!/(^|\/)(?:package\.json|bun\.lock|tauri\.conf\.json|Cargo\.toml|Cargo\.lock)$/.test(path))
      return true
    if (!existsSync(join(root, path)) || !git('ls-tree', '--name-only', ref, '--', path).trim())
      return true
    return (
      normalize(path, git('show', `${ref}:${path}`)) !==
      normalize(path, readFileSync(join(root, path), 'utf8'))
    )
  })
}

export function plan(scope: string, bases: Baselines, diff = changes) {
  if (!['auto', 'all', 'desktop', 'android', 'ios'].includes(scope)) throw new Error('发布范围无效')
  const cache = new Map<string, string[]>()
  const selected: System[] = []
  const impacted: System[] = []
  let iosNative = false
  for (const os of systems) {
    const base = bases[os]
    if (base && !cache.has(base)) cache.set(base, diff(base))
    const paths = base ? cache.get(base)! : []
    const changed = !base || paths.some((p) => affected(p).includes(os))
    if (changed) impacted.push(os)
    if (os === 'ios')
      iosNative =
        !base || paths.some((p) => p.startsWith('apps/ios/') && affected(p).includes('ios'))
    if (
      scope === 'all' ||
      (scope === 'auto'
        ? changed
        : scope === 'desktop'
          ? desktop.some((d) => d === os)
          : scope === os)
    )
      selected.push(os)
  }
  // 只报告本批涉及的共用界面，不据此判断站点是否已部署。
  const webImpact = [...cache.values()].some((paths) =>
    paths.some(
      (path) =>
        (path.startsWith('apps/web/') || /^packages\/(core|ooxml)\//.test(path)) &&
        affected(path).length > 0,
    ),
  )
  return {
    selected,
    impacted,
    iosNative,
    webImpact,
    omitted: impacted.filter((os) => !selected.includes(os)),
  }
}

if (import.meta.main) {
  const tag =
    Bun.argv[2] ??
    git('tag', '--merged', 'HEAD', '--sort=-v:refname', '--list', 'v*')
      .split('\n')
      .find((s) => /^v\d+\.\d+\.\d+$/.test(s))
  const bases = tag ? Object.fromEntries(systems.map((os) => [os, tag])) : {}
  console.log(
    JSON.stringify(
      {
        version: readFileSync(join(root, 'VERSION'), 'utf8').trim(),
        base: tag,
        ...plan(Bun.argv[3] ?? 'auto', bases),
      },
      null,
      2,
    ),
  )
}
