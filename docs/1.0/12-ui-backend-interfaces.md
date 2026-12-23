# M1-01 界面与后端统一接口契约与假数据说明（第一批：对话、充值与订阅）

- **代码落点**：`xingmang/core/common.ts`、`xingmang/core/chat-contract.ts`、`xingmang/core/billing-contract.ts`、`xingmang/core/mocks/`、`xingmang/core/index.ts`。
- **独立类型检查**：`xingmang/core/tsconfig.json` 已接入根 `npm run typecheck`，严禁引入任何 Node 内置模块、Electron 运行时、渲染层或 `vendor/` 源码。

## 1. 本批（PR 1）交付边界

1. **对话域（`ChatDomainService`）**：
   - 工具与能力发现（`listProviders` / `getProviderOptions`）：由运行时给出厂商列表，区分权限档位 `permissionSupport` 与交互方式 `interactionModeSupport`（`default` / `plan`，与权限严格正交，切换 `interactionMode` 不得连带修改 `permissionMode`；不支持的工具按 `supported: false` 告知）。
   - 对话默认项与失效保护（`getDefaults` / `updateDefaults` / `defaults-changed`）：支持读写默认模型、思考强度、权限档位与交互方式；工具升级导致原默认项失效时通过 `missingNotices` 显式告知，权限档位失效时保守回落到不高于 `ask`，严禁静默提权。
   - 会话摘要与分页（`listConversations` / `getConversation` / `createConversation`）：摘要统一带 `providerId`、`projectLabel`、`updatedAt`、`runState`（`idle` / `running` / `awaiting-answer` / `stopping` / `failed`），支持按厂商过滤与游标分页。
   - 原生应用打开与命令行复制续聊分离（`openInNativeApp` 与 `forkConversationToCli`）：`ChatNativeAppAccessInfo` 提供各自可用性及不可用原因，复制到命令行明确返回独立会话引用并保证原对话保持不变。
   - 三态上下文占用（`ChatContextUsage`）：严格区分 `unknown`（未知）、`window-only`（仅已知 `windowTokens` 且不含百分比）与 `known`（完整已用/上限/百分比与分项明细）。
   - 发消息流式事件、停止响应、权限/问答交互确认与切号重置（`account-scope-reset`）。
2. **充值与订阅域（`BillingDomainService`）**：
   - 按站点返回能力快照（`getCapabilities`）与余额快照（`getBalance`）。
   - 按量充值子域（`topup`）：充值信息、实付试算、收银台独立安全窗口开启与关闭回调、订单列表查询、兑换码兑换、返利转入与开票入口。
   - 订阅子域（`subscription`）：明确区分 `no-subscription`（无可选套餐）、`unsubscribed`（有套餐但未购买）与 `subscribed`（生效中订阅含 `planTitle`、`remainingQuotaStatus`、`remainingAmount`）三态；历史账号不支持调整扣费顺序或余额购订时明确返回 `UNSUPPORTED`，严禁假成功。
3. **内置场景化假后端（`createMockUiBackend`）**：
   - 覆盖 10 种联调场景（`MOCK_UI_SCENARIOS`）：`ready`、`unauthenticated`、`zero-balance`、`no-subscription`、`unsubscribed`、`stale-defaults`、`tool-not-installed`、`context-unknown`、`awaiting-answer`、`failure`，支持 `xm` / `api` 双站与 `windows` / `macos` / `linux` 三平台切换。

## 2. 安全红线与延后范围

- **严格零下放与零字段**：`xingmang/core/` 全目录的类型定义、返回值、事件与源码注释均不包含任何明文凭据字样、单次费用上限或预估字段，也不承载颜色或界面排版配置。
- **零越界**：本批不新增或修改任何主进程 IPC 通道注册（`electron/ipc-contract.ts`、`preload.ts`、`ipc.ts`、`ipc-channel-policy.ts`），也不修改 `vendor/` 下任何文件。
- **第二批（PR 2）继续范围**：账号登录态、CLI 一键安装/接入/撤销与其余业务域接口（含终端、浏览器、自动化等剩余对齐项）将在 PR 2 单独补齐并挂接适配器。
