param([switch]$DryRun, [switch]$SnapshotOnly)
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

# 现场快照：守护链掉的时候，把「能证明谁动的手」的东西抓下来存证。
# watchdog 被强杀时不会留任何日志，但 watchdog.heartbeat 会停在死亡那一刻；再叠加系统事件与进程快照。
function Snapshot {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $out = Join-Path 'E:\workbuddy\WorkFlow\reports' ("keepalive-incident-" + $stamp + ".json")
  $snap = [ordered]@{ at = (Get-Date).ToString('o') }
  # 1) 心跳：最后存活时刻 + 当时的 daemon pid
  $hb = Join-Path $DataDir 'watchdog.heartbeat'
  if (Test-Path -LiteralPath $hb) {
    try {
      $hbRaw = Get-Content -LiteralPath $hb -Raw -ErrorAction Stop
      $snap.heartbeat = ($hbRaw | ConvertFrom-Json)
      $snap.heartbeatAgeS = [math]::Round(((Get-Date) - [datetime]$snap.heartbeat.at).TotalSeconds)
    } catch { $snap.heartbeatRaw = $hbRaw }
  } else { $snap.heartbeat = $null }
  # 2) watchdog.log 最后 3 行（正常退出/信号会写这里）。手工按 UTF-8 取尾部，
  #    避免 PS 5.1 的 Get-Content 默认按 ANSI 读中文日志、也避免 -Tail 带出 provider 属性。
  $wl = Join-Path $DataDir 'watchdog.log'
  if (Test-Path -LiteralPath $wl) {
    try {
      $lines = [IO.File]::ReadAllLines($wl, (New-Object Text.UTF8Encoding($false)))
      $tailCount = [Math]::Min(3, $lines.Length)
      $snap.watchdogLogTail = @($lines[($lines.Length - $tailCount)..($lines.Length - 1)])
    } catch { $snap.watchdogLogTail = @() }
  }
  # 3) 当时的进程快照（只读，不杀）；StartTime 统一转成字符串，别把 /Date()/ 与 PS 属性写进去
  $snap.processes = @(Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -match 'node|WorkBuddy|Doubao|dbflow' } |
    ForEach-Object {
      [ordered]@{ name = $_.ProcessName; pid = $_.Id; startedAt = $(try { $_.StartTime.ToString('s') } catch { '' }) }
    })
  # 4) 系统事件：最近 60 分钟的 Error/Warning（掉链最常见的元凶是电源/更新/驱动）
  try {
    $snap.systemEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = (Get-Date).AddMinutes(-60); Level = 1, 2, 3 } -MaxEvents 20 -ErrorAction Stop |
      ForEach-Object {
        [ordered]@{ at = $_.TimeCreated.ToString('s'); id = $_.Id; level = $_.LevelDisplayName; provider = $_.ProviderName; message = ($_.Message -replace "`r`n", ' ').Substring(0, [Math]::Min(180, ($_.Message -replace "`r`n", ' ').Length)) }
      })
  } catch { $snap.systemEvents = @() }
  # 5) 机器已运行多久（排除「刚开机/刚唤醒」）
  $snap.osUptimeS = [int](((Get-Date) - (Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).LastBootUpTime).TotalSeconds)
  try {
    ($snap | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $out -Encoding utf8
    L ("现场已存证：" + $out)
  } catch { L ("存证失败：" + $_.Exception.Message) }
  return $out
}

# 单飞锁：同一时刻只跑一份
try {
  $fs = [IO.File]::Open($Lock, 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
  L '另一个 keepalive 正在跑，跳过'
  exit 0
}
try {
  if ($SnapshotOnly) {
    # 只做存证、不判断不拉起：用来验证存证逻辑本身（不影响运行中的守护链）
    $out = Snapshot
    Write-Host ("快照: " + $out)
    $fs.Close(); $fs.Dispose()
    exit 0
  }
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
      # 先存证再拉起：现场信息一旦被新进程覆盖就查不出来了
      try { Snapshot | Out-Null } catch { L ("存证异常：" + $_.Exception.Message) }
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
