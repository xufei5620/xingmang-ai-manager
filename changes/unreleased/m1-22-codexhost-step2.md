## 开发

- 完成 CodexHost 主进程隔离接入与打包许可合规收口（M1-22 Step 2）：新增主进程宿主控制器 `electron/codexhost-host.ts` 与模型上下文解析 `electron/codexhost-model-context.ts`，通过 Electron `utilityProcess.fork` 加载独立构建产物 `dist-codexhost/worker.cjs`，并接入 `electron/main.ts` 账号切换停顿与退出清理生命周期。
- 收紧 `vendor/codexhost` 构建、许可声明与打包校验门禁：同步 `SOURCE.json`、`COPYING.GPL-3.0`（GNU GPL-3.0 全文）、`THIRD-PARTY-NOTICES.txt`（LGPL-3.0 / GPL-3.0 / Anthropic Claude Agent SDK 声明与完整依赖树）及 `verify-packaged-hardening.cjs`，严禁任何平台原生 SDK 二进制或未构建源码包打入安装包，并对 `app.asar` 归档路径通过 `original-fs` 做实盘安全核验。
