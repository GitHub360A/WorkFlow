@echo off
rem ============================================================
rem  WorkFlow 便携版入口（zip 解压后双击运行）。
rem  与 Setup.exe 安装版使用相同的原生启动器和权限边界。
rem ============================================================
setlocal
chcp 65001 >nul 2>&1
echo WorkFlow launcher starting...
if not exist "%~dp0WorkFlowLauncher.exe" (
  echo ERROR: %~dp0WorkFlowLauncher.exe was not found.
  pause
  exit /b 1
)
"%~dp0WorkFlowLauncher.exe"
exit /b %ERRORLEVEL%
