# M1-02 原生对话各工具权限档位真实读写边界对照表

> 依据 Nova [`#8029911975`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562) 与 [`docs/1.0/11-orca-projects-orchestration.md`](./11-orca-projects-orchestration.md#L136) 硬边界：**未在目标版本上完整实证「普通写文件、执行命令、客户自装 MCP 均先询问」前，严禁界面标「每次询问」(`ask`)、严禁向客户承诺只读沙箱隔离、严禁在代码里用硬编码猜边界。**

## 权限档位真实边界总表

| 工具 (Provider) | 权限档位 (Mode) | 实际能读哪里 (readScope) | 实际能写/执行命令/调工具范围 (writeScope) | 界面诚实风险提示 | 怎么证明的 (源码与实测证据) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `read-only`（只读预设，**不映射为 `ask` /「每次询问」**） | `unconstrained-machine`（无目录沙箱读隔离，可读取当前电脑上的其他目录与文件） | 仅只读工具（拒绝普通写盘）；**DSH 调 MCP 本身不弹窗**，未实证普通写入与客户自装 MCP 均先问客户前**不可标「每次询问」** | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [DSH `read-only` 证据](#deepseek-harness-read-only)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` 不提供 `ask` 档 |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `workspace-write`（映射统一契约 `accept-edits`） | `unconstrained-machine`（无目录沙箱读隔离，可读取当前电脑上的其他目录与文件） | `workspace-only`（**项目目录内直接写文件不弹窗**；命令与受限/越界操作按内置工具与 ACP `session/request_permission` 裁决，**MCP 自身不触发询问**；需补真机全项验证后才可标「每次询问」） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`） | 见下方 [DSH `workspace-write` 证据](#deepseek-harness-workspace-write)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`)** | `danger-full-access`（映射统一契约 `full-access`） | `unconstrained-machine`（不受项目目录边界限制，可读取整台电脑文件） | `unconstrained-machine`（不受项目目录边界限制，可直接写入任意路径、执行命令与调用全部工具，不向客户询问） | **可能读到这台电脑上的其他文件**（`DEFAULT_UNCONSTRAINED_READ_WARNING`，同时提示全机写/执行能力） | 见下方 [DSH `danger-full-access` 证据](#deepseek-harness-danger-full-access)；`electron/native-chat/deepseek/adapter.ts` `DEEPSEEK_PERMISSION_BOUNDARIES` |
| **Codex CLI (`codex`)** | *待后续 M1-02 子任务实测补齐（占位）* | *待核实（需按 `sandbox_mode` 与 OS 沙箱实测）* | *待核实（需实测 `on-request`/`never` + `read-only`/`workspace-write`/`danger-full-access` + 客户 MCP 审批）* | *待补实测结果后填写* | 预留占位（后续 M1-02 Codex 适配器交付时补齐实测证据） |
| **Claude Code (`claude`)** | *待后续 M1-02 子任务实测补齐（占位）* | *待核实（需核实 `Read`/`Glob`/`Grep` 跨目录读限制）* | *待核实（需实测 `default`/`acceptEdits`/`bypassPermissions` 及 `canUseTool` 审批覆盖范围）* | *待补实测结果后填写* | 预留占位（后续 M1-02 Claude 适配器交付时补齐实测证据） |

---

## DeepSeek Harness (`@deepseek-ai/dsh@0.3.0-rc.4`) 分档位证据说明

### DeepSeek Harness: read-only

- **实测结论**：`read-only` 在 `@deepseek-ai/dsh@0.3.0-rc.4` 下**无目录沙箱读隔离**（`readScope: 'unconstrained-machine'`），读取项目外文件路径不会被操作系统/工具沙箱阻断。
- **为什么不能标为「每次询问」(`ask`)**：
  1. `read-only` 会拒写盘而非「每次写入前询问客户单次放行」；
  2. 已有实测（[`11-orca-projects-orchestration.md#L136`](./11-orca-projects-orchestration.md#L136)）已证实 DSH 调用 MCP 工具本身不触发弹窗；
  3. 必须补齐真机全项验证（普通文件写入、命令行执行、客户自装 MCP 服务器三项均会在执行前经 `session/request_permission` 询问客户），才可将 `ask` 纳入支持列表。在此之前，适配器 `permissionModes` 不暴露 `'ask'`，当未显式选定受支持档位时由共享守卫层诚实返回 `PERMISSION_MODE_REQUIRED`。

### DeepSeek Harness: workspace-write

- **对应契约档位**：`accept-edits`。
- **实际边界**：
  - `readScope: 'unconstrained-machine'` —— 与 `read-only` 相同，无 OS 级读路径沙箱隔离，AI 可读取设备上的其他文件，界面必须展示 `DEFAULT_UNCONSTRAINED_READ_WARNING`（「可能读到这台电脑上的其他文件」）。
  - `writeScope: 'workspace-only'` —— 项目目录内的普通写入直接放行不弹窗；需扩权或触发 ACP `session/request_permission` 的操作仅允许单次允许（`allow_once`）或单次拒绝（`reject_once` / `cancelled`），禁用 `allow_always` / `reject_always`。
  - **MCP 提醒**：MCP 工具自身不默认弹窗，因此不可把 `workspace-write` 冒充为「每次询问」。
- **代码落点**：
  - `electron/native-chat/deepseek/adapter.ts` 中 `DEEPSEEK_PERMISSION_BOUNDARIES` 的 `accept-edits` 条目；
  - `electron/native-chat/deepseek/patch-config.ts` 中 `buildDeepSeekAcpEnvironment` 彻底清除继承环境中的 `DSH_PERMISSION_MODE`（Windows 忽略大小写），防止外部环境变量静默提权至 `danger-full-access`。

### DeepSeek Harness: danger-full-access

- **对应契约档位**：`full-access`。
- **实际边界**：
  - `readScope: 'unconstrained-machine'`、`writeScope: 'unconstrained-machine'` —— 不受项目目录沙箱限制，可读写整台电脑文件、执行任意命令并自动批准允许请求，全程不弹窗询问客户。
  - 若会话启动或 `turn-started` 阶段核对到上游实际生效权限与客户所选不一致（例如被提权至 `danger-full-access`），`guard.ts` 立即拒收并关闭会话，返回「实际权限与所选不一致，已关闭这个对话，请重新选择权限。」。
- **代码落点**：
  - `electron/native-chat/deepseek/adapter.ts` 中 `DEEPSEEK_PERMISSION_BOUNDARIES` 的 `full-access` 条目；
  - `electron/native-chat/guard.ts` 会话打开与 `turn-started` 权限一致性硬闸。
