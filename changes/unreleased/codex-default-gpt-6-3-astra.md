## 开发

- Codex 默认型号 `gpt-6-astra` → `gpt-6.3-astra`（`cli-model-defaults.ts` 的 `DEFAULT_CODEX_MODEL`，yoyo 12-12 要的）。只管新配：
  登录自动配置、配置窗口预选、「换用别家模型」标的「Codex 默认」。配置里已经是 `gpt-6-astra` 或别的型号的不问不换（他选「默认6.3不问」）。
- 型号表加一样 `fallback`（只当退路）：默认和上一代都不在账号列表里时排在上一代后面先用它，但不触发打开前「有更新的型号」那一问
  （`resolveCliModelUpgrade` 只看上一代）。Codex 的 `fallback` 是 `gpt-6-astra`：账号分组还没上 6.3 Astra 时（历史账号站没实测过有没有）
  新配退回它，不按字母序挑到 `gpt-5.4` 这类。远端型号表换默认、把它写进下架名单时照旧按表走。
- 「Codex 切换模型服务」里标「Codex 默认」的那一项改按这把密钥列着的挑（新加 `resolveListedCliModelDefault`：默认、上一代、只当退路的里第一个列着的，
  不往下猜）：没上 6.3 Astra 的密钥标 `gpt-6-astra`，跟登录自动配置给新配的一样，换回 GPT 的那一项不会因为换了默认而消失。
- 命令行比 0.177.0 旧、桌面端自带的内核比 0.177.0 旧时，6.3 Astra 照样能当默认：命令行那边型号名单借 6.2 Astra 的资料
  （#2359 的 `fitCodexModelCatalogToCli`）；Codex 内核本身不读 `minimal_client_version`（0.176.0-alpha.10 的 `openai_models.rs` 没这个字段），
  桌面端老内核读 6.3 官方那一项不会出错。#2359 已在 0.155.0-alpha.16.3～0.177.3 八个版本上核过读名单、`codex exec` 用它拿到回复。
- Claude Code、Claude 桌面端默认本来就是 `claude-opus-5-5`（12-12 cli-relay-probe 在 solov 用它真请求通过），Antigravity 默认本来就是
  `gemini-4-neon`（#2288），这两家没改。服务状态文件 12-04 起没写型号表，这次不用动线上。
- 给客户看的那句并进 `cli-verified-2026-12-14.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
