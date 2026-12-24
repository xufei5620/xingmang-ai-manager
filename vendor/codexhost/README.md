# vendor/codexhost 独立子进程运行时

本目录以 `LGPL-3.0-only` 许可运行于独立子进程，与主程序及专有业务代码保持零导入隔离，仅通过标准输入输出 NDJSON 行协议（`runtime/worker.ts`、`runtime/protocol.ts`）通信。

## 一、我们关掉了哪些能力，以及如何确认关上了

### 1. Claude Code（`@anthropic-ai/claude-agent-sdk`）
- **关掉了什么**：
  - 客户目录/系统/个人级配置、规则与钩子：通过 `settingSources: []` 与 `hooks: {}` 禁用 `CLAUDE.md`、`AGENTS.md`、`.claude/settings.json` 与 `.claude/settings.local.json`。
  - 未授权 MCP 服务：通过 `strictMcpConfig: true` 禁用工作区 `.mcp.json` 与外部插件 MCP，仅加载显式传入的 `mcpServers`。
  - 全部内置工具：通过 `tools: []` 禁用内置文件、Shell、搜索与联网工具；并在 `#canUseTool` 实行白名单 fail-closed 校对，仅放行显式登记的星芒 MCP 工具名。
  - 遥测、错误上报、自动更新与非必要流量：固定注入 `DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`。
- **怎么确认关上了**：
  - 假模型服务（`FakeModelServer`）断言每次请求收到的 `tools` 列表与 `allowedTools` 白名单完全一致、不含任何内置工具；陷阱工作区预设的 `CLAUDE.md`、`AGENTS.md`、`.claude/`、`.mcp.json`、`.env` 金丝雀内容与钩子/MCP 哨兵文件全程零读取、零执行。

### 2. DeepSeek Harness（`@deepseek-ai/dsh@0.3.0-rc.4`）
- **关掉了什么**（通过 `xingmang-isolation.ts` 生成的 `--patch` 覆盖与独立 `DSH_HOME`）：
  - 全部内置工具及残余工具/宿主后台编排服务：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-skill`、`tool-goal`、`tool-todo`、`tool-web`、`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`、`tool-workflow`、`tool-plugin-manager`、`tool-session-control`、`tool-agent-team`、`agent-team`、`mcp-resources`、`session-title-llm`、`cua-runtime`、`ui-cua`、`schedule`、`workspace-changes`、`goal`、`goal-round-driver`、`command-goal`、`plan-mode`、`command-compact`、`tool-result-pruner`、`workflow-ptc`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http`、`subagent`、`subagent-spawn-in-process`、`subagent-fork-in-process`。
  - 目录规则/Skill/插件扫描与默认预设：`agent-instructions`、`skill-filesystem`、`skill`、`skill-office`、`office-kit`、`upstream-skills`、`plugin-manager`、`plugin-inventory`、`plugin-package-inventory-deepseek`、`plugin-recommendations`、`creation-recommendations`、`session-log-download`、`hmr`、`mcp-account`、`deepseek-chat-import`、`ui-*` 与官方预设 `preset-standard`、`preset-chat`、`preset-ptc`、`preset-minimal`、`preset-cordis`。
  - 遥测与官方账号直连：全局禁用 `session-telemetry-otel`、`otel`、`desktop-product-telemetry`、`product-analytics`、`message-feedback`、`command-feedback`、`ui-message-feedback`，注入 `DSH_TELEMETRY_DISABLED=1`，配置自建模型路由时同时禁用 `deepseek-account`、`llm-deepseek`、`llm-deepseek-account`。
  - **上下文自动压缩保留在 `preset-xingmang` 内部**：宿主机层禁用 `compaction-basic`，并在唯一保留的预设 `preset-xingmang` 内通过独立 `cordis:group`（`isolate: { compaction: true }`）启用 `@deepseek-ai/dsh-compaction-basic`；不配置独立的 `summarizationProvider`/`summarizationModel`，由其复用同一模型路由、同一地址与同一把密钥，并在小上下文窗口模型时按窗口比例自动缩放 `headroomTokens`/`maxTokens`。
- **怎么确认关上了**：
  - `test/isolation-patch.test.ts` 对导出的 `xingmang-isolation.patch.yml` 逐条校验上述插件全部 `disabled: true`、`tool-registry-native` 锁定白名单。
  - 真实 `@deepseek-ai/dsh@0.3.0-rc.4` + `FakeModelServer` 端到端测试（`test/real-dsh-fake-model.real.test.ts`）实证：发往模型的工具集合精确等于白名单 2 项、陷阱目录金丝雀零泄漏、宿主机 `~/.dsh` 目录无改动、自动压缩请求携带同一认证头与工具白名单。

### 3. 子进程环境与审批动作白名单
- `buildSubprocessEnvironment` 从空白对象 `{}` 起步，仅复制运行所需的显式白名单系统键（并过滤代码注入类变量），父进程中未登记的变量及外部 API 密钥绝不进入 CLI 或 MCP 子进程。
- `selectAdapterApprovalAction` 对 adapter 审批仅认 `allowOnce`，若未提供 `allowOnce` 则强制改判 `deny` 并报告原因。

## 二、会话隔离存储与恢复机制
- 每个会话拥有受控状态目录下的独立 JSON 历史文件与专有隔离目录 `dsh-homes/<sessionId>/`（`0o700` 权限）；每次开启或恢复会话都会重新写入隔离补丁文件并在会话结束关闭时立即删除补丁文件（仅保留会话历史目录，避免 MCP 服务环境变量/请求头滞留磁盘）；若上次进程被强杀导致补丁文件残留，worker 下次启动时会在拉起会话前先清掉全部遗留补丁文件。删除会话（`deleteSession`）时先删除会话目录再删除记录文件，任一步删除失败即返回错误并保留记录以便重试。
- 进程强杀重启后执行 `resume` 时，复用各会话独立的 `DSH_HOME` 与原生 `vendorSessionId` 进行接续，使模型能继续保留先前问答上下文；宿主机用户目录 `~/.dsh` 全程不受影响。

## 三、工具与审批等待超时核查结果
已取消 worker 侧 `DEFAULT_APPROVAL_TIMEOUT_MS`（原 2 分钟自动拒绝）；审批等待**仅在四种情况下结束**：客户点击响应、用户点击停止（`stop`）、关闭会话（`close`/`deleteSession`）、或连接/子进程断开。同时核查并调长两端底层等待上限如下：
- **本地审批桥 HTTP 服务器（`runtime/worker.ts`）**：显式关闭 Node `server.requestTimeout`、`headersTimeout` 与 `socket` 超时（设为 `0`），防止长期挂起的审批被服务器提前断开。第二步主进程接入真实 MCP 客户端请求审批桥时，同样需使用无 5 分钟 `headersTimeout` 限制的请求方式（本测试已在 `test/fake-xingmang-mcp-server.ts` 改用 `timeout: 0` 的 `node:http` 客户端）。
- **Claude Code（`@anthropic-ai/claude-agent-sdk`）**：查阅 `sdk.d.ts` 与源码确认 `can_use_tool` 控制请求无内置短超时，外部 MCP `tools/call` 超时由单服务 `timeout` 与环境变量 `MCP_TOOL_TIMEOUT` 控制；worker 已在每个 MCP 服务配置及子进程环境统一设为 `86_400_000` ms（24 小时）。
- **DeepSeek Harness（`@deepseek-ai/dsh@0.3.0-rc.4`）**：查阅 `@deepseek-ai/dsh-mcp-client`（`DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000`）与 `@deepseek-ai/dsh-timeout`（`MAX_TIMER_DELAY_MS = 2_147_483_647`）确认 DSH 默认仅等待 1 分钟（明显短于客户思考/去倒水再点允许的时间）；已在 `xingmang-isolation.ts` 为每个 `@deepseek-ai/dsh-mcp-manager/server` 条目显式注入 `toolCallTimeoutMs: 86_400_000`（24 小时）。

## 四、检查与测试命令
- `npm run build` / `npm run typecheck`：TypeScript 运行时与测试双 tsconfig 检查。
- `npm test`：离线单元测试与 Claude 端到端测试（在 Root CI 的 `linux-test` 上随 `npm ci` 自动执行）。
- `npm run test:real`：真实 `@deepseek-ai/dsh@0.3.0-rc.4` + 假模型 + 假 MCP 端到端测试（需设置 `XINGMANG_REAL_DSH_BIN` 且使用 Node `^24.22.3 || >=26.13.1`，因此不在 `linux-test` 的 Node 22 环境自动运行，而在 Node 24+ 验证环境独立实测）。
