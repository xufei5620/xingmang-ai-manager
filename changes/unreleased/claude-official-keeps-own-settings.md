## 开发

- Claude Code 切回官方账号时放回别家中转的地址和令牌（接手 #2375 的 C1）：原来接着别家中转（GLM、Kimi 教程，CC Switch 等）的，
  接当前账号时那家的 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN` 跟 Key、型号一起记进旁边的快照，切回官方时一起放回。
  以前只放回 Key 和型号，地址和令牌被删，别家的 Key 配着官方地址发出去。做法跟 Codex 切回官方时放回原来那份配置一致。
- Claude Code 切回官方账号时不撤客户原有的两项设置（接手 #2375 的 C4）：接当前账号之前客户自己就写着的 `skipWebFetchPreflight: true`、
  `permissions.deny` 里的 `Artifact` / `DesignSync`，记进快照新的 `kept` 一栏，切回官方时不撤。0.2.27 之前写的快照没有这一栏，照旧都撤。
  已经接着星芒（哪个站、哪条线路都算）的再保存不重记（`config-files.ts` 新加 `claudeSettingsBeforeAccount`）；快照跟原来一字不差时不再重写。
