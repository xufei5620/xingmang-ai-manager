## 用户

- Codex 里的 GPT-6.3 Astra 改用官方资料：Codex 桌面端可以选「persistent」（长时间持续工作）这一档；电脑上的 Codex 命令行版本较旧时，GPT-6.3 Astra 照旧能选，只是没有这一档。

## 开发

- 随包 Codex 型号名单换成 `rust-v0.177.3`（提交 `58a34cde`，sha256 `46a084eb…d8cb`）：比 `rust-v0.171.0` 只多了 `gpt-6.3-astra`（七档推理含 `persistent`，`model_messages` 带 `persistent_turn_budget`，官方标最低客户端 0.177.0），其余型号只改了 `priority` 和 6.2 Astra 的描述；`LICENSE`、`NOTICE` 逐字相同。推荐的 Codex 命令行仍是 0.171.0，抬版本归每周巡检。
- `buildCodexRelayModelCatalog` 加可选的 `cli` 参数：官方标的最低客户端版本高过本机命令行的那几项当作随包名单里没有，借同系列里命令行够得上的最新一项（`cliMeetsModelEntry`）。以前 `fitCodexModelCatalogToCli` 只能把它整项删掉，换上新名单后命令行 0.171.0 的电脑反而从菜单里丢了 GPT-6.3 Astra（换名单前它借 GPT-6.2 Astra 的资料，已经在用）。连带改变：命令行低于 0.166.0 时 GPT-6.2 Sol / Astra 也借 GPT-6.1 Sol / GPT-6 Astra，不再从菜单里删掉。没装命令行、读不出版本时不筛，照旧。
- `config-save-service.ts` 先读命令行版本再挑名单；`codex-model-catalog.borrowed` 日志带上 `cliVersion`。
