' WorkBuddy first: start WorkBuddy with CDP, then bring up WorkFlow (no console window)
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd.exe /c ""D:\Program Files\WorkFlow\start-workbuddy.cmd""", 0, False
