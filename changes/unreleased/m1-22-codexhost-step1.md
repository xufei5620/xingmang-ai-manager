## 开发

- 按 M1-22 第一步在 `vendor/codexhost/` 隔离移植上游 `BytePioneer-AI/codex-host` 的五个核心包（保持独立 `LGPL-3.0-only` 许可与独立子进程运行，与星芒专有代码物理隔离、零导入）。
- 补齐 `runtime/` NDJSON 守护进程与适配层隔离补丁（关闭 DeepSeek Harness 与 Claude Code 的内置工具、目录规则扫描、遥测、认证登录及升级检查，仅开放星芒自定义 MCP 白名单及外部审批桥，并对 DeepSeek 会话恢复实行星芒侧托管且不向 DSH 回传历史），并补充许可隔离门禁 `verify-vendor-licenses` 与来源校验 `verify-codexhost-source`。
