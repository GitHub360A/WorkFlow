' WorkFlow silent launcher: WorkBuddy (with CDP) + WorkFlow watchdog, no console window
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd.exe /c ""D:\Program Files\WorkFlow\wf-local.cmd""", 0, False
