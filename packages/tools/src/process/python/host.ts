/** 包内 CPython。解释器实例只持有三条管道，停止时回收独立的宿主进程。 */
import { lstat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { collectProcess } from '../collect.ts'
import { spawnGuarded } from '../spawn.ts'
import { interpreter } from './interpreter.ts'

const assets = {
  'python.wasm': 'e5dc5a398b07b54ea8fdb503bf68fb583d533f10ec3f930963e02b9505f7a763',
  'debug.js': 'a91848ee180529e2a60c05dfb9584cad19cd4e1c6f391fdb76a938bcae4c0328',
  'fd.js': '9e82e1fc1bfd3e3573f64349dc42b4b624ed61d24e5c553f2bb4d041444f166c',
  'fs_mem.js': '85dbc9e0ee784d9ff8b55452644e00bf7058e32355aab974f8b71d7d85772324',
  'wasi.js': '168eb977a826f75ab0c39f9322f78cc58dbd5b233019ad1d6a7e940af8a7c4aa',
  'wasi_defs.js': '0db0f42ba330749a7b05095ea1fd0ff63fd2b30e84cead30fe4c28359d15f194',
}

const contents = new Set([
  ...Object.keys(assets),
  'LICENSE-python',
  'LICENSE-shim',
  'LICENSE-wasi',
  'NOTICE',
])
async function verify(dir: string) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('缺少包内 Python 运行目录')
  const names = await readdir(dir)
  if (names.length !== contents.size || names.some((name) => !contents.has(name)))
    throw new Error('包内 Python 校验失败')
  for (const [name, expected] of Object.entries(assets)) {
    const path = join(dir, name)
    if (
      !(await lstat(path)).isFile() ||
      Bun.CryptoHasher.hash('sha256', await Bun.file(path).bytes(), 'hex') !== expected
    )
      throw new Error('包内 Python 校验失败')
  }
}

export const outputLimit = 1024 * 1024
export type Output = (channel: 'stdout' | 'stderr', text: string) => void

/** 目录来自构建产物，不能由模型、项目或网页指定。 */
export async function launchPython(
  dir: string,
  code: string | null,
  signal: AbortSignal,
  output?: Output,
) {
  signal.throwIfAborted()
  if (code !== null && (!code.trim() || code.includes('\0')))
    throw new Error('需要非空 Python 源码')
  const source = new TextEncoder().encode(code ?? '')
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, source.length)
  await verify(dir)
  signal.throwIfAborted()
  const { proc, input } = await spawnGuarded({
    argv: [process.execPath, '--no-install', '--no-addons', '--no-env-file', '-e', interpreter],
    cwd: dir,
    env: {},
    policy: null,
    input: true,
  })
  const stop = new AbortController()
  const totals = { stdout: 0, stderr: 0 }
  let closed = false
  const end = () => {
    if (!closed) {
      closed = true
      input!.end()
    }
  }
  const done = collectProcess(proc, {
    signal: AbortSignal.any([signal, stop.signal]),
    onText(channel, text) {
      if (!text || stop.signal.aborted || signal.aborted) return ''
      if (output) {
        output(channel, text)
        return ''
      }
      totals[channel] += text.length
      if (totals[channel] >= outputLimit) {
        stop.abort()
        return text.slice(0, text.length - (totals[channel] - outputLimit))
      }
      return text
    },
  }).finally(end)
  try {
    signal.throwIfAborted()
    input!.write(length)
    if (source.length) input!.write(source)
  } catch (error) {
    stop.abort()
    await done
    throw error
  }
  return {
    done,
    write(text: string) {
      if (closed || proc.exitCode !== null || signal.aborted || stop.signal.aborted)
        throw new Error('Python 输入已关闭')
      input!.write(new TextEncoder().encode(text))
    },
    end,
    stop() {
      if (proc.exitCode === null) stop.abort()
      end()
      return done
    },
  }
}

/** 探测实际解释器，不以安装包中存在文件作为可用依据。 */
export async function detectMobilePython(remoteClient: boolean, signal: AbortSignal) {
  if (process.platform !== 'android' || remoteClient !== false || !process.env.QYWORK_HOST_SOCKET)
    return null
  try {
    return await openPackagedPython(join(dirname(Bun.main), 'python-wasi'), signal)
  } catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function openPackagedPython(dir: string, signal: AbortSignal) {
  await probePython(dir, signal)
  signal.throwIfAborted()
  const pending = new Set<Promise<unknown>>()
  function launch(code: string | null, abort: AbortSignal, output?: Output) {
    const session = launchPython(dir, code, AbortSignal.any([signal, abort]), output)
    const drained = session
      .then((s) => s.done)
      .catch(() => {})
      .finally(() => pending.delete(drained))
    pending.add(drained)
    return session
  }
  return {
    async idle() {
      await Promise.all(pending)
    },
    async run(code: string, stdin: string, abort: AbortSignal) {
      const session = await launch(code, abort)
      try {
        if (stdin) session.write(stdin)
        session.end()
        return await session.done
      } finally {
        await session.stop()
      }
    },
    terminal: (abort: AbortSignal, output: Output) => launch(null, abort, output),
  }
}

export type MobilePython = Awaited<ReturnType<typeof openPackagedPython>>

export async function probePython(dir: string, signal: AbortSignal) {
  const probe = await launchPython(
    dir,
    `import os,sys
assert sys.platform=='wasi' and not os.environ and not hasattr(os,'fork')
try: open('/proc/self/status','rb')
except OSError: pass
else: raise RuntimeError('文件隔离失败')
print('isolated',6*7)`,
    AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  )
  probe.end()
  const result = await probe.done
  if (result.exitCode !== 0 || result.stdout.trim() !== 'isolated 42')
    throw new Error('包内 Python 隔离自检失败')
}
