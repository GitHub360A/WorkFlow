' WorkBuddy 入口：先保证客户端在跑（带 CDP），再保证 WorkFlow 守护链。
' 1.15.15 起不再经过 .cmd / PowerShell：直接用 WorkFlow 自带 node 运行时跑 wf-launch.js，全程无窗口。
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run """D:\Program Files\WorkFlow\scripts\runtime\node\node.exe"" ""D:\Program Files\WorkFlow\scripts\wf-launch.js"" --entry=workbuddy", 0, False
