## 开发

- 按 M1-22 第一步在 `vendor/codexhost/` 建立独立子进程运行时（保持 `LGPL-3.0-only` 与专有区零导入隔离），通过 `runtime/worker.ts` 与 `runtime/protocol.ts` 暴露 `check` / `open` / `resume` / `send` / `stop` / `respondApproval` / `close` / `deleteSession` 接口。
- 落实隔离补丁与行为约束：关闭内置工具、目录规则扫描、遥测、账号及升级逻辑；在 `preset-xingmang` 内按同一路由与密钥保留 `compaction-basic` 自动上下文压缩；为每个 DeepSeek 会话分配状态目录内独立 `DSH_HOME` 以支持重连上下文接续并在 `deleteSession` 时清理；移除审批 2 分钟自动拒绝并将 Claude/DSH MCP 工具调用等待上限统一设为 24 小时；adapter 审批严格仅认 `allowOnce`；子进程环境从空白白名单起步；并在 `linux-test` 接入 `vendor/codexhost` 类型检查、离线测试与 `SOURCE.json` 校验。
