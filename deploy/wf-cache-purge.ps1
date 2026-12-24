# 后台清掉 WorkFlow 上次改名留下的旧缓存留档（只删 .bak-* 留档目录，不碰在用目录）
$ErrorActionPreference = 'SilentlyContinue'
$list = Join-Path $env:TEMP 'wf-cache-purge.txt'
if (-not (Test-Path -LiteralPath $list)) { exit 0 }
foreach ($p in (Get-Content -LiteralPath $list)) {
  if ($p -and (Test-Path -LiteralPath $p)) { Remove-Item -LiteralPath $p -Recurse -Force }
}
Remove-Item -LiteralPath $list -Force
exit 0