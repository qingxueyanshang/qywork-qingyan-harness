/** 构建与发行共用的 APK 身份检查。发行证书指纹须独立于待验安装包。 */
import { createPublicKey } from 'node:crypto'
import { join } from 'node:path'
import { stableVersion } from '../../../scripts/update/git.ts'
import { ABIS, type Abi, buildTool, java, output, ROOT } from './toolchain.ts'

export const abis = Object.keys(ABIS) as Abi[]
export const variants = { release: 'dev.qywork.android', lab: 'dev.qywork.android.lab' } as const
export type Variant = keyof typeof variants

export function apkName(version: string, abi: Abi, variant: Variant): string {
  return `qywork-${version}-android-${variant === 'lab' ? 'lab-' : ''}${abi}.apk`
}

/** 版本各段须能按 Gradle 的三位分组规则无损编码。 */
export function versionCode(version: string): number {
  if (stableVersion(version) !== version) throw new Error('VERSION 不应包含标签前缀')
  const [major, minor, patch] = version.split('.').map(Number) as [number, number, number]
  const code = major * 1_000_000 + minor * 1_000 + patch
  if (minor >= 1000 || patch >= 1000 || code < 1 || code > 2_100_000_000) {
    throw new Error(`无法编码安卓 versionCode：${version}`)
  }
  return code
}

export async function releaseVersion(): Promise<string> {
  const version = (await Bun.file(join(ROOT, 'VERSION')).text()).trim()
  versionCode(version)
  return version
}

export function releaseCertificate(): string {
  const pin = process.env.QYWORK_ANDROID_CERT_SHA256?.trim().toLowerCase()
  if (!pin || !/^[0-9a-f]{64}$/.test(pin)) {
    throw new Error('请将 QYWORK_ANDROID_CERT_SHA256 设为正式签名证书的 SHA-256 指纹')
  }
  return pin
}

export function checkSigner(report: string, pin: string): void {
  const signers = report.match(/^Signer #\d+ certificate SHA-256 digest: .*$/gm)
  if (
    !/^Number of signers: 1$/m.test(report) ||
    signers?.length !== 1 ||
    signers[0] !== `Signer #1 certificate SHA-256 digest: ${pin}`
  ) {
    throw new Error('APK 必须仅由指定的正式证书签名')
  }
  if (/^Signer #1 certificate DN: .*CN=(QyWork Android Test|Android Debug)(,|$)/im.test(report)) {
    throw new Error('测试签名不能用于发行')
  }
}

export interface BuildIdentity {
  channel: 'stable' | 'preview'
  build: number
  webKey: string
}

export function buildIdentity(): BuildIdentity | null {
  const raw = process.env.QYWORK_BUILD_NUMBER
  const channel = process.env.QYWORK_UPDATE_CHANNEL ?? 'stable'
  if (!raw && channel === 'stable') return null
  if (channel !== 'stable' && channel !== 'preview') throw new Error('QYWORK_UPDATE_CHANNEL 无效')
  if (!raw || !/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 2_100_000_000) {
    throw new Error('QYWORK_BUILD_NUMBER 必须为 1 至 2100000000 的整数')
  }
  const webKey = process.env.QYWORK_WEB_PUBLIC_KEY ?? ''
  const der = Buffer.from(webKey, 'base64')
  if (
    der.length !== 91 ||
    der.toString('base64') !== webKey ||
    createPublicKey({ key: der, format: 'der', type: 'spki' }).asymmetricKeyDetails?.namedCurve !==
      'prime256v1'
  ) {
    throw new Error('QYWORK_WEB_PUBLIC_KEY 必须是 P-256 验签公钥')
  }
  return { channel, build: Number(raw), webKey }
}

export function checkPackage(
  badging: string,
  variant: Variant,
  abi: Abi,
  version: string,
  identity: BuildIdentity | null = null,
): void {
  const pkg = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(badging)
  if (pkg?.[1] !== variants[variant]) throw new Error(`APK 包名应为 ${variants[variant]}`)
  if (pkg[2] !== String(identity?.build ?? versionCode(version)) || pkg[3] !== version) {
    throw new Error(`APK versionCode 或 versionName 与 VERSION 不一致：${version}`)
  }
  const channels = badging.match(/^meta-data: name='dev\.qywork\.android\.UPDATE_CHANNEL' .*$/gm)
  if (
    channels?.length !== 1 ||
    channels[0] !==
      `meta-data: name='dev.qywork.android.UPDATE_CHANNEL' value='${identity?.channel ?? 'stable'}'`
  )
    throw new Error('APK 更新通道不符')
  const keys = badging.match(/^meta-data: name='dev\.qywork\.android\.WEB_PUBLIC_KEY' .*$/gm)
  if (
    keys?.length !== 1 ||
    keys[0] !==
      `meta-data: name='dev.qywork.android.WEB_PUBLIC_KEY' value='${identity?.webKey ?? 'none'}'`
  ) {
    throw new Error('APK 界面验签公钥不符')
  }
  if (!/^minSdkVersion:'28'$/m.test(badging) || !/^targetSdkVersion:'36'$/m.test(badging)) {
    throw new Error('APK 的最低或目标 Android SDK 版本不符')
  }
  const native = badging.match(/^native-code: .*$/gm)
  if (native?.length !== 1 || native[0] !== `native-code: '${abi}'`) {
    throw new Error(`APK 必须仅支持 ${abi}`)
  }
  if (/^application-debuggable$/m.test(badging) !== (variant === 'lab')) {
    throw new Error(`APK 的可调试标记与 ${variant} 不符`)
  }
}

/** 仅本地联调允许不指定证书，仍须验证 APK 签名有效。 */
export async function verifyApk(
  path: string,
  variant: Variant,
  abi: Abi,
  version: string,
  certificate: string | null,
  identity: BuildIdentity | null,
): Promise<void> {
  const signer = await output([
    java,
    '-jar',
    buildTool('lib/apksigner.jar'),
    'verify',
    '--min-sdk-version',
    '28',
    '--verbose',
    '--print-certs',
    path,
  ])
  if (certificate !== null) checkSigner(signer, certificate)
  const aapt = buildTool(process.platform === 'win32' ? 'aapt2.exe' : 'aapt2')
  checkPackage(
    await output([aapt, 'dump', 'badging', '--include-meta-data', path]),
    variant,
    abi,
    version,
    identity,
  )
}
