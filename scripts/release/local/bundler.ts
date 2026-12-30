/** Tauri 打包工具不在 Bun 和 Cargo 锁文件内。缺少固定缓存时停止，禁止打包期间获取浮动版本。 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { System } from './contract.ts'

const checksums = {
  windows: {
    'NSIS/makensis.exe': 'f497e92deb9f179f7b8f7553fcb3bd04f511bb2949e5e4a2aee80a10f7b20431',
    'NSIS/Bin/makensis.exe': '42850802704ecb11163f7e0329d35ee54bd288953200d4966e226d572848cfc5',
    'NSIS/Plugins/x86-unicode/additional/nsis_tauri_utils.dll':
      '5ba143b5db4a87d32d6e7802e033330aae56cbceabe0d1e3ba41948385ad4709',
  },
  linux: {
    'AppRun-x86_64': 'f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f',
    'linuxdeploy-x86_64.AppImage':
      '20eebde3c18ae2e44279bd624fc72482503aece216d5d77f10932235342f71c1',
    'linuxdeploy-plugin-appimage.AppImage':
      '0441769ab38009504d2678c38cd7e526955388dd30a215b4a20afaa5471652f2',
    'linuxdeploy-plugin-gtk.sh': '7804c9eef13e59bf2783aad9882ef9db8f3f3f9e8d631874b1d348d550a3693f',
    'linuxdeploy-plugin-gstreamer.sh':
      'c107b49d84edbffc6ab226ed1007e0626a4f7aa2c3a36b7782bef62351d49e94',
    'runtime-x86_64': '617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46',
  },
}

export function bundler(system: System): NodeJS.ProcessEnv {
  const cache = join(
    system === 'windows'
      ? process.env.LOCALAPPDATA!
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'tauri',
  )
  for (const [name, digest] of Object.entries(checksums[system])) {
    const path = join(cache, name)
    if (
      !existsSync(path) ||
      createHash('sha256').update(readFileSync(path)).digest('hex') !== digest
    )
      throw new Error(`请准备与校验值一致的打包工具：${path}`)
  }
  if (system === 'windows') return {}
  for (const file of ['/usr/bin/patchelf', '/usr/bin/xdg-open'])
    if (!existsSync(file)) throw new Error(`缺少 ${file}`)
  // 未指定本地 runtime 时，AppImage 插件即使已缓存也会在每次打包时下载运行时。
  return { PATCHELF: '/usr/bin/patchelf', LDAI_RUNTIME_FILE: join(cache, 'runtime-x86_64') }
}
