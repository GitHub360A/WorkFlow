param([string]$Old = (Join-Path $env:APPDATA 'WorkDaddy'), [string]$New = (Join-Path $env:APPDATA 'WorkFlow'))
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Old)) { exit 0 }
if (Test-Path -LiteralPath (Join-Path $New 'migration.json')) { exit 0 }
New-Item -ItemType Directory -Force -Path $New | Out-Null
$skipDir = @('client-tmp', 'logs', 'cache', 'node_modules')
$skipFile = @('daemon.log', 'daemon.log.1', 'daemon.log.2', 'daemon.log.3', 'launcher.log', 'watchdog.log')
$items = @()
$files = Get-ChildItem -LiteralPath $Old -Recurse -File | Where-Object {
  $rel = $_.FullName.Substring($Old.Length + 1)
  $seg = $rel.Split('\')
  $bad = $false
  foreach ($s in $seg) { if ($skipDir -contains $s) { $bad = $true } }
  if ($bad) { return $false }
  if ($skipFile -contains $_.Name) { return $false }
  if ($_.Name -like '*.tmp') { return $false }
  if ($_.Length -gt 64MB) { return $false }
  return $true
}
foreach ($f in $files) {
  $rel = $f.FullName.Substring($Old.Length + 1)
  $target = Join-Path $New $rel
  $dir = Split-Path -Parent $target
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (-not (Test-Path -LiteralPath $target)) { Copy-Item -LiteralPath $f.FullName -Destination $target }
  $items += $rel
}
$rec = [ordered]@{
  migratedAt = (Get-Date).ToString('s')
  from = $Old
  to = $New
  mode = 'copy-only'
  note = '旧目录 %APPDATA%\WorkDaddy 保持原样留档，本版只读新目录 %APPDATA%\WorkFlow；确认无误后可手动删除旧目录。'
  fileCount = $items.Count
  files = $items
}
$rec | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $New 'migration.json') -Encoding utf8
Write-Host ("[WorkFlow] 已从旧目录迁移 $($items.Count) 个文件到 $New（旧目录保留原样）")
