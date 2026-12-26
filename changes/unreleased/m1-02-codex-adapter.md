## 开发

- 扩展 `electron/codex-remote-process.ts` 与 `electron/codex-remote-app-server.ts` 保持默认行为向后兼容，新增 `prefixArgs`、`cwd`、`detachedProcessGroup` 进程组强杀、`optOutNotificationMethods`、`clientInfo`、`stopGraceMs`、`request(..., { signal })` 与限时必报错的 `forceKill(timeoutMs)`。
- 合并并补齐共享「AI 反问客户」守卫收尾修复（`2686-7`）：将 `sessionSensitiveValues` 的清空延后至 `close`、`shutdown`、`accountSwitched`、`stopTurn` 强杀及权限不匹配清理结束之后，确保关闭或强杀报错中携带密文口令时日志与返回值均保持零明文泄露并在结束后彻底清零内存。
- 改造纯主进程 Codex 原生对话适配器 `electron/native-chat/codex/`（`launch-config.ts`、`loopback-gateway.ts`、`adapter.ts`、`index.ts`）与共享工具 module（`options.ts`、`loopback-timeout.ts`、`loopback-turn-gate.ts`、`attachments.ts`）：
  - 启动参数显式禁用重试（`request_max_retries=0`、`stream_max_retries=0`）与 `features.goals=false`，按小写区分过滤 Codex 内置保留供应方标识（`openai`/`ollama`/`lmstudio`，保留历史配置 `OpenAI`）避免配置冲突崩溃，防止 500/403/断流重复扣费；
  - 本机回环网关改用连接超时（180s）与分片空闲超时（180s），移除 2 分钟总响应时长封顶；接入默认 fail-closed 回环轮次门禁 `loopback-turn-gate.ts`（轮外请求返回 403 `TURN_NOT_ACTIVE` + `x-should-retry: false`，轮次结束时同步关门并向未结束子代理发 `turn/interrupt`）；白名单透传安全请求头与 `x-codex-turn-state` 响应头，并将 `/v1/alpha/search`、`/alpha/search` 与轮次指标/错误状态隔离；
  - 权限校验改为严格 fail-closed 并监听 `thread/settings/updated`（兼容 Windows 无沙箱下 `thread/start` 的 `readOnly` 收紧回报），升级 `cwd` 的 `realpathSync.native` / `\\?\` / `/private` 规范化匹配并在恢复/建话时强核 `cwd`；
  - 附件通过主进程 `resolveAttachment`（按 `attachmentId` 解析）送入、禁止信任渲染层路径，`skillIds` 与空 `model` 均在设置活动轮次前完成校验，空闲 `stopTurn` 直接返回成功而不误杀会话；透传 `trustedEnvDeps` 依赖到受信任环境构造；
  - `item/tool/requestUserInput` 接入 `question-requested` / `respondQuestion`（未答题目绝不代填，无题号直接退回 `{ answers: {} }`），协议 `thread/tokenUsage/updated` 优先于网关旁路用量，`forceTerminate` 超时显式抛错，思考强度统一中文文案（含 `xhigh` 为 `极高`、`max` 为 `最高`）。
- 新增离线测试套件与离线真实 `codex` CLI 验收脚本 `scripts/native-chat-real-check/codex-real-check.mjs`（含 500/403/断流 1 次命中、错目录拒收、真实图片附件、两跳 `x-codex-turn-state` 与隔离检查、`stopTurn` 与动态切档及 >3 分钟连续流验证）与权限边界说明 `docs/1.0/m1-02-codex-permission-boundaries.md`。
