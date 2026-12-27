# M1-24a · 第一次打开全流程与老客户升级设计（1.0 DoR）

- **任务编号**：`M1-24a`
- **责任人**：`G · Gemini (Antigravity)`
- **主控 / 审阅**：`M · Claude-win` / `Nova`
- **依据要求**：[任务板 #2562（`#8038307205` §五）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8038307205)、[1.0 取消花费上限口径（`#8039116539`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8039116539)、[M1-14b 验收与 17s 调查派单（`#8050920988`）](https://github.com/xufei5620/xingmang-ai-manager/pull/2652#issuecomment-8050920988)、[第一步冷启动根因实证（`#8052672141`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8052672141)
- **定位说明**：本文档只定义“**每一步发生什么**”——包含**客户看到什么、后端给什么状态、失败了怎么走**；界面视觉样式、组件排版与动效由界面线程依据本流程状态契约自行定稿，后端实施与真机联调归 `M1-24b`（待 `M1-02` 与界面定稿后推进）。

---

## 范围与跨契约红线

| 关联文档 / 源码 | 本设计继承的不可退让红线 |
| --- | --- |
| [04 存储与 I8 契约](04-storage-and-i8-contract.md) | 数据归属绑定 `(siteId, userId)`；执行授权冻结租约 `(siteId, userId, sessionRevision)`；`A→B→A` 切号即作废；I8 逐级防重解析点与单链接校验；I3 密钥不出主进程；I13 日志零路径/零正文/零凭据；升级不搬旧库。 |
| [08 升级与无损回退操作规程](08-upgrade-and-rollback-sop.md) | `0.2.28` 为唯一正式回退目标；欢迎卡/升级告知不依赖工作台、画布或联网可用；双站安装包身份与更新源严格按 [package-site.ts](../../electron/package-site.ts) 隔离，互不提及对方；按先拦截再调度原则接管在途任务。 |
| [12 界面与后端接口契约](12-ui-backend-interfaces.md) / [chat-contract.ts](../../xingmang/core/chat-contract.ts) | 新客户显式内置默认工具 `dsh`（DeepSeek，账号无 `dsh` 时自动回落第一家可用工具）；老客户（有 `0.x` 升级或既有装机/使用记录）严格按四级顺序（显式选过 → 最近用过 → 本机已装好且可用 → 一个都没有才按新客户走 `dsh`），前三种 0 自动下载、换默认只能由客户点击；会话锁定 `(providerId, billingSourceKind)`，不自动切换付费来源；遵循 `#8039116539`（无发前余额拦截、无发前费用确认卡、无金额花费上限）。 |
| [14 旧界面职责清单](14-renderer-duties.md) | `window:report-activity` 就绪握手不可抢跑；保留 [RequiredUpdateGate.tsx](../../src/renderer-v2/features/app/RequiredUpdateGate.tsx) 与 [required-update.ts](../../src/renderer-v2/features/app/required-update.ts) 五类放行分支；`subscriptionUnknown` 防 `$0` 钱包误拦；`packageSite` 决定未登录客服；`userFacingErrorMessage` 做全量路径/密钥脱敏。 |
| [工作台接入外部 CLI（`m1-04c`）](m1-04c-cli-access.md) | 登录、检测、自动安装均不自动改写或接管用户外部 CLI（Claude / Codex / Grok）与桌面端配置；外部工具接入仅在客户显式选择「同时接入」并确认后执行。 |

---

## §0 登录前准入门槛：消除 ~17.1s Windows 冷启动冻结（衔接第一步实证）

在进入登录→首响体验指标之前，先固化 [M1-24a 第一步调查（`#8052672141`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8052672141) 在普通非提权（Medium Integrity）与系统盘环境下已证实的阻塞项：

1. **已定位根因（`0.2.25` 起的真实新客户首次打开均会遇到）**：
   - `v0.2.27`（实测中位 `17,137 ms`）与 `M1-14b`（实测中位 `17,135 ms`）冷启动慢 **不是** 15s Windows 提权探测（`cli.execution-mode` 仅 `150–183 ms`），也与隔离目录、盘符或杀软无关（系统盘默认临时目录复测为 `18,722–18,843 ms`）；自 **`0.2.25`** 起，真实新客户第一次打开软件（或触发写盘）都会遇到这一现象。
   - 真正元凶是主进程创窗后通过 [application-tray.ts](../../electron/application-tray.ts) → [windows-taskbar-theme.ts](../../electron/windows-taskbar-theme.ts) 调用未缓存的 [resolveWindowsSystemRoot](../../electron/windows-system-root.ts) → **`process.report.getReport()`**。当默认 `auto` 线路下 [tool-path-probe.ts](../../electron/tool-path-probe.ts) 恰好开启外部 Node `UV_TCP` 探测连接，且启动期因全新无配置、升级规范化或文本缩放触发过一次 `settings.json` 写盘（[app-settings.ts](../../electron/app-settings.ts)、[windows-text-scale.ts](../../electron/windows-text-scale.ts)）导致创窗/建托盘后移约 200–300 ms 时，Node 底层在写报告每个 TCP 连接地址时会同步调用 `uv_getnameinfo` 反查域名（查不到就一直阻塞），将主线程事件循环**同步冻结 `15.6–15.9 s`**（CPU Profiler `1,511 / 1,748` 样本集中于此），堵死 `xingmang://` 页面加载并把 `relayRouteController`（[relay-route-controller.ts](../../electron/relay-route-controller.ts)）的 10s 探测拖成误报 `relay.route.unreachable`。
2. **已定修复方案与 `M1-24b` 准入门槛（按 [`#8054962628`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8054962628) 更新，进 `0.2.28`）**：
   - 采用 Nova 拍板的唯一正式方案，**只改 `electron/windows-system-root.ts`**：
     1. 在 `loadedSharedObjects()` 调用 `process.report.getReport()` 前，先将 `process.report.excludeNetwork` 设为 `true`（禁止同步反查网络主机名），调完后立即恢复原值，抛出异常时也必须在 `finally` 中恢复（原已开启则不动）；
     2. 对不带自定义测试参数的默认调用结果做模块级缓存，后续调用直接复用；带测试参数时不走缓存，失败时不缓存；
     3. **保持「先查核心模块、问不出来再查系统设备路径」的既有先后顺序不变**，I14 路径安全判断与既有断言一条不动，文件继续**只引用 `node:` 内置模块**（满足发版门禁直接读取）。
   - 该修复已在 `0.2.28` 实测验收通过（打包态首次打开中位数由 `17,047 ms` 降至 `1,370 ms`，开机不再误报 `relay.route.unreachable`）。`1.0` / `M1-24b` 继承该修复，并将 Windows 全新安装及 `0.x → 1.0` 升级首启冷启动的 `spawn → page.loaded` 中位数回归验收线锚定为 **`≤ 3,000 ms`**。

---

## §1 第 1 步：登录成功即进首页，输入框马上可打字（0 安装阻塞）

| 阶段 | 客户看到什么 | 后端做了什么 / 给出什么状态 | 失败了怎么走 |
| --- | --- | --- | --- |
| **1A. 强制最低版本门禁与双站登录页** | 仅当低于最低强制版本时显示不可关闭的「立即更新」提示；其余情况直接进入登录欢迎页，显示本站点登录（`xm` 支持登录/注册/找回密码，`api` 仅登录不注册，互不提另一站）。 | `app.whenReady` 按 [08 §2.1](08-upgrade-and-rollback-sop.md) 读取 [package-site.ts](../../electron/package-site.ts)（`xm`→`solov` / `api`→`solov-api`），先并行拉取站点状态与 `requiredUpdateGate` 检查；已登录老客走开机静默恢复（见 §7）。未登录时工作台守护进程数为 **`0`**（[orca-workbench-host.ts](../../electron/orca-workbench-host.ts)），不提前挂载子进程也不弹安装向导。 | 低于最低版本但在线检查失败或磁盘不足时按 [required-update.ts](../../src/renderer-v2/features/app/required-update.ts) 留「重试」或「重新检查空间」与同站客服二维码，不死锁；Mac 验签不通过仅留「打开下载页」。登录网络不通参见 §8 第 1 项。 |
| **1B. 登录成功瞬间切首页并解锁输入框** | 点击登录验证成功后 **立即进入首页**。首页输入框 **立即可点击、可打字、可粘贴文字/图片或拖放附件**，底部展示当前选定的默认工作区与默认 AI 工具标签。**绝不弹出“安装向导”模态窗，也不弹“请先选非 C 盘媒体目录”弹窗打断打字。** | 账号服务提交 `authenticated: true` 并生成递增的 `sessionRevision`，冻结租约 `lease = { siteId, userId, sessionRevision }`；同时派发两路 **异步不阻塞 UI** 任务：① 惰性同步 `orcaWorkbenchHost.syncAccount(lease)` 准备用户专属工作区数据；② 并行请求 [chat.listProviders](../../xingmang/core/chat-contract.ts)、`chat.getDefaultProvider`、[billing.getCapabilities](../../xingmang/core/billing-contract.ts)、`billing.getBalance`、`billing.subscription.getSelf`。 | 余额或订阅暂时读不到时，按 [balance-runway.ts](../../src/renderer-v2/features/app/balance-runway.ts) 标记 `subscriptionUnknown = true`，**禁止误判 `$0` 为余额用尽**；若订阅已读出但站点未返回明细，照常放行客户打字与提交，交由服务端最终判定。 |
| **1C. 就绪握手与草稿隔离** | 输入框与默认工具区在首屏稳定，不因后台探测回包而突然跳转页签或清空用户刚敲出的文字。 | 渲染层严格遵守 [14 §2 第 1 条](14-renderer-duties.md)：在页面状态与工具初始盘点落定后再上报首次 `window:report-activity`，允许主进程托盘快启与后台队列就绪；默认项目目录直接沿用主进程分配的 `defaultProjectFolder`（不透明 `folderId`，用户可手动改选但不必先弹窗选）。 | 1) 工作台助手连接失败（`phase: 'failed'` 或 `missing-bundle`）：输入框及普通对话保持可用，只展示白话提示与 **「重新连接」** 按钮（**禁止出现「挂载」「后端」「守卫」字样**），且不清空用户输入草稿。<br>2) 登录途中或刚进首页用户立即切号/登出：`sessionRevision` 立即递增，触发 `account-scope-reset` 清空未发送草稿并作废旧租约，所有未完成拉取与初始化结果静默丢弃。 |

---

## §2 第 2 步：只自动装首页默认那一家及运行环境，进度写在输入框旁（不另开页）

### 2.1 自动安装范围与不打扰边界

1. **只装唯一一家（且老客户命中前三级 0 自动下载）**：仅对经过 **§4 解析规则** 最终落定的那唯一一家首页默认工具（`effectiveDefaultProviderId`）核验本地可用状态；**老客户若经 §4.1 命中「自己选过的 / 最近用过的 / 本机已装好可用的工具」，自动下载次数为 `0`（不偷下 `dsh`）**；仅全新客户（或老客户上述三条均为空且无任何已装工具可用）落定未安装的默认工具（新客户优先 `dsh`，若账号无 `dsh` 型号则随 §4.2 回落为第一家站点支持且可安装的工具）时，才检查并自动准备该唯一一家的运行环境与安装包。
2. **其余工具零预装**：目录里的另外 4 家推荐工具（`codex` / `claude` / `grok` / `antigravity`）以及外部桌面端（Codex 桌面端 / Claude Desktop / WorkBuddy）**在开机与首次登录时一律不自动下载安装**，必须等客户在界面上明确点击启用/切换或点击安装时，再按需入 `InstallationQueue`（I11）。
3. **不碰外部工具配置**：无论自动安装是否启动，[harness-install.ts](../../electron/harness-install.ts)、[harness-runtime-service.ts](../../electron/harness-runtime-service.ts)、[cli-install-service.ts](../../electron/cli-install-service.ts) 与 [runtime-install-service.ts](../../electron/runtime-install-service.ts) 只在星芒托管隔离目录（Windows `trusted-only` 为 ProgramData 硬化目录、`same-user` 为 `userData/harness/dsh` 或托管 CLI 根；macOS/Linux 为各自托管隔离根）内安装与校验，**绝不读取、写入或覆盖用户既有的 `~/.codex`、`~/.claude` 等外部配置目录**（对齐 [m1-04c-cli-access.md](m1-04c-cli-access.md)）。
4. **Windows UAC 最小打扰规则**：
   - 若本机已检测到合格 Node.js（对 `dsh` 按 [harness-node-version.ts](../../electron/harness-node-version.ts) 为 `^24.22.3 || >=26.13.1`），`same-user` 模式下安装 `@deepseek-ai/dsh` 写入用户数据目录，**0 次系统管理员弹窗（UAC）**、完全静默完成；
   - 若本机缺失合格 Node.js（或处于 `trusted-only` 高权限隔离路径）：
     - 当前账户属于管理员组（[windows-elevation.ts](../../electron/windows-elevation.ts) 返回 `'administrator'`）：**登录后绝不在客户毫无心理准备时瞬间直接弹出系统授权窗口（UAC）**；弹之前先在界面（输入框旁提示条）用一行白话写明 **「为什么需要系统授权、不同意会怎样（不影响继续留首页打字，或可改用其他已安装工具）」**，并给出明确按钮，**等客户点击确认后再**由 `InstallationQueue` 串行拉起 1 次系统授权弹窗安装运行环境；
     - 当前账户为普通标准账户（返回 `'standard'`）：**不在登录完成瞬间主动弹需要管理员密码的 UAC 死框**，改为在输入框旁状态条展示「需要安装运行环境（需管理员授权）」并写明原因与不同意后果，提供 **「安装运行环境」** 按钮由用户找有权限的人或确认后触发（对齐 [auto-update-install.ts](../../electron/auto-update-install.ts) 同一产品原则）。

### 2.2 状态机与界面/后端分工

主进程按 `(siteId, userId, sessionRevision)` 维护只针对默认工具的单实例 `FirstRunInstallState`（由主进程推送给首页输入框旁状态槽；客户切换到别页再切回时仍能从主进程状态快照接回，绝不因页面切换取消安装）：

| 后端状态 `phase` | 后端正在做什么 | 客户在输入框旁看到什么（不另开页、不挡打字） | 异常 / 失败分支 |
| --- | --- | --- | --- |
| `idle` / `checking` | 复核当前账号有效默认工具 `providerId`；检查合格 Node.js + npm 与工具主程序签名/哈希（如 `harness-install.ts` 的官方锁 `assertOfficialHarnessLock` 与 `entryDigests`）。 | 输入框正常可编辑；输入框旁不闪烁或仅显示极轻的「正在准备 `<工具名>`…」（若已安装则在 200ms 内直接落入 `ready`，不打扰客户）。 | 检测被拒绝或无权限时落入 `failed`，不阻塞切去另一家已装好的工具。 |
| `queued` | 正在排队等待 `InstallationQueue` 中同一 `runtime:*` 锁（例如老客手动点击了另一项工具安装）。 | 「正在等待当前安装完成后准备 `<工具名>`…」 | 排队中若客户切换工具或账号，立即按租约中止本单入队，不抢跑。 |
| `installing-runtime` | 按网络区域选源并下载校验运行环境（如 Node.js LTS 官方校验源），必要时请求系统安装器；不依赖客户手填镜像。 | 「正在安装运行环境（`<工具名>` 需要）…」（带可辨识阶段文字，不跳出首页）。 | 网络失败 / 校验失败 / 磁盘不足 / UAC 点否：进入 `failed`，详见 §8；Windows 安装返回退出码 `3010` 时进入 `needs-restart`。 |
| `installing-tool` | 安装默认工具包（如 `@deepseek-ai/dsh` `0.3.0-rc.4`）至隔离目录并核验锁清单与完整摘要。 | 「正在安装 `<工具名>`…（现在就可以先打字）」 | 同上；若安装中途写入部分残片，仅清理受控临时事务目录（[cli-install-service.ts](../../electron/cli-install-service.ts)），不留半成品。 |
| `verifying` | 原子替换目标目录并复核全部入口文件摘要、权限边界（Windows 下仅查本目录 ACL，不做全盘修复）。 | 「即将就绪，正在核对 `<工具名>`…」 | 若退出码为 `0` 但目标可执行/入口缺失（常见于安全软件拦截 `#549`），按 §8 第 2 项处理，绝不误报已就绪。 |
| `ready` | 默认工具与运行环境均已通过实盘核验，`availability` 由 `not-installed` 实时转为 `ready`。 | 显示简短「`<工具名>` 已就绪」（存在第 3 步待发消息且未在修改时自动触发续发，见 §3）。 | — |
| `needs-restart` | 主进程内存记录 `restartRequired`（Windows MSI `3010`），不落盘、下次启动自动归零（[14 §3.2 #8](14-renderer-duties.md)）。 | 提示「运行环境需要重启电脑后才能生效」，提供 **「立即重启电脑」**（仅用户点击才调 `restartWindows`）与「改用其他已安装工具」。 | 若存在待发消息，保持原文不发出、不扣费（见 §3）。 |
| `failed` | 记录脱敏 `failureKind`、可点击动作 `actionKind` 与白话 `customerMessage`，清空安装中占锁。 | 在输入框旁展示明确白话原因 + **「再试一次」** 按钮（以及按失败类型的补救入口，见 §8）。 | 原输入与附件保留，客户仍可留在首页切换另一家已安装工具继续用。 |

---

## §3 第 3 步：没装好客户就点了发送（待发槽 + 可改可撤回 + 装败不发）

### 3.1 待发状态流转（`FirstRunPendingSendState`）

```text
  [none] ──(安装未 ready 时客户点发送)──► [queued-for-install] ◄──(完成修改/保留原话)── [editing]
                                                  │
                 ┌────────────────────────────────┼────────────────────────────────┐
                 ▼ (install -> ready, 检查 4 道通过) ▼ (客户点「撤回」)               ▼ (install -> failed / needs-restart)
         [auto-dispatching]                 [withdrawn]              [paused-on-install-failed]
                 │                     (原文退回输入框保留)            (原话保留 + 原因 +「再试一次」)
                 ▼ (成功建会话并 sendMessage)                                         │
            [dispatched]                                              (点「再试一次」重跑安装 → 回 queued-for-install；
                                                                       或点「撤回」→ 原文退回输入框)
```

> **切号/登出强制收敛**：处于任意非终态时只要 `sessionRevision` 变化（切换账号/登出），状态立即进入 `discarded-on-account-change`，**0 次自动发送**，所有暂存附件引用随旧租约失效。还没发出去的原话按账号留在这台电脑上，同一个账号下次来时放回首页输入框，由客户自己再点发送；不给别的账号，也不自动发。

### 3.2 每一步细节与安全防重

1. **客户看到什么**：
   - 在默认工具处于 `checking` / `queued` / `installing-runtime` / `installing-tool` / `verifying` 期间，发送按钮保持**可点**（或语义为「发送（装好即发）」，不灰色禁点）。
   - 客户点击发送后，原输入内容（文字 + 已附加的 `attachmentId` + `skillIds` + 所选 `folderId`）立刻上屏为一笔带状态标签的 **待发消息卡片**（或等效待发区），状态标为 **「`<工具名>` 安装中，装好后将自动发送…」**，紧挨提供两个动作：**「修改」** 与 **「撤回」**。
   - **单槽防重原则**：首次引导待发槽同一时刻最多接纳 **1 条** 待发消息；待发期间输入框暂锁定“新增第二条自动排队发送”（若客户想改主意，只需点 **「修改」** 在原草稿上编辑或点 **「撤回」** 退回输入框重编），防止客户误连点产生多次生成请求。
2. **后端状态与「修改 / 撤回」语义**：
   - 点发送时主进程**不调用** `chat.sendMessage`、**不分配**扣费请求号、**0 次向站点发生成 `POST`**；在主进程内存中按 `(siteId, userId, sessionRevision)` 登记（原话、技能和所选文件夹的编号另在 `userData/first-run/unsent/` 按账号留一份，真正交出去之前先删掉，没删成就不发） `pendingSend = { pendingSendId, targetProviderId, billingSourceKind, text, attachmentIds, skillIds, folderId, state: 'queued-for-install' }`。
   - **客户点「修改」**：状态立刻切为 **`editing`**，原话与附件回填到可编辑状态；**关键约束：只要处于 `editing`，即使此时后台安装刚好完成变为 `ready`，系统也绝不抢发用户还没改完的句子**，直到用户点击「确认修改 / 保存待发」或「直接发送」。
   - **客户点「撤回」**：状态立刻切为 **`withdrawn`**，彻底取消自动发送队列并**把原话（含文字与附件引用）退回输入框保留**，方便继续改写或切换别的工具。
3. **安装成功后自动续发的 4 道前检**：
   - 后台安装到达 `ready` 时，主进程在同一串行区核对全部 4 项后才触发发送：
     1. 当前账户租约 `lease` 的 `(siteId, userId, sessionRevision)` 与登记时完全一致；
     2. `pendingSend.state === 'queued-for-install'`（非 `editing` / `withdrawn` / `paused-on-install-failed`）；
     3. 客户未在等待期间手动切换到另一家工具或改动 `billingSourceKind`；
     4. 该 `pendingSendId` 从未发起过 `sendMessage`（内存幂等锁防并发与重复推送双发）。
   - 4 项全过：状态切为 `auto-dispatching`，按客户当时指定的 `providerId`、`billingSourceKind` 与 `folderId` 创建会话并调用 `chat.sendMessage`；成功受理（`accepted: true`）后状态完成为 `dispatched` 并流式出字。
4. **安装失败怎么走**：
   - 安装一旦进入 `failed` 或 `needs-restart`，`pendingSend.state` 同步进入 `paused-on-install-failed`——**绝对不发消息、生成 `POST = 0`**。
   - **客户看到什么**：原话完整保留在卡片或输入框中（附件与文字一件不丢），并列显示白话失败原因（§8）、**「再试一次」** 按钮与 **「撤回」** 按钮（以及切换为“其他已安装工具直接发”的出口）。
   - 客户点击 **「再试一次」**：主进程重新触发 §2 安装并在重新登记后恢复 `queued-for-install`（若用户同时点撤回或另选其他已就绪工具，待发卡片立即撤回退回输入框，避免之后安装成功突然偷发一条已改口的话）。

---

## §4 第 4 步：默认工具解析顺序（老客不乱改不偷下；新客无默认型号则自动改用第一家可用工具，写明原因且不换收费来源）

本步骤承接 [12 §1 第 2 条](12-ui-backend-interfaces.md) 与 [chat-contract.ts §202–216](../../xingmang/core/chat-contract.ts#L202-L216)，严格区分 **老客户（`0.x` 升级或本机有既有运行/装机记录）** 与 **全新客户** 的默认工具解析逻辑：

### 4.1 老客户默认工具四级确定性顺序（命中前三级 `0` 自动下载，换默认只能由客户点）

老客户电脑上往往已经装好并一直在用 Claude Code 或 Codex CLI，只是升级前从未专门点过“设为默认”。升级或重开后 **绝不允许** 自动帮老客户多下一个工具并把默认换成 DeepSeek：

| 优先级 | 判定条件 | 解析结果 | 自动下载次数与客户体验 |
| --- | --- | --- | --- |
| **1. 自己选过的** | 客户显式通过 `setDefaultProvider` 选过某默认工具，且该工具仍在当前可用目录内。 | **严格沿用客户自己选过的工具**。 | **自动下载次数 = `0`**（若该工具已就绪直接可聊；仅该工具被下线不可用时才展示 `missingDefaultProviderNotice` 并按后续顺序接管）。 |
| **2. 没选过 → 最近用过的** | 未显式设置过默认，但主进程/本地记录中存在客户**最近一次有效使用过的工具**，且该工具仍在当前账号可用目录内（如已装好的 Claude Code / Codex）。 | **直接选用最近用过的那家工具**。 | **自动下载次数 = `0`**（**绝不自动下载 `dsh`，绝不改成 DeepSeek**；原工具立刻直接可用）。 |
| **3. 都没有记录 → 已经装好、能用的那个** | 既没选过默认、也没有最近使用记录，但开机盘点发现本机**已经装好**至少一家且当前账号支持可用的工具（按首页目录固定序挑第一家已装好且可用者）。 | **选用本机已经装好、当前账号能用的那家工具**。 | **自动下载次数 = `0`**（**绝不自动下载 `dsh`，绝不改成 DeepSeek**；0 秒等待直接可聊）。 |
| **4. 一个都没有 → 才按新客户走 DeepSeek** | 以上第 1、2、3 项全部为空（如老客户从未选过、无使用记录且本机一家可用工具也没装）。 | **转入下方 §4.2 新客户解析顺序**，优先走 DeepSeek（`dsh`），若账号无 `dsh` 型号再回落可用项。 | 仅在此兜底分支下按 §2 静默备好这唯一一家默认工具。 |

> **刚性原则**：老客户命中第 1、2、3 种情况时 **自动下载次数严格为 `0`**；系统 **绝不主动帮客户更换默认工具**——想要更换默认工具，**只能由客户自己点击切换**。

### 4.2 新客户（全新安装且无老工具可用）四级确定性顺序（`resolveEffectiveDefaultProvider`）

| 优先级 | 判定条件（仅在当前账号允许的站点 `xingmang-account` 来源视图下评估，除非客户明确用自有凭据） | 解析结果 | 客户看到的提示与行为 |
| --- | --- | --- | --- |
| **1. 客户显式选过默认工具** | 客户通过 `setDefaultProvider` 选定过某工具，且该工具仍在当前可用目录（`ready` 或可安装的 `not-installed`）。 | **严格以客户所选为准**（不因升级或重启切回 `dsh`）。 | 正常按该工具状态走（已安装即用，未安装走 §2 自动装该工具）；仅当客户选过的工具被下线/不可用时，展示 `missingDefaultProviderNotice` 并按下面第 3 项回落。 |
| **2. 默认首选 `dsh`（DeepSeek）** | 未显式选过，且 `dsh` 当前可用度为 `ready` 或 `not-installed`（说明站点账号支持 DeepSeek 型号，或客户此前已保存自有 DeepSeek 密钥）。 | 锁定默认工具为 **`dsh`**，保持原有收费来源不变。 | 已装即直接可聊；仅未装时走 §2 自动安装 `dsh`（即使还没装，**不要在还有 DeepSeek 型号时误切去别家**）。 |
| **3. `dsh` 不可配置（`not-configured`）→ 一级回落已就绪工具** | 未显式选过，且当前账号站点分组未提供 DeepSeek 型号 **同时** 客户未填写自有 DeepSeek 密钥（`dsh` 标为 `not-configured`）。 | 在当前列表（仅限 `availability === 'ready'` 的工具，按首页目录固定序）挑选**第一家已装好且当前站点支持的工具**。 | **不另弹窗打断**，直接在输入框旁展示非阻塞说明条：*「当前账号暂不支持 DeepSeek，已为你切换为 `<目标工具名>`（可在模型/工具选择中随时切换，或为 DeepSeek 填写自有密钥）」*。`dsh` **仍保留在工具列表中**，供填写自有密钥入口使用。 |
| **4. 兜底二级回落（全新无装机时防 `null` 死锁）** | 条件同上（`dsh` 为 `not-configured`），且本机暂时 **没有任何** `availability === 'ready'` 的站点支持工具（如全新空白 Windows 客户刚拿到只开了 Codex/Claude 分组的账号）。 | 在首页推荐列表中，严格排除 `unavailable`（未验证工具如早期未放通项）与 `unsupported-on-platform` 后，挑选**第一家「当前站点已支持且本机可安装（`not-installed`）」的工具**并自动进入 §2 安装。 | 输入框旁同步写明原因并开始准备该目标工具：*「当前账号暂不支持 DeepSeek，已为你自动改用 `<目标工具名>` 并准备运行环境」*。若整个列表既无 `ready` 也无可安装项（全目录 `unavailable`/`not-configured`），才返回 `defaultProviderId: null` 并说明原因及指引（配置/换号/填自有密钥），绝不静默选 `unavailable` 工具。 |

### 4.3 两条刚性不变量

1. **绝不自动更换收费来源与客户默认选择**：账号下 DeepSeek 没型号时，**绝不**擅自把默认工具切换或诱导切为 `customer-own-credential`；反过来客户明确选定使用自己的 DeepSeek 密钥后，也不因星芒账号状态波动静默切去扣星芒余额（对齐 [04 §2](04-storage-and-i8-contract.md) 与 [harness-service.ts](../../electron/harness-service.ts)）；换默认只能由客户自己点。
2. **对话创建后双向锁定**：一旦创建对话（`createConversation`），该对话永久锁定 `(providerId, billingSourceKind)`；即使后来客户买了新套餐、改了默认工具或切回登录，也只在**新建对话**时按新默认值走，已建对话绝不中途静默换厂商或换扣费来源。

---

## §5 第 5 步：余额不足（站点返错 → 白话 + 直达充值 → 回来原话还在、手动再发）

严格执行 [`#8039116539`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8039116539) 裁定——**1.0 不在客户端发送前用本地缓存余额做拦截**，真实发出后再根据站点实际报错承接：

| 阶段 | 客户看到什么 | 后端做了什么 / 给出什么状态 | 失败了怎么走 |
| --- | --- | --- | --- |
| **5A. 发送时站点返回余额/额度不足** | 对话不显示晦涩的 HTTP 402/403 或 JSON 错误码，而是一段脱敏白话说明（按返回原因区分「账号余额不足」或「当前订阅额度已用完，需充值或续费」），紧挨显示一个显眼的 **「去充值」** 按钮；**客户刚才发的原话、附带图片/文件（`attachmentId`）和所选技能依然完好保留在原位置（可一键回填编辑或重发），绝不消失。** | `chat.sendMessage`（或首轮发送后站点返回错误流）向站点请求；站点拒绝时主进程将错误映射为 `ChatBlockedDecision` / `UiDomainError`（`code: 'INSUFFICIENT_BALANCE'`，`actionHint: 'topup'`，见 [chat-contract.ts](../../xingmang/core/chat-contract.ts)），标记该消息状态为可恢复未完成态并保持 `attachmentId` 等暂存引用不被清理；记账按实际站点净额（此次被站点拒发 `POST` 计 `settledMicros = 0`）。 | 若同时还查到“订阅状态未明确（`subscriptionUnknown`）”或错误报文含特殊分组提示，白话文案加一句建议去「充值与订阅」页核对；所有原始错误里的 URL、Token 或用户目录按 I13 `userFacingErrorMessage` 全量剥离（[business-common.tsx](../../src/renderer-v2/business-common.tsx)）。 |
| **5B. 点击「去充值」并完成支付** | 点击 **「去充值」** 直接进入站内充值面板或直接拉起独立安全的结账窗口，无需客户自己切浏览器找网址；输入草稿在背后原样保留。 | 仅在主进程打开受控独立窗口 [payment-window.ts](../../electron/payment-window.ts)（无 preload、随机 partition、仅放行白名单支付源，守 I12/I15；绝不打开外部浏览器 `/wallet`，也不用工作台内嵌浏览器打开付款页）；并按站点能力放行支持的支付方式（如 `epay`）。 | 结账窗被风控源拒绝、网络加载失败或当前站点暂停该支付方式：窗口内明确白话原因并允许关闭返回首页；原草稿与附件**丝毫不受影响**，仍可随时修改或换工具重试。 |
| **5C. 支付完成后回到首页** | 支付窗口关掉并回到首页时，顶栏与提示条自动刷新最新余额/订阅状态，并提示 **「充值已到账，请核对后再次点击发送」**。**刚才保留的原话和附件原样在输入框/待发位上，绝不替客户悄悄自动重发！** 由客户自己再点一次发送。 | `billing.subscribe` 收到 `payment-window-terminal`（成功终态）后，主进程自动并发刷新 `billing.getBalance` 与 `billing.subscription.getSelf`，通过事件广播 `balance-changed` / `subscription-changed`。**分站差异联动**：若为历史账号（`solov-api`）且此次开通了新订阅，主进程按 [14 §3.1 #2](14-renderer-duties.md) 同步刷新对应 CLI 分组 Key；若为星芒账号（`solov`），仅刷新并提示当前扣费顺序（无需换 Key）。随后等待客户**显式手动再次点发送**（新发起一轮全新请求）。 | 1) **用户主动取消充值或直接关掉支付窗口**：刷新后余额仍未变，原话继续保留在输入框/失败处，不卡住页面也不报错弹窗。<br>2) **支付完成但站点入账延迟几秒**：提示「已返回首页，若余额未立即刷新可点一下刷新后重发」，保留「刷新余额」和「去充值」出口，原话仍在。<br>3) **充值途中客户切换了账号**：`account-scope-reset` 立即生效，新账号接手当前页并清空旧账号未发原话（`04 §1`）。 |

---

## §6 第 6 步：第一个结果出来，写明存在哪里，直接能打开

首个有效结果完成时，必须让非技术客户 **一眼看懂结果存在哪里，且点一下就能打开或直达文件夹**，同时严守 **I5 / I8 / I15**（渲染层绝不传绝对路径给主进程，打开前必须由主进程核验租约、工作区/媒体根边界与防符号链接规则）：

| 结果形态 | 客户看到什么（写明存哪里 + 直接能打开） | 后端返回与执行链路 | 失败或跨边界怎么走 |
| --- | --- | --- | --- |
| **6A. 纯文字 / 思路 / 代码片段回复** | 回复在对话流中实时出完后，结果末尾附轻提示：「已保存在当前账号的历史对话中，随时可在左侧对话列表查看」，提供 **「复制内容」** 与后续接入工作区入口。 | 发出 `turn-completed` 与终态 `ChatContextUsage`；记录按当前 `(siteId, userId)` 写入隔离工作台租户会话库（`userData/orca/<owner>/`）。 | 中途断流或工具返回失败：转 `turn-failed`，保留已出半截内容，不丢失已写输入与上下文。 |
| **6B. 在客户所选文件夹中新建 / 改动的成果文件** | 回复结尾卡片清晰列出本次产出的每个文件：<br>① 人类可读的文件名与简短相对路径提示（如 `输出目录：我的项目文件夹 / docs / report.md` 或 `当前默认工作区 / ...`）；<br>② 两个直达按钮：**「打开文件」** 与 **「打开所在文件夹」**（多文件时逐个可点并附一键打开主文件夹）。<br>③ 同步标明动作类型（新建/修改），为后续 `M1-23`「一键退回」预留同一文件清单挂点。 | 主进程记录每项产出文件并分配仅本租约有效的 **不透明编号 `fileRefId`**（不向渲染层透传完整本机前缀或用户目录名）；客户点击按钮时仅传入 `{ conversationId, fileRefId, action: 'open-file' \| 'reveal-in-folder' }`。主进程按 `sessionRevision`、工作区边界、I8 `assertNoReparseComponents` 及 `nlink === 1` 复核后调系统默认打开/定位。<br>**安全保护**：若产出为可执行脚本/程序（`.exe` / `.msi` / `.bat` / `.cmd` / `.ps1` / `.vbs` / `.sh` 等），默认「直接打开」降级为「在文件夹中选中高亮显示」并提醒用户核对后手动运行，防误双击执行。 | 1) **文件被外部移动/删除**：「打开」不报错崩溃，提示「文件已不在原位置，可能已被移动或删除」并提供「打开所在文件夹」；<br>2) **检测到工作区被放入符号链接/联接**：I8 硬拦截，提示安全原因拒绝直接打开；<br>3) **打开动作期间切换了账号**：租约失效立即拒绝打开旧账号产物。 |
| **6C. 首轮生图 / 生视频 / 音频媒体成果** | 回复卡片展示预览图/缩略图或音频试听条目，并明确写出真实落盘位置名称（如 **`保存位置：<盘符或位置简称> / 星芒AI素材 / ...`**，支持一键复制展示路径名），同时提供 **「打开文件」** 与 **「在文件夹中查看」**。 | 首次真正落盘媒体文件前若尚未选择 `1.0` 媒体根目录，才按 [04 §3](04-storage-and-i8-contract.md) 推荐最大可用内置非 C 盘由客户一键确认；落盘遵循 `04 §6.1` 写 `stash/v1` → 核验大小/摘要 → 原子发布到 `<customRoot>/<owner>/assets/`；界面点击仅传 `objectId` / `deliveryId`，主进程按 I8 + SHA-256 核实单链接普通文件后打开。 | 1) **生成已扣费但本地落盘失败**（磁盘突满、杀软锁文件）：按 `04 §6.1` 标记 `save_failed_after_charge`，提示「成果已生成但保存失败（磁盘空间不足/文件夹无写入权限），已为你保留找回记录」，保留 `memory` / `temp-url` / `taskId` 补存重试按钮（**补存不重新发生成请求 `POST = 0`**）；<br>2) **原保存盘暂时离线**：按 `04 §4.3` 从只读回退栈寻找或提示接回硬盘再看。 |

---

## §7 第 7 步：老客户升级（不重登、不重装、手动密钥不动、一次性迁址提示；`0.2.19` 与 `0.2.27` 各走一遍）

### 7.1 四条统一升级保底规则

1. **不重新登录**：沿用原 `userData`、`safeStorage` 主密钥身份及 `realm-accounts-v2.dat`（Windows/macOS；Linux 若遇无可用密钥环沿用 [04 §1](04-storage-and-i8-contract.md) 的 `session-only` 提示说明，绝不破坏已有凭据库）。升级时若恰好断网，保持账号服务现有的 `restoring: { retrying: true }` 状态（[account-restore-retry.ts](../../electron/account-restore-retry.ts) 的 `30s / 120s / 300s` 自动重试），绝不把暂时的断网当成退出登录；仅当服务端明确返回 Token 失效或被跨站拒认时才提示重登。
2. **不重装，已装好的直接能用（严格遵守老客户四级默认顺序，0 擅自换默认、0 多下工具）**：继续沿用 [managed-cli-paths.ts](../../electron/managed-cli-paths.ts) 里的原托管 Node.js、Git、Claude Code、Codex CLI、Grok CLI 及外部桌面端扫描路径；升级前原本已装好的工具在 1.0 开机盘点直接标为 `ready` **0 次重复下载**。老客户的首页默认工具严格按 **§4.1 四级顺序**确定，**绝不因为 1.0 引入了 DeepSeek 而擅自给老客户改换默认或多下载工具**：
   - ① **自己选过的** → 用自己选过的（**不自动下载**）；
   - ② **没选过** → 用最近用过的，如一直在用的 Codex / Claude Code（**不自动下载 `dsh`**）；
   - ③ **都没有记录** → 用电脑上已经装好、当前账号能用的那个工具（**不自动下载 `dsh`**）；
   - ④ **以上一个都没有** → 才按新客户走 DeepSeek（`dsh`），账号无 `dsh` 型号时再按 §4.2 回落。
   - **前三种情况的自动下载次数全部为 `0`**，老客户 0 秒进首页直接可用原工具开聊；想要更换默认工具，**只能由客户自己点击切换**。
3. **自己填过的密钥一动不动**：
   - [ToolConfigOwnershipStore](../../electron/tool-config-ownership.ts) 读取为 `'manual'`（用户自填）、`'unknown'`（来源不明）或 `'changed'`（用户/外部程序改过）的任何 CLI/桌面端配置，1.0 **全部只读保留，升级时 0 写入、0 覆写**；仅当客户主动点「连接并交由星芒管理」且明确确认后才变更。
   - **Codex 旧自填「DeepSeek 开放平台」密钥的特殊保护**（[workbench-codex-migration.ts](../../electron/workbench-codex-migration.ts)、[04 §2](04-storage-and-i8-contract.md)、[m1-04c-cli-access.md](m1-04c-cli-access.md)）：升级启动瞬间**绝不自动读取改写 `xingmang-config-deepseek.toml` 或静默写入 `harness-accounts/`**；仅当同时满足 `manual` 且未内嵌硬编码多密钥条件时，在设置/迎新提示中提供一次性 **「可将 Codex 中自填的 DeepSeek 密钥（尾号 `****XXXX`）导入 DeepSeek 对话」** 入口——**弹窗只展示尾号与接收账号，明确确认后加密写入 `userData/harness-accounts/v1/<owner>/account.dat`，原 Codex 配置文件一字节都不改**；若客户选「先不动」，后续仍可在设置页随时触发。
4. **一次性升级迁址告知（看过不再出现）**：
   - 依托 [installed-release.ts](../../electron/installed-release.ts) 的 `last-run-version.json` 与 `hasPriorRunRecord`（检查历史 `logs/runtime.jsonl` 或 `settings.json`）准确区分 **“全新安装”** 与 **“从 `0.x` 老版本升上来的第一次打开”**。
   - 老客首次打开 1.0 时，展示一张**不依赖工作台、画布或联网即可呈现**的轻量化一次性升级引导卡（仅出现一次）：
     - ① **原有的安装与配置去了哪里**：一句话说明「你原来的工具配置、AI 登录与历史聊天/画布文件完整保留未删」，并给出对应 **「点一下直接查看」** 入口（直达原历史作品只读保险箱页、原 CLI 配置与密钥状态页、以及原目录位置查看入口，点一下即打开对应只读页面或定位目录，遵守 `04 §5` 对旧画布/旧聊天/旧视频库的**零写入只读**规定）；
     - ② **版本变化与回退退路**（对齐 [08 §3 #4](08-upgrade-and-rollback-sop.md)）：简要说明新变化（如工作台整合、旧画布作品转为只读查看+可导出副本继续使用），并保留 **7 天内同站 `0.2.28` 经典版无损回退指引/入口**（到期隐藏引导卡但永不删除旧库或回退支持）。
   - **看过不再出现**：用户在引导卡上点了 **「知道了 / 关闭」** 或点开 **「直接查看」** 后，主进程在校验当前包版本后**原子写入**一次性已读记录（绑定升级跨度如 `upgradedNoticeSeenForMajor: "1.0"` 与前版本号，写入受 I8 保护的设置/升级状态文件中，重启、换页、断网均不再重复弹出；**换同机另一个登录账号也不反复炸弹**，仅“整机曾由 `0.x` 升入 `1.0`”这一升级事实记一次，而历史作品按当前账号分别展示）。

### 7.2 两版老客户升级实走验证路径

经对照真实版本代码基线（`tag v0.2.19` 与 `tag v0.2.27`），以下两条升级路径各有必须验证的差异点，必须在 `M1-24b` 中各自实跑通关：

#### 路径 A：`0.2.19 → 1.0`（跨单包时代到大版本升级，必须单独验 4 件事）

`v0.2.19` 与 `0.2.27` 相比的真实代码差异：① 尚无 [package-site.ts](../../electron/package-site.ts) 单站双包隔离（当年同包混存 `solov` 与 `solov-api` 登录）；② 尚无 `ai-unsaved-image-stash.ts` 与 `antigravity-service.ts`、`harness-account-store.ts`；③ `settings.json` 缺少 `0.2.20+` 新增字段（如 `textSizeChosen`、`workspaceChosen`、`seededToolDefaults`、`relayModelsBeforeOfficial`）；④ 虽已存在 `tool-route-state.json`、`last-run-version.json`、`tool-config-ownership.ts`、`external-client-ownership.ts` 与 `ai-video-task-store.ts`，但若客户曾停在无 `last-run-version.json` 状态或只留 `relay-route-lines.json` / 早期无 `templateRevision` 记录，也必须兼容兜底。

| 实走步骤 | `0.2.19 → 1.0` 具体发生什么 | 验收通过标准 |
| --- | --- | --- |
| **Step A1：升级启动与冷启动写盘免疫** | `app-settings.ts` 兼容读取 `0.2.19` 的 `version: 2` 配置，补全缺失字段触发一次规范化写回 `settings.json`；`installed-release.ts` 读 `last-run-version.json` = `0.2.19`（或当缺该文件时由 `hasPriorRunRecord` 命中既有 `settings.json`/`runtime.jsonl`）识别「刚从旧版升级」。 | 1) §0 修复后本次携带写盘的新增冷启动 `spawn → page.loaded ≤ 3,000 ms`（不再因多一次写盘触发 17s 冻结）；<br>2) 旧 `settings.json` 里原有偏好（`relayEndpointIds` 等）零丢失。 |
| **Step A2：单包历史账号跨包分发分支** | 分两组真包演练：<br>- **组 A2-1**：`0.2.19` 上最后登录 `solov`（星芒账号）→ 覆盖装 `1.0 xm` 包 → 自动无感恢复登录 `xm-account`，直接进首页。<br>- **组 A2-2**：`0.2.19` 上最后登录 `solov-api`（历史账号）：<br>  ① 装 `1.0 api` 包 → 自动恢复登录 `api-account`，直接进首页；<br>  ② **误装 `1.0 xm` 包**（常见于挂在主站清单的 `0.2.19` 历史账号客户）→ 按 [package-site.ts](../../electron/package-site.ts) 规则 **不恢复跨站登录、不删 `realm-accounts-v2.dat` 中历史账号记录、欢迎页只提示「本机之前登录的账号无法在本软件中使用」并请登录星芒账号或联系 `xm` 客服，绝不提及历史站**（改覆盖 `1.0 api` 包后原账号立即无感恢复）。 | 跨站不越权、不删用户凭据库、互不提对方名称与下载；同站账号 0 次重登直接进首页。 |
| **Step A3：已有工具、线路继承与手动密钥保护** | 延续 `0.2.19` 原托管目录与已装 Claude/Codex/Grok、外部桌面端、`tool-route-state.json`（若缺失则经 `readLegacyConclusions` 继承 `relay-route-lines.json`）及 `ToolConfigOwnershipStore`（其中若含手填 Codex DeepSeek Key，仅提示可选导入而不改 Codex 文件）。 | 1) 已装工具 0 次重下，直接可用；<br>2) 手动/未知来源密钥配置文件 SHA-256 零变化；<br>3) 新生成 `POST = 0`（除非客户自己发送）。 |
| **Step A4：一次性迁址提示 + 旧视频/聊天/画布只读预览** | 弹出一次性升级迁址引导卡（指向原 `canvas-projects/`、`chat-history/`、`video-projects/` 只读浏览及原 CLI 配置页，如有 `0.2.19` `ai-video-task-store.ts` 未完成/完成任务则经 `08 §1` 只读接收）；用户点查看或关闭后写入已读标志，重启不再弹出。 | 连续预览旧项目/旧任务两次后，原目录文件数、`lastOpenedAt`、哈希完全不变（`04 §7 S6`）；后续重启引导卡出现 `0` 次。 |

#### 路径 B：`0.2.27 → 1.0`（同站双包直连平滑升级与在途跨版本取件）

`v0.2.27` 已含 `package-site.ts` 双包、`ai-unsaved-image-stash.ts`、`antigravity-service.ts`、`last-run-version.json`、`tool-route-state.json` 与 `external-client-ownership.ts`。

| 实走步骤 | `0.2.27 → 1.0` 具体发生什么 | 验收通过标准 |
| --- | --- | --- |
| **Step B1：同站原地覆盖与冷启动门禁** | `xm` 包升级 `1.0 xm`、`api` 包升级 `1.0 api`；继承 `last-run-version.json`（`0.2.27` → 1.0）、`tool-route-state.json`、`external-client-ownership.ts`、所有托管与外部 CLI（含已接管的 Antigravity 设置与 Codex/Claude 手动密钥）。 | §0 修复后首启 `≤ 3,000 ms`；免重登直接进首页；已装工具/外部端零重装零丢失；手动密钥 SHA-256 零变化。 |
| **Step B2：在途暂存图与双端视频先拦截后接管（`08 §1`）** | 若升级前用户在 `0.2.27` 有未存盘图片（`ai-unsaved-images/`）或未取回的视频任务（`canvas-video-tasks/`、`chat-video-tasks/`）：1.0 启动 **先于任何旧轮询调度** 建立 `userData/recovery-inbox/v1/<owner>/` 并进入 `scanning → active` 盘点登记，按 [08 §1](08-upgrade-and-rollback-sop.md) 继续只读续查与独占原子发布。 | 旧库字节零变化、旧库新增生成 `POST = 0`、每笔逻辑成品最多交付 1 份；退回同站 `0.2.28` 后经典版仍可续接未完收件箱回执，双向无损（`04 §7 S8/S9`）。 |
| **Step B3：一次性迁址提示与退回通路验证** | 首次展示一次性升级引导卡（含「原来的安装与配置去哪了 · 点一下直达」、旧作品只读入口、以及 7 天同站 `0.2.28` 经典版回退说明）；确认看过后永久收起。 | 未联网、工作台未起、画布未开时引导卡仍正常呈现与跳转；点击看过或关闭后重启不重现。 |

---

## §8 第 8 步：失败情况恢复矩阵（每一种都能回到首页、绝不卡住）

所有失败处理共用一条底线：**用户草稿和待发消息原话不丢、待发状态不误发生成 `POST`（`POST = 0`）、所有报错经 [business-common.tsx](../../src/renderer-v2/business-common.tsx) 做 I13 路径/密钥脱敏、任何错误分支均保留回到首页正常输入与切换已可用工具的能力。**

| 失败场景 | 触发位置与后端识别信号 | 返回状态 / 错误码 | 客户看到的脱敏白话与直达动作 | 如何保障回到首页绝不卡住 |
| --- | --- | --- | --- | --- |
| **1. 没网 / 断网 / 代理失效** | 登录请求超时、`listProviders` / 目录请求无响应、运行环境/工具下载时网络中断、或发送时站端无响应（`ENOTFOUND` / `ETIMEDOUT` / `NETWORK_ERROR` / 启动检测超时）。 | 安装态 `failed`（`failureKind: 'network'`）或消息态 `turn-failed`（`NETWORK_ERROR`）；开机老客恢复走 `restoring` 自动重试。 | 「网络连接失败或暂时无法访问站点，请检查网络或代理设置后重试。」<br>旁配 **「再试一次」** 与 **「检查网络」**（人工触发诊断一次，遵循 [14 §3.2 #10](14-renderer-duties.md) 1.0 不后台静默重探测）。 | 登录页直接留在登录框不白屏；已进首页则保留原话在输入框/待发槽中，可继续修改草稿、查看历史只读记录或切到已备好的离线入口，绝不弹窗卡死。 |
| **2. 被杀毒软件 / 安全软件拦截** | 下载/落盘/原子替换阶段遇 `EPERM` / `EACCES` / `EBUSY`（文件被占用或删改），或系统安装器退出码为 `0` 但目标入口文件缺失/签名/哈希核验不通过（[runtime-install-service.ts](../../electron/runtime-install-service.ts) `#549`、[harness-install.ts](../../electron/harness-install.ts) 入口 `entryDigests` 不符）。 | 安装态 `failed`（`failureKind: 'antivirus-or-permission'`、`retryable: true`）。 | 「安装被安全软件或系统权限拦截，文件未能正常写入或校验未通过。请检查安全软件拦截记录/暂时放行后再试。」<br>旁配 **「再试一次」** 与 **「查看帮助」**（不含任何本地用户路径）。 | 自动清理不完整的事务临时文件，保留其他已安装工具完全正常可用；待发原话暂停并完整留存，客户可放行后点重试，或直接点开首页旁另一家已装好的工具先用。 |
| **3. 磁盘空间不够** | ① 安装前预检：[disk-space.ts](../../electron/disk-space.ts)（`readDiskSpace` + `tightestDiskSpace`，小于 `installMinimumFreeBytes = 1 GiB` 提前拦截）；<br>② 生图/视频前输出盘预检（`< paidGenerationMinimumFreeBytes = 200 MiB`）；<br>③ 落盘中途遇到 `ENOSPC`。 | 安装态 `failed`（`failureKind: 'disk-space'`）；或媒体落盘阶段保留 `save_failed_after_charge`（§6C）。 | 复用 [disk-space-copy.ts](../../electron/disk-space-copy.ts) `formatFreeSpace` 生成人话：<br>「`<所在位置（如系统盘/目标磁盘）>` 剩余空间不足（当前仅剩 X，安装需约 1.0 GB）。清理出空间后点击再试即可。」<br>旁配 **「再试一次」**（重测空间并继续）及切换媒体盘出口（媒体库阶段）。 | **一个字节都不提前乱下载**（安装前即拦截）或停在补存重试位；绝不弹出无休止错误框；客户清出空间后点输入框旁「再试一次」即可从首页无缝接上，待发原话完整保留。 |
| **4. 客户在 Windows 权限框（UAC）点了「否」** | 提权运行 Node.js 安装器或受保护路径安装时，PowerShell 提权桥返回退出码 **`1223`** 或 Windows Installer 返回 **`1602`** / 用户明确拒绝（严格与误判网络失败及未拿权限 `740` / `1925` 区分，遵循 [node-runtime.ts](../../electron/node-runtime.ts) 第 430–498、991–1083 行边界）。 | 安装态 `failed`（`failureKind: 'elevation-declined'`、`retryable: true`）。 | 「你刚才取消了 Windows 管理员授权弹窗，运行环境还没装上。点击再试一次并在系统提示框中选择“是”即可继续。」<br>旁配 **「再试一次」** 与 **「改用其他已安装工具」**。 | 待发原话按 §3 停在 `paused-on-install-failed`、**`POST = 0`**；不把拒绝授权当成下载源故障去轮询备用源浪费十几秒，**立刻回到首页可操作态**，客户随时可重新点「再试一次」再弹 UAC，或切其他已装好的工具先用。 |
| **5. 安装途中电脑需要重启（Windows 3010）** | Node.js MSI 安装退出码 `3010`（[14 §3.2 #8](14-renderer-duties.md)）。 | 安装态 `needs-restart`（主进程内存态标记）。 | 「运行环境已安装主文件，需要重启电脑完成生效，再回来即可使用。重启前先手动保存你的草稿或工作区文件。」 | 待发原话留在输入框，可复制保存；提供重启按钮（不强制关机），仍留在首页。 |
| **6. 安装包下载校验未通过** | 安装包字节摘要与官方清单/SHA-512 不符或目录存在非法重解析点（I8）。 | 安装态 `failed`（`failureKind: 'integrity-or-trust'`）。 | 「下载的安装包完整性校验未通过，为保安全已自动清理，请更换网络或稍后再试。」 | 已立即删掉校验不过的下载包；首页正常交互不卡死，待发原话安全保留、`POST = 0`。 |

---

## §9 第 9 步：两项量化验收指标与隐私安全口径

为了真正用客观数字衡量「客户登录以后不用自己找安装、直接走到第一个结果」是否达成，`M1-24b` 验收必须量并记录以下两个指标（均经 I13 脱敏**只写进本机运行日志，不新增任何远程上传/上报**；客户主动导出反馈时照现有 I13 规矩脱敏，**严禁记录用户输入原文、回复原文、附件名、文件路径或任何账号/密钥内容**）：

### 9.1 指标 ①：从登录成功到收到第一句回复耗时 `T_login_to_first_reply_ms`

- **打点锚点**：
  - `t0`（`first_run.login_succeeded`）：点击登录并拿到有效会话租约、开始向首页切换的时刻（若是已登录老客升级开机恢复，取 `page.loaded` 且老客会话就绪进入首页 `t_home_ready` 作为 `t0`）；
  - `t_home_ready`（`first_run.home_input_ready`）：首页输入框拿到可输入态的时刻（门槛：**必须 `t_home_ready - t0 ≤ 500 ms`**，不能等安装结束才解锁）；
  - `t_install_done`（`first_run.default_tool_ready`）：默认工具进入 `ready` 时刻（若本来已装好，`t_install_done ≈ t_home_ready`）；
  - `t_send_click`（`first_run.first_send_clicked`）：客户第一次点发送时刻；
  - `t_first_token`（`first_run.first_reply_delta`）：`turn-started` 之后首次出现模型增量输出或可用结果时刻；
  - `t_first_reply_done`（`first_run.first_reply_completed`）：首条回复 `turn-completed` 时刻。
- **统计两套口径**（每次验收记录各用户桶的中位数与 P90）：
  1. **总旅程耗时** `T_total = t_first_reply_done - t0`（含人类思考/打字 + 自动安装 + 模型首包）；
  2. **系统净耗时（扣除人类打字犹豫时间）** `T_system_net = (t_home_ready - t0) + max(0, t_install_done - t_send_click) + (t_first_reply_done - max(t_send_click, t_install_done))`。
- **分桶基准线（供 `M1-24b` 上线对照）**：
  - 桶 A（新客，已有合格 Node.js，仅自动装默认 `dsh`）：预期 `t_home_ready - t0 ≤ 500 ms`，`T_system_net` 主要决定于单次 `npm` 拉包 + 模型首响；
  - 桶 B（全新空白 Windows 新客，缺 Node.js + 需 1 次 UAC）：同上先解锁打字，`t_home_ready - t0 ≤ 500 ms`（需叠加 §0 冷启动门槛：`spawn → page.loaded ≤ 3,000 ms`）；
  - 桶 C（`0.2.19` / `0.2.27` 老客升级，原工具已安装）：`t_install_done - t0 ≤ 1,000 ms`，零重下，`T_system_net` 几乎等于纯模型响应时间；
  - 桶 D（账号无 `dsh` 经 §4 自动回落到已装好的第一家工具）：零安装等待，直接起聊。

### 9.2 指标 ②：从登录成功到收到第一句回复点击数 `C_login_to_first_reply`

- **计数范围**：从 `t0`（已进入首页起算，不含登录框点击次数）开始，到 `t_first_reply_done` 收到第一句有效回复期间，客户在星芒软件内及系统授权框上的有效鼠标/确认点击总数（键盘打字键与回车发消息按 1 次提交计，输入框获得焦点开始打字的那 1 次点击记作起手交互；**不计入无意义的空白误触，只计完整旅程最短可达成路径及实测平均路径**）：
  - **基准路径目标值**：
    - **已有合格 Node.js 的新客**（自动装 `dsh`）：**`1` 次操作**（在已就绪的输入框打字并按发送；或点输入框打字 + 点发送，统一口径记「点输入聚焦→发送提交」为 **`1–2` 下**，不再存在「点工具中心→点安装 Node→等完→点安装工具→点新建对话」的任何额外步骤）；
    - **全新无 Node.js Windows 管理员账户新客**：比上面多 **1 下**界面内系统授权说明的确认按钮点击 + **1 下**系统 UAC 点「是」，最短 **`3–4` 下**（登录后不突然直接弹系统授权弹窗；若暂不点授权，仍可 1–2 下使用其他已装工具或留首页输入，绝不阻塞）；
    - **老客升级后首聊（看一次升级引导卡并关掉 + 直接发第一句）**：看/关一次迁址提示 **`1` 下** + 发首句 **`1–2` 下** = **`2–3` 下**（若不阻塞直接输入并自动收起或先聊再看则首响前仍为 **`1–2` 下**）；
    - **账号无 DeepSeek 型号走 §4 自动回落**：**`0` 下额外切换点击**（系统自动切到第一家可用工具）。
  - **体验红线**：任何正常路径（非故障重试场景）下，从进首页到发出第一句收到第一条回复，普通免提权场景若需要 **超过 `3` 次鼠标点击**（含登录前确认行与 UAC「是」的空白管理员安装场景若超过 `4` 次点击），直接判 `M1-24b` 首启体验不通过。

---

## §10 需补齐的契约对齐点（交由 `M1-02` / `M1-24b` 与界面线程衔接）

本设计核对了现有 `xingmang/core/` 与主进程基线，发现以下 **5 项精确对齐点** 须在后续代码 PR 中补齐（本文档只登记清单，不修改契约源代码）：

1. **`getDefaultProvider` 老客户四级顺序与新客户二级可安装回落（§4）**：现 [chat-contract.ts](../../xingmang/core/chat-contract.ts#L202-L216) 约定了新客 `dsh` 为 `not-configured` 时只从当前可见 `ready` 列表选第一家；需在 `M1-24b` / `M1-01` 后续补齐两条契约：① 老客户严格按「选过 → 最近用过 → 本机已装好且可用 → 以上全无才按新客走 `dsh`」四级解析，前三级 `0` 自动下载且仅客户主动点击才能更换默认；② 新客户若 `ready` 列表为空，按同首页排序二级回落到第一家账号支持且可安装的 `not-installed` 首页推荐工具（跳过 `unavailable` / `unsupported-on-platform`），避免全新客户无默认可用项。
2. **首启安装状态与待发托管接口（§2 / §3）**：在 `xingmang/core/` 补齐或接通 `FirstRunInstallState` 与 `FirstRunPendingSendState` 订阅通道，提供 `retryDefaultToolInstall` 与 `withdrawPendingSend` 等最小方法（全部绑定 `sessionRevision`）。
3. **移除发前客户端余额拦截（§5）**：确保 `M1-02` 真实适配器对 `chat.sendMessage` 不再提前用本地余额拦截 `$0` 用户，统一交给站点返回错误后再映射 `INSUFFICIENT_BALANCE` + `topup` 并保持原草稿与附件。
4. **成果直达的不透明编号打开接口（§6）**：主进程提供按 `conversationId` + `fileRefId` / `objectId` 验证并执行「打开文件 / 打开所在文件夹」的通道（仅接收不透明编号、不接受路径、遵守 I8 与可执行脚本降级提示，并对接 `M1-23` 变更文件列表）。
5. **一次性升级迁址提示持久化记录（§7）**：在受 I8 保护的应用配置或升级记录存储中增加一次性已读字段与跳转查询快照（包含可查看的原目录展示位置、旧库只读入口与同站 `0.2.28` 回退入口）。

---

## §11 `M1-24b` 验收用例矩阵（打包隔离态实测，不接生产站点发真扣费包）

| 用例编号 | 覆盖场景 | 验证要点与通过标准 |
| --- | --- | --- |
| `FR-00` | Windows §0 冷启动回归门禁 | 全新空 `userData` + `auto` 线路 + 系统缩放 >100% 与 `0.2.27 → 1.0` 写 `settings.json` 场景，实测 `spawn → page.loaded ≤ 3,000 ms`，主线程无 15s 冻结，无虚假 `relay.route.unreachable`。 |
| `FR-01` | 登录成功即解锁输入 + 零安装阻塞 | 模拟首装与耗时安装的运行环境/默认工具桩，验证登录完成 `≤ 500 ms` 内输入框可打字、粘贴、选本地文件；后台仅给默认工具入队，其余 4 家与外部桌面端安装触发次数 **`= 0`**；外部 `~/.codex` / `~/.claude` 改写 **`= 0`**。 |
| `FR-02` | 未装好点发送 + 修改 + 撤回 + 自动续发 | 安装中点击发送：原话保留且可「修改」；在「修改中 (`editing`)」瞬间让安装完成：`POST = 0`（不抢发）；确认修改后自动唯一发送 `POST = 1`；另测「撤回」退回输入框后安装完成 `POST = 0`。 |
| `FR-03` | 安装失败不发 + 重试闭环 | 安装中途失败后，待发状态进入 `paused-on-install-failed`，生成 `POST = 0`，原话仍在且展示白话原因与「再试一次」；点「再试一次」安装成功后可顺利恢复。 |
| `FR-04` | 新客户默认无 `dsh` 自动回落与收费来源锁定 | 构造全新无装机账号仅开通 Codex 分组且未填自有 DeepSeek 密钥：分别测“本机已装 Codex”与“全机空白未装任何 CLI”两种情况，验证自动切 Codex 并展示原因横条，`dsh` 仍在列表，且 `billingSourceKind` 维持 `xingmang-account` 不变。 |
| `FR-04a` | 老客户默认顺序 ①：自己选过默认工具 | 老客户曾显式选择过 Codex（或 Claude）作为默认工具，升级后账号虽支持 `dsh`，仍保持所选默认，**`dsh` 及其他工具自动下载次数 `= 0`**，不会擅自换默认。 |
| `FR-04b` | 老客户默认顺序 ②：没选过但有最近用过的工具 | 老客户从未显式设置过默认工具，但本地留有最近使用记录（如 Codex 或 Claude Code），即使本机无 `dsh` 且账号支持 `dsh`，首启后默认仍为最近用过的工具，**自动下载次数 `= 0`**，仅客户主动点选才可更换默认。 |
| `FR-04c` | 老客户默认顺序 ③：选过与用过均无记录但已有装好可用工具 | 老客户无显式默认且无最近使用记录，但电脑已装好并可用 Claude Code 或 Codex（未装 `dsh`）：首启直接选用已装好且账号可用的工具，**`dsh` 与其他工具自动下载次数 `= 0`**，0 秒进首页即可聊。 |
| `FR-04d` | 老客户默认顺序 ④：上述三种全无才按新客走 DeepSeek | 老客户既无显式默认、无最近使用记录、本机也无任何已装可用工具：按新客户规则走 DeepSeek（`dsh`，若账号无 `dsh` 则按 §4.2 回落），并走 §2 单家静默准备。 |
| `FR-05` | 余额不足返错 → 充值 → 返回手动再发 | 模拟站点返回余额不足：带图/带技能原话保留且直达支付窗（无 preload），模拟支付完成关窗刷新后余额上涨、原话仍在且未自动重发（`POST = 0`）；直到客户手动点发送才发出 `POST = 1`。 |
| `FR-06` | 第一个结果展示与 I8 不透明编号打开 | 覆盖工作区改动文本文件、媒体成果图及 `.ps1/.bat` 脚本输出：验证卡片写明存放展示位置、用不透明编号 `fileRefId` 正常打开、脚本默认改高亮所在文件夹、工作区内注入 symlink 时被 I8 拒绝。 |
| `FR-07` | `0.2.19 → 1.0` 全链路升级（4 子场景） | 用 `0.2.19` 基线孤立样本跑通：① `xm` 原地升 `xm`；② `api` 升 `api` 与误升 `xm`（跨站不恢复登录、不删库、不提对方站）；③ 无 `dsh` 手动 Codex DeepSeek Key 保护不动（仅可选确认迁移）；④ 缺失 `last-run-version.json` 时经 `hasPriorRunRecord` 正常触发一次性升级迁址提示卡。 |
| `FR-08` | `0.2.27 → 1.0` 全链路升级 + 在途恢复 | 双站同站升级，预置 `ai-unsaved-images/`、`canvas-video-tasks/`、`chat-video-tasks/` 及手填 CLI 密钥：首启先走 `recovery-inbox/v1/` 接管续查，旧库字节 0 改写、手动密钥 0 改动、新增生成 `POST = 0`，一次性提示看过后重启出现 0 次，并复验可无损退回 `0.2.28`。 |
| `FR-09` | 四类失败与管理员 UAC 滞后确认回首页 | 逐一注入：① 断网；② 杀软 `EPERM` + 伪成功退出码 0 缺文件；③ 剩余 `< 1 GiB`（`installMinimumFreeBytes`）及 `ENOSPC`；④ Windows 管理员账户缺 Node.js 时登录瞬间不直接弹 UAC，先在界面展示一行白话原因（为何授权与不同意后果），点确认后再弹 UAC，再测 `1223` / `1602` 点「否」（区分 `740` 与网络错）。四种均立即回到首页，待发保留、`POST = 0`，且支持切换其他已就绪工具继续对话。 |
| `FR-10` | 切号/登出/跨站竞态与 I13 脱敏检查 | 在安装中、待发排队中、充值窗打开中突然执行 `A→B` 或 `A→B→A`：验证旧租约任务与待发全部作废（`0` 续发）；导出运行日志与诊断包，确认无用户输入、回复文本、本机路径名与凭据（I13）。 |
| `FR-11` | 本机日志指标打点、零上传与点击步数阈值检查 | 核对 §9 两项指标仅写进本机运行日志且新增网络上传请求 `= 0`（导出反馈照现有 I13 规矩脱敏）；实测桶 A/B/C/D 的 `t_home_ready - t0 ≤ 500 ms`，普通路径有效点击数 `≤ 3` 次（管理员缺 Node.js 先看说明再点授权含 UAC 放宽至 `≤ 4` 次，均不含登录）。 |
