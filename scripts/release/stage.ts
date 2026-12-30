/** 统一发版只准备同一提交的草稿。各安装平台从最近一次具备完整附件的标签比较。 */
import { appendFileSync, readFileSync } from 'node:fs'
import { newerVersion, RELEASE_REPO, stableVersion } from '../update/git.ts'
import { type Baselines, plan, type System, systems } from './plan.ts'

export interface Release {
  id: number
  draft: boolean
  prerelease: boolean
  tag_name: string
  target_commitish: string
  assets: { name: string; state: string; size: number; digest?: string }[]
}

export function baselines(releases: Release[], version: string): Baselines {
  const result: Baselines = {}
  const published = releases.filter(
    (r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name),
  )
  for (const release of published) {
    const tag = release.tag_name
    if (!newerVersion(version, tag)) throw new Error(`VERSION 必须高于已发布的 ${tag}`)
    const assets = new Set(
      release.assets.filter((a) => a.state === 'uploaded' && a.size > 0).map((a) => a.name),
    )
    const v = tag.slice(1)
    const save = (key: System) => {
      if (!result[key] || newerVersion(tag, result[key])) result[key] = tag
    }
    if (assets.has('latest.json')) {
      if (assets.has('SHA256SUMS-windows-x86_64.txt') && assets.has(`QyWork_${v}_x64-setup.exe`))
        save('windows')
      if (
        assets.has('SHA256SUMS-linux-x86_64.txt') &&
        assets.has(`QyWork_${v}_amd64.deb`) &&
        assets.has(`QyWork_${v}_amd64.AppImage`)
      )
        save('linux')
      if (
        (assets.has('SHA256SUMS-macos-universal.txt') ||
          assets.has('SHA256SUMS-macos-universal-unsigned.txt')) &&
        assets.has(`QyWork_${v}_universal.dmg`)
      )
        save('macos')
    }
    if (
      [
        'android-latest.json',
        'SHA256SUMS-android.txt',
        `qywork-${v}-android-arm64-v8a.apk`,
        `qywork-${v}-android-x86_64.apk`,
      ].every((name) => assets.has(name))
    )
      save('android')
  }
  return result
}

export function checkDraft(releases: Release[], tag: string, sha: string) {
  const matches = releases.filter((r) => r.tag_name === tag)
  const draft = matches[0]
  if (
    matches.length > 1 ||
    (draft && (!draft.draft || draft.prerelease || draft.target_commitish !== sha))
  )
    throw new Error('发布标签或草稿不属于当前提交')
  return draft
}

export function registeredBuilds(raw: string, sha: string, selected: readonly System[]) {
  const native = selected.filter((os) => os !== 'ios')
  if (!native.length) return []
  const builds = JSON.parse(raw || '{}')
  if (builds?.commit !== sha) throw new Error('构建登记与当前提交不一致')
  return native.map((os) => {
    const build = builds[os]
    if (!Number.isInteger(build) || build <= 0 || build > 2_100_000_000)
      throw new Error(`${os} 缺少有效的登记构建号`)
    return `${os}_build=${build}`
  })
}

export function context() {
  const env = process.env
  const version = readFileSync('VERSION', 'utf8').trim()
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_REPOSITORY !== RELEASE_REPO ||
    env.GITHUB_REF !== 'refs/heads/master' ||
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    !env.GH_TOKEN ||
    !env.GITHUB_SHA ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) ||
    stableVersion(version) !== version
  )
    throw new Error('仅可在主仓库 master 的手动构建中准备发行附件')
  const git = Bun.spawnSync(['git', 'rev-parse', 'HEAD'])
  if (git.exitCode !== 0 || git.stdout.toString().trim() !== env.GITHUB_SHA)
    throw new Error('工作目录与工作流提交不一致')
  return { version, sha: env.GITHUB_SHA, tag: `v${version}` }
}

export async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${RELEASE_REPO}/${path}`, {
    headers: {
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'qywork-release',
    },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  })
  if (!response.ok) throw new Error(`GitHub ${path} 返回 ${response.status}`)
  return (await response.json()) as T
}

async function stage() {
  const { tag, sha, version } = context()
  const outputs = process.env.GITHUB_OUTPUT,
    summary = process.env.GITHUB_STEP_SUMMARY
  if (!outputs || !summary) throw new Error('缺少工作流输出路径')
  const refs = Bun.spawnSync(['git', 'tag', '--list', tag])
  if (refs.exitCode !== 0 || refs.stdout.length) throw new Error(`请勿复用已有标签 ${tag}`)
  const releases: Release[] = []
  // 未发现交付记录时保守构建。只取最近的正式记录可能遗漏分平台发布之前的改动。
  for (let page = 1; ; page++) {
    const list = await api<Release[]>(`releases?per_page=100&page=${page}`)
    releases.push(...list)
    if (list.length < 100) break
  }
  const bases = baselines(releases, version)
  // GitHub 公布安装包不代表苹果已上架，iOS 单独使用已验收基线。
  if (process.env.IOS_BASE) bases.ios = process.env.IOS_BASE
  const { selected, impacted, iosNative, webImpact, omitted } = plan(
    process.env.SCOPE ?? 'auto',
    bases,
  )
  const builds = registeredBuilds(process.env.BUILDS ?? '', sha, selected)
  for (const item of builds) appendFileSync(outputs, `${item}\n`)
  const lines = [
    `### ${tag} · ${sha}`,
    ...builds,
    `影响：${impacted.join('、') || '无'}`,
    `选中：${selected.join('、') || '无'}`,
    `未选中的受影响平台：${omitted.join('、') || '无'}`,
  ]
  if (webImpact) lines.push('共用界面有改动。网页部署独立于客户端发版。')
  if (selected.includes('ios'))
    lines.push(
      `iOS：仅执行未签名检查。${iosNative ? '原生工程需复核归档与商店分发。' : '共用网页由站点更新。'}`,
    )
  appendFileSync(summary, `${lines.join('\n\n')}\n`)
  if (selected.some((os) => os !== 'ios')) {
    const notes = readFileSync(`.github/release-notes/${tag}.md`, 'utf8').trim()
    if (!notes) throw new Error('更新说明为空')
    const release =
      checkDraft(releases, tag, sha) ??
      (await api<Release>('releases', {
        tag_name: tag,
        name: `QyWork ${tag}`,
        target_commitish: sha,
        draft: true,
        prerelease: false,
        make_latest: 'false',
        body: notes,
      }))
    if (!checkDraft([release], tag, sha)) throw new Error('未取得对应的草稿')
    appendFileSync(outputs, `draft=${release.id}\n`)
  }
  for (const os of systems) appendFileSync(outputs, `${os}=${selected.includes(os)}\n`)
}
if (import.meta.main) await stage()
