/** 覆盖 start.ps1 的 Bun 原生入口解析、wslrelay 端口清理判定与启动失败时保留错误、等待一次按键的行为。 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const windows = process.platform === 'win32'
const system = process.env.SystemRoot ?? 'C:\\Windows'
const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const script = join(import.meta.dir, 'start.ps1')
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const encoded = (source: string) => Buffer.from(source, 'utf16le').toString('base64')
/**
 * 等待 Windows PowerShell 5.1 启动并输出的时间上限。新建的 CI 虚拟机上其首次启动超过 5 秒
 * （2026-09-23 CI 上两条用例均在 5 秒上限处超时），本机热启动约 0.1 秒。
 */
const POWERSHELL_START_MS = 30_000

function pathEnv(path: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
  env.PATH = `${path};${join(system, 'System32')}`
  return env
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + POWERSHELL_START_MS
  while (!check() && Date.now() < deadline) await Bun.sleep(20)
  expect(check()).toBe(true)
}

test.skipIf(!windows)(
  'PATH 只有 npm 的 bun.cmd 时，解析到实际的 bun.exe',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'start npm shim '))
    writeFileSync(join(dir, 'bun.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`)
    try {
      const proc = Bun.spawn(
        [
          powershell,
          '-NoProfile',
          '-EncodedCommand',
          encoded(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${quote(script)}, [ref]$tokens, [ref]$errors)
$function = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Resolve-Bun'}, $true)
Invoke-Expression $function.Extent.Text
Resolve-Bun
`),
        ],
        { env: pathEnv(dir), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      )
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(stderr).toBe('')
      expect(code).toBe(0)
      expect(stdout.trim().toLowerCase()).toBe(process.execPath.toLowerCase())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  POWERSHELL_START_MS,
)

test.skipIf(!windows)(
  '确实缺少 Bun 时保留错误，按回车后以失败码退出',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'start missing bun '))
    const proc = Bun.spawn(
      [powershell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      {
        env: pathEnv(dir),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    let output = ''
    const stdout = (async () => {
      for await (const chunk of proc.stdout) output += new TextDecoder().decode(chunk)
    })()
    const stderr = new Response(proc.stderr).text()
    try {
      await until(() => output.includes('PATH'))
      expect(proc.exitCode).toBeNull()
      proc.stdin.write('\r\n')
      proc.stdin.end()
      expect(await proc.exited).toBe(1)
      await stdout
      expect(await stderr).toBe('')
    } finally {
      proc.kill()
      await proc.exited
      rmSync(dir, { recursive: true, force: true })
    }
  },
  POWERSHELL_START_MS + 10_000,
)

/** 从 start.ps1 提取指定函数的定义文本并执行附带的 PowerShell 脚本。 */
async function runPsFunctions(names: string[], body: string) {
  const list = names.map((n) => quote(n)).join(', ')
  const proc = Bun.spawn(
    [
      powershell,
      '-NoProfile',
      '-EncodedCommand',
      encoded(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${quote(script)}, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$wanted = @(${list})
foreach ($name in $wanted) {
  $fn = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name}, $true)
  if (-not $fn) { throw "未找到函数 $name" }
  Invoke-Expression $fn.Extent.Text
}
${body}
`),
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  )
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, stdout, stderr }
}

test.skipIf(!windows)(
  'wslrelay 占用端口且 WSL 内为 QyWork 开发进程时，结束该 WSL 进程并等待端口释放',
  async () => {
    const res = await runPsFunctions(
      ['Warn', 'Test-WslQyWorkProcess', 'Clear-WslDevPort', 'Clear-DevPort'],
      `
$script:listening = $true
$script:stopped = @()
function Warn($msg) { Write-Output "WARN:$msg" }
function Get-NetTCPConnection {
  param($State, $LocalPort, $ErrorAction)
  if ($script:listening) {
    [pscustomobject]@{ LocalPort = $LocalPort; State = 'Listen'; OwningProcess = 44956 }
  }
}
function Get-Process {
  param($Id, $ErrorAction)
  if ($Id -eq 44956) { [pscustomobject]@{ Id = 44956; ProcessName = 'wslrelay' } }
}
function Get-WslPortOwners([int]$Port) {
  @([pscustomobject]@{
    Distro  = 'Ubuntu'
    Pid     = 576
    Package = '@qywork/web'
    CmdLine = '/mnt/c/Users/Administrator/Desktop/qywork/.tmp/scratch/linux-bun/bun-linux-x64/bun /root/qywork-batch1/apps/web/node_modules/vite/bin/vite.js'
  })
}
function Stop-WslProcess([string]$Distro, [int]$ProcessId) {
  $script:stopped += "$($Distro):$ProcessId"
  $script:listening = $false
}
Clear-DevPort 5180
Write-Output "STOPPED:$($script:stopped -join ',')"
Write-Output "PATH_ONLY:$(Test-WslQyWorkProcess 'bun /root/qywork-batch1/apps/web/node_modules/vite/bin/vite.js' '')"
Write-Output "CLI:$(Test-WslQyWorkProcess 'bun packages/cli/src/index.ts serve --port 7717' 'qywork')"
`,
    )
    expect(res.stderr).toBe('')
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('STOPPED:Ubuntu:576')
    expect(res.stdout).toContain('PATH_ONLY:True')
    expect(res.stdout).toContain('CLI:True')
  },
  POWERSHELL_START_MS,
)

test.skipIf(!windows)(
  'wslrelay 占用端口且 WSL 内非 QyWork 开发进程或未查到进程时，拒绝结束并报告占用者',
  async () => {
    const res = await runPsFunctions(
      ['Warn', 'Test-WslQyWorkProcess', 'Clear-WslDevPort', 'Clear-DevPort'],
      `
$script:stopped = @()
$script:owners = @()
function Warn($msg) { }
function Get-NetTCPConnection {
  param($State, $LocalPort, $ErrorAction)
  [pscustomobject]@{ LocalPort = $LocalPort; State = 'Listen'; OwningProcess = 44956 }
}
function Get-Process {
  param($Id, $ErrorAction)
  if ($Id -eq 44956) { [pscustomobject]@{ Id = 44956; ProcessName = 'wslrelay' } }
}
function Get-WslPortOwners([int]$Port) { $script:owners }
function Stop-WslProcess([string]$Distro, [int]$ProcessId) { $script:stopped += "$($Distro):$ProcessId" }

$script:owners = @([pscustomobject]@{ Distro = 'Ubuntu'; Pid = 901; Package = 'other-app'; CmdLine = 'node /srv/other-app/node_modules/vite/bin/vite.js' })
try { Clear-DevPort 5180; Write-Output 'CASE1:OK' } catch { Write-Output "CASE1:$($_.Exception.Message)" }

$script:owners = @([pscustomobject]@{ Distro = 'Ubuntu'; Pid = 902; Package = 'qywork'; CmdLine = 'python3 -m http.server 5180' })
try { Clear-DevPort 5180; Write-Output 'CASE2:OK' } catch { Write-Output "CASE2:$($_.Exception.Message)" }

$script:owners = @()
try { Clear-DevPort 5180; Write-Output 'CASE3:OK' } catch { Write-Output "CASE3:$($_.Exception.Message)" }

Write-Output "STOPPED_COUNT:$($script:stopped.Count)"
`,
    )
    expect(res.stderr).toBe('')
    expect(res.code).toBe(0)
    expect(res.stdout).toContain(
      'CASE1:端口 5180 被 WSL (Ubuntu) 中的 node /srv/other-app/node_modules/vite/bin/vite.js (pid 901) 占用，判定不是 QyWork 的开发进程',
    )
    expect(res.stdout).toContain(
      'CASE2:端口 5180 被 WSL (Ubuntu) 中的 python3 -m http.server 5180 (pid 902) 占用，判定不是 QyWork 的开发进程',
    )
    expect(res.stdout).toContain(
      'CASE3:端口 5180 被 wslrelay (pid 44956) 占用，未能查到对应的 WSL 进程',
    )
    expect(res.stdout).toContain('STOPPED_COUNT:0')
  },
  POWERSHELL_START_MS,
)
