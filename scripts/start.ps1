<#
.SYNOPSIS
  QyWork 一键启动。

.DESCRIPTION
  两种模式：

    desktop（默认）  Tauri 原生窗口。dev.ts 从源码启动 qy sidecar；前后端源码变化
                     共用同一个空闲替换判定，不会在 run 运行中更新为两个版本。
    web              浏览器。与桌面模式共用 dev.ts 的进程、代码替换与更新管理，
                     输出带令牌的地址并自动打开浏览器。

  两种模式都会先结束 5180 与 7717 上残留的开发进程。原因：上一次未完全
  退出的 vite 仍占用 5180 时，新的 vite 顺延到 5181，而 Tauri 的 devUrl
  仍指向 5180，报错显示无法连接 dev server，误导排查方向。

.EXAMPLE
  .\scripts\start.ps1
  .\scripts\start.ps1 -Mode web
  .\scripts\start.ps1 -SkipInstall
#>
[CmdletBinding()]
param(
  [ValidateSet('desktop', 'web')]
  [string]$Mode = 'desktop',

  # 跳过依赖检查（node_modules 已安装且需要快速启动时使用）
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
trap {
  Write-Host ("启动失败：" + $_.Exception.Message) -ForegroundColor Red
  Read-Host '按回车键关闭' | Out-Null
  exit 1
}
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Say($msg) { Write-Host "  $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "  $msg" -ForegroundColor Yellow }

# --- 端口清理 -----------------------------------------------------------------
# 只清理开发进程（node / bun / vite / qy / qywork-dev），以及 WSL 中经 wslrelay 转发的
# QyWork 开发进程。端口被其他进程占用时停止并报告给用户：由脚本推测并结束进程，比端口冲突本身危险得多。

# 按 WSL 进程的命令行与工作目录包名，判定其是否为 QyWork 的开发进程。
function Test-WslQyWorkProcess([string]$CmdLine, [string]$PkgName) {
  if (-not $CmdLine) { return $false }
  if ($PkgName -in @('@qywork/web', 'qywork') -and $CmdLine -match '(^|[/\s])(vite(\.js)?|packages/cli/src/index\.ts|qy(\s|$))') {
    return $true
  }
  return $CmdLine -match 'qywork[^/\s]*/(apps/web/node_modules/vite|packages/cli/src/index\.ts)'
}

# 查询运行中的 WSL 发行版内监听指定端口的进程，不唤醒已停止的发行版。
function Get-WslPortOwners([int]$Port) {
  $ErrorActionPreference = 'Continue'
  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { return @() }
  $prevUtf8 = $env:WSL_UTF8
  $env:WSL_UTF8 = '1'
  try {
    $rawDistros = & wsl.exe -l --running -q 2>$null
    if ($LASTEXITCODE -ne 0) { return @() }
  } finally {
    if ($null -eq $prevUtf8) { Remove-Item Env:WSL_UTF8 -ErrorAction SilentlyContinue }
    else { $env:WSL_UTF8 = $prevUtf8 }
  }
  $distros = @($rawDistros | ForEach-Object { ($_ -replace '[\x00\uFEFF]', '').Trim() } | Where-Object { $_ })
  # 经 base64 传入探测脚本，避免 Windows PowerShell 5.1 向原生可执行文件传递引号时丢失转义，以及脚本自身的 CRLF 换行。
  $probe = @(
    'for p in $(ss -tlnp "sport = :$1" 2>/dev/null | grep -oE ''pid=[0-9]+'' | cut -d= -f2 | sort -u); do'
    '  cmd=$(tr ''\0'' '' '' < "/proc/$p/cmdline" 2>/dev/null | sed ''s/ *$//'')'
    '  [ -n "$cmd" ] || continue'
    '  cwd=$(readlink -f "/proc/$p/cwd" 2>/dev/null)'
    '  pkg=""'
    '  if [ -n "$cwd" ] && [ -f "$cwd/package.json" ]; then'
    '    pkg=$(sed -n ''s/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'' "$cwd/package.json" | head -n 1)'
    '  fi'
    '  printf ''%s\t%s\t%s\n'' "$p" "$pkg" "$cmd"'
    'done'
  ) -join "`n"
  $encodedProbe = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($probe))
  $owners = @()
  foreach ($distro in $distros) {
    $lines = & wsl.exe -d $distro -u root -- sh -c "echo $encodedProbe | base64 -d | sh -s -- $Port" 2>$null
    if ($LASTEXITCODE -ne 0) { continue }
    foreach ($line in @($lines)) {
      $text = ([string]$line).Trim()
      if (-not $text) { continue }
      $parts = $text -split "`t", 3
      if ($parts.Count -lt 3 -or $parts[0] -notmatch '^\d+$') { continue }
      $owners += [pscustomobject]@{
        Distro  = $distro
        Pid     = [int]$parts[0]
        Package = $parts[1]
        CmdLine = $parts[2]
      }
    }
  }
  return $owners
}

# 结束 WSL 中的指定进程：先发送 SIGTERM，最多等待 2 秒未退出再发送 SIGKILL。
function Stop-WslProcess([string]$Distro, [int]$ProcessId) {
  $ErrorActionPreference = 'Continue'
  $stop = @(
    'kill "$1" 2>/dev/null || true'
    'i=0'
    'while [ $i -lt 10 ] && kill -0 "$1" 2>/dev/null; do'
    '  sleep 0.2 2>/dev/null || sleep 1'
    '  i=$((i+1))'
    'done'
    'kill -0 "$1" 2>/dev/null && kill -9 "$1" 2>/dev/null || true'
  ) -join "`n"
  $encodedStop = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($stop))
  & wsl.exe -d $Distro -u root -- sh -c "echo $encodedStop | base64 -d | sh -s -- $ProcessId" 2>$null | Out-Null
}

# 端口被 wslrelay 占用时只结束 WSL 内的 QyWork 开发进程，不直接结束 wslrelay。
function Clear-WslDevPort([int]$Port, [int]$RelayPid) {
  $owners = @(Get-WslPortOwners $Port)
  if (-not $owners.Count) {
    throw "端口 $Port 被 wslrelay (pid $RelayPid) 占用，未能查到对应的 WSL 进程，脚本不结束该进程。请自行确认后处理。"
  }
  $foreign = @($owners | Where-Object { -not (Test-WslQyWorkProcess $_.CmdLine $_.Package) })
  if ($foreign.Count) {
    $desc = ($foreign | ForEach-Object { "WSL ($($_.Distro)) 中的 $($_.CmdLine) (pid $($_.Pid))" }) -join '；'
    throw "端口 $Port 被 $desc 占用，判定不是 QyWork 的开发进程，脚本不结束该进程。请自行确认后处理。"
  }
  foreach ($o in $owners) {
    Warn "端口 $Port 被 WSL ($($o.Distro)) 中的 QyWork 开发进程 (pid $($o.Pid)) 占用，正在结束该进程"
    Stop-WslProcess $o.Distro $o.Pid
  }
  $deadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $deadline) {
    if (-not @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue).Count) {
      return
    }
    Start-Sleep -Milliseconds 200
  }
  throw "已结束 WSL 中的 QyWork 开发进程，但端口 $Port 仍被 wslrelay (pid $RelayPid) 占用，请稍后重试。"
}

function Clear-DevPort([int]$Port) {
  $conns = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  $killed = $false
  $clearedWsl = $false
  foreach ($c in $conns) {
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    $name = if ($proc) { $proc.ProcessName } else { '<已退出>' }
    if ($proc -and $proc.ProcessName -eq 'wslrelay') {
      if (-not $clearedWsl) {
        Clear-WslDevPort $Port $c.OwningProcess
        $clearedWsl = $true
      }
      continue
    }
    if ($proc -and $proc.ProcessName -notin @('node', 'bun', 'vite', 'qy', 'qywork-dev')) {
      throw "端口 $Port 被 $name (pid $($c.OwningProcess)) 占用，判定不是 QyWork 的开发进程，脚本不结束该进程。请自行确认后处理。"
    }
    Warn "端口 $Port 被 $name (pid $($c.OwningProcess)) 占用，正在结束该进程"
    try { Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop } catch { }
    $killed = $true
  }
  if ($killed) { Start-Sleep -Milliseconds 500 }
}

# 上一次未完全退出的桌面外壳。
#
# 它不占用 5180，也不占用固定端口（sidecar 使用 --port 0），因此端口清理无法发现它。
# 但它持有 `.tmp\cargo-target\debug\qy.exe` 的文件句柄：tauri-build 需要把新的 sidecar
# 复制到该位置，复制失败后整个 dev 构建以 exit 101 退出，报错只有一句
# 「拒绝访问」，无法判断与上一个仍在运行的窗口有关。已实测复现。
#
# 只清理本仓库 target 目录下的两个可执行文件，路径不匹配的同名进程一律不处理：
# 安装版的 sidecar 同样名为 qy.exe。
function Clear-StaleShell {
  $root = (Resolve-Path $PSScriptRoot\..).Path
  foreach ($p in @(Get-Process qywork-dev, qy -ErrorAction SilentlyContinue)) {
    $path = try { $p.Path } catch { $null }
    if ($path -and $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
      Warn "上一次的 $($p.ProcessName) (pid $($p.Id)) 仍在运行，占用 .tmp\cargo-target\debug 中的文件，正在结束该进程"
      try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { }
    }
  }
}

# --- 前置检查 -----------------------------------------------------------------
# npm 的 bun.cmd 只用于定位真实可执行文件，不能作为常驻父进程，否则 Ctrl-C 会等待批处理确认。
function Resolve-Bun {
  $cands = @(
    Get-Command bun -All -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandType -eq 'Application' } |
      Select-Object -ExpandProperty Source
  )
  $hit = $cands | Where-Object { $_ -like '*.exe' } | Select-Object -First 1
  if (-not $hit) { $hit = $cands | Where-Object { $_ -like '*.cmd' -or $_ -like '*.bat' } | Select-Object -First 1 }
  if (-not $hit) { return $null }
  $executable = & $hit --print 'process.execPath'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw '无法定位 Bun 可执行文件'
  }
  return $executable
}

$bunExe = Resolve-Bun
if (-not $bunExe) {
  throw "PATH 上未找到 bun。请安装：https://bun.sh （或 ``irm bun.sh/install.ps1 | iex``）"
}

if (-not $SkipInstall -and -not (Test-Path (Join-Path $root 'node_modules'))) {
  Say '首次运行，正在安装依赖（bun install）…'
  & $bunExe install
  if ($LASTEXITCODE -ne 0) { throw 'bun install 失败' }
}

if (-not (Test-Path (Join-Path $root 'node_modules\.bin'))) {
  Warn 'node_modules 可能不完整，建议手动运行一次 bun install'
}

$configFile = if ($env:QYWORK_HOME) {
  Join-Path $env:QYWORK_HOME 'config.json'
} else {
  Join-Path $env:USERPROFILE '.qywork\config.json'
}
if (-not (Test-Path $configFile)) {
  Warn "尚无配置文件 $configFile"
  Warn '请先运行：bun run packages/cli/src/index.ts init'
}

# --- 启动 ---------------------------------------------------------------------
if ($Mode -eq 'desktop' -and -not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw '桌面端需要 Rust；浏览器模式可使用 start.bat web。'
}
Clear-DevPort 5180
Clear-DevPort 7717
if ($Mode -eq 'desktop') { Clear-StaleShell }
Say "以 $Mode 模式启动；关闭终端会结束本实例。"
$devArgs = @((Join-Path $PSScriptRoot 'dev.ts'))
if ($Mode -eq 'web') { $devArgs += '--web' }
& $bunExe @devArgs
if ($LASTEXITCODE -ne 0) { throw "进程退出，退出码 $LASTEXITCODE" }
exit $LASTEXITCODE
