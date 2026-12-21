@echo off
rem WorkFlow 便携版入口（本地兼容验证包）
setlocal
chcp 65001 >nul 2>&1
echo WorkFlow launcher starting...
if not exist "%~dp0scripts\launcher.cmd" (
  echo ERROR: scripts\launcher.cmd was not found.
  pause
  exit /b 1
)
call "%~dp0scripts\launcher.cmd" %*
exit /b %ERRORLEVEL%

