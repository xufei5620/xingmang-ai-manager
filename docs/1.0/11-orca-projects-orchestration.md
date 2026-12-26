# M0-15 · Orca 应用里的项目、主会话派活、分屏和传话（1.0 设计契约）

> 派活改由星芒主进程做，以 [18-teamwork.md](./18-teamwork.md) 为准。

- **任务编号**：`M0-15`
- **责任人**：`G · Gemini (Antigravity)`
- **复核人**：`W · Codex · Windows`
- **目标分支**：`v1-orca`（基线 `7e4cb757f`，内置 `vendor/orca` `v1.4.316`）
- **依据文档与裁定**：
  - [M0-15 题目、10 项要求与 Linux 实测补录](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007107495)（含 2026-12-24 04:22、04:27 与 04:45「星芒程序接管派活/交结果、实测报错 6 条与 M1-02c 进度」更新）
  - [Linux 实测与同文件防覆盖提示](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007535571)、[04:27 派活落点与返工更正](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007655696)、[M1-11 一家 AI 断了换一家接着做](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007961465)、[04:45 增补通知](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008198310)、[M1-02c 第 8 项 Windows 24 条返工实测补报](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008700252)
  - [Nova 复核与新裁定（2622-9 / 2622-10 / DeepSeek MCP 与同秒归属）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010039321)、[Nova 补充裁定（主会话自改文件与断网/402 分流）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010704163)、[Nova `2622-11` 四条裁定](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8011589739)、[Nova `2622-10` 统一裁定](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8011617453)、[W `M1-02` 实测（`#8011926268`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8011926268)、[Nova 重放放行裁定（`#8012046744`）](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8012046744)与 [W `M1-02` 重放核验（`#8012173096`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8012173096)
  - 规格基线：[`docs/XINGMANG-AI-1.0-SPEC.md`](https://github.com/xufei5620/xingmang-ai-manager/blob/377c7d84/docs/XINGMANG-AI-1.0-SPEC.md) 及 [M0-14（PR `#2618` `168c3ed7`）](https://github.com/xufei5620/xingmang-ai-manager/pull/2618)（含 `2618-7`、`2618-8`）
  - 已并入基线契约：[docs/1.0/04-storage-and-i8-contract.md](./04-storage-and-i8-contract.md)、[docs/1.0/05-cloud-configs-schema.md](./05-cloud-configs-schema.md)、[docs/1.0/06-mcp-and-remote-control.md](./06-mcp-and-remote-control.md)、[docs/1.0/07-orca-debrand-checklist.md](./07-orca-debrand-checklist.md)
  - 并行接口契约：[M1-01 第 1 个 PR（PR `#2620`）](https://github.com/xufei5620/xingmang-ai-manager/pull/2620) 中的 `docs/1.0/12-ui-backend-interfaces.md`

---

## 0. 范围与三条硬边界

1. **只定功能与规则，不定页面布局、导航位置与配色**：本文所有分屏、列表、按钮和提示均只定义触发条件、状态含义与约束规则；具体页面排版、导航入口位置和视觉配色以 Alex 选定的界面设计为准。
2. **复用 Orca 现成引擎，不另造并行系统**：主会话派活放到 Orca 应用的项目里使用，**星芒首页不展示派活功能，也不单设入口**；Orca 已挂起的 `experimentalOrchestrationPanel` 保持关闭（[`default-experimental-settings.ts#L23`](../../vendor/orca/src/shared/settings/default-experimental-settings.ts#L23)，[`ExperimentalPane.fixture.tsx#L19-L26`](../../vendor/orca/src/renderer/src/components/settings/advanced/ExperimentalPane.fixture.tsx#L19-L26)）。每节严格区分「Orca 已有机制」「Orca 局限/缺口」「星芒 1.0 适配规则」。
3. **计费展示与公开仓红线**：**界面严禁出现预估费用与「最多花多少」上限设置**；后台既有确认、限额与防重复扣费保护在 Alex 另定前一条不放宽。所有路径引用均为仓库相对路径，零密钥、零本机用户名路径、零竞品名与价格；权限条款只写涉及文件与应达到的行为，不展开利用细节。

---

## 1. 项目和会话

### 1.1 按项目分组与展开收起

- **复用 Orca 已有模型**：
  - Git 仓库项目与普通文件夹统一由 `Repo`（`kind: 'git' | 'folder'`，[`repo-types.ts#L16,L44-L57`](../../vendor/orca/src/shared/repository/repo-types.ts#L16)）和 `FolderWorkspace`（[`folder-workspace-types.ts#L18-L64`](../../vendor/orca/src/shared/folder-workspaces/folder-workspace-types.ts#L18-L64)）表达，可归入 `ProjectGroup`（[`project-group-types.ts#L2-L21`](../../vendor/orca/src/shared/project/groups/project-group-types.ts#L2-L21)）。
  - 侧栏分组、单组折叠与全部展开/收起复用 `planSidebarRows`（[`sidebar-row-plan.ts#L102-L250`](../../vendor/orca/src/shared/sidebar-list/sidebar-row-plan.ts#L102-L250)）、折叠键命名（`project-group:<id>` / `repo:<id>` / `project:<id>` / `lineage:...`，[`group-keys.ts#L7-L45`](../../vendor/orca/src/shared/sidebar-list/sections/group-keys.ts#L7-L45)）、[`SectionHeader.tsx#L159-L172`](../../vendor/orca/src/renderer/src/components/sidebar/worktree-list/rows/SectionHeader.tsx#L159-L172) 与全展全收控制（[`project-collapse-all.ts#L9-L53`](../../vendor/orca/src/renderer/src/components/sidebar/worktree-list/listing/project-collapse-all.ts#L9-L53)）。
  - 当有定向传话指向处于折叠组内的会话时，复用 `useEffectiveCollapsedGroups`（[`use-collapsed-groups.ts#L18-L102`](../../vendor/orca/src/renderer/src/components/sidebar/worktree-list/listing/use-collapsed-groups.ts#L18-L102)）临时展开其父分组以便定位。
- **账号与来源隔离（对齐 M0-14 §5.1 L3）**：项目下的会话列表按当前登录的 `(siteId, userId)` 及允许的计费来源投影过滤；切换星芒账号后，星芒列表、搜索与继续入口不显示上一个账号的历史会话。

### 1.2 子会话挂在主会话下面

- **Orca 已有现状与 1.0 差异**：
  - Orca 在工作区层级通过 `WorktreeLineage` 与 `buildLineageRowProjection` 把子 worktree 折叠缩进到父 worktree 下（[`lineage-types.ts#L38-L64`](../../vendor/orca/src/shared/worktree/lineage-types.ts#L38-L64)、[`workspace-lineage-graph.ts#L69-L131`](../../vendor/orca/src/shared/worktree/lineage/workspace-lineage-graph.ts#L69-L131)、[`lineage-row-projection.ts#L61-L200`](../../vendor/orca/src/renderer/src/components/sidebar/worktree-list/listing/lineage-row-projection.ts#L61-L200)）；在主会话内部通过底部停靠列表 `WorkerDockRoster` 展示直属子任务与状态（[`WorkerDockRoster.tsx#L51-L250`](../../vendor/orca/src/renderer/src/components/native-chat/tools/tasks/dock/WorkerDockRoster.tsx#L51-L250)、[`WorkerDockRow.tsx#L32-L259`](../../vendor/orca/src/renderer/src/components/native-chat/tools/tasks/dock/WorkerDockRow.tsx#L32-L259)），嵌套上限默认 `NESTED_WORKER_MAX_DEPTH_DEFAULT = 4`（[`nested-worker-depth.ts#L9-L25`](../../vendor/orca/src/shared/orchestration/workers/nested-worker-depth.ts#L9-L25)）。
  - 但 **1.0 默认同项目文件夹新开子会话、不建 Git 副本**（见 §10），所以同一目录里的主/子会话在 Orca 原生侧栏会并排落入同一个工作区，工作区血缘树无法区分主子对话层级。
- **1.0 适配规则**：
  - 星芒后端视图层基于 Orca 编排数据库（Run、Task 与 Dispatch 归属记录）投影出**主会话 → 子会话树**：同一项目下，由主会话新开的子会话收在对应主会话条目下方，支持随主会话收起与展开；主会话条目上汇总显示运行中、等待你确认与异常子会话计数。
  - 若某任务经客户点名关联到本项目内**已有对话**，在主会话下方同样挂出一行子任务入口（标注「已关联本项目已有对话」），点击可跳到该任务详情或原对话，同时保留该已有对话原本所属的历史身份与记录。

### 1.3 点开看、直接插话与防误关保活

- **点开看**：点击主会话下的任意子会话条目，复用 `openWorkerDockRow`（[`worker-dock-open.ts#L44-L62`](../../vendor/orca/src/renderer/src/components/native-chat/tools/tasks/dock/worker-dock-open.ts#L44-L62)）→ `openOrchestrationDispatch`（[`open-agent-message-sender.ts#L168-L300`](../../vendor/orca/src/renderer/src/lib/agent-session/open/open-agent-message-sender.ts#L168-L300)），打开或聚焦该子会话的原生聊天或终端窗格；若临时子会话已自动关闭、宿主无存活窗格，则直接展开其最终汇报与结束原因（[`worker-dock-open.ts#L87-L107`](../../vendor/orca/src/renderer/src/components/native-chat/tools/tasks/dock/worker-dock-open.ts#L87-L107)）。
- **直接插话**：客户打开子会话后就是常规可交互会话，可以直接输入追加消息、发送或按快捷键在运行中纠偏插话（[`native-chat-composer-types.ts#L109-L110`](../../vendor/orca/src/renderer/src/components/native-chat/composer/native-chat-composer-types.ts#L109-L110)、[`use-native-chat-composer-keydown.ts#L46-L47,L170-L188`](../../vendor/orca/src/renderer/src/components/native-chat/composer/editor/use-native-chat-composer-keydown.ts#L46-L47)）。
- **补齐 Orca 自动关闭保活缺口**：
  - Orca 新开子会话完成回报（`worker_done`）后，默认按 `autoReleaseAt` 约 `2 分钟`（`WORKER_AUTO_CLOSE_GRACE_MS = 2 * 60_000`，[`worker-auto-close.ts#L56`](../../vendor/orca/src/shared/orchestration/workers/worker-auto-close.ts#L56)、[`orchestration-worker-specs.ts#L157`](../../vendor/orca/src/cli/specs/orchestration-worker-specs.ts#L157)）自动关闭窗格；而 Orca 当前代码里 `orchestration.workerTerminalUserInput` 与 `orchestration.workerChatTouch` 已被改成 no-op（[`worker-keep-open.ts#L62-L85`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-keep-open.ts#L62-L85)），仅显式点击保持打开才写 `retained_reason = 'user_kept'`（[`worker-terminal-user-keep.ts#L52-L79`](../../vendor/orca/src/main/runtime/orchestration/db/worker-terminal/worker-terminal-user-keep.ts#L52-L79)）。
  - **1.0 规定**：
    1. 客户点名复用的原有会话，**永不**套用 `autoReleaseAt` 自动关闭；
    2. 系统新开的临时子会话顶部明确显示「完成后自动收起，也可保留」状态（复用 [`NativeChatWorkerAutoCloseBanner.tsx#L10-L37`](../../vendor/orca/src/renderer/src/components/native-chat/worker-lifetime/NativeChatWorkerAutoCloseBanner.tsx#L10-L37)）；**只要客户亲自在该子会话里发过至少一条消息（直接插话），星芒主进程自动调用 `workerKeepOpen` 取消自动关闭倒计时**，避免客户正打字时窗口突然关掉，之后仍允许客户手动取消保留。

---

## 2. 派活的一次完整过程

### 2.1 运行底座与必填校验

- **Orca 编排方式与 1.0 接管**：Orca 已退役早期的内置自动总控循环 `orchestration.run` / `runStop`（[`orchestration-rpc-contract.ts#L50-L54`](../../vendor/orca/src/shared/orchestration/orchestration-rpc-contract.ts#L50-L54)、[`orchestration-contract-fence.ts#L25-L41`](../../vendor/orca/src/main/runtime/rpc/orchestration/compatibility/orchestration-contract-fence.ts#L25-L41)），原生靠主/子会话 AI 自己执行 `orca` 命令调 [`orchestration.ts#L19-L34`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/orchestration.ts) 的 RPC 与 SQLite 状态机（[`orchestration-records.ts#L24,L26,L43,L116`](../../vendor/orca/src/main/runtime/orchestration/db/orchestration-records.ts#L24)、[`worker-dispatch-state.ts#L2-L11`](../../vendor/orca/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-state.ts#L2-L11)、[`lifecycle-transition.ts#L72-L100`](../../vendor/orca/src/main/runtime/orchestration/db/lifecycle-transition.ts#L72-L100)）。**1.0 仍复用 Orca 底层状态机、任务与邮箱库，但 AI 不再跑 `orca` 命令行**，统一改走 §2.3 的星芒专用本机 MCP 工具，由星芒主进程程序真正去调 Orca。
- **硬规则（Linux 实测补录 1）——派活内容必须写全，缺了就不派**：
  - 子会话启动时收到的 preamble（[`worker-dispatch-preamble.ts#L123-L160`](../../vendor/orca/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts#L123-L160)）只包含任务说明与任务要求，**子会话不知道主会话之前聊过什么**。
  - **1.0 强制门禁**：任何派活任务在提交任务清单及由星芒主进程调 Orca `worker-start` / `taskCreate` 前，由星芒主进程校验必填三要素，缺任何一项直接拦截退回、禁止发出：
    1. **明确目标（`goal`）**：这次要产出或验证什么结果；
    2. **具体要求与验收标准（`requirements`）**：约束条件、边界、不可修改项与完成凭证；
    3. **相关文件或目录范围（`targetFiles` / `writeScope`）**：需要读取或预计修改的文件/目录（纯只读调研需显式标为 `readonly`）。

### 2.2 全流程九阶段（每一步客户看到什么、能做什么）

| 阶段 | 系统与 Orca 动作 | 客户看到什么 | 客户能做什么 |
| :--- | :--- | :--- | :--- |
| **1. 规划** | 主会话 AI 读取项目上下文与已有工具/可用来源，分析需求并拆解子任务 | 主会话持续流式输出拆解思路与执行计划说明；主会话可正常中途停止 | 可打断补充需求、指明想用的 AI 或项目里已打开的指定会话 |
| **2. 列任务（前置确认）** | **【Nova 定的，Alex 可随时改】** 主会话通过专用工具 **`提交任务清单`** 提交结构化清单（自身无法直接开子会话）；**主会话自己要改的文件也必须作为一行写进同一份清单**。每项可单独设置「**只许改列出的文件**」（**默认不勾**；客户需求里明确限定只改某些文件时，主会话提交清单时替该项勾上）。提交时星芒主进程预先核查每个 AI 的本地安装状态、可用来源与含主会话自改文件在内的写范围冲突（每项标清编号、负责方与 AI 厂商、安装状态、计费来源、工作方式默认「当前目录新开」或「点名已有会话」、先后依赖、目标、预计改动文件与是否锁范围） | 一张清晰的「待确认派活清单」，列出要开几个子会话（及主会话自己要改哪些文件）、各自负责哪块、是否可并行、谁等谁、各自扣哪里、每项可选的「只许改列出的文件」开关，以及**尚未安装需要安装或改选的 AI** | ① **确认并开始派活**（点击即授权本次派活，后续专用工具不再另外弹窗；仅在 §2.3.2 列明的 **6 种情况**才再停下等客户点）；<br>② **调整清单**（换某项 AI、现场补装、改要求、指定点名会话、删减/重排依赖、勾选/取消某项「只许改列出的文件」）；<br>③ **取消派活**（零子会话创建、零额外调用） |
| **3. 开子会话** | 客户确认后，由星芒主进程对**互不重叠且无前置依赖**、且满足并行与监控条件的任务核验工具已安装、当前账号/来源、三要素与写锁后，**默认在同项目文件夹并行**代调 Orca `workerStart` 创建子会话（或送入客户点名会话），并签发绑定本子会话的独立临时令牌 | 主会话下依次挂载子会话条目，状态从「准备中」变为「运行中」；每项标清 AI 与扣费来源 | 可点开任意子会话实时观看过程、切换到分屏同屏对照、或直接暂停/取消某项 |
| **4. 有先后的排队** | 两类任务自动入队：① 清单显式声明先后依赖（`taskCreate --deps`，[`task-store.ts#L64-L71,L215-L240`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-store.ts#L64-L71)）；② **星芒主进程检测到写范围重叠（含主会话自改文件）、监控不可用/溢出或引擎做不到安全补留后强制串行排队**（见 §10.2）。前置完成且经检查签发本轮验收通过回执后，由星芒主进程按 §10.2 触发下一项（[`task-start-claim.ts#L19-L31`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L19-L31)） | 排队中任务在列表中明示「排队中 · 等待 #<前置编号/主会话>（及具体文件）完成后开始」，不占用终端或聊天并发窗口 | 可点开排队详情、临时调整排队项要求、或取消尚未启动的排队任务 |
| **5. 中途提问与审批** | ① 业务澄清：子会话调专用工具 **`提问`**（底层对应 `orchestration.ask`，[`ask-methods.ts#L27-L210`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/ask-methods.ts#L27-L210)）挂起等待；不触及 §2.3.2 规定的 6 种客户停顿情况时，**主会话经受控工具 `处理子任务`（`action: '答复提问'`）由宿主核验 `(runId, taskId, dispatchId, round, questionId, coordinatorSessionId)` 单次回执后直接 `reply`（[`reply-method.ts#L48-L234`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/reply-method.ts#L48-L234)）唤醒子会话（全程明示主会话答复内容，客户可随时插话接管）**；若问题涉及权限、换 AI/改计费来源、超出清单文件或主会话请求拍板，则停在界面等客户点选（**绝不让 AI 跑 `orca reply` 命令、绝不把普通聊天正文当成正式回复**）；<br>② 权限审批：严格按 §9 **仅限客户本人批准**（[`worker-approval-access.ts#L38-L65`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/access/worker-approval-access.ts#L38-L65)） | 需要你定夺的问题或权限确认在主会话醒目提醒，对应子会话标「等待你确认」；主会话已自动答复的常规提问在时间线明示问题与答复详情 | 常规业务答复可随时查看或直接插话纠正；涉及权限或 6 种情况的提问直接在卡片或终端点击允许/拒绝（Windows/WSL/SSH 终端权限跳转对应窗格亲自确认，见 §9） |
| **6. 交回结果** | 子会话调用专用工具 **`交回结果`**（由星芒主进程仅核验本人令牌后写入当前任务结算 `settleWorkerReportInTransaction`，[`worker-report-settlement.ts#L75-L250`](../../vendor/orca/src/main/runtime/orchestration/db/dispatch-context/worker-report-settlement.ts#L75-L250)），关闭该次未结问题、标注结束态并自动唤醒主会话；**若子会话结束却没调用 `交回结果`**，星芒用它最后一段助手回复顶上并标明**「没有正式交回」** | 该子会话状态变为「已交回（待主会话检查）」「已结束（没有正式交回）」或「已失败」；未插话的新开临时子会话显示 2 分钟后自动收起倒计时（可随时点保留） | 可点开子会话查看完整聊天或终端记录，点击「保留窗口」防止自动关闭 |
| **7. 主会话检查与 `处理子任务` 回执** | ① 子会话交回或主会话轮到自己的自改行准备收尾后，主会话通过专用工具 **`查进度`**（严格只读，含各任务补记的项目内清单外文件）核对改动范围与验证证据；<br>② **主会话通过专用工具 `处理子任务` 提交本轮决定（对子任务选 `通过`/`退回` 附具体要求；对自己这一行仅可用 `通过` 结束自己这一行）——或由客户直接在卡片点选**——一律由星芒宿主按当前等待项构建并校验绑定 `(runId, taskId, dispatchId, round, coordinatorSessionId)` 的一次性回执。若任务未勾「只许改列出的文件」且改了清单外空闲文件，`通过` 时**必须附带这些多改文件的理由**，否则宿主拒收；主会话这一轮说完话却未结束自己的自改行时，宿主先提醒一次，再不结束则交界面问客户要不要继续；<br>③ 每次均明示「谁做的决定 + 理由」；**普通聊天文本（包括只说「做完了」）、子任务输出正文、旧/已处理回执、以及 Orca `ready` 状态一概不能替代本轮验收回执** | 正常串行或无异常时主会话自动核查（及自改收尾）并放行下游，界面实时呈现「已由主会话验收通过 · <理由>」或「第 N 轮自动退回重做」，多改的清单外文件同步标出；遇 6 种停止条件或主会话经 1 次提醒仍未收尾时弹出明确操作卡片等客户点选 | 可点开子会话、多改文件或 Diff 抽查；即使主会话已判通过或正在重做，**客户随时可以停止、改判退回原会话重做或插话接管** |
| **8. 退回重做** | ① Orca 无独立 `reject` RPC，无论主会话经 `处理子任务(退回)` 发起（**同一任务自动退回最多 `2` 次**）还是客户手动退回，**均通过 `send --to dispatch:<id>` 发回原来那个子会话，不另开**（[`worker-follow-up.ts#L73-L168`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up.ts#L73-L168)）；<br>② **必须拆开「启动失败」与「重开成功但正式交回被拒」，并拦停无编号/降级新开**：<br>　- 核对 [`worker-follow-up-choice.ts#L60-L154`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/follow-up/worker-follow-up-choice.ts#L60-L154)、[`worker-follow-up.ts#L113-L151`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up.ts#L113-L151) 与 [`worker-start-agent-placement.ts#L107-L136`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-start-agent-placement.ts#L107-L136)，以及 W 在 [Windows 24 条实测](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008700252) 发现的实码缺口（[`worker-terminal-resource-store.ts#L125-L151`](../../vendor/orca/src/main/runtime/orchestration/db/worker-terminal/worker-terminal-resource-store.ts#L125-L151) `ORDER BY updated_at DESC LIMIT 1` 与 [`worker-report-admission.ts#L36-L52`](../../vendor/orca/src/main/runtime/orchestration/workers/reports/worker-report-admission.ts#L36-L52) `workerReportRefusal`）：<br>　- **原生聊天**：三家关闭后均能重新打开原会话并收到返工要求，但**当新旧两次归属落在同一秒时 `5/5` 正式交回被拒**（跨秒 `7/7` 成功）。**Nova 已指定由 G 在 `M1-10` 内修复（落地时同步记入 `docs/upstreams.md`）**：按 `dispatchId` 精确匹配本轮仍有效的归属而非 `updated_at DESC LIMIT 1`，同时保留身份核验；**正式交回未确认时因重开已执行，绝不把整项任务自动重做一遍——必须保留已完成成果、暂缓启动下游**。<br>　- **内置终端**：三家有可用会话编号时均构造续聊命令（Linux 已实测 Claude/Codex）；**缺会话编号时会降级新开并带上上次任务和汇报，绝不能称作「原对话」，且遇 `started_fresh` 或缺编号降级新开前必须由星芒拦停（`effectsApplied: false`）征得客户确认**后再启动，新开后仍保留逻辑 `taskId` 与本轮 `dispatchId` 关联；<br>③ 若返工恰好碰上子会话正在执行自动关闭（[`orchestration-worker-specs.ts#L46`](../../vendor/orca/src/cli/specs/orchestration-worker-specs.ts#L46) 拒绝），**仅当回执明确证明本次返工尚未启动（`effectsApplied: false`）时**隔 **1~2 秒自动重发一次，且严格只重发这一次**，状态不明禁止重试；还不行立即报告客户；沿用 `DISPATCH_CIRCUIT_BREAK_FAILURES = 3`（[`dispatch-circuit-breaker.ts#L1`](../../vendor/orca/src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts#L1)），主会话经 `处理子任务` 自动退回同一子任务上限设为 **`2`** 次（达到 2 次仍不通过即停下交给客户决定） | 界面显示「第 N/2 轮自动退回中 · 已退回原会话（含主会话给出的具体修改要求）」；若无可用会话编号或无法重开，清晰标「将带上摘要与上次汇报为你新开会话（非原对话）」并请客户确认；若正式交回未确认，保留成果且提示等待核验；若达到 2 次自动退回上限或熔断，明显停住提示「连续 2 次未通过，等你决定」 | 可查看谁在退回及具体理由，随时插话、改判或终止该子任务；无法续接原对话时确认或取消新开；达到 2 次上限后由客户决定继续再退一次、人工接管或中止 |
| **9. 汇总交付** | 所有子任务完成后，主会话输出最终汇总；仅当对应任务通过验收且释放写锁后推进结束收尾；未留保持标记的临时子会话随 `autoReleaseAt` 收起，点名复用的原会话保持打开 | 完整汇总报告：每项子任务结论、负责 AI 与扣费来源、实际改动的文件列表、仍待人工核验或遗留项 | 可一键对照分屏或文件改动、继续向主会话追问、或针对某个原会话单独返工 |

### 2.3 派活和交结果由星芒的程序做（M1-10 开工前提）

> **硬阻塞（2026-12-24 04:45 增补，[#8007107495](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007107495) / [#8008198310](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008198310)）**：这一节未定案前，`M1-10` 不开工。

#### 2.3.1 为什么要改（不放宽沙箱、不改完全访问）

- 在 `2618-7` 要求默认权限「每次询问」下，直接让 AI 自己在会话里跑 `orca` 命令行已实测走不通：
  1. **Codex**：命令沙箱默认阻断本地回环连接 Orca（返回 `runtime_access_denied`），导致 Codex 主会话派不出去、Codex 子会话交不回正式结果；
  2. **Claude**：主会话每派一次任务就弹出一条命令行审批要客户点允许。
- **绝对红线**：**禁止靠放宽命令行沙箱，或把默认权限切到「完全访问（`full-access`）」来绕过**。改由**星芒主进程提供专用受控 MCP 工具**，AI 调工具传结构化参数，再由星芒主进程在内部调 Orca 运行时。

#### 2.3.2 五个专用工具、宿主单次回执、六种停顿点与五条兜底规则

> **Nova 正式裁定（`2622-9` · [`#8010039321`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010039321)）**：星芒暴露给 AI 会话的专用 MCP 工具共计 **5 个**（主会话 **3** 个：`提交任务清单`、`查进度`、**`处理子任务`**；子会话 **2** 个：`交回结果`、`提问`），不在 AI 侧暴露 `orca reply` / `orca send` 命令行，也不在只读 **`查进度`** 中夹带写状态。主会话对常规子任务结论与提问经 **`处理子任务`** 直接推进、无需在每个通过或答复上让客户重复点击；**宿主仍按当前等待项构建并强校验绑定 `(runId, taskId, dispatchId, round, coordinatorSessionId)`（`答复提问` 另绑 `questionId`）的单一一次性回执**——普通聊天文本、子任务输出正文、过期/已处理/错任务回执、以及 Orca 单独把下游置成 `ready` 均无效，在宿主核验本轮有效回执前一律不得释放写锁或启动下游。

| 工具名（由星芒 MCP 暴露） | 谁能用（按会话临时钥匙鉴权） | 做什么（星芒主进程内部调 Orca） | 越权与拒绝边界 |
| :--- | :--- | :--- | :--- |
| **`提交任务清单`** | 仅**主会话** | 只提交结构化待确认任务清单（**含主会话自己要改的文件行**，每项含可选 `onlyListedFiles`「只许改列出的文件」、默认 `false`）；**工具自身不能启动子会话**。客户在界面上点同意后，才由星芒主进程按清单与 §10.2 并行/排队规则调用 Orca `workerStart` / `taskCreate` 开子会话 | 子会话调用一律拒绝；缺三要素（目标/要求/文件范围）或清单含当前项目外路径直接拒绝 |
| **`查进度`** | 仅**主会话** | **严格只读**查询当前 Run 下各任务状态（含子任务与主会话自改行）、写锁等待关系、已等待时长、是否已交回、产物摘要，以及**已补记的项目内清单外修改文件列表与外部改动标识**（自身不触发答复、验收或退回） | 子会话调用拒收；只返回本 Run 内脱敏摘要，不回传任何账号凭据、Key 或本地用户敏感路径 |
| **`处理子任务`** | 仅**主会话** | ① 对当前等待裁决的子任务提交 **`动作`**（3 选 1：`通过` 验收放行下游、`退回` 并附具体返工要求发回原会话、`答复提问` 回复挂起问题）；<br>② **也可用于结束主会话自己的自改行**（不另增第 6 个工具，仅限选 `通过`：宿主须先核对「正轮到该行、主会话没有还在跑的写文件或命令、改动符合 §10.2 范围规则」，全部对上才释放该行写锁并放行下一行，每行单次回执仅生效一次）；<br>③ 未勾「只许改列出的文件」且改了清单外空闲文件时，`通过` 必须一并提交对这些多改文件的理由说明，缺理由不算通过；同一子任务自动退回最多 **`2`** 次 | 子会话调用拒收；用在主会话自改行时**只能结束自己这一行**，不得多启动清单外任务或替子任务交回；未写明多改文件理由、旧回执、别家任务、已处理项、错误 `coordinatorSessionId`/`runId` 一律拒收；**绝不能替客户批准权限、切换 AI 或计费来源、私增清单外任务或放行勾选了「只许改列出的文件」后的越界改动**；达 2 次退回上限即拒收自动退回并交客户 |
| **`交回结果`** | 仅**子会话** | **只能交回自己那一项任务的结果**：主进程仅从请求携带的临时钥匙解析归属 `dispatchId`，调结算写回并唤醒主会话 | 主会话或无任务绑定钥匙调用拒收；即使入参传别家任务号也一律忽略或报错 |
| **`提问`** | 仅**子会话** | 向当前主会话发出结构化澄清问题，挂起等待（对应 `orchestration.ask`）；不涉及 6 种客户停顿条件时由主会话经 `处理子任务(答复提问)` 答复，涉及时停在界面等客户定夺，统一由宿主校验单次回执后触发 `reply` | 仅能对当前所属主会话/Run 提问，不得向其他项目或别家任务投递；**借此要求改动项目外文件、已勾「只许改列出的文件」项下未列文件或正被他任务占用的文件一律按 §10.2 拦停** |

**【2622-9 / Nova 2622-10 & 2622-11 锁定】只有这 6 种情况停下等客户点（其余日常推进一律不弹窗打断；客户全程可见「谁批准/谁退回 + 具体理由」，随时可点停止、改判退回或插话接管）**：
1. **派活前确认任务清单**（第 2 步，含勾选每项是否「只许改列出的文件」；另见 §10.2 主会话经宿主提醒 1 次仍未调用 `处理子任务` 结束自己这一行时在界面问客户要不要继续）；
2. **权限审批**（子会话改文件、跑命令、调客户其他 MCP 等，见 §9，主会话绝不能代同意）；
3. **换一家 AI 或改变计费来源**（见 §6.2、§7、§8）；
4. **原会话关掉后无法重开、必须新开**（`started_fresh` 或终端缺会话编号，见 §2.2 第 8 步、§10.1）；
5. **范围违例或撞上他任务已占/刚改文件**：包含① 试图改动当前项目文件夹以外的文件；② 勾了「只许改列出的文件」的任务改动或试图改动未列文件；③ 后写方（含主会话）撞上已被他任务占用或刚被他任务/客户修改过的文件，见 §10.2（**注：未勾「只许改列出的文件」时，改了项目内清单外且当前无人占用的空闲文件不停下来**，照 §10.2 补记并要求验收时写明理由）；
6. **主会话经 `处理子任务` 自动退回同一子任务达到 `2` 次上限**（连续 2 次不通过，交给客户拍板）。

**必须同时满足的 5 条硬规则**：
1. **点清单即授权本次派活，不额外弹窗**：客户在界面上点击任务清单「确认并开始派活」即完成对该批 5 个星芒专用编排工具调用的授权，不再为编排工具本身另外弹确认框；**但子会话改文件、跑命令与调用其他外部工具仍严格照各自权限档位（默认「每次询问」）询问客户**。
2. **每会话独立本机临时钥匙、复用失效核验与已送达免审批边界（零业务凭据，对应 `2622-5`）**：
   - 星芒主进程在启动每个主/子会话时，签发一把随机（32 字节随机数、`base64url`）且**只在 `127.0.0.1` 回环有效的临时 Bearer 令牌**，在主进程内存表中强绑定 `(sessionId, runId, role: 'coordinator' | 'worker', dispatchId?)`。会话结束、子会话取消、切换任务角色或用户换号时立即吊销。**令牌内和工具进程环境中绝不放星芒账号登录凭证（`accessToken`/cookie）或任何中转 API Key**；子会话拿着自己的钥匙调用 `提交任务清单`/`查进度`/`处理子任务` 或替其他 `dispatchId` 调 `交回结果` 一律返回鉴权拒绝。
   - **复用会话身份实效与旧授权撤销双核验**：向已有原生聊天或已开受控终端派发新任务或返工前，主进程必须先核实**上一轮旧编排授权已彻底撤销，且本轮新的 `(sessionId, runId, role, dispatchId?)` 身份、角色工具清单与令牌已实际送达并生效**；未能证明旧授权已撤销或本轮新身份尚未生效时，直接拒绝投递（`effectsApplied: false`）并完整保留原会话。
   - **免审批严格限于「已验证送达」的星芒服务与本角色工具**：复用 Orca [`sessionHostMcpDelivered`](../../vendor/orca/src/main/mcp-servers/session-host-mcp-delivery.ts#L23-L38) / [`deliverHostMcpServers`](../../vendor/orca/src/main/mcp-servers/session-host-mcp-delivery.ts#L45-L80) 核对送达清单；**仅当明确证实星芒编排 MCP 服务已实际送达该会话、未被客户同名用户服务遮蔽（`shadowed`）或被 Agent 忽略（`'ignored'`）时**，才对本角色精确工具名（主会话 3 个 / 子会话 2 个，优先逐名放行）启用免审批；**遇同名冲突、未送达或无法证明送达时，一律拒投且绝不放开免审批，原会话保持不动**。
3. **固定字段、零命令、限项目、限长度**：5 个工具的 JSON Schema 严格关闭额外属性（`additionalProperties: false`），只接收固定结构化字段（任务标题、AI 厂商/负责方、计费来源枚举、目标、验收要求、文件列表、动作枚举 `通过`/`退回`/`答复提问`、具体理由/问题文本、结论摘要），**绝不接受任何要执行的命令行、Shell 片段或脚本文本**；文件范围必须在当前打开的项目根目录内（拒绝 `..`、盘符越界与 reparse 链接逃逸，遵守 `AGENTS.md` I8）；所有文本长度、清单条数与 HTTP 请求体设明确上限。
4. **未正式交回自动兜底与晚到回执去重**：若子会话已运行结束（退出/正常停 turn）但未成功调用 `交回结果`，星芒主进程**仅提取可明确归属本轮派单（`dispatchId`）的最后一段助手文本回复**顶上交给主会话与界面（绝不误取借用原会话中更早无关回合的回复），**并在卡片与主会话上下文里明确标注「没有正式交回」**。若触发兜底后**收到晚到的正式 `交回结果` 回执，主进程按 `(dispatchId, reportId)` 做幂等去重并和解最终文本，不重复唤醒主会话、不触发重复下游启动**。
5. **宿主结构化决策与 `ready` 隔离约束（对应 `2622-8` / `2622-9`）**：无论是主会话调用 **`处理子任务`**，还是客户在宿主卡片上点击操作，对「答复提问」「验收通过」「退回重做」的裁决都只能通过宿主绑定 `(runId, taskId, dispatchId, round, coordinatorSessionId)`（`答复提问` 含 `questionId`）的当前等待项单次回执进入状态机；仅靠普通聊天文字、子会话产物文本、过期/已处理回执或 Orca 自动生成的下游 `ready` 状态，**一律视为“待验收”，释放写锁 = `0`、启动下游 = `0`**。

#### 2.3.3 现成接口核对结论：星芒如何接入 + 三家各自要不要另设

1. **通道注入与本机服务接法（与 [`06-mcp-and-remote-control.md#L36-L44`](./06-mcp-and-remote-control.md#L36-L44) §2.1 同源，安全点由 Nova 核实）**：
   - 复用 Orca 现成的每会话 MCP 注入链：[`bot-structured-session-wiring.ts#L236-L251`](../../vendor/orca/src/main/bots/bot-structured-session-wiring.ts#L236-L251)（`resolveSessionToolServers`）→ [`session-mcp-launch.ts#L83-L221`](../../vendor/orca/src/main/mcp-servers/session-mcp-launch.ts#L83-L221) → [`session-host-mcp-delivery.ts#L23-L80`](../../vendor/orca/src/main/mcp-servers/session-host-mcp-delivery.ts#L23-L80) → [`session-mcp-tools.ts#L82-L171,L237-L256`](../../vendor/orca/src/main/mcp-servers/session-mcp-tools.ts#L82-L171)（为不同 Agent 自动选择 `Authorization: Bearer ${VAR}` / `bearer_token_env_var` 并自动注入 `NO_PROXY`/`no_proxy` 放行 `127.0.0.1`、`localhost`、`::1`），确保工具配置只随当次会话传入、**不改动客户工具自己的全局配置文件**。终端注入对应走 [`terminal-mcp-launch.ts#L141-L190`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-launch.ts#L141-L190)（安全边界待 Nova 结合 `session-mcp-launch.ts`、`session-host-mcp-delivery.ts` 一起复核）。
   - **重要实码区分（不直接共用宿主机单一把令牌）**：核对 Orca [`bot-tool-relay.ts#L67-L81,L166-L198`](../../vendor/orca/src/main/bots/tool-relay/bot-tool-relay.ts#L67-L81) 与 [`bot-tool-relay-grants.ts#L14-L20,L88-L143`](../../vendor/orca/src/main/bots/tool-relay/bot-tool-relay-grants.ts#L14-L20)，Orca 现行设计里**所有非 Bot 会话在中继里共用同一把 `MCP_HOST_LIST_RELAY_OWNER`（`'mcp-host-list'`）令牌**，无法按会话隔离「主会话 vs 具体某一个子会话」角色！因此星芒主进程必须自己托管独立的回环 HTTP MCP 端点（仅监听 `127.0.0.1`、拒绝任何带 `Origin` 请求头的浏览器跨域访问、内存仅存令牌 SHA-256 哈希），**每次启动会话单独签发互不交叉的 `(sessionId, runId, role, dispatchId?)` 临时令牌**，不能复用 `'mcp-host-list'` 公用令牌。
   - **为什么不照搬 `acp-antigravity-worker-orchestration-approval.ts` 命令行放行先例**：Orca [`acp-antigravity-worker-orchestration-approval.ts#L26-L38,L226-L328`](../../vendor/orca/src/main/acp/requests/acp-antigravity-worker-orchestration-approval.ts#L26-L38) 是在 Antigravity `auto` 模式下解析命令行放行 `orca orchestration ...`；但它解决不了 **Codex 命令沙箱直接拒绝联网连 Orca（`runtime_access_denied`）** 的根因，且需要维护复杂的命令行分词与 Windows 路径防遮蔽。统一换成星芒主进程 MCP 工具后，彻底淘汰 AI 侧命令行调用，攻击面更小、三家口径更统一。

2. **三家在「每次询问」下要不要另设免弹窗与精确落点（已对照 W Windows 实测 [`#8009185846`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8009185846) 与 Nova 裁定 [`#8010039321`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010039321)）**：

| AI 厂商 | 要不要另设 & Windows 实测 | 原生聊天（星芒内）怎么接 & 怎么设 | 内置终端（星芒内 `terminal-mcp`）怎么接 & 怎么设 | 其他工具与权限守恒边界 |
| :--- | :--- | :--- | :--- | :--- |
| **Codex** | **要另设**（**Windows `0.180.0` stdio 已实测通过**：仅放行单个专属工具时该工具执行、未允许的同服务/他服务工具均先弹窗，申请写文件仍触发宿主审批并被拒） | ① Codex 官方文档 [`MCP 文档`](https://learn.chatgpt.com/docs/extend/mcp.md?surface=cli) 已明确命令沙箱只管 Shell 子进程、不管 Codex 宿主连 MCP；<br>② 经 [`codex-structured-launch-resolution.ts#L230-L254`](../../vendor/orca/src/main/codex/structured/launch/codex-structured-launch-resolution.ts#L230-L254) → [`bot-tools-codex.ts#L29-L59`](../../vendor/orca/src/main/bots/bot-tools-codex.ts#L29-L59)（`codexBotToolsThreadConfig`），仅在通过 §2.3.2 送达核验的前提下，优先对本角色专属工具（主会话 3 个 / 子会话 2 个）分别写入 `mcp_servers.<服务名>.tools.<工具名>.approval_mode = 'approve'`（兜底仅限已隔离本角色专用服务设 `default_tools_approval_mode = 'approve'`） | 经 [`codex-terminal-mcp-args.ts#L47-L68`](../../vendor/orca/src/main/mcp-servers/terminal/codex-terminal-mcp-args.ts#L47-L68) 与 [`terminal-mcp-launch.ts#L141-L190`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-launch.ts#L141-L190) 通过 `-c mcp_servers.<服务名>.url=...` 与 `bearer_token_env_var`（令牌走环境变量不进历史），同步传逐工具 `-c mcp_servers.<服务名>.tools.<工具名>.approval_mode='approve'` | [`codex-prompt-registry.ts#L101-L155`](../../vendor/orca/src/main/codex/structured/prompts/codex-prompt-registry.ts#L101-L155) 与 [`codex-mcp-tool-approval.ts#L7-L38`](../../vendor/orca/src/main/codex/structured/prompts/codex-mcp-tool-approval.ts#L7-L38) 对客户自己的其他 MCP、读写文件与命令行照旧询问，沙箱一毫不动 |
| **Claude** | **要另设**（**Windows `2.1.357` CLI / `stream-json` 已实测通过**：逐名放行 `0`/`1`/`2` 个时分别收到 `0`/`1`/`2` 次且 `Edit` 每次均先问宿主并被拒） | 在 `permissionMode: 'default'`（[`claude-structured-permission-options.ts#L12-L35`](../../vendor/orca/src/main/claude/structured/launch/claude-structured-permission-options.ts#L12-L35)）下，经 [`claude-bot-session-options.ts#L19-L51`](../../vendor/orca/src/main/claude/structured/launch/claude-bot-session-options.ts#L19-L51) / [`bot-tools-claude.ts#L171-L192`](../../vendor/orca/src/main/bots/bot-tools-claude.ts#L171-L192) 注入 HTTP MCP（header 用 `${ENV}` 展开）；**同时**在主进程 [`claude-structured-inbound-control.ts#L113-L145`](../../vendor/orca/src/main/claude/structured/permissions/claude-structured-inbound-control.ts#L113-L145) 的 `canUseTool` 回调中，核验当前会话已证实送达且绑定本轮有效编排令牌、`toolName` 严格等于本角色专属 `mcp__<服务名>__<工具名>`（主会话 3 个 / 子会话 2 个，规则见 [`claude-mcp-tool-index.ts#L28-L36`](../../vendor/orca/src/main/claude/structured/mcp-apps/claude-mcp-tool-index.ts#L28-L36)）时直接放行（优先按角色逐名限定，可按需配合 `allowedTools`，[`claude-structured-launch-args.ts#L24-L27`](../../vendor/orca/src/main/claude/structured/launch/claude-structured-launch-args.ts#L24-L27)） | 经 [`terminal-mcp-claude-adapters.ts#L157-L190`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-claude-adapters.ts#L157-L190) 生成 `0600` 临时文件 `--mcp-config=<path>`（`${ENV}` 传令牌），并在送达无同名遮蔽后额外传入精确的 `--allowedTools` 仅放行本角色专属 MCP 工具全名；若遇企业策略 `claudeRefusesMcpConfig`（`#L162-L164`），**须先实证原生聊天侧星芒编排服务可用后再建议切换，原生亦受限时直接告知当前无法派活** | **绝不对 `Bash`、`Edit`、文件读写或客户其他 MCP 开自动放行**；只有经送达核验的星芒编排专用工具精确匹配本角色名称且持有效本轮令牌时免弹窗 |
| **DeepSeek Harness（`dsh`）** | **专用工具无需另加白名单；普通写入与客户自装 MCP 未实证先问前仍加硬闸（Nova `#8010039321`）** | 经 [`acp-structured-launch-mcp.ts#L52-L88`](../../vendor/orca/src/main/acp/launch/acp-structured-launch-mcp.ts#L52-L88) → [`bot-tools-acp.ts#L9-L55`](../../vendor/orca/src/main/bots/bot-tools-acp.ts#L9-L55) → [`acp-structured-handshake.ts#L159`](../../vendor/orca/src/main/acp/session/start/acp-structured-handshake.ts#L159) 在 `session/new` 时写入 `mcpServers`（注意 [`acp-session-setup.ts#L120-L134`](../../vendor/orca/src/main/acp/protocol/acp-session-setup.ts#L120-L134) `advertisedMcpServers` 与 [`dsh-acp-launch-spec.ts#L146`](../../vendor/orca/src/main/dsh/dsh-acp-launch-spec.ts#L146) `absoluteMcpCommands: true`）。**Nova 定论与 `0.3.0-rc.4` ACP 实测结论**：① W 已证实 Harness 调星芒专用 MCP 本身不弹窗，因此**无需为星芒专用工具另加放行白名单**；② 仍按角色仅暴露本角色受控 MCP 服务 + 本机回环按身份验签与防重放；③ [`acp-structured-permission-handler.ts#L16-L100`](../../vendor/orca/src/main/acp/requests/acp-structured-permission-handler.ts#L16-L100) 目前主要对扩权触发 `request_permission`，**`M1-02` 必须同时证明「普通文件/命令写入」和「客户自己装的 MCP 服务器」都会先询问客户；未全部实证前，严禁界面标「每次询问」、严禁向客户承诺该权限、严禁让 DeepSeek 接收要求「每次询问」的子任务** | **关键现状缺口**：Orca [`terminal-mcp-adapters.ts#L289-L303`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-adapters.ts#L289-L303) **目前没有 `dsh` / `dsh-tui` 的终端单次 MCP 注入适配器**，`dsh-tui` 本次亦未实测；`M1-10` 须核实 `dsh-tui` 是否支持像 [`dsh-acp-launch-spec.ts#L66-L76`](../../vendor/orca/src/main/dsh/dsh-acp-launch-spec.ts#L66-L76) 那样的临时 `--patch`/隔离参数单次注入 MCP；若必须改用户全局配置才能连上，则**1.0 禁止静默改客户全局配置，不选 `dsh-tui` 终端作派活目标** | 未实证普通写文件/跑命令与客户自装 MCP 均必先询问前，**1.0 绝不对外宣称 DeepSeek 支持「每次询问」权限档**；且即使启用亦只暴露本角色专属星芒服务 |

3. **新开 / 已开 / 重开三类场景下的聊天与终端接点差异（Orca 原生现状 vs 1.0 处理，安全边界对齐 `2622-5`）**：

| 场景 | 星芒内「原生聊天」会话接点 | 星芒内「内置终端」会话接点与硬边界 |
| :--- | :--- | :--- |
| **新开子会话** | 均经 [`session-mcp-launch.ts#L83-L165`](../../vendor/orca/src/main/mcp-servers/session-mcp-launch.ts#L83-L165) 与 [`session-host-mcp-delivery.ts#L45-L80`](../../vendor/orca/src/main/mcp-servers/session-host-mcp-delivery.ts#L45-L80) 在启动时按角色注入星芒本机回环 MCP、核验未被同名用户服务遮蔽并绑定独立临时令牌 | 仅当 `isFreshLaunch === true` 时经 [`terminal-mcp-launch.ts#L141-L180`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-launch.ts#L141-L180) 走 [`terminal-mcp-adapters.ts#L289-L303`](../../vendor/orca/src/main/mcp-servers/terminal/terminal-mcp-adapters.ts#L289-L303) 注入单次参数（Codex / Claude 支持；`dsh-tui` 缺适配器）；若因企业策略受限，须先实证原生聊天服务可用再提示改选，否则直接告知无法派活 |
| **已开会话（点名复用）** | 经 [`session-mcp-launch.ts#L171-L221`](../../vendor/orca/src/main/mcp-servers/session-mcp-launch.ts#L171-L221) 检出更新并结合 `sessionHostMcpDelivered` 核验：**派发前必须先证实旧授权已彻底撤销、本轮新 `(sessionId, runId, role, dispatchId?)` 身份与星芒服务确已送达且无同名遮蔽**；任一无法证明直接拒投、不免审批并完整保留原会话 | 运行中的 CLI 终端进程（`isFreshLaunch === false`）**无法热插 `--mcp-config` / `-c` 启动参数**：仅当该终端当初按星芒受控编排启动、且**派发前经宿主双核验确认本轮新身份与角色授权确已生效、旧授权已撤销、星芒服务未被用户同名服务遮蔽**时才允许复用；无法证明或遇企业策略阻断时拒投、不免审批、**绝不退回让 AI 跑 `orca` 命令行**，先实证原生聊天可用后再建议切换 |
| **关闭后重开（返工）** | 原生聊天重开仍走 `session-mcp-launch.ts` 吊销旧钥匙并重注本轮隔离令牌，经 `sessionHostMcpDelivered` 核验送达后才启用本角色免审批（同上） | 终端重开若属新拉起 CLI 进程（`isFreshLaunch === true`），吊销旧授权并复用 `terminal-mcp-launch.ts` 注入新轮次隔离令牌与送达核验；若退回 `started_fresh` 则必须按 §2.2 第 8 步先拦停请客户确认 |

---

## 3. 分屏

### 3.1 复用 Orca 拆窗底座与边界

- **已有底座**：Orca 工作区内采用递归二叉树 `TabGroupLayoutNode`（`leaf | split`，[`tab-types.ts#L5-L16`](../../vendor/orca/src/shared/workspace-layout/tab-groups/tab-types.ts#L5-L16)）和 [`TabGroupSplitNodeTree.tsx#L17,L19-L188`](../../vendor/orca/src/renderer/src/components/tab-group/TabGroupSplitNodeTree.tsx#L17) 管理多窗格，允许任意水平/垂直二分、拖拽调整比例（钳位 `[0.15, 0.85]`，[`pane-split-drag-ratio.ts#L1-L2,L58-L65`](../../vendor/orca/src/renderer/src/components/pane-resize/pane-split-drag-ratio.ts#L1-L2)）、空窗格落地选 AI（[`SplitPaneLanding.tsx#L47-L250`](../../vendor/orca/src/renderer/src/components/tab-group/landing/SplitPaneLanding.tsx#L47-L250)）以及关闭最后标签页后自动把焦点和空间退回邻接窗格（[`tab-group-layout-tree.ts#L85-L176`](../../vendor/orca/src/shared/workspace-layout/tab-groups/tab-group-layout-tree.ts#L85-L176)）。
- **硬边界**：`TabGroupSplitLayout` 严格绑定单个 `worktreeId`（[`TabGroupSplitLayout.tsx#L9-L19`](../../vendor/orca/src/renderer/src/components/tab-group/TabGroupSplitLayout.tsx#L9-L19)），因此**分屏只针对同一项目内同时打开的多个 AI 会话**；跨项目对照使用多窗口。Orca 本身没有一键「1 / 2 / 4 格预设排列」与低分辨率防挤碎护栏，需在 1.0 适配层补齐排版命令。

### 3.2 同项目开多个 AI 时的分屏数量规则

- **1 个 AI 会话**：占满工作区（`100%`）。
- **2 个 AI 会话**：左右对半（`50% / 50%`），可拖拽分割线微调，最小不低于 `15%`。
- **4 个 AI 会话**：田字四分（`2 × 2`，先水平对半再各自垂直对半，与二叉树天然同构）。
- **关闭回退**：任意窗格关闭最后一个会话后，复用 `collapseGroupLayout` 自动收回空格，平滑退回上一级排布（`4 → 3`、`3 → 2`、`2 → 1`）。
- **单数与多会话排布【建议，待定】**：
  - **3 个 AI 会话**：建议默认采用 **「左主右二」**——左侧占 `50% × 100%` 放主会话（或当前聚焦主工作会话），右侧上下各占 `50% × 50%` 放 2 个子会话。理由：① 直接对应 Orca 两层二分树；② 在常见笔记本屏幕（1280–1440px）上三格都能保持充足换行宽度，不会像三竖列那样挤到 400px 以内。客户在超宽屏可手动改为三列等宽。
  - **5 个及以上 AI 会话**：建议同屏分屏默认**最多同时展开 4 格**；第 `5` 个起默认以同格子标签页形式挂载到子会话所在格，客户点击列表里的任意子任务即自动切换该格前台标签并高亮边框。若客户手动再拆分，当目标窗格预计宽度低于 `320px`（Orca 顶栏最小动作保底已低至 `160px`，[`TabGroupSplitNodeTree.tsx#L17`](../../vendor/orca/src/renderer/src/components/tab-group/TabGroupSplitNodeTree.tsx#L17)）时提示「窗格过窄，建议改用标签页切换」而不强制拆碎。

---

## 4. 传话送到哪里、编号获取与五态真实状态

### 4.1 目标落点与客户点名时的会话编号规则

1. **落点判定与四入口安全复核（不与 §10 冲突）**：
   - **针对已有会话的传话、追问、返工，或客户点名发给项目内某个已有会话**：若目标会话在这个项目里已经开着，直接送进现有窗口（保留原有上下文与对话历史，不新开）；若已关且属返工，按 Orca 续接规则处理（终端方式 Claude/Codex 已测通；原生聊天待 `M1-02c` 第 8 项定案）；若已关且无法重开（`started_fresh`），**在启动前拦停**并提示客户确认后再新开，不静默丢掉原有归属。
   - **全新子任务未点名已有会话时**：按 §10 规则在同一个项目文件夹里新开子会话。
   - **主进程四要素逐次复核（安全强制要求）**：核对 [`worker-start-method.ts#L79-L82`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-start-method.ts#L79-L82)、[`worker-start-agent-placement.ts#L87-L136`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-start-agent-placement.ts#L87-L136)、[`explicit-worker-terminal-validation.ts#L20-L144`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/explicit-worker-terminal-validation.ts#L20-L144)。无论**新建子会话、复用已有会话、自动关闭后重开，还是排队后触发投递**，星芒主进程在真正派发或投递前都必须重新复核：**① 当前账号 `(siteId, userId)`、② 工作区/项目目录、③ 计费来源、④ 有效权限上限**；任一项发生变化或无法证明时，**直接拒绝投递（`effectsApplied: false`）并原样保留目标会话**，绝不跨账号混发或放宽权限。
2. **硬规则（Linux 实测补录 4）——接口直接给出能派活的会话编号**：
   - 源码实核：`projectAgentConversationList`（[`agent-conversation-list.ts#L38-L55`](../../vendor/orca/src/main/runtime/agent-conversations/agent-conversation-list.ts#L38-L55)）只在 hook 已回传时携带 `orcaSessionId`，实测 `agent list` 里的该编号字段常为空；原生聊天的实际可派活通道标识符由 `chat-pane-address.ts#L6`（[`chat-pane-address.ts#L6`](../../vendor/orca/src/shared/agent-session/view/chat-pane-address.ts#L6)）生成为 `structured-agent-session-${sessionId}`，对应交由星芒主进程调用 `workerStart`。
   - **1.0 规定**：在星芒后端会话查询接口（写入 `M1-01` 第 2 个 PR 契约）中，由主进程直接输出规范化、非空的可派活目标编号字段（`dispatchTargetHandle`），原生聊天与终端使用同一格式规范返回；**界面层、主会话 AI 与提示词均严禁自行猜测或手动拼接 `structured-agent-session-` 前缀**。
3. **占用排队由宿主调度负责；传话按空闲边沿投递**：
   - **点名会话被另一任务占用时**：由**星芒宿主任务调度器**负责该派活任务的排队与前任完成后的放行，**严禁指望传话层的 `delivery: 'queue'` 参数处理派活**。
   - **常规传话 / 追问排队**：通过邮箱落入 Orca SQLite 队列（[`send-methods.ts#L204-L214`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-methods.ts#L204-L214)、[`send-delivery-admission.ts#L101-L159`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-delivery-admission.ts#L101-L159)），再按目标通道空闲边沿自动投递（聊天走 [`structured-mailbox-pointer-delivery.ts#L33-L133`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mailbox-pointer-delivery.ts#L33-L133)，终端走 [`mailbox-pointer-submit.ts#L127-L169`](../../vendor/orca/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-submit.ts#L127-L169)），不覆盖客户草稿或弹窗。

### 4.2 五态必须按「单条消息 + 精确收件方」实时映射（严禁乐观误报）

> 核对 [`structured-mail-custody.ts#L46-L79,L122-L151`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-mail/structured-mail-custody.ts#L46-L79)、[`structured-mail-whole.ts#L32-L60`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-mail/structured-mail-whole.ts#L32-L60) 与 [`mailbox-delivery-hold.ts#L53-L55,L91-L102,L167-L168`](../../vendor/orca/src/main/runtime/orchestration/mailbox/delivery-hold/mailbox-delivery-hold.ts#L53-L55)：Orca 的 `outstanding` 只是取件批次、`accepted` 需区分「全文卡片」还是「短指针」，且 `failed-turn` 属于**可恢复的挂起等待**而非终态失败。**1.0 所有状态必须按「单条 `messageId` + 精确收件方（`recipient`）」独立追踪核对**，不得按整个批次或上一条结果笼统覆盖。

| 界面展示状态 | 按「单条消息 + 收件方」必须满足的真实信号 | 对应 Orca 状态/源码依据 | 严禁误报红线 |
| :--- | :--- | :--- | :--- |
| **已发出** | 该单条消息已成功写入编排邮箱 SQLite 且目标收件方合法，尚未进入任何挂起、指针或消费态 | `send` 写库受理回执；该 `messageId` 仍未读、无激活 `MailboxDeliveryHold` | 发送入口抛错（如 `recipient_unreachable`、`invalid_argument`）绝不可标「已发出」；`outstanding` 只是待取批次，不能跳过核对直接推进 |
| **排队中** | 该单条消息存在任一可恢复 `MailboxDeliveryHold`（含 `busy`/`prompt`/`draft`/`behind-prompt`/`detached`/`asleep` 及 **可开启下一轮恢复的 `failed-turn`**），或仅写入了短提示/指针等待对方读全文 | [`mailbox-delivery-hold.ts#L10-L55,L91-L102,L167-L168`](../../vendor/orca/src/main/runtime/orchestration/mailbox/delivery-hold/mailbox-delivery-hold.ts#L10-L55)、[`agent-session-queued-message-wire.ts#L14,L83`](../../vendor/orca/src/shared/agent-session/requests/agent-session-queued-message-wire.ts#L14)、终端 `deferFlightUntilIdle` | 混批中同批仅部分消费、仅投了短提示未读全文、或仍处于 `failed-turn` 等可恢复挂起时，**必须保持「排队中」，严禁标「已送达」或误标「失败」** |
| **已送达** | 该单条消息已被精确收件方完整消费：<br>① **原生聊天**：`accepted` 且经 `structuredMailWasDeliveredWhole`（[`structured-mail-whole.ts#L32-L60`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-mail/structured-mail-whole.ts#L32-L60)）核实该 `messageId` **全文块已送达**（非仅短指针/混批里其他条目）；<br>② **终端**：已核对邮箱记录对该 `messageId` 确认 `acknowledged`（全文已读取消费，[`role-mailbox-delivery.ts#L88-L120`](../../vendor/orca/src/main/runtime/orchestration/db/messages/role-mailbox-delivery.ts#L88-L120)） | 单条 `messageId` 全文 `accepted`（`structuredMailWasDeliveredWhole === true`）或该单条 `messageId` 已读取并 `acknowledged` | **仅把短提示写进终端、仅按下回车 `\r`、或仅投递了提示指针卡片时，严禁标为「已送达」**；应用重启时仍由 `StructuredMailAuthority` 按单条对账，不重投也不误标已送达 |
| **已回复** | 精确收件方在收到该单条消息之后的轮次中已实际提交绑定该轮的 `交回结果` / `reply` 或明确回信，并被主会话记录 | 新回信关联原 `message_id` / `reply` / `交回结果` 结算完成 | 仅仅「已送达」或上一轮无关发言，**严禁标成「已回复」** |
| **失败** | 该单条消息送达前或投递中被永久拒绝或已无法投递：永久不可读（`unreachable` / `not-read`）、目标邮箱已终结（`structuredMailboxEnded`）、`rejected` / `fenced`，或账号/工作区/来源/权限复核不通过 | [`send-delivery-admission.ts#L49-L54`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-delivery-admission.ts#L49-L54)、[`session-recipient.ts#L34`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/session-recipient.ts#L34)、[`structured-mail-custody.ts#L33-L42,L122-L135`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-mail/structured-mail-custody.ts#L33-L42) | **不把可恢复的 `failed-turn` 挂起判为「失败」**；永久失败后明示具体原因供客户重试或改派 |

---

## 5. 原生聊天、内置终端与独立桌面客户端的差别

| 维度 | 星芒内「原生聊天」会话 | 星芒内「内置终端」会话 | 外部独立桌面客户端（诚实边界） |
| :--- | :--- | :--- | :--- |
| **覆盖范围** | DeepSeek Harness、Codex、Claude 等 Orca 原生聊天视图 | DeepSeek Harness（社区终端 `dsh-tui`，按 M0-14 需确认安装）、Codex CLI、Claude Code、Grok CLI 等内置 PTY | **Claude Desktop、Codex 桌面端、WorkBuddy、Antigravity、DeepSeek Harness 官方桌面端** |
| **传话长什么样** | 调用 [`structured-mail-card-admission.ts#L125-L147`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-card-admission.ts#L125-L147) 将**整条消息结构化显示成一条明确的消息卡片**（仅极长或已发过时附路径指针）；忙碌时多条消息合批显示排队卡（[`structured-mail-card-batch.ts#L62-L177`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-card-batch.ts#L62-L177)），紧急报错可优先直通（[`structured-mail-working-hold.ts#L76-L95`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-working-hold.ts#L76-L95)）；派活与交回走 §2.3 星芒专用 MCP，不跑 `orca` 命令 | **Orca 原生做法 vs 星芒 1.0 目标**：Orca 原生在终端输入短指令提示（`formatMessagePointer`，[`message-formatting.ts#L210-L226`](../../vendor/orca/src/main/runtime/orchestration/mailbox/formatting/message-formatting.ts#L210-L226)），等待 `500ms` 复核无弹窗与人工输入后发送 `\r`（[`mailbox-pointer-stage.ts#L25,L161-L206`](../../vendor/orca/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-stage.ts#L25)），再由子终端跑 `orca orchestration check` 拉全文；**1.0 星芒接管后三家在「每次询问」下不再依赖 AI 执行 `orca` 命令**——经 §2.3 受控单次 MCP 注入完成传话与交回，文件编辑与命令行仍照旧询问，沙箱一毫不动 | **完全收不到派活与传话。** 这些独立客户端运行在星芒之外，未接入 Orca 编排邮箱与受控 PTY（[`open-in-applications.ts#L4-L17`](../../vendor/orca/src/shared/editor/launch/open-in-applications.ts#L4-L17) 仅打开目录、[`worker-placement-topology.ts#L106`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-placement-topology.ts#L106) 明确跳过外部桌面端） |
| **忙碌 / 草稿保护** | 按聊天回合状态入等待队列卡，绝不打断正在输入的消息草稿 | `deferForTerminalProbe`（[`mailbox-delivery-target.ts#L107-L190`](../../vendor/orca/src/main/runtime/orchestration/mailbox/routing/mailbox-delivery-target.ts#L107-L190)）确认前台不是普通 Shell、且客户没有输入未回车内容后再写入并提交 | 不适用 |
| **审批体验** | 可直接在主会话批准栏操作（[`NativeChatWorkerApprovals.tsx#L68-L250`](../../vendor/orca/src/renderer/src/components/native-chat/worker-approvals/NativeChatWorkerApprovals.tsx#L68-L250)）或点开子聊天审批 | Windows、WSL、SSH 下终端不支持经主会话弹窗回传同意（[`terminal-worker-approvals.ts#L79-L83`](../../vendor/orca/src/main/runtime/orchestration/workers/approvals/terminal-worker-approvals.ts#L79-L83)），客户需点进该终端窗格亲自批准 | 不适用 |
| **实测进度与展示约定** | Linux 已测 Claude/Codex 收发与交回；DeepSeek 原生聊天及三家 Windows 下细节待 `M1-02c` 补齐 | Linux 已测 Claude/Codex 已有终端与新开终端交回；Windows 与 `dsh-tui` 待 `M1-02c` 实测 | 1.0 派活与传话的可选目标列表里**不出现任何独立桌面客户端**，并在说明中如实告知客户 |

---

## 6. 失败与中断怎么办

### 6.1 六类失败与中断处置总表

| 场景 | 谁会停 | 已完成对话与文件结果留不留 | 客户看到什么与怎么恢复 |
| :--- | :--- | :--- | :--- |
| **1. 子会话报错**（工具异常退出、上下文满、模型不可用等） | **仅该子会话停**，置为 `failed`（[`worker-turn-failure-settlement.ts#L134-L160`](../../vendor/orca/src/main/runtime/orchestration/workers/turn-stops/worker-turn-failure-settlement.ts#L134-L160)、[`chat-worker-provider-death.ts#L12-L86`](../../vendor/orca/src/main/runtime/orchestration/workers/turn-stops/chat-worker-provider-death.ts#L12-L86)）；**主会话与其他无依赖并行子会话不停**；依赖该项的下游任务保持阻塞 | **全部保留**：该子会话已输出的报错前对话、日志与已写入磁盘的文件均保留，不做静默回滚 | 主会话收到 `escalation` 并向客户明示失败任务、精确原因与已改文件清单；由客户点「换一家接着做」或原地修复重跑/人工接手 |
| **2. 额度 / 余额用完** | **仅当前使用该失效来源的会话停**（实测 Codex 模拟 `402` 后子任务收束，主会话原生只收到通用失败且不重发；DeepSeek ACP 输出前后 `402` 主会话收错且原派单保留、自动重试 `0` 次；带恢复时刻的 `429` Orca 只自动续 `1` 次）；同一轮内同样绑定该失效来源的后续未启动排队任务暂停启动。**保持 `automaticAccountSwitching: false`（[`host-owned-settings.ts#L195`](../../vendor/orca/src/shared/settings/host-owned-settings.ts#L195)、[`automatic-account-switch.ts#L94-L130`](../../vendor/orca/src/main/providers/accounts/automatic-account-switch.ts#L94-L130)）**，**禁止自动无限重试、禁止借别家来源重发**；同时对 Claude Code 自动换型号重试防多扣，见 §6.3 第 1、6 条 | **全部保留**：已完成步骤、已改文件与前序输出均完整保留 | **主会话自己额度用完时也说不了话**，必须由界面直接给「去充值」（仅限星芒来源）或「换一家接着做」；由星芒主进程补齐站点 `402`/额度细粒度识别（不靠 Orca 通用失败）；充值或显式补发 `1` 次后可从停下处/原派单继续交回 |
| **3. 工具没装** | **Orca 开子会话前不会提前全面检查工具装没装**（`refuseUninstalledWorkerAgent` 只到 `worker-start` 且依赖可用上下文，[`worker-agent-host-preflight.ts#L123-L161`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/launch/worker-agent-host-preflight.ts#L123-L161)）。**1.0 规定在第 2 步出任务清单时就查好全部本地安装状态**，没装的直接标在清单上、启动前仍保留二次防呆 | 不产生任何新脏文件；如已有排队前置任务产物则原样保留 | 清单直接标明「<某 AI>（或社区终端组件）尚未安装」：托管工具引导去一键安装配置按需安装并走 L2 授权后继续（`dsh-tui` 标「社区作品」经确认才装），或改选已装 AI |
| **4. 断网 / 站点连不上 / 太忙 / 电脑重启** | 对星芒中转请求**先走星芒双线路自动切换**（线路 1 / 线路 2 故障转移）；客户本机断网、双线全断/站点不可达/太忙、远端主机断连（[`remote-server-unreachable.ts#L5-L38`](../../vendor/orca/src/main/runtime/orchestration/federation/remote-owned/remote-server-unreachable.ts#L5-L38)）或**电脑中途重启**时，所有状态/结果不明的任务停在原地，**不计入 3 次熔断失败次数**（已实测 DeepSeek ACP 输出中途断线原派单保留、自动重试 `0` 次且显式补发 `1` 次仍可在原派单交回；重开关闭 `4/4` 恢复、开启续接 `3` 个未完回合各送 `1` 次排队/未读而不重发已完成项，终端旧 PTY 消失后原派单与未读仍在、无偷发第二次）；模型一直无响应见 §6.3 第 4 条 | **全部保留**：SQLite 编排任务进度、已写对话与已改文件全保留；**断网或电脑重启后凡状态/结果不明一律标「结果未确认」，不当成功也不得自动补做** | 按 §6.2 严格拆开：**客户本机没网**仅提示本机网络已断开、联网后继续（**不显示「换一家接着做」**）；**站点连不上 / 太忙**给**「换一家接着做」**与**「再试一次」**；界面自带等待时长计时与「停止」按钮；重启后须先核对本轮是否已执行，**严禁把恢复会话当成允许自动重做** |
| **5. 客户中途停掉主会话或某个子会话** | **先指明 Orca 缺口**：① 停掉或关闭主会话不会自动停掉活跃子会话（[`deleted-coordinator-chat.ts#L10-L17`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/deleted-coordinator-chat.ts#L10-L17)、[`readerless-run-questions.ts#L18-L42`](../../vendor/orca/src/main/runtime/orchestration/db/questions/readerless-run-questions.ts#L18-L42)）；② **客户单独停掉子会话后，主会话不会收到任何通知（实测等 5 分钟仍无通知）**。<br>**1.0 规定**：① 停主会话若后台仍有活跃子任务，立即提示是否经 `stopWorkerAndHelpers`（[`worker-stop.ts#L31-L116`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-stop.ts#L31-L116)）一并停掉；**停掉借用会话中的派活时，仅围栏停当次派活，绝不误停客户原有对话回合、不关闭原有窗口**；任一活跃子任务停止结果仍为 `unconfirmed` / `starting`（[`single-worker-stop.ts#L118-L120`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/stop/single-worker-stop.ts#L118-L120)、[`worker-stop.ts#L74-L111`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-stop.ts#L74-L111)）尚未停清前，**界面严禁显示「全部已停止」**；② **客户单独停掉子会话后，星芒主进程向主会话补发一条明确写清是客户手动停的状态通知** | **全部保留**：所有子会话已跑出的记录与项目目录中已修改的文件全部留存，状态标「已由你手动停止」（或仍待停清的准确状态），绝不静默删文件或回滚 | 客户和主会话都能清楚看到哪些子任务确认停了、哪些仍待停清、哪些半成品留在磁盘；不误伤借用原会话本身 |
| **6. 换号 / 退出登录 / 换站** | 按 [07 号契约 §4.3 未登录冻结流](./07-orca-debrand-checklist.md#L129-L131) **强制全部停止**：未停清前禁止切换到新账号。先弹窗请客户确认「切换账号将停止当前进行中的全部主/子会话与排队任务」，确认后立即撤销旧账号本地回环网关一次性授权，级联停掉旧账号全部主/子会话、排队传话与待审批卡片，同时禁止正在排队的任务借新账号继续发请求 | 项目目录中已落盘的真实代码/文件保留；旧账号在星芒里的会话记录与上下文按 `(siteId, userId)` 隔离封存，**绝对不带入新账号** | 切换后只看得到新账号在当前项目的会话；切回原 `(siteId, userId)` 后能查看历史记录并手动发起新任务（不能绕过登录或免确认续跑旧授权） |

### 6.2 「一家 AI 断了，换一家接着做」的停顿与报错规则（对齐 M1-11 [`#8007961465`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007961465) 与 Nova 补充 [`#8010704163`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010704163)；Nova 定的默认做法，Alex 可随时改）

> Alex 2026-12-24 04:35 定下 1.0 支持「一家 AI 断了，换一家接着做」，定位为普通日常功能、不作主打卖点；以下为默认行为规范，Alex 可随时调整。

1. **分清双站错误并把「连不上」拆成本机没网 vs 站点连不上，认不出的不乱猜**：
   - Orca 原生不识别两个自营站点的细粒度报错。1.0 在星芒主进程（尽量复用 `0.2.28` 已有错误分类）明确区分：**「客户本机没网」「站点连不上」「太忙」「余额不足」「没有可用账号」**，再对接到对应停顿策略。
   - **严禁误报**：认不出的报错一律按**「出错了」**显示原始排查摘要，绝不猜成余额不足或本机断网。
2. **先停住、不丢东西、最后一步不确定要照实写**：
   - 遇本机没网、站点连不上、太忙、余额不足、没有可用账号时，**对话停在原地**，已经生成出的文字、任务清单与改过的文件全部保留。
   - 最后一步（例如网络中断在流式工具调用或落盘边缘）**不确定有没有做完时，界面照实写「最后一步状态未确认」**，既不能标为成功，也绝不自动重做。
   - 后续客户点继续（包括余额不足充值后从停下处继续）时，**不重复提交已经做完的那一步**；若断在写文件中间，恢复后按实盘结果继续，**不重复写同一段修改**。
3. **说人话，按真实原因与来源给按钮**：
   - 提示用白话写清是哪家 AI、因为什么原因停下。
   - **客户本机没网**：只提示「当前电脑网络连接已断开，恢复联网后可继续」并保留「再试一次」，**绝对不显示「换一家接着做」按钮**（本机断网换谁都连不上）。
   - **站点连不上**（本机有网但目标站点双线均不可达）、**太忙、没有可用账号、出错了**：给**「换一家接着做」**按钮，同时保留**「再试一次」**。
   - **余额不足**：仅当当前对话使用的是**星芒账号扣费**时，优先给**「去充值」**按钮，充完可从停下的位置接着做；若使用的是**客户自带密钥或官方账号**，**绝不引导去星芒充值**。若此时同时列出「换一家接着做」候选，**只能列出「不扣星芒余额」的已装可用来源**（例如客户自己的 DeepSeek 密钥、官方账号、更多工具自己账号；绝不再列出同样扣星芒余额的候选）；**如果本机没有任何不扣星芒余额的可用来源，就不显示「换一家接着做」候选**。
4. **绝不自动换，只有客户点了才换**：
   - 客户没点切换按钮前，**任何情况下绝不擅自向另一家 AI 发起请求**。
   - Orca 自带自动切换账号开关（`automaticAccountSwitching`，[`host-owned-settings.ts#L195`](../../vendor/orca/src/shared/settings/host-owned-settings.ts#L195)）默认为 `false`，1.0 保持关闭。
   - 「换一家接着做」的候选列表**只列出已经装好、当前可用的 AI**（因星芒余额不足停下时额外过滤掉同样扣星芒余额的来源），并在每一家旁边标明扣的是哪里；**收费来源与当前不一样时，直接在按钮旁边明确写出来**（例如「将改走你的 DeepSeek 密钥 / 官方账号」），绝不悄悄换来源。
5. **子会话断了谁来决定**：
   - 任意子会话因上述原因断掉时，主会话下子任务条目和客户界面都能清楚看见停在哪一步、因为什么停。
   - **换哪家 AI 只能由客户自己点击选择**；当切换涉及改变计费来源时，**主会话 AI 绝对不能代替客户决定或自动切过去**。

### 6.3 出错时客户看到什么（实测补充 6 条硬规则）

1. **余额用完时主会话自己也说不了话**：
   - 提示必须由**星芒界面直接弹出/展示给客户**（附星芒账号「去充值」入口或自有来源提示），**绝不能指望主会话 AI 输出文字来转告**。充值完成后从停下的地方接着做（已实测通过）。
2. **客户停掉子会话后，主会话不会知道**：
   - 实测经 [`worker-stop.ts#L31-L43`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-stop.ts#L31-L43) / [`single-worker-stop.ts#L26-L52`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/stop/single-worker-stop.ts#L26-L52) 停掉子会话后，等了 5 分钟主会话都没有收到通知。
   - **1.0 规定**：客户手动停掉子会话完成结算后，**星芒主进程必须立刻向主会话补发一条明确写明「#编号 子任务已由客户手动停止（保留已有改动/输出）」的系统状态消息**，避免主会话死等。
3. **返工碰上子会话正在自动关闭（区分「启动失败」与「同秒正式交回被拒」）**：
   - Orca 到达 `autoReleaseAt` 正在关闭窗口时发返工，会按 [`orchestration-worker-specs.ts#L46`](../../vendor/orca/src/cli/specs/orchestration-worker-specs.ts#L46) 规则直接报一次启动失败；而若原会话已重新打开并做完返工，在 [`worker-terminal-resource-store.ts#L125-L151`](../../vendor/orca/src/main/runtime/orchestration/db/worker-terminal/worker-terminal-resource-store.ts#L125-L151) / [`worker-report-admission.ts#L36-L52`](../../vendor/orca/src/main/runtime/orchestration/workers/reports/worker-report-admission.ts#L36-L52) 处遇到同秒新旧归属冲突则会拒收正式交回。
   - **1.0 规定**：**仅当拒绝回执明确证明本次返工尚未实际启动（`effectsApplied: false`）的自动关闭竞态时**，**星芒主进程隔 1~2 秒自动重发一次；严格只重发这一次**，状态不明严禁重试；还不行就立即如实告诉客户。**若重新打开已成功而是在「正式交回」阶段被拒或未确认，严禁自动重跑整项任务，必须保留成果并暂缓下游**。
4. **模型一直不回应（与断网/电脑重启结果不明禁止自动补做）**：
   - Orca [`worker-model-wait-report.ts#L35`](../../vendor/orca/src/main/runtime/orchestration/workers/turn-stops/worker-model-wait-report.ts#L35) 的 `WORKER_MODEL_WAIT_MS` 要静等 **10 分钟**才报无进展。
   - **1.0 规定**：界面**必须自己计时并实时显示「已等待 X 分 X 秒」**，同时一直提供显眼的**「停止」**按钮，让客户不用干等 10 分钟；无论因模型超时、**断网还是电脑重启**导致中断，凡结果不明的任务**严禁自动补做**。
5. **出任务清单时就要先查好工具装没装**：
   - 实测发现 Orca 在开子会话前不会帮上层清单预先排查工具是否安装；等真派出去才发现会中断流程。
   - **1.0 规定**：在第 2 步生成待确认任务清单时，星芒主进程提前核对清单上每项所选 AI 的安装状态，**没装的直接标在清单项上**（给安装或改选入口）。
6. **Claude Code 遇到余额不足会自己换型号再试两次**：
   - **防多扣钱**：经星芒本地凭据网关与对账日志确认，一旦命中余额不足拦截，不得在额度已空时继续放行高价/其他计费重试造成额外多扣（本地网关层按本次请求状态阻断或按实精确对账）。
   - **必须明确告诉客户**：通过主进程观测 Claude 帧中的型号切换事实（[`claude-structured-execution-observations.ts#L70-L95`](../../vendor/orca/src/main/claude/structured/turns/claude-structured-execution-observations.ts#L70-L95)，`observeClaudeModelFallback` / `observeClaudeFrameModels`），只要检测到自动换了型号，**界面必须清楚显示「Claude 因报错自动切换至 <新型号> 重试」**，不悄悄换模。

---

## 7. 花费与计费来源规则

1. **每个子会话双标签明示**：无论是任务清单（派活前）、主会话下子会话条目，还是分屏标题区域，每个子会话都必须明确标明两项信息：
   - **是哪家 AI**（如 DeepSeek Harness、Codex、Claude 等）；
   - **扣的哪里（计费来源）**：明确区分「星芒当前账号（`<站点/账号标识>`）」「官方账号」「客户自己的 DeepSeek 密钥」「更多工具自己账号」，对齐 [M0-14（`#2618`）](https://github.com/xufei5620/xingmang-ai-manager/pull/2618) 与 [PR `#2620`](https://github.com/xufei5620/xingmang-ai-manager/pull/2620) 的来源枚举。
2. **各自按来源独立取密钥，失败绝不借用**：
   - 每个子会话启动与每次发消息时，由星芒主进程回环凭据网关**按该子会话自己锁定的 `(siteId, userId, source)` 独立取凭据并签发本次会话转发授权**（真密钥不出主进程，不写进外部配置文件）。
   - 子会话所属来源未配置、余额/订阅不足、密钥过期或被撤销时，立即停止该子会话并如实提示，**绝不借用主会话或其他子会话的来源/账号代付或兜底**。
3. **不写预估费用与花费上限，不放宽后台保护**：
   - 界面上**不出现预估费用、不出现「最多花多少」或花费上限设置**；
   - 使用「官方账号」「客户自己的 DeepSeek 密钥」或「更多工具自己账号」的子会话，明确注明**「不扣星芒余额，不记星芒账单」**，本地统计与星芒账单分开展示；
   - 在 Alex 另定前，既有的主进程防重复扣费、确认卡与熔断保护一条不放宽。

---

## 8. 对话中途换一个 AI 接着做

### 8.1 原生聊天同对话内接续 vs 终端如实新开（普通功能；Nova 定的默认做法，Alex 可随时改）

1. **原生聊天：换过去还在同一个对话里（复用 Orca `provider-switch`）**：
   - Orca 已内建并开启同对话内切换厂商机制 [`agent-session-provider-switch.ts#L49-L86`](../../vendor/orca/src/shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch.ts#L49-L86)（`PROVIDER_SWITCH_RELEASED = true`，[`agent-session-provider-switch-release.ts#L2-L6`](../../vendor/orca/src/shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release.ts#L2-L6)），并通过 [`sessionOwesWorkForProviderSwitch`](../../vendor/orca/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-switch-commit.ts#L113-L155) 确认旧回合、待审提问与后台任务已安全停稳后再提交切换。
   - **1.0 定案**：当一家 AI 断了、余额/账号不可用或客户主动选择「换一家接着做」时，原生聊天**就在同一个对话里切到选中的新 AI 接着做**，并在对话流中插入清晰的切换分隔，带过目标、任务清单与近期对话。
   - **与 [M1-01 `#2620`](https://github.com/xufei5620/xingmang-ai-manager/pull/2620) 的对齐说明**：`12-ui-backend-interfaces.md` 原有锁定条款防的是**系统悄悄自动换厂商或换来源**；由客户显式点击「换一家接着做」触发的同对话切换接口纳入 **`M1-01` 第 2 个 PR**（按段记录每段实际使用的 AI 与计费来源，切换时按新 AI 的来源独立校验凭据与可用性，绝不静默混算）。
   - **对照区分**：Orca 另保留次要能力「交接给另一个 AI（另开新对话、原对话不动）」（[`AgentSessionContinuationDialog.tsx#L62-L401`](../../vendor/orca/src/renderer/src/components/agent-session-continuation/AgentSessionContinuationDialog.tsx#L62-L401)、[`launch-agent-session-continuation.ts#L114-L253`](../../vendor/orca/src/renderer/src/lib/agent-session/launch/continuation/launch-agent-session-continuation.ts#L114-L253)）用于想同时留存旧分支对照的场景；而客户把同一家 AI（Codex 或 Claude）从原生聊天切去命令行叫**「在终端继续」**（见 M0-14 §5.2，[`NativeChatResumeInCliButton.tsx#L98-L106`](../../vendor/orca/src/renderer/src/components/native-chat/pane/actions/NativeChatResumeInCliButton.tsx#L98-L106)），**不是换一个 AI**。
2. **终端里照实写（不虚假宣称同一对话）**：
   - 终端窗口里跑的是各家独立 CLI 进程（PTY），**无法在原终端窗格原地切换成另一家 AI 并延续原交互上下文**。
   - 在终端中点击「换一家接着做」时，只能**带着上文摘要与任务说明新开一个会话**，界面必须如实提示「将带上本段摘要为你新开一个 <新 AI> 会话」，**严禁写成「接着原来的对话」**。
3. **权限不变大（2618-7 & M1-11 硬约束）**：
   - 切换时沿用 [`queuedPickApprovalRefusal` 与 `queuedPickPermissionMode`](../../vendor/orca/src/main/native-chat/agent-session-wire/operations/structured-agent-session-provider-handoff.ts#L152-L184) 的非放宽原则：如果新 AI 支持的权限档位里**没有当前这一档，一律选更严的一档（如退回「每次询问」）；连保证不放宽都做不到的 AI，先明确询问客户同不同意再切，绝不悄悄把权限放大**。

### 8.2 带过去什么、省略提示与一定会丢什么（如实写明）

无论是原生聊天同对话换 AI（M1-11），还是另外开新对话交接，切换前都必须向客户明示以下边界：

| 类别 | 具体会带过去的内容 | 源码依据 |
| :--- | :--- | :--- |
| **目标与任务清单** | 原对话的 thread `goal`（`<= 1,000` 字符，标明原 AI 并置为暂停接续）与停靠任务清单（最多 `20` 条、单条 `<= 120` 字符），总状态头上限 **`2,000` 字符** | [`agent-session-handoff-state.ts#L13-L72`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-state.ts#L13-L72) |
| **近期文字对话摘录** | 内联摘要总上限 **`36,000` 字符**，优先塞入首条用户需求 + 最新用户要求 + 最新助手答复，其余历史倒序填充，单条超 `8,000` 字符裁剪中段；**一旦太长发生截断省略，Orca 会写入 `OMISSION_MARKER`（`#L22,L66`），界面必须明确告诉客户「较早的部分对话已省略」** | [`agent-session-context-budget.ts#L3`](../../vendor/orca/src/shared/agent-session/requests/agent-session-context-budget.ts#L3)、[`agent-session-handoff-context.ts#L17-L69`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L17-L69) |
| **工具调用文本证据** | 独立预算 **`8,000` 字符**（入参 `<= 1,000` 字符、出参 `<= 2,000` 字符），大输出溢出条最多补抽 `32` 条首尾各 `1,024` 字节预览 | [`agent-session-handoff-context.ts#L17-L20`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L17-L20)、[`agent-session-continued-transcript.ts#L43`](../../vendor/orca/src/main/native-chat/conversation-context/agent-session-continued-transcript.ts#L43) |
| **传给新 AI 的续接载体（区分聊天 vs 终端）** | ① **原生聊天**：仅按上表 `36,000` / `8,000` 字符预算传摘要，并在本地保留原对话全部记录供客户界面回看；<br>② **终端/新开交接**：若有原厂 transcript 写入临时只读 `.txt` 摘要路径供读取；**若无 transcript 文件**，[`terminal-agent-session-continuation.ts#L95-L101`](../../vendor/orca/src/renderer/src/components/terminal-pane/session-continuation/terminal-agent-session-continuation.ts#L95-L101) 仅读取有限终端屏幕回卷文本（`readTerminalContextText`），**不承诺提供完整只读快照** | [`agent-session-continuation.ts#L9,L75-L216`](../../vendor/orca/src/shared/agent-session/conversation-context/agent-session-continuation.ts#L9)、[`agent-session-context-snapshots.ts#L22-L57`](../../vendor/orca/src/main/native-chat/conversation-context/agent-session-context-snapshots.ts#L22-L57)、[`terminal-agent-session-continuation.ts#L95-L101`](../../vendor/orca/src/renderer/src/components/terminal-pane/session-continuation/terminal-agent-session-continuation.ts#L95-L101) |

**换一个 AI 后三层边界拆分（客户可见历史 / 传给新模型内容 / 不可验证的远端状态）**：
1. **三层分别照实写明**：
   - **客户在界面还能看见的本地历史**：原对话已生成的本地记录与文件改动保留，不因切换清空；
   - **真正传给新 AI 模型的内容**：只带去上表摘要（有截断必须标省略）；终端无 transcript 时只带有限屏幕回卷文本，**不宣称传去了完整只读快照**；
   - **不可验证的远端服务端状态**：本地按新厂商从摘要冷启动、清除待用上下文绑定（[`agent-session-continuation.ts#L39-L40`](../../vendor/orca/src/shared/agent-session/conversation-context/agent-session-continuation.ts#L39-L40)），但**不向客户作「原厂云端服务端缓存已清空」这类不可验证承诺**；同时当在同一对话里再切回原厂商时，Orca 允许按 `previousHandleChain` 尝试恢复旧会话句柄（[`agent-session-record-provider-switch.ts#L111-L129`](../../vendor/orca/src/main/runtime/agent-session/records/agent-session-record-provider-switch.ts#L111-L129)）。
2. **全部推理 / 思考过程**：原 AI 每一轮产生的思考链内容 **100% 丢弃**，不传入摘要（[`agent-session-handoff-context.ts#L77-L79,L127-L129`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L77-L79)）。
3. **历史图片与对方不支持的内容（必须显式提示，禁静默丢弃）**：历史轮次发过的图片不再作为图片内容传给新 AI，一律降级成文本路径占位 `[image] <path>` 或 `[image omitted]`（[`agent-session-handoff-context.ts#L86-L88`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L86-L88)、[`worker-transcript-text.ts#L35-L37`](../../vendor/orca/src/shared/native-chat/transcript/worker-transcript-text.ts#L35-L37)）。**切换前与切换分隔中必须显式提示「历史图片/特定附件在新 AI 上无法直接保留」，绝不静默丢掉**；需要新 AI 看图时由客户再发一次。
4. **正在跑的工具进程、Shell 环境与内置子代理状态**：正在执行中的工作必须先停稳或另起重跑，终端环境变量/目录状态/MCP 会话态不继承；界面可视化卡片指令会被剥离（[`agent-session-handoff-context.ts#L85`](../../vendor/orca/src/shared/native-chat/transcript/agent-session-handoff-context.ts#L85)）。
5. **未确认审批与未回答提问的可点交互能力**：旧对话里还没点同意的审批或提问，只能作为只读文字记录，换过去后点不了原来的确认按钮（[`agent-session-saved-prompt-text.ts#L49-L81`](../../vendor/orca/src/main/native-chat/conversation-context/agent-session-saved-prompt-text.ts#L49-L81)）。
6. **超长早先历史与厂商专属参数**：超出 `36,000` 字符与 `8,000` 工具预算的早期记录会被省略（需明确告知客户已省略，详见上表）；原生专属模型选项各自独立重置，新 AI 需要按自身来源重新确定型号。

---

## 9. 权限与协作技能（严格对齐 2618-7 与 2618-8）

### 9.1 权限默认值、上限控制与客户唯一批准权

1. **不沿用 Orca 的完全访问默认值（2618-7 第 2 条）**：
   - Orca 源码目前在**两处**写死了 `'full-access'` 默认值：全局设置 [`default-global-settings.ts#L260`](../../vendor/orca/src/shared/settings/default-global-settings.ts#L260)（`agentPermissionDefault: 'full-access'`）与原生聊天设置 [`default-native-chat-settings.ts#L23`](../../vendor/orca/src/shared/settings/default-native-chat-settings.ts#L23)（`nativeChatPermissionMode: 'full-access'`）。
   - **1.0 强制要求**：这两处默认都改掉——**原生聊天默认「每次询问」（`'ask'`）**，**终端沿用工具自己的默认设置**；仅当客户主动调整设置时才放宽。
   - **DeepSeek Harness 特别对齐（2618-8 第 2 条与 [`#8009185846`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8009185846) / [`#8010039321`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010039321) 硬闸）**：W 实测已证明 Harness 调星芒专用 MCP 工具不弹窗（无需为专用工具另加放行白名单），但 `0.3.0-rc.4` ACP 仅对明确扩权观察到权限请求、未证实普通写文件与跑命令都会先问；在「每次询问」档下须实证**普通文件/命令写入**和**客户自己装的 MCP 服务器**都会先询问客户，**未全部实证达 §5.4「每次询问」前，界面不得标「每次询问」（改写实际说明）、严禁向客户承诺该权限，且需要「每次询问」权限上限的子任务绝不分配给 DeepSeek**（也不得降级采用直接改项目目录的档位）。
2. **子会话权限绝不能比主会话大（2618-7 第 1 条）**：

| 主会话形态与当前权限 | 子会话实际权限上限与目标行为 | Orca 现状与 1.0 必须达到的适配要求 |
| :--- | :--- | :--- |
| **原生聊天 · 「每次询问」** | 子会话上限 **「每次询问」** | `worker-chat-permission.ts` 已按 `accessRank` 封顶；不支持「仅接受编辑/自动」的工具自动落回「每次询问」（[`agent-chat-permission-support.ts#L117-L133`](../../vendor/orca/src/shared/agent-launch/permissions/agent-chat-permission-support.ts#L117-L133)） |
| **原生聊天 · 「接受编辑 / 自动」** | 子会话不得高于主会话当前档位；若子 AI 自己设为更严则取更严 | 与主会话同享或按 `accessRank` 取小；若工具无法满足该上限限制，**暂停该任务并告诉客户原因** |
| **原生聊天 · 「完全访问」** | 仅此情况允许子会话按各自配置最高开到「完全访问」 | 仅主会话明确放开时才放开，从不反向抬高 |
| **原生聊天 · 工具自己设置（`own`）或无法确认** | 子会话一律 **「每次询问」** | 核对 [`worker-chat-permission.ts#L62-L68`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/worker-chat-permission.ts#L62-L68)：目前主会话为 `own` 时仅对跨厂商返回 `undefined`、对同厂商会透传 `own`，1.0 适配须一并改为固定落「每次询问」 |
| **主会话开在终端里** | 子会话一律 **「每次询问」**（无论开聊天子会话还是终端子会话） | 核对 [`worker-chat-permission.ts#L26-L33,L62-L64`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/worker-chat-permission.ts#L26-L33) 与 [`worker-placement-topology.ts#L83-L126`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-placement-topology.ts#L83-L126)：原生聊天遇终端发起返回 `undefined` 会退回全局默认，终端子会话启动入口尚未接收父权限封顶参数；**1.0 必须统一注入上限，终端主会话及所有终端子会话未得更严限制时一律以「每次询问」启动**，工具无法满足限制时暂停并告知客户 |

3. **只有客户能批准，主会话 AI 可拒绝不能代同意（2618-7 第 3 条）**：
   - `orchestrationCoordinatorApprovalsEnabled`（[`default-global-settings.ts#L174`](../../vendor/orca/src/shared/settings/default-global-settings.ts#L174)）在 1.0 **永久保持关闭（`false`）**、在设置界面完全隐藏、即使升级自带有历史配置也不得放开；同时 [`worker-approval-access.ts#L45-L65`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/access/worker-approval-access.ts#L45-L65) 只允许主会话 AI 调用 `deny`（拒绝并附带理由），任何 Agent 的批准请求均被拒绝。
   - 所有四类入口（新建子会话、复用已有会话、关闭重开与排队后投递）在派发前都必须复核当前账号、工作区、计费来源与上述有效权限上限，条件不符或无法证明时直接拒绝（见 §4.1 第 1 项与 §11.1）。

### 9.2 `orchestration` 技能沿用与安全装卸

1. **技能内容与专用 MCP 工具协同（不跑 `orca` 命令）**：
   - Orca 原生 [`orchestration.md#L38,L62-L64`](../../vendor/orca/src/cli/skills/guides/orchestration.md#L38) 默认教主会话 AI 在当前工作区新开子会话（`--worktree current --agent <agent>`）、仅在明确继续/返工或用户指定时用 `send` / 已有工作区、不默认新建 Git 副本。该工作落点规则与 §10.1 完全一致。
   - 接入 `M1-10` 后，在星芒项目会谈里派活、验收与交结果统一使用 §2.3 的**星芒 5 个专用 MCP 工具**（由星芒通过系统指令提示使用，AI 不在会话里执行 `orca` Shell 命令）；供内置/外部协同的 `orchestration` 技能包本体的内容原则与 2618-7 安全装卸边界仍完整遵循下列第 2 项。
2. **安装归 L2、单独记录安装归属、卸载不伤客户原有技能**：
   - 安装配置工具时通过 [`bundled-skill-installation.ts#L25-L37`](../../vendor/orca/src/main/skills/bundled-skill-install/bundled-skill-installation.ts#L25-L37) 部署 [`bundled-skill-sources.ts#L13-L24`](../../vendor/orca/src/main/skills/bundled-skill-install/bundled-skill-sources.ts#L13-L24) 中的 `orchestration` 技能桩；写入外部工具根目录前仍先走 **M0-14 L2 显式授权与原子备份**。
   - 安装前复用 `classifyBundledSkillPath`（[`bundled-skill-classification.ts#L36-L45,L76-L137`](../../vendor/orca/src/main/skills/bundled-skill-install/bundled-skill-classification.ts#L36-L45)）核对目标文件夹与已发布 SHA-256 指纹：若发现客户已自建同名技能（`other`）或改动过技能（`edited`），一律 `leave` 保留客户原件，不覆写。
   - **安装归属独立登记（对齐 [`M1-02c` 实测结论](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007763756)）**：内置技能的名称、内容摘要或目录链接本身**不能单独证明它归星芒安装**（客户本机可能原本就有原版内置技能）。因此凡由星芒安装或更新成功的 `orchestration` 技能，**星芒 1.0 必须在本机受控状态区单独记录安装归属、目标路径与原文内容摘要**；未由星芒写入的原有副本不补记为星芒归属。
   - **补齐卸载缺失与双校验清理**：Orca CLI `SKILL_HANDLERS`（[`skills.ts#L7-L23`](../../vendor/orca/src/cli/skills/skills.ts#L7-L23)）原生没有 `skills uninstall` 命令，云安装删除管线 [`skill-remove-transaction.ts#L62-L160`](../../vendor/orca/src/main/skills/managed-remove/skill-remove-transaction.ts#L62-L160) 只认云端安装回执，而通用 [`skill-deletion.ts#L59-L90`](../../vendor/orca/src/main/skills/skill-delete/skill-deletion.ts#L59-L90) 属于用户显式勾选删除、不等于自动卸载安全。因此星芒卸载逻辑必须同时核对 **「存在星芒自己的安装归属记录 + 实际文件摘要与登记原文一致（未被客户改写）」**：两者皆满足才经原子事务清理；**缺归属记录、客户已改过内容或无法确认归属的目录与链接一律逐字节保留**。

---

## 10. 在哪里干活、同文件强制排队与可选 Git 副本

### 10.1 在哪里干活（2026-12-24 04:27 更正，Alex 可随时改）

> **口径标识**：以下 3 条为 Nova 按 Alex 2026-12-24 意见整理，**Alex 可随时改**；此前「默认先发给已有会话」与「默认每个子会话建 Git 副本」的写法均已作废。

1. **默认同项目文件夹新开子会话**：每次派活中的新任务，默认在**同一个项目文件夹里新开一个子会话**（`--worktree current`，收在主会话下方），**不建 Git 副本**。普通非 Git 文件夹也同样停留在当前目录，严禁对其自动执行 `git init`（[`folder-worktree-placement.ts#L5-L34`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/folder-worktree-placement.ts#L5-L34)、[`placement-and-remote.md#L3-L6`](../../vendor/orca/src/cli/skills/guides/orchestration/references/placement-and-remote.md#L3-L6)）。
2. **返工、补充要求发回原来那个子会话**：同一任务退回重做或补充要求时，直接发回原来那条 `dispatch:<id>`，不另开新任务；若终端缺可用会话编号或关闭后无法重开触发 `started_fresh`，**必须在启动前拦停**（`effectsApplied: false`），先向客户明示将带上上次任务与汇报新开（**绝不称作「原对话」**）并征得同意后再起新会话，新开后继续关联原逻辑 `taskId`。原生聊天与终端第 8 项已完成 Windows 24 条夹具实测（见 §2.2 第 8 步与 [`#8008700252`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008700252)），**Nova 已指定由 G 在 `M1-10` 内补齐按 `dispatchId` 精确匹配本轮归属的修复（同步记入 `docs/upstreams.md`）并复验**；碰上未结束自动关闭且回执明确未启动（`effectsApplied: false`）时按 §6.3 第 3 条隔 1~2 秒单次重发，而交回阶段被拒绝不自动重做。
3. **只有客户点名某个已有会话，才发到那里**：仅当客户明确点名项目里已开的某条对话时，主进程才把本次任务通过接口给出的规范化会话编号（`dispatchTargetHandle`）发过去，不点名绝不擅自往客户正聊着的旧对话里插派活任务。

### 10.2 默认同目录不重叠并行、同文件强制排队、主会话自改完成判定、监控忽略与补留（`2622-10` / `2622-11`）

> **已实测事实与最新裁定（[Linux 实跑](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007535571) + Nova [`#8010039321`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010039321) / [`#8010704163`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8010704163) / [`#8011589739`](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8011589739) / [`#8011617453`](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8011617453)）**：两个会话同时改同一文件时先写修改会静默丢失；前一个完成后 Orca 只把下游置为 `ready`，**不会自动启动下一个**。1.0 定为：**清单是用来排先后、防互相盖掉的，不是权限（每个会话能不能改文件仍完全由各自权限档位管，「每次询问」照样每次都问、绝不放宽）**；**同项目文件夹内，改不同文件、互不重叠的任务默认并行启动（Git 仓库与普通非 Git 文件夹遵循同一规则）**；仅当声明写范围重叠（**含主会话自己改文件**）、或底层监控/引擎无法守住「撞文件前先保前版」时，才强制串行排队。

1. **怎么判断会不会改到同一文件、主会话自改行怎么做完 & 宿主放行条件**：
   - **主会话自改文件纳入清单**：派活前第 2 步提交任务清单时，**主会话自己准备改动的文件同样必须列作清单中的一行**（标注责任方为「主会话」与具体 `writeScope`），与所有子任务一起参与路径重叠校验。
   - **确定性路径重叠判定**（每个任务须声明 `readonly` 或明确的相对根路径 `targetPaths`；无法收敛范围视作全项目排他写锁 `'*'`，经大小写、分隔符规范化与真实路径还原比对）：
     - 任一方为全项目写锁 `'*'`，直接判定冲突；
     - 任意两项写任务（**含主会话自改行与任一子任务**）的 `targetPaths` 存在同一文件、一方目录是另一方文件/目录的祖先前缀，或落入本节第 3 项的 15 个监控忽略目录，判定为冲突/不安全并行；
     - 判定不冲突的任务，无论项目是不是 Git 仓库，只要引擎与实时监控达标即**默认并行**；判定冲突的任务（即使主会话与子任务重叠），**无论主会话 AI 有没有写 `--deps`，主进程都按清单顺序强制写入串行排队并在界面明示「等哪项任务（含主会话/子任务编号）、哪个文件」**，未通过本轮验收前严禁并发启动。
   - **主会话自改行用什么事件结束、宿主何时放行下游（Nova `#8011617453` 第 2 点，不加第 6 个工具）**：
     - **`处理子任务` 的 `通过` 可以用在主会话自己的那一行上**，不需要新增第 6 个工具。它**只能结束主会话自己这一行**，不能借此多启动清单以外的任务，也不能替任何子任务调用 `交回结果`。
     - **宿主释放该行写锁并放行下一行前的 3 条硬核对**（全部对上才放行，且每行单次回执只生效一次；普通聊天说「做完了」或未达条件一概无效）：
       1. 清单当前正轮到主会话这一行执行；
       2. 主会话此刻**没有还在跑的改文件工具调用或命令行执行**；
       3. 主会话这一行的实际改动完全符合本节第 3 项的范围规则（若未勾「只许改列出的文件」且改了清单外空闲文件，必须已写明理由）。
     - **主会话说完话却忘记结束自己这一行的兜底**：当主会话这一轮已经说完话、但尚未调用 `处理子任务(通过)` 结束自己这一行时，**宿主先自动提醒它一次**；提醒后仍未结束的，**由界面直接问客户要不要继续，绝不自动放行下一行**。
   - **运行中途碰未列文件的核心边界**：**项目文件夹以外的文件一律照旧拦下**；项目文件夹内则区分任务确认时有没有勾选 **「只许改列出的文件」**（默认不勾），以及目标文件有没有被其他任务占用或刚改过（详见第 3 项统一规则；主会话与子会话适用同一条规则）。

2. **前一个做完后，由谁来启动下一个（填补 Orca 不自动启动下游的缺口，对应 `2622-8` / `2622-9`）**：
   - **主路径（宿主校验本轮决策回执后，星芒协调层自动拉起）**：
     1. 前一项完成交回/收尾（子会话提交 `交回结果` 后 Orca 仅将满足 `deps` 的下游在任务表里置为 `ready` [`task-store.ts#L215-L240`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-store.ts#L215-L240)，**此时不启动下游**；主会话自改行由其主动收尾）；
     2. 子任务核查后由主会话调用 **`处理子任务`（`动作: 通过`）**，主会话自改行同样由主会话调用 **`处理子任务`（`动作: 通过`）**——或由客户直接在宿主卡片点击签发——无论哪种入口都强制经过宿主构建并校验绑定当前等待项 `(runId, taskId, dispatchId, round, coordinatorSessionId)` 的一次性验收通过回执（以及主会话自改行的 3 条核对、多改空闲文件理由核对）→ 主进程校验一致并立即释放该项占有的文件写锁；**普通聊天文本、子任务输出正文、过期/已用回执或 Orca 单独一个 `ready` 状态一概不释放写锁、不放行下游**；
     3. **星芒主进程协调调度器**检测到依赖全部具备本轮有效验收通过回执（且状态为 `completed`）、目标 `writeScope` 写锁全部空闲的下一条 `ready` 任务后，依据客户在第 2 步已一次性确认的任务清单，自动调用 `workerStart` 启动下一个子任务（不需客户再重选清单）。
   - **退回/失败阻断与宿主占用排队**：
     - 若前一项失败、处于 `escalation`、触发熔断、待核查尚未签发本轮验收回执，或**经 `处理子任务(退回)` / 客户退回原会话返工（自动退回最多 `2` 次）且尚未通过本轮验收**，**严禁释放写锁或启动下一项下游任务**，下游任务继续停在排队等待态并提示阻塞原因；
     - 客户点名复用的已有会话若正被另一任务占用，**由星芒宿主调度器负责该派活任务排队**，不使用传话的 `queue` 参数代替派活调度；
     - 若前一项已交回/停下且主会话因异常、断网或客户暂停未能继续推进（或经 1 次提醒仍未结束自己的自改行），界面在核查卡片上保留客户手动点击「验收通过并启动下一项」或「继续/放行」签发回执的兜底动作，由星芒主进程校验后拉起下一项。

3. **监控盲区、写者归属、三家记录审计与统一范围规则（`2622-10` + `2622-11`）**：
   - **五层留版与监控真实能力边界**：
     1. **启动前基线**：多任务并行启动前，对已知目标路径及项目目录建立启动前基线指纹/副本（存入 `userData/orca/`）。
     2. **运行期复用 Orca 实时文件监控（变动即留副本 copy-on-change）**：复用 Orca `orca-sidecar watch`（[`rust-sidecar-discovery.ts#L33-L38`](../../vendor/orca/src/main/ipc/filesystem/watcher-process/child-lifecycle/rust-sidecar-discovery.ts#L33-L38)；Win32 `64 KiB` 缓冲 [`windows_watcher.rs#L44`](../../vendor/orca/native/orca-sidecar/src/windows_watcher.rs#L44)、`50ms` 合并 [`watcher.rs#L27`](../../vendor/orca/native/orca-sidecar/src/watcher.rs#L27)）与 Node 回退（[`parcel-watcher-child-launch.ts#L72-L90`](../../vendor/orca/src/main/ipc/filesystem/watcher-process/child-lifecycle/parcel-watcher-child-launch.ts#L72-L90)），经 JS 批处理（`75ms` 前导 / `100ms` 间隔 [`filesystem-watch-batch-window.ts#L5-L6`](../../vendor/orca/src/shared/file-watch/filesystem-watch-batch-window.ts#L5-L6)、[`filesystem-watcher-local-events.ts#L56-L95`](../../vendor/orca/src/main/ipc/filesystem/watchers/filesystem-watcher-local-events.ts#L56-L95)）捕获改动并立刻拷贝前版/新版副本到 `userData/orca/`。（注：WSL 默认 `2s` 轮询 [`wsl-watcher-spawn.ts#L20`](../../vendor/orca/src/main/ipc/filesystem/watchers/wsl-watcher-spawn.ts#L20)；Orca 原生 Git 回合快照 [`git-checkpoint-capture.ts#L269-L301`](../../vendor/orca/src/main/native-chat/checkpoints/git-checkpoint-capture.ts#L269-L301) 是每回合结束才采一次、`30` 就绪/`50` 行/`5s` 超时且跳过非 Git/`.gitignore`/LFS，不能代替回合内实时留版。）
     3. **Orca 监控不看这 `15` 个忽略文件夹（`2622-11` 第 2 点，[`watcher-ignore-dirs.ts#L3-L19`](../../vendor/orca/src/shared/file-watch/watcher-ignore-dirs.ts#L3-L19)）**：Orca 监听在任何目录层级均跳过 **`.git`、`node_modules`、`dist`、`build`、`.next`、`.cache`、`target`、`.venv`、`__pycache__`、`.dart_tool`、`.gradle`、`.turbo`、`.jj`、`.pytest_cache`、`.codegraph`**。1.0 规定三条刚性约束：
        - 清单里写明的文件落在这些文件夹内时，**强制排队，不同时做**；
        - 没标、但事后发现有任务改到了这些文件夹里的文件时，**绝不宣称「已留前一版」**；
        - 安装依赖、打包构建在这些忽略目录内生成或更新的文件**不算撞车，不因此停下来**。
     4. **监控不知道是谁改的 & 客户自己的改动保护（`2622-11` 第 3 点）**：文件监控只报告哪个文件变了，不识别写入进程或会话（客户在编辑器、同步盘、格式化工具里改也会触发）：
        - 改动归属哪个任务，**必须以那个会话自己的工具调用/改动记录为准**，不靠监控事件猜写者；
        - **对不上任何任务会话改动记录的变更**，界面明确提示 **「不是这几个任务改的，可能是你或别的软件」**，**绝不算到任何 AI 头上**；
        - **客户自己在任务运行期间修改过的文件，也要靠基线/监控留住前一版**，绝不能被后续运行的 AI 任务悄悄盖掉。
     5. **监控不可用 / 溢出 / 熔断 → 自动降级串行，以及合并窗口（`~125–150ms`）内三家实码记录完整度审计（严禁从截断层恢复）**：
        - 命中 Windows UNC `/^[\\/]{2}/` 或 macOS `/Volumes/`（[`filesystem-file-watch.ts#L29-L36`](../../vendor/orca/src/main/ipc/filesystem/watchers/filesystem-file-watch.ts#L29-L36)）、盘符/UNC 根目录（[`filesystem-drive-root.ts#L4-L26`](../../vendor/orca/src/shared/file-watch/filesystem-drive-root.ts#L4-L26)）、事件缓冲溢出 `>5,000` 条（[`filesystem-watch-event-buffer.ts#L3`](../../vendor/orca/src/shared/file-watch/filesystem-watch-event-buffer.ts#L3)）或崩溃熔断 `2 分钟内 3 次 → 暂停 5~60 分钟`（[`parcel-watcher-crash-fuse.ts#L1-L10,L20-L94`](../../vendor/orca/src/main/ipc/filesystem/watcher-process/supervision/parcel-watcher-crash-fuse.ts#L1-L10)），以及 WSL `2s` 轮询环境，**同一目录写任务自动降级为串行**（仅 `readonly` 可并行）。
        - **Orca 公共截断层（绝不能用来恢复文件内容）**：Wire 历史列表 `16 KiB`（[`agent-session-item-wire-form.ts#L21,L40-L70`](../../vendor/orca/src/main/native-chat/agent-session-wire/publication/history/agent-session-item-wire-form.ts#L21)）、详情限制 `4032 KiB`（[`journal-item-detail-limit.ts#L5`](../../vendor/orca/src/main/native-chat/agent-session-journal/journal-item-detail-limit.ts#L5)）、历史导入 `16 KiB`（[`journal-transcript-import-limits.ts#L3`](../../vendor/orca/src/main/native-chat/agent-session-journal/history-import/journal-transcript-import-limits.ts#L3)、[`journal-payload-bounds.ts#L119-L140,L183-L204`](../../vendor/orca/src/main/native-chat/agent-session-journal/item-lifecycle/journal-payload-bounds.ts#L119-L140)）、UI 编辑预览 `96k chars / 2k lines`（[`native-chat-edit-model.ts#L29-L32`](../../vendor/orca/src/shared/native-chat/tools/native-chat-edit-model.ts#L29-L32)）、已完成条目 `tool-call.output` 永久中段截断 `64 KiB`（[`journal-tool-output-cap.ts#L14,L61-L85`](../../vendor/orca/src/main/native-chat/agent-session-journal/journal-tool-output-cap.ts#L14)）。

| AI 引擎 / 方式 | 合并窗内紧邻覆盖能不能追回？ | 已核实实码依据与缺口 | 1.0 并行 / 串行与 M1-02 / M1-10 必补项 |
| :--- | :--- | :--- | :--- |
| **Codex** | **有条件完整**（内建文件编辑可追；Shell 改文件例外） | 实时 App Server `fileChange.changes[]`（`128 MiB` 帧上限 [`provider-record-reader.ts#L15`](../../vendor/orca/src/main/provider-process/provider-record-reader.ts#L15)）与 rollout（[`codex-rollout-item-projection.ts#L154-L170`](../../vendor/orca/src/main/codex/history/rollouts/codex-rollout-item-projection.ts#L154-L170)）保留完整改动，SQLite `diff.patch` 绕开 64 KiB 截断（Zstd `output_blob` `512B–2MiB` [`journal-stored-output.ts#L22-L24,L134-L181`](../../vendor/orca/src/main/native-chat/agent-session-journal/journal-stored-output.ts#L22-L24)）。**但 Orca 当前投影存在 4 处缺口**：[`codex-file-change-patch.ts#L42-L57`](../../vendor/orca/src/main/codex/structured/items/codex-file-change-patch.ts#L42-L57) 多文件 `>16 KiB` 丢头且单文件丢 `kind`、[`codex-item-field-readers.ts#L5-L8`](../../vendor/orca/src/main/codex/app-server/codex-item-field-readers.ts#L5-L8) 过滤空 `diff`、[`provider-frame-disposition.ts#L50`](../../vendor/orca/src/main/native-chat/agent-session-wire/providers/provider-frame-disposition.ts#L50) 丢 `turn/diff/updated`、[`codex-unfinished-item-body.ts#L66-L68`](../../vendor/orca/src/main/codex/structured/items/codex-unfinished-item-body.ts#L66-L68) 中断丢 patch | 监控健康时**允许并行**；**`M1-10` 恢复旁路严禁走投影层**，必须直接读取原始 `fileChange.changes[]` 或 rollout JSONL + 启动前基线 |
| **Claude Code** | **有条件完整**（内建 `Edit`/`MultiEdit`/`Write` 流保留入参；`Write` 前文目前被丢弃） | 实时 `stream-json` 保留完整 `tool_use.input`（[`claude-structured-item-translation.ts#L123-L132`](../../vendor/orca/src/main/claude/structured/journal/claude-structured-item-translation.ts#L123-L132)）；**但实码核实严重缺口**：[`claude-message-journaling.ts#L236-L271`](../../vendor/orca/src/main/claude/structured/journal/claude-message-journaling.ts#L236-L271) 丢弃了 `tool_use_result.originalFile` 与 `structuredPatch`（Orca 全仓 `0` 处读取 Claude `originalFile`，[`native-chat-edit-normalize.ts#L85-L96`](../../vendor/orca/src/shared/native-chat/tools/native-chat-edit-normalize.ts#L85-L96) 明确 `Write` 无旧文，[`transcript-line-decoders-claude.ts#L30-L77`](../../vendor/orca/src/main/native-chat/transcript-decoding/transcript-line-decoders-claude.ts#L30-L77) 把 `structuredPatch` 静默截成 `40 hunks × 400 lines`） | 监控健康时**允许并行**；**`M1-10` 必须在入库前旁路落盘 `originalFile` / `structuredPatch` 或直读原始 `.jsonl` + 启动前基线**，补齐前对 `Write` 不得依赖 Orca 投影恢复 |
| **DeepSeek Harness（`dsh` ACP）** | **现阶段先一律排队；后续靠「最后已知前文 + 截断前 `rawInput` 重放」按写法逐项放开（Nova [`#8012046744`](https://github.com/xufei5620/xingmang-ai-manager/pull/2622#issuecomment-8012046744)）** | W 在 `M1-02` 实测 `dsh@0.3.0-rc.4`（[`#8011926268`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8011926268)）：`edit`/`write`/`apply_patch` 共 `20` 次写入、`40` 条原始 ACP 消息中 `content.type === 'diff'` 为 `0`，**在进入 Orca 之前已不发 `oldText` / `newText`**（[`acp-tool-timeline.ts#L271-L280`](../../vendor/orca/src/main/acp/timeline/acp-tool-timeline.ts#L271-L280) 只在收到 `diff` 时才转换，另丢 `>31 MiB` 行 [`acp-peer-limits.ts#L4`](../../vendor/orca/src/main/acp/transport/acp-peer-limits.ts#L4)、transcript 无 diff [`dsh-session-transcript.ts#L174-L295`](../../vendor/orca/src/main/dsh/dsh-session-transcript.ts#L174-L295)）。原始 `tool_call` / `tool_call_update` 只带 `rawInput`（`write` 的 `rawInput.content` 是完整新文，`edit` 是 `old_string`/`new_string`，空文件或新建看基线里有没有该文件），运行期 [`acp-tool-timeline.ts#L168-L204`](../../vendor/orca/src/main/acp/timeline/acp-tool-timeline.ts#L168-L204) 会用 `boundToolInput` 截断、入库/Wire 再受 §10.2 上述截断层限制。W 对 `20` 次写入与补样（含 `262143/262144/262145` 字节、`replace_all`、统一换行并恢复原 CRLF）做写前实字节加原始 `rawInput` 重放，与落盘字节 `0` 不一致（[`#8012173096`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8012173096)）；**同时指出重放只能证明写后一致，不能独自证明写前副本未过期** | **现状一律排队；`M1-10` 截断前旁路保存 `rawInput` + 按写法重放与链式核验逐项放开**：① `dsh@0.3.0-rc.4` 不发原文，**当前同目录写先一律排队**（仅 `readonly` 或可选 §10.3 Git 副本并行）；② **`M1-10` 必须在 Orca 截断之前旁路保存原始 `rawInput`**（与启动基线、监听留存的最后已知内容配对使用，新文件/空文件由基线与已有副本判断）；③ **按写法逐个放开**：用写之前最后已知的文件内容加 `rawInput` 重放一遍（含保留源文件 CRLF 与多次匹配拒改语义），结果与真正落盘字节完全一致，**并由 `M1-10` 实证写前版本链连续、写入归属可判、参数完整无截断（含客户在基线后先改场景）**，这种写法才放开并行；**只要有一次对不上、参数被截断或前提未证实，该写法继续排队** |
| **三家通过 Shell / 脚本改文件** | **窗口内可能失真** | AI 用 `sed`/Python/重定向改同一文件时不会进入内置编辑结构化入参，超出监控合并窗或撞车恰好发生在 `125~150ms` 内可能拿不到两版中间态 | **诚实兜底**：一旦监控副本、启动基线与原厂记录均未能留住前一版内容，界面**绝不编造成功或假恢复，直接照实显示 `这个文件的前一版没留住`**，同时保留启动基线与当前磁盘版供客户对照 |

   - **统一后的范围违例与撞车处置（主会话与子会话同规则，`2622-10` + `2622-11`）**：
     1. **项目文件夹以外的文件**：一律拦停，不适用任何放宽条目；
     2. **未勾选「只许改列出的文件」（默认）改了项目内清单外、且当前无人占用/未刚被他方改动过的空闲文件**：**不停、继续做**；宿主立刻把该文件补记入该任务（含主会话自改行或子任务）的改动集合与写锁，并实时列在 **`查进度`** 与最终汇总中；主会话点 `处理子任务(通过)` 验收时，**宿主要求它对这些多改文件逐一写明理由，没写理由就不算通过、下游不启动**（主会话觉得不该改就直接退回）；
     3. **勾选了「只许改列出的文件」改到未列文件**：能在写前拦住的先停下；已经写到磁盘的保留先写/旧版与新版停下问客户，客户确认前不扩范围、不放行下游（主会话与子会话同规则）；
     4. **后写方撞上正被他任务占用、或刚被另一任务/客户手动改过的文件**（无论是否勾选严格锁，**含主会话自己中途去改子任务正占的文件**）：立刻停下后写方并保住先改/客户那版（对不上任何会话记录的标「不是这几个任务改的，可能是你或别的软件」，绝不归责于某个 AI；**若任务在客户改完之后重新读过这个文件，再基于新内容修改，不算撞车、不停下来；只有拿着旧内容去写、会盖掉客户那版时才停**），**同时展示两个版本**交客户决定怎么合并；若撞在合并窗 Shell 覆写上或落在 15 个忽略目录里且未留住前版，照实显示 **`这个文件的前一版没留住`**（忽略目录改动绝不说「已留前一版」）。

### 10.3 Git 副本只作为可选项（Nova 定的，Alex 可随时改）

- **默认关闭**：日常派活默认全在当前项目目录进行，不建副本。
- **可选开启**：仅当项目是 Git 仓库且客户**主动勾选**「为并行修改创建 Git 副本」时，才按 Orca [`worker-worktree-creation.ts#L135-L250`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-worktree-creation.ts#L135-L250) → [`worktree-add.ts#L60-L120`](../../vendor/orca/src/main/git/worktrees/creation/worktree-add.ts#L60-L120) 为对应子任务创建隔离 worktree；**普通非 Git 文件夹不出现该选项**。
- **合回约束（如实写明）**：Orca 编排层**没有内建自动 `git merge` 命令**（`merge_ready` 仅是一种消息分类，[`orchestration-records.ts#L10`](../../vendor/orca/src/main/runtime/orchestration/db/orchestration-records.ts#L10)、[`lifecycle-reconciliation.ts#L109-L114`](../../vendor/orca/src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts#L109-L114)）。使用 Git 副本做完的任务，仍由主会话检查分支改动并经客户确认后合回原分支或提合并，遇到冲突交 Diff 界面处理；移除工作树默认保留本地分支防丢代码。

---

## 11. 后续实施衔接与待定项总表

### 11.1 交付给 M1-01 第 2 个 PR 与 M1-10 的接口契约重点

| 域 | 需纳入 `M1-01` 第 2 个 PR（纯接口契约）的能力 | `M1-10` 接入必达行为 |
| :--- | :--- | :--- |
| **已有可派活会话查询与四要素复核** | 直接返回项目下所有已开可用会话的规范化 **`dispatchTargetHandle`**、所属 `(siteId, userId)`、AI 厂商、计费来源与当前忙闲状态；点名占用排队态 | 客户点名已有会话或传话直接使用该编号（不手拼 `structured-agent-session-`）；**新建、复用、重开、排队后投递均由主进程逐次复核账号、工作区、计费来源与有效权限上限，变化或无法证明立即拒投并保留原会话** |
| **主会话 → 子会话投影与返工拦停** | 独立返回主会话、关联子会话（含逻辑 `taskId` 与多轮 `dispatchId` 关联、点名关联标记）、各自 AI 与计费来源标签、当前权限标签、`started_fresh`/缺会话编号降级待确认态、已保留/autoReleaseAt 状态 | 渲染项目折叠树与嵌套子会话；支持点开看、直接插话自动调 `workerKeepOpen`；**无法重开触发 `started_fresh` 或终端缺会话编号新开前拦停请求确认且绝不标「原对话」；点名已占会话由宿主排队（不用传话 queue）；同秒返工精确匹配本轮仍有效归属且交回未确认时保留成果暂缓下游、不自动重做** |
| **星芒专用编排工具、宿主单次回执与按会话临时钥匙（M1-10 前提）** | ① **5 个专用工具**（主会话 3 个：`提交任务清单`〔含每项可选「只许改列出的文件」〕/ 只读 `查进度`〔含补记的清单外修改与外部改动标识〕/ **`处理子任务`**〔子任务通过/退回/答复提问，以及结束主会话自改行〕；子会话 2 个：`交回结果` / `提问`）与项目根边界校验；<br>② 宿主绑定 `(runId, taskId, dispatchId, round, coordinatorSessionId)` 单次回执、自动退回最多 `2` 次、仅 6 种情况停等、明示决定人+理由，**以及主会话说完未关闭自改行时的 1 次提醒+界面问客户兜底**；<br>③ 独立本机回环令牌、未正式交回提取与晚到去重 | 接入 `session-mcp-launch.ts` / `session-host-mcp-delivery.ts` / `terminal-mcp-launch.ts` 与独立回环通道：**复用前双核验本轮新身份生效且旧授权撤销**；**免审批仅限已证实送达且无同名遮蔽的星芒本角色工具**；未勾「只许改列出的文件」时多改空闲文件须在 `通过` 时写理由；DeepSeek 未实证普通写/命令及客户自装 MCP 均先问前不接「每次询问」子任务 |
| **默认并行、主会话自改行闭环、忽略目录、归属与三家审计** | 任务清单（`goal` / `requirements` / `writeScope` / `onlyListedFiles`，**含主会话自改行**）、`targetHandle`、**出清单阶段查安装状态**、冲突等待明示、Orca 监控 copy-on-change、`15` 个忽略目录识别、按会话写记录归属与外部修改提示、双版合并展示 | 互不重叠任务（Git/非 Git 同规则）**默认并行**；**主会话自改行重叠串行、经 `处理子任务(通过)` 且核对 3 条件后释放写锁**；Codex/Claude 旁路直取原始增量/原文，**DeepSeek（`dsh@0.3.0-rc.4` 不发 `oldText`）现阶段先一律排队，在 `M1-10` 于 Orca 截断前旁路保存原始 `rawInput`**，待实证「最后已知前文 + `rawInput` 重放与落盘字节完全一致」且写前版本链/归属成立后再按写法逐项放开（有 1 次对不上或参数被截断继续排队）；未勾范围锁多改空闲文件继续并补记、勾了必拦或问客户、项目外照旧拦；客户运行中手改保留客户版并标「不是这几个任务改的，可能是你或别的软件」；Shell 失版诚实标 `这个文件的前一版没留住`（忽略目录绝不说已留前版） |
| **五态传话状态映射（按单条与收件方）** | **按单条 `messageId` + 精确收件方**暴露真实五态 `dispatched` / `queued` / `delivered` / `replied` / `failed` 及挂起/失败白话原因 | `outstanding` 非终态、`failed-turn` 归 `queued`、`delivered` 须满足全文送达（原生 `structuredMailWasDeliveredWhole` 或终端已读确认）；严禁提示/回车/混批部分消费报「已送达」 |
| **停止 / 换号安全提示与实测 6 条 UX** | ① 停主会话与借用会话防误伤、停清状态（未停清绝不报「全部已停止」）；**客户单停子会话后向主会话补发状态通知**；② `effectsApplied: false` 自动关闭竞态状态码；③ **子会话耗时计时 + 手动停止**；④ **Claude 型号切换观测事件**；⑤ 换号清零编排钥匙 | ① 余额用完界面直报（不经主会话）；② 仅明确未启动（`effectsApplied: false`）关闭竞态隔 1~2s 自动重发 1 次；③ 模型无响应计时+给「停止」；④ Claude 余额不足换型号重试防多扣并明示；⑤ 断网/重启结果不明严禁自动补做 |
| **中断分类与换 AI 续接（M1-11）** | ① 拆清 **客户本机没网 / 站点连不上 / 太忙 / 余额不足 / 无可用账号** 与未知「出错了」；② 按钮策略（本机没网不给「换一家」；「去充值」仅限星芒来源；**余额不足时「换一家」仅列不扣星芒余额候选、无则不列**）；③ 原生聊天同对话切厂商分段计费来源、终端明确标为新开、权限不放宽及三分层边界；④ 最后一步未确认态 | 未点切换按钮零请求另一家；余额/写文件恢复不重复提交、不重复写；子会话断开时主会话 AI 不代换收费来源 |

### 11.2 对照 `M1-02c` 与 `M1-11` 实测清单与必须通过的反例

**`M1-02c`（8 项实测，隔离临时目录 + 模拟账号 + 本机假中转，不碰本机原有工具与线上站点）**：
- **Linux 已通过实测（Orca `v1.4.316`、Claude Code `2.1.357`、Codex `0.180.0`，假模型，零实站请求）**：第 `1` 项（Claude/Codex 原生聊天与终端互派交回）、第 `4` 项（已开窗口空闲/正忙互传）、第 `7` 项（点名已有对话）、以及**终端方式下的第 `5` 项（额度不足）与第 `8` 项（`autoReleaseAt` 自动关闭后返工可接回原对话）**。
- **`M1-02c` 第 `2`、`3`、`6` 项已由 W 交付并验收**。
- **`M1-02c` 第 `8` 项 Windows 24 条夹具实测已由 W 补报（[`#8008700252`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008700252)，真实 Orca 调度/存储/交回判断 + 夹具模型/CLI/PTY）**：
  - 三家原生聊天关闭后均能重新打开原会话并收到返工要求，但**新旧归属落在同一秒时 `5/5` 正式交回失败、跨秒 `7/7` 成功**（定位 `worker-terminal-resource-store.ts#L125-L151` 与 `worker-report-admission.ts#L36-L52`，**Nova 已指定由 G 在 `M1-10` 补修并记入 `docs/upstreams.md`**）；
  - 另 **`12/12` 终端对照**符合 Orca 现状：三家有可用会话编号时均构造续聊命令，缺编号时新开并带上前次任务和汇报（1.0 禁称原对话、新开前须确认）。
- **`M1-02c` 第 `1`、`4`、`5`、`7` 项及断网、重启 Windows 夹具实测已由 W 补报（[`#8008911501`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008911501)，真实调度/RPC/SQLite + 夹具模型/终端与关闭重开，含 `dsh 0.3.0-rc.4` ACP 3 轮；未重启客户设备、未连生产站）**：
  - 轮流派活 `12/12` 交回且各有 2 次唤醒，观察 `3.2s` 原生聊天无正文、Claude/Codex 终端仅收到查收提示与 `\r`、DeepSeek 终端无提示（对应 §4.2 严禁把唤醒或提示当已送达）；
  - 点名已有会话（聊天/终端各一组）保留历史，原生聊天普通消息可进运行中回合，忙时受限须区分普通传话与宿主排队派活，终端收查收提示仍未读（对齐 §4.1、§10.2）；
  - 额度与断网：Codex `402` 后子任务收束仅给主会话通用失败（四次检查未重发），带恢复时刻的 `429` 只续 `1` 次；DeepSeek ACP 输出前后 `402` 与输出途中熄线均报错并保留原派单，自动重试 `0` 次、显式补发 `1` 次均可在原派单交回（看不到供应商内部 HTTP 重试与真实扣费）；
  - 模拟关闭重开 SQLite：续接开/关均恢复 `4/4` 原生会话，开时 `3` 个未完回合续接且排队与未读各送 `1` 次、已完成项及再启均 `0` 重复；关时 `0` 发送；终端旧 PTY 消失后原派单与未读仍在、无偷发第二次。
- **`M1-02c` Windows 三家调用专用 MCP 工具对照已由 W 补报结案（[`#8009185846`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8009185846)，隔离目录 + 临时包 + 假模型 + 本机回环服务；等待 Nova 验收）**：
  - **Codex `0.180.0`（stdio）**：询问模式 + 只读沙箱下，逐项精确放行「提交任务清单」与「交回结果」分别生效且未允许服务与文件写入触发宿主审批并被拒（已证明按单服务/单工具控制有效）；
  - **Claude Code `2.1.357`（CLI / `stream-json`）**：放行 `0` / `1` / `2` 个专用工具分别执行 `0` / `1` / `2` 次，三次 `Edit` 均先触发宿主询问并被拒（优先按角色逐名限定）；
  - **DeepSeek Harness `0.3.0-rc.4`（ACP，10 用例）**：按角色仅挂单个专用服务并拒收越权与重放，已证实 Harness 调专用 MCP 不弹窗（无需另加白名单）；但受限测试仅对扩权操作触发询问、未证实普通文件/命令与**客户自装 MCP**必先问——达标前不接受或承诺「每次询问」子任务；
  - 至今 `M1-02c` Windows 隔离夹具主干（第 1–8 项、断网/重启与三家专用 MCP 通道）均已报完，其余（Orca 自动注入/确认开子会话与回执推进、社区终端 `dsh-tui`、真实桌面与系统断电、第 8 项修复同秒归属后的真端复验）明确归入 **`M1-10` 联调与真端验收**。

**必须通过的验收反例（覆盖 `2622-1` ~ `2622-11` 与 `#8008700252` / `#8009185846` / `#8010039321` / `#8010704163` / `#8011589739` / `#8011617453`，全项红线）**：
1. **同目录并行、清单外文件「默认继续 + 可选严格锁」、15 个忽略目录、客户手改保护与三家记录反例（Git 仓库与普通目录各一套）**：
   - ① **并行与权限独立**：2 个声明不重叠 `targetPaths` 的写任务（Codex/Claude + 健康实时监控），无论是不是 Git 仓库，均**默认并行**启动，同时各自「每次询问」权限档位仍逐次弹窗、毫未放宽；
   - ② **未勾 vs 勾选「只许改列出的文件」反例（主会话与子会话各测一遍）**：**没勾时**，任务（例如子任务多建一个未列的测试文件，或主会话改了一个未列的空闲项目文件）改了清单外且无人占用的空闲文件，**客户点击次数 = `0`**、文件实时出现在 `查进度` 与最终汇总中，且主会话点 `处理子任务(通过)` 若未写明多改文件理由则宿主拒收、下游启动 = `0`；**勾上「只许改列出的文件」时**，主会话和子会话分别触发同样多改动作都会拦前或停下保留两版，**客户确认前下游启动 = `0`**；试图修改**项目文件夹以外的文件**一律直接拦停；
   - ③ **未声明撞车保前版与客户手改保护反例**：两并行任务声明不同路径却改到同一个未声明文件（含合并窗内及 `>16 KiB` / `Write` 场景），第 2 个被拦停并展示先/后两版，Shell 失版诚实标 `这个文件的前一版没留住`；**任务运行中客户手动改了同一个文件**，**客户那一版保留且不被后续任务悄悄覆盖**，界面提示 **「不是这几个任务改的，可能是你或别的软件」**（归责给任一 AI = **`0`**）；
   - ④ **15 个忽略目录（`watcher-ignore-dirs.ts`）反例**：任务标的目标落在 `dist` / `node_modules` 等 15 个目录内时严格排队（并发 = `0`）；未标但误改到其中文件时界面**绝不**显示「已留前一版」；运行中执行安装依赖或打包产出命中忽略目录时**不判撞车、不触发误停**；
   - ⑤ **监控降级与 DeepSeek 截断前 `rawInput` 补留 / 逐写法放开反例（Nova `#8012046744` + W `#8012173096`）**：命中 UNC/`/Volumes/`/盘符根、事件溢出 `>5,000`、崩溃熔断，自动降级严格串行；**DeepSeek Harness `0.3.0-rc.4` 不发原文，现阶段同目录写一律排队 = `100%`**；在 `M1-10` 于 Orca 截断前旁路保存原始 `rawInput` 后，按 `edit` / `write` / `apply_patch` 逐写法验证「写前最后已知文件内容 + `rawInput` 重放（含 CRLF 恢复与 `>256 KiB` 大参数、客户基线后先改场景）与真正落盘字节完全一致，且写前版本链连续、写入归属可判、参数完整无截断」，仅全项达标的写法放开并行，**出现任一次对不上、参数被截断或前提未证实的写法继续强制排队（并发 = `0`）**。
2. **全程零多余点击、主会话自改行闭环、`处理子任务` 边界与上游拦截反例**：
   - ① **3 串行成功 `0` 点击与主会话先改 → 子任务后改反例（`2622-9` + `#8011617453`）**：3 个串行子任务依次推进及**主会话自改 `A` → 子任务再改 `A`** 场景中，按顺序各执行 `1` 次、由 `处理子任务(通过)` 收尾放行，**从点击「确认任务清单」到收到最终汇总，客户点击次数 = `0`**（不含权限确认）；
   - ② **主会话自改行未达标与忘关兜底反例**：当**主会话自改行还没做完、主会话只在普通聊天说了一句「做完了」、或主会话改到了其他子任务正在占用的文件**时，第二行启动次数 = **`0`**；主会话说完话却未调用 `处理子任务(通过)` 结束自己这一行时，宿主提醒 `1` 次，仍未结束时转界面问客户（自动放行 = **`0`**）；
   - ③ **自动退回上限、边界拦截与 `ready` 隔离反例**：同一子任务经 `处理子任务(退回)` 自动退回 `2` 次仍不通过时，第 3 次停下交客户；`处理子任务` 企图替客户批准权限、切换 AI/计费来源、增删清单外任务、替子任务交回、或传旧/已用/错 `coordinatorSessionId` 回执时，拒收 = **`100%`**；前置子任务交回且 Orca 置下游 `ready` 后，仅普通聊天、产物正文或单独 `ready` 时释放写锁 = **`0`**、下游启动 = **`0`**，签发本轮唯一有效回执后启动恰好 = **`1`**；
   - ④ **返工与同秒交回反例**：`started_fresh` 或终端缺编号降级新开前客户未确认则新开 = **`0`** 且不标「原对话」；**同秒交回修复（G `M1-10`）必测 4 景**：同秒返工交回成功、跨秒返工交回成功、新旧回执乱序不互覆、同轮正式交回严格仅收 `1` 次；点名已占会话走宿主排队（不用传话 `queue`）。
3. **五态与停清边界反例**：① 混批传话仅消费一条或仅发短提示时，未消费条目保持「排队中」（标「已送达」 = **`0`**）；② 停掉借用原会话里的派活时，原会话当前正常对话回合不停、原窗口不关；存在任一 `unconfirmed` / `starting` 停止态前界面出现「全部已停止」 = **`0`**；③ 应用重启时已发未确认消息经 `StructuredMailAuthority` 对账，既不重投也不误标「已送达」。
4. **四要素与复用授权双核验安全反例**：① 在新建、复用已有、重开与排队后投递前分别模拟账号切换、工作区变化、计费来源变动或权限上限无法证明，主进程均拒投（`effectsApplied: false`）且原会话完整保留；② **复用与送达校验反例**：分别构造「旧授权未撤销 / 本轮新身份未生效」「同名用户 MCP 遮蔽或未送达」「无法证明送达」「企业策略受限（`claudeRefusesMcpConfig`）但原生聊天可用 / 原生亦不可用」场景——前 3 项拒投 = **`100%`** 且免审批生效 = **`0`**，第 4 项先证原生可用才提示切换、否则直报无法派活。
5. **专用工具与报错反例**：① Codex / Claude 在「每次询问」下派活、答复、验收与交回期间执行 `orca` 命令 = **`0`**，同时子会话未授权 MCP、`Edit` 改文件与跑命令仍正常询问；DeepSeek 在未实证普通写/命令和**客户自装 MCP**先问前不得接收「每次询问」权限子任务；② 主会话额度用完无法说话时界面直接亮提示，**断网或电脑重启后状态不明任务自动补做 = `0`**；③ 仅当返工关闭竞态回执明确为 `effectsApplied: false` 时自动延迟重发 = `1` 次；④ 未正式交回仅展示本轮最后回复并标「没有正式交回」，晚到回执幂等去重不重复推进。

**`M1-11`（模拟中转全检，真模型实测等 Alex 同意另排）**：
- 本机假中转下分别触发**客户本机没网、站点连不上、太忙、余额不足、无可用账号**（DeepSeek、Codex、Claude 各一次），验证均原地停顿保留内容，其中**本机没网时不出现「换一家接着做」按钮**，星芒余额不足时**「换一家接着做」仅列出不扣星芒余额的可用来源（全扣星芒余额则不显示候选）**；
- 互切另外两家各一次，核对新 AI 收到目标、任务清单与近期对话且权限不变大（省略、图片与三分层历史边界提示可见）；
- 余额不足充值继续与写文件断在中间恢复均不重复提交、不重复写；未点按钮前对另一家请求为 `0`。

**PR `#2640` 三轮交叉复核反例验收总表（归入 `M1-10` 真实现逐条跑绿，一条都不能少）**

| 序号 | 对应轮次与条目 | 场景 | 应该的结果 |
| :---: | :--- | :--- | :--- |
| `R1-1a` | W 第一轮第 1 条 | 应用中心 `notifyViewVisibility` / `getOverviewSnapshot` / `getAppResumeSnapshot` / `acknowledgeAlert` 未返回前发生跨站或切号（如 `xm` 切到同号 `api`） | 原调用返回 `ACCOUNT_SWITCHED`，零修改新账号状态、零广播旧代次事件，绝不混入旧账号数据或把旧数据标成新代次 |
| `R1-1b` | W 第一轮第 1 条 | 账号 A 提交派活计划或发送传话后切到账号 B，B 换自己的项目与主会话复用 A 的 `runId` 提交，或 A 的迟到回信到达 | B 复用 A 的 `runId` 必被拒（归属、登录代次、项目严格隔离），B 查不到 A 的消息，A 的迟到回信不得改变 B 状态或发给 B |
| `R1-2a` | W 第一轮第 2 条 | 提交任务清单后调用 `stopRunOrWorker({ runId, includeActiveWorkers: true })` 返回 `stopped`，再用原 `planId` + `receiptId` 调用 `confirmTaskPlan` | 旧回执已失效并拒收，不得创建子任务或持写锁 |
| `R1-2b` | W 第一轮第 2 条 | 子任务退回换轮、等候验收、等重开或停止未确认时，重放上一轮或错轮回执；`includeActiveWorkers` 停止等候验收任务；确认重开撞锁 | 严格核对当前轮次、派单编号、等待项和停止态，过期回执一律作废；整单停覆盖 `awaiting-coordinator-review`；确认重开按实际写锁决定立即启动或排队 |
| `R1-3` | W 第一轮第 3 条 | 子任务单独请求 `permission-approval` 时先尝试用普通答复 `reply-question` 或主会话工具入口批准，再由客户本人明确批准；严格范围越界或达到自动退回上限后用原验收回执放行 | 权限批准仅允许客户本人走界面明确批准（`grant-permission`），普通答复或主会话工具入口一律拒收，客户本人明确批准后应继续当前任务；越界与达退回上限立即作废原验收回执 |
| `R1-4` | W 第一轮第 4 条 | 清单中 `dsh` 询问模式未核实、出清单后改工具为未安装、指定其他项目会话、A 完成出队前上下文预检变化，或清单含重复任务号、自依赖、悬空依赖、循环依赖、调整删空清单 | 提交、确认、出队、重开全链路重查四要素（账号、工作区、计费来源、有效权限上限）、安装状态与实际占用，拒绝重复任务号、非法依赖与空清单，未核实 `ask` 写任务绝不放行 |
| `R1-5` | W 第一轮第 5 条 | 会话超过 20 条且第 21 条在运行；计划处于 `awaiting-plan-confirm` 且尚无 worker；主会话自改行需客户决定、停止未确认、普通提问与权限批准分类；切号重入订阅事件顺序与返回值引用隔离 | 切回应用与总览翻完全部分页不漏第 21 条与无 worker 待确认清单；准确区分 `question` / `permission` 及各类待办；切号重入不先收新代次再收旧代次且不丢清草稿事件；对外快照与提醒深拷贝隔离 |
| `R1-6` | W 第一轮第 6 条 | 原会话上限 `ask` 换用 Codex 请求 `full-access`；新开终端子任务换工具；连续切换计费段号；余额不足（含星芒账号及从官方账号出发）取切换候选；传话仅短指针或忙时未确认全文就报已回复 | 权限只收不放（取原上限与目标上限更严者）；终端切换诚实标为新开会话；计费段号递增；余额不足（含从官方账号出发）仅列已安装且不扣星芒余额候选，绝不推荐未安装工具或扣星芒余额候选；传话未确认全文或仍带挂起原因时严禁报 `delivered` / `replied` |
| `R2-1` | W 第二轮第 1 条 | A → B 串行中，A 等待 `permission-approval` 或严格越界期间收到迟到交回或普通提问；达到 2 次自动退回上限后界面查看待处理入口 | 仅在允许交回状态接收当前派发当前轮第一份正式结果，普通问题与迟到交回绝不顶掉审批卡或放行下游 B；达 2 次退回上限后保留客户手动重做/放行入口与有效回执 |
| `R2-2` | W 第二轮第 2 条 | A 处于 `stopping-unconfirmed` 且持锁时整单停返回未停清，再用同一 `runId`、`taskId` 和文件提交并确认；单停 B 时对比外层与内嵌 `allWorkersConfirmedStopped` 标志 | 换单前保留仍在执行或未停清记录与写锁，拒绝覆盖重建；单停与整停统一按整单所有 `stopping-unconfirmed` 汇总，外层与内嵌标志完全一致 |
| `R2-3` | W 第二轮第 3 条 | 首次确认 `started-fresh` 重开后再次触发待重开并重放首次确认参数；确认重开撞锁实际进入 `queued`；原会话交回后撤销询问实证或改未安装再返工 | 每次重开换发全新 `dispatchId` 杜绝重放；遇锁排队如实返回 `startedNewSession: false`；原会话返工启动前同样完整复查安装、四要素与询问实证 |
| `R2-4` | W 第二轮第 4 条 | 点名已有 DeepSeek 会话却传入 `providerId: 'codex'`（且 `dsh` 未安装、无自备凭据、询问未核实）；调整清单改指官方 Claude 终端 | 点名会话一律以该会话真实的工具、通道、计费来源与权限上限为准并逐次核验凭据/余额与实证权限，绝不靠改名绕过 |
| `R2-5` | W 第二轮第 5 条 | `src/index` 与 `src/./index` 指向同一文件；A 运行中额外改了 C 的文件后 C 前置完成；两个 run 等待同一文件或同一会话 | 路径规范化识别等价目标并互斥；额外改动文件立刻并入当前任务实际写锁；释放锁或会话后重排同项目全部等待中的 run |
| `R2-6` | W 第二轮第 6 条 | 换工具后原样重放相同参数；未配自备 DeepSeek 凭据转入自备来源或 Codex 混配自备 DeepSeek；余额不足选官方 Claude 终端；传话已确认 `replied` 后收到迟到 `pointer-only` | 拒绝重复、过期、来源或通道错配的切换；选官方终端真实落入 `embedded-terminal` + 新开会话；已确认 `replied` 保持终态单调不退回 `queued` 且不破坏正文 |
| `R2-7` | W 第二轮第 7 条 | 同账号并发显示 `chat`、隐藏 `chat`、显示 `canvas` 后再打开充值弹层；并发确认两条邮件提醒；在 `view-visibility-changed` 回调里同步切站 | 并发可见性与提醒确认串行按序落盘：仅剩画布可见时 `activeAppId === 'canvas'`，打开充值后 `canvasYieldedForOverlay === true`；并发确认两条提醒后，最后一次推送中两条均已读；广播内切站后原调用返回 `ACCOUNT_SWITCHED` 绝不返旧站成功值 |
| `R3-1` | W 第三轮第 1 条 | A → B，A 第 1 轮交回后又投递带原 `dispatchId`、不同 `reportId`、不传 `round` 的报告并当场拒收；第 1 份退回返工进入第 2 轮后原样重放该被拒报告 | 每次开工、返工、重开均换发全新 `dispatchId`，交回必须携带并能证明属于当前轮次，上一轮被拒报告绝不得生成 A 第 2 轮回执或触发主会话批准并启动下游 B |
| `R3-2a` | W 第三轮第 2 条 | A 处于 `stopping-unconfirmed` 时遇外部文件变化；严格范围任务 A 先遇外改 `x`、再越界写 `z`，只重读 `x` | 外部变化不得把 `stopping-unconfirmed` 改成 `awaiting-customer` 从而误报全部停清；停止、越界、外改作为 `waits` 独立等待项分别核销，仅重读 `x` 不得消掉 `z` 的越界阻塞或放行 B |
| `R3-2b` | W 第三轮第 2 条 | 等待 `permission-approval` 权限卡期间触发待重开请求；前置依赖 A 未完的 `queued` 子任务 B 触发重开 | 重开请求不得覆盖已存在的权限审批卡；未满足前置条件的排队子任务绝不能靠重开跳过前置任务 A |
| `R3-3` | W 第三轮第 3 条 | A → B，B 点名已有自备 DeepSeek 会话；在 B 排队期间、或出清单后客户确认前、或返工前，该会话被切为星芒 Codex | 按 [设计 §4.1](#41-目标落点与客户点名时的会话编号规则) 在确认、出队、返工、重开前逐次复核会话绑定的账号、工作区、工具/通道、计费来源与有效权限上限；任一漂移立即拦截并保留原会话，绝不未经重新确认按新收费来源执行 |
| `R3-4` | W 第三轮第 4 条 | 同会话 `Claude → Codex → Claude` 后原样重放首次切换确认；官方 Claude 终端取继续候选得到 Codex 原生聊天并选中；虚构工具 `not-registered` 配官方账号 | 候选由主进程按当前状态签发一次性 `candidateId`（绑定源会话当前段、真实通道与来源），过期或已用过即报错；选原生聊天候选真实落入 `native-chat`；未注册工具或非法组合一律拒绝 |
| `R3-5a` | W 第三轮第 5 条 | A 写 `src/A`、B 写 `src/B` 并行时 A 追加改 `src/B`（含跨单）；或试图修改项目外 `../other` | 实时写锁冲突立即停下后写方并保住先改版、进入双版解决等待，绝不出现同一文件双写锁或凭 `extraFilesReason` 通过；项目外文件直接拦停且绝不入锁 |
| `R3-5b` | W 第三轮第 5 条 | 分别按「先 `dist/A` 后 `src/B`」与「先 `src/B` 后 `dist/A`」提交写任务；非 worktree 同目录下 DeepSeek（`dsh`）与 Codex 同写 | 忽略目录规则与写锁检查对正反顺序完全对称（均串行）；DeepSeek 同目录写对全部写工具一律排队（设计 §10.2，仅 `readonly` 或 Git 副本除外） |
| `R3-6` | W 第三轮第 6 条 | A、B 并行后监控降级，A 待重开并因 B 排队，B 验收后唤醒 A；全新实例首单显式传 `run-6` 且只派一个任务并启动后，第二单省略编号自动生成单号 | 排队唤醒必须保留重开意图并分配全新非原对话会话编号（不得沿用不可续的旧会话）；第二单自动编号须与 `run-6` 不同，绝不碰撞或覆盖首单，且首单仍保持持锁并可正常交回 |
| `R3-7` | W 第三轮第 7 条 | `awaiting-answer` 场景发起 `getAppResumeSnapshot(chat)` 不等并立即 `await chat.stopTurn`；复用同一入参对象先调 `acknowledgeAlert` 确认 A 再立即改为 B（及同法调用 `notifyViewVisibility`）；在 `view-visibility-changed` 嵌套广播里调 `setOverlayState` 并在内层回调同步切站 | 以最新详情同步生成活跃任务与待答项，停止提问后同一 `resourceRef` 在取回快照与可见性推送里均不得变成权限申请（`permission`）；入队前当场固定参数，两次调用成功后 A、B 均已读；嵌套广播切站后内层调用返回 `ACCOUNT_SWITCHED` 绝不返旧站成功值 |

### 11.3 本文全部可改 / 待测 / 建议项总表（方便审阅拍板）

| 序号 | 事项 | 当前标注 | 对应章节 |
| :---: | :--- | :--- | :---: |
| 1 | 默认同项目文件夹新开子会话（不建副本）、返工回原会话、仅客户点名才发已有会话 | **Nova 按 Alex 说法整理，Alex 可随时改** | §10.1 |
| 2 | 派活前主会话先列任务清单（含主会话自改文件行），客户确认一次再开始 | **Nova 定的，Alex 可随时改** | §2.2 第 2 步、§10.2 |
| 3 | Git 副本只作为 Git 项目的可选项，客户主动勾选才建 | **Nova 定的，Alex 可随时改** | §10.3 |
| 4 | 「一家 AI 断了，换一家接着做」的停顿、本机没网 vs 站点连不上拆类、402 候选过滤、原生聊天同对话换与终端新开、不自动换与权限不放宽规则 | **Nova 定的默认做法，Alex 可随时改** | §6.2、§8 |
| 5 | 子会话被 `autoReleaseAt` 自动关闭后，返工续接与同秒交回归属校验（`M1-02c` 24+12 夹具已补报，**Nova 已定由 G 在 `M1-10` 补修并记 `docs/upstreams.md` 后真端复验**） | **已锁定 `M1-10` 必达修复与验收口径** | §2.2 第 8 步、§10.1、§11.2 |
| 6 | 分屏单数排版（3 格左主右二；5+ 格默认上限 4 格 + 超出走标签页与 320px 防挤碎提醒） | **建议，待定** | §3.2 |
