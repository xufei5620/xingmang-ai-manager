# 随包的官方 Codex 型号名单

`models.json` 是 OpenAI Codex 自带的型号名单，原样拷自上游，一个字节不改。主进程按当前账号能用的型号挑出其中几项，写给 Codex 命令行和桌面端（`electron/codex-model-catalog.ts`，原因见 `docs/CODEX-ACCOUNT-CONFIG.md`「型号名单」）。

| 项 | 值 |
| --- | --- |
| 仓库 | <https://github.com/openai/codex> |
| tag | `rust-v0.177.4`（提交 `50c90d2e9294930c2a5ee77eb106498f1e2a096e`；`models.json` 与 `rust-v0.177.3` 逐字相同） |
| 路径 | `codex-rs/models-manager/models.json` |
| sha256 | `46a084eb29fd60c0c70794695f30cf0a427f02622e5c5888001bd010de64d8cb` |
| 许可 | Apache-2.0，`LICENSE` 与 `NOTICE` 原样拷自同一 tag 的仓库根目录 |

## 为什么不能改

主进程读它时按 sha256 核对，对不上就整次运行都不写型号名单（`readBundledCodexModelCatalog`）；`electron/codex-model-catalog.test.ts` 也钉住这个值。手改一个型号的字段，等于替 OpenAI 编了一份 Codex 没测过的型号资料，而 Codex 读不进名单时命令行直接起不来、桌面端开不了新对话。

## 怎么换新

抬 Codex 推荐版本（`electron/cli-verified-versions.ts`）时一起换，选同一个 tag。中转上了新 GPT 型号、上游只出了加型号的补丁版时（比如 2026-11-18 的 `rust-v0.169.1` 加 GPT-6.2，推荐版本仍是 0.169.0），可以只换名单不抬版本，前提是新型号官方标的最低客户端版本不高过推荐版本、`openai_models.rs` 两个 tag 之间没改，第 4 步照做：

1. 从那个 tag 原样下载 `codex-rs/models-manager/models.json`、根目录的 `LICENSE` 与 `NOTICE`，覆盖这里的三个文件。不要经过会改换行或缩进的编辑器。
2. 改 `electron/codex-model-catalog.ts` 的 `bundledCodexModelCatalogSource`：`tag` 与 `sha256`（`sha256sum models.json`）。改这份 README 的表格。
3. 跑 `npx vitest run electron/codex-model-catalog.test.ts`：每个型号都要读得进（`rejected` 为空），要求的最低命令行版本（`codexModelCatalogRequiredCliVersion`）不能高过推荐版本。新名单要是用了 `codexModelCatalogEntryProblem` 不认识的固定取值，先查上游 `codex-rs/protocol/src/openai_models.rs` 再放进白名单。
4. 用真二进制核一遍：推荐版本的命令行、桌面端当前带的那版 Codex，各在临时 `CODEX_HOME` 里写一份指向新名单的 `config.toml`，跑 `codex debug models` 能列出全部型号、`codex exec` 不报 `Model metadata ... not found`。读不进的版本要么抬 `codexModelCatalogMinimumCliVersion`（命令行）或 `codexDesktopModelCatalogMinimumBuild`（桌面端那一批），要么这次不换。
5. 新型号官方标的最低版本比客户装的命令行新时，那一项不会丢：`fitCodexModelCatalogToCli` 从这份名单里那版命令行读得懂的同系列型号借资料顶上（2026-12-12 换 `rust-v0.177.3` 时加，GPT-6.3 Astra 标 0.177.0）。换完拿上一个推荐版本的命令行读一次按它筛过的名单，确认新型号还在、借的是哪一项。
