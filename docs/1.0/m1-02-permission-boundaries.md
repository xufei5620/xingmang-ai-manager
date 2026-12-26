# M1-02 原生对话各工具权限档位真实读写边界对照表

> DeepSeek 适配器（PR `#2681` 架构重做）已切换至 `vendor/codexhost` 的独立 `CodexHostWorker` + `native-workspace` 隔离架构。**严格遵循「未完整实证前不夸大边界、不静默降级或升权、绝不伪造用量」红线。**

## 权限档位真实边界总表

| 工具 (Provider) | 权限档位 (Mode) | 实际能读哪里 (readScope) | 实际能写/执行命令/调工具范围 (writeScope) | 界面诚实风险提示 | 怎么证明的 (源码与实测证据) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `ask`（对应 DSH `read-only`） | `unconstrained-machine`（无 OS 目录沙箱读隔离，可读取当前电脑上的其他目录与文件） | `ask-each-time`（`native-workspace` 预设开启原生工具并禁用规则/技能读取与后台重试；写文件、删文件、补丁与执行命令均在执行前触发单次审批，拒绝则不落盘） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [DSH `read-only` 证据](#deepseek-harness-read-only)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `accept-edits`（对应 DSH `workspace-write`） | `unconstrained-machine`（无目录沙箱读隔离，可读取当前电脑上的其他目录与文件） | `workspace-only`（工作区目录内普通写入与工作区内命令直接放行，越界写入/提权操作触发宿主单次审批，且禁用永久允许） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [DSH `workspace-write` 证据](#deepseek-harness-workspace-write)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `full-access`（对应 DSH `danger-full-access`） | `unconstrained-machine`（不受项目目录边界限制，可读取整台电脑文件） | `unconstrained-machine`（不受项目目录边界限制，可直接写入路径、执行命令与调用工具） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [DSH `danger-full-access` 证据](#deepseek-harness-danger-full-access)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` |
| **Codex CLI (`codex`)** | *待后续 M1-02 子任务实测补齐（占位）* | *待核实（需按沙箱模式与 OS 沙箱实测）* | *待核实（需实测权限档位组合及 MCP 审批）* | *待补实测结果后填写* | 预留占位（后续 M1-02 Codex 适配器交付时补齐实测证据） |
| **Claude Code (`claude`)** | *待后续 M1-02 子任务实测补齐（占位）* | *待核实（需核实跨目录读限制）* | *待核实（需实测权限档位及 `canUseTool` 审批覆盖范围）* | *待补实测结果后填写* | 预留占位（后续 M1-02 Claude 适配器交付时补齐实测证据） |

---

## DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`) 分档位与隔离说明

### DeepSeek Harness: read-only

- **对应契约档位**：`ask`（未传显式权限档位时由 worker 与守卫层拒绝启动，返回 `PERMISSION_MODE_REQUIRED`）。
- **实际边界与实测机制**：
  - `readScope: 'unconstrained-machine'` —— DSH 在本机运行不提供 OS 级读路径沙箱隔离，界面必须始终展示 `DEFAULT_UNCONSTRAINED_READ_WARNING`（「可能读到这台电脑上的其他文件」）。
  - `writeScope: 'ask-each-time'` —— `native-workspace` 模式启用 `tool-fs`、`tool-pwsh`、`tool-bash`、`tool-todo`、`tool-ask-user` 与 `plan-mode`，禁用 `agent-instructions`、`skill-filesystem`、`tool-skill`、`llm-retry` 及遥测插件并覆盖官方预设；在 `read-only` 下，写文件、删除、补丁与执行命令前均通过宿主发起单次审批，拒绝则零改动；审批载荷携带真实工具名、`callId` 与解析后的参数摘要。

### DeepSeek Harness: workspace-write

- **对应契约档位**：`accept-edits`。
- **实际边界**：
  - `readScope: 'unconstrained-machine'` —— 保留诚实提示「可能读到这台电脑上的其他文件」。
  - `writeScope: 'workspace-only'` —— 工作区目录内正常读写放行，越界与提权操作仍须单次确认。

### DeepSeek Harness: danger-full-access

- **对应契约档位**：`full-access`。
- **实际边界**：
  - `readScope: 'unconstrained-machine'`、`writeScope: 'unconstrained-machine'` —— 不受工作区目录限制。

### 附件、提问、重试与凭据隔离

- **附件沙箱 containment**：每会话分配受 `allowedAttachmentDir` 约束的独立目录（非 Windows 预解析真实临时根目录），经 `assertNoReparseComponents` 与 `readBoundedFile` 检查无符号链接/联接/硬链接（`nlink === 1`）、普通文件且 `<= 10 MB`，支持图片 base64 与二进制文件上传；携带 `skillIds` 时显式拒绝并返回 `SKILL_UNSUPPORTED`。
- **交互提问不代填**：宿主桥接 `questionRequest` / `respondQuestion`；用户跳过时不编造默认值，向 DSH 诚实取消。
- **零重试与分段超时**：回环网关采用「180 秒连接超时 + 180 秒分片空闲超时」，并在 `cordis` patch 与模型配置双重禁用重试（`llm-retry` + `retryPolicy: { mode: 'normal', maxRetries: 0 }`），同时校验 `POST` 请求体模型字段匹配。
- **轮次活动门禁与单附件上限**：回环网关仅在用户主动发起的当前轮次进行中放行 `POST /v1/chat/completions`，轮次未开始、已完成、停止或失败后本机直接返回 `403 TURN_NOT_ACTIVE`（`x-should-retry: false`），并禁用 `goal` / `goal-round-driver` / `command-goal` / `tool-goal` / `tool-schedule` 及将 `tool-jobs` 配置为 `completionDelivery: "quiet"`；单附件上限收口为 10 MB（匹配 16 MB 本机回环请求体与 base64 开销），超限返回 `ATTACHMENT_LIMIT_EXCEEDED`。
- **凭据与真实用量**：真实中转密钥仅保存在主进程回环网关中，通过 `Authorization` 动态注入上游，绝不写入 DSH 配置或环境变量；用量过滤全 `0` 占位，未知则省略。
