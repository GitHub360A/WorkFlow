' WorkFlow keepalive hidden entry: called by Task Scheduler via wscript.exe, no console window at all.
' Logic stays in wf-keepalive.ps1 (WorkFlow itself). This launcher only starts it hidden and waits.
Option Explicit
Dim sh, rc
Set sh = CreateObject("WScript.Shell")
rc = sh.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""D:\Program Files\WorkFlow\wf-keepalive.ps1""", 0, True)
WScript.Quit rc
