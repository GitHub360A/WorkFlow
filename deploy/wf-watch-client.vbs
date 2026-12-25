' WorkFlow 客户端启动监听入口：随登录常驻，wscript 无控制台窗口。
' 1.15.16 起由 WorkFlow 自带 node 运行时跑 wf-watch-client.js（不经过 cmd / PowerShell）。
' 注意：这里第三个参数是 False（不等），监听进程要长期驻留，任务本身应立刻结束。
Option Explicit
Dim sh, rc
Set sh = CreateObject("WScript.Shell")
rc = sh.Run("""D:\Program Files\WorkFlow\scripts\runtime\node\node.exe"" ""D:\Program Files\WorkFlow\scripts\wf-watch-client.js""", 0, False)
WScript.Quit rc
