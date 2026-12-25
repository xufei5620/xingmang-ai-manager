## 开发

- 扩展 `electron/codex-remote-process.ts` 与 `electron/codex-remote-app-server.ts` 保持默认行为向后兼容，新增 `prefixArgs`、`cwd`、`detachedProcessGroup` 进程组强杀、`optOutNotificationMethods`、`clientInfo`、`stopGraceMs`、`request(..., { signal })` 与 `forceKill()`。
- 新增纯主进程 Codex 原生对话适配器 `electron/native-chat/codex/`（`launch-config.ts`、`loopback-gateway.ts`、`adapter.ts`、`index.ts`）：不写磁盘配置与临时目录、只读检测并对齐恢复会话供应方、一次性回环代理隔离真实账户凭据并解析 `/v1/responses` 用量、仅暴露 `ask` / `full-access` 与全 7 类单次审批及防提权硬校验。
- 新增离线测试套件（`codex-app-server-extensions.test.ts`、`launch-config.test.ts`、`loopback-gateway.test.ts`、`adapter.test.ts`）与权限边界说明 `docs/1.0/m1-02-codex-permission-boundaries.md`。
