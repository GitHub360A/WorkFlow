param([int]$MinMB = 512, [int]$MinFiles = 8000, [switch]$DryRun)
# 1.15.3：WorkFlow 拉起 WorkBuddy 之前清客户端可再生缓存。
# 背景：2026-12-24 实测冷启动 10 分钟，root cause 之一是 session\Cache 2.1 GB / 16487 文件
# 让 app-server 的 spawn-to-ready 拖过 60 秒阈值 ×3 次后放弃恢复。
# 铁律：只在客户端没跑时由 wf-local.cmd 调用；只改名留档，绝不删除会话/凭据数据。
$ErrorActionPreference = 'Stop'
$session = Join-Path $env:USERPROFILE '.workbuddy\app\session'
if (-not (Test-Path -LiteralPath $session)) { Write-Host '[cache] 没有 app\session 目录，跳过'; exit 0 }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$renamed = @()
foreach ($name in @('Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache')) {
  $dir = Join-Path $session $name
  if (-not (Test-Path -LiteralPath $dir)) { continue }
  $bytes = 0
  $files = 0
  foreach ($f in (Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue)) { $bytes += $f.Length; $files++ }
  $mb = [math]::Round($bytes / 1MB, 1)
  if ($mb -lt $MinMB -and $files -lt $MinFiles) {
    Write-Host ("[cache] {0}: {1} MB / {2} 文件，未达阈值，跳过" -f $name, $mb, $files)
    continue
  }
  $dest = Join-Path $session ($name + '.bak-' + $stamp)
  if ($DryRun) { Write-Host ("[dry-run] 会改名 {0}（{1} MB / {2} 文件）-> {3}" -f $name, $mb, $files, (Split-Path -Leaf $dest)); $renamed += $name; continue }
  try {
    Move-Item -LiteralPath $dir -Destination $dest -Force
    Write-Host ("[cache] 已改名 {0}（{1} MB / {2} 文件）-> {3}" -f $name, $mb, $files, (Split-Path -Leaf $dest))
    $renamed += $name
  } catch {
    Write-Host ("[cache] 改名失败 {0}: {1}" -f $name, $_.Exception.Message)
  }
}
$stale = @()
foreach ($name in $renamed) {
  $stale += @(Get-ChildItem -LiteralPath $session -Directory -Force | Where-Object { $_.Name -like ($name + '.bak-*') -and $_.Name -ne ($name + '.bak-' + $stamp) })
}
if ($stale.Count -and -not $DryRun) {
  $stale | ForEach-Object { $_.FullName } | Set-Content -LiteralPath (Join-Path $env:TEMP 'wf-cache-purge.txt') -Encoding utf8
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'wf-cache-purge.ps1')) -WindowStyle Hidden
  Write-Host ("[cache] 旧留档 {0} 份已交给后台清理（不拖慢本次启动）" -f $stale.Count)
}
exit 0