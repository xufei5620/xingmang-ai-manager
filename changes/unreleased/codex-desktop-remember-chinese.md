## 用户

- Codex 桌面端从星芒打开过一次中文界面后，从开始菜单、任务栏或程序坞直接打开也会显示中文。

## 开发

- Codex 配置不再写 `[analytics] enabled = false`，改写 `[otel] metrics_exporter = "none"`（`config-files.ts` 的
  `quietCodexRelayMetrics`）：命令行照样不卡退出前那 10 秒（0.169.0 / 0.175.0 / 0.177.3 沙箱实测 0.03 秒），桌面端的统计开关
  回到缺省，Statsig 才肯把读到的中文开关记在本机（26.1209 webview：统计关 → `disableStorage`）。星芒以前写的那一份（整张表
  恰好是 `enabled = false`）在保存配置、开机补设置（模板第 9 版）时收回；切回 ChatGPT 时两样都只收回星芒写的那一份。
- Windows 上打中文补丁时，Codex 26.1201 及以后不再让启动那一下读开关的请求立刻失败，照常先走代取
  （`codex-desktop-startup-route.ts` 的 `startupGateSafe` / `codexDesktopReadsStartupGateSafely`）；更早的版本读到开关会让设置页
  卡几分钟（#2268），照旧立刻失败。补丁照旧打，读不到开关时中文靠它。yoyo 2026-12-13「Codex记中文做」。
