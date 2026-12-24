@echo off
chcp 65001 >nul 2>&1
setlocal EnableExtensions
set "WB=D:\Program Files\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe"
set "DATADIR=E:\workbuddy\WorkFlow\reports\data-1.14.13"
set "WFLOG=E:\workbuddy\WorkFlow\reports\launcher.log"
set "LOCKDIR=%TEMP%\wf-launch.lock"

rem ---- 0. 清掉 10 分钟以上的陈旧锁 ----
powershell -NoProfile -Command "$d='%LOCKDIR%'; if(Test-Path -LiteralPath $d){ if(((Get-Date)-(Get-Item -LiteralPath $d).LastWriteTime).TotalMinutes -gt 10){ Remove-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue } }" >nul 2>&1

rem ---- 1. 单飞锁：同一时刻只允许一条启动链 ----
md "%LOCKDIR%" 2>nul
if errorlevel 1 (
  echo [wf] another WorkFlow launcher is running, skip this one
  echo [%date% %time%] skip: launch lock busy>> "%WFLOG%"
  exit /b 0
)

rem ---- 2. 只判断，不杀进程 ----
set "CDP=1"
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port 9226 -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}"
if errorlevel 1 (set "CDP=1") else (set "CDP=0")
if "%WF_FORCE_NOCDP%"=="1" set "CDP=1"

set "WBRUN=1"
tasklist /FI "IMAGENAME eq WorkBuddy-app.exe" /NH 2>nul | findstr /C:"WorkBuddy-app.exe" >nul
if errorlevel 1 (set "WBRUN=1") else (set "WBRUN=0")

if "%CDP%"=="0" (
  echo [wf] CDP 9226 ready - WorkBuddy untouched
  echo [%date% %time%] cdp ready, no action on WorkBuddy>> "%WFLOG%"
) else (
  if "%WBRUN%"=="0" (
    echo [wf] WorkBuddy is running WITHOUT debug port - keeping it alive, NO kill
    echo [wf] if you really want a restart, run 重启WorkBuddy.cmd yourself
    echo [%date% %time%] wb running without cdp: kept alive, no kill>> "%WFLOG%"
  ) else (
    echo [wf] WorkBuddy not running - starting it with CDP 9226
    echo [%date% %time%] wb not running: start with cdp>> "%WFLOG%"
    if "%WF_DRY_RUN%"=="1" (
      echo [wf] DRY-RUN: would start WorkBuddy with --remote-debugging-port=9226
    ) else (
      rem ---- 1.15.3：拉起前清客户端可再生缓存（只改名留档，不删数据；此刻客户端没跑）----
      echo [%date% %time%] clean wb cache before start>> "%WFLOG%"
      powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0wf-clean-cache.ps1" >> "%WFLOG%" 2>&1
      start "" "%WB%" --remote-debugging-port=9226 --user-data-dir=C:\Users\admin\.workbuddy\app
      ping -n 26 127.0.0.1 >nul
    )
  )
)

rem ---- 3. 只清自己的陈旧 daemon 锁 ----
powershell -NoProfile -Command "if(-not (Test-NetConnection 127.0.0.1 -Port 17900 -WarningAction SilentlyContinue).TcpTestSucceeded){Remove-Item -LiteralPath '%DATADIR%\.daemon.lock' -Force -ErrorAction SilentlyContinue}" >nul 2>&1

set WFSWITCH_PROFILE=workbuddy-cn
set WFSWITCH_DATA_DIR=%DATADIR%
set WFSWITCH_PORT=17900
set WFSWITCH_CDP_PORT=9226
set WFSWITCH_WORKBUDDY_BIN=%WB%
set WFSWITCH_APP_DIR=D:\Program Files\WorkFlow
set "WBAUTH=%USERPROFILE%\.workbuddy\auth\workbuddy-desktop.info"
if exist "%WBAUTH%" (set "WFSWITCH_AUTH_FILE=%WBAUTH%") else (set "WFSWITCH_AUTH_FILE=%DATADIR%\auth-copy\workbuddy-desktop.info")

rd /s /q "%LOCKDIR%" 2>nul

if "%WF_DRY_RUN%"=="1" (
  echo [wf] DRY-RUN: would start watchdog daemon, nothing launched
) else (
  echo [wf] starting WorkFlow daemon
  echo [%date% %time%] start watchdog>> "%WFLOG%"
  cd /d "D:\Program Files\WorkFlow"
  "D:\Program Files\WorkFlow\scripts\runtime\node\node.exe" "D:\Program Files\WorkFlow\scripts\watchdog.js"
)
exit /b 0