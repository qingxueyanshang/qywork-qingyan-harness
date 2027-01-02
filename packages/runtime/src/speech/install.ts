import { existsSync, lstatSync } from 'node:fs'
import { mkdir, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { freemem, totalmem } from 'node:os'
import { join } from 'node:path'
import { whichCurrent } from '@qywork/agent'
import assets from './assets.json'
import {
  installedSpeech,
  processFailure,
  speechEnv,
  speechPaths,
  speechSupported,
  synthesize,
} from './engine.ts'
import setup from './setup.py' with { type: 'text' }

interface Device {
  device: string
  description: string
}

/** CUDA 12.8 需要兼容驱动。显存按实测的两个模型中较高的峰值预留，最终以合成自检为准。 */
async function accelerator(): Promise<Device> {
  if (process.platform === 'darwin') return { device: 'mps', description: 'Apple GPU' }
  const smi = whichCurrent('nvidia-smi')
  if (smi) {
    const proc = Bun.spawn(
      [
        smi,
        '--query-gpu=index,name,memory.total,memory.free,driver_version',
        '--format=csv,noheader,nounits',
      ],
      {
        stdout: 'pipe',
        stderr: 'ignore',
        env: speechEnv(),
        windowsHide: true,
      },
    )
    const rows = await new Response(proc.stdout).text()
    if ((await proc.exited) === 0) {
      for (const row of rows.trim().split(/\r?\n/)) {
        const [index, name, total, free, driver] = row.split(/,\s*/)
        if (
          index &&
          /^\d+$/.test(index) &&
          Number(total) >= 5120 &&
          parseFloat(driver ?? '') >= (process.platform === 'win32' ? 570.65 : 570.26)
        )
          return {
            device: `cuda:${index}`,
            description: `${name} · 可用显存 ${(Number(free) / 1024).toFixed(1)} GiB`,
          }
      }
    }
  }
  return { device: 'cpu', description: 'CPU · 生成较慢' }
}

export async function inspectSpeech(python: string): Promise<Device> {
  if (!speechSupported()) throw new Error('当前系统不支持语音合成')
  const proc = Bun.spawn(
    [
      python,
      '-I',
      '-c',
      'import sys; print(sys.version_info[:2] >= (3,10) and sys.version_info[:2] < (3,14) and sys.maxsize > 2**32)',
    ],
    {
      stdout: 'pipe',
      stderr: 'ignore',
      env: speechEnv(),
      windowsHide: true,
    },
  )
  if ((await new Response(proc.stdout).text()).trim() !== 'True' || (await proc.exited) !== 0)
    throw new Error('语音合成需要 64 位 Python 3.10–3.13')
  const gpu = await accelerator()
  const { root } = speechPaths()
  const disk = await statfs(existsSync(root) ? root : join(root, '..'))
  const free = (disk.bavail * disk.bsize) / 2 ** 30
  const memory = (n: number) => (n / 2 ** 30).toFixed(1)
  const size = Object.values(assets)
    .flatMap((files) => Object.values(files))
    .reduce((s, [n]) => s + Number(n), 0)
  if (free * 2 ** 30 < size && !existsSync(speechPaths().models))
    throw new Error(`模型需要 ${(size / 2 ** 30).toFixed(1)} GiB，磁盘剩余 ${free.toFixed(1)} GiB`)
  return {
    device: gpu.device,
    description: `${gpu.description} · 可用内存 ${memory(freemem())}/${memory(totalmem())} GiB。模型 ${(size / 2 ** 30).toFixed(1)} GiB，另需安装推理库，磁盘剩余 ${free.toFixed(1)} GiB。`,
  }
}

type State = { installing: true; hint: string; progress?: number } | { failed: string }
let state: State | null = null
export const speechInstallState = () => state

async function download(python: string, device: string) {
  const paths = speechPaths()
  await mkdir(paths.root, { recursive: true })
  const proc = Bun.spawn([python, '-I', '-X', 'utf8', '-c', setup], {
    cwd: paths.root,
    env: speechEnv(),
    stdin: Buffer.from(
      JSON.stringify({ assets, python: paths.python, gpu: device.startsWith('cuda') }),
    ),
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  const messages = new Response(proc.stderr).text()
  let pending = ''
  for await (const chunk of proc.stdout) {
    const lines = (pending + Buffer.from(chunk).toString('ascii')).split('\n')
    pending = lines.pop() ?? ''
    const n = Number(lines.at(-1))
    if (Number.isFinite(n)) state = { installing: true, hint: 'Qwen3-TTS', progress: n }
  }
  const status = await proc.exited
  const stderr = await messages
  if (status !== 0) throw new Error(processFailure(stderr, status))
}

/** 在独立解释器中依次验证两套权重，只用合成的音频自检。 */
async function install(python: string) {
  const { device } = await inspectSpeech(python)
  await download(python, device)
  state = { installing: true, hint: '正在验证音色设计和声音克隆' }
  const text = '你好，欢迎收听今天的故事。'
  const ref = await synthesize(device, text, { instruct: '清晰自然的普通话女声。', seed: 58 })
  await synthesize(device, '早上好。', { mode: 'clone', ref_text: text, seed: 58 }, ref)
  const { manifest } = speechPaths()
  await writeFile(`${manifest}.part`, JSON.stringify({ device }))
  await rename(`${manifest}.part`, manifest)
  if (!installedSpeech()) throw new Error('语音合成安装文件不完整')
}

export async function installSpeech(python: string, refresh: () => void) {
  if ((state && 'installing' in state) || installedSpeech()) return
  state = { installing: true, hint: '正在安装独立的推理环境' }
  try {
    await install(python)
    state = null
    refresh()
  } catch (error) {
    state = { failed: error instanceof Error ? error.message : String(error) }
  }
}

/** 只移除运行环境创建的目录，不接收来自界面的路径。 */
export async function uninstallSpeech() {
  const { root, manifest } = speechPaths()
  if ((state && 'installing' in state) || !existsSync(manifest) || !lstatSync(root).isDirectory())
    throw new Error('语音合成当前不可卸载')
  state = { installing: true, hint: '正在卸载' }
  try {
    for (const dir of ['models', 'python'])
      await rm(join(root, dir), { recursive: true, force: true })
    await rm(manifest)
  } finally {
    state = null
  }
}
