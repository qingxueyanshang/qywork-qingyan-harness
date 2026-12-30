/** 复核已验收的构建与草稿附件，输出供发布接口使用的正文，不发起请求。 */
import { readFileSync } from 'node:fs'
import { stableVersion } from '../update/git.ts'
import { checkDraft, type Release } from './stage.ts'

export function publication(release: Release, version: string, sha: string, accepted: string[]) {
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    stableVersion(version) !== version ||
    !checkDraft([release], `v${version}`, sha)
  )
    throw new Error('草稿与已验收的提交或产品版本不一致')
  const assets = new Set(release.assets.map((a) => a.name))
  if (
    assets.size !== release.assets.length ||
    release.assets.some(
      (a) => a.size <= 0 || a.state !== 'uploaded' || !/^sha256:[a-f0-9]{64}$/.test(a.digest ?? ''),
    )
  )
    throw new Error('有重复、未完成或未生成摘要的附件')
  const dmg = `QyWork_${version}_universal.dmg`,
    app = 'QyWork_universal.app.tar.gz'
  const exe = `QyWork_${version}_x64-setup.exe`,
    deb = `QyWork_${version}_amd64.deb`,
    image = `QyWork_${version}_amd64.AppImage`
  const groups: Record<string, string[]> = {
    windows: [exe, `${exe}.sig`, 'WINDOWS-SIGNATURES.json', 'SHA256SUMS-windows-x86_64.txt'],
    macos: [
      dmg,
      app,
      `${app}.sig`,
      assets.has('SHA256SUMS-macos-universal.txt')
        ? 'SHA256SUMS-macos-universal.txt'
        : 'SHA256SUMS-macos-universal-unsigned.txt',
    ],
    linux: [deb, `${deb}.sig`, image, `${image}.sig`, 'SHA256SUMS-linux-x86_64.txt'],
    android: [
      `qywork-${version}-android-arm64-v8a.apk`,
      `qywork-${version}-android-x86_64.apk`,
      'android-latest.json',
      'SHA256SUMS-android.txt',
    ],
  }
  if (
    !accepted.length ||
    new Set(accepted).size !== accepted.length ||
    accepted.some((os) => !Object.hasOwn(groups, os))
  )
    throw new Error('请指定已经验收的安装平台')
  const desktop = accepted.some((os) => os !== 'android')
  const expected = accepted.flatMap((os) => groups[os]!)
  if (desktop) expected.push('latest.json')
  if (expected.length !== assets.size || expected.some((name) => !assets.has(name)))
    throw new Error('附件与已验收的平台不一致，请重新核对草稿')
  return { draft: false, make_latest: desktop ? 'true' : 'false', target_commitish: sha }
}

if (import.meta.main) {
  const [path, sha, ...accepted] = Bun.argv.slice(2)
  if (!path || !sha) throw new Error('需要草稿 JSON、构建提交和已验收的平台名')
  const release = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Release
  console.log(
    JSON.stringify(publication(release, readFileSync('VERSION', 'utf8').trim(), sha, accepted)),
  )
}
