import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { globalScopeRoot } from '@qywork/agent'
import { MediaError } from '@qywork/ai'
import { scrubbedEnv } from '@qywork/tools'
import assets from './assets.json'
import worker from './synthesize.py' with { type: 'text' }

export const speechSupported = () =>
  (process.arch === 'x64' && ['win32', 'linux'].includes(process.platform)) ||
  (process.arch === 'arm64' && process.platform === 'darwin')

export function speechPaths() {
  const root = join(globalScopeRoot(), 'speech')
  return {
    root,
    python: join(
      root,
      'python',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3',
    ),
    manifest: join(root, 'installed.json'),
    models: join(root, 'models'),
  }
}

/** 只在两种模式均通过合成自检后发布。设备安装信息不写入账号配置。 */
export function installedSpeech(): string | null {
  if (!speechSupported()) return null
  const { python, manifest, models } = speechPaths()
  if (!existsSync(manifest) || !existsSync(python)) return null
  try {
    const { device } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (typeof device !== 'string' || !/^(cpu|cuda:\d+|mps)$/.test(device)) return null
    for (const variant of ['VoiceDesign', 'Base'] as const) {
      for (const [name, [size]] of Object.entries({ ...assets[variant], ...assets.shared })) {
        if (statSync(join(models, variant, name)).size !== size) return null
      }
    }
    return device
  } catch {
    return null
  }
}

/** 不向推理进程传 API 凭据、用户输入路径或当前项目的 Python 搜索路径。 */
export function speechEnv() {
  const names = new Set([
    'PATH',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'PATHEXT',
    'COMSPEC',
    'PROGRAMFILES',
    'PROGRAMDATA',
    'CUDA_VISIBLE_DEVICES',
  ])
  return Object.fromEntries(
    Object.entries(scrubbedEnv({})).filter(([key]) => names.has(key.toUpperCase())),
  )
}

export function processFailure(details: string, status: number) {
  return details.trim().split(/\r?\n/).at(-1)?.slice(0, 450) || `语音合成进程退出，状态码 ${status}`
}

export async function synthesize(
  device: string,
  text: string,
  params: Record<string, unknown>,
  reference?: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted()
  const { root, python, models } = speechPaths()
  const header = JSON.stringify({ device, models, text, params })
  const proc = Bun.spawn([python, '-I', '-X', 'utf8', '-c', worker], {
    cwd: root,
    env: speechEnv(),
    stdin: Buffer.concat([Buffer.from(`${header}\n`), reference ?? new Uint8Array()]),
    stdout: 'pipe',
    stderr: 'pipe',
    ...(signal ? { signal } : {}),
    windowsHide: true,
  })
  const [status, bytes, error] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ])
  signal?.throwIfAborted()
  if (status !== 0) throw new MediaError(processFailure(error, status))
  const wav = Buffer.from(bytes)
  if (
    wav.length <= 44 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE' ||
    wav.readUInt32LE(4) + 8 !== wav.length
  )
    throw new MediaError('未取得完整的 WAV 音频')
  return wav
}
