@echo off
chcp 65001 >nul 2>&1
setlocal EnableExtensions
set "WB=D:\Program Files\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe"
set "WFLOG=E:\workbuddy\WorkFlow\reports\launcher.log"
rem 唯一会真正关闭 WorkBuddy 的入口：只在用户主动点它时才执行。
if "%WF_DRY_RUN%"=="1" (
  echo [restart] DRY-RUN: would graceful-close WorkBuddy then start it with CDP 9226
  exit /b 0
)
echo [restart] graceful close WorkBuddy ...
echo [%date% %time%] explicit restart requested>> "%WFLOG%"
taskkill /IM WorkBuddy-app.exe >nul 2>&1
ping -n 9 127.0.0.1 >nul
tasklist /FI "IMAGENAME eq WorkBuddy-app.exe" /NH 2>nul | findstr /C:"WorkBuddy-app.exe" >nul
if not errorlevel 1 (
  echo [restart] still alive, forcing ...
  taskkill /IM WorkBuddy-app.exe /F >nul 2>&1
  ping -n 4 127.0.0.1 >nul
)
echo [restart] starting WorkBuddy with CDP 9226 via wf-local.cmd ...
call "%~dp0wf-local.cmd"
exit /b %ERRORLEVEL%