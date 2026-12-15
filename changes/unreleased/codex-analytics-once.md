## 开发

- Codex 配置把 0.2.26 及以前写的 `[analytics] enabled = false` 换成 `[otel] metrics_exporter = "none"` 只做一次（发版前复查 K1，接手 #2375）：
  `config-files.ts` 新加 `moveCodexAnalyticsToMetrics`，保存当前账号、保存 DeepSeek 配置、开机补设置三处都改调它，
  只在配置里还没有 `metrics_exporter` 时收回那张表。原来三处每次都收回，客户（或照网上教程）自己写的同一行每次保存、登录、换线路都被删掉。
  没按来源记录的模板版本判断：DeepSeek 的来源记录不带版本号，按记录做不到「一次」。切回官方账号照旧收回。
