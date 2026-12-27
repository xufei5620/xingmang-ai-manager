# M1-02 Claude Code 原生对话权限档位真实读写边界说明

> 依据项目权限边界诚实告知原则：未在目标版本上证明存在 OS 级读路径沙箱隔离前，所有可用档位均如实将 `readScope` 标为 `'unconstrained-machine'` 并附带 `DEFAULT_UNCONSTRAINED_READ_WARNING`（「可能读到这台电脑上的其他文件」）；高危/受策略禁用档位与 `dontAsk` 按运行时探针与主机环境严格裁剪。

## 权限档位真实边界总表

| 工具 (Provider) | 权限档位 (Mode) | 实际能读哪里 (readScope) | 实际能写/执行命令/调工具范围 (writeScope) | 界面诚实风险提示 | 怎么证明的 (源码与测试证据) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Code (`claude`)** | `ask`（对应线协议 `default`，默认回落档位） | `unconstrained-machine`（内置 `Read`/`Glob`/`Grep` 等读取工具未限定 OS 读沙箱，可读取本机其他可读路径） | `ask-each-time`（写入/编辑文件与命令执行及工具调用经 `--permission-prompt-tool stdio` 回传 `can_use_tool`；主机单次允许仅返回 `{ behavior: 'allow', updatedInput, toolUseID }`，绝不回传 `updatedPermissions`） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [`default` (`ask`) 证据](#claude-default-ask)；`electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES` 与 `adapter.test.ts` |
| **Claude Code (`claude`)** | `accept-edits`（对应线协议 `acceptEdits`） | `unconstrained-machine`（同上，默认读取工具可访问本机其他可读路径） | `workspace-and-approved`（自动放行当前工作区及已放行路径内的文件编辑；命令执行、工作区外修改及交互提问/方案确认仍走 `can_use_tool` 询问） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [`acceptEdits` (`accept-edits`) 证据](#claude-acceptedits-accept-edits)；`electron/native-chat/claude/adapter.ts#CLAUDE_PERMISSION_BOUNDARIES` |
| **Claude Code (`claude`)** | `auto`（对应线协议 `auto`，**动态条件暴露**） | `unconstrained-machine`（同上，读取操作不受 OS 级项目沙箱约束） | `workspace-and-approved`（**仅当** `list_models` 或 `initialize` 返回 `supportsAutoMode === true` 且 `!get_settings.effective.permissions?.disableAutoMode` 时暴露；由模型内置安全规则自动判断并拦截高危操作） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [`auto` (`auto`) 证据](#claude-auto-auto)；`adapter.ts#resolveExposedClaudePermissionModes` 与 `adapter.test.ts` |
| **Claude Code (`claude`)** | `full-access`（对应线协议 `bypassPermissions`，**动态条件裁剪**） | `unconstrained-machine`（可读取本机任意可读文件） | `unconstrained-machine`（自动允许绝大多数本机读写与命令执行；当 `disableBypassPermissionsMode` 为真或 Unix root `geteuid() === 0` 未设 `IS_SANDBOX` 时剔除本档；`AskUserQuestion`/`ExitPlanMode` 仍停下询问） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`，同时在描述中明示全机读写与执行能力） | 见下方 [`bypassPermissions` (`full-access`) 证据](#claude-bypasspermissions-full-access)；`adapter.ts#resolveExposedClaudePermissionModes` 与 `adapter.test.ts` |
| **Claude Code (`claude`)** | `dontAsk`（**永不暴露，静默出现即判定不一致强关**） | 不适用（不向客户端暴露） | 不适用（不进入 `permissionModes`；若上游回报 `dontAsk`，立即触发 `turn-started`/`openOrResumeSession` 权限一致性校验拒绝并强杀进程） | 不对外暴露 | `adapter.ts#resolveReportedPermissionModeForGuard` 与 `adapter.test.ts` |

---

## Claude Code 分档位源码与测试实证

### Claude: default (`ask`)

- **线协议映射**：`ask` -> `--permission-mode default` 且临时 `--settings` 中 `permissions.defaultMode = "default"`。
- **真实边界**：
  - `readScope: 'unconstrained-machine'` —— Claude Code 内置只读检索工具在客户端未强行叠加 OS 读路径沙箱时，可读取当前工作区之外本机用户有权读取的文件，因此界面必须保留 `DEFAULT_UNCONSTRAINED_READ_WARNING`。
  - `writeScope: 'ask-each-time'` —— 启用 `--permission-prompt-tool stdio`，工具写操作/命令/交互询问均经 `control_request(subtype: 'can_use_tool')` 转交主机审批；主机处理 `allow-once` 时**严格禁止返回 `updatedPermissions`**，不向客户磁盘写入任何持久免问规则。
- **源码与测试实证**：
  - `electron/native-chat/claude/adapter.ts`：`CLAUDE_PERMISSION_BOUNDARIES`、`handleInboundControlRequest`、`respondApproval`；
  - `electron/native-chat/claude/settings-config.ts`：`writeClaudeSettingsFile`（`0o600` 临时文件）与 `buildClaudeChildEnvironment`（清除父环境 `ANTHROPIC_*` / `CLAUDE_CODE_*` / `IS_SANDBOX`）；
  - `electron/native-chat/claude/adapter.test.ts`：`allow-once` 返回 `{ behavior: 'allow', updatedInput, toolUseID }` 且不含 `updatedPermissions`。

### Claude: acceptEdits (`accept-edits`)

- **线协议映射**：`accept-edits` -> `--permission-mode acceptEdits`。
- **真实边界**：
  - `readScope: 'unconstrained-machine'` —— 读取不设目录白名单沙箱；
  - `writeScope: 'workspace-and-approved'` —— 项目目录及已放行路径内的文件编辑自动放行；命令执行、目录外修改与用户交互确认仍通过 `can_use_tool` 询问；
  - 交互模式（`interactionMode: 'default' | 'plan'`）与权限档位正交：进入 `'plan'` 时临时切至线协议 `'plan'` 仅规划不改代码，但仍追踪并向守卫层 `guard.ts` 上报实际底层权限档位一致性，不允许借由切换 `'plan'` 静默提权。
- **源码与测试实证**：
  - `electron/native-chat/claude/adapter.ts`：`mapPermissionModeToClaudeWire`、`resolveReportedPermissionModeForGuard`；
  - `electron/native-chat/claude/adapter.test.ts`：`interactionMode: 'plan'` 与权限一致性硬闸用例。

### Claude: auto (`auto`)

- **线协议映射**：`auto` -> `--permission-mode auto`。
- **暴露条件（双条件缺一不可）**：
  1. `probe` 会话 `list_models`（或 `initialize`）返回存在启用模型的 `supportsAutoMode === true`；
  2. `get_settings` 中 `effective.permissions?.disableAutoMode`（及 `effective.disableAutoMode`）未禁用。
- **真实边界**：不满足上述双条件时绝不进入 `permissionModes`，从源头避免向客户展示不可用或会被静默降级的选项。
- **源码与测试实证**：
  - `electron/native-chat/claude/adapter.ts`：`detectSupportsAutoMode`、`readSettingsPermissionFlags`、`resolveExposedClaudePermissionModes`；
  - `electron/native-chat/claude/adapter.test.ts`：动态暴露与 `disableAutoMode` 裁剪离线集成用例。

### Claude: bypassPermissions (`full-access`)

- **线协议映射**：`full-access` -> `--permission-mode bypassPermissions`（仅当策略允许 `full-access` 时携带 `--allow-dangerously-skip-permissions`）。
- **裁剪条件**：
  1. `get_settings` 返回 `disableBypassPermissionsMode` 启用禁用时自动剔除；
  2. 非 Windows 平台检测到 `process.geteuid?.() === 0`（经 `getEffectiveEuid` 注入或真机 root）且子进程环境未设置 `IS_SANDBOX`（本适配器净化环境固定清除 `IS_SANDBOX`）时自动剔除；
  3. 仅当策略允许时方可使用；即使在此档位下，`AskUserQuestion` 与 `ExitPlanMode` 收到 `can_use_tool` 仍需等待客户显式回应，绝不盲目放行。
- **权限与进程强杀强一致**：若 CLI 在 `openOrResumeSession`（`initialize.current_permission_mode`）或运行期（每轮首帧 `system/init`、`system/status`、`set_permission_mode`）上报的实际模式与客户端所选不一致（包括 `null`/缺失档位、计划模式未批准退出却回报普通档、静默提权至 `bypassPermissions` 或出现 `dontAsk`），适配器严格 fail-closed 立即触发强杀并报告 `PERMISSION_MODE_UNSUPPORTED`；当客户在计划模式下明确批准 `ExitPlanMode` 后允许工具退出计划态：若 CLI 先回报 `'default'`（询问档位），宿主在不中断会话的前提下自动下发 `set_permission_mode` 恢复原选权限档位，仅当恢复被拒或未确认时安全降级留守「每次询问」并明确通知客户（若回报更宽或非法档位仍严格 fail-closed 强杀）。若 `forceKill`/停轮超时后子进程仍未退出，严禁返回 `stopped: true` / `closed: true`，必须留在残留集合重试并透出 `PROVIDER_RESPONSE_FAILED`（提示「未能停止，请退出星芒后重新打开。」）。
- **配置与重试隔离**：启动参数在 probe 与会话模式下均强制携带 `--setting-sources=` 与 `--strict-mcp-config`，屏蔽项目 `.claude/`、`CLAUDE.md` 与 `.mcp.json`；客户在设置里填的「自定义指令」和「提交代码时不添加 AI 署名」因此也读不到，首页对话由主进程从星芒自己的设置里取出来直接交给它（`session-preferences.ts`：前者随 `initialize` 的 `appendSystemPrompt`，走标准输入，不进命令行；后者写进 `--settings` 那份临时文件），软件自己发起的后台对话不带；子进程环境与 `--settings` 同步注入 `CLAUDE_CODE_MAX_RETRIES=0`、`CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1`、`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` 与 `CLAUDE_CODE_DISABLE_CRON=1` 禁用后台任务与定时唤醒；本机回环网关接入默认 fail-closed 轮次门禁（无活动轮次时拦截所有 `POST` 请求并返回 `403 TURN_NOT_ACTIVE` + `x-should-retry: false`，轮次结束时同步关门、中止在途请求并发送 `stop_task` 清理已登记后台任务），采用 180 秒建连 + 180 秒分片空闲双阶段超时（不设总时长硬封顶）。
- **源码与测试实证**：
  - `electron/native-chat/claude/adapter.ts` & `electron/native-chat/claude/adapter.test.ts`；
  - `electron/native-chat/claude/settings-config.test.ts`、`loopback-gateway.test.ts`、`stream-client.test.ts`、`scripts/native-chat-real-check/claude-real-check.mjs`。
