/** 覆盖版本来源、跨平台变更、分批发布、同版附件续传和正式公开前的校验。 */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELEASE_REPO } from '../update/git.ts'
import { androidFiles, missingFiles } from './attach.ts'
import { affected, normalize, plan, systems } from './plan.ts'
import { publication } from './review.ts'
import { baselines, checkDraft, type Release, registeredBuilds } from './stage.ts'

const sha = 'a'.repeat(40)
const android = [
  'qywork-1.2.3-android-arm64-v8a.apk',
  'qywork-1.2.3-android-x86_64.apk',
  'SHA256SUMS-android.txt',
  'android-latest.json',
]
const desktop = [
  'latest.json',
  'QyWork_1.2.3_amd64.AppImage',
  'QyWork_1.2.3_amd64.AppImage.sig',
  'QyWork_1.2.3_amd64.deb',
  'QyWork_1.2.3_amd64.deb.sig',
  'QyWork_1.2.3_x64-setup.exe',
  'QyWork_1.2.3_x64-setup.exe.sig',
  'SHA256SUMS-windows-x86_64.txt',
  'SHA256SUMS-linux-x86_64.txt',
  'WINDOWS-SIGNATURES.json',
]
function fixture(names: string[], draft = true): Release {
  return {
    id: 7,
    tag_name: 'v1.2.3',
    draft,
    prerelease: false,
    target_commitish: sha,
    assets: names.map((name) => ({
      name,
      state: 'uploaded',
      size: 1,
      digest: `sha256:${'c'.repeat(64)}`,
    })),
  }
}
const bases = Object.fromEntries(systems.map((os) => [os, 'v1.2.3']))

test('共用界面覆盖手机与桌面，网页仅报告影响；单系统原生改动互相独立', () => {
  expect(plan('auto', bases, () => ['apps/web/src/components/Composer.tsx'])).toEqual({
    selected: [...systems],
    impacted: [...systems],
    omitted: [],
    iosNative: false,
    webImpact: true,
  })
  expect(
    plan('auto', bases, () => ['apps/android/app/src/main/AndroidManifest.xml']).webImpact,
  ).toBe(false)
  expect(affected('packages/agent/src/loop.ts')).toEqual(['windows', 'linux', 'macos', 'android'])
  expect(affected('apps/desktop/native/computer-host/src/linux/bus.rs')).toEqual(['linux'])
  expect(affected('apps/desktop/native/computer-host/src/geometry.rs')).toEqual([
    'windows',
    'linux',
    'macos',
  ])
  expect(
    plan('auto', bases, () => ['apps/android/app/src/main/AndroidManifest.xml']).selected,
  ).toEqual(['android'])
  expect(plan('auto', bases, () => ['apps/ios/Controller/FileTransfers.swift'])).toMatchObject({
    selected: ['ios'],
    iosNative: true,
  })
  expect(plan('desktop', bases, () => ['apps/web/src/App.tsx']).omitted).toEqual(['android', 'ios'])
  expect(plan('all', bases, () => []).selected).toEqual([...systems])
  expect(() => plan('mobile', bases, () => [])).toThrow()
})

test('根版本同步不引起全平台重发，同文件实际依赖变化仍参与比较', () => {
  for (const [path, contents] of [
    ['package.json', '  "version": "1.2.3",'],
    ['bun.lock', '      "version": "1.2.3",'],
    ['Cargo.lock', 'name = "qywork"\nversion = "1.2.3"'],
    ['Cargo.toml', 'version = "1.2.3"'],
  ] as const) {
    expect(normalize(path, contents)).toBe(normalize(path, contents.replace('1.2.3', '1.2.4')))
    expect(normalize(path, contents)).not.toBe(normalize(path, `${contents}\nextra = 1`))
  }
  expect(
    plan('auto', bases, () => [
      'VERSION',
      'README.md',
      'scripts/config-samples/1.2.4.json',
      '.github/release-notes/v1.2.4.md',
      'apps/web/src/App.test.tsx',
    ]).selected,
  ).toEqual([])
})

test('桌面先发布、安卓缺版与 Mac 延迟：只比较各端已交付的正式附件，不使用统一 Latest 代替', () => {
  const prior = fixture(android, false)
  prior.tag_name = 'v1.2.2'
  prior.assets.forEach((a) => {
    a.name = a.name.replace('1.2.3', '1.2.2')
  })
  const entries = [
    prior,
    fixture(desktop, false),
    fixture(android),
    { ...fixture(android, false), prerelease: true },
    fixture(android.slice(1), false),
  ]
  const bySystem = baselines(entries, '1.2.4')
  expect(bySystem).toEqual({ windows: 'v1.2.3', linux: 'v1.2.3', android: 'v1.2.2' })
  expect(
    plan('auto', { ...bases, ...bySystem }, (base) =>
      base === 'v1.2.2' ? ['apps/web/src/App.tsx'] : [],
    ).selected,
  ).toEqual(['android'])
  expect(() => baselines(entries, '1.2.3')).toThrow()
  expect(() => checkDraft([fixture(android)], 'v1.2.3', 'b'.repeat(40))).toThrow()
  expect(() => checkDraft([prior], prior.tag_name, sha)).toThrow()
})

test('公开接口只接受核验过的平台组合，安卓单独公开不占用桌面 Latest', () => {
  const publish = (r: Release, os: string[]) => publication(r, '1.2.3', sha, os)
  expect(publish(fixture(android), ['android']).make_latest).toBe('false')
  expect(publish(fixture(desktop), ['windows', 'linux']).make_latest).toBe('true')
  expect(
    publish(fixture([...desktop, ...android]), ['windows', 'linux', 'android']).make_latest,
  ).toBe('true')
  expect(() => publish(fixture([...desktop, ...android]), ['android'])).toThrow()
  expect(() => publish(fixture(android.slice(1)), ['android'])).toThrow()
  expect(() => publish(fixture([...android, 'lab.apk']), ['android'])).toThrow()
  expect(() => publish(fixture(android, false), ['android'])).toThrow()
  const partial = fixture(android)
  partial.assets[0]!.state = 'starter'
  expect(() => publish(partial, ['android'])).toThrow()
})

test('接收安卓附件时复核内容和发布来源；相同附件不覆盖，清单最后上传', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'))
  try {
    const hash = (s: string) => createHash('sha256').update(s).digest('hex')
    const packages = Object.fromEntries(
      ['arm64-v8a', 'x86_64'].map((abi, i) => {
        const name = android[i]!
        writeFileSync(join(dir, name), abi)
        return [
          abi,
          {
            sha256: hash(abi),
            bytes: abi.length,
            url: `https://github.com/${RELEASE_REPO}/releases/download/v1.2.3/${name}`,
          },
        ]
      }),
    )
    const json = JSON.stringify({ version: '1.2.3', versionCode: 1002003, notes: 'test', packages })
    writeFileSync(join(dir, android[3]!), json)
    writeFileSync(
      join(dir, android[2]!),
      ['arm64-v8a', 'x86_64', json]
        .map((s, i) => `${hash(s)}  ${android[i === 2 ? 3 : i]}\n`)
        .join(''),
    )
    const files = androidFiles('1.2.3', dir),
      r = fixture(desktop)
    expect(missingFiles(r, r.tag_name, sha, files).map((f) => f.name)).toEqual(android)
    const first = files[0]!
    r.assets.push({
      name: first.name,
      digest: `sha256:${first.sha256}`,
      size: first.size,
      state: 'uploaded',
    })
    expect(missingFiles(r, r.tag_name, sha, files)).toEqual(files.slice(1))
    expect(() => missingFiles(r, r.tag_name, 'wrong', files)).toThrow()
    r.assets.at(-1)!.size++
    expect(() => missingFiles(r, r.tag_name, sha, files)).toThrow()
    writeFileSync(first.path, 'mismatch')
    expect(() => androidFiles('1.2.3', dir)).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('发行草稿只传递对应提交和所选平台的安装序号，iOS 未签名验证不占号', () => {
  const input = JSON.stringify({ commit: sha, windows: 100019, android: 100007 })
  expect(registeredBuilds(input, sha, ['android', 'windows', 'ios'])).toEqual([
    'android_build=100007',
    'windows_build=100019',
  ])
  expect(registeredBuilds('', sha, ['ios'])).toEqual([])
  expect(() => registeredBuilds(input, 'b'.repeat(40), ['android'])).toThrow()
  for (const linux of [undefined, '4035.1.2', -1, 1.1, 2100000001])
    expect(() => registeredBuilds(JSON.stringify({ commit: sha, linux }), sha, ['linux'])).toThrow()
})

test('同一提交并行调度；安卓附件依赖验签，苹果验证不继承发行凭据', () => {
  const workflow = (name: string) =>
    Bun.YAML.parse(
      readFileSync(join(import.meta.dir, '../../.github/workflows', name), 'utf8'),
    ) as {
      on: Record<string, unknown>
      jobs: Record<
        string,
        { needs?: string | string[]; uses?: string; secrets?: string; steps?: { run?: string }[] }
      >
    }
  const parent = workflow('product-release.yml')
  expect(Object.keys(parent.on)).toEqual(['workflow_dispatch'])
  expect(Object.keys(parent.jobs).sort()).toEqual(['plan', 'attach', ...systems].sort())
  for (const os of systems) {
    const job = parent.jobs[os]!
    expect(job.needs).toBe('plan')
    const child = os === 'ios' ? 'ios.yml' : `release-${os}.yml`
    expect(job.uses).toBe(`./.github/workflows/${child}`)
    const config = workflow(child)
    expect(Object.keys(config.on)).toContain('workflow_call')
    if (os !== 'ios') {
      expect(job).toMatchObject({ with: { build: `\${{ needs.plan.outputs.${os}_build }}` } })
      expect(config.on.workflow_call).toMatchObject({
        inputs: { build: { required: true, type: 'string' } },
      })
    }
  }
  expect(parent.jobs.ios!.secrets).toBeUndefined()
  expect(parent.jobs.attach!.needs).toEqual(['plan', 'android'])
  const steps = parent.jobs.attach!.steps!
  expect(steps.at(-2)?.run).toContain('release.ts verify')
  expect(steps.at(-1)?.run).toContain('release/attach.ts')
})
