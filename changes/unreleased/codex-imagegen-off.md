## 用户

- 修复在 Codex 中请求生成图片时，提示需要另行配置密钥的问题：使用当前账号时将直接生成图片。

## 开发

- 用当前账号时在 Codex 的 config.toml 里按路径关掉 Codex 自带的画图技能 imagegen（`codex-builtin-imagegen.ts`）。它只会用 ChatGPT 登录才有的内置画图，用不了时先反问四项、再要客户配 `OPENAI_API_KEY`，又常常抢在 `images` 前面被选中（yoyo 11-29 Codex 桌面端截图）。只按路径写（0.110 及以前的 Codex 写 `name` 会读不了整份配置），只在 config.toml 用的是星芒的中转、又没有任何关于 imagegen 的条目时加，客户写的、别家服务的配置不动；`xingmang-codex-imagegen-state.json` 记这条是不是星芒写的，切回 ChatGPT 账号时 `stripCodexRelayFromConfig` 按记录拿掉，imagegen 在官方账号下照常能用。登录同步、保存 Codex 配置、切换账号后各跑一次。
