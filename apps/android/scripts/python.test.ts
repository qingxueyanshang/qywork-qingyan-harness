/** 仅打包测试服务目录，核对解释器、许可与内容标识。不启动 Gradle，不构建 APK。 */
import { expect, test } from 'bun:test'
import { cp, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packSidecar } from './python.ts'
import { jar, output, sha256 } from './toolchain.ts'

const source = process.env.QYWORK_TEST_WASI
test.skipIf(!source)(
  '安卓服务压缩包带有唯一的解释器与许可，拒绝被改动的已有资源',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'python-archive-'))
    const scripts = join(root, 'scripts')
    const runtime = join(root, 'runtime')
    await Bun.write(join(scripts, 'index.js'), 'export default 42')
    await cp(source!, join(runtime, 'python-wasi'), { recursive: true })
    await packSidecar(scripts, runtime)
    const zip = join(runtime, 'assets', 'sidecar.zip')
    const entries = (await output([jar, '--list', '--file', zip])).trim().split(/\r?\n/)
    for (const file of [
      'index.js',
      'python-wasi/python.wasm',
      'python-wasi/wasi.js',
      'python-wasi/NOTICE',
      'python-wasi/LICENSE-python',
      'python-wasi/LICENSE-shim',
      'python-wasi/LICENSE-wasi',
    ])
      expect(entries.filter((name) => name === file)).toHaveLength(1)
    expect(await Bun.file(join(runtime, 'assets', 'sidecar.id')).text()).toBe(await sha256(zip))
    expect(await Bun.file(join(scripts, 'python-wasi/python.wasm')).exists()).toBe(false)
    await writeFile(join(runtime, 'python-wasi/debug.js'), 'invalid')
    await expect(packSidecar(scripts, runtime)).rejects.toThrow('Python runtime manifest mismatch')
  },
  20000,
)
