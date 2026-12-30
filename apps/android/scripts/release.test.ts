/** 覆盖安卓发行工作流、构建签名要求、APK 元数据、附件生成与独立复验。 */
import { expect, spyOn, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELEASE_REPO } from '../../../scripts/update/git.ts'
import { buildIdentity, checkPackage, checkSigner, releaseVersion } from './apk.ts'
import { release } from './release.ts'
import * as tools from './toolchain.ts'

const pin = 'ab'.repeat(32)
const official = {
  channel: 'stable' as const,
  build: 100001,
  webKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64'),
}
const report = `Number of signers: 1
Signer #1 certificate DN: CN=Distribution
Signer #1 certificate SHA-256 digest: ${pin}`

function badging(
  version: string,
  abi: string,
  build = official.build,
  channel = 'stable',
  key = official.webKey,
) {
  return `package: name='dev.qywork.android' versionCode='${build}' versionName='${version}'
meta-data: name='dev.qywork.android.UPDATE_CHANNEL' value='${channel}'
meta-data: name='dev.qywork.android.WEB_PUBLIC_KEY' value='${key}'
minSdkVersion:'28'
targetSdkVersion:'36'
native-code: '${abi}'`
}

test('发行构建缺少证书指纹或签名文件时在准备工具链之前失败', () => {
  for (const cert of ['', 'invalid', pin]) {
    const result = Bun.spawnSync(
      [process.execPath, 'run', 'apps/android/scripts/build.ts', '--distribution'],
      {
        cwd: tools.ROOT,
        env: { ...process.env, QYWORK_ANDROID_SIGNING: '', QYWORK_ANDROID_CERT_SHA256: cert },
      },
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain(
      cert === pin ? 'QYWORK_ANDROID_SIGNING' : 'QYWORK_ANDROID_CERT_SHA256',
    )
  }
})

test('仅接受指定证书的单一签名，拒绝调试签名和本机测试签名', () => {
  checkSigner(report.replaceAll('\n', '\r\n'), pin)
  for (const other of [
    report.replace(pin, 'ff'.repeat(32)),
    report.replace('signers: 1', 'signers: 2'),
    `${report}\nSigner #2 certificate SHA-256 digest: ${pin}`,
    report.replace('Distribution', 'QyWork Android Test'),
    report.replace('Distribution', 'Android Debug'),
    report.replace('certificate SHA-256', 'public key SHA-256'),
  ]) {
    expect(() => checkSigner(other, pin)).toThrow()
  }
})

test('产品版本和安装序号分别核对，包名、架构和调试标志须与发行目标一致', () => {
  const info = badging('1.23.4', 'arm64-v8a')
  const check = (text: string) => checkPackage(text, 'release', 'arm64-v8a', '1.23.4', official)
  check(info.replaceAll('\n', '\r\n'))
  for (const other of [
    info.replace('dev.qywork.android', 'dev.qywork.android.lab'),
    info.replace("versionCode='100001'", "versionCode='1023004'"),
    info.replace('1.23.4', '1.23.3'),
    info.replace('arm64-v8a', 'x86_64'),
    info.replace('stable', 'preview'),
    info.replace('UPDATE_CHANNEL', 'INVALID'),
    `${info} 'x86_64'`,
    `${info}\napplication-debuggable`,
  ]) {
    expect(() => check(other)).toThrow()
  }
})

test('发行目录仅含四个文件，复验拒绝清单、摘要、APK 或文件集合变化', async () => {
  const version = await releaseVersion()
  const src = await mkdtemp(join(tmpdir(), 'android-release-'))
  const dir = join(src, 'output')
  const abis = ['arm64-v8a', 'x86_64']
  const names = abis.map((abi) => `qywork-${version}-android-${abi}.apk`)
  const manifest = 'android-latest.json'
  const sums = 'SHA256SUMS-android.txt'
  for (const name of [...names, 'lab.apk']) await writeFile(join(src, name), name)
  // 门禁在无 Android SDK 的平台上运行，只替代两个工具的报告，实际复制、散列和复验文件。
  const output = spyOn(tools, 'output').mockImplementation(async (args) => {
    if (args.includes('verify')) return report
    const abi = abis.find((key) => args.at(-1)?.endsWith(`-${key}.apk`))
    if (!abi || !args.includes('badging')) throw new Error('意外的工具参数')
    return badging(version, abi)
  })
  const previous = [
    'QYWORK_ANDROID_CERT_SHA256',
    'QYWORK_UPDATE_CHANNEL',
    'QYWORK_BUILD_NUMBER',
    'QYWORK_WEB_PUBLIC_KEY',
  ].map((name) => [name, process.env[name]] as const)
  const verify = () => release(['verify', dir])
  try {
    delete process.env.QYWORK_UPDATE_CHANNEL
    delete process.env.QYWORK_BUILD_NUMBER
    expect(buildIdentity).toThrow('QYWORK_BUILD_NUMBER')
    process.env.QYWORK_BUILD_NUMBER = String(official.build)
    process.env.QYWORK_WEB_PUBLIC_KEY = official.webKey
    process.env.QYWORK_ANDROID_CERT_SHA256 = '00'.repeat(32)
    await expect(release(['create', src, dir])).rejects.toThrow('正式证书')
    expect(existsSync(dir)).toBe(false)
    process.env.QYWORK_ANDROID_CERT_SHA256 = pin.toUpperCase()
    await release(['create', src, dir])
    await verify()
    await expect(release(['create', src, dir])).rejects.toThrow('已存在')
    expect((await readdir(dir)).sort()).toEqual([...names, manifest, sums].sort())
    const json = await readFile(join(dir, manifest), 'utf8')
    const file = JSON.parse(json)
    expect(Object.keys(file).sort()).toEqual(['notes', 'packages', 'version', 'versionCode'])
    expect(file.version).toBe(version)
    expect(file.versionCode).toBe(official.build)
    expect(file.notes).toBe(
      (await readFile(join(tools.ROOT, `.github/release-notes/v${version}.md`), 'utf8'))
        .replaceAll('\r\n', '\n')
        .trimEnd(),
    )
    expect(Object.keys(file.packages).sort()).toEqual(abis)
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    for (const [i, name] of names.entries()) {
      expect(file.packages[abis[i]!]).toEqual({
        url: `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${name}`,
        sha256: hash(name),
        bytes: Buffer.byteLength(name),
      })
    }
    const checksums = await readFile(join(dir, sums), 'utf8')
    expect(checksums).toBe(
      [...names.map((name) => `${hash(name)}  ${name}`), `${hash(json)}  ${manifest}`, ''].join(
        '\n',
      ),
    )
    await writeFile(join(dir, 'extra'), 'extra')
    await expect(verify()).rejects.toThrow('仅包含')
    await unlink(join(dir, 'extra'))
    await writeFile(join(dir, sums), checksums.slice(1))
    await expect(verify()).rejects.toThrow(sums)
    await writeFile(join(dir, sums), checksums)
    await writeFile(join(dir, manifest), json.replace('packages', 'apks'))
    await expect(verify()).rejects.toThrow(manifest)
    await writeFile(join(dir, manifest), json)
    await writeFile(join(dir, names[0]!), 'altered')
    await expect(verify()).rejects.toThrow(manifest)
    await unlink(join(dir, names[1]!))
    await expect(verify()).rejects.toThrow('仅包含')
  } finally {
    output.mockRestore()
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('显式构建校验通道和内置公钥，清单绑定版本、构建、说明和提交', async () => {
  const version = await releaseVersion()
  const build = official.build + 1
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64')
  const options = {
    QYWORK_ANDROID_CERT_SHA256: pin,
    QYWORK_BUILD_NUMBER: `${build}`,
    QYWORK_UPDATE_CHANNEL: 'preview',
    QYWORK_WEB_PUBLIC_KEY: key,
    QYWORK_UPDATE_KIND: 'patch',
    QYWORK_UPDATE_COMMIT: 'f'.repeat(40),
    QYWORK_UPDATE_NOTES: '界面更新',
  }
  const previous = Object.keys(options).map((name) => [name, process.env[name]] as const)
  const src = await mkdtemp(join(tmpdir(), 'android-feed-'))
  const abis = ['arm64-v8a', 'x86_64']
  for (const abi of abis) await writeFile(join(src, `qywork-${version}-android-${abi}.apk`), abi)
  const output = spyOn(tools, 'output').mockImplementation(async (args) => {
    if (args.includes('verify')) return report
    const abi = abis.find((k) => args.at(-1)?.endsWith(`-${k}.apk`))
    if (!abi || !args.includes('--include-meta-data')) throw new Error('未读取安装包身份')
    return badging(version, abi, build, 'preview', key)
  })
  try {
    Object.assign(process.env, options)
    const dir = join(src, 'feed')
    const verify = () => release(['verify', dir])
    await release(['create', src, dir])
    await verify()
    const data = JSON.parse(await readFile(join(dir, 'android-latest.json'), 'utf8'))
    expect(data).toEqual({
      version,
      versionCode: build,
      build,
      channel: 'preview',
      kind: 'patch',
      notes: options.QYWORK_UPDATE_NOTES,
      commit: options.QYWORK_UPDATE_COMMIT,
      packages: Object.fromEntries(
        abis.map((abi) => [
          abi,
          {
            url: `https://qywork.io/download/updates/preview/android/${build}/qywork-${version}-android-${abi}.apk`,
            bytes: abi.length,
            sha256: createHash('sha256').update(abi).digest('hex'),
          },
        ]),
      ),
    })
    for (const [field, value] of Object.entries({
      QYWORK_UPDATE_CHANNEL: 'stable',
      QYWORK_BUILD_NUMBER: String(build - 1),
      QYWORK_UPDATE_COMMIT: 'b'.repeat(40),
      QYWORK_UPDATE_NOTES: '不同说明',
      QYWORK_UPDATE_KIND: 'release',
      QYWORK_WEB_PUBLIC_KEY: 'invalid',
    })) {
      process.env[field] = value
      await expect(verify()).rejects.toThrow()
      Object.assign(process.env, options)
    }
    for (const raw of ['0', '-1', '01', '2.5', '2100000001', '']) {
      process.env.QYWORK_BUILD_NUMBER = raw
      expect(buildIdentity).toThrow()
    }
  } finally {
    output.mockRestore()
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('安卓发行仅接受本仓库 master 的登记构建，在同一运行中校验后暂存', async () => {
  const text = await readFile(join(tools.ROOT, '.github/workflows/release-android.yml'), 'utf8')
  type Step = { uses?: string; run?: string; with?: Record<string, unknown>; if?: string }
  const workflow = Bun.YAML.parse(text) as {
    on: unknown
    permissions: unknown
    jobs: { release: { if: string; environment: string; steps: Step[] } }
  }
  const inputs = { build: { required: true, type: 'string' } }
  expect(workflow.on).toMatchObject({ workflow_dispatch: { inputs }, workflow_call: { inputs } })
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(Object.keys(workflow.jobs)).toEqual(['release'])
  const job = workflow.jobs.release
  expect(job.if).toBe(`github.repository == '${RELEASE_REPO}' && github.ref == 'refs/heads/master'`)
  expect(job.environment).toBe('android-release')
  expect(text).not.toMatch(/continue-on-error|gh release|contents: write|GITHUB_TOKEN/)
  const steps = job.steps
  const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))
  expect(checkout?.with).toEqual({ 'persist-credentials': false })
  expect(text).not.toMatch(
    /github\.event\.inputs|workflow_dispatches|gh workflow run|run-id:|repository-dispatch/,
  )
  const gate = steps.findIndex((s) => s.run === 'bun run gate')
  const preflight = steps.findIndex((s) => s.run?.includes('HAS_SIGNING'))
  expect(preflight).toBeGreaterThan(-1)
  expect(preflight).toBeLessThan(gate)
  const [build, create, verify, upload] = steps.slice(-4)
  expect(steps.indexOf(build!)).toBeGreaterThan(gate)
  expect(build!.run).toContain('bun run apps/android/scripts/build.ts --distribution')
  expect(create!.run).toBe(
    'bun run apps/android/scripts/release.ts create generated/android .tmp/android-release',
  )
  expect(verify!.run).toBe('bun run apps/android/scripts/release.ts verify .tmp/android-release')
  expect(steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@'))).toEqual([upload!])
  expect(upload!.uses).toMatch(/^actions\/upload-artifact@[a-f0-9]{40}$/)
  expect(upload!.with).toMatchObject({
    name: 'android-release',
    path: '.tmp/android-release/',
    'if-no-files-found': 'error',
  })
  expect(steps.every((s) => s.if === undefined)).toBe(true)
})
