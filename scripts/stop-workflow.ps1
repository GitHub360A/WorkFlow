param([string]$DataDir = (Join-Path $env:APPDATA 'WorkFlow'), [string]$AppDir = '')
$ErrorActionPreference = 'Stop'
$pidFiles = @((Join-Path $DataDir 'watchdog.pid'))
$lockFile = Join-Path $DataDir '.daemon.lock'
$targets = @()
foreach ($f in $pidFiles) { if (Test-Path -LiteralPath $f) { $targets += [int](Get-Content -LiteralPath $f -Raw).Trim() } }
if (Test-Path -LiteralPath $lockFile) { try { $targets += [int](Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json).pid } catch {} }
foreach ($tp in ($targets | Sort-Object -Unique)) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$tp" -ErrorAction SilentlyContinue
  if (-not $p) { continue }
  $cmd = [string]$p.CommandLine
  $okPath = ($cmd -like '*\scripts\watchdog.js*') -or ($cmd -like '*\scripts\daemon.js*')
  if ($AppDir) { $okPath = $okPath -and ($cmd -like ('*' + $AppDir + '*')) }
  if (-not $okPath) { Write-Host "skip pid=$tp (路径不匹配)"; continue }
  Write-Host "stop pid=$tp $($p.Name)"
  Stop-Process -Id $tp -Force
}
Write-Host 'WorkFlow stopped. Account data was not deleted.'
