/** 接收本次构建中已完成验签的安卓附件。相同字节可以续传，不覆盖同名文件。 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RELEASE_REPO } from '../update/git.ts'
import { api, context, type Release } from './stage.ts'

export function androidFiles(version: string, dir: string) {
  const abis = ['arm64-v8a', 'x86_64']
  const names = abis.map((abi) => `qywork-${version}-android-${abi}.apk`)
  const json = 'android-latest.json',
    sums = 'SHA256SUMS-android.txt'
  const order = [...names, sums, json]
  const entries = readdirSync(dir, { withFileTypes: true })
  if (
    entries.length !== order.length ||
    entries.some((e) => !e.isFile() || !order.includes(e.name))
  )
    throw new Error('安卓发行目录与预期不符')
  const files = order.map((name) => {
    const path = join(dir, name),
      bytes = readFileSync(path)
    return {
      name,
      path,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  })
  const data = JSON.parse(readFileSync(join(dir, json), 'utf8'))
  if (data.version !== version || Object.keys(data.packages).length !== abis.length)
    throw new Error('安卓清单版本或架构不符')
  for (const [i, abi] of abis.entries()) {
    const file = files[i]!,
      item = data.packages[abi]
    if (
      !file.size ||
      item?.bytes !== file.size ||
      item.sha256 !== file.sha256 ||
      item.url !== `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${file.name}`
    )
      throw new Error(`${abi} 安装包与更新清单不符`)
  }
  const expected = files
    .filter((f) => f.name !== sums)
    .map((f) => `${f.sha256}  ${f.name}\n`)
    .join('')
  if (readFileSync(join(dir, sums), 'utf8') !== expected)
    throw new Error('安卓校验文件与发行附件不符')
  return files
}

export function missingFiles(
  release: Release,
  tag: string,
  sha: string,
  files: ReturnType<typeof androidFiles>,
) {
  if (release.prerelease || release.tag_name !== tag || release.target_commitish !== sha)
    throw new Error('上传目标已变更')
  return files.filter((file) => {
    const asset = release.assets.find((a) => a.name === file.name)
    if (!asset) return true
    if (
      asset.digest !== `sha256:${file.sha256}` ||
      asset.state !== 'uploaded' ||
      asset.size !== file.size
    )
      throw new Error(`同名发行附件不一致：${file.name}`)
    return false
  })
}

if (import.meta.main) {
  const { tag, sha, version } = context()
  const id = process.env.DRAFT_ID
  if (!id || !/^\d+$/.test(id)) throw new Error('没有对应的草稿编号')
  const files = androidFiles(version, '.tmp/android-release')
  const check = async () => {
    const release = await api<Release>(`releases/${id}`)
    if (!release.draft) {
      const commit = await api<{ sha: string }>(`commits/${tag}`)
      if (commit.sha !== sha) throw new Error('公开标签与本次提交不一致')
    }
    return missingFiles(release, tag, sha, files)
  }
  // 清单最后上传。不同运行之间不得替换已经公开的同名安装包。
  for (const file of await check()) {
    const result = await fetch(
      `https://uploads.github.com/repos/${RELEASE_REPO}/releases/${id}/assets?name=${file.name}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${process.env.GH_TOKEN}`,
          'content-type': 'application/octet-stream',
          'user-agent': 'qywork-release',
        },
        body: Bun.file(file.path),
        redirect: 'error',
        signal: AbortSignal.timeout(300000),
      },
    )
    if (!result.ok) throw new Error(`${file.name} 上传失败：HTTP ${result.status}`)
  }
  if ((await check()).length) throw new Error('安卓发行附件不完整')
}
