# M1-02 Codex 原生对话权限档位真实读写边界说明

> 依据 Nova 与 M1-02 权限诚实边界约束：**在尚未完整实证「全机读路径受操作系统沙箱阻断」前，两档 `readScope` 均诚实标注为 `unconstrained-machine` 并向客户展示 `DEFAULT_UNCONSTRAINED_READ_WARNING`（「可能读到这台电脑上的其他文件」）；不向客户承诺沙箱读隔离，也不暴露无法由 Codex 策略一对一保证的 `accept-edits` 或 `auto` 档位。**

## Codex 权限档位真实边界总表

| 工具 (Provider) | 权限档位 (Mode) | 实际能读哪里 (readScope) | 实际能写/执行命令/调工具范围 (writeScope) | 界面诚实风险提示 | 怎么证明的 (源码与实测证据) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Codex CLI (`codex app-server`)** | `ask`（默认，映射 `approvalPolicy: "on-request"` + `workspace-write`） | `unconstrained-machine`（无跨目录读隔离；**沙箱内只读命令不会逐条弹窗询问**，AI 仍可读取这台电脑上的其他文件） | `workspace-only`（`writableRoots` 仅限当前 `projectFolder`，`networkAccess: false`，`approvalsReviewer: "user"`；项目外写文件、联网与高风险执行触发单次确认，禁止 `acceptForSession` 与 `scope: "session"`） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`，同时提示沙箱内只读命令不逐条弹窗） | 见下方 [Codex `ask` 源码与测试证据](#codex-ask)；`electron/native-chat/codex/adapter.ts` `CODEX_PERMISSION_BOUNDARIES` 与 `electron/native-chat/codex/adapter.test.ts` |
| **Codex CLI (`codex app-server`)** | `full-access`（映射 `approvalPolicy: "never"` + `danger-full-access`） | `unconstrained-machine`（不受项目目录边界限制，可读取整台电脑文件） | `unconstrained-machine`（不受项目目录边界限制，可直接写入任意路径、执行命令与联网，不再逐条询问） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`，同时提示全机读写执行能力） | 见下方 [Codex `full-access` 源码与测试证据](#codex-full-access)；`electron/native-chat/codex/adapter.ts` `CODEX_PERMISSION_BOUNDARIES` 与 `electron/native-chat/codex/adapter.test.ts` |

---

## Codex CLI (`codex app-server`) 分档位源码与测试实证

### Codex: ask (`on-request` + `workspace-write`) {#codex-ask}

- **对应契约档位**：`ask`（默认安全档位；Codex 适配器仅暴露 `['ask', 'full-access']`，不暴露 `'accept-edits'` 与 `'auto'`）。
- **底层下发参数**：
  - 启动 `-c` 覆写：`sandbox_workspace_write.network_access=false`、`sandbox_workspace_write.writable_roots=[]`、`features.goals=false`，并显式设置 `model_providers.<provider>.request_max_retries=0` 与 `stream_max_retries=0`，禁止 Codex 在上游 500/403/断流后自动重试造成重复扣费（见 `electron/native-chat/codex/launch-config.ts` `buildCodexLaunchPrefixArgs`）。
  - `thread/start` / `thread/resume`：`approvalPolicy: "on-request"`、`approvalsReviewer: "user"`、`sandbox: "workspace-write"`，并通过 `config` 关闭 `features.apps` / `features.plugins` / `features.goals` 及压平 `sandbox_workspace_write`。
  - 每轮 `turn/start`：`approvalPolicy: "on-request"`、`approvalsReviewer: "user"`、`sandboxPolicy: { type: "workspaceWrite", writableRoots: [projectFolder], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }`。
  - **额外放行说明**：选「每次询问」时，因 `excludeTmpdirEnvVar: false` 与 `excludeSlashTmp: false`，系统的临时文件夹也能直接写；客户以前在 Codex 自己的客户端里点过「总是允许」的命令不会再问。
- **为什么 `readScope` 诚实标为 `unconstrained-machine`**：
  - `on-request` + `workspace-write` 仅限制写目录范围与默认禁用出站联网；**在沙箱范围以内的只读命令和读取操作不会每次弹窗询问用户**，且部分平台/未开启强沙箱条件下仍可读取项目目录之外的其他文件。因此界面必须显示 `DEFAULT_UNCONSTRAINED_READ_WARNING`。
  - Windows 上的沙箱约束较弱，不保证每次联网都先问。遥控、自动任务、分工、群聊用的“每次写文件都先问”在 Windows 上改用 `approvalPolicy: "untrusted"`，每条命令都先问。
- **单次审批、反问客户与 fail-closed 防提权校验**：
  - `assessAppliedCodexPermission` 与 `electron/native-chat/guard.ts` 在 `thread/start`、`thread/resume` 与每次 `thread/settings/updated` 均执行严格 fail-closed 核验：缺字段、非对象、`approvalsReviewer !== 'user'`、`networkAccess !== false` 或越界 `writableRoots`（经 `realpathSync.native` / `\\?\` 剥离 / `/private` 规范化后不在项目目录内）一律判失配并强杀子进程（`forceKill(timeoutMs)` 限时必抛错，不吞错）。在 Windows 未启用系统沙箱时，真实 Codex 在 `thread/start` 可能收紧回报 `readOnly (networkAccess: false)`，因严格窄于 `workspaceWrite` 而放行。
  - `thread/resume` 与 `thread/start` 同步校验 `cwd` 与当前项目目录匹配；恢复时缺失或错目录立即拒收。
  - `respondApproval` 覆盖 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`execCommandApproval`、`applyPatchApproval`、`item/permissions/requestApproval`、`mcpServer/elicitation/request` 全部 6 类单次授权请求：仅允许单次 `accept`/`approved`/`decline`/`denied`，严禁 `acceptForSession` 与 `persist: 'session'`，`permissions` 固定 `scope: 'turn'`。
  - `item/tool/requestUserInput` 走共享「AI 反问客户」通道（`question-requested` / `respondQuestion`）：跳过或未答题目绝不代填推荐项或默认值，无题号直接回 `{ answers: {} }`。
- **附件、技能、用量、搜索与双阶段超时**：
  - 回环网关使用连接超时（180s）与分片空闲超时（180s），移除 2 分钟总响应时长封顶；默认关闭并在仅在客户主动发起的那一轮进行中通过 `LoopbackTurnGate` 放行转发，轮次结束/停止/失败后本机直接拒绝（403 `TURN_NOT_ACTIVE`），主轮次结束时同步中断未完成的子代理轮次；
  - 转发 Codex/OpenAI 协议头（`x-openai-*`、`x-codex-*`、`x-client-request-id`、`session-id`、`thread-id`、`originator`）并回传 `x-codex-turn-state`，开放 `/v1/alpha/search`（不计入轮次用量且搜索失败不拖垮主轮次）；
  - 保留用户原 `config.toml` 中区分大小写的自定义 `OpenAI` 服务商表名，确保与老客户历史对话连续；
  - 附件一律经主进程 `resolveAttachment`（按 `attachmentId` 读取），`$skillId` 与 `modelId` 均在设置活动轮次前完成校验，协议 `thread/tokenUsage/updated` 优先于网关旁路用量。

### Codex: full-access (`never` + `danger-full-access`) {#codex-full-access}

- **对应契约档位**：`full-access`（高风险放开档位，绝不作为默认值自动回落目标）。
- **底层下发参数**：
  - `thread/start` / `thread/resume`：`approvalPolicy: "never"`、`sandbox: "danger-full-access"`；
  - 每轮 `turn/start`：`approvalPolicy: "never"`、`sandboxPolicy: { type: "dangerFullAccess" }`。
- **实际边界**：
  - `readScope: 'unconstrained-machine'`、`writeScope: 'unconstrained-machine'` —— 不受项目目录沙箱约束，可执行命令、联网并读写整台电脑上的文件且不再逐条向客户确认。
- **隔离与凭据边界**：
  - 子进程继承环境经 `buildCodexLaunchEnv` 净化（清除 `OPENAI_*`、`XINGMANG_CODEX_LOOPBACK_TOKEN`、`CODEX_*` 危险覆写及常见三方密钥），仅注入一次性回环令牌与 `NO_PROXY`/`no_proxy`；真实账户凭据全程滞留主进程 `127.0.0.1` 回环代理，绝不写入 `config.toml` 或 `auth.json`。
