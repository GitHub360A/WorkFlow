@echo off
rem 只停本包的 WorkFlow 生命周期（按 pid 文件 + 命令行路径校验）
setlocal
chcp 65001 >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-workflow.ps1" -DataDir "%APPDATA%\WorkFlow" -AppDir "%~dp0"
exit /b %ERRORLEVEL%
