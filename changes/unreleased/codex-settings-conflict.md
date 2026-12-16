## 开发

- Codex 也认「设置冲突」（#2375 CX2～CX4，接在 settings-conflict 后面）：客户自己写的、星芒不改、Codex 照这样也走不了当前账号的三种，
  首页卡片和引导说「设置冲突」那一句，合并保存（含改用当前账号）不写。
- CX2：config.toml 顶层写着旧写法的 `profile = "…"`。Codex 0.171 起（钉住的 0.177.4 一样）整份配置不认，报
  「legacy `profile` config is no longer supported」，命令行、桌面端都新建不了对话（核过 codex-rs/core/src/config/mod.rs）。
  没被选中的 `[profiles.*]` 表不算。
- CX3：客户自己设的 `model_catalog_json` 指的文件不在、不是 UTF-8 的 JSON、没有型号（Codex `load_catalog_json` 一读就失败）。
  `~` 开头、在用户文件夹和 Codex 配置文件夹以外（可能是网络盘，同步看一眼会卡住主进程）、链接、太大的不看。
- CX4：Codex 读得了、`@iarna/toml` 读不了的 TOML 1.1 写法（跨行内联表、`\e`、`\xHH`）原来说「配置文件内容有误」叫客户重置，
  会清掉客户的设置。`codex-config-syntax.ts` 新加 `readsAsNewerCodexToml`（照 GPT 在 #2375 的 compatibleToml，只用来判断，
  不写回），认得出的说「设置冲突」；认不出的照旧说内容有误。登着 ChatGPT 账号的首页不说（官方账号照常能用）。
