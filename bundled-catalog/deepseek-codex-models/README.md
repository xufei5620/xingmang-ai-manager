# 随包的 DeepSeek 给 Codex 的型号资料

`models.json` 是 DeepSeek 给 Codex 用户发的型号资料（`deepseek-flash`、`deepseek-v4-pro` 两项），原样拷自 DeepSeek「接入 Codex」文档里那段，一个字节不改。文档说它跟一键接入脚本 1.5.0 写进 `~/.codex/models.json` 的是同一份。主进程把它接在官方名单（`bundled-catalog/codex-models`）后面，按当前账号能用的型号一起挑，写给 Codex 命令行和桌面端（`electron/codex-model-catalog.ts`）。

| 项 | 值 |
| --- | --- |
| 发布方 | DeepSeek |
| 页面 | <https://api-docs.deepseek.com/quick_start/agent_integrations/codex>（同一页的 Markdown 版在地址后加 `.md`） |
| 取自 | 页面「Option 2: Edit the Configuration File Manually」下那段 `models.json` 代码块，2026-12-01 |
| sha256 | `c107eb8bdd9443f4cf1383656d72795becbe83b112463ea74cb912ec9c7c614b` |
| 许可 | 两项的提示词就是 OpenAI Codex 的提示词（`codex-models` 里 `rust-v0.171.0` 的 `gpt-5.6-sol` 那段，只差一处标题大小写），Apache-2.0，见 `bundled-catalog/codex-models` 的 `LICENSE` 与 `NOTICE` |

## 为什么要带它

中转上了 DeepSeek，客户在首页「换用别家模型」选上它时，Codex 自带的名单里没有这个型号：它报「Model metadata for `deepseek-flash` not found」，退回通用资料，连改文件的 `apply_patch` 工具都不发，只能敲命令改文件；桌面端菜单显示「自定义」。带上 DeepSeek 自己给的这份，改文件工具、推理档位（low / high / max）、1M 上下文、`deepseek-flash` 能看图都对上。

## 为什么不能改

主进程读它时按 sha256 核对（`bundledDeepSeekCodexModelCatalogSource`），对不上这次运行就不带 DeepSeek，官方名单照用；`electron/codex-model-catalog.test.ts` 也钉住这个值。手改字段等于替 DeepSeek 编一份它没测过的资料。

## 怎么换新

DeepSeek 改了型号或资料（文档里写着「旧名字 `deepseek-v4-flash` 换成 `deepseek-flash`」这类）时：

1. 打开上面那个页面的 `.md` 版，把 `models.json` 那段代码块整段原样存成这里的 `models.json`（代码块里的内容，不含围栏那两行，结尾留一个换行）。不要经过会改换行或缩进的编辑器。
2. `sha256sum models.json`，改 `electron/codex-model-catalog.ts` 的 `bundledDeepSeekCodexModelCatalogSource`（`retrieved` 与 `sha256`）和这份 README 的表格。
3. 跑 `npx vitest run electron/codex-model-catalog.test.ts`：每一项都要读得进（`rejected` 为空），要求的最低命令行版本不能高过推荐版本。
4. 用推荐版本的 Codex 命令行在临时 `CODEX_HOME` 里指向它跑一次 `codex exec`（地址指本机假接口），不报 `Model metadata ... not found`，请求里带 `apply_patch`。
