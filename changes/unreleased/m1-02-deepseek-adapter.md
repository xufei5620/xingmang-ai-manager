## 开发

- 修复原生对话守卫 `2667-13` 与 `2667-14`：收口 `closeWithTimeoutDetailed` 异常但 `forceTerminate` 成功的返回值与脱敏 `native-chat.close.failed` 单次日志，并追踪未关停会话 `unclosedSessionIds` 阻止强关失败后直接重开（先试关一次，仍失败返回「未能停止，请退出星芒后重新打开。」）。
- 新增纯 `electron/` 自研 DeepSeek Harness (`dsh --profile acp`) 原生对话适配器（`electron/native-chat/deepseek/`）：含本机 `127.0.0.1` 一次性令牌回环转发网关（拒绝 3xx 重定向与越权路径、旁路采集非零真实用量与 401/402/403/413/429 上游错误）、严格转义 `--patch` 与 `DSH_PERMISSION_MODE`/三方密钥环境变量清除、有界 NDJSON/stderr ACP stdio 客户端及进程树强杀（I1/I14），并新增权限边界文档 `docs/1.0/m1-02-permission-boundaries.md` 与全套离线单测。
