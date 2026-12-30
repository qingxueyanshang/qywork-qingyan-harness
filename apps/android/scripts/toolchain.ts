/**
 * 安卓构建与联调使用的工具链：JDK、Gradle、Android SDK 与安卓版 Bun。
 *
 * 全部安装在仓库的 `.tmp/android/`，不修改本机的环境变量与用户目录。下载内容按固定的 SHA-256 核对。
 * 自动安装只覆盖 Windows x64；其他平台须以 `JAVA_HOME`、`ANDROID_HOME` 与 `GRADLE` 指向已安装的工具。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dir, '../../..')
export const PROJECT = join(ROOT, 'apps/android')
/** 工具链、模拟器与中间产物的位置。 */
export const HOME = join(ROOT, '.tmp/android')

const windows = process.platform === 'win32'
const exe = (name: string, suffix = '.exe') => (windows ? `${name}${suffix}` : name)

const JDK = {
  url: 'https://aka.ms/download-jdk/microsoft-jdk-21.0.13.1-windows-x64.zip',
  sha256: '206e1fff36e6651cf3317901f185b66e755b4a4cbac916260b3595444deb5452',
}
const GRADLE = {
  url: 'https://services.gradle.org/distributions/gradle-8.14.3-bin.zip',
  sha256: 'bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531',
}
const COMMAND_LINE_TOOLS = {
  url: 'https://dl.google.com/android/repository/commandlinetools-win-13114758_latest.zip',
  sha256: '98b565cb657b012dae6794cefc0f66ae1efb4690c699b78a614b4a6a3505b003',
}

/** 安卓版 Bun 的版本须与根 `package.json` 的 `packageManager` 一致：脚本由该版本构建并验证。 */
const BUN_VERSION = '1.4.2'
export const ABIS = {
  'arm64-v8a': {
    asset: 'bun-linux-aarch64-android',
    sha256: 'a1c7e2983f1bb65146beb256a4d72449f23042412bc2cf278aa6397ba27e0274',
  },
  // baseline 构建不要求 AVX2，模拟器的虚拟处理器可能不提供。
  x86_64: {
    asset: 'bun-linux-x64-android-baseline',
    sha256: 'fe36d8d4795e0eadc22fb6696d44d168491c2e5b9b7cbb12b8c96b0c0c40a4f9',
  },
} as const
export type Abi = keyof typeof ABIS

const BUILD_PACKAGES = ['platforms;android-36', 'build-tools;36.0.0', 'platform-tools']
export const SYSTEM_IMAGE = 'system-images;android-36;google_apis;x86_64'

const jdk = process.env.JAVA_HOME ?? join(HOME, 'jdk')
export const SDK = process.env.ANDROID_HOME ?? join(HOME, 'sdk')
export const java = join(jdk, 'bin', exe('java'))
export const jar = join(jdk, 'bin', exe('jar'))
export const keytool = join(jdk, 'bin', exe('keytool'))
export const gradle = process.env.GRADLE ?? join(HOME, 'gradle/bin', exe('gradle', '.bat'))
export const adb = join(SDK, 'platform-tools', exe('adb'))
export const emulator = join(SDK, 'emulator', exe('emulator'))
export const buildTool = (name: string) => join(SDK, 'build-tools/36.0.0', name)

/**
 * 子进程环境。adb 使用独立的服务端口：与本机其他工具自带的 adb 版本不同时，两者会互相终止对方的服务。
 */
export const env: Record<string, string | undefined> = {
  ...process.env,
  JAVA_HOME: jdk,
  ANDROID_HOME: SDK,
  ANDROID_SDK_ROOT: SDK,
  ANDROID_USER_HOME: join(HOME, 'user'),
  ANDROID_EMULATOR_HOME: join(HOME, 'user'),
  ANDROID_AVD_HOME: join(HOME, 'avd'),
  ANDROID_ADB_SERVER_PORT: '5041',
  GRADLE_USER_HOME: join(HOME, 'gradle-home'),
}

/** 运行命令并继承输出，非零退出时抛出。 */
export async function run(command: string[], options: { input?: string } = {}): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env,
    stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`命令退出码 ${code}：${command.join(' ')}`)
}

/** 运行命令并返回标准输出，非零退出时抛出。 */
export async function output(command: string[]): Promise<string> {
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [text, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`命令退出码 ${code}：${command.join(' ')}\n${text}${errors}`)
  return text
}

export async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk)
  return hash.digest('hex')
}

async function download(name: string, source: { url: string; sha256: string }): Promise<string> {
  const target = join(HOME, 'dl', name)
  if (existsSync(target) && (await sha256(target)) === source.sha256) return target
  process.stdout.write(`下载 ${source.url}\n`)
  await mkdir(join(HOME, 'dl'), { recursive: true })
  const response = await fetch(source.url)
  if (!response.ok) throw new Error(`下载失败（${response.status}）：${source.url}`)
  const partial = `${target}.partial`
  await Bun.write(partial, response)
  const actual = await sha256(partial)
  if (actual !== source.sha256) {
    await rm(partial)
    throw new Error(`${name} 的 SHA-256 不一致：期望 ${source.sha256}，实得 ${actual}`)
  }
  await rename(partial, target)
  return target
}

/** 解压到 `target`。`unwrap` 时去掉压缩包中唯一的顶层目录。 */
async function unpack(archive: string, target: string, unwrap: boolean): Promise<void> {
  const partial = `${target}.partial`
  await rm(partial, { recursive: true, force: true })
  await mkdir(partial, { recursive: true })
  // Windows 自带的 tar 支持 zip；PATH 中 Git 附带的 GNU tar 不支持，因此使用完整路径。
  await run(
    windows
      ? [
          join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe'),
          '-xf',
          archive,
          '-C',
          partial,
        ]
      : ['unzip', '-q', archive, '-d', partial],
  )
  const [top] = unwrap ? await readdir(partial) : []
  await rename(top ? join(partial, top) : partial, target)
  await rm(partial, { recursive: true, force: true })
}

async function installPackages(packages: string[]): Promise<void> {
  const missing = packages.filter(
    (name) => !existsSync(join(SDK, name.replaceAll(';', '/'), 'source.properties')),
  )
  if (missing.length === 0) return
  const manager = join(SDK, 'cmdline-tools/latest/bin', exe('sdkmanager', '.bat'))
  if (!existsSync(manager)) {
    if (!windows) throw new Error(`未找到 sdkmanager：${manager}`)
    const archive = await download('cmdline-tools.zip', COMMAND_LINE_TOOLS)
    await mkdir(join(SDK, 'cmdline-tools'), { recursive: true })
    await unpack(archive, join(SDK, 'cmdline-tools/latest'), true)
  }
  await run([manager, `--sdk_root=${SDK}`, '--licenses'], { input: 'y\n'.repeat(20) })
  await run([manager, `--sdk_root=${SDK}`, ...missing])
}

/** 安装缺少的部分，已安装的不重复下载。模拟器与系统镜像体积较大，只在需要时安装。 */
export async function ensureToolchain(options: { emulator?: boolean } = {}): Promise<void> {
  // 模拟器不创建该目录，缺少时无限重试创建其中的锁文件，不会启动系统。
  await mkdir(join(HOME, 'user'), { recursive: true })
  if (!existsSync(java)) {
    if (!windows) throw new Error('请以 JAVA_HOME 指向 JDK 21')
    await unpack(await download('jdk.zip', JDK), jdk, true)
  }
  if (!existsSync(gradle))
    await unpack(await download('gradle.zip', GRADLE), join(HOME, 'gradle'), true)
  await installPackages(
    options.emulator ? [...BUILD_PACKAGES, 'emulator', SYSTEM_IMAGE] : BUILD_PACKAGES,
  )
}

/** 取得指定架构的 Bun 可执行文件。 */
export async function bunRuntime(abi: Abi): Promise<string> {
  const { packageManager } = await Bun.file(join(ROOT, 'package.json')).json()
  if (packageManager !== `bun@${BUN_VERSION}`) {
    throw new Error(
      `仓库使用 ${packageManager}，安卓运行时为 ${BUN_VERSION}：更新 toolchain.ts 的版本与哈希`,
    )
  }
  const { asset, sha256: expected } = ABIS[abi]
  const directory = join(HOME, `bun-${BUN_VERSION}`, abi)
  if (!existsSync(join(directory, 'bun'))) {
    const url = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${asset}.zip`
    const archive = await download(`${asset}.zip`, { url, sha256: expected })
    await mkdir(join(HOME, `bun-${BUN_VERSION}`), { recursive: true })
    await unpack(archive, directory, true)
  }
  return join(directory, 'bun')
}
