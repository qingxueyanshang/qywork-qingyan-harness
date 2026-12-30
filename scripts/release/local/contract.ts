/** 原生构建号独立于 VERSION。安装包地址与主入口的分发目录一致。 */
import { createPublicKey } from 'node:crypto'

export type System = 'windows' | 'linux'

export function configuration(env: NodeJS.ProcessEnv, head: string) {
  const channel = env.QYWORK_UPDATE_CHANNEL
  const number = env.QYWORK_BUILD_NUMBER
  const kind = env.QYWORK_UPDATE_KIND
  const notes = env.QYWORK_UPDATE_NOTES
  const commit = env.QYWORK_UPDATE_COMMIT ?? head
  if (channel !== 'preview' && channel !== 'stable') throw new Error('QYWORK_UPDATE_CHANNEL 无效')
  if (!number || !/^[1-9]\d{0,9}$/.test(number) || Number(number) > 2_100_000_000)
    throw new Error('QYWORK_BUILD_NUMBER 无效')
  if (kind !== 'patch' && kind !== 'release') throw new Error('QYWORK_UPDATE_KIND 无效')
  if (!notes?.trim() || Buffer.byteLength(notes) > 16000)
    throw new Error('QYWORK_UPDATE_NOTES 无效')
  if (!/^[0-9a-f]{40}$/.test(commit) || commit !== head)
    throw new Error('QYWORK_UPDATE_COMMIT 与 HEAD 不一致')
  const token = env.QYWORK_PREVIEW_TOKEN
  if (channel === 'preview' && !/^[0-9a-f]{64}$/.test(token ?? ''))
    throw new Error('QYWORK_PREVIEW_TOKEN 无效')
  const web = env.QYWORK_WEB_PUBLIC_KEY ?? ''
  try {
    const der = Buffer.from(web, 'base64')
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (
      der.length !== 91 ||
      der.toString('base64') !== web ||
      key.export({ format: 'jwk' }).crv !== 'P-256'
    )
      throw new Error()
  } catch {
    throw new Error('QYWORK_WEB_PUBLIC_KEY 无效')
  }
  const pub = env.QYWORK_UPDATER_PUBLIC_KEY?.trim()
  const secret = env.TAURI_SIGNING_PRIVATE_KEY?.trim()
  if (!pub || !secret || !/^[a-zA-Z0-9+/]+=*$/.test(secret) || !/^[a-zA-Z0-9+/]+=*$/.test(pub))
    throw new Error('需要 Tauri 更新公钥和签名私钥全文')
  return {
    metadata: { channel, build: Number(number), kind, notes, commit },
    compile: {
      QYWORK_UPDATE_CHANNEL: channel,
      QYWORK_UPDATE_KIND: kind,
      QYWORK_UPDATE_NOTES: notes,
      QYWORK_BUILD_NUMBER: number,
      QYWORK_WEB_PUBLIC_KEY: web,
      QYWORK_UPDATER_PUBLIC_KEY: pub,
      ...(channel === 'preview' ? { QYWORK_PREVIEW_TOKEN: token! } : {}),
    },
    signing: {
      TAURI_SIGNING_PRIVATE_KEY: secret,
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
    },
  }
}

export type Configuration = ReturnType<typeof configuration>

export function packages(system: System, version: string) {
  return system === 'windows'
    ? [
        {
          dir: 'nsis',
          name: `QyWork_${version}_x64-setup.exe`,
          targets: ['windows-x86_64', 'windows-x86_64-nsis'],
        },
      ]
    : [
        {
          dir: 'appimage',
          name: `QyWork_${version}_amd64.AppImage`,
          targets: ['linux-x86_64', 'linux-x86_64-appimage'],
        },
        { dir: 'deb', name: `QyWork_${version}_amd64.deb`, targets: ['linux-x86_64-deb'] },
      ]
}

export function manifest(
  system: System,
  version: string,
  metadata: Configuration['metadata'],
  assets: Record<string, { signature: string; bytes: number; sha256: string }>,
) {
  const root = `https://qywork.io/download/updates/${metadata.channel}/${system}/${metadata.build}`
  const files: Record<string, { bytes: number; sha256: string }> = {}
  const platforms: Record<string, { url: string; signature: string }> = {}
  for (const { name, targets } of packages(system, version)) {
    const asset = assets[name]
    if (!asset?.signature.trim() || !asset.bytes || !/^[0-9a-f]{64}$/.test(asset.sha256))
      throw new Error('安装文件或签名缺失')
    files[name] = { bytes: asset.bytes, sha256: asset.sha256 }
    for (const target of targets)
      platforms[target] = { url: `${root}/${name}`, signature: asset.signature }
  }
  return { ...metadata, version, files, platforms }
}
