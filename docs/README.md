# 文档总目录

找文档从这里开始。规矩和改代码的陷阱在根目录 [`AGENTS.md`](../AGENTS.md)，软件是什么、有哪些功能在 [`README.md`](../README.md)。
和代码对不上时以代码为准，并在同一个 PR 里把文档改对。

## 规矩：干活之前读

| 文档 | 管什么 |
|---|---|
| [COLLABORATION.md](COLLABORATION.md) | 分工、分支和 PR 规范、验证和发版的规矩 |
| [AGENT-RUNBOOK.md](AGENT-RUNBOOK.md) | AI 领任务到提 PR 的步骤 |
| [RELIABILITY-CHECKLIST.md](RELIABILITY-CHECKLIST.md) | 提 PR 前按改动挑要查的几条（`npm run checklist`） |

## 现状：改到哪块读哪份

| 文档 | 管什么 |
|---|---|
| [MODULE-MAP.md](MODULE-MAP.md) 和 [module-map/](module-map/) | 每个模块干什么，找文件用 |
| [RECON-new-api.md](RECON-new-api.md) | 账号后端的接口事实，改账号、计费必读 |
| [DUAL-REALM-DESKTOP-INTEGRATION.md](DUAL-REALM-DESKTOP-INTEGRATION.md)、[ACCOUNT-VAULT-RECOVERY.md](ACCOUNT-VAULT-RECOVERY.md) | 星芒账号和历史账号怎么分开存、存坏了怎么恢复 |
| [CODEX-ACCOUNT-CONFIG.md](CODEX-ACCOUNT-CONFIG.md)、[EXTERNAL-CLIENT-CONFIG.md](EXTERNAL-CLIENT-CONFIG.md) | Codex 和外部桌面客户端的配置怎么写 |
| [CLI-VERIFIED-VERSIONS.md](CLI-VERIFIED-VERSIONS.md)、[CLI-NATIVE-INSTALLS.md](CLI-NATIVE-INSTALLS.md) | 命令行工具装哪一版、官方原生安装怎么认 |
| [CURATED-EXTENSIONS.md](CURATED-EXTENSIONS.md)、[RECON-CODEX-PLUGINS.md](RECON-CODEX-PLUGINS.md) | 精选扩展、Codex 插件 |
| [AI-CHAT.md](AI-CHAT.md)、[NATIVE-IMAGE-MCP.md](NATIVE-IMAGE-MCP.md) | 聊天、生图 |
| [CANVAS-V2-PLAN.md](CANVAS-V2-PLAN.md)、[CANVAS-THIRD-PARTY.md](CANVAS-THIRD-PARTY.md)、[RECON-canvas.md](RECON-canvas.md) | 旧画布。已经放弃，删掉之前只修必要的问题 |
| [WORKSPACE-TRUST.md](WORKSPACE-TRUST.md) | 打开工具时哪些文件夹要先问客户 |
| [GLOBAL-ACCELERATION.md](GLOBAL-ACCELERATION.md)、[WINDOWS-ACCELERATION-RECOVERY.md](WINDOWS-ACCELERATION-RECOVERY.md) | 网络加速。2026-10-30 已下线，只剩恢复系统代理那套还在用 |
| [LINUX.md](LINUX.md) | Linux 版的做法、出包、欠着的事 |
| [`ui-spec/v4/README.md`](../ui-spec/v4/README.md) | 界面基线 v4.0 |

## 手册：照着做的步骤

| 文档 | 管什么 |
|---|---|
| [RELEASING.md](RELEASING.md) | 发版、放量、热修、回滚 |
| [SERVICE-STATUS.md](SERVICE-STATUS.md) | 线上维护提示、远程开关、撤回、看版本分布 |
| [COS-SYNC.md](COS-SYNC.md) | 国内下载桶的同步 |
| [CI-PACKAGING.md](CI-PACKAGING.md) | 在 GitHub 上出测试包 |
| [WINDOWS-VERIFY-RUNBOOK.md](WINDOWS-VERIFY-RUNBOOK.md)、[MACOS-VERIFY-RUNBOOK.md](MACOS-VERIFY-RUNBOOK.md)、[MANUAL-ACCEPTANCE.md](MANUAL-ACCEPTANCE.md) | 真机验收 |
| [MACOS_DEVELOPMENT.md](MACOS_DEVELOPMENT.md)、[MACOS_FREE_DISTRIBUTION.md](MACOS_FREE_DISTRIBUTION.md)、[MACOS-CLIENT-DIAGNOSTICS.md](MACOS-CLIENT-DIAGNOSTICS.md) | Mac 的开发、签名分发、客户机诊断 |
| [CLOUD-SANDBOX.md](CLOUD-SANDBOX.md)、[TEST-BASELINE.md](TEST-BASELINE.md)、[CI-RERUN-LEDGER.md](CI-RERUN-LEDGER.md) | 云端环境、测试基线、CI 重跑账 |
| [BUILD-DOWNLOAD-COMPAT.md](BUILD-DOWNLOAD-COMPAT.md) | 打包器的下载补丁，升级打包器时读 |
| [support/](support/) | 客服排查用的命令 |

## 停更：先留在原处的旧文档

这几份早已做完或作废，但代码注释、规则或别的文档还指着它们。改到那些地方时，顺手把指向改掉、把文档移进 [archive/](archive/)。

- [ACCOUNT-PLAN.md](ACCOUNT-PLAN.md)
- [IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md)
- [CANVAS-INTEGRATION-PLAN.md](CANVAS-INTEGRATION-PLAN.md)
- [DL-LANDING-PLAN.md](DL-LANDING-PLAN.md)（只有第 4 节还在用）
- [CODEX-OFFICIAL-PLUGIN-BUNDLE-PLAN.md](CODEX-OFFICIAL-PLUGIN-BUNDLE-PLAN.md)
- [RECON-image-generation.md](RECON-image-generation.md)
- [UI-V3.1.1-V2-REBUILD.md](UI-V3.1.1-V2-REBUILD.md)（v3.1.1 阶段的实施记录）

## 归档

[archive/](archive/) 里是做完的计划和某一天的记录，只当历史看。

## 1.0

1.0 还没发布，文档和代码在 `v1-orca` 分支（`docs/1.0/`），规格在 PR #2560，任务板在 #2562。
这个目录写的是现在线上的版本。会因为 1.0 过时的内容，由 1.0 里改到那块代码的 PR 一起改。

## 写文档的四条规矩

1. 同一件事只在一份文档里写全，别处放链接。
2. 新加一份文档，就在这份目录里加一行。
3. 计划开头写明日期和状态；做完或放弃了，在同一个 PR 里移进 `archive/`，开头补一句现状看哪里。
4. 会变的数字和状态写上日期，或者只写去哪里查。
