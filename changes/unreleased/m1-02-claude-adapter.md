## 开发

- 新增纯后端 Claude Code (`claude`) 原生对话适配器（`electron/native-chat/claude/`）：含 `0o600` 临时 `--settings` 原子写入与全路径回收、Semver 版本门控与进程环境净化（`settings-config.ts`）、支持 `Origin`/令牌防重放/路径白名单/重定向阻断/超时/竞态隔离与 Anthropic 用量合并的本机 `127.0.0.1` 回环转发网关（`loopback-gateway.ts`）、有界双向 NDJSON 控制客户端及进程树强杀（`stream-client.ts`）、动态权限裁剪/正交 `plan` 模式/单次 `can_use_tool` 审批/`<synthetic>` 与子代理帧隔离（`adapter.ts`），并补充权限边界说明 `docs/1.0/m1-02-claude-permission-boundaries.md` 与全套离线测试。
