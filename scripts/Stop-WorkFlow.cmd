@echo off
rem Stop only this extracted package's verified WorkFlow lifecycle.
setlocal
if not exist "%~dp0WorkFlowLauncher.exe" (
  echo ERROR: WorkFlowLauncher.exe was not found beside this script.
  pause
  exit /b 1
)
"%~dp0WorkFlowLauncher.exe" --stop-lifecycle --app-dir "%~dp0"
if errorlevel 1 (
  echo ERROR: Could not stop this package's WorkFlow lifecycle. Close WorkBuddy and retry.
  pause
  exit /b 1
)
echo WorkFlow stopped. Account data was not deleted.
