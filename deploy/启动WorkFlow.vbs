' WorkFlow 入口：保证守护链（必要时补拉客户端），与 WorkBuddy 入口同一套逻辑，幂等、只补缺不杀。
' 1.15.15 起不再经过 .cmd / PowerShell：直接用 WorkFlow 自带 node 运行时跑 wf-launch.js，全程无窗口。
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run """D:\Program Files\WorkFlow\scripts\runtime\node\node.exe"" ""D:\Program Files\WorkFlow\scripts\wf-launch.js"" --entry=workflow", 0, False
