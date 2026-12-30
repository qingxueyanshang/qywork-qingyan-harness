#!/usr/bin/env bun
/**
 * 构建安卓安装包，产物写入 `generated/android/`。
 *
 *   bun run apps/android/scripts/build.ts                 正式包与测试包
 *   bun run apps/android/scripts/build.ts --only lab      只构建测试包（release / lab）
 *   bun run apps/android/scripts/build.ts --distribution  发行构建，须提供正式签名与证书指纹
 *   bun run apps/android/scripts/build.ts --sidecar <目录>  使用已有的服务脚本目录，不重新构建
 *   bun run apps/android/scripts/build.ts --outdir <目录>  独立交付目录，不写入 generated/android
 *
 * 服务脚本由 `scripts/build-sidecar.ts` 从当前仓库构建，与桌面端相同。签名见 README。
 */

import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import {
  abis,
  apkName,
  type BuildIdentity,
  buildIdentity,
  releaseCertificate,
  releaseVersion,
  type Variant,
  variants,
  verifyApk,
} from './apk.ts'
import {
  type Abi,
  bunRuntime,
  ensureToolchain,
  gradle,
  HOME,
  jar,
  keytool,
  PROJECT,
  ROOT,
  run,
  sha256,
} from './toolchain.ts'

const RUNTIME = join(HOME, 'runtime')
const OUTPUT = process.argv.includes('--outdir')
  ? outputDirectory()
  : join(ROOT, 'generated/android')

function outputDirectory(): string {
  const target = argument('--outdir')
  if (!target?.trim() || target.startsWith('--')) throw new Error('请指定独立交付目录')
  return resolve(target)
}

function argument(name: string): string | null {
  const at = process.argv.indexOf(name)
  return at < 0 ? null : (process.argv[at + 1] ?? null)
}

/** 返回含 `index.js` 的服务脚本目录。 */
async function sidecar(): Promise<string> {
  const given = argument('--sidecar')
  if (!given)
    await run([
      process.execPath,
      'run',
      'scripts/build-sidecar.ts',
      '--outdir',
      '.tmp/android/sidecar',
    ])
  const directory = given ? resolve(given) : join(HOME, 'sidecar/sidecar')
  if (!existsSync(join(directory, 'index.js')))
    throw new Error(`服务脚本目录中没有 index.js：${directory}`)
  return directory
}

/** 准备 Gradle 打包的运行时目录：各架构的 Bun，以及服务脚本的压缩包与内容标识。 */
async function prepareRuntime(scripts: string): Promise<void> {
  await rm(RUNTIME, { recursive: true, force: true })
  for (const abi of abis) {
    const libraries = join(RUNTIME, 'jniLibs', abi)
    await mkdir(libraries, { recursive: true })
    // 安装程序只解压名称为 lib*.so 的文件，且应用只能执行该目录中的程序。
    await copyFile(await bunRuntime(abi), join(libraries, 'libbun.so'))
  }
  const assets = join(RUNTIME, 'assets')
  await mkdir(assets, { recursive: true })
  const archive = join(assets, 'sidecar.zip')
  // 固定条目时间，内容相同时标识相同，升级时不重复解压。
  await run([
    jar,
    '--create',
    '--no-manifest',
    '--date=1980-01-01T00:00:02Z',
    '--file',
    archive,
    '-C',
    scripts,
    '.',
  ])
  await Bun.write(join(assets, 'sidecar.id'), await sha256(archive))
}

/** 发行构建及 GitHub Actions 不允许使用本机联调签名。 */
function configuredSigning(distribution: boolean): string | null {
  const given = process.env.QYWORK_ANDROID_SIGNING
  if (!given && !distribution && process.env.GITHUB_ACTIONS !== 'true') return null
  if (!given || !statSync(given).isFile()) {
    throw new Error('请通过 QYWORK_ANDROID_SIGNING 指定签名文件')
  }
  return resolve(given)
}

async function testSigning(): Promise<string> {
  const directory = join(HOME, 'signing')
  const properties = join(directory, 'test.properties')
  if (existsSync(properties)) return properties
  await mkdir(directory, { recursive: true })
  const store = join(directory, 'test.p12')
  const password = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex')
  await run([
    ...[keytool, '-genkeypair', '-keystore', store, '-storetype', 'PKCS12', '-storepass', password],
    ...['-alias', 'test', '-keyalg', 'RSA', '-keysize', '3072', '-validity', '10000'],
    ...['-dname', 'CN=QyWork Android Test'],
  ])
  const lines = [
    `storeFile=${store.replaceAll('\\', '/')}`,
    `storePassword=${password}`,
    'keyAlias=test',
    `keyPassword=${password}`,
  ]
  await Bun.write(properties, `${lines.join('\n')}\n`)
  return properties
}

/** 核对签名、包名、版本与架构后复制到交付目录。 */
async function deliver(
  variant: Variant,
  abi: Abi,
  version: string,
  certificate: string | null,
  identity: BuildIdentity | null,
): Promise<string> {
  const type = variant === 'release' ? 'release' : 'debug'
  const built = join(HOME, 'build/app/outputs/apk', type, `app-${abi}-${type}.apk`)
  await verifyApk(built, variant, abi, version, certificate, identity)
  const target = join(OUTPUT, apkName(version, abi, variant))
  await copyFile(built, target)
  return target
}

async function main(): Promise<void> {
  const distribution = process.argv.includes('--distribution')
  if (distribution && process.argv.length !== 3) throw new Error('发行构建不接受其他参数')
  const only = distribution ? 'release' : argument('--only')
  if (only && !Object.hasOwn(variants, only)) throw new Error(`未知的包类型：${only}`)
  const selected = only ? [only as Variant] : (Object.keys(variants) as Variant[])
  const version = await releaseVersion()
  const certificate = distribution ? releaseCertificate() : null
  const configured = configuredSigning(distribution)
  const identity =
    configured || process.env.QYWORK_BUILD_NUMBER || process.env.QYWORK_UPDATE_CHANNEL
      ? buildIdentity()
      : null
  if (
    identity?.channel === 'preview' &&
    !/^[a-f0-9]{64}$/.test(process.env.QYWORK_PREVIEW_TOKEN ?? '')
  ) {
    throw new Error('QYWORK_PREVIEW_TOKEN 无效')
  }

  await ensureToolchain()
  await prepareRuntime(await sidecar())
  // 增量打包在原文件上改写，被替换的条目留下空洞，安装包体积随之增大。
  await rm(join(HOME, 'build/app/outputs/apk'), { recursive: true, force: true })
  await rm(join(HOME, 'build/app/intermediates/incremental'), { recursive: true, force: true })
  const tasks = selected.flatMap((variant) =>
    variant === 'release'
      ? [':app:lintVitalRelease', ':app:assembleRelease']
      : [':app:testDebugUnitTest', ':app:assembleDebug'],
  )
  if (distribution) tasks.unshift(':app:testDebugUnitTest')
  const properties = configured ?? (await testSigning())
  await run([
    ...[
      gradle,
      '-p',
      PROJECT,
      '--project-cache-dir',
      join(HOME, 'project-cache'),
      '--console=plain',
    ],
    ...(identity
      ? [`-Pqywork.build=${identity.build}`, `-Pqywork.channel=${identity.channel}`]
      : []),
    ...[`-Pqywork.runtime=${RUNTIME}`, `-Pqywork.signing=${properties}`, ...tasks],
  ])

  await mkdir(OUTPUT, { recursive: true })
  for (const variant of selected) {
    for (const abi of abis) {
      const path = await deliver(variant, abi, version, certificate, identity)
      const size = (Bun.file(path).size / 1024 / 1024).toFixed(1)
      process.stdout.write(`${relative(ROOT, path)}  ${size} MiB  sha256 ${await sha256(path)}\n`)
    }
  }
}

await main()
