/** 子进程只继承编译工具需要的环境。签名进程与 Rust 编译进程单独注入各自的凭据。 */
import { delimiter, dirname } from 'node:path'

export function tools() {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'HOME',
    'USER',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramData',
    'SystemRoot',
    'SystemDrive',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'CARGO_HOME',
    'RUSTUP_HOME',
    'XDG_CACHE_HOME',
    'BUN_INSTALL_CACHE_DIR',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`
  env.CI = 'true'
  return env
}

export function execute(
  cwd: string,
  env: NodeJS.ProcessEnv,
  cmd: string[],
  stage: string,
  silent = false,
) {
  const result = Bun.spawnSync(cmd, {
    cwd,
    env,
    stdin: 'ignore',
    windowsHide: true,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    if (!silent) {
      let message = result.stderr.toString()
      for (const [name, value] of Object.entries(env)) {
        if (value && /^(QYWORK_|TAURI_)/.test(name)) message = message.replaceAll(value, '[已隐藏]')
      }
      console.error(message.slice(-3000))
    }
    throw new Error(`${stage}失败（退出码 ${result.exitCode}）`)
  }
  return result.stdout.toString().trim()
}
