# deploy/ —— 部署侧资产（不进便携包）

这里存 `D:\Program Files\WorkFlow` 根目录那几个"部署侧文件"的最新真身镜像，方便换机或云端重置后复原。

| 文件 | 作用 |
|---|---|
| `wf-local.cmd` | **唯一真实启动逻辑**：探 9226 → 需要才带 flag 拉 WorkBuddy（已在跑不杀）→ 清缓存 → 起 watchdog |
| `wf-clean-cache.ps1` | 拉起前把 WorkBuddy `session\Cache` 改名留档（只改名不删），`-DryRun` 可干跑 |
| `wf-cache-purge.ps1` | 后台清理历史 `*.bak-*` 缓存留档 |
| `wf-keepalive.ps1` | 守护链自愈看门（计划任务 `WorkFlow-KeepAlive` 每 5 分钟跑；只拉 WorkFlow 自己的 watchdog+daemon，绝不碰 WorkBuddy/DBFlow/豆包） |
| `启动WorkFlow.vbs` / `启动WorkBuddy.vbs` / `启动WorkFlow.cmd` | 静默启动壳（中文名文件只做转发，避免 VBS 中文路径编码坑） |
| `重启WorkBuddy.cmd` | **唯一会真关 WorkBuddy 的入口**（温和 taskkill → 9 秒 → /F → 带调试端口重拉） |

要点：

- 构建脚本 `compat\83-build-*.ps1` 只从 `repo-src\scripts` 取包内文件，**不会**扫描本目录，所以这里的文件不会污染便携包。
- 程序目录里的同名文件是运行时真身；本目录改完后要手动 `Copy-Item` 到 `D:\Program Files\WorkFlow`，再核对 `VERSION.txt` 与启动行为。
- `wf-keepalive.ps1` 必须存成 **UTF-8 with BOM**，否则 Windows PowerShell 5.1 按 ANSI 读中文会解析报错（计划任务返回码 1）。
- 历史版本（1.15.1/1.15.2 时期的 launcher）留档在 `E:\workbuddy\WorkFlow\版本备份\launchers-*`。