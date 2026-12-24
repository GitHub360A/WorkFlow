param([switch]$DryRun)
# WorkFlow 守护链守护（外置看门狗）：定时检查 17900 / 47932，掉了就只把 WorkFlow 自己的 watchdog+daemon 拉回来。
# 铁律：全程不碰 WorkBuddy（不启动、不重启、不杀），也不动 DBFlow/豆包。
# 存在理由：2026-12-24 13:57 守护链在无退出日志的情况下整体消失，16 分钟无人拉起，面板弹条堆屏。
$ErrorActionPreference = 'Continue'
$App = 'D:\Program Files\WorkFlow'
$DataDir = 'E:\workbuddy\WorkFlow\reports\data-1.14.13'
$Log = 'E:\workbuddy\WorkFlow\reports\keepalive.log'
$State = 'E:\workbuddy\WorkFlow\reports\keepalive-state.json'
$Lock = Join-Path $env:TEMP 'wf-keepalive.lock'

function L($m) {
  $t = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'
  try { Add-Content -LiteralPath $Log -Value "[$t] $m" -Encoding utf8 } catch {}
}
function PortOpen([int]$p) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $ar = $c.BeginConnect('127.0.0.1', $p, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne(700)
    if ($ok) { $c.EndConnect($ar) }
    $c.Close()
    return [bool]$ok
  } catch { return $false }
}

# 单飞锁：同一时刻只跑一份
try {
  $fs = [IO.File]::Open($Lock, 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
  L '另一个 keepalive 正在跑，跳过'
  exit 0
}
try {
  $api = PortOpen 17900
  $wd = PortOpen 47932
  $action = 'none'
  if ($api -and $wd) {
    L "健康：17900/47932 均在监听，无动作"
  } else {
    L ("异常：17900={0} 47932={1} → 只拉起 WorkFlow 守护链（不碰 WorkBuddy）" -f $api, $wd)
    if ($DryRun) {
      $action = 'dry-run'
    } else {
      if (-not $api) {
        if (Test-Path -LiteralPath (Join-Path $DataDir '.daemon.lock')) {
          Remove-Item -LiteralPath (Join-Path $DataDir '.daemon.lock') -Force -ErrorAction SilentlyContinue
          L '已清掉陈旧的 .daemon.lock'
        }
      }
      # 用与 wf-local.cmd 完全一致的 profile 环境，只起 watchdog，由它去起 daemon
      $env:WFSWITCH_PROFILE = 'workbuddy-cn'
      $env:WFSWITCH_DATA_DIR = $DataDir
      $env:WFSWITCH_PORT = '17900'
      $env:WFSWITCH_CDP_PORT = '9226'
      $env:WFSWITCH_WORKBUDDY_BIN = 'D:\Program Files\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe'
      $env:WFSWITCH_APP_DIR = $App
      $auth = Join-Path $env:USERPROFILE '.workbuddy\auth\workbuddy-desktop.info'
      if (Test-Path -LiteralPath $auth) { $env:WFSWITCH_AUTH_FILE = $auth } else { $env:WFSWITCH_AUTH_FILE = (Join-Path $DataDir 'auth-copy\workbuddy-desktop.info') }
      $node = Join-Path $App 'scripts\runtime\node\node.exe'
      $wjs = Join-Path $App 'scripts\watchdog.js'
      if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $wjs)) {
        L '拉起失败：node.exe 或 watchdog.js 不存在（程序目录被动过？）'
        $action = 'missing-binary'
      } else {
        # 关键两点：①WMI Create 由 WmiPrvSE 服务起进程，不继承调用者的环境变量，所以 env 必须写进命令行；
        #          ②不继承工作目录，watchdog 依赖 cwd，所以用 cmd 显式 cd。
        $launchLog = 'E:\workbuddy\WorkFlow\reports\keepalive-launch.log'
        $auth = Join-Path $env:USERPROFILE '.workbuddy\auth\workbuddy-desktop.info'
        $authVal = if (Test-Path -LiteralPath $auth) { $auth } else { Join-Path $DataDir 'auth-copy\workbuddy-desktop.info' }
        $cmd = 'cmd /c cd /d "' + $App + '"' +
          ' && set "WFSWITCH_PROFILE=workbuddy-cn"' +
          ' && set "WFSWITCH_DATA_DIR=' + $DataDir + '"' +
          ' && set "WFSWITCH_PORT=17900"' +
          ' && set "WFSWITCH_CDP_PORT=9226"' +
          ' && set "WFSWITCH_WORKBUDDY_BIN=D:\Program Files\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe"' +
          ' && set "WFSWITCH_APP_DIR=' + $App + '"' +
          ' && set "WFSWITCH_AUTH_FILE=' + $authVal + '"' +
          ' && "' + $node + '" "' + $wjs + '" >> "' + $launchLog + '" 2>&1'
        try {
          $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } -ErrorAction Stop
          L ("已拉起 watchdog pid=" + $r.ProcessId + " return=" + $r.ReturnValue)
          $action = 'relaunch'
        } catch {
          L ("拉起失败：" + $_.Exception.Message)
          $action = 'relaunch-failed'
        }
        $deadline = (Get-Date).AddSeconds(45)
        $api2 = $false
        while ((Get-Date) -lt $deadline) {
          Start-Sleep -Seconds 3
          $api2 = PortOpen 17900
          if ($api2) { break }
        }
        L ("拉起后复查：17900=" + $api2)
        if ($api2) { $action = 'relaunch-ok' } elseif ($action -eq 'relaunch') { $action = 'relaunch-slow' }
      }
    }
  }
  $obj = [ordered]@{ at = (Get-Date).ToString('o'); api17900 = $api; watchdog47932 = $wd; action = $action }
  try { ($obj | ConvertTo-Json -Compress) | Set-Content -LiteralPath $State -Encoding utf8 } catch {}
} finally {
  $fs.Close(); $fs.Dispose()
}
exit 0
