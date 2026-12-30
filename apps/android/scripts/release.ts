#!/usr/bin/env bun
/**
 * 安卓发行附件。create 仅取 VERSION 对应的两个 APK；verify 在独立目录中复验全部文件。
 * 两条命令均需预设 QYWORK_ANDROID_CERT_SHA256，不读取私钥，也不写入 GitHub Release。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { RELEASE_REPO } from '../../../scripts/update/git.ts'
import {
  abis,
  apkName,
  buildIdentity,
  releaseCertificate,
  releaseVersion,
  verifyApk,
} from './apk.ts'
import { ROOT, sha256 } from './toolchain.ts'

const manifest = 'android-latest.json'
const sums = 'SHA256SUMS-android.txt'

async function attachments(directory: string, version: string, certificate: string) {
  const tag = `v${version}`
  const identity = buildIdentity()
  const scoped = process.env.QYWORK_UPDATE_CHANNEL !== undefined
  const notes = scoped
    ? process.env.QYWORK_UPDATE_NOTES
    : await readFile(join(ROOT, '.github/release-notes', `${tag}.md`), 'utf8')
  if (!notes?.trim()) throw new Error(`${tag} 的更新说明为空`)
  const kind = process.env.QYWORK_UPDATE_KIND
  const commit = process.env.QYWORK_UPDATE_COMMIT
  if (scoped) {
    if (kind !== 'patch' && kind !== 'release') throw new Error('QYWORK_UPDATE_KIND 无效')
    if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('QYWORK_UPDATE_COMMIT 无效')
    if (Buffer.byteLength(notes) > 16_000) throw new Error('更新说明过长')
  }
  const base = scoped
    ? `https://qywork.io/download/updates/${identity.channel}/android/${identity.build}`
    : `https://github.com/${RELEASE_REPO}/releases/download/${tag}`
  const packages: Record<string, { url: string; sha256: string; bytes: number }> = {}
  const hashes: string[] = []
  for (const abi of abis) {
    const name = apkName(version, abi, 'release')
    const path = join(directory, name)
    await verifyApk(path, 'release', abi, version, certificate, identity)
    const digest = await sha256(path)
    packages[abi] = {
      url: `${base}/${name}`,
      sha256: digest,
      bytes: (await lstat(path)).size,
    }
    hashes.push(`${digest}  ${name}`)
  }
  const data = {
    version,
    versionCode: identity.build,
    ...(scoped ? { channel: identity.channel, build: identity.build, kind, commit } : {}),
    notes: scoped ? notes : notes.replaceAll('\r\n', '\n').trimEnd(),
    packages,
  }
  const json = `${JSON.stringify(data, null, 2)}\n`
  hashes.push(`${createHash('sha256').update(json).digest('hex')}  ${manifest}`)
  return { [manifest]: json, [sums]: `${hashes.join('\n')}\n` }
}

/** 仅在两份签名及清单均通过检查后才交付目录，不与旧产物合并。 */
async function create(source: string, target: string, version: string, certificate: string) {
  if (existsSync(target)) throw new Error(`发行目录已存在：${target}`)
  await mkdir(dirname(target), { recursive: true })
  const stage = await mkdtemp(`${target}-`)
  try {
    for (const abi of abis) {
      const name = apkName(version, abi, 'release')
      const path = join(source, name)
      if (!(await lstat(path)).isFile()) throw new Error(`不是普通文件：${path}`)
      await copyFile(path, join(stage, name))
    }
    const files = await attachments(stage, version, certificate)
    for (const [name, content] of Object.entries(files)) await writeFile(join(stage, name), content)
    await rename(stage, target)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

/** 从已验签 APK 和仓库重算清单，不信任待验包提供的路径、地址或摘要。 */
async function verify(directory: string, version: string, certificate: string) {
  const expected = new Set([manifest, sums, ...abis.map((abi) => apkName(version, abi, 'release'))])
  const entries = await readdir(directory, { withFileTypes: true })
  if (
    entries.length !== expected.size ||
    entries.some((e) => !e.isFile() || !expected.has(e.name))
  ) {
    throw new Error('发行目录必须仅包含两个指定架构的 APK、更新清单和校验和文件')
  }
  const files = await attachments(directory, version, certificate)
  for (const [name, content] of Object.entries(files)) {
    const bytes = await readFile(join(directory, name))
    if (!bytes.equals(Buffer.from(content))) throw new Error(`${name} 与本版发行附件不符`)
  }
}

export async function release(args: string[]): Promise<void> {
  const [command, first, second, ...rest] = args
  const version = await releaseVersion()
  const certificate = releaseCertificate()
  if (command === 'create' && first && second && !rest.length) {
    await create(resolve(first), resolve(second), version, certificate)
  } else if (command === 'verify' && first && second === undefined) {
    await verify(resolve(first), version, certificate)
  } else {
    throw new Error('用法：release.ts create <APK 目录> <发行目录> 或 release.ts verify <发行目录>')
  }
  process.stdout.write(`Android v${version}：${command} 成功\n`)
}

if (import.meta.main) await release(process.argv.slice(2))
