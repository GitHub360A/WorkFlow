' WorkFlow 守护链看门入口：由计划任务每 5 分钟唤起，wscript 本身无控制台窗口。
' 1.15.15 起不再调 PowerShell：直接用 WorkFlow 自带 node 运行时跑 wf-keepalive.js（逻辑全在 WorkFlow 内）。
Option Explicit
Dim sh, rc
Set sh = CreateObject("WScript.Shell")
rc = sh.Run("""D:\Program Files\WorkFlow\scripts\runtime\node\node.exe"" ""D:\Program Files\WorkFlow\scripts\wf-keepalive.js""", 0, True)
WScript.Quit rc
