/** 将隔离解释器与服务脚本纳入同一个内容标识。外部传入的服务目录只读。 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { jar, output, run, sha256 } from './toolchain.ts'

export async function packSidecar(scripts: string, runtime: string): Promise<void> {
  const assets = join(runtime, 'assets')
  const archive = join(assets, 'sidecar.zip')
  await mkdir(assets, { recursive: true })
  const bundled = existsSync(join(scripts, 'python-wasi'))
  const python = process.platform === 'win32' ? Bun.which('python') : Bun.which('python3')
  if (!python) throw new Error('安卓构建需要 Python 3 准备隔离解释器')
  await output([python, join(import.meta.dir, 'prepare-python.py'), bundled ? scripts : runtime])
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
    ...(bundled ? [] : ['-C', runtime, 'python-wasi']),
  ])
  await Bun.write(join(assets, 'sidecar.id'), await sha256(archive))
}
