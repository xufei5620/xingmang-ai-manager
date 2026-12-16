## 开发

- Codex 推荐版本 0.171.0 → 0.177.3，随包型号名单换成同一 tag `rust-v0.177.3`（多了 `gpt-6.3-astra`，七档推理含 `persistent`「持续」，官方标最低 0.177.0）。依据、沙箱结果见 `docs/CLI-VERIFIED-VERSIONS.md`。
- `fitCodexModelCatalogToCli` 对命令行够不上官方资料的 GPT 对话型号不再整项去掉，改为借同系列里这版命令行读得懂的最新一项（`borrowCodexModelEntry`）：命令行没升到 0.177.0 的客户照样在菜单里看到 GPT-6.3 Astra（没有「持续」），0.166.0 以前的也重新看得到 GPT-6.2。借了资料时记一条 `codex-model-catalog.cli-too-old-borrowed`。
- 中转实测（`scripts/probe-cli-relay.cjs`）给 Codex 另跑一轮「持续」：随包名单里第一个带 `persistent` 的菜单型号，`model_reasoning_effort = "persistent"`，请求里是 `reasoning.effort = "disabled"`；被拒同样让作业变红。
- 给客户看的那句并进 `cli-verified-2026-12-14.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
