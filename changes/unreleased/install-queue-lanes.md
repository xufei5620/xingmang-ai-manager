## 用户

- 某个工具正在安装时，其他工具可照常打开，也可同时安装；无法同时进行的安装将自动排队，卡片上显示「排队中，前一项安装完成后自动开始」，依次完成。

## 开发

- 安装队列分道（yoyo 2026-12-04 真机：Codex 桌面端下到 79% 时，别的工具「打开」「安装」都在干等）：`InstallationQueue`
  按 `resolveInstallationQueueClaims` 给每个 key 算要占的东西（`tool:<工具>`、`runtime`、`npm`、`setup`、`downloads`，
  exclusive / shared），冲突的才一前一后，不冲突的同时做；排着的不越过排在它前面、跟它冲突的（独占的不会被一串共用的饿着）。
  清理安装残留是后台的，排着时不挡后来的。没登记的 key 跟谁都冲突，跟以前一样排成一条队。
- 仍然一前一后的：同一个工具的装、卸、打开；单独装 Node.js / Git / Python 时所有命令行工具的装、卸、打开；装卸命令行工具之间
  （共用托管 npm 目录、`nodeRuntimeInstall` 标记，Mac / Linux 还可能顺手换代装的 Node.js）；交给 winget、msiexec、各家安装程序的
  运行环境、Codex 桌面端、三个桌面客户端、Antigravity 桌面端之间（Windows Installer 同一时刻只认一个 MSI）。
- `InstallationQueueSnapshot.activeKey` 改成 `activeKeys`（按开始先后）：退出拦截、防睡、托盘释放、重启前确认都看全部正在做的。
- 首页：「打开」等待时那一行只点名真挡着它的任务（`cliLaunchWaitsOn` / `desktopLaunchWaitsOn`，`launch-notice.ts`），
  不再说「正在等待 Codex 桌面端 安装完成」；别的工具正在打开时，没装的工具「安装」按钮不再变灰，只拦「打开」。
- 排队提示（yoyo 2026-12-04 回「排队字改」）：`enqueue` 新增可选的 `waitNotice`，进队时没能马上开始就同步调 `waiting`，
  排过队的轮到时、任务开始前调 `started`。命令行工具、Node.js / Python / Git、Codex 桌面端、三个桌面客户端、Antigravity 的安装
  排队时卡片写「排队中，前一项安装完成后自动开始」（`installation-queue-copy.ts`，进了渲染层可值导入名单），轮到了换回第一步那句。
  Codex 桌面端安装进度、Antigravity 进度各加了 `queued` 阶段，Antigravity 另加 `preparing`。
