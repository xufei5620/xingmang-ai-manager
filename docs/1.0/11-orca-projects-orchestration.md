# M0-15 · Orca 应用里的项目、主会话派活、分屏和传话（1.0 设计契约）

- **任务编号**：`M0-15`
- **责任人**：`G · Gemini (Antigravity)`
- **复核人**：`W · Codex · Windows`
- **目标分支**：`v1-orca`（基线 `7e4cb757f`，内置 `vendor/orca` `v1.4.316`）
- **依据文档与裁定**：
  - [M0-15 题目、10 项要求与 Linux 实测补录](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007107495)（含 2026-12-24 04:22 与 04:27 更新）
  - [Linux 实测与同文件防覆盖提示](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007535571)、[04:27 派活落点与返工更正](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007655696)、[M1-11 一家 AI 断了换一家接着做](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007961465)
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

- **Orca 编排方式**：Orca 已退役早期的内置自动总控循环 `orchestration.run` / `runStop`（[`orchestration-rpc-contract.ts#L50-L54`](../../vendor/orca/src/shared/orchestration/orchestration-rpc-contract.ts#L50-L54)、[`orchestration-contract-fence.ts#L25-L41`](../../vendor/orca/src/main/runtime/rpc/orchestration/compatibility/orchestration-contract-fence.ts#L25-L41)），而是由主会话 AI 借助 `orchestration` 技能通过 [`orchestration.ts#L19-L34`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/orchestration.ts) 的 RPC 与 SQLite 状态机（[`orchestration-records.ts#L24,L26,L43,L116`](../../vendor/orca/src/main/runtime/orchestration/db/orchestration-records.ts#L24)、[`worker-dispatch-state.ts#L2-L11`](../../vendor/orca/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-state.ts#L2-L11)、[`lifecycle-transition.ts#L72-L100`](../../vendor/orca/src/main/runtime/orchestration/db/lifecycle-transition.ts#L72-L100)）完成拆解、派发、问答与收敛。
- **硬规则（Linux 实测补录 1）——派活内容必须写全，缺了就不派**：
  - 子会话启动时收到的 preamble（[`worker-dispatch-preamble.ts#L123-L160`](../../vendor/orca/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts#L123-L160)）只包含任务说明与汇报命令，**子会话不知道主会话之前聊过什么**。
  - **1.0 强制门禁**：任何派活任务在提交到 Orca `worker-start` / `taskCreate` 前，由星芒主进程校验必填三要素，缺任何一项直接拦截退回、禁止发出：
    1. **明确目标（`goal`）**：这次要产出或验证什么结果；
    2. **具体要求与验收标准（`requirements`）**：约束条件、边界、不可修改项与完成凭证；
    3. **相关文件或目录范围（`targetFiles` / `writeScope`）**：需要读取或预计修改的文件/目录（纯只读调研需显式标为 `readonly`）。

### 2.2 全流程九阶段（每一步客户看到什么、能做什么）

| 阶段 | 系统与 Orca 动作 | 客户看到什么 | 客户能做什么 |
| :--- | :--- | :--- | :--- |
| **1. 规划** | 主会话 AI 读取项目上下文与已有工具/可用来源，分析需求并拆解子任务 | 主会话持续流式输出拆解思路与执行计划说明；主会话可正常中途停止 | 可打断补充需求、指明想用的 AI 或项目里已打开的指定会话 |
| **2. 列任务（前置确认）** | **【Nova 定的，Alex 可随时改】** 主会话在正式开子会话前，生成结构化任务清单（每项含：编号、AI 厂商、计费来源、工作方式默认「当前目录新开」或「点名已有会话」、先后依赖、目标与预计改动文件） | 一张清晰的「待确认派活清单」，列出要开几个子会话、各自负责哪块、按什么顺序跑、各自扣哪里 | ① **确认并开始派活**；<br>② **调整清单**（换某项 AI、改要求、指定点名会话、删减/重排依赖）；<br>③ **取消派活**（零子会话创建、零额外调用） |
| **3. 开子会话** | 对首批无前置依赖且无写文件冲突的任务，先过工具安装检查、当前账号/来源权限、三要素与写锁校验，再调用 `workerStart` 在同项目文件夹创建子会话（或送入客户点名会话） | 主会话下依次挂载子会话条目，状态从「准备中」变为「运行中」；每项标清 AI 与扣费来源 | 可点开任意子会话实时观看过程、切换到分屏同屏对照、或直接暂停/取消某项 |
| **4. 有先后的排队** | 两类任务自动入队：① 主会话显式声明先后依赖（`taskCreate --deps`，[`task-store.ts#L64-L71,L215-L240`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-store.ts#L64-L71)）；② **星芒主进程检测到写文件范围重叠后强制串行排队**（见 §10）。前置完成且经检查放行后，由星芒主进程按 §10 规则触发下一项（[`task-start-claim.ts#L19-L31`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L19-L31)） | 排队中子任务在列表中显示「排队中 · 等待 #<前置编号> 完成后开始」，不占用终端或聊天并发窗口 | 可点开排队详情、临时调整排队项要求、或取消尚未启动的排队任务 |
| **5. 中途提问与审批** | ① 业务澄清：子会话调 `orchestration.ask`（[`ask-methods.ts#L27-L210`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/ask-methods.ts#L27-L210)）挂起，主会话能答则用 `reply`（[`reply-method.ts#L48-L234`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/reply-method.ts#L48-L234)）答复并唤醒，拿不准则转问客户；<br>② 权限审批：严格按 §9 **仅限客户本人批准**（[`worker-approval-access.ts#L38-L65`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/access/worker-approval-access.ts#L38-L65)） | 需要你定夺的问题或权限确认在主会话醒目提醒，同时对应子会话标「等待你确认」 | 原生聊天子会话可直接在主会话审批区点击允许/拒绝；Windows/WSL/SSH 终端子会话点击跳转对应终端窗格亲自确认（见 §9） |
| **6. 交回结果** | 子会话调用 `worker_done` 写入结果，事务内调用 `settleWorkerReportInTransaction`（[`worker-report-settlement.ts#L75-L250`](../../vendor/orca/src/main/runtime/orchestration/db/dispatch-context/worker-report-settlement.ts#L75-L250)），关闭该次未结问题、标注结束态并自动唤醒主会话 | 该子会话状态变为「已交回（待主会话检查）」或「已失败」；未插话的新开临时子会话显示 2 分钟后自动收起倒计时（可随时点保留） | 可点开子会话查看完整聊天或终端记录，点击「保留窗口」防止自动关闭 |
| **7. 主会话检查** | 主会话被唤醒后，调用 `workerShow` / `workerRead`（[`worker-control.ts#L37-L130`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-control.ts#L37-L130)）读取结论，并核对实际文件改动是否落在约定范围、验证是否真跑通 | 主会话呈现「正在检查 #<编号> 的成果」及核验结论 | 可随时点开子会话亲自抽查或提前打字指出问题 |
| **8. 退回重做** | ① Orca 无独立 `reject` RPC，退回与补充要求**通过 `send --to dispatch:<id>` 发回原来那个子会话，不另开**（[`worker-follow-up.ts#L73-L168`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up.ts#L73-L168)）；<br>② **已按 `autoReleaseAt` 关闭后的续接口径**：源码描述 `chooseWorkerFollowUpPlacement` 依次尝试 `follow_up` → `reopened` → `started_fresh`（[`worker-follow-up-choice.ts#L60-L154`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/follow-up/worker-follow-up-choice.ts#L60-L154)），但三家实际能否重开接回与交回**尚未实测，待 `M1-02c` 第 8 项测完后再定最终写法**；<br>③ 沿用 3 次启动失败熔断（`DISPATCH_CIRCUIT_BREAK_FAILURES = 3`，[`dispatch-circuit-breaker.ts#L1`](../../vendor/orca/src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts#L1)），同时主会话自动退回返工上限设为 `2` 次 | 界面显示「第 N 轮返工中 · 已退回原会话」及退回原因；若达到退回上限或熔断，明显提示「连续未通过，等你决定」 | 可查看具体被退回原因，直接向该子会话插话补充指导、手动再试或终止该子任务 |
| **9. 汇总交付** | 所有子任务完成后，主会话输出最终汇总；仅当对应任务通过验收且释放写锁后推进结束收尾；未留保持标记的临时子会话随 `autoReleaseAt` 收起，点名复用的原会话保持打开 | 完整汇总报告：每项子任务结论、负责 AI 与扣费来源、实际改动的文件列表、仍待人工核验或遗留项 | 可一键对照分屏或文件改动、继续向主会话追问、或针对某个原会话单独返工 |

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

1. **落点判定（不与 §10 冲突）**：
   - **针对已有会话的传话、追问、返工，或客户点名发给项目内某个已有会话**：若目标会话在这个项目里已经开着，直接送进现有窗口（保留原有上下文与对话历史，不新开）；若已关且属返工，按 Orca 续接规则处理（待 `M1-02c` 第 8 项验证定案）；若已关且无法重开，提示客户确认后再新开，不静默丢掉原有归属。
   - **全新子任务未点名已有会话时**：按 §10 规则在同一个项目文件夹里新开子会话。
   - **来源锁死校验**：发往任何已有会话前，主进程核对目标会话与发起方属于同一个 `(siteId, userId)` 且计费来源匹配或经明确授权，不匹配时直接拒投并提示原因，绝不跨账号混发。
2. **硬规则（Linux 实测补录 4）——接口直接给出能派活的会话编号**：
   - 源码实核：`projectAgentConversationList`（[`agent-conversation-list.ts#L38-L55`](../../vendor/orca/src/main/runtime/agent-conversations/agent-conversation-list.ts#L38-L55)）只在 hook 已回传时携带 `orcaSessionId`，实测 `agent list` 里的该编号字段常为空；原生聊天的实际可派活通道标识符由 `chat-pane-address.ts#L6`（[`chat-pane-address.ts#L6`](../../vendor/orca/src/shared/agent-session/view/chat-pane-address.ts#L6)）生成为 `structured-agent-session-${sessionId}`，对应传给 `worker-start --terminal <会话编号> --spec-file <文件>`。
   - **1.0 规定**：在星芒后端会话查询接口（写入 `M1-01` 第 2 个 PR 契约）中，由主进程直接输出规范化、非空的可派活目标编号字段（`dispatchTargetHandle`），原生聊天与终端使用同一格式规范返回；**界面层、主会话 AI 与提示词均严禁自行猜测或手动拼接 `structured-agent-session-` 前缀**。
3. **对方正忙就排队**：
   - 默认一律走 `delivery: 'queue'`（[`send-methods.ts#L204-L214`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-methods.ts#L204-L214)、[`send-delivery-admission.ts#L101-L159`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-delivery-admission.ts#L101-L159)），消息先落入 Orca SQLite 邮箱，再按目标通道空闲边沿自动投递（聊天走 [`structured-mailbox-pointer-delivery.ts#L33-L133`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mailbox-pointer-delivery.ts#L33-L133)，终端走 [`mailbox-pointer-submit.ts#L127-L169`](../../vendor/orca/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-submit.ts#L127-L169)），不覆盖客户正在输入的草稿或正在弹出的确认窗。

### 4.2 五态必须按底层真实状态映射（严禁乐观误报）

| 界面展示状态 | 必须同时满足的底层真实信号 | 对应 Orca 状态/源码依据 | 严禁误报红线 |
| :--- | :--- | :--- | :--- |
| **已发出** | 调用方已发起发送请求并成功写入编排邮箱 SQLite，但尚未进入目标会话或已被永久拒绝前一瞬 | `send` 写库受理回执 / `DeliveryStatus === 'outstanding'`（[`orchestration-records.ts#L63`](../../vendor/orca/src/main/runtime/orchestration/db/orchestration-records.ts#L63)） | 发送方法抛错（如 `recipient_unreachable`、`invalid_argument`）绝不可标「已发出」 |
| **排队中** | 消息已在邮箱落库，但因目标正在忙、处于等待人工审批/草稿/弹窗等挂起条件，尚未提交为目标 AI 的有效输入 | 存在 `MailboxDeliveryHold`（如 `busy`/`prompt`/`draft`/`behind-prompt` 等 18+2 态，[`mailbox-delivery-hold.ts#L10-L55,L176-L179`](../../vendor/orca/src/main/runtime/orchestration/mailbox/delivery-hold/mailbox-delivery-hold.ts#L10-L55)）或聊天侧 `queued`/`waiting`（[`agent-session-queued-message-wire.ts#L14,L83`](../../vendor/orca/src/shared/agent-session/requests/agent-session-queued-message-wire.ts#L14)）、终端 `deferFlightUntilIdle` 未发 `\r` | 仅落盘 `outstanding` 而无明确送入回执时应显示「排队中」，不得跳成「已送达」 |
| **已送达** | 目标会话侧已实际接收该输入并完成确认消费：**原生聊天**已渲染注入消息且 `AgentJournalDispatchState` 为 `accepted`（[`agent-session-journal-types.ts#L391-L395`](../../vendor/orca/src/shared/agent-session/journal/agent-session-journal-types.ts#L391-L395)）；**终端**已通过空闲与草稿复核并实际写入 `\r` 回车提交（[`mailbox-pointer-submit.ts#L187`](../../vendor/orca/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-submit.ts#L187)），且邮箱记录确认 `acknowledged`（[`role-mailbox-delivery.ts#L88-L120`](../../vendor/orca/src/main/runtime/orchestration/db/messages/role-mailbox-delivery.ts#L88-L120)） | `DeliveryStatus === 'acknowledged'` + 聊天 `accepted` / 终端已提交回车回执 | 仅把指令文本写进终端输入缓冲但未发回车 `\r` 时，**严禁标为「已送达」** |
| **已回复** | 目标子会话已在收到该消息之后的轮次中实际发回 `worker_done`、`reply` 或新一轮助手答复/状态回信，并被主会话通道记录 | 新回信关联原 `message_id` / `reply` / `worker_done` 结算完成 | 仅仅「已送达」但对方尚未产生任何回复，**严禁标成「已回复」** |
| **失败** | 送达前被永久拒绝（`unreachable` / `not-read` / `ended` / `other-host` / 来源不匹配）、或入队后对话死亡/被拦截/发送超时未能提交（`rejected` / `fenced` / 邮箱挂起为 `failed-turn`） | [`send-delivery-admission.ts#L49-L54`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/send-delivery-admission.ts#L49-L54)、[`session-recipient.ts#L34`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/session-recipient.ts#L34)、`fenced` / `rejected` | 失败后必须明示具体失败原因（未开/已关闭/跨账号/工具断线），供客户重试或改派 |

---

## 5. 原生聊天、内置终端与独立桌面客户端的差别

| 维度 | 星芒内「原生聊天」会话 | 星芒内「内置终端」会话 | 外部独立桌面客户端（诚实边界） |
| :--- | :--- | :--- | :--- |
| **覆盖范围** | DeepSeek Harness、Codex、Claude 等 Orca 原生聊天视图 | DeepSeek Harness（社区终端 `dsh-tui`，按 M0-14 需确认安装）、Codex CLI、Claude Code、Grok CLI 等内置 PTY | **Claude Desktop、Codex 桌面端、WorkBuddy、Antigravity、DeepSeek Harness 官方桌面端** |
| **传话长什么样** | 调用 [`structured-mail-card-admission.ts#L125-L147`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-card-admission.ts#L125-L147) 将**整条消息结构化显示成一条明确的消息卡片**（仅极长或已发过时附路径指针）；忙碌时多条消息合批显示排队卡（[`structured-mail-card-batch.ts#L62-L177`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-card-batch.ts#L62-L177)），紧急报错可优先直通（[`structured-mail-working-hold.ts#L76-L95`](../../vendor/orca/src/main/runtime/orchestration/mailbox/structured-pointer/structured-mail-working-hold.ts#L76-L95)） | **仅在终端里输入一行短指令提示**（`formatMessagePointer`，[`message-formatting.ts#L210-L226`](../../vendor/orca/src/main/runtime/orchestration/mailbox/formatting/message-formatting.ts#L210-L226)），等待 `500ms` 复核无弹窗与人工输入后发送 `\r`（[`mailbox-pointer-stage.ts#L25,L161-L206`](../../vendor/orca/src/main/runtime/orchestration/mailbox/terminal-pointer/mailbox-pointer-stage.ts#L25)），再由子终端调用 `orca orchestration check` 拉取全文；Windows 初始派活同样写短指针（[`dispatch-methods.ts#L205-L223`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/runs/dispatch-methods.ts#L205-L223)） | **完全收不到派活与传话。** 这些独立客户端运行在星芒之外，未接入 Orca 编排邮箱与受控 PTY（[`open-in-applications.ts#L4-L17`](../../vendor/orca/src/shared/editor/launch/open-in-applications.ts#L4-L17) 仅打开目录、[`worker-placement-topology.ts#L106`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-placement-topology.ts#L106) 明确跳过外部桌面端） |
| **忙碌 / 草稿保护** | 按聊天回合状态入等待队列卡，绝不打断正在输入的消息草稿 | `deferForTerminalProbe`（[`mailbox-delivery-target.ts#L107-L190`](../../vendor/orca/src/main/runtime/orchestration/mailbox/routing/mailbox-delivery-target.ts#L107-L190)）确认前台不是普通 Shell、且客户没有输入未回车内容后再写入并提交 | 不适用 |
| **审批体验** | 可直接在主会话批准栏操作（[`NativeChatWorkerApprovals.tsx#L68-L250`](../../vendor/orca/src/renderer/src/components/native-chat/worker-approvals/NativeChatWorkerApprovals.tsx#L68-L250)）或点开子聊天审批 | Windows、WSL、SSH 下终端不支持经主会话弹窗回传同意（[`terminal-worker-approvals.ts#L79-L83`](../../vendor/orca/src/main/runtime/orchestration/workers/approvals/terminal-worker-approvals.ts#L79-L83)），客户需点进该终端窗格亲自批准 | 不适用 |
| **实测进度与展示约定** | Linux 已测 Claude/Codex 收发与交回；DeepSeek 原生聊天及三家 Windows 下细节待 `M1-02c` 补齐 | Linux 已测 Claude/Codex 已有终端与新开终端交回；Windows 与 `dsh-tui` 待 `M1-02c` 实测 | 1.0 派活与传话的可选目标列表里**不出现任何独立桌面客户端**，并在说明中如实告知客户 |

---

## 6. 失败与中断怎么办

### 6.1 六类失败与中断处置总表

| 场景 | 谁会停 | 已完成对话与文件结果留不留 | 客户看到什么与怎么恢复 |
| :--- | :--- | :--- | :--- |
| **1. 子会话报错**（工具异常退出、上下文满、模型不可用等） | **仅该子会话停**，置为 `failed`（[`worker-turn-failure-settlement.ts#L134-L160`](../../vendor/orca/src/main/runtime/orchestration/workers/turn-stops/worker-turn-failure-settlement.ts#L134-L160)、[`chat-worker-provider-death.ts#L12-L86`](../../vendor/orca/src/main/runtime/orchestration/workers/turn-stops/chat-worker-provider-death.ts#L12-L86)）；**主会话与其他无依赖并行子会话不停**；依赖该项的下游任务保持阻塞 | **全部保留**：该子会话已输出的报错前对话、日志与已写入磁盘的文件均保留，不做静默回滚 | 主会话收到 `escalation` 并向客户明示失败任务、精确原因与已改文件清单；由客户点「换一家接着做」或原地修复重跑/人工接手 |
| **2. 额度 / 余额用完** | **仅当前使用该失效来源的子会话立刻停**；同一轮内同样绑定该失效来源的后续未启动排队任务暂停启动。**保持 Orca 原生自动切换账号关闭（`automaticAccountSwitching: false`，[`host-owned-settings.ts#L195`](../../vendor/orca/src/shared/settings/host-owned-settings.ts#L195)、[`automatic-account-switch.ts#L94-L130`](../../vendor/orca/src/main/providers/accounts/automatic-account-switch.ts#L94-L130)）**，**禁止自动无限重试，更严禁借用其他账号/别家来源重发** | **全部保留**：已完成步骤、已改文件与前序输出均完整保留 | 见 §6.2：使用星芒账号时先给「去充值」（充完继续不重提交已完成步骤）；使用自带密钥或官方账号时**绝不引导去星芒充值**，客户也可点击「换一家接着做」 |
| **3. 工具没装** | 在建子会话与改任何文件前，由前置检查 `refuseUninstalledWorkerAgent`（[`worker-agent-host-preflight.ts#L112-L160`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/launch/worker-agent-host-preflight.ts#L112-L160)）直接拦截，`effectsApplied: false`——**仅该任务停在启动前**，主会话与其他子任务照常 | 不产生任何新脏文件；如已有排队前置任务产物则原样保留 | 提示「<某 AI>（或社区终端组件）尚未安装」：托管工具引导去一键安装配置按需安装并走 L2 授权后继续（`dsh-tui` 标「社区作品」经确认才装），或由客户改选已装 AI |
| **4. 断网 / 连不上 / 太忙** | 对星芒中转请求**先走星芒双线路自动切换**（线路 1 / 线路 2 故障转移）；双线全断、站点不可达/太忙或远端主机断连（[`remote-server-unreachable.ts#L5-L38`](../../vendor/orca/src/main/runtime/orchestration/federation/remote-owned/remote-server-unreachable.ts#L5-L38)）时，所有受影响任务停在原地，**不计入 3 次熔断失败次数** | **全部保留**：SQLite 编排任务进度、已写对话与已改文件全保留；最后一步不确定是否做完时照实标未确认，**不当成功也不自动重做** | 按 §6.2 分清「连不上」「太忙」「出错了」，给「换一家接着做」与「再试一次」；恢复后不重复提交已完成步骤、写文件断在中间恢复后不重复写 |
| **5. 客户中途停掉主会话** | **先指明 Orca 缺口**：Orca 原生停止/关闭根主会话**不会自动停止已开出的活跃子会话**（仅把未答问题标为 `no-reader`，[`deleted-coordinator-chat.ts#L10-L17`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/messaging/deleted-coordinator-chat.ts#L10-L17)、[`readerless-run-questions.ts#L18-L42`](../../vendor/orca/src/main/runtime/orchestration/db/questions/readerless-run-questions.ts#L18-L42)）。<br>**1.0 分两档明确处置**：<br>① 客户点**「停止主会话当前回复」**时，仅中断主会话本轮输出；若后台仍有活跃子会话，立即弹窗提示「还有 N 个子任务仍在运行并继续计费，是否全部停止？」<br>② 客户确认**「停止全部子任务」**或**结束整次派活**时，经 `stopWorkerAndHelpers`（[`worker-stop.ts#L31-L116`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/worker-stop.ts#L31-L116)）级联停掉所有新建的活跃子会话并关闭后续未发排队项；若其中有客户点名参与的原会话，**只停当前那轮、不关闭客户原有窗口** | **全部保留**：所有子会话已跑出的记录与项目目录中已修改的文件全部留存，状态标「已由你手动停止」，绝不静默删文件或回滚 | 客户清楚知道哪些子任务停了、哪些改完、哪些半成品留在磁盘，可单独点开查看、自己修完或再对单个子任务续派 |
| **6. 换号 / 退出登录 / 换站** | 按 [07 号契约 §4.3 未登录冻结流](./07-orca-debrand-checklist.md#L129-L131) **强制全部停止**：未停清前禁止切换到新账号。先弹窗请客户确认「切换账号将停止当前进行中的全部主/子会话与排队任务」，确认后立即撤销旧账号本地回环网关一次性授权，级联停掉旧账号全部主/子会话、排队传话与待审批卡片，同时禁止正在排队的任务借新账号继续发请求 | 项目目录中已落盘的真实代码/文件保留；旧账号在星芒里的会话记录与上下文按 `(siteId, userId)` 隔离封存，**绝对不带入新账号** | 切换后只看得到新账号在当前项目的会话；切回原 `(siteId, userId)` 后能查看历史记录并手动发起新任务（不能绕过登录或免确认续跑旧授权） |

### 6.2 「一家 AI 断了，换一家接着做」的停顿与报错规则（对齐 M1-11；Nova 定的默认做法，Alex 可随时改）

> Alex 2026-12-24 04:35 定下 1.0 支持「一家 AI 断了，换一家接着做」，定位为普通日常功能、不作主打卖点；以下为默认行为规范，Alex 可随时调整。

1. **分清双站四类错误，认不出的不乱猜**：
   - Orca 原生不识别两个自营站点的细粒度报错。1.0 在星芒主进程（尽量复用 `0.2.28` 已有错误分类）明确区分站点返回的四类错误：**「余额不足」「没有可用账号」「太忙」「连不上」**，再对接到对应停顿策略。
   - **严禁误报**：认不出的报错一律按**「出错了」**显示原始排查摘要，绝不猜成余额不足。
2. **先停住、不丢东西、最后一步不确定要照实写**：
   - 遇连不上、太忙、余额不足、没有可用账号时，**对话停在原地**，已经生成出的文字、任务清单与改过的文件全部保留。
   - 最后一步（例如网络中断在流式工具调用或落盘边缘）**不确定有没有做完时，界面照实写「最后一步状态未确认」**，既不能标为成功，也绝不自动重做。
   - 后续客户点继续（包括余额不足充值后从停下处继续）时，**不重复提交已经做完的那一步**；若断在写文件中间，恢复后按实盘结果继续，**不重复写同一段修改**。
3. **说人话，按真实来源给按钮**：
   - 提示用白话写清是哪家 AI、因为什么原因停下。
   - **余额不足**：仅当当前对话使用的是**星芒账号扣费**时，优先给**「去充值」**按钮，充完可从停下的位置接着做；若使用的是**客户自带密钥或官方账号**，**绝不引导去星芒充值**。
   - **其余情况（连不上、太忙、没有可用账号、出错了）**：给**「换一家接着做」**按钮，同时保留**「再试一次」**。
4. **绝不自动换，只有客户点了才换**：
   - 客户没点切换按钮前，**任何情况下绝不擅自向另一家 AI 发起请求**。
   - Orca 自带自动切换账号开关（`automaticAccountSwitching`，[`host-owned-settings.ts#L195`](../../vendor/orca/src/shared/settings/host-owned-settings.ts#L195)）默认为 `false`，1.0 保持关闭。
   - 「换一家接着做」的候选列表**只列出已经装好、当前可用的 AI**，并在每一家旁边标明扣的是哪里；**收费来源与当前不一样时，直接在按钮旁边明确写出来**（例如「将改走你的 DeepSeek 密钥 / 官方账号」），绝不悄悄换来源。
5. **子会话断了谁来决定**：
   - 任意子会话因上述原因断掉时，主会话下子任务条目和客户界面都能清楚看见停在哪一步、因为什么停。
   - **换哪家 AI 只能由客户自己点击选择**；当切换涉及改变计费来源时，**主会话 AI 绝对不能代替客户决定或自动切过去**。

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
| **另开新对话快照（对照方式）** | 若走开新对话交接或终端新开续接，另写入一份临时只读 `.txt` 完整文字快照文件路径供新 AI 按需读取，保留当前项目目录且不放宽权限 | [`agent-session-continuation.ts#L9,L75-L216`](../../vendor/orca/src/shared/agent-session/conversation-context/agent-session-continuation.ts#L9)、[`agent-session-context-snapshots.ts#L22-L57`](../../vendor/orca/src/main/native-chat/conversation-context/agent-session-context-snapshots.ts#L22-L57) |

**换一个 AI 后一定会丢失（且必须提前提示客户）的内容**：
1. **原厂会话记忆与模型缓存**：原 AI 自己的会话编号及服务端长上下文缓存重置清空（[`agent-session-continuation.ts#L39-L40`](../../vendor/orca/src/shared/agent-session/conversation-context/agent-session-continuation.ts#L39-L40)、[`agent-session-record-provider-switch.ts#L131-L142`](../../vendor/orca/src/main/runtime/agent-session/records/agent-session-record-provider-switch.ts#L131-L142)），新 AI 以摘要冷启动接续。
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
   - **DeepSeek Harness 特别对齐（2618-8 第 2 条）**：在「每次询问」档下须改用只读加询问模式并在真机证明改文件与跑命令都会先询问，做不到则界面不得标「每次询问」（改写实际说明）且需要「每次询问」的子会话不得降级采用直接改项目目录的档位。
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
   - **终端审批落点诚实说明**：[`terminal-worker-approvals.ts#L79-L83`](../../vendor/orca/src/main/runtime/orchestration/workers/approvals/terminal-worker-approvals.ts#L79-L83) 在 Windows、WSL 与 SSH 环境下不支持通过主会话界面向终端回传批准按键；这类终端子会话需要客户批准时，界面高亮提醒并点击跳转到该终端窗格，由客户本人直接在终端内确认（完全符合「只能由客户批准」红线）。

### 9.2 `orchestration` 技能沿用与安全装卸

1. **技能内容沿用 Orca 自带版本**：
   - Orca 原生 [`orchestration.md#L38,L62-L64`](../../vendor/orca/src/cli/skills/guides/orchestration.md#L38) 默认教主会话 AI 在当前工作区新开子会话（`--worktree current --agent <agent>`）、仅在明确继续/返工或用户指定时用 `send` / 已有工作区、不默认新建 Git 副本。该口径与 2026-12-24 04:27 更正后的 §10 完全一致，**1.0 直接沿用 Orca 自带协作技能内容，不改写指令**。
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
2. **返工、补充要求发回原来那个子会话**：同一任务退回重做或补充要求时，直接发回原来那条 `dispatch:<id>`，不另开新任务（关闭后重开效果待 `M1-02c` 第 8 项实测后定最终写法）。
3. **只有客户点名某个已有会话，才发到那里**：仅当客户明确点名项目里已开的某条对话时，主进程才把本次任务通过接口给出的规范化会话编号（`dispatchTargetHandle`）发过去，不点名绝不擅自往客户正聊着的旧对话里插派活任务。

### 10.2 同文件强制排队、下游启动责任与标错兜底（Linux 实测硬规则）

> **已实测事实（[Linux 实跑确认](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007535571)）**：两个会话同时改同一个文件时，**先写的修改会静默丢失，Orca 不拦也不提醒**；用 `task-create --deps` 排队后两份修改都在，但前一个完成后 Orca 只把下游置为 `ready`，**不会自动开始下一个**。因此星芒必须在适配层兜住全链路：

1. **怎么判断会不会改到同一文件 & 由星芒强制排队（不靠主会话 AI 自觉）**：
   - 每个派活任务提交时必须附带声明的写入范围 `writeScope`：要么为 `readonly`（只读分析/排查，允许与其他任务任意并行），要么给出明确的 `targetPaths`（相对项目根的文件或目录路径列表；未收敛到具体范围的「全项目搜索替换/待定」视作**全项目排他写锁** `'*'`）。
   - 派发入口执行**确定性路径重叠判定**（经大小写与分隔符规范化、链接实路径还原）：
     - 任一方为全项目写锁 `'*'`，直接判定冲突；
     - 两个写任务的 `targetPaths` 存在同一文件、或一方目录是另一方文件/目录的祖先前缀，判定冲突；
     - **普通非 Git 文件夹**因无仓库历史可迅速对照，策略再收紧一档：凡不能精确列出互不交叉文件的写任务一律判为串行排队。
   - 只要判定冲突，**不管主会话 AI 有没有写 `--deps`，星芒主进程都强制按清单顺序为其写入串行 `deps` 依赖边并登记项目文件写锁**；未完成前严禁同时启动后一项。

2. **前一个做完后，由谁来启动下一个（填补 Orca 不自动启动下游的缺口）**：
   - **主路径（主会话验收通过后，星芒协调层自动拉起）**：
     1. 前一项子会话提交 `worker_done` → Orca 自动把下游的 `deps` 满足并把状态改为 `ready`（[`task-store.ts#L215-L240`](../../vendor/orca/src/main/runtime/orchestration/db/tasks/task-store.ts#L215-L240)），同时唤醒主会话；
     2. 主会话完成第 7 步检查并向星芒协调层确认「该项验收通过」→ 主进程立即释放该项占有的文件写锁；
     3. **星芒主进程协调调度器**检测到依赖全部 `completed` 且目标 `writeScope` 写锁全部空闲的下一条 `ready` 任务后，依据客户在第 2 步已一次性确认的任务清单，自动调用 `workerStart` 启动下一个子任务（不需客户再弹确认框）。
   - **退回/失败阻断与手动兜底**：
     - 若前一项失败、处于 `escalation`、触发熔断或被主会话退回原会话返工，**严禁启动下一项**，下游任务继续停在排队等待态并提示阻塞原因；
     - 若前一项已完成且通过，但主会话因异常、断网或客户暂停未能继续推进，界面在排队任务上直接亮出**「前置已完成，启动下一项」**按钮，客户点一下即可绕过主会话对话、直接由星芒主进程按原清单拉起下一个子任务。

3. **标错了文件、或者改了没标的文件怎么办（事前约束 + 事中监控 + 不丢代码兜底）**：
   - **事前约定与主动申报**：派活指令里明确写清本任务允许编辑的 `targetPaths`，并要求子会话发现需要改范围外文件时**先调 `ask` 申报扩权**。主进程在协调或扩权时重新核对新路径是否与在跑写任务重叠：若无重叠则动态加锁放行，若有重叠则暂停该子会话直到占用方做完。
   - **事中 / 交回前基线对比与隔离写前快照**：由于两个并行子会话在写**不同文件**时共享同一项目目录，星芒主进程在并发写任务启动前记录基线（Git 项目记录 `git status --porcelain` 与目标文件哈希；普通文件夹记录目录清单、修改时间/哈希，并在受控隔离目录 `userData/orca/` 下为并发写任务保留**写前只读快照**，不向客户项目目录写入杂物）：
     - **情况 A（改了没标的文件，但当前无人占锁）**：主进程将新触达文件补记进该任务的实际改动清单、实时补加写锁防后续并行任务撞上，并在主会话检查提示里明确标注**「超出原声明改动的文件列表」**供核验与验收；
     - **情况 B（越界改到了已被另一活跃/刚完成未合并子任务占锁的同一文件）**：主进程检测到同文件基线已变化且存在双向写入时，**立刻暂停后写任务（不让它继续覆写，也不丢先写者的内容）**，在安全区保存双方改动版本（Git 借工作区对比 + 暂存基线，普通文件夹用写前快照对比当前盘面），生成清晰的差异冲突提示交给主会话提出合并建议并**由客户拍板留哪份或合并**，绝不静默盖掉先写任务的代码。

### 10.3 Git 副本只作为可选项（Nova 定的，Alex 可随时改）

- **默认关闭**：日常派活默认全在当前项目目录进行，不建副本。
- **可选开启**：仅当项目是 Git 仓库且客户**主动勾选**「为并行修改创建 Git 副本」时，才按 Orca [`worker-worktree-creation.ts#L135-L250`](../../vendor/orca/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-worktree-creation.ts#L135-L250) → [`worktree-add.ts#L60-L120`](../../vendor/orca/src/main/git/worktrees/creation/worktree-add.ts#L60-L120) 为对应子任务创建隔离 worktree；**普通非 Git 文件夹不出现该选项**。
- **合回约束（如实写明）**：Orca 编排层**没有内建自动 `git merge` 命令**（`merge_ready` 仅是一种消息分类，[`orchestration-records.ts#L10`](../../vendor/orca/src/main/runtime/orchestration/db/orchestration-records.ts#L10)、[`lifecycle-reconciliation.ts#L109-L114`](../../vendor/orca/src/main/runtime/orchestration/workers/lifecycle/lifecycle-reconciliation.ts#L109-L114)）。使用 Git 副本做完的任务，仍由主会话检查分支改动并经客户确认后合回原分支或提合并，遇到冲突交 Diff 界面处理；移除工作树默认保留本地分支防丢代码。

---

## 11. 后续实施衔接与待定项总表

### 11.1 交付给 M1-01 第 2 个 PR 与 M1-10 的接口契约重点

| 域 | 需纳入 `M1-01` 第 2 个 PR（纯接口契约）的能力 | `M1-10` 接入必达行为 |
| :--- | :--- | :--- |
| **已有可派活会话查询** | 直接返回项目下所有已开可用会话的规范化 **`dispatchTargetHandle`**、所属 `(siteId, userId)`、AI 厂商、计费来源与当前忙闲状态 | 客户点名已有会话或传话时直接使用该编号，前端与主会话 AI 均不自行拼接 `structured-agent-session-` |
| **主会话 → 子会话投影** | 独立返回主会话、关联子会话（含新开与点名关联标记）、各自 AI 与计费来源标签、当前权限标签、已保留/autoReleaseAt 状态 | 渲染项目折叠树与嵌套子会话；支持点开看、直接插话时自动调用 `workerKeepOpen` |
| **派活前置确认与三要素校验** | 任务清单结构（`goal` / `requirements` / `writeScope`）、`targetHandle`、依赖关系与串行写锁结果、一键确认/修改动作 | 缺目标、要求或文件范围时阻止派发；同写范围强制加 `--deps` 与文件锁，验收后协调层自动启动下一项，越界撞锁暂停出 Diff |
| **五态传话状态映射** | 只暴露真实五态 `dispatched`（已发出）/ `queued`（排队中）/ `delivered`（已送达）/ `replied`（已回复）/ `failed`（失败）及失败/挂起白话原因 | 严禁把「只写入终端缓冲」或「只入 SQLite」报成「已送达」或「已回复」 |
| **停止 / 换号安全提示** | 停主会话输出时查询后台活跃子会话数量，提供「全部停止 / 仅停主会话」动作；换号前置清零回环授权与停止旧账号全量任务 | 绝不让旧账号待审批或排队任务借新账号继续执行 |
| **中断分类与换 AI 续接（M1-11）** | ① 站点 4 类错误（余额不足 / 无可用账号 / 太忙 / 连不上）与未知归为「出错了」；② 按钮策略（「去充值」仅限星芒来源，否则给「换一家接着做」+「再试一次」）及可用候选与收费来源差异提示；③ 原生聊天同对话切厂商分段计费来源、终端明确标为新开、权限不放宽及省略/图片提示；④ 最后一步未确认态 | 未点切换按钮零请求另一家；余额/写文件恢复不重复提交、不重复写；子会话断开时主会话 AI 不代换收费来源 |

### 11.2 对照 `M1-02c` 与 `M1-11` 实测清单

**`M1-02c`（8 项实测）**：
1. **三家（DeepSeek、Codex、Claude）轮流当主会话**互相派活并交回（原生聊天 + 终端）：Linux 已验证 Claude 与 Codex 双向及传话/问答/交回，Windows 须抽检两者并重点完成 **DeepSeek 主会话与子会话全跑通**；
2. **四类权限实测**：原生聊天「每次询问」、原生聊天「完全访问」、主会话工具自己设置（`own`）、主会话开在终端里——逐项验证子会话权限绝不高于主会话，后两类均落「每次询问」；
3. **审批归属验证**：验证主会话 AI 无法代替客户同意审批，只能拒绝；
4. **已有打开窗口互传**（空闲与正忙排队）：Linux 已测 Claude/Codex，Windows 复验含 DeepSeek；
5. **额度/余额不足**：验证子会话返回额度不足后，主会话清晰收到停顿原因且**不无限重试、不借别家来源**；
6. **协作技能装卸**：验证安装尊重客户同名/已改版本，卸载双校验星芒安装归属记录与原文摘要，只移除确认归星芒且未改件；
7. **客户点名已有会话**：验证点名已有原生聊天和终端能送达、原对话记录仍在、做完能交回（无法收到的如实记录条件）；
8. **自动关闭（`autoReleaseAt`）后的返工续接（三家原生聊天 + 终端各一次）**：实测子会话被自动关窗后，再发返工能否接回原对话并交回结果，**结果直接用于定案本文 §2.2 第 8 阶段未决写法**。

**`M1-11`（模拟中转全检，真模型实测等 Alex 同意另排）**：
- 本机假中转下分别触发余额不足、无可用账号、太忙、连不上（DeepSeek、Codex、Claude 各一次），验证均原地停顿保留内容且按钮与真实来源匹配；
- 互切另外两家各一次，核对新 AI 收到目标、任务清单与近期对话且权限不变大（省略与图片提示可见）；
- 余额不足充值继续与写文件断在中间恢复均不重复提交、不重复写；未点按钮前对另一家请求为 `0`。

### 11.3 本文全部可改 / 待测 / 建议项总表（方便审阅拍板）

| 序号 | 事项 | 当前标注 | 对应章节 |
| :---: | :--- | :--- | :---: |
| 1 | 默认同项目文件夹新开子会话（不建副本）、返工回原会话、仅客户点名才发已有会话 | **Nova 按 Alex 说法整理，Alex 可随时改** | §10.1 |
| 2 | 派活前主会话先列任务清单，客户确认一次再开始 | **Nova 定的，Alex 可随时改** | §2.2 第 2 步 |
| 3 | Git 副本只作为 Git 项目的可选项，客户主动勾选才建 | **Nova 定的，Alex 可随时改** | §10.3 |
| 4 | 「一家 AI 断了，换一家接着做」的停顿、报错分类、按钮展示、原生聊天同对话换与终端新开、不自动换与权限不放宽规则 | **Nova 定的默认做法，Alex 可随时改** | §6.2、§8 |
| 5 | 子会话被 `autoReleaseAt` 自动关闭后，三家返工续接（重开 vs 新开）的最终写法 | **待 `M1-02c` 第 8 项实测后定案** | §2.2 第 8 步 |
| 6 | 分屏单数排版（3 格左主右二；5+ 格默认上限 4 格 + 超出走标签页与 320px 防挤碎提醒） | **建议，待定** | §3.2 |
