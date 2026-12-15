## 用户

- 连接 Claude Desktop 时发出的测试消息更少：型号菜单中每个系列仅保留最新型号（如 Opus、Sonnet、Haiku 各一个），一次连接的测试消息由最多 9 条减至 4 条。

## 开发

- Claude Desktop 装好自动连（D7）、登录后自动连、每次保存都要逐个试型号，原来按新到旧试满 7 个，加上保存后复测的默认型号和开机检查型号（Haiku 刚试过又问一遍），星芒账号 Claude 分组 16 个型号时一次 9 条 `/v1/messages`，每条都扣钱、进用量记录（yoyo 2026-12-14 问起）。
  `claude-desktop-models.ts` 的 `claudeDesktopModelCandidates` 改成每个系列只取最新一个（`cli-model-defaults.ts` 新增 `newestClaudeModelPerFamily`，带日期的快照算同一系列）；选的是老版本时同系列最新的照样放进来。
  保存后的复测遇到开机检查型号刚用同一把 Key 试通过就不再发第二条（`external-client-route-service.ts` 的 `claudeDesktopStartupCheckAnswered`），默认型号照旧发。同一分组现在是 4 条。开机核型号菜单（`claude-desktop-model-check.ts`）算「有没有新上的型号」也跟着按每个系列最新一个算。
