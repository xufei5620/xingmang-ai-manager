## 开发

- 手机遥控接着电脑上已有的对话时，遥控规矩（不发密钥和密码、回复简洁、别出这个文件夹）在 GPT-6 系列型号上没有发给模型：
  Codex 先用型号名单里的 `model_messages.collaboration_modes.default`，有就顶掉 `thread/settings/update` 写进
  `collaborationMode` 的规矩，随包名单里 7 个 GPT-6 型号都带这段（2026-11-30 每周巡检查出，`gpt-5.5` 不受影响）。
  现在接着的对话每一句 `turn/start` 另带试验字段 `additionalContext`（`xingmang_remote_rules`，`application` 这一种，
  `codex-remote-service.ts` 的 `buildRemoteRulesContext`），Codex 作为 developer 消息发给模型、同一段只发一次，
  电脑上接着聊也还在记录里，跟 2026-11-22 定的一样。沙箱里 Codex 0.169.0、0.171.0、0.172.0 用 `gpt-6.2-sol` 和
  `gpt-5.5` 实测都送到。`collaborationMode` 的写入和核对照旧，只用来核这一版认不认试验字段；新开的对话不变。
  巡检步骤改成两种型号各看一次假接口收到的请求（`docs/CLI-VERIFIED-VERSIONS.md`）。
