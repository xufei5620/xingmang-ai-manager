## 用户

- 电脑中设置的代理未运行、且已安装 Codex 桌面端时，打开星芒将提示清除这条旧设置；左下角状态与「检查」页显示的待处理项数保持一致。

## 开发

- 检查页把失效的代理（`PROXY_ENVIRONMENT`，warn）列在「需要处理」、页头写「1 项需要处理」，状态栏、侧栏角标、开机环境检查的提示却只数
  fail + error，都写「环境正常」；「启动时检查环境」又默认关（2026-12-04 yoyo 真机）。
- 计数对齐：`StartupDiagnosticsCounts` 多一个可选的 `problem`（`diagnostic-group.ts` 的 `diagnosticsCountsOf` 照 `groupDiagnostics` 数），
  `diagnosticsIssueCount` 有它就按它数，「另有 N 项建议关注」只数「可选」那一组；检查页和开机检查都按它交给状态栏。
- 开机提醒（yoyo 12-04 在决定卡上选「开机提醒」，原文随选项认可）：新 IPC `diagnostics:closed-proxy-hint`（无入参，只回端口，
  `stale-proxy-environment.ts` 的 `resolveClosedProxyHint` 读本进程环境、试连本机端口，不起子进程）。`useStartupChecks` 在开机环境检查
  关着、首页扫描说 Codex 桌面端装着时一次运行问一回，有就出 `closedProxyNotice`（新 `StartupCheckId` `closed-proxy`，等新手引导关了再出）。
- 夹具 `runDiagnostics` 按 `?diagnosticIssues` / `?diagnosticWarnings` 造出对得上的检查项（没装的工具归「可选」），`?closedProxy` 给失效代理。
