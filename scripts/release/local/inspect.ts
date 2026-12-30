/** 只解包，不启动桌面应用或安装程序。NSIS 引导程序是 32 位，架构以安装后的可执行文件为准。 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execute } from './process.ts'

export function x64(bytes: Buffer, windows: boolean) {
  if (windows) {
    if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') return false
    const pe = bytes.readUInt32LE(0x3c)
    return (
      pe + 6 <= bytes.length &&
      bytes.readUInt32LE(pe) === 0x4550 &&
      bytes.readUInt16LE(pe + 4) === 0x8664
    )
  }
  return (
    bytes.length >= 20 &&
    bytes.readUInt32BE(0) === 0x7f454c46 &&
    bytes[4] === 2 &&
    bytes[5] === 1 &&
    bytes.readUInt16LE(18) === 62
  )
}

export function inspect(
  cwd: string,
  env: NodeJS.ProcessEnv,
  path: string,
  format: string,
  version: string,
  pub: string,
) {
  const windows = format === 'nsis'
  const dest = join(cwd, '.tmp', format)
  mkdirSync(dest)
  let payload = dest
  if (windows) {
    const zip =
      Bun.which('7z') ??
      [join(cwd, '../../tools/7z.exe'), join(process.env.ProgramFiles!, '7-Zip/7z.exe')].find((p) =>
        existsSync(p),
      )
    if (!zip) throw new Error('需要可解包 NSIS 的 7-Zip')
    execute(cwd, env, [zip, 'x', path, `-o${dest}`, '-y'], '解包 NSIS')
    const actual = execute(
      cwd,
      { ...env, INSTALLER: path, APP: join(dest, 'qywork.exe') },
      [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference='Stop'; foreach ($p in @($env:INSTALLER,$env:APP)) { $v=[Diagnostics.FileVersionInfo]::GetVersionInfo($p); '{0}.{1}.{2}' -f $v.FileMajorPart,$v.FileMinorPart,$v.FileBuildPart }`,
      ],
      '读取安装程序和外壳版本',
    )
    if (actual.split(/\r?\n/).join(',') !== `${version},${version}`)
      throw new Error('NSIS 或外壳版本不一致')
  } else if (format === 'deb') {
    for (const [key, value] of [
      ['Architecture', 'amd64'],
      ['Version', version],
    ] as const) {
      if (execute(cwd, env, ['dpkg-deb', '-f', path, key], '读取 Debian 包信息') !== value)
        throw new Error(`Debian 包 ${key} 不一致`)
    }
    execute(cwd, env, ['dpkg-deb', '-x', path, dest], '解包 deb')
  } else {
    if (!x64(readFileSync(path), false)) throw new Error('AppImage 架构不符')
    execute(dest, env, [path, '--appimage-extract'], '解包 AppImage')
    payload = join(dest, 'squashfs-root')
  }
  execute(
    cwd,
    env,
    [windows ? 'python' : 'python3', 'scripts/check-bundle-licenses.py', payload],
    '核对许可文件',
  )
  const bin = windows ? payload : join(payload, 'usr/bin')
  const suffix = windows ? '.exe' : ''
  for (const app of ['qywork', 'qy', 'qy-computer-host']) {
    const data = readFileSync(join(bin, app + suffix))
    if (!x64(data, windows)) throw new Error(`${app} 架构不是 x86_64`)
    if (app === 'qywork' && !data.includes(pub)) throw new Error('外壳未嵌入指定更新公钥')
  }
  const entries = Array.from(
    new Bun.Glob('**/sidecar/index.js').scanSync({ cwd: payload, absolute: true }),
  )
  if (
    entries.length !== 1 ||
    execute(
      cwd,
      env,
      [join(bin, `qy${suffix}`), entries[0]!, '--version'],
      '执行安装包内的 sidecar',
    ) !== version
  )
    throw new Error('安装包内的 sidecar 版本不一致')
}
