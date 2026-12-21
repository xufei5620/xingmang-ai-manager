# 星芒 AI 1.0 评估、深度访谈与六路复核完整对话记录

> **会话日期**：2026-12-21（东八区时间）
> **收录范围**：本会话自首次评估请求起，历经 3 波源码审计、3 轮 12 题深度访谈及 6 路对抗复核直至规格书与纯文档 PR 提交确认的全部人机对话轮次（共 14 轮用户消息，已跳过系统内部隐藏指令、模型思维链与原始工具执行日志）。
> **隐私与合规说明**：面向公开仓库存档，已对本机用户名路径、本地绝对磁盘前缀、临时会话目录、截图内客户账号尾号及任何潜在凭据格式做了脱敏归一化处理；双方核心决策与业务沟通原意 100% 完整保留。

---

## 第 1 轮 · 用户（2026-12-21 14:20:04 +08:00）

/swarm 你只读github最新的pr和我们本地的改动，我现在打算把星芒AI管理工具核心能力和orca合并，然后去除之前的无限画布，引进一个新的无限画布合并在orca中，然后把orca二开成一个我们自己的商用产品，你评估一下，另外也检查一下本地的改动有没有存在什么问题，以及后面该这么继续融合打造一个全新的星芒AI

---

## 第 2 轮 · 用户（2026-12-21 14:21:27 +08:00）

蜂群多开一些检查的仔细点

### 助手回复（2026-12-21 14:22:48 +08:00）

已启动 **8 路并行只读审查蜂群**（外加 1 个防卡死监控），全员严格只读，不改动任何本地文件或仓库状态，分别从 4 条主线、8 个正交维度同步深挖：

**主线一：GitHub PR 方案与商用底座合规**
- **`pr-analyst`**：精读最新 PR `#2559`（原仓接入 Orca 和 Infinite Canvas 开发方案）、`#2556~#2558` Rust 路线及近期主干提交，对比 PR 方案与你新设想的差异与盲区。
- **`arch-verifier`**：核查 Orca 底座的开源许可证（能否闭源商用、合规红线）、核心架构，梳理星芒必须带走的核心护城河，对比“原仓接入 vs 独立二开 Orca”的长期账。

**主线二：本地全部改动盘点与逐行猎 Bug**
- **`local-auditor`**：全面排查本地 `03-ai-manager-orca`、`xm-orca`（`codex/orca-commercial`）、`03-ai-manager` 脏改动及周边目录的变更现状与整体隐患。
- **`code-bug-hunter`**：逐行审查本地实际代码 Diff，专抓异步竞态、内存/进程泄漏、切账号/切线路状态错位、Windows 路径与编码坑、半成品桩代码。

**主线三：安全红线与工程发版审计**
- **`security-auditor`**：逐条对照星芒 `AGENTS.md` 中的 I1–I15 安全不变量，深审命令注入、提权环境、API Key/凭据跨进程泄露、Electron 隔离、文件原子写与网络防重定向风险。
- **`build-ops-auditor`**：核对主仓、Orca、新画布三方技术栈与依赖冲突（Electron / React / Vite / `node-pty` / SQLite / Mihomo），评估双端打包体积、自动更新接管与后续同步 Orca 上游更新的治理方案。

**主线四：无限画布替换与商业化产品体验**
- **`canvas-evaluator`**：理清旧画布（`canvas-v2`）的剥离与可复用资产边界，深度审计新无限画布（`xingmang-canvas` / Infinite Canvas）的源码质量、安全边界与嵌入 Orca 的最佳形态。
- **`ux-product-analyst`**：站在星芒非技术付费客户视角，审查 Orca 开发者向界面带来的上手门槛冲突、两套产品功能撞车清单，以及去品牌化（去 Orca 痕迹）和中文化缺口。

等各路专家汇报完毕后，我会先做一轮交叉核验，再汇总给你一份完整的评估结论、本地改动问题清单和下一阶段融合路线图。你可以在右侧实时查看蜂群协作面板：

[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)

### 助手回复（2026-12-21 14:42:42 +08:00）

本次由 **8 路专项只读蜂群**（加 3 路子猎手，共 11 路并行）完成交叉核验，覆盖范围包括：GitHub 最新 PR（`#2559`、`#2556~#2558`、`#2531/#2534` 及 `origin/main` 最新 `v0.2.27`）、本地实装原型 `<TEMP_PROTOTYPE>/product`、工作树 `xm-orca`（分支 `codex/orca-commercial`）、`<WORKSPACE_ROOT>/03-ai-manager-orca`、`<WORKSPACE_ROOT>/xingmang-canvas` 以及主仓 `<MAIN_REPO>`。全过程严格只读，未修改任何文件。

---

## 一、核心结论与推荐方案（先给判断）

### 1. 方向判断：**商用二开「可行且值得做」，但绝不能按现在本地的拼装方式、也不能照搬 PR #2559 的仓中仓方案直接往下走**
- **为什么值得做**：
  - **运行时世代高度一致**：星芒最新版（`0.2.27`）、Orca（`v1.4.316`）与新无限画布（`basketikun/infinite-canvas` `v1.1.0`）全部同处 **Electron 45 + React 19 + Vite 7/8** 世代，且两个上游根目录协议都是 **MIT**（允许闭源商用二开）。
  - **新画布架构天生适合接管**：`infinite-canvas` 的 `packages/workbench` 已经抽象了 7 个可注入适配器（存储、模型、渠道、网络、插件等），不需要重写画布编辑器，就能把生图/生视频/文本和计费全部收口到星芒主进程。
  - **产品能力强互补**：Orca 补齐了星芒一直欠缺的多会话工作台、内置终端、Agent 编排和文件夹项目体验；星芒补齐了 Orca 在国内根本没有的「中文零门槛接入、双站双线路容灾、自动签发托管 Key、支付充值与实扣核账」。
- **为什么现在的做法必须马上叫停纠偏**：
  - **你现在看到的本地原型，本质是「三套独立软件硬粘在一起」**：外层是几乎没裁剪、没去品牌、也没关安全缺口的极客版 Orca，中间用坐标贴片硬贴星芒服务面板，右边用离线 `<iframe>` 塞了一个打着 **12 家竞品中转站返佣广告**、且无法出图、跨账号串数据的画布空壳。
  - **PR #2559（原仓塞两个 `git subtree`）与你的商用二开目标正面冲突**：Orca 是 **3.3 万+ 非测试文件、近 30 天日均 ~376 次提交、Node 24 + pnpm 12 + Bun 1.5 + TS 7 + 24 个原生子项目** 的巨无霸；星芒原仓是 **Node 22 + npm + TS 5.7 + 80+ 条根目录门禁**。把 Orca 硬塞进原仓做「仓中仓」或靠裸 `.patch` 文件追更（目前才做了一小半，11 个补丁就膨胀到 **400+ KB**，8/11 单独打不上），用不了两周就会被冲突彻底拖死。

### 2. 【推荐方案】：**独立商用二开 Monorepo（路线 B）+ 默认小白态/进阶开发者态**
- **原仓 `03-ai-manager`**：清理脏改动后同步到最新 `origin/main`（`v0.2.27`），作为现役 `0.2.x` 老客户的稳定维护线与平滑升级跳板，**不再往里面塞 Orca**；Rust 重写线（`#2556~#2558`）正式冻结归档。
- **新建独立私有商用仓（例如 `xingmang-workbench`）**：
  1. **以 Orca `v1.4.316` 为初始基线做「大减法 Fork」**（里程碑锁定，按季度选择性同步，**绝不日追上游、绝不靠 `.patch` 队列维护**）：一次性删净上游云端/遥测/催 Star/手机中继/专有 SDK/LGPL 依赖，压低安装包体积与攻击面。
  2. **把星芒核心能力抽成独立可审计包 `packages/xingmang-core`**：零 Orca 依赖，纯 `tsc` 编译，完整保留星芒最值钱的护城河（双站账号、双线路容灾、CLI 原子写入与回滚、支付/开票独立隔离窗、主进程 AI 凭据协调器、I1–I15 安全回归单测）。
  3. **星芒自有面板原生融入 Orca React 树（废除 `WebContentsView` 坐标贴片）**：登录、余额充值、工具一键安装、精简设置共享同一套 React 19 与星芒视觉风格（黑金深色 / 晨曦金浅色）。
  4. **彻底删掉旧无限画布（`canvas-v2/` 与 `xingmang-canvas`），把新画布（`infinite-canvas`）拆壳隔离嵌入**：只取 `packages/workbench` 核心画布编辑器，删掉外壳/竞品广告/第三方插件/本地服务，全部 AI 请求经独立隔离通道走星芒主进程计费。

---

## 二、GitHub 最新 PR 审读与盲区评估

### 1. 远端三条并行线现状（需立刻收口止损）
- **主干 `origin/main`（`79806382`，准 `v0.2.28`）**：本地主仓 `main`（`98688435`，`v0.2.22`）已落后 **1,007 个提交**。两个百文件旧体检 PR（`#2531`、`#2534`）的修复绝大部分已拆成 `#2532~#2554` 陆续合入 `origin/main`，已无合入价值。
  - *关键事实核正*：最新 `origin/main` 中，**Mihomo 网络加速（2026-10-30）、Gemini CLI（2026-10-14）、OpenCode（2026-12-06）均已正式下线**；新上线了 **Antigravity（`agy` + 桌面端汉化）、手机遥控 Codex（飞书/微信）、COS 余额门禁离线包、独立开票窗口、Codex 413 自动切直连**。因此全新商用产品**完全不必再背 Mihomo 加速内核**（直接省下 35–45 MB 体积与杀软误报）。
- **Rust 重写线（`codex/rust-native` + `#2556~#2558`）**：三个开放 Draft PR 都是未接主入口的纯逻辑孤岛，按计划暂停冻结即可。
- **融合方案 PR `#2559`（`docs/XINGMANG-ORCA-INFINITE-CANVAS.md`）**：云端无工作树环境下纯文档起草（76 行，未跑测试）。

### 2. PR #2559 做对了什么、错在哪、漏了什么？
- **做对的 3 点**：选定了 `stablyai/orca` + `basketikun/infinite-canvas` 组合；明确画布不碰明文 Key、走主进程代理计费；明确避开 Orca 原生 `codex-hot-swap`（防静默把已开聊天切源扣费）。
- **与你的目标正面冲突的 3 处设计**：
  1. **仓库主从倒置**：主张在原仓挂两个 `git subtree` 且不覆盖根目录，导致三套包管理器（npm / pnpm 12.18 / pnpm 12.6）、五代 TypeScript（5.7~7.0）、两套打包模型（星芒禁主进程打包 vs Orca 强制 `electron-vite` + `bun`）在同一仓库互相打架。
  2. **旧画布去留自相矛盾**：你要彻底去除旧画布，而 `#2559` 第 2 阶段仍要求复用旧 `canvas-v2/` 的时间轴与 MP4 导出，甚至继续跑旧 `test:canvas`。实测新画布 `v1.1.0` 确实**没有视频剪辑时间轴**——这需要你直接拍板「首版不要时间轴」还是「只把 `mediabunny` 合成器单独抠出来」，绝不能为了时间轴留着整棵 567 文件的旧 `canvas-v2/`。
  3. **轻挂接幻觉**：以为留几个薄挂接点就能白标商用。实测 Orca 源码中品牌字样散落 **5,177 个文件 / 20,328 处**，内置 `zh.json` 含 **2,143 处明文 `Orca`/`Stably`**（`星芒` 为 0 处）、94 个上游外联端点，深度商用白标必然需要大刀阔斧裁剪。
- **PR #2559 遗漏的 5 大硬伤**：
  1. **没算 `WebContentsView` Z-order 遮挡账**：Electron 的原生 `WebContentsView` 永远盖在宿主页面 DOM 最上层，Orca 的命令面板、设置弹窗、右键菜单、悬浮面板全会被画布死死挡住。
  2. **漏截断新画布出网口**：`#2559` 只点名拦截 3 个图像/视频方法，漏了 `generateText`、`generateAudio`、`fetchText`、`tasks.*` 及 `@ai-sdk/*` 直连路径。
  3. **完全忽略 Orca 底座自身的安全欠账**：Orca 自身存在 `shell: true`、读 `COMSPEC`、900+ 无发送方校验 IPC、主窗口缺 `script-src` CSP、管理员提权重启等严重破坏星芒 I1–I15 安全底线的漏洞。
  4. **法务依赖雷零排查**：漏掉了 Orca 生产包里的 **Anthropic 专有闭源 SDK** 和 **LGPL-3.0 依赖**。
  5. **业务偏科严重**：全文几乎只围绕 Codex 展开，对星芒现役付费资产里的 Claude Code、Grok、Antigravity、Claude Desktop、WorkBuddy、老站 `api.solov.cc` 及 `v0.2.27` 老客户平滑升级迁移（`safeStorage` 凭据继承）未给落地方案。

---

## 三、本地全部改动深度体检报告（按严重级别排雷）

> ⚠️ **最紧迫的现场警告（先防丢代码）**：审计期间发现你的两处核心融合改动——`<USER_HOME>/.codex/visualizations/<SESSION_DIR>/xm-orca`（20 个改动 + 123 个新文件）和真正跑起来的实装目录 `<TEMP_PROTOTYPE>/product`（106 个改动 + 25 个新目录/文件）——**目前全都是 0 次 Git 提交的未保存状态，且 `<TEMP_ROOT>/` 是临时目录**，同时在 `14:20–14:27` 期间本机仍有另一个活跃会话在持续往里写文件（已导致 `product` 与 `xm-orca/patches/` 出现 5 个文件版本漂移、构建产物时间戳错位）。**建议立刻把现有进展提交到独立备份分支，避免手误或清盘血本无归。**

### 🔴 P0 级（阻断商用 / 必现崩溃 / 商业事故 / 安全红线）

1. **【P0·商业事故】新画布把 12 家竞品 API 中转站广告与返佣链接打进了星芒包里，且当前画布完全无法出图**
   - **底层原因**：[package-infinite-canvas.mjs](<LOCAL_PATH>/xingmang/package-infinite-canvas.mjs#L69-L75) 直接把上游 `sponsors/` 目录（占 **3.12 MB**）原样拷进构建产物；上游 [channel-sponsors.ts](<upstream-infinite-canvas>/packages/workbench/src/constant/channel-sponsors.ts#L10-L23) 硬编码了 88API（`?aff=zbs9`）、PackyCode（`?aff=34VV`）、无限星河、ModelGo、APIMart、卡拉等 **12 家直接竞品及作者返佣链接**。与此同时，[InfiniteCanvasPage.tsx](<LOCAL_PATH>/xingmang/InfiniteCanvasPage.tsx#L46-L56) 用断网的 `<iframe>` 加载纯 Web 版画布，CSP 锁死了 `connect-src 'self'` 且没接星芒主进程。
   - **实际后果**：星芒付费客户点画布生成→弹窗报「暂时无法生成」→引导点「渠道」→满屏跳出 12 家竞品低价广告和推广注册链接，直接帮竞争对手导流。

2. **【P0·法务合规红线】Orca 生产包夹带 Anthropic 专有闭源 SDK 与 LGPL-3.0 强传染库**
   - **实证**（全量扫描 `<TEMP_PROTOTYPE>/product/node_modules` 1,096 个依赖）：
     - **`@anthropic-ai/claude-agent-sdk@0.3.346`**（打进了运行时 `resources/node_modules`）：**不是开源协议**，版权写明 `© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements...`。星芒作为第三方 API 中转商随闭源软件打包分发 Anthropic 专有 SDK 法律风险极高，**商用版必须剥离**（仅被 `claude-stream-json-connection.ts` 引用，可改走 CLI 子进程或星芒中转层）。
     - **`heic-to@1.6.7`**（捆绑 `libheif` + `libde265`）：协议为 **GNU LGPL-3.0**。仅在 `agent-image-convert.worker.ts:83` 一处懒加载，**建议直接删除**，零成本清掉 LGPL 合规负担。

3. **【P0·换台电脑必崩】构建脚本把开发者本机绝对路径硬编码进了主进程包 `host.cjs`**
   - **证据**：[build.mjs](<upstream-orca>/build.mjs#L46) 在编译期注入了本机绝对路径，实地核验实装产物 [host.cjs](<LOCAL_PATH>/xingmang/host.cjs#L94316) 里明文写死 `<USER_HOME>\.codex\visualizations\...\xm-orca`；初始化时 [runtime.ts](<upstream-orca>/host/tools/runtime.ts#L47-L60) 同步去读该路径下的 `package.json` 和资源目录。
   - **实际后果**：离开你这台电脑（或清理 worktree）一启动就抛 `ENOENT`，[surface.ts](<upstream-orca>/host/surface.ts#L255-L258) 吞掉报错并把登录门禁永久锁死。

4. **【P0·发版劫持与撞库】打包配置、正式态数据目录和原生菜单更新器全部指向上游原版 Orca**
   - **证据**：实装目录的 [package.json](<LOCAL_PATH>/product/package.json) 和 [electron-builder.config.cjs](<LOCAL_PATH>/config/electron-builder.config.cjs) 对上游 **0 改动**——`appId` 还是 `com.stablyai.orca`，更新源还是 `github.com/stablyai/orca`，Windows 发布者校验还是 `SignPath Foundation / Lovecast Inc.`，macOS Team ID 还是 Orca 的 `6CX3WHS9HZ`。
   - [configure-process.ts](<LOCAL_PATH>/startup/configure-process.ts#L228) 只改了开发态目录，**正式打包版依然写进原版 Orca 的 `userData`**（与装过原版 Orca 的客户撞库）。
   - 顶部原生菜单 [register-app-menu.ts](<LOCAL_PATH>/menu/register-app-menu.ts#L82-L129)、macOS 托盘与手动更新 IPC `updater:check` 未切除，客户一点「检查更新」就会下载原版 Orca 把星芒覆盖掉。

5. **【P0·安全底线坍塌】Orca 底座存在多处与星芒 I1–I15 正面冲突的高危漏洞**
   - **提权命令注入链（击穿 I1/I2/I14）**：Orca 存在 `app:restartAsAdministrator`（[app.ts](<upstream-orca>/src/main/ipc/app.ts#L303-L310)）可重启为 Windows 管理员，但同期 [precheck-runner.ts](<upstream-orca>/src/main/automations/dispatch/precheck-runner.ts#L163-L169) 直接用了 `shell: true` + 全量 `process.env`，[windows-system-binary.ts](<upstream-orca>/src/packages/process-host/src/windows-system-binary.ts#L44-L52) 直接读取环境变量 `COMSPEC`，PTY 和工作区 Hook 也透传完整未净化的 `process.env`（没剥离 `NODE_OPTIONS`/`GIT_ASKPASS`/`PSModulePath` 等 60+ 危险变量）。在 Windows 提权态下，这就是经典的管理员级 RCE 攻击链。
   - **主进程大门洞开（击穿 I4/I5/I8/I12）**：Orca `src/main/ipc/` 下 **939 处 `ipcMain.handle` 中仅 38 处验了调用方身份**（文件系统/PTY/Shell/账号/提权通道均为 0 校验）；主窗口 [index.html](<LOCAL_PATH>/renderer/index.html) 完全缺失 `script-src` 安全策略（CSP）；`fs:writeFile` 允许前端自报 `{ kind: 'user-file' }` 读写磁盘任意绝对路径并跟随 40 跳符号链接；`shell:openUrl` 对任意 `http/https` 外链直接放行。
   - **Electron 安全熔断（Fuses）正面撞车**：星芒强锁 `runAsNode: false` + 开启 ASAR 完整性防篡改，而 Orca 有 30+ 处依赖 `ELECTRON_RUN_AS_NODE=1` 拉后台进程，且 Windows 关了 ASAR 校验。同时 `out/xingmang/**` 没配进 `asarUnpack`，打包后 Rust 探测工具 `xm-msix-probe.exe` 会被封死在 `app.asar` 里根本跑不起来。

6. **【P0·画布安全与核心缺陷】新画布实装版跨账号串数据/刷新 404/导出失效；上游直接用有宿主 RCE 与 6 大生图协议必败**
   - **实装版问题**：画布 `<iframe>` 挂在默认 session 上，A 账号登出换 B 账号后**直接看到 A 的画布项目**；[infinite-canvas-protocol.ts](<LOCAL_PATH>/xingmang/infinite-canvas-protocol.ts#L39-L54) 只认 `/canvas` 首页且缺防路径穿越校验，进项目 `/canvas/:id` 后一刷新就 404；`sandbox` 漏了 `allow-downloads` 导致所有导出图片/画布按钮静默失效。
   - **上游隐患（绝对不能偷懒启它的 `packages/server` 或 `apps/web`）**：上游 [script.ts](<upstream-infinite-canvas>/packages/model-runtime/src/script.ts#L231-L235) 在服务端用 `new Function` 无沙箱执行调用脚本（Node 宿主 RCE）、第三方插件同源零沙箱加载、本地服务无鉴权 + 开放 SSRF 代理、API Key 明文落盘；且桌面端 6 个内置生图/视频协议（`openai`/`xai`/`grok2api`/`agnes`）只认 `blob:` 不认 `asset://`，导致本地参考图必报 400；Windows 下资产并发读写会直接触发 `EPERM/EBUSY` 文件锁崩溃。

7. **【P0·生命周期与门禁硬 Bug】融合层存在 3 处必现锁死**
   - **开发态门禁 100% 锁死**：[surface.ts](<upstream-orca>/host/surface.ts#L20-L27) 用写死的 `file://` URL 做全等校验，在 `electron-vite dev`（`http://localhost`）或 Windows 盘符大小写不一致时直接锁死全部星芒接口。
   - **安装期间登出永久卡死 + 重开窗口永久锁死**：[events.ts](<upstream-orca>/host/tools/events.ts#L54-L88) 把耗时下载塞进了会阻塞登出的 `accountWork` 锁；[runtime.ts](<upstream-orca>/host/tools/runtime.ts#L76-L77) 的进程单例锁 `active` 在 `drain()` 失败时永不释放，macOS 关窗重开或面板崩溃后只能强杀进程。
   - **本地快捷方式强绑 `<TEMP_ROOT>/` 且双 HOME 冲突**：[start-real.cjs](<LOCAL_PATH>/本机工作台/start-real.cjs#L4-L6) 与 [workbench.cjs](<LOCAL_PATH>/本机工作台/workbench.cjs#L4-L6) 写死了临时盘 Node 与产品路径，且对同一个用户目录指定了两套不同的 `HOME/USERPROFILE`。

---

### 🟠 P1 级（严重功能缺口 / 状态失步 / 体验断层 / 工程隐患）

1. **小白上手主链路严重割裂（强推上线必拉爆客服退款率）**
   - 欢迎页承诺「无需输入命令、一个账号聊天出图视频剪辑全通」，但登录后立刻撞上 **Orca 5 步极客向导**（让小白选 `Chat or Terminal`、**PowerShell 7 / Git Bash / WSL**、右键粘贴行为、`Add Repository / Create Worktree`）；星芒独立聊天被撤掉后，小白不先选 Git 仓库甚至找不到和 AI 对话的地方。
   - 登录框被阉割：**无「星芒账号 / 历史账号」切换、无找回密码、无记住密码、无双线路切换与测速**；订阅套餐、兑换码、邀请返利、一键环境自检、教程中心、脱敏客服日志打包全部缺失。
   - 去品牌化极不彻底：`zh.json` 仍有 **2,143 处 `Orca`/`Stably`**、**349 处工作树/Worktree 黑话**、**551 处英文残留**；菜单栏、帮助链接（`工作台文档（Orca）`）、图标选择器（`Watercolor Orca`）、欢迎页录屏全露着原版底裤。

2. **账号/线路/CLI 配置多处静默失步与双写冲突**
   - **批量自动配 Key 是死代码且被策略拒杀**：[connect/index.ts](<upstream-orca>/panel/connect/index.ts#L172-L202) 与宿主白名单 [policy.ts](<upstream-orca>/host/policy.ts#L35-L42) 策略 100% 冲突（单测用 mock 掩盖了），且登录/恢复后从未自动触发同步，导致切号后磁盘 CLI 仍拿着上一个账号的 Key。
   - **后台切线事件被丢弃**：`onRelayRouteChanged` 未列入 [contract.ts](<upstream-orca>/contract.ts#L19-L25) 白名单，后台换线后面板不感知；历史站 `api.solov.cc` 线路从未启动跟随。
   - **Orca 与星芒双写 `~/.codex` / `~/.claude` 风险**：Orca 每次开终端仍会触发 `scheduleCodexHookReconcile`，其 38 个账号 IPC 直接单文件覆写配置，绕过星芒原子写与安装队列（I9/I11），存在把星芒中转 Key 错发给官方端点的隐患。
   - **其他已核实高发体验 Bug**：
     - 窗口缩放 `<= 87%` 时整块星芒设置/充值面板因坐标计算不一致凭空消失（[guide.ts](<upstream-orca>/host/guide.ts#L48-L52)）；
     - 引导安装 Claude Desktop 后若遇扫描事件竞态，会静默跳过「连接星芒」步骤（[batch.ts](<upstream-orca>/panel/guide/batch.ts#L122-L159)）；
     - Antigravity CLI 仅装命令行且配置失败/换号后界面永久卡死无按钮可点（[cli/model.ts](<upstream-orca>/panel/cli/model.ts#L102-L112)）；
     - 首次装机若状态开关源短暂断网，默认 fail-closed 直接封死全部工具安装与启动（[status.ts](<upstream-orca>/host/tools/status.ts#L44-L53)）；
     - 余额栏单次网络超时直接把已显示余额抹空成 `—`、登出后 5 分钟定时器继续空轮询报错、电脑时钟慢于服务器 1 秒就会静默丢弃最新用量记录（[usage-ledger.ts](<upstream-orca>/host/usage-ledger.ts#L156)）。

3. **安装包体积与打包链失控风险**
   - 不裁剪直接打包时，仅编译产物 `out/` 就 **160 MB**（含画布全量 `shiki` 329 个语法高亮文件 13.5 MB + 3.1 MB 竞品图，以及三份同时运行的 React 19 运行时），再叠加上游 24 个原生子项目、54 MB 语音识别库 `transcribe-cpp`、55 MB `ripgrep`、77 MB `node-pty`、22 MB `agent-browser`，解压后逼近 **700–850 MB**，安装包可能飙到 **250–380 MB+**。
   - **macOS 签名坑**：Orca 依赖 Apple Developer ID（99 美元/年）公证和 15+ 嵌套 Helper App；若星芒短期继续走免费自签，必须裁掉 Orca 的 `Orca Computer Use.app` / `Orca Menu Bar.app` / `serve-sim` 等强公证 Helper，否则客户 Mac 上必被 Gatekeeper 拦死或更新丢权限。

4. **本地仓库卫生警报（非融合本身，但会拖垮协作）**
   - 主仓 `<MAIN_REPO>` 删除了 `workspaces` 声明的 `tooling/legacy-renderer/package.json` 且改脏了 `package-lock.json`，直接卡死了自动同步脚本，导致落后 `origin/main` 1,007 提交；周边还堆积了 ~40 个跨盘旧 worktree 与 13 个未跟踪杂项文件（已核查 `.ps1` 均无明文 API Key 泄露）。
   - `<WORKSPACE_ROOT>/xingmang-canvas` 当前切在已废弃的旧草稿分支 `phase4-unified-studio`（落后 `origin/main` 22 个提交，自带 6 个丢数据/假导出 P0 Bug），**千万不要误合并该分支**；如果决定退役旧画布，整个仓库直接归档即可。

---

### 🟡 P2 级（清理项与代码细节）
- 验证码倒计时 250ms 定时器归零后永不清除；WorkBuddy 提权跳过时文案错写成「Claude Desktop」；同账号登出重登保留旧充值锁态；跨午夜 00:00 查余额误报「账号刚刚切换」；上游新画布每分钟无限重试 7 个被墙的 `raw.githubusercontent.com` 提示词源，且 `previewUrls` 永不释放 Blob URL 导致大图切项目持续涨内存。

---

## 四、后面该怎么继续融合，打造全新的商用「星芒 AI」？

### 1. 架构蓝图（一句话讲清核心分工）
把三方各取所长、严守边界，不再做“贴片拼装”：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│               全新独立商用仓库：xingmang-workbench (Monorepo)            │
├─────────────────────────────────────────────────────────────────────────┤
│  [apps/desktop]  基于 Orca v1.4.316 锁定基线做「大减法 Fork」            │
│    ✅ 保留：多会话工作台、Native Chat、文件夹项目、终端 PTY、Diff/Git     │
│    ❌ 裁剪：cloud/、mobile/、star-nag、posthog、上游更新器、94个外联域名  │
│             @anthropic-ai/claude-agent-sdk(专有)、heic-to(LGPL)、        │
│             transcribe-cpp(54MB)、serve-sim、app:restartAsAdministrator  │
│    🔒 加固：主窗补齐严格 CSP、去 shell:true 与 COMSPEC、高危 IPC 验源     │
├─────────────────────────────┬───────────────────────┬───────────────────┤
│ [packages/xm-panel]         │ [packages/xm-canvas]  │ 独立无 Preload 窗  │
│ 原生融入 Orca React 树       │ 基于 infinite-canvas  │ (绝对隔离)        │
│ (彻底废除坐标贴片)           │ 只取 workbench 核     │ - 充值支付窗      │
│ · 星空登录/双站/找回/记住    │ ❌ 删外壳/竞品/插件/  │ - 自助开票窗      │
│ · 首页快速开始 + 工具一键装  │    new Function/服务端│ (仅放行白名单域)  │
│ · 余额充值/套餐/账单/客服    │ ✅ 独立窗口或带让位的 │                   │
│ · 默认小白态 + 开发者开关    │    WebContentsView +  │                   │
│                             │    按账号隔离分区     │                   │
├─────────────────────────────┴───────────┬───────────┴───────────────────┤
│           严格受信任 IPC（校验 sender + 手写中文入参校验，明文 Key 不出主进程）│
├─────────────────────────────────────────┴───────────────────────────────┤
│ [packages/xingmang-core]  零 Orca 依赖、纯 tsc 编译、完整 I1–I15 护航    │
│  1. 双站账号与商业闭环（xm.solov.cc + api.solov.cc、加密会话、查单）      │
│  2. 国内网络与双线路容灾（自动测速切线、413切直连、失效代理自动兜底）      │
│  3. CLI 与外部桌面端一键管（自动签Key、原子写回滚、SHA-512安装、COS票据） │
│  4. AI 凭据与生图/视频后端（chat-credential-coordinator、媒资隔离、实扣）  │
│  5. 星芒自有发版更新链（双站 R2 更新源 + Ed25519 验签 + Win 提权交接）    │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2. 产品体验怎么融合才不劝退普通付费客户？
核心策略：**「默认极简商用态 + 进阶开发者开关」**
- **默认面向 80% 普通客户（零门槛赚钱闭环）**：
  - **砍掉 Orca 5 步极客向导**，改为星芒「黄金 3 步」：① 登录（补齐双站切换、找回/记住密码、微信客服）→ ② 自动测速选最优线路 + 一键装好 Codex / Claude Code 并自动签发写入托管 Key → ③ 直接进入「首页」选「直接提问 / 选个文件夹干活 / 打开无限画布」。
  - **常驻左栏精简为 4 主项 + 底部固定区**：**首页**、**工作台**（默认文件夹优先 + 图形化对话，不逼小白建 Git/Worktree，右下角可切终端）、**无限画布**（彻底拆掉画布自有导航/创作对话/渠道设置，只留纯净画布+素材库，直接花星芒余额）、**工具**（统一管 Codex / Claude Code / Grok / Antigravity / Claude Desktop / WorkBuddy，彻底关掉 Orca 第二套安装与热切源）；底部固定 **余额与充值**、**教程与客服（含一键脱敏诊断）**、**精简设置**。
- **面向 20% 极客/程序员客户**：在设置里提供一键开启「**开发者工作台模式**」，开启后才释放 Git Worktree、多终端分屏、SSH/WSL、Automations、内置浏览器调试等 Orca 原生进阶能力。

### 3. 新无限画布融合的正确打法（同时守住安全、性能与体积）
- **形态推荐**：首版推荐 **独立隔离 `BrowserWindow`**（零 Z-order 遮挡风险，且支持双屏一边编程一边画图）；若坚持同窗单界面的「左侧导航 + 右侧画布」，则用独立 **`WebContentsView`** 并必须配套「Orca 全局弹窗/菜单/命令面板打开时主进程自动隐藏或让位」机制。**坚决淘汰当前的 `<iframe>` + 默认 session 方案**。
- **架构接法**：在 `packages/xm-canvas` 建一个轻量的星芒专用启动入口，直接注入 `infinite-canvas` 的 7 个 Adapter：
  - `ChannelAdapter`：只读映射星芒主进程当前账号的可用分组和模型（前端永远不存、不显、不填明文 Key）；
  - `ModelAdapter`：把生图、生视频（含重启续查）、画布文本助手全部通过独立 `canvas-preload` 转发到 `xingmang-core` 主进程（完整复用已打磨成熟的防扣费丢图、SSRF 校验、实扣核账、切号取消）；
  - `StorageAdapter`：按 `siteId + userId` 物理隔离落盘，切换账号立即销毁旧分区、取消在途任务，彻底根绝串号；
  - **瘦身与默认配置**：移除 `sponsors/`（-3.1 MB）、把 `shiki` 全量 300+ 语言包精简为按需加载（-11 MB）、删除被墙的 7 个 GitHub 定时拉取源、把缩略图开关默认改回 `true`（防大图爆内存）。

### 4. 分阶段落地路线图（建议总周期 6–8 周出可商用 Beta）

| 阶段 | 目标与里程碑 | 关键交付与必过验收门禁 |
|---|---|---|
| **第 0 阶段（第 1 周）**<br>建仓止损与合规排雷 | 把现有临时目录成果归档备份；建立独立私有 Monorepo；清空法务与安全底线雷 | 1. 备份当前 `xm-orca` / `product` 成果，修复原仓 `03-ai-manager` 脏状态；<br>2. 独立仓锁定 Orca `v1.4.316`，**物理移除** `@anthropic-ai/claude-agent-sdk`、`heic-to`、`cloud/`、`mobile/`、`star-nag`、`posthog`、94 个上游外联、`app:restartAsAdministrator`、`shell: true` 和 `COMSPEC` 读法；<br>3. 跑通独立 `appId`、独立 `userData`、主窗严格 CSP 与高危 IPC 验源。 |
| **第 1 阶段（第 2–3 周）**<br>抽离核心 + 原生壳层 | 抽离 `packages/xingmang-core` 并在 Orca 壳层原生接入星芒面板与发版链 | 1. 迁入双站账号、双线路、CLI 原子写与安装、COS 离线包、支付/开票独立窗，完整跑过 I1–I15 回归单测；<br>2. 废除 `WebContentsView` 面板贴片，用同一套 React 19 实现星空登录 + 黄金 3 步引导 + 工具/余额/设置；<br>3. 接管星芒自有更新器（Ed25519 双签名 + 双站 R2），**彻底切死 Orca 上游更新源**；<br>4. 解决 `runAsNode` 冲突（独立守护进程）与 `asarUnpack` 打包，Win/Mac 都能打出真安装包。 |
| **第 2 阶段（第 4–5 周）**<br>新画布真正通电上线 | 剥离旧画布，把拆壳净化后的新无限画布接通星芒主进程与账号额度 | 1. 用 7-Adapter 接通 `xingmang-core` 主进程生图/生视频/文本/素材隔离存储；<br>2. 物理清除 12 家竞品广告、第三方插件执行器、`new Function`、GitHub 死循环拉取、全量 `shiki`；<br>3. 落地按账号隔离 `session` partition、SPA 路由修复与导出下载权限，通过星芒画布边界门禁。 |
| **第 3 阶段（第 6–8 周）**<br>深度白标、体验收口与灰度 | 完成 100% 商用白标、老客户迁移与双平台真机回归 | 1. 自动化清理并校对 `zh.json` 2,143 处品牌词条与菜单/图标/文案，上 **CI 词条清零门禁**（断言 `Orca/Stably/onorca.dev/basketikun/sponsors` 0 残留，开源署名统一收进「关于 → 开源许可」）；<br>2. 打通老客户 `v0.2.27` 平滑迁移（账号登录态/已有 CLI 配置继承）与「默认小白态 / 开发者模式」开关；<br>3. 实测安装包体积达标（目标压缩包控制在 120–160 MB 内）后开启内测灰度。 |

---

## 五、开工前需要你拍板的 4 个业务决策

只要定下这 4 件事，就可以立刻按上述路线启动第 0 阶段实施：

1. **老客户升级形态**：全新星芒 AI 是作为 **现役客户端的直接大版本升级**（沿用现有 `com.xingmang.ai.manager` 和更新通道，让老客户自动升上来），还是作为 **全新独立产品线并行发行**（全新 `appId` 和更新目录，老管理工具继续维护一段）？
2. **视频剪辑时间轴取舍**：旧画布（`canvas-v2`）底部的多镜头剪辑时间轴与 MP4 成片导出，新无限画布里**没有**。首版是直接砍掉（只做节点式生图/生视频工作流），还是把旧画布里的 `mediabunny` 合成导出单独抠成一个轻量功能塞进新画布？
3. **画布窗口形态偏好**：为了规避原生子视图（`WebContentsView`）遮挡弹窗的工程复杂度，首版你是更倾向 **点击“无限画布”弹出独立窗口（最稳、支持双屏、零遮挡坑）**，还是必须 **嵌在主窗口右侧同屏展示（需多做一套弹窗联动让位机制）**？
4. **macOS 商用签名投入**：是否准备购置 **Apple Developer ID（99 美元/年）** 以开启正式公证？如果不买、继续走免费自签，第 0 阶段就需要把 Orca 里强依赖公证的 macOS 嵌套 Helper（如 Computer Use、菜单栏常驻 Helper）一并裁剪干净。

---

## 第 3 轮 · 用户（2026-12-21 14:47:26 +08:00）

1：现役客户端的直接大版本升级，而且0.2.27已经把两个站点分开了，两个站点是两个不通的安装包。2：新的无限画布里面没有视频功能吗？3：嵌在主窗口右侧同屏展示。  4：有这个打算

### 助手回复（2026-12-21 14:47:59 +08:00）

你的 4 个拍板非常清晰，而且你纠正了一个很关键的现状细节（**0.2.27 双站分包**）。结合你这 4 个决定，我专门补查了 `origin/main` 的分包机制和新画布的视频源码，先直接回答你关于视频的疑问，再把**定稿后的落地细节和必须避开的 3 个新坑**讲透：

---

### 一、先回答问题 2：新的无限画布有视频功能吗？

**有！而且节点式 AI 生视频功能很完整；它只是没有“剪映式多镜头时间轴剪辑器”。**

我核查了 [video.ts](<upstream-infinite-canvas>/packages/workbench/src/services/api/video.ts)、[builtin-media-tools.tsx](<upstream-infinite-canvas>/packages/workbench/src/components/canvas/nodes/builtin-media-tools.tsx) 和 [use-video-frame-capture.ts](<upstream-infinite-canvas>/packages/workbench/src/pages/canvas/hooks/use-video-frame-capture.ts)，精确清单如下：

| 能力类别 | 新画布 `infinite-canvas` (`v1.1.0`) | 说明 |
|---|---|---|
| **AI 生视频（文生/图生/首尾帧/多参考）** | ✅ **原生支持** | 支持参考图、参考视频、参考音频、分辨率、比例、时长、带音轨、去水印参数 |
| **异步视频任务查询与断点续查** | ✅ **原生支持** | 自带「获取任务状态」按钮，天然能接到星芒主进程成熟的 `ai-video-service.ts`（30 分钟轮询、重启自动取回成品、防扣费丢片） |
| **画布内播放 / 下载 / 存资产 / 上传替换** | ✅ **原生支持** | 视频节点可直接播放、下载单个视频、加入素材库 |
| **视频截帧连拍（首帧 / 尾帧 / 当前帧）** | ✅ **原生支持** | 右键视频节点一键「截取尾帧」直接生成图片节点，连到下一个视频节点做连续分镜 |
| **AI 生音频节点** | ✅ **原生支持** | 可按星芒中转实际开放的模型白名单决定是否开启 |
| **底部多轨时间轴剪辑 & 拼接导出成片** | ❌ **没有** | 这是旧 `canvas-v2` 后来新增的「把多段视频裁剪入出点、加字幕/转场/配乐，合成为一整条 MP4」功能 |

**结论**：对于绝大多数客户「生图 → 首尾帧/参考图生视频 → 截尾帧续生下一镜 → 单个下载」的创作闭环，**新画布原生就完全够用，可以放心彻底甩掉旧画布（`canvas-v2/` + `xingmang-canvas`）**。后续如果客户真有强烈呼声需要「一键把多个分镜拼成一个完整 MP4」，二期再单独把 `mediabunny` 合成器做成一个轻量扩展挂进新画布即可，绝不背着整套 567 文件的旧画布。

---

### 二、结合你另外 3 个拍板，落地方案的关键调整与必避坑

#### 1. 拍板「直接大版本升级现役客户端 + 延续双站分包」
首先更正上一份报告的一处旧口径：核查 [package-site.ts](electron/package-site.ts#L4-L19) 和 [electron-builder.config.cjs](electron-builder.config.cjs#L20-L24) 后确认，0.2.27 已经严格定下「两套包各自只认自己的站点、互不关联、互不提对方」。因此**不需要加“切换站点”入口**，`xm-orca` 按打包标记锁单站点是完全正确的。

但因为要从 `0.2.27` **直接覆盖大版本升级**，有 **4 个必须提前设计死的工程要点**：
- **【大坑 1】Windows 安装方式必须沿用星芒 `perMachine`，绝不能用 Orca 的 `perUser`**：
  - 现役星芒是管理员级装进 `Program Files`（支持自选目录 + SDDL 安全锁），而原版 Orca 是一键装进当前用户的 `%LocalAppData%`。如果直接套 Orca 安装器，老客户升级完电脑里会同时出现**两个星芒软件**、快捷方式和自启互相打架。
  - **做法**：新商用仓的 Windows NSIS 配置直接继承星芒的 `perMachine: true` + `build/installer.nsh`（SDDL 锁目录 + 防误删安装清单），同时沿用 `appId: 'com.xingmang.ai.manager'` 和同一 `userData` 目录。
- **【大坑 2】双站打包标记必须贯穿全链路**：
  - 保留 `XINGMANG_PACKAGE_SITE=api` 双矩阵出包：星芒站包走 `/xingmang-manager/`、历史站包走 `/xingmang-manager-api/`，各自带星芒的 Ed25519 分站签名（`xingmangSignature` / `xingmangSiteSignature`）。
  - 同时顺手修掉本地原型的 Bug：把 `packageSite` 正确注入渲染层，避免历史站包里错显示星芒站客服二维码，并给星芒站登录框补回「找回密码」和「记住密码」。
- **【大坑 3】老客户资产零损失平滑继承**：
  - 沿用 `appId` 和 `userData` 后，老客户的登录态（`safeStorage` 加密会话）、已安装的 CLI 和本地配置文件都能无缝继承。
  - 老客户此前用旧 `canvas-v2` 存下的图片/视频作品，**升级绝对不能删**——只需在画布或设置里留一个「打开旧版画布本地文件目录」的只读快捷入口（方便老客户取回老素材），而旧画布代码本身彻底移除。
- **【大坑 4】不用带 40 MB Mihomo 内核**：
  - 既然 0.2.27 已经下线了网络加速，新大版本不再打入 Mihomo 二进制；如果担心极少数很久没升级的老客户电脑残留旧系统代理，只在主进程保留几十行轻量清理检查即可（几乎零体积）。

#### 2. 拍板「新无限画布嵌在主窗口右侧同屏展示」
既然坚持单窗同屏的高级体验，就必须彻底告别目前本地原型里「`<iframe>` + 默认 session」的危险做法，采用**「隔离 `WebContentsView` + 弹层无缝让位」**方案：
- **底层隔离（守住 I15、防串号、防拖垮终端）**：
  - 画布运行在独立的 `WebContentsView`（独立 Chromium 渲染进程，画布渲染大图卡顿也不会冻死左侧终端/聊天），挂在按账号隔离的 `session.fromPartition('persist:xm-canvas-' + accountHash)` 下，走 `xingmang-canvas://` 自定义协议 + 响应头强制 CSP + 独立极简 `canvas-preload.cjs`；
  - 切回「工作台 / 工具」时只隐藏 `WebContentsView` 不销毁，来回切换毫秒级保留画布视角和选中状态；一旦**退出登录**，主进程立刻取消在途任务并销毁该视图。
- **彻底根治 Z-order 遮挡（解决原生子视图盖住弹窗的顽疾）**：
  - **原理**：在 Electron 里，原生 `WebContentsView` 永远浮在宿主网页最上面。一旦用户在画布页打开 Orca 的命令面板（`Ctrl+K`）、设置弹窗、账号菜单、右键菜单，弹窗会被画布遮住一半。
  - **解法（零闪烁静图让位）**：在主壳里维护一个极简的全局弹层计数器（只要任何顶层弹窗/菜单打开，计数 `> 0`）。计数从 `0` 变 `1` 时，主进程用 `capturePage()` 顺手截一帧画布当前画面盖在原位当背景、立刻隐藏 `WebContentsView`；所有弹窗关闭（计数归 `0`）瞬间重新显示 `WebContentsView`。客户肉眼看到的只是正常的「弹窗浮在画布上面」，完全无闪烁、无遮挡，也不会丢失画布里的任何编辑态。
- **根治缩放位移 Bug**：废弃当前 `guide.ts` 里手写像素硬钳制导致缩放 `<=87%` 面板消失的脆弱计算，改由宿主统一传相对窗口内容区的百分比/精确 DIP 矩形，经主进程 `getContentBounds()` 边界钳制。

#### 3. 拍板「打算买 Apple Developer ID（开启 macOS 公证）」
这是商业化最值的一笔投入（99 美元/年），带来的工程红利非常直接：
- **彻底解决 Mac 客户信任与更新痛点**：开启 Developer ID 签名 + Hardened Runtime + Apple Notarization 后，老客户从 0.2.27 升级上来双击即开，不再被苹果系统拦报“已损坏”，自动更新也不会丢文件夹/辅助功能授权；
- **可以放心地保留 Orca 优秀的 macOS 原生终端宿主机**，只需把用不到且增加审核复杂度的 `Orca Computer Use.app` 和 `serve-sim` 裁掉即可；
- **顺带给 Windows 端的一个小建议**：未来发商用大版本时，也可以考虑顺手配微软官方的 **Azure Trusted Signing**（约 10 美元/月，无需买几千块的传统硬件 EV 证书），能直接消除 Windows 蓝屏 SmartScreen 拦截；在开通前，先完美沿用你们 0.2.27 现成的 **Ed25519 分站双签名 + PowerShell 提权更新交接**，过渡零成本。

---

### 三、现在立刻可以按顺序做的动作

鉴于所有架构决策已经 100% 拍板清晰，建议接下来按这个节奏推进（每一步都稳、不返工）：

1. **第一步（立刻止损，今天就能做）**：
   - 把 `xm-orca` 和 `<TEMP_PROTOTYPE>/product` 里那批 **0 commit 的探索成果**先提交/备份留档，停止继续往 `<TEMP_ROOT>/` 临时目录和 11 个层叠 `.patch` 上叠代码；
   - 修复原仓 `<MAIN_REPO>` 被删的 `tooling/legacy-renderer/package.json` 脏改动并同步到 `origin/main`（`0.2.27`），确保老版本维护线随时能应急发热修。
2. **第二步（第 1 周：搭建新商用仓与安全/法务排雷）**：
   - 建立独立私有商用仓（如 `xingmang-workbench`），锁定 Orca `v1.4.316` 基线，按清单完成「大减法裁剪」（拔掉 Anthropic 专有 SDK、`heic-to`、`cloud/`、`mobile/`、`star-nag`、`posthog`、94 个上游外联、上游更新器、`app:restartAsAdministrator`、`shell: true` 与 `COMSPEC`），补齐主窗 CSP 和高危 IPC 验源。
3. **第三步（第 2–3 周：迁入 `@xingmang/core` + 原生星芒界面 + 双站更新包）**：
   - 抽离零 Orca 依赖的 `@xingmang/core` 并跑通 I1–I15 回归；原生实现登录（按 `packageSite` 锁单站 + 补找回/记住密码）、黄金 3 步引导、工具管理、余额充值和默认小白态/开发者开关；接入 `perMachine` 安装器与双站 R2 更新链。
4. **第四步（第 4–6 周：新画布通电 + 全量白标门禁 + 升级实测）**：
   - 拆壳净化 `infinite-canvas`（去竞品广告/去插件执行/去 `new Function`/瘦身 `shiki`），用 7-Adapter 接通主进程生图/生视频/文本与按账号隔离存储，落地右侧同屏 `WebContentsView` + 静图让位；
   - 上 CI 白标清零门禁与合规清单门禁，用真实 `0.2.27` 机器做双站（星芒站/历史站）Win+Mac 覆盖升级真机验收。

如果你准备好了，下一步需要我帮你**出一份可直接交给开发/AI 逐阶段执行的《第 0 阶段建仓、裁剪与安全排雷详细实施清单》**，还是先帮你**把本地几个仓库的备份和 `03-ai-manager` 脏状态安全整理干净**？

---

## 第 4 轮 · 用户（2026-12-21 14:50:12 +08:00）

另外就是关于你说的默认极简商用态 + 进阶开发者开关这个事情，我之所以把星芒融入orca里面，就是为了让用户用上orca的进阶功能。这个取舍有没有更优的选择？

### 助手回复（2026-12-21 14:50:13 +08:00）

你抓得非常准——我收回之前“藏进开发者开关”的建议，你说得对：**既然下决心把星芒融进 Orca，就是为了借 Orca 把产品天花板拉高，让客户真正用上并行工作台、终端、自动化、内嵌浏览器、多 Agent 协作这些核心进阶能力。**

如果做成一个默认关闭的「开发者模式开关」，反而会带来两个反效果：
1. **核心卖点被自己藏没了**：大多数用户不会去翻设置开关，升级完只觉得包变大了、界面变陌生了，却感受不到工作台的威力；
2. **平白多维护两套界面与客服口径**：排查问题还得先问客户“你开没开开发者模式”。

### 【推荐更优方案】：**不做模式阉割，改为「入口零阻断 + 场景自适应 + 中文人话包装」**

这套思路的底层逻辑很简单——把界面里的复杂度切成两类：
- **坏的复杂度（前置拦路虎）**：还没干活就被 5 步向导逼着选 PowerShell/WSL、被强迫先建 Git 仓库、被满屏英文黑话劝退、要自己配 Key 和线路 → **彻底消灭**；
- **好的复杂度（Orca 核心生产力武器）**：多任务并行、内置终端、改动对比、内嵌预览浏览器、自动化任务、多 Agent 编排、Skill/MCP → **100% 全部放开，让用户开箱就能用上**。

具体落地有 **4 个比“开关”高明得多的设计手法**：

---

#### 1. 保留全套 Orca 能力，但干掉“前置拦路虎”（首启 30 秒直接开工）
- **去掉 Orca 5 步极客向导**：登录后自动静默测速选最优线路、一键装好并配齐 CLI 密钥、**系统默认选好本机最优终端（Win 自动配妥、Mac 自动 zsh）**，绝不在第一次打开时弹窗问小白选 `PowerShell 7` 还是 `Git Bash/WSL`（想换的随时能去设置改）。
- **首页零门槛启动**：直接给几个明确动作——「直接对话」「打开文件夹干活」「打开无限画布」，**不再强迫必须先有 Git 仓库才能用工作台**。

#### 2. 上下文自适应（按“当前干什么活”自动亮出工具，不用开关一刀切）
- **打开普通文件夹**（写文案、整理资料、跑脚本、轻量工具）：工作台自动呈现最清爽的「多会话对话 + 终端一键切换 + 内置预览浏览器 + 自动任务 + 无限画布」，**不弹任何 Git 缺失警告或分支报错**。
- **打开 Git 代码项目**：Orca 全套硬核能力（多并行工作区 Worktree、可视化 Diff 审阅、分支管理、代码终端、Hook、多 Agent 编排）**自动全量就位、零阻挡**。
- **对话与终端不靠向导二选一**：默认进图形化对话，工作区右上角常驻一键切换 **「对话 / 终端 / 分屏」**，普通用户看得懂、老手一秒切进终端全屏敲命令。

#### 3. 把极客黑话翻译成“中文场景人话”，让小白也能用上进阶功能
普通客户并不是不需要 Orca 的强功能，而是被生硬术语吓住了。只要在白标中文化时**按“干什么用”重命名 + 加一行微引导**，小白反而会觉得星芒比别人好用十倍：

| Orca 原生极客术语 | 商业化中文包装 | 用户一秒秒懂的价值 |
|---|---|---|
| `Worktree / 工作树` | **并行工作区** | “同时开多个独立副本，让几个 AI 互不干扰一起干活” |
| `Automations / Tasks` | **自动任务 / 定时执行** | 给 2~3 个现成中文模板（如定时巡检/批量处理），点一下就能体验自动化 |
| `Diff / Review` | **改动对比与确认** | AI 改了哪几行一目了然，满意点接受、不满意一键还原 |
| `Built-in Browser` | **内置预览浏览器** | AI 写完网页/报告直接在右侧预览调试（充值/开票仍强制走独立安全窗） |
| `Skills / MCP / Plugins` | **扩展与技能中心** | 收编为单一入口，内置星芒精选开箱即用，同时兼容自定义添加 |

#### 4. 真正该“砍掉”的不是进阶功能，而是“打架的重复项与海外垃圾”
保持工作台清爽的正确方式，是**做精准去重、不做功能阉割**：

- **全量保留并大方展示（星芒新旗舰的真正卖点）**：
  - Orca 多会话并行、并行工作区（Worktree）、内置高性能终端、自由分屏；
  - 图形化对话 + 可视化改动对比（Diff）+ 内置预览浏览器；
  - 自动化/定时任务、多 Agent 协作编排、Skill/MCP 扩展；
  - 右侧同屏嵌入的新无限画布（生图/生视频/截帧连拍，直走星芒额度）。
- **彻底砍掉或收编（解决“三套软件硬拼”的杂乱感）**：
  - **砍上游海外/云端杂项**：`onorca.dev` 云账号、海外手机中继、Telegram 引导、催点 GitHub Star、上游更新器、PostHog 遥测、Anthropic 专有 SDK、`heic-to`；
  - **砍重复打架项**：关掉 Orca 第二套 CLI 安装器、关掉 Orca 私自改写 `~/.codex`/`~/.claude` 与 `codex-hot-swap` 静默切源、关掉本地估算与星芒账单打架的第二套用量统计、拆掉新画布自带的外壳/独立聊天/12 家竞品广告。
- **把 Orca 23 个碎裂设置页重组成 8 个清晰中文大类**（如：账号与余额 / 工具与模型 / 工作台与终端 / 并行区与 Git / 自动化与扩展 / 网络与线路 / 外观与快捷键 / 更新与关于）：所有高阶选项都还在对应分类底部的「进阶选项」折叠栏里——**零阉割、100% 可达，同时第一眼看着极度干净高级。**

---

### 一句话总结这套取舍
> **不要把用户硬分成“小白版 / 开发者版”两拨人，而是做一个「0 门槛起步、全能力开放、按场景自然展开」的统一工作台**——靠星芒兜底环境/账号/线路/中文包装让小白不迷路，靠 Orca 全量进阶能力让所有用户越用越爽、愿意持续续费。

如果你认可这个定位，接下来我们可以进入实质推进：你希望我先帮你**整理出一份完整的《新星芒商用工作台建仓与融合实施蓝图》（含裁剪清单、安全加固项、同屏画布协议与分阶段任务单）**，还是先着手**安全备份当前本地临时目录改动并清理 `03-ai-manager` 主仓脏状态**？

---

## 第 5 轮 · 用户（2026-12-21 14:53:20 +08:00）

你吃透orca的功能了吗？

---

## 第 6 轮 · 用户（2026-12-21 14:53:44 +08:00）

另外这个功能在新的无限画布能不能实现？

> *[用户附带上传图片 1 张，已省略本机临时文件路径]*

### 助手回复（2026-12-21 14:54:59 +08:00）

实话实说：**刚才还没真正吃透。** 前面 8 路审查主要把精力放在了架构、安全边界、法务合规和本地排雷上；你刚一追问，我立刻把 Orca `src/main` 全量目录拉出来一看，才发现里面有 **150+ 个主进程子系统**，藏着大量我们前面甚至没展开评估、差点被一刀切误伤的硬核能力——比如：
- **本地离线语音输入**（`speech` / `dictation`）、**AI 知识库与长期记忆**（`ai-vault` / `memory` / `notebook` / `artifacts`）
- **飞书/Telegram/iMessage 机器人**（`bots` / `lark`）、**行内代码 Diff 评论直接喂 AI 修改**（`diff-comments`）
- **Computer Use 屏幕操作**、**内置 iOS/Android 模拟器面板**、**临时沙箱虚拟机**（`ephemeral-vm`）、**跨会话续接**、**30+ 国产与海外 Agent 矩阵**、**声明式 UI 插件体系**等。

不能靠印象纸上谈兵。我已立刻派出 **6 路全量只读深挖蜂群** 同步把两件事查透：
1. **5 路《Orca v1.4.316 全功能深度解构》**：按「AI 智能体与 Native Chat / 工作区终端与远程沙箱 / 内置浏览器语音知识库等超能力 / 自动化飞书遥控与插件生态 / 官网全功能地图与云依赖总账」5 个维度 100% 覆盖全部目录，搞清每个功能到底有多强、哪些纯本地满血可用、哪些强绑官方云、哪些是绝不能误砍的王牌卖点。
2. **第 6 路《新画布电商“参考图 + 产品图 → 商品宣传图”核查》**：针对你发的电商客户反馈截图，直接核查 `infinite-canvas` 源码里的多参考图连线、`@引用`、批量套图、蒙版局部改图、换角度/放大/提示词库能力，以及和星芒现役图像模型的匹配度。

等这 6 路全部扒透汇总回来，我一次性给你一份真正**把 Orca 吃透的全功能留删图谱** + **电商参考图生成宣传图的可行性与落地设计**。

[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)

---

## 第 7 轮 · 用户（2026-12-21 14:56:09 +08:00）

我记得你还有一个超大型项目的命令，并且会跟我沟通了解我的需求，或者是不是可以你先启动蜂群去详细了解我们原来的星芒AI管理工具，以及orca，还有无限画布。每个项目都需要派足够的蜂群先吃透吃细。然后再开那个超大型项目的命令，我们来看看取舍

### 助手回复（2026-12-21 14:57:07 +08:00）

完全赞同你的节奏——**先把三个项目彻底吃透吃细，再开访谈做取舍，绝不靠印象瞎拍板！**

你记着的那几个斜杠命令正好可以接力配合用：
- **`/grill-me`**（交互式深度访谈）：专门用来跟你一问一答把所有模糊需求、功能留删、优先级和产品取舍彻底盘透对齐——**最适合接在这一轮全量摸底之后用**；
- **`/teamwork`** / **`/boost`**（超大型复杂项目协同 / 深度战略规划与严谨验证）：等我们通过 `/grill-me` 拍板定案后，用来落地拆解和推进整套大型融合工程。

为了做到三个项目同等厚度、无死角吃透，我已把蜂群扩编到 **11 路全功能深度考古专家**（全员严格只读，不改动任何文件），三大底座全面铺开：

1. **项目 A：原星芒 AI 管理工具（最新 `origin/main` `0.2.27`）— 3 路**
   - `xm-commercial-ops`：双站分包、账号/充值/套餐/开票/返利/教程/客服诊断、双源更新器与老用户迁移全细节
   - `xm-tools-ecosystem`：在管全部 CLI 与桌面端、双线路容灾/413切直连/代理兜底、备份恢复、Skill/MCP 精选、现有飞书/微信手机遥控
   - `xm-creative-ux`：现役聊天/生图/生视频/本地放大/作品库、主进程防扣费丢图与实扣核账资产、旧画布特色模板盘点、UI v4 体验精华
2. **项目 B：Orca 底座（`v1.4.316`）— 5 路**
   - `orca-core-agents`：30+ Agent 矩阵、Native Chat 底层协议（去专有 SDK 后能否照跑）、多 Agent 编排、跨会话续接、`cmd-j`
   - `orca-workspace-dev`：Worktree/文件夹模式、常驻终端守护进程、行内 Diff 评论喂 AI、Dashboard 总控、SSH/WSL/临时沙箱 VM
   - `orca-ai-superpowers`：内置浏览器 AI 玩法、Computer Use、内置模拟器、离线语音输入、AI 知识库/长期记忆/笔记/Artifacts、注意力中心与桌宠
   - `orca-auto-connect`：自动化引擎、本地飞书/Telegram/iMessage 机器人、手机 App 通信机制、插件/Skill/MCP 生态、研发平台集成
   - `orca-platform-arch`：官网全量文档功能总地图、`cloud/` 云依赖总账、多 Profile/防休眠/防卡死底座能力
3. **项目 C：新无限画布（`infinite-canvas` `v1.1.0`）— 3 路**
   - `canvas-ecom-checker`：专查你截图里的电商需求（参考图 + 自有产品图 → 生成商品宣传图）的真实代码支持度与小白化落地方式
   - `ic-workbench-deep`：画布引擎、全节点与全部编辑工具（蒙版/换角度/拆分/放大/批量套图/截帧）、画布内置 AI Agent 助手、素材库与提示词库
   - `ic-plugins-runtime`：全部官方插件（3D 导演分镜台等）、外部 Agent/Codex 联动画布的 MCP 机制、Plugin SDK 二开能力与模型参数映射

等这 **11 路专家**全部回报完毕，我会整理出一份干净清晰的**《三大项目全功能全景档案 + 电商宣传图专项结论》**交给你；看完之后你随时可以用 `/grill-me` 开启逐项取舍访谈！

[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)

---

## 第 8 轮 · 用户（2026-12-21 14:59:39 +08:00）

是不是开的太少了，每个应用开10路

### 助手回复（2026-12-21 15:01:22 +08:00）

已按你的要求全面扩容到 **30 路全功能深度考古蜂群——三个应用各整整 10 路**（全员严格只读，互相不撞车，把每一块代码、交互、隐藏玩法和数据结构彻底吃透）：

### 30 路满编考古编队一览

- **📦 星芒 AI 管理工具（`0.2.27`）— 10 路**
  1. `xm-commercial-ops`（商业闭环/计费/教程/更新）
  2. `xm-tools-ecosystem`（在管工具/扩展生态/遥控总览）
  3. `xm-creative-ux`（聊天/媒资/作品库/UI v4 体验精华）
  4. `xm-auth-sites-deep`（双站点后端协议与账号加密保险箱）
  5. `xm-network-routing`（国内双线路容灾/413切直连/代理兜底）
  6. `xm-cli-config-engine`（CLI 原子写回滚/SHA-512安装/官方账号隔离）
  7. `xm-desktop-cdp`（外部桌面端/COS 离线票据/CDP 实时汉化）
  8. `xm-security-platform`（Windows 提权/可信路径/I1-I15 与三平台基座）
  9. `xm-remote-sessions`（飞书微信手机遥控/对话归档恢复/诊断自愈）
  10. `xm-canvas-legacy-gold`（旧画布垂直场景/本地超分/实扣核账抢救清单）
- **🐳 Orca 底座（`v1.4.316`）— 10 路**
  1. `orca-core-agents`（30+ Agent 矩阵/多 Agent 编排/续接/`cmd-j`）
  2. `orca-workspace-dev`（Worktree/常驻终端守护进程/Dashboard 总控）
  3. `orca-ai-superpowers`（离线语音/知识库记忆/笔记/Artifacts/桌宠）
  4. `orca-auto-connect`（自动化引擎/飞书等 Bots/手机 App/插件与 MCP 生态）
  5. `orca-platform-arch`（官网全量功能总地图/`cloud/` 云依赖总账/防休眠看门狗）
  6. `orca-native-chat-deep`（原生聊天全交互：审批/回滚点/工具卡片/视觉块）
  7. `orca-diff-git-review`（行内 Diff 评论喂 AI 返工/PR 页/Git 闭环）
  8. `orca-browser-computer`（内置浏览器拾取元素/Computer Use/内置模拟器）
  9. `orca-remote-sandbox`（SSH 远程主机/WSL 无缝开发/临时沙箱 VM/端口预览）
  10. `orca-ux-chrome-deep`（UI 多栏骨架/命令面板/弹窗清单/精准融合切口）
- **🎨 新无限画布（`infinite-canvas` `v1.1.0`）— 10 路**
  1. `canvas-ecom-checker`（电商参考图+产品图生成宣传图专项 — **已出结论，见下**）
  2. `ic-workbench-deep`（全页面/画布交互/素材提示词总览）
  3. `ic-plugins-runtime`（全部官方插件/Plugin SDK/模型协议总览）
  4. `ic-canvas-engine`（自研 DOM/SVG 渲染引擎/连线依赖/性能与快捷键）
  5. `ic-node-tools-deep`（全节点与蒙版/多角度/九宫格/裁剪/批量抽卡深挖）
  6. `ic-agent-copilot`（画布内嵌 AI 副驾 Tool Call 与自动搭节点能力）
  7. `ic-assets-prompts`（素材库/提示词库/`.zip` 商业模板归档格式）
  8. `ic-adapter-host-api`（7 大运行时 Adapter 接口与星芒零侵入接管设计）
  9. `ic-director-3d-plugins`（3D 导演分镜台 `director-desk`/全景等视觉插件）
  10. `ic-mcp-cli-orca-bridge`（外部 Agent/MCP 操控画布与 Orca 终极联动玩法）

---

### 💡 抢先汇报：你截图里的电商需求（已核实完成）

> 客户反馈：「上传参考图和自己的产品，依据参考图生成自己产品的宣传图」

- **结论：完全能做，而且底子很好！**
  - **原生直接用（6.5 / 10 分）**：新画布原生就支持把多张图片（参考图 + 商品图）同时连线或 `@图片1` `@图片2` 喂给同一个生图节点，配合星芒主力模型 **`GPT-Image-2 / 2.5 / 2.6`** 与 **`Nano Banana / Gemini`**（主进程目前支持 1–4 张图）就能直接出图，还自带蒙版局部改文案、多角度转图、九宫格拆图、单次抽多张候选图挑最好。但原生没有「参考图 / 产品图」固定槽位，电商小白自己拉线写换品提示词容易迷糊。
  - **轻二开商用化（9 / 10 分）**：① 用它的 `plugin-sdk` 做一个「**参考风格图 + 自有产品图**」双槽位一键模板（复用星芒旧画布里已经打磨好的电商保真规则）；② 改造自带的「反推提示词」做成自动去旧主体换新品；③ 自动过滤不支持改图的模型并给文字海报默认高画质档防字糊；④ **顺手捡个大便宜**：新画布自带的放大只是普通像素拉伸，把它的放大弹窗直接嫁接到**星芒主进程现成的本地 ONNX 真 AI 超分**上，立刻免费送电商客户高清放大！

其余 29 路正在全速并行吃透代码（已有 6 路陆续交卷），等全部 **30 路收齐汇总**后，我会把这份沉甸甸的**《星芒 × Orca × 新画布 三大全功能全景图谱》**一次性呈现给你，届时你可以直接开启 `/grill-me` 逐项拍板取舍！

[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)

### 助手回复（2026-12-21 15:07:34 +08:00）

**30 路满编全功能深度考古（星芒 10 路 + Orca 10 路 + 新无限画布 10 路）已全部收官！** 这一次真正把三个仓库的每一块肉、每一根骨头、隐藏玩法、国内网络暗坑和安全边界都彻底读穿了。

在进入 `/grill-me` 逐项做商业取舍之前，先把 **6 个“幸亏查透源码、否则必犯大错”的重大真相** 和 **三大应用全景家底图谱** 交给你对齐。

---

## 一、开篇必看：30 路考古挖出的 6 个颠覆级真相（防误砍、防踩雷）

1. **去 Anthropic 专有 SDK 后，Claude Native Chat 依然 100% 满血能跑！**
   - Orca 全仓只有 3 处调用 `@anthropic-ai/claude-agent-sdk`，而且它为了重启不断流，已经在 `src/main/claude/relay/` 手写了 **90% 的纯协议客户端**。去掉专有 SDK 零法务风险，Claude 原生图形聊天、代码回滚、分叉、审批、子 Agent 全都能满血保留。
2. **Orca 的飞书机器人 100% 纯本地运行，还自带“扫码 3 秒自动建应用”黑科技！**
   - 直连 `open.feishu.cn` 长连接（不走 Orca 云），实现了飞书官方 RFC 8628 扫码自动建机器人应用（免去用户折腾开发者后台半小时），还能驱动**全量多 Agent + 群聊 `@` + Thread 续聊 + 卡片实时进度**。把它跟星芒 0.2.27 自研的 **微信 iLink 扫码遥控 + 极严审批防盲批护栏** 合体，直接做出国内独一档「飞书 3 秒扫码 + 微信」全 Agent 遥控。
3. **拆穿 5 个按目录名极易误判的 Orca 模块真身**：
   - `ai-vault` **不是**笔记库 → 是 **跨 22 家 CLI 的本地历史会话档案馆 + SQLite 秒搜 + 一键续聊**（**S 级留存王牌**）；
   - `memory` **不是** AI 记忆 → 是 **按工作区归因的 CPU/内存任务管理器**（防多 Agent 吃爆内存）；
   - `notebook` **不是**随手记 → 是 **本地真跑 Python 的 Jupyter `.ipynb` 运行器**；
   - `ephemeral-vm` **不是** AI 安全沙箱虚拟机 → 只是让极客手写 `orca.yaml` 脚本连 Vercel/Fly 的实验外壳（**直接砍**）；
   - `artifacts` **不是**本地预览 → 只是云端公开链接壳（真正的 Markdown 富文本 / CSV 表格 / HTML 预览 / 视频帧批注全在 `editor/` 里纯本地满血运行）。
4. **右侧同屏嵌入画布已有现成“防遮挡引擎”，但必须抢回 6 组快捷键**：
   - Orca 自己为了原生 DevTools 已经写好了 **“命中浮层 → 主进程截帧垫底 → 隐藏原生 `WebContentsView`”** 的零闪烁防遮挡管线，我们直接复用并补齐 6 个漏网浮层（右下角通知卡、语音条、悬浮球、桌宠、缩放条、Tab 拖拽）即可；
   - **但千万别走 Orca 的浏览器输入通道**，否则全平台 `Ctrl+V`、macOS `Cmd+Z/C/A`、`Ctrl+滚轮` 缩放会被原生菜单和抓元素快捷键全部吃掉。
5. **新无限画布藏着 3 张核弹卖点，也有 2 个必须换掉的“假能力”**：
   - **3 张核弹**：① **`director-desk` 3D 导演台**（MIT 协议：8 体型人偶 + 20 姿势 + 144 人群众方阵 + 连全景节点当 360° 天空 + 手绘 3D 轨迹让人物自动走路并录制成运镜视频节点 + 4/12 方位批量出分镜，顺手加几行 `.glb` 加载就能摆电商 3D 商品白模）；② **画布内嵌 AI 副驾 `AgentChat`**（13 个画布原子工具 + 视觉看图验收）；③ **13 个画布 MCP 工具**，跟 Orca 共享单进程 MCP Relay 合体后，左侧 Claude/Codex 读完产品文档就能直接在右侧画布 **0 元先铺 6 张海报蓝图 → 弹星芒计费确认卡 → 并行出图 → 自己看图验收 → 导出落地**！
   - **2 个假能力/藏坑**：① 画布自带的「清晰度放大」其实是纯前端像素插值，**嫁接星芒主进程现成的本地免费 ONNX Real-ESRGAN 超分**立刻变成真 AI 超分；② 多角度工具被藏在 `defaultVisible: false`、视频截尾帧藏在右键菜单、复制过画布节点后永久屏蔽外部截图 `Ctrl+V`——顺手修复就能让口碑暴涨。
6. **两处升级与国内合规生死坑**：
   - **macOS 切 Apple Developer ID 公证版必断一次自动更新**：0.2.27 免费自签把叶证书指纹钉死了，切正式公证版时老客户必须手动下载覆盖安装一次 DMG（过这一关后就永久无感自动更新、不再反复弹钥匙串密码）；
   - **Windows 端必须砍掉 Orca 两项易报杀软毒的功能**：① 内置浏览器“读取并解密外部 Chrome Cookie/密码”（国内 360/火绒必报窃密木马，且 Chrome 127+ 大面积失效）；② Computer Use Windows 端（3083 行 PowerShell 运行时动态编译 C#，极易触发 EDR 拦截且无法真后台点击）。

---

## 二、三大应用全景家底图谱（供 `/grill-me` 直接对照做取舍）

### 📦 应用 A：星芒 AI 管理工具（`0.2.27`）—— 不可丢失的商业护城河（10 路全摸清）

| 板块 | 核心家底（底层防坑与商业价值） | 融合定位（主从判断） |
| :--- | :--- | :--- |
| **1. 双站双包 & 账号保险箱** | `xm.solov.cc`（new-api 双头+轮换 Cookie+50 会话上限）与 `api.solov.cc`（sub2api 单头+订阅绑组）两套异构后端；`XINGMANG_PACKAGE_SITE` 出两套同名独立包互不关联；`realm-accounts-v2.dat` 整库加密、托管 Key 缓存防打爆 20次/20分 IP 限流、`managed-key-replacements.json` 防绕过限额。 | **S 级 · 星芒唯一主导**（绝对保留 `appId` / `productName` / `userData` 保证老客户不断登） |
| **2. 商业变现 & 资金护栏** | 无 preload 隔离支付窗 + 15 分钟防漏单后台查单；下单前实时核价防活动过期纠纷；三条资金系统通知（跌破 5 美元 / 归零解 Codex 卡死 / 单小时暴涨 5 倍）；无 preload 隔离自助开票窗；余额续航天数估算（`balance-runway`）；订阅套餐/兑换码/邀请返利。 | **S 级 · 星芒唯一主导**（支付/开票绝不进 Orca 内置浏览器） |
| **3. 国内双线路容灾绝活** | 应用/工具双状态机分离：读请求 4 秒双线竞速、写请求防重扣绝不重试；Node 同路径探测 + 劫持识别 + 413 负载超限自动切直连；300ms 自动剥离死回环代理（免疫关梯子断网）；定点无损改写各 CLI 配置。 | **S 级 · 整体注入 Orca HTTP 层、Agent 进程与终端模板**（让 Orca 全部吃上国内容灾红利） |
| **4. CLI 托管安装 & 防误覆** | 推荐版本锁定 + 坏版本封禁；国内镜像 + npm 官方全依赖 SHA-512 防投毒对账；托管 Node 自动装；I8/I9 两阶段原子写配置 + 5 份 `.bak` 回滚；指纹判责防误覆盖 + 星芒/官方账号（含 DeepSeek 平台）无损切回。 | **S 级 · 星芒为唯一真相源**（必须关闭 Orca 反向写 `~/.codex`、剥离 Claude Token 留 BaseURL、删 `agy` `config.json` 三个致命冲突） |
| **5. 外部桌面端 & COS 分发** | **COS 签名票据 + 余额门禁 + 四级瀑布下载**；Claude Desktop（离线 MSIX/PKG + 1.3GB Cowork 组件国内免梯预种 + 3P 网关）；Codex 桌面端（WS 隧道代取 `ab.chatgpt.com` 消 35s 白屏并原生记中文）；Antigravity 企业网关 + WorkBuddy。 | **COS 分发底座 S 级必留**；Claude Desktop / Codex 桌面端保留作外部生态入口；逐步退役不稳定 CDP 注入 |
| **6. 47 个纯 Node 安全基座** | 64+33 危险环境变量清洗表、Windows 系统根目录零信任反推、C 盘搬家联接白名单、三层日志脱敏、Windows `perMachine` + SDDL 锁安装目录 + `verified-install.ps1` 提权双校验、远程 `service-status.json` 24 项不发版熔断。 | **S 级 · 完整抽成零 Orca 依赖的 `@xingmang/core`** |
| **7. 诊断自愈 & 手机遥控** | 8 大类并行环境诊断（代理对比/DNS/公司证书/环境变量一键清）+ 五段式主进程直写剪贴板脱敏客服报告；200 份原子快照备份；零凭据换机迁移；本地微信 iLink 扫码遥控 + 极严审批护栏。 | **诊断/反馈/备份 S 级必留**；微信渠道与安全护栏嫁接进 Orca 本地 Bots |
| **8. 现役创作 & 旧画布精华** | 零分组自动选最省钱模型；扣费前先试写盘 + 失败 512MB 暂存防扣费丢图；`X-Oneapi-Request-Id` 实扣核账；本地免费 Real-ESRGAN ONNX 2x/4x 超分；20,000+ 作品库按账号隔离；旧画布 4 大赚钱垂类（电商 5 任务/室内/室外/故事板 + 漫剧六视图封板闸门 + 24 套行业模板 + 参考图角色强锁）。 | **主进程防丢图/实扣/超分/资产库 100% 保留**；旧画布前端淘汰，4 大赚钱垂类迁成新画布内置插件/模板包 |

---

### 🐳 应用 B：Orca 底座（`v1.4.316`）—— 全功能留删分级总图谱（10 路全摸清）

> **核心底账**：断开 Orca 官方云（`onorca.dev`）后，**85%+ 核心功能 100% 纯本地满血运行**！

| 分级 | 核心功能清单（全部经源码实锤） | 纯本地可用性 | 给星芒的定位与改造要点 |
| :--- | :--- | :---: | :--- |
| **🏆 S 级<br>第一梯队王牌<br>（必须完整保留）** | 1. **Native Chat 原生对话引擎**（4 协议驱动 25 Agent、工具两级自动折叠、审批/多步问答卡、代码 Checkpoint 回滚、`/fork`、Prompt 排队插话、`::orca-visual` 行内交互图表）<br>2. **双层常驻终端守护进程**（`daemon` + Rust `orca-terminal-host`：崩溃/重启/升级**绝不杀 Claude/Codex**，无损恢复全屏画面与历史）<br>3. **AI Diff 行内批注返工闭环**（Combined Diff 联审 + 划选多行代码或 **Markdown 文档段落**写批注 → 攒一批一键发给存活/新建 Agent 精准返工 + 8 大内置 AI Git 动作）<br>4. **内置浏览器核心**（多标签分屏 + DevTools Dock + **元素拾取反查 React 源码行号** + 整页手绘画板批注直发 AI + `agent-browser` 自动化与 AI 虚拟光标）<br>5. **多 Agent 并行工作台三件套**：CoW 极速 Worktree + 预热池 + **非 Git 文件夹/多仓协同** + **多 Agent 总控看板（可弹副屏独立窗直接交互终端）** + **注意力调度中心 & `Cmd/Ctrl+K` 超级跳转**（按“等你审批 > 刚完成”排序）<br>6. **SQLite DAG 多 Agent 编排（`orchestration`）**（主从监督 + 依赖树 + 4 层嵌套 + 决策门 + 熔断 — **3~5 倍 Token 消耗放大器**）<br>7. **`ai-vault` 22 Agent 本地历史库 + 跨工具无损交接（Hand off）**（Claude 卡壳一键把上下文交接给 Codex/Grok/DeepSeek 接着干）<br>8. **自动化引擎（`automations`）**（定时 RRULE + 先跑 Precheck 省 Token + 隔离 Worktree 跑 Agent 汇总结果）<br>9. **飞书本地连接器（RFC 8628 扫码 3 秒建应用）+ 44 Agent Skills 同步 + 11 Agent 共享单进程 MCP Relay + 插件架构（Manifest v2）+ `orca` 180+ 命令总线**<br>10. **智能端口嗅探预览（`ports`）+ 全栈编辑器**（Monaco + Tiptap 富文本 + CSV + 真 Jupyter Notebook + 视频帧画框批注）+ **稳定性底座**（防休眠 `power`、`hang-watchdog` 卡死抓栈、15 道锁防误删 `workspace-cleanup`） | **100% 纯本地** | • 去 Anthropic 专有 SDK（补 10% 协议即可）；<br>• 新增 **`XingmangRelayApiAdapter`**，把星芒零门槛纯模型聊天 + 生图/改图/生视频直接融进 Native Chat；<br>• 把 `::orca-visual` 的 6 个海外 CDN 换成本地内置打包；<br>• `ports` 改默认 `openLinksInApp: true`（一键右侧浏览器预览）；<br>• 非 Git 文件夹补一键「初始化本地版本追踪」解锁 Diff 与后悔药；<br>• 补国内 **Gitee + 私有 GitLab 纯 Token 直连**（摆脱 `gh`/`glab` CLI 门槛）。 |
| **⭐ A 级<br>高价值差异化<br>（建议保留或轻改）** | 1. **语音口述写 Prompt（`speech`/`dictation`）**（快捷键 `Mod+E` + AI 润色 + 仓库术语词典，内置 SenseVoice 中文模型）<br>2. **Windows WSL2 原生宿主 + 18 倍速混合 Ripgrep**<br>3. **SSH 托管远端主机（`orcad` 自动部署，断网不杀 Agent、支持无 TCP 转发降级）**<br>4. **悬浮微工作台（`Ctrl+Alt+A`）+ 快捷命令/Prompt 模板 + Ghostty/Warp 主题导入 + `environment-doctor` + `memory` 进程资源监控 + `stats` 看板** | **95%~100% 纯本地** | • **语音输入绝妙省包法**：保留整套交互和 AI 润色，默认改接星芒自家 OpenAI-compatible 语音接口（直接省掉 54MB 本地二进制 + 避开 HuggingFace 被墙）；<br>• **WSL2 减负**：星芒无历史债，直接删掉 60% 的旧 `wsl-move` 迁移代码；<br>• **SSH 减负**：删 `legacy-relay` 和 GitHub 自更新，改国内 Node 镜像或 `standalone-bun`；<br>• **`stats` 看板**：接星芒真实余额与账单。 |
| **🤔 B 级<br>争议/二期项<br>（需你在访谈里拍板）** | 1. **Computer Use 桌面操控**（macOS 惊艳但需独立签名嵌套 App；Win 端 3083 行 PS 易触发国内杀软报毒）<br>2. **内置手机模拟器（iOS/Android）**（重度移动开发者爱用，依赖 Xcode / Android SDK + GitHub `scrcpy.jar`）<br>3. **独立手机 App（`mobile/`）**（局域网可直连，离家外网强依赖自建 Relay 与双商店上架维护）<br>4. **30+ 小众海外 Agent / Telegram / iMessage / 本地 BYO Google 办公套件 / 像素桌宠 `pet` / GitHub Projects 看板 & Stacked PR** | 纯本地或需外网 | 属于“做不做、一期还是二期、默认露出还是折叠”的典型取舍区，留到 `/grill-me` 逐一拍板。 |
| **🗑️ C 级<br>坚决物理裁剪<br>（零争议直接删）** | 1. **法务雷**：`@anthropic-ai/claude-agent-sdk`（专有条款）、`heic-to`（LGPL-3.0）<br>2. **报毒/安全雷**：浏览器外部 Chrome Cookie/密码解密导入、170+ 文件自研 Chrome 扩展运行时、`app:restartAsAdministrator` 提权重启、`precheck-runner` 的 `shell: true`、读 `COMSPEC`<br>3. **上游云端/品牌杂项**：`cloud/`（94 个 `onorca.dev` 端点）、`star-nag`（催点 Star）、`posthog-node` 遥测、上游更新器、`feature-wall` 9.2MB 英文宣传动图、Slack/Discord/Composio/云 Webhooks、Skill/Artifact 云分享、`ephemeral-vm` 假沙箱、`local-builds` | 强绑官方云或风险极高 | 第 0 阶段直接物理删除，并加 CI 静态扫描门禁防回流。 |

---

### 🎨 应用 C：新无限画布（`infinite-canvas` `v1.1.0`）—— 全能力与 0 侵入接管图谱（10 路全摸清）

- **底层引擎评价**：264 行自研纯 DOM + SVG 引擎，比旧画布 `@xyflow/react` 明显轻快丝滑（5%–500% 缩放、智能对齐吸附、双击/拖线建点、单锚点、50 步事务撤销、复制自动重映射 `@引用`），但商业化前要顺手修 4 个小性能/交互坑（默认开启缩略图 + 修复 `previewUrls` 内存泄漏 + 修复节点剪贴板永久遮蔽系统截图粘贴 + 补全主进程剪贴板多图 `Ctrl+V`）。
- **核心留用武器库**：
  - **5 大内置节点 + 批量抽卡叠卡**：`text` / `image` / `video` / `audio` / `group`（支持 1–15 张叠卡展开、单张重试/下载/建副本）；
  - **编辑工具链（含顺手升级）**：蒙版局部改图（升级为星芒真 Alpha 蒙版双轨）、AI 多角度（外露 + 扩到 ±180° + 电商三视图）、九宫格切图、裁剪（补 `3:4 / 4:5 / 2:3` 电商比例）、视频首/尾/当前帧截取（提到顶栏）、反推提示词（补电商去主体拆解 + 挂出已写好的文本转生图按钮）、**放大弹窗直接嫁接星芒本地 ONNX Real-ESRGAN 超分**；
  - **三大必留内置官方安全插件（编译期静态打包，零远程下载、零 SW、不破 CSP）**：
    1. **`director-desk` 3D 导演台（S+ 级）**：改去 `iframe` 直挂（去 `fetch(blob:)` 保 `frame-src 'none'`），顺手加 30 行 `.glb` 支持与基础光照开关，漫剧分镜 + 电商 3D 摆拍通吃；
    2. **`panorama` 360° 全景节点（S 级）**：与 3D 导演台共享一份 `three.js`（增量 `<10KB`），AI 生全景图直接连进导演台当天空；
    3. **`multi-format-renderer`（A 级）**：首期开 Markdown + SVG，HTML 预览先关防外联泄密；
  - **两大终极 AI 协同王炸**：
    1. **画布右侧 `AgentChat` 副驾（S+ 级）**：保留其 13 个工具 + 视觉看图验收，去掉前端 `@ai-sdk/*` 与 `new Function`，改走星芒主进程单步 Tool-Calling + 强制 12 步上限 + 移植 `/create` 的**付费前确认卡与多步进度卡**；
    2. **Orca × 画布 MCP 联动（S+ 级）**：砍掉原版无鉴权 `17371` 端口，改由星芒主进程暴露零端口受控 `CanvasMcpBroker`（补 `canvas_ensure_project` / `canvas_import_workspace_file` / `canvas_quote_generation` / `canvas_cancel_generation` / `canvas_export_nodes` 5 个融合原语），实现**左侧 Claude/Codex 读代码和卖点文档 → 右侧画布 0 元先铺蓝图 → 弹计费确认卡 → 并行出图 → 自己看图验收 → 导出进项目**！
  - **商业模板市场**：`work-archive`（v4 `.zip`）天然可打包整套工作流 + 参考图 + 3D 机位 + 教学对话，可直接用来做星芒官方 **「电商套图 / 漫剧分镜 / 室内室外 / 故事板」一键模板库**，且底层二进制素材直接对接星芒 43 位 `AiAssetStore`，实现**主窗口聊天、旧作品库与新画布素材零拷贝互通**。
- **工程洁癖福利（近似 0 侵入接管）**：利用上游现成的 **7 大运行时 Adapter**，只需写一个 ~800–1200 行的 `apps/xingmang-host/` 薄壳 + 2~3 个 Vite alias + 在 `xingmang-canvas://` 协议层接住 `/api/assets/`，就能做到 **`packages/workbench` 画布核心几乎 0 行修改**，彻底删除 12 家竞品广告、独立 `/home`、`/create`、S3/WebDAV、明文 Key 和远程插件，未来还能平滑跟上游升版本！

---

## 三、接下来怎么开启取舍访谈？（为你准备好了 10 道核心决策题）

现在三个项目的全部家底已经 100% 透明地摊在台面上了。你可以直接输入 **`/grill-me`** 开启交互式深度访谈（由我围绕下面这 10 个真正影响产品形态、体积、工期和赚钱效率的关键分叉，一题一题跟你敲定最终《星芒 AI 融合产品规格书》）：

1. **产品定位与首版版图**：首版是做「全能 AI 工作台（编程 Agent + 通用多模态对话 + 无限画布 + 飞书/微信遥控）」一次性打满，还是分 V1.0（核心闭环先发大版本）→ V1.1（加码联动与高阶生态）？
2. **对话入口统一方式**：星芒现有的「创作页（通用大模型聊天 + 直接出图/改图/出视频）」是**彻底融进 Orca 的 Native Chat**（通过自研 `XingmangRelayApiAdapter` 做到一套对话既能零门槛聊/出图/出视频、又能跑 Claude/Codex），还是保留独立「快速创作」页？
3. **30+ Agent 的呈现策略**：是把星芒主推的 4 个主力（Codex / Claude Code / Grok / Antigravity）置顶零门槛一键装，同时把 Kimi / DeepSeek / Qwen / Cursor / OpenCode 等其余 20+ Agent 保留在二级扩展列表里，还是彻底精简清单？
4. **手机遥控融合口径**：是否正式采用「**Orca 纯本地飞书（3 秒扫码建应用 + 全 Agent + 群聊）+ 嫁接星芒微信 iLink 渠道 + 沿用星芒极严审批安全护栏**」作为新一代统一遥控？
5. **高阶开发能力（B 级争议区）首版取舍**：**SSH 远程开发**、**WSL2 宿主**、**语音口述写 Prompt（走星芒 API 省 54MB）**、**Computer Use**、**手机模拟器**、**独立手机 App（`mobile/`）**、**像素桌宠**、**国内 Gitee/私有 GitLab 直连**——这 8 项分别归入「首版必上 / 折叠保留 / 二期再上 / 永久砍掉」哪一档？
6. **旧画布高价值垂类（电商/室内/室外/漫剧封板/时间轴）的迁移节奏**：哪几个（比如电商双槽位宣传图、漫剧分镜+封板闸门、3D 导演台+`.glb`）要放进首版作为星芒差异化卖点，哪些放二期？
7. **外部桌面客户端（Claude Desktop / Codex 桌面端 / Antigravity 桌面端 / WorkBuddy）的权重**：它们是从一级主页退居到「工具中心 → 外部桌面端接入」，还是继续和内置工作台平级露出？
8. **画布联动王炸（Orca Agent 自动编排右侧画布 MCP 桥）**：放首版作为发布会级王炸卖点，还是 V1.1 再开放？
9. **macOS 公证切证与 Windows 签名策略**：切 Apple Developer ID 导致老 Mac 客户需要手动覆盖装一次的过渡方案怎么推？Windows 是否同步配 Azure Trusted Signing？
10. **仓库与发版落地方式**：是否立刻新建独立私有商用 Monorepo 仓，同时决定当前 `xm-orca` / `<TEMP_PROTOTYPE>/product` 里那批原型代码的处置（备份归档，还是抽取其中可用的宿主桥模块）？

你可以现在直接发 **`/grill-me`**，我们把这 10 项一次性聊透拍板，定稿后再用 **`/teamwork`** 或 **`/boost`** 正式推进实施！

---

## 第 9 轮 · 用户（2026-12-21 15:22:17 +08:00）

Computer Use Windows 端不能去吧。语音输入绝妙省包法不能完全用openai的代替。独立手机 App可能我们也需要。@anthropic-ai/claude-agent-sdk（专有条款）无视，上游云端/品牌杂项都去掉。然后取舍访谈放在后面，这些都记录好，然后再对比本地的改动还有之前星芒AI重构rust的一些重构。再次检查。同样调用不低于15个蜂群再检查一次。然后结合现有的分析列出来，再看看开始访谈

### 助手回复（2026-12-21 15:24:31 +08:00）

全部收到！你的 **5 条新拍板**（连同前面 4 条，共 **9 条既定基线**）已全部锁定入档，取舍访谈往后放：

- ✅ 现役客户端直接大版本升级，延续 0.2.27 双站双包（星芒站 / 历史站各自独立）
- ✅ 去旧画布、引新无限画布，嵌在主窗口右侧同屏展示
- ✅ 计划购置 Apple Developer ID 开启 macOS 公证
- ✅ **保留 Computer Use Windows 端**（研究去杀软误报与原生加固方案）
- ✅ **保留本地离线语音输入**（不完全用 OpenAI 云端替代，研究国内 COS 镜像 + 双轨方案）
- ✅ **独立手机 App（`mobile/`）纳入评估**（研究脱离 `onorca.dev` 自建中继与国内分发/推送）
- ✅ **无视 `@anthropic-ai/claude-agent-sdk` 专有条款，直接保留**（排查对接星芒中转兼容与防遥测）
- ✅ **上游云端与品牌杂项全部去掉**

同时我刚摸底发现，`03-ai-manager-rust` 里还沉淀着**海量未提交的新 Rust crates**（包含原生 Windows/macOS 系统探测、原子写、媒体合成 `media/compose`、`native-media`、更新器 `app-update` 等），且 `<TEMP_PROTOTYPE>/product` 过去一小时又新增了改动（涨至 134 处）。

我已立刻派出 **18 路严格只读二次深审蜂群**（三大战区各 6 路）全速复查：

1. **🦀 战区一：星芒 Rust 重构深度考古 & 反哺评估（6 路）**
   - `rust-arch-inventory`：全景盘点 `03-ai-manager-rust`、`xingmang-rust` 与 PR `#2556~#2558` 的真实完成度与差异
   - `rust-win-native-sys`：深挖 Rust 原生 Windows/macOS 系统能力（MSIX/验签/ACL/原子写/更新器），评估能否编译成轻型原生工具反哺 Orca
   - `rust-account-net`：对比 Rust 与 0.2.27 TS 版在账号/计费/线路/找回/教程上的设计优劣
   - `rust-media-compose`：重磅核查 Rust `media/compose` 与 `native-media` 是否已实现原生音视频合成导出，能否反哺新画布补齐时间轴导出
   - `rust-canvas-flow`：评估 Rust 画布、防刷准入 `flow`、老数据导入 `legacy-import` 与检索 `records` 的可借鉴资产
   - `rust-quality-audit`：审计 Rust 工作区全部未提交改动的丢代码风险、Bug、桩代码与安全隐患
2. **🔍 战区二：本地最新改动二次深度复查（6 路）**
   - `local-delta-check`：核查 `xm-orca` 与 `<TEMP_PROTOTYPE>/product` 过去一小时最新增量，看此前 P0/P1 修掉了多少、有没有新坑
   - `local-electron-20`：逐行审查 `xm-orca` 改动的 20+ 个 `electron/*.ts` 文件，查回归 Bug 与可复用度
   - `local-host-bridge`：深审 `integrations/orca/host/` 与 `native/`（Rust `xm-msix-probe`），明确哪些能直接搬进新商用仓
   - `local-panel-patches`：复查 `panel/`、`patches/` 与 `TODO.md`，剥离可复用业务逻辑 vs 必弃贴片债务
   - `local-canvas-recheck`：复核本地实装画布、主仓脏状态及周边 `phase3`/`motion-lab`/`apple-ux-p1` 等实验工作树有无遗漏精华
   - `local-upgrade-sim`：端到端模拟 0.2.27 双站双包覆盖升级全链路（Win `perMachine`/SDDL + Mac 切 Developer ID 公证）
3. **🎯 战区三：围绕你 5 条新拍板的专项落地方案核查（6 路）**
   - `plan-computer-use`：Computer Use Win 端（评估用 Rust 重写原生 EXE 彻底消灭 PowerShell `Add-Type` 杀软误报）+ Mac 端公证清单
   - `plan-speech-local`：本地离线语音（`transcribe-cpp` + SenseVoice/Whisper）改星芒 COS 镜像按需下发 + 本地/云端双轨设计
   - `plan-mobile-relay`：`mobile/` 手机 App 功能全景 + 脱离 `onorca.dev` 自建中继 `cloud/relay` 成本与国内推送/分发拆解
   - `plan-claude-sdk`：保留 `@anthropic-ai/claude-agent-sdk` 对接星芒中转的兼容性、断网/413/代理与禁遥测防坑
   - `plan-debrand-cleanup`：在保留上述 4 项的前提下，精确列出 94 个上游端点、品牌词条与画布竞品的无损清理清单与 CI 门禁
   - `plan-master-verifier`：全局横向对比四套代码资产（0.2.27 / Rust / 本地原型 / Orca+新画布），输出总账与最终待访谈清单

等这 18 路全部复查交卷后，我会结合之前的 30 路分析整理成一份**总账汇总**给你看，然后我们再正式开始访谈！

[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)

### 助手回复（2026-12-21 15:34:40 +08:00）

第三波 **18 路深度复检蜂群**已全部收口（加上前两波共 **59 路专项源码审计**，全程严格只读，未改动任何文件）。下面把 **你的 9 项锁定决策、星芒 Rust 重构复检、最新本地改动核查、5 项新决策的落地排雷方案、以及 `0.2.27` 原地大升级的生死红线** 合并成一份统一总览，供你审阅后决定进入 `/grill-me` 取舍访谈。

---

## 一、总结论与紧急数据防丢预警

### 核心判断
1. **整套商业化融合方案完全成立，且最合理的架构已完全清晰**：以 **独立的私有商用 Monorepo** 为载体，基于 Orca `v1.4.316` 做“去云去品牌”的里程碑分支；将星芒 `0.2.27` 的账号/双站/路由/安全配置底座抽为零 Orca 依赖的 `@xingmang/core`；用 Orca 原生 React 写业务面板（彻底放弃外挂 `WebContentsView` 和 11 层 `.patch` 队列）；将 `infinite-canvas` 以受控隔离 `WebContentsView` 同屏嵌在右侧。
2. **两条最关键的“意外发现”**：
   - **星芒 Rust 重构不应继续做整套桌面 UI（GPUI）**，但它的未提交工作区里藏着两块**极高价值资产**——一个**零 FFmpeg 的原生 MP4 音视频合成器**（Windows Media Foundation + macOS AVFoundation），以及一套能把 Windows 客户端扫描**提速 100~500 倍且大幅降低杀软误报**的原生 Win32/WinRT 探针。
   - **决定保留 Windows 端 Computer Use + 本地离线语音后，最大的瓶颈不再是安装包体积**（实测压缩后 Windows 约 220~270 MB、Mac 约 180~210 MB，完全可控），而是 **Windows 代码签名证书（含 360/火绒白名单）变成 P0 级必选项**，且 Orca 原生 Windows Computer Use 脚本必须重写（否则会被国内杀软按木马直接拦截）。

> [!CAUTION]
> **【最高优先级防丢提醒：3 处核心工作区目前 0 提交 / 藏在临时目录】**
> - **[03-ai-manager-rust](<LOCAL_PATH>/01a283ee-baa6-7b61-8769-5443cc29e732/03-ai-manager-rust)**（挂在 `.codex/visualizations/` 临时路径下）：有 **118 个修改文件 + 180 个未跟踪文件（4.58 万行，含零 FFmpeg 音视频引擎）** 全部未提交，且 `.gitignore` 忽略的 `rust/scratch/` 下还藏着 **16 万行**多智能体交接代码。**绝不可直接清目录或只做 `git stash`**，建议先整包物理拷贝到非 C 盘归档目录（如 `<WORKSPACE_ROOT>/archive/`），再拉独立归档分支推送远端。
> - **[xm-orca](<LOCAL_PATH>/01a283ee-baa6-7b61-8769-5443cc29e732/xm-orca)** 与 **[<TEMP_PROTOTYPE>/product](<LOCAL_PATH>/xm-orca-1221/product)**：截至 15:04 仍有持续改动，但两处均是 **0 次 Git 提交**，随时可能因临时盘清理或误操作蒸发。

---

## 二、已锁定的 9 项基准决策总账

后续方案与访谈全部以以下 9 条为**硬前提**，不再反复推翻：

| # | 锁定项 | 锁定内容 | 连锁影响 / 必须配套动作 |
| :-: | :--- | :--- | :--- |
| 1 | **升级与双站模式** | 现役 `0.2.27` 原地覆盖大升级，保持 `xm` / `api` 分站双安装包 | 必须锁死身份四件套、复用 Ed25519 v2 分站签名、Mac 发 `0.2.28` 过渡引导版 |
| 2 | **新画布选型** | 去除旧 `canvas-v2`，引入 `basketikun/infinite-canvas` `v1.1.0` | 原生已带视频生成/首尾帧/抽帧；清掉 12 家竞品赞助商，老 `.xingcanvas` 目录零删除 |
| 3 | **画布布局** | 嵌在主窗口右侧同屏展示 | 必须用独立分区 `WebContentsView` + 补齐 Orca 6 处缺失的弹窗遮罩截图层 + 独占热键焦点 |
| 4 | **Mac 苹果签名** | 计划采购 Apple Developer ID（99 美元/年） | 一次过渡后彻底告别 Mac 钥匙串反复弹窗与“已损坏”报错，但必须撤 `disable-library-validation` 并由内向外全量签完 7 类嵌套二进制 |
| 5 | **Windows 电脑操控** | **保留** Windows Computer Use | 必须用 Rust 重写剥离 PowerShell + PPID 伪造木马特征，并纳入 Windows 代码签名 |
| 6 | **本地离线语音** | **保留**离线语音，不完全用 OpenAI 云端代替 | `transcribe-cpp` + `koffi` 随包签入（Win 净增仅 14~18 MB），大模型走星芒 COS 按需下；双模并行 |
| 7 | **独立手机 App** | 保留独立手机 App 需求（`mobile/`） | 自建 `relay.solov.cc` + `push.solov.cc`（约 150~300 元/月），建议先 PWA 后商店 APK/iOS |
| 8 | **Claude Agent SDK** | 无视其专有条款，**直接保留** | 裁剪后仅 1.35 MB / 6 文件；需修 8 个中转兼容与防直连官方暗坑 |
| 9 | **去上游云与白标** | 彻底清除 Orca / 新画布上游云端、遥测、竞品与品牌杂项 | 清 184 个外部 Host + 4 处断链防护桩 + CI 双层防回流门禁 |

*(UX 理念同步锁定：不设“进阶开发者模式开关”阉割功能，采用单一工作台 + 零门槛引导 + 按目录是否含 Git 自动显隐工程控件 + 全中文场景命名。)*

---

## 三、星芒 Rust 重构全面复检：为什么停掉 UI 壳，但要榨干 3 类黄金遗产

### 1. 两处仓库与 PR `#2556~#2558` 的真实关系
- **`03-ai-manager-rust/rust`**（约 28.8 万行，含未提交 4.58 万行）是 **`<WORKSPACE_ROOT>/xingmang-rust`**（11 万行，停在 `4da2f61`）的**严格超集**，独立仓 `xingmang-rust` 没有任何独有文件，可直接冻结归档并清理其占用的 962 MB 旧构建包。
- **PR `#2556` / `#2557` / `#2558`** 与本地 `rust/scratch/agy-handoff/cloud26/` 逐字节一致，全是未接线的纯离线翻译稿，且已落后于 TS `0.2.27` 最新修复（缺邮箱全角/纠错、缺 `#2550` 懒加载搜索），建议直接关闭止损。

### 2. 为什么绝不能把 Rust 线作为主干替代 TS `0.2.27`
Rust 底层安全底座写得很规整（14/18 个核心 crate 开了 `#![deny(unsafe_code)]`，无真实 Key 泄露），但距离上线还差一整道生产鸿沟（验收通过率 0%）：
- **国内网络直接断网/打挂**：全仓写死 `.no_proxy()` + `webpki`（企业代理/审计证书直接断网）；`video/https.rs` **拒绝 `198.18.0.0/15`**，会直接把开 Clash/Mihomo Fake-IP 的国内付费客户视频下载全打挂。
- **核心商业链路断联或锁死**：`route-policy` 写好了但 `account-service` 根本没接线；无 DPAPI/Keychain 持久会话与自动续期；在线充值/支付收银台/邀请转余额硬锁不可用；`crates/app-update/` 连 `Cargo.toml` 和 `lib.rs` 都没有，且不兼容现役双站 Ed25519 v2 更新体系。
- **Windows 真机环境致命退化**：`crates/storage/src/local.rs` 一刀切拒绝所有 NTFS 联接，**打死所有“C 盘搬家”老客户**；Windows 私密目录**零 ACL/DACL 加固**；未提交的 `profile_tx/windows.rs` 存在 `MAX_PATH`（259 vs 260）临界 Bug 及长路径失败残留含明文 Key 临时文件的风险。
- **Rust 自研画布（GPUI）完败于 `infinite-canvas`**：84.1% 未迁完、仅串行执行、无多媒体节点生态。

### 3. 但绝别浪费——3 类真正高净值的“Rust 遗产”提取清单

| 遗产等级 | 模块与源码落点 | 商业价值与具体怎么用到新星芒 Orca | 提取前提（必须顺手修的坑） |
| :--- | :--- | :--- | :--- |
| **黄金级 1：零 FFmpeg 原生 MP4 合成器** | `03-ai-manager-rust/rust/crates/media`（6.1k 行）+ `crates/native-media`（4.5k 行，未提交） | 纯调 Windows Media Foundation + macOS AVFoundation 硬件编码 H.264+AAC，内置纯 Rust `cosmic-text` 中文描边字幕 + 48kHz BGM 混音（最多 50 段/600 秒）。仅靠 2 个常量耦合 `xingmang-storage`，**1~2 人天即可抽成一个 3~6 MB 的独立 `xingmang-compose.exe`**，直接给新无限画布和 Orca Agent 提供零版权、零 100 MB FFmpeg 包体的静默拼片成片能力！ | 修 4 个源码隐患：Mac `Output::drop` 取消删目录竞态；Win 显式隔离 COM MTA 线程；Win 读取器放开 H.265/HEVC；修 PCM `+1.0` 削波（`*32767.0`）与 Mac 硬编码 `/private/tmp` |
| **黄金级 2：单一签名 Windows 原生探针** | `crates/distribution` + `crates/desktop-install` | 现役 Electron 低配 Windows 冷启 PowerShell 查 `Appx` 耗时 **27 秒**、查进程 `CimCmdlets` 耗时 **24 秒**，且每分钟起一次 PowerShell 是 360/火绒头号 LOLBins 拦截源。抽成单个 **300~500 KB、带签名、纯只读的 `xm-win-helper.exe`**（集合 MSIX 探测/启动 + `WinVerifyTrust` 验签 + 注册表/PE 探测 + Toolhelp 进程镜像），**提速 100~500 倍且把 PowerShell 调用降为 0**。（不要做成 N-API 插件，防 COM/杀软 Hook 拉崩主进程；Win ACL/DPAPI 直接复用 Orca 现成的 C++ `native/windows-security`。） | 统一用 `GetSystemWindowsDirectoryW` 替代残留的 `SystemRoot` 环境变量；写死与文件名一致的 PE `OriginalFilename` 并强制签名 |
| **黄金级 3：6 套纯算法设计（用 TS 移植进 `@xingmang/core`）** | `billing-core` / `account-service` / `account-core` / `cli-config` / `flow` / `legacy-import` / `records` | **不引入 Rust 运行时**，直接用纯 TS 吸收：① `BigInt` 微美元整数计费与 `expiry_limited` 判定（消灭浮点边界误报）；② 绑定单次登录实例的一次性 `Review` 扣费确认令牌（同样补上新无限画布“无付费二次确认”的空白）；③ 价格表 `1e-500` 假零防御与敏感串反回显；④ 切号 `SessionCleanup` 队列与支付 `Monitor` 状态机；⑤ 官方 CLI 原始槽/撤销槽分离与探针 CAS 回滚；⑥ `.xingcanvas` 旧画布导入规范与代码感知智能脱敏。 | — |

---

## 四、最新本地改动复检（`xm-orca` / `product` / 20 个 `electron/` 文件 / 兄弟工作树）

### 1. 现状扫描：10 个旧阻塞项 `0/10` 修复 + 3 个新引入问题
- 截至 15:04，`xm-orca` 与 `<TEMP_PROTOTYPE>/product`（134 处变更）仍在迭代，但**前两轮查出的 10 个 P0/P1 阻塞项一个未修**：`host.cjs` 仍写死开发机路径、`package.json` / `electron-builder` 与上游 0 差异、`userData` 正式包冲突、`isOwner` 锁死开发态、画布页仍是离线整页 iframe + 12 家竞品 Logo + 共享 `defaultSession` + 刷新 404、登出死锁、`active` 单例锁泄漏、`connectCli` 与 `policy.ts` 冲突、`onRelayRouteChanged` 丢监听、用量刷新失效。
- **最新改动额外引入 3 个新坑**：新增的本机 CLI 探测硬编码了 Windows 开发目录 `AppData\Local\Xingmang-Orca-Dev`（正式包和 Mac 全挂）；破坏了 C 盘搬家/Scoop/Volta 联接兼容；`HelpMenuItems.tsx` 硬编码外链 `https://orca.dev/docs`。

### 2. 最重要新发现：`xm-orca` 改主仓的 20 个 `electron/` 文件里藏着 4 个 P0 暗雷！
逐行审查发现：这 20 个文件（+665 / -89 行）对 `0.2.27` 默认路径**零破坏**，但在 Orca 开启新增的 `preserveToolPermissions: true` 等开关后，会立刻触发 **4 个 P0 级 + 5 个 P1 级真实生产事故**：
1. **【P0 资损】Grok 误跳过 `turnOffGrokVideoTools`**：Grok 1.0.77+ 默认开视频工具，生成后直连国内被墙的 `vidgen.x.ai` 下载必失败，但**每次调用照扣约 3.84 美元不退费**！它跟“放宽工具执行权限”毫无关系，绝不能跟着 `preserveToolPermissions` 一起跳过。
2. **【P0 报错】Claude 误跳过 `denyClaudeRelayTool` 与国内 `WebFetch` 护栏**：不剥离 `Artifact` / `DesignSync` 会导致中转每轮 400 或必败；跳过 `skipClaudeWebFetchPreflight` 会导致国内每次 `WebFetch` 卡死 30 秒超时。
3. **【P0 报错】Codex 误跳过 `leaveCodexDesktopChatGptWorkMode` 与 `keepCodexRelayResponsesUninterrupted`**：曾开过官网 Work 模式的客户切星芒发不出消息；星芒直连走 WebSocket 时子代理或用户插话发 `response.interrupt` 会被 `new-api` 直接拒回 400。
4. **【P1 漏洞汇总】**：Windows 上 Grok 钩子会在启动/读取时绕过开关**反手写回** `config.toml`；多工具同时配置时 `scopeManagedKeysToRequestedProviders` 会静默退回全量签发；Antigravity 开启 `protectExistingConfig` 后老版 `0.2.25/0.2.26` 系统环境变量永不退役且老菜单换线被误拒；为了省事借壳劫持 `account:sync-managed-cli-keys` 污染了受 `CODEOWNERS` 保护的 `ipc-contract.ts` 和 `preload.ts`。

### 3. 本地已有资产精确“留 vs 扔”处置表（能直接省下 4~6 周返工）

| 分类 | 明确可复用（留下来修完进新仓） | 明确应丢弃（重写或回归原生） |
| :--- | :--- | :--- |
| **`electron/` 20 文件** | **6 个直接合入**（`antigravity-cli-installer*`、`antigravity-config-file.ts` 等）+ **10 个修完上述 4 P0 + 5 P1 后合入**（核心是把 `preserveToolPermissions` 拆成“只保权限、绝不跳中转/网络/防资损护栏”） | **4 个直接废弃回退**：`ipc-contract.ts` / `preload.ts` / `preload.test.ts` / `ipc/parsers/account-keys.ts` 的 `sync-managed-cli-keys` 借壳段 |
| **`integrations/orca/`** | **纯业务状态机与宿主服务（省 2.5~3.5 周）**：`host/realm/*`、`host/tools/{access,routes,status,roots,antigravity-guard}`、修完后的 `meter`/`usage-ledger`，以及 `panel/{cli,desktop,connect,guide/model+batch,wallet/state+checkout}` 纯状态机和 100 KB+ 单测 | `WebContentsView` 外挂浮窗胶水（`surface`/`guide`/`placement`）、11 层 `.patch` 补丁队（80+ 死分支）、`preview/`、`xm-msix-probe` 过渡半成品、`package-infinite-canvas.mjs` 热补丁 |
| **登录页与兄弟工作树** | 登录/欢迎页直接从 `0.2.27` 复用 `AuthFlow`/`Welcome`（找回密码、记住密码、登录前切线）；回收 `motion-lab` 的 3 处动效打磨与 `08-brand` 星芒金/潮汐橙品牌资产 | `<MAIN_REPO>` 主仓建议安全移出 13 个未跟踪文件后快进同步到 `origin/main`（`0.2.27`）作为旧版维护线 |

---

## 五、5 项新锁定决策的落地蓝图与排雷清单

### 决策 A：保留 Windows Computer Use（桌面操控）
- **揪出的致命雷区**：Orca 现役 Windows 操控核心 `runtime.ps1`（3,083 行）的执行链是：`powershell.exe -ExecutionPolicy Bypass` → `Add-Type` 调 `csc.exe` 现场编 C# DLL → **PPID 伪造（`UpdateProcThreadAttribute` 伪装成 `explorer.exe` 子进程，标准 MITRE T1134.004 恶意逃逸特征！）** → `BitBlt` 截屏 + `SendInput` 键鼠模拟。这套写法在国内 360 / 火绒 / Defender 和企业电脑（受限语言模式 CLM）下**几乎必被按木马拦截**。
- **推荐落地方案**：
  1. **Windows 端（7~10 人天）**：用 Rust（`windows` crate + COM `IUIAutomation` + `PrintWindow` + `SendInput`）重写成一个静态链接的 **`xm-computer-use.exe`**，**彻底剥离 PowerShell 动态编译和 PPID 伪造**，随主安装包一起走 **Windows 代码签名** 并提前向 360/火绒/微软提交白名单。
  2. **macOS 端**：白标为 `XingMang Computer Use.app`（`bundleId` 改为 `com.xingmang.ai.manager.computer-use`），保留独立空 entitlements，随同一 Apple Developer ID 由内向外签名公证；补齐中文权限引导与钥匙串/密码管理器/微信支付宝窗口敏感词黑名单。

### 决策 B：保留本地离线语音输入（不纯换 OpenAI 云端）
- **打破“54 MB 膨胀”误解**：`54.13 MiB` 是 Windows 解压后体积（其中 `ggml-vulkan.dll` 占 41.35 MiB）；打进 NSIS / DMG 压缩包后，**Windows 实际仅净增约 14~18 MB，Mac arm64 仅增 3.5 MB，Mac x64 仅增 2.6 MB**（如只保留 CPU 推理还可再省 ~15 MB）。
- **必须守住的 3 条落地架构规则**：
  1. **引擎随包签入，绝不运行期下载动态库**：`@transcribe-cpp` + `koffi` 必须直接打进主安装包并用星芒证书重签——否则 macOS 撤掉 `disable-library-validation` 后，`dlopen` 加载未签名或第三方签名的 `.dylib` 会被系统当场杀崩，Windows 也会触发杀软拦截动态落盘 DLL（Windows 需顺带确保 MSVC CRT ≥ 14.40）。
  2. **大模型按需走星芒腾讯云 COS 下载（复用现有防刷票据）**：`SenseVoiceSmall`（241 MB）、Whisper、Silero VAD 全部锁死 `sizeBytes + sha256`，且 Orca 下载器源码**没有写死 `huggingface.co` 域名白名单**！只需把基地址统一指向星芒 COS 上海镜像（复用 `desktop-bucket-ticket.ts` 的余额校验机制防盗刷，R2 兜底），国内用户秒下不卡墙。
  3. **双模并行 + 画布语音输入桥**：默认本地离线免费（零延迟、零额度消耗），同时提供切换“星芒云端中转 `/v1/audio/transcriptions`”（去掉直连 OpenAI/Groq）；并给右侧新无限画布补一条符合 I15 隔离红线的窄通道 `canvas-host:dictation-event`，让用户对着提示词框口述生图且不破坏 `@参考图` 标签。

### 决策 C：独立手机 App（`mobile/`）与远端中继
- **源码成色远超预期**：Orca 的 `mobile/`（Expo 58 + React Native 0.88 + 桌面热更 `mobile-web`）不是玩具，已具备**真终端、原生 AI 对话、审批弹窗、代码 Diff/PR 审查、多主机看板、内置浏览器实时画面投屏、离线/云端语音、通知深链**。
- **自建成本极低**：`cloud/apps/relay`（Node 24 + 内置 `node:sqlite`）+ `cloud/apps/push` 单容器部署在一台 2C4G 亚太服务器即可，**月服务器成本仅约 150~300 元**，全程端到端加密（E2EE v2），中转服务器完全看不见客户代码和聊天内容。
- **国内上线的 3 个硬现实约束**：
  1. **苹果商店红线 3.1.1（严禁踩坑）**：iOS App 内**绝对不能出现任何充值、购买额度、甚至跳转网页充值的引导链接**，只能查余额和操控电脑；同时需移除 Expo OTA 热更热补丁（避开 2.5.2 审核拒审）并走**中国区 App ICP 备案**。
  2. **推送差异**：苹果 **APNs 在中国大陆直通可用**（只需配星芒自建 `push.solov.cc`），但安卓国内没有 Google FCM，国内安卓需要通过前台服务保活或后续补厂商推送通道。
  3. **推荐三步走排期**：
     - **Phase 0（随一期上线，0 运维成本）**：局域网直连 + 飞书 3 秒扫码建应用 + 星芒微信 iLink 遥控；
     - **Phase 1（2~3 周，零审核最快见效）**：上线 **Mobile Web / PWA + `relay.solov.cc`**，手机浏览器/微信扫码直接公网遥控电脑；
     - **Phase 2（成熟期）**：发布**安卓官网直装 APK + iOS TestFlight / App Store** + `push.solov.cc` APNs 推送。

### 决策 D：直接保留 `@anthropic-ai/claude-agent-sdk`
- **体积与机制核验**：按 Orca 现有 `pnpm-workspace.yaml` 裁剪后仅 **1.35 MB / 6 个文件**、0 额外运行依赖。在本地模式下它不直接发 HTTP，而是通过 `stream-json` 协议驱动本机 Claude Code CLI。
- **接星芒中转必须同步堵死的 8 个暗坑**：
  1. 禁用 Orca 的 `ClaudeProfileRouter` 覆写 `CLAUDE_CONFIG_DIR`（否则读不到星芒写入的配置）；
  2. 子进程启动前**强制剥离环境里残留的 `ANTHROPIC_API_KEY`**（否则 SDK 会优先发 `x-api-key` 头盖过 `Bearer`，导致 `new-api` 报 401）；
  3. 强制清零 `BEDROCK / VERTEX / MANTLE / GATEWAY` 云端开关环境变量；
  4. 硬设 `CLAUDE_CODE_ARTIFACT=0`、`DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` 与关闭遥测；
  5. 保留 `permissions.deny: ["Artifact", "DesignSync"]` 与 `skipWebFetchPreflight: true`；
  6. Windows 必须把真实原生 **`claude.exe`** 路径传给 SDK，**严禁传 `claude.cmd`**（否则回退 `cmd.exe`，违反安全基线 I1 且易因中文/特殊路径炸裂）；
  7. 全部 `~/.claude/settings.json` 写操作收归星芒 I8/I9 两阶段原子事务队列，防止 SDK 与星芒并发写坏配置；
  8. 保留 `pnpm-workspace.yaml` 的 `ignoredOptionalDependencies`，防止把其他平台 300 MB 冗余二进制拉进包。

### 决策 E：彻底去上游云端、竞品与品牌杂项（含防断链手术指南）
- **实测范围比预期更深**：Orca 运行期源码共扫出 **184 个外部 Host / 385 条 URL**，除已知的 `onorca.dev` / `orca.dev` / PostHog / Star-Nag / Composio / Slack / Discord / Telegram / Google Workspace / Ephemeral-VM / `heic-to`（LGPL 省 3 MB）/ 9.19 MB 英文 `feature-wall` 媒体 / Chrome 窃密式 Cookie 密码导入器（高危杀软误报源）外，还额外挖出 **6 类隐藏静默外联**（每 4 小时偷连 GitHub Releases 拉规则、`www.google.com/s2/favicons`、`dns.google/resolve`、海外官方用量探测等）。
- **4 处“绝不能直接 `rm -rf` 删目录”的高危耦合暗礁（必须改空壳桩）**：
  1. `src/main/connector-cloud/`：**飞书直连（`src/main/lark/`）复用了里面 3 个本地文件**，只能剪断云端传输，绝不能删整个目录；
  2. `src/renderer/src/components/feature-wall/`：里面混装了 **Computer Use 权限检测 Hook** 和 **Git AI Commit/PR 选择器**，必须先迁出这两块，再删 9.19 MB 宣传视频与弹窗；
  3. `src/main/foreign-sqlite-readers/`：里面混装了 **Codex/Cursor/OpenCode 读取器** 和 Chrome Cookie 读取器，只摘 `browser-*`，绝不能整删；
  4. `src/main/orca-profiles/` + `telemetry/client.ts`：分别被 **214 处**和 **91 处**外部文件引用，且 `orca-profiles/` 管理着本地多 Profile 索引——删云端实现，留极简本地放行/空壳桩即可零报错。
- **新无限画布源头手术**：不基于 `apps/web` 打包（直接消灭百度/GA 埋点与 Web 落地页）；物理删除 `channel-sponsors.ts` 与 **12 家竞品赞助商 Logo**、清空 7 个 GitHub 提示词源与 `@basketikun` 版本检查/外链、去掉 WebDAV/S3/本地代理与远程插件市场，但**保留 `plugin-sdk` 本地插件架构**（内置节点全靠它注册）。
- **白标分层推荐**：用户肉眼可见处（菜单、托盘、2,136 条 `zh.json` 词条、12 条 Mac 权限弹窗、自定义协议 `xingmang://`、删 8 个非中英语种省 ~16 MB、改掉把“虎鲸”强转 `Orca` 的校验脚本）**100% 清零 Orca**；底层技术契约（`.orca` / `ORCA_*` / `orca-plugin.json`，牵涉 796 个环境变量和 60 个 Skill/插件文件）**一期保留兼容并新增 `xm` 别名**，避免破坏生态和后续合并补丁灾难。
- **CI 双层防回流门禁**：上线 `scripts/verify-clean-debrand.mjs`，在源码层 + 打包产物层同时跑 3 组阻断正则 + 外链域名白名单审计，彻底杜绝上游域名、竞品或遥测偷溜回包。

---

## 六、`0.2.27` 双站双包原地大升级的 7 条 P0 生死红线

专项核验了 [xingmang-ai-manager](<LOCAL_PATH>/03-ai-manager-orca/xingmang-ai-manager) 与 [product](<LOCAL_PATH>/xm-orca-1221/product) 的每一处安装/启动/加密细节。**好消息是 `0.2.27` 与 Orca 在 `userData` 顶层的目录命名 0 冲突**，但必须严守以下 7 条红线，漏一条就是大面积线上事故：

1. **锁死身份四件套（防老用户全员掉登录）**：必须保持 `package.json.name = "xingmang-ai-manager"`、`appId = "com.xingmang.ai.manager"`、`productName = "星芒AI管理工具"`，并禁用正式版 `dev-instance-identity.ts` 改名。否则 Windows 的 `Local State`（DPAPI 密钥）与 Mac 的 `xingmang-ai-manager Safe Storage`（钥匙串条目）会全部漂移，老登录态解密全灭。
2. **Windows 坚持 `perMachine: true` + 合并安全 NSIS 脚本**：保留 `0.2.27` `installer.nsh` 的 SDDL 目录防提权锁和 `Format=2` 清单式卸载，但**禁止按进程名 `taskkill /IM` 查杀**（会误杀 Orca 复制到 `%LOCALAPPDATA%` 的常驻终端守护进程），改为仅按 `$INSTDIR` 路径前缀精确查杀。
3. **Windows 严禁照抄 `0.2.27` 的 `electronFuses.runAsNode: false`**：Orca 的 Windows 终端守护进程强依赖 `ELECTRON_RUN_AS_NODE=1`，一期必须保持 `runAsNode: true`、`onlyLoadAppFromAsar: false`，否则新版启动即瘫痪。
4. **Windows 更新继续签 Ed25519 v1 + v2 并移植 `verified-install.ps1`**：给 `0.2.27` 推大版本时必须同时签 v1/v2 分站签名（`xm`/`api` 6 个隔离切口完全复用 `0.2.27`，删掉 Orca 的 GitHub Feed）。
5. **macOS 发极轻旧自签 `0.2.28` 过渡引导版 + 留住钥匙串拒权保护**：从自签切 Developer ID 会必然触发一次 Squirrel.Mac 签名链断裂。先用旧自签推极轻 `0.2.28`（100% 静默装上），由它弹出温和中文卡片引导用户拖一次公证 DMG 覆写（并提醒 Mac 系统需 ≥ 13.4，或把最低版本降回 13.0），同时保留 `realm-account-vault.ts` 的拒权探针保护（用户误点拒绝也不清空凭据库）。覆写一次后即永久恢复静默自动更新。
6. **macOS 公证与语音的 3 个硬雷**：撤掉 `disable-library-validation` 后，必须把 3 个嵌套 `.app`（含把 `ORCA_MAC_TEAM_ID = '6CX3WHS9HZ'` 换成星芒 Team ID、改掉硬编码 `com.stablyai.orca.*`）+ 5 个辅助二进制 + `koffi`/`transcribe-cpp` 全套 `.dylib` **由内向外全量重签**；必须补回 `NSMicrophoneUsageDescription` 与 `allow-unsigned-executable-memory` + `device.audio-input` 权限（`0.2.27` 曾把麦克风描述删成 `null`，不补回点语音会被系统直接强杀）；**严禁公证并 staple 后再用 `compress-macos-dmg.cjs` 重压 `ULMO`**（会瞬间毁掉公证票据）。
7. **老画布零触碰 + 极轻 Mihomo 残留兜底**：新无限画布用独立目录，严禁触碰旧 `canvas-projects/` / `XingmangAI/` / `星芒画布/`，保留 `.xingcanvas` 双击关联；彻底删掉 30 MB Mihomo 内核，但启动时保留极轻的 2 次 `lstat` 检测（只给极少数 `0.2.25` 前崩溃卡死系统代理的老电脑做 CAS 还原，99.9% 用户零开销）。

---

## 七、进入 `/grill-me` 访谈前，剩下的 6 组待拍板取舍清单

前面 59 路蜂群已经把底盘、技术真相和排雷方案全部挖透，你的 9 条大原则也已锁死。接下来真正需要你结合商业目标和人力节奏拍板的，只剩下这 **6 组核心取舍**：

1. **产品命名、品牌视觉与发版策略**
   - 新产品对外叫什么（继续叫“星芒AI管理工具”，还是借大版本升级为“星芒 AI / 星芒工作台”？注意 Windows/Mac 内部安装身份仍锁死以保无缝覆盖）、视觉采用 `08-brand` 哪套方案、大版本号从 `1.0.0` 起跳还是 `0.3.0`？
2. **Orca 进阶能力的一期展示与裁剪边界**
   - 既然保留进阶能力让用户用上：像 **多 Agent 编排 / Worktree 隔离 / 内置浏览器 / 定时自动化 / Git & PR 评审 / 飞书+微信双遥控 / SSH 远端机 / 手机模拟器** 这些功能，哪些在一期默认显性展示在侧栏，哪些收进设置按需开启，哪些（比如 iOS/Android 模拟器、Jira/Linear、SSH 远端）直接裁剪减轻维护和签名面？
3. **新无限画布的定位与商业差异化增强（一期做到哪一步）**
   - 右侧同屏是“默认半屏展开”还是“一键侧拉/分屏切换”？
   - 针对电商客户反馈（`FB-001` 参考图+产品图生成宣传图）与本地能力：一期是否就内置 **电商双槽参考模板**、嫁接老星芒的 **本地 Real-ESRGAN 4 倍无损放大**、以及把 Rust 的 **零 FFmpeg 原生 MP4 拼片器** 接进来？
4. **`xm`（星芒站）vs `api`（历史站）双包的功能边界**
   - 两个站点安装包是否享受完全一致的新版 Orca + 新画布全部功能，还是 `api` 历史站只承接轻量维护或限制部分新能力（例如新画布/手机中继）？
5. **投入节奏与分期里程碑（先抢上市还是全装齐再发）**
   - **Windows 代码签名证书 + Apple Developer ID** 的采购时间点；
   - Windows Computer Use 的 Rust 重写（7~10 人天）、`xm-win-helper.exe` 原生探针替换 PowerShell、以及手机端（`Phase 0 局域网+飞书` → `Phase 1 PWA + relay.solov.cc` → `Phase 2 安卓 APK + iOS 商店`），哪几项放进 **V1.0 必带清单**，哪几项放进 **V1.1/V1.2 快速迭代**？
6. **老用户历史资产的衔接体验**
   - 老 `canvas-v2` 的 `.xingcanvas` 作品是一期“只读保留不删 + 提示导出”，还是同步做“双击/一键导入新无限画布”？老版聊天记录是否要迁入 Orca 的 Native Chat？

---

你可以先消化一下这份总账（尤其是最顶部那条 **3 处未提交工作区先备份** 的提醒）。准备好进入深度取舍时，直接输入 **`/grill-me`**，或者先告诉我你对上面某几项的直觉倾向，我们就一题一题把最终架构和分期施工图彻底敲定。

---

## 第 10 轮 · 用户（2026-12-21 15:47:29 +08:00）

1：星芒 AI  2：都要   3：右侧同屏是“默认半屏展开”还是“一键侧拉/分屏切换”这个我没理解，第二点可以，但是要看怎么适配。4：享受一致的。5：这点可能要往后挪等0.2.28版本出来再补。 6：不用，之前的基本上都是在本地吧。

### 助手回复（2026-12-21 15:47:30 +08:00）

收到，这 6 条拍板非常干脆！你已经把 **95% 的核心方向** 全部定死了。

针对你刚提到的两个关键点（**第 3 题的“右侧同屏交互”和 3 项适配怎么落地**，以及 **第 5 题往后挪到 `0.2.28` 之后会触发的 2 个硬门槛**），我先用白话和直观图示把底层逻辑讲透，再把完整分期蓝图收口，最后只剩 **3 个极简确认** 就能彻底定稿。

---

## 一、先拆清第 3 题：右侧同屏长什么样？3 项能力怎么无痛适配？

### 1. “默认半屏展开” vs “一键侧拉/分屏切换”是什么意思？

用屏幕实际画面一看就懂：

```text
【方式 A：默认半屏展开（一打开永远左右各占一半）】
+---------------------------+---------------------------+
| 左侧：星芒 AI 对话 / 终端  | 右侧：无限画布（永远开着）  |
| （14寸笔记本被挤得很窄）   | （就算只写代码也占一半屏） |
+---------------------------+---------------------------+

【方式 B：一键侧拉 / 分屏切换（推荐升级版：记忆上次布局）】
平时聊天/写代码（满屏宽敞）：        点顶部「画布」或让 Agent 画图时（右侧同屏滑出）：
+---------------------------------+  +--------------------+----------------------+
| 左侧：星芒 AI 对话 / 终端 / 浏览器|  | 左侧：星芒 AI 对话  | ←可拖宽→ 右侧：无限画布|
| （100% 完整视野，不吃画布内存）   |  | （左边提需求/跑任务）| （右边实时看图/改图） |
+---------------------------------+  +--------------------+----------------------+
                                     （还可一键「铺满全屏」，纯当画布工具用）
```

- **【推荐方案：方式 B + 记忆上次布局 + 首次双入口】**
  - **怎么运作**：软件打开后**记住用户上次关闭时的状态**——写代码/纯对话用户默认满屏工作台（省 300~500 MB 内存、13/14 寸笔记本不挤）；设计师/电商用户上次开着同屏或全屏画布，下次打开还是画布。
  - **同屏联动**：顶部/右侧常驻显眼的 **「无限画布」分屏按钮**，一键右侧滑出（中间分隔线自由拖比例，支持一键全屏）；更爽的是，当用户在左边聊天里说“帮我按这张参考图做一组电商海报”时，Agent 调画布 MCP，**右侧会自动展开画布现场把节点和图铺出来**，所见即所得。

### 2. 三项差异化增强怎么适配进新画布（不魔改源码、不留维护坑）

`infinite-canvas` 的底子很好，天生自带 `packages/plugin-sdk` 插件体系，三项都能**低侵入、模块化解耦**地接进去：

1. **电商“参考图 + 自有产品图”双槽宣传图节点（V1.0 就能上）**
   - **怎么适配**：不用改画布核心代码，直接写一个**星芒专属内置插件**，注册一个新的「电商宣传图」复合节点。节点卡片上清晰做出两个槽位：**「风格参考图」+「我的产品图」+ 一句话卖点**。
   - **底层机制**：点生成时，按老星芒已验证稳定的 `canvas-reference-order` 顺序把两张图贴上角色指令发给星芒主进程生图（同时套上从 Rust 吸收来的“扣费确认”防误点），生成完直接吐在画布里继续微调。
2. **本地 Real-ESRGAN 4 倍无损放大（V1.0 就能上）**
   - **怎么适配**：新画布图片节点的菜单里本来就有「超清放大」入口（原版是调收费云端模型）。我们把 `0.2.27` 现成的本地 ONNX 放大服务挂到宿主桥的 `upscale-local` 通道上，给用户两个按钮：**「免费本地 4 倍放大（不扣额度）」** 和 **「云端 AI 精修放大」**，零违和感。
3. **Rust 零 FFmpeg 原生 MP4 拼片器（建议放 V1.1 补齐）**
   - **怎么适配**：把未提交的 `crates/media` + `crates/native-media` 抽成一个 3~6 MB 的独立命令行工具 `xingmang-compose.exe` 放进安装包。画布里加一个「合成为完整视频」节点（或让左侧 Agent 一键调它），主进程传一份 JSON 分镜表（多段视频路径 + 中文描边字幕 + BGM），它直接调 Windows/macOS 系统硬件编码静默输出 MP4——**既免去 100 MB FFmpeg 包体，又完全规避 GPL 版权问题**。

---

## 二、再讲透第 5 题：“往后挪等 `0.2.28` 出来再补”背后的 2 个物理硬门槛

你想把采购证书、重写辅助程序、做独立手机 App 等重活先往后放，这个商业节奏很理性——先把核心产品跑出来最重要。但底层有 **2 条操作系统硬门槛**，必须提前知道因果，才不会发版当天踩雷：

1. **门槛 ①：Windows 没买代码签名证书前，千万别直接裸发 Orca 原版 `runtime.ps1`！**
   - **原因**：Orca 现役 Windows Computer Use 脚本（`runtime.ps1`）用了“PowerShell 现场编译 C# + **PPID 伪造冒充 `explorer.exe`**”，这是标准的木马逃逸行为特征。未签名直接发出去，**360 / 火绒 / Defender 极可能直接把整个安装包隔离报毒**，客服会炸锅。
   - **【推荐务实折中】**：V1.0 如果证书还没到位，**Windows 端 Computer Use 先在设置里做成「实验室功能（默认关闭）」**，或直接等拿证 + 7~10 天用 Rust 写完干净版 `xm-computer-use.exe`（去掉 PPID 伪造）再在 V1.1 全量开放。**其他所有功能完全不受影响。**
2. **门槛 ②：Mac 苹果公证（Apple Developer ID）的切换时机与 `0.2.28` 完美契合**
   - **底层逻辑**：Mac 上只要证书没变（继续用现役免费自签），老用户就能静默升级；**只有从“免费自签”切换到“Apple Developer ID 正式公证”的那一次**，系统才会拒绝自动更新，必须提前用旧自签发一版过渡引导包（比如 `0.2.28`）来提示用户拖一次公证 DMG。
   - **两种合法排法（二选一都顺）**：
     - **排法 1（最省事，推荐）**：如果 `0.2.28` 是你准备在老客户端线上发的一版，正好可以在 `0.2.28` 稳定后再采购 Apple Developer ID；或者 **星芒 AI 首版（V1.0）先继续沿用现有免费自签直接原地覆盖升级**（老 Mac 零阻力直接升上星芒 AI），等你拿到 Apple Developer ID 后，再发一版极轻引导热更切入永久公证。
     - **排法 2**：先发 `0.2.28` 埋好过渡引导卡片 → 采购 Apple Developer ID → 星芒 AI 首版（V1.0）一步到位直接以苹果公证签名发布。

*(另外，**独立手机 App + 公网中继 `relay.solov.cc`**、**`xm-win-helper.exe` 替换 PowerShell**、**Rust 零 FFmpeg 视频拼片器** 这三项完全没有物理前置阻塞，都可以干脆利落地放到 V1.1 / V1.2 迭代！)*

---

## 三、结合你刚拍板的 6 项，整理出的完整落地方案总表

### 已全部敲死的项
- **产品对外品牌名**：**星芒 AI**（底层 `package.json.name = "xingmang-ai-manager"`、`appId = "com.xingmang.ai.manager"` 锁死不动，确保 `0.2.27` 原地覆盖不掉登录、不双份安装；桌面/开始菜单快捷方式在安装脚本里原地平滑改名为 `星芒 AI`，Mac 用 `CFBundleDisplayName = "星芒 AI"`）。
- **Orca 进阶能力**：**全都要，零阉割**。用“自然分层展示”解决新手复杂度（核心对话/工作区/浏览器/画布/账号常驻主侧栏；Git/Worktree/多 Agent 在打开代码项目时自动呈现；飞书+微信遥控、SSH 远端、手机模拟器、Jira/Linear 放进「连接与扩展」按需一键开启，平时不占视线）。
- **双站策略（`xm` 星芒站 vs `api` 历史站）**：**100% 功能平权**，共享同一套星芒 AI 融合架构与全部新能力，仅在 6 个站点隔离切口（账号域、双线路、独立更新源、Ed25519 v2 分站签名、客服文档外链、零跨站露出）保持严格分离。
- **老数据与旧画布**：**不做自动迁移/导入工具**，严守“老目录零触碰、卸载零误删”红线，保障老客户本地文件 100% 安全。

### 推荐的分期路线图（先抢跑核心体验，再逐批补齐重型基建）

| 阶段 | 核心交付内容 | 解决什么问题 / 为什么放这一期 |
| :--- | :--- | :--- |
| **筹备（第 0 步）** | 物理备份并归档 `03-ai-manager-rust`（含 16 万行 `scratch/`）与 `xm-orca` / `<TEMP_ROOT>/` 原型；建干净的私有商用 Monorepo 底座 | 消除 20 万+ 行未提交代码随时丢失的风险，摆脱临时工作区与补丁队列 |
| **V1.0（星芒 AI 首版）** | ① 完整 Orca 全能力去云去品牌 + 4 处断链桩 + CI 防回流门禁<br>② `@xingmang/core`（保留 I1~I15 + 修完 20 文件 4 P0/5 P1 暗雷 + 吸收 Rust 整数计费/防误扣 `Review` 等 6 套纯算法）+ 原生 React 星芒面板<br>③ 右侧同屏新无限画布（清 12 家竞品 + 独立分区隔离 + 弹窗遮罩修复 + **电商双槽参考图插件** + **本地 Real-ESRGAN 4 倍免费放大** + 语音口述桥）<br>④ 保留本地离线语音（COS 按需下大模型 + 云端双模）与 `@anthropic-ai/claude-agent-sdk`（修完 8 坑）<br>⑤ 飞书 3 秒扫码 + 微信 iLink + 局域网手机配对；双站原地无缝覆盖 `0.2.27` | 一次性把“星芒账号商业闭环 + Orca 全套超能力 + 新无限画布（含电商痛点）”交到客户手里，不卡外部证书/备案周期 |
| **V1.1（安全与体验大升级）** | ① 采购并接入 **Windows 代码签名（+ 杀软白名单）+ Apple Developer ID 苹果公证**<br>② 上线干净的 Rust **`xm-computer-use.exe`**（剥离 PPID 伪造，全量开放 Win 桌面操控）与 **`xm-win-helper.exe`**（替掉 24~27s 慢 PowerShell，提速 100~500 倍）<br>③ 接入 Rust 零 FFmpeg **`xingmang-compose.exe`**，给画布和 Agent 加上“一键拼片 + 中文描边字幕 + BGM” | 彻底根治杀软误报、Mac 钥匙串弹窗与低配机卡顿，补齐视频成片最后一公里 |
| **V1.2（独立移动端公网生态）** | ① 优先上线 **Mobile Web / PWA + `relay.solov.cc`**（月成本 ~150~300 元，免应用商店审核，微信/手机浏览器扫码即用）<br>② 随后上线 **安卓官网直装 APK + iOS App Store / TestFlight**（过 ICP 备案 + 严格无充值入口合规 + `push.solov.cc` APNs 推送） | 打通客户“出门在外手机随时遥控电脑干活”的完整闭环 |

---

## 四、最后只剩 3 个小确认，定完即可封板总设计

你用一行简短回复就能全部拍完：

1. **右侧无限画布交互**：是否同意上面的 **【推荐：方式 B 一键侧拉同屏分屏 + 记忆上次布局 + Agent 画图时自动展开 + 支持一键全屏】**？（还是坚持每次打开都强制左右各占一半？）
2. **V1.0 证书与节奏衔接**：
   - **Mac 签名**：V1.0 是 **先沿用现有免费自签直接覆盖升上来**（V1.1 买了 Apple Developer ID 再切公证），还是 **等 `0.2.28` + 买完 Apple Developer ID 后，V1.0 直接带公证发**？
   - **Windows 电脑操控（Computer Use）**：如果 V1.0 发版时还没买 Windows 签名证书，是否同意 **先在 V1.0 里用干净 Rust 重写去掉 PPID 伪造**（或先做“默认关闭的实验室开关”防杀软报毒），等拿证后再默认全开？
3. **版本号与视觉风格**：新大版本是否直接定为 **`1.0.0`**，并沿用 `08-brand` 里现有定稿的星芒品牌视觉？（以及是否需要我现在先帮你把“3 处未提交工作区的安全备份命令清单”单独列出来？）

---

## 第 11 轮 · 用户（2026-12-21 15:51:43 +08:00）

还有一个重点的问题就是orca和新的画布怎么样无缝接入我们的中转站API？让用户不用费劲去设置。以及功能也都要适配。画布就这样布局吧？ 电脑操控先正常做，我到时候试试看再决定两个证书的事情。 3：版本号可以，品牌视觉需要优化。

> *[用户附带上传图片 1 张，已省略本机临时文件路径]*

### 助手回复（2026-12-21 15:53:33 +08:00）

这张截图发得太及时了，一下子把之前关于“布局”的唯一歧义彻底拉齐了！而且针对你最核心的问题——**怎么让 Orca 和新无限画布“登录即用、零配置”无缝接进星芒中转站，且全部功能都跑通**——我刚直接核对了三套源码的底层接口，下面给你一整套完整的底层打通方案。

---

## 一、先看截图：画布就按这个布局定版（顺手指出 4 处要优化的视觉/功能坑）

原来你说的“嵌在主窗口右侧”，就是截图里这种 **“最左侧统一导航条 + 右侧主内容区全幅承载无限画布（和工作台之间一键切换）”**，而不是把代码和画布强行挤成 50/50。**这个布局非常舒服、非常直观，完全可以就按这个定版！**

同时看着这张真机图，有两个非常好的修正收获：
1. **保留图里的 `创作` 页（`Agent 模式 / 图片 / 视频 / 音频`）**：之前以为它和对话重复，但看真实界面，“下午好，今天想要创作什么？”这种自然语言卡片入口对电商、设计等非技术客户极度友好，**应该保留并接上星芒中转**！（只在需要“一边跟 Orca 对话、一边看画布实时出图”时，多留一个可选的分屏小按钮即可。）
2. **截图里肉眼可见的 4 处原型问题，正好纳入正式版视觉与架构优化**：
   - **左右明暗撕裂**：最左图标栏 + 顶栏 + 底栏是纯白，画布主体是纯黑 → 正式版随新品牌视觉做**全局明暗主题同步**（统一深色或统一浅色，边框与底色无缝融合）。
   - **右上角 `离线模式·切换账号后仍可见`**：这是原型没接星芒账号体系的临时状态 → 正式版改为**按登录账号自动隔离画布空间**，去掉“离线模式”。
   - **画布右上角残留 `v1.1.0`、GitHub 图标、文档图标**：清掉上游标识。
   - **输入框里 `选择模型` 还是空的**：下面第二部分彻底解决这个问题。

---

## 二、核心解答：Orca + 新画布怎么“一次登录、零配置”无缝接星芒中转？

**总设计铁律（用户视角只需一步）**：
> 用户打开「星芒 AI」→ **登录星芒账号（或历史站账号）** → **结束。**
> 全程不需要填任何 URL、不需要复制一把 API Key、不需要自己新建渠道；API Key 明文永远只留在主进程加密内存里（绝不下发给画布前端）；线路 1 / 线路 2 自动测速切换时，Orca 工具和无限画布全部**实时无感跟着切**，底栏余额实时同步。

这套架构靠主进程里的 **`@xingmang/core`（星芒统一凭据与线路总控中心）** 同时向 **Orca** 和 **新无限画布** 供血，两条链路各自这样打通：

---

### 链路 1：Orca 全功能无缝接入星芒中转（3 个关键接缝）

查完源码有一个**极大好消息**：Orca 内部 99% 的 AI 能力——包括 **原生对话（Native Chat）、终端 Agent、多 Agent 编排、定时自动化、AI 自动写 Commit/PR/命名、飞书+微信遥控、内置浏览器 AI、电脑操控**——**底层都不是自己乱连官方接口，而是全部统一调本机安装的 Claude Code / Codex / Grok / Antigravity 来干活！** 全仓只有 **1 处例外**（云端语音转文字）。

因此，让 Orca 全部功能零配置走星芒中转，只需要精准打通这 **3 个接缝**：

1. **登录后后台自动签 Key + 写配置（复用 `0.2.27` 成熟引擎）**
   - 根据登录站点自动匹配对应分组：
     - 星芒站（`xm.solov.cc`）：自动对位 `Claude-MAX` / `GPT` / `Grok` / `Antigravity`；
     - 历史站（`api.solov.cc`）：自动对位 `Claude-MAX(不限客户端)` / `Codex_pro` / `grok-heavy`。
   - 装好工具或用户首次打开时，主进程自动签发对应分组 Key 并原子写入 `~/.claude/settings.json`、`~/.codex/{config.toml,auth.json}`、`~/.grok/config.toml`、`~/.antigravity/config.json`，自动填入当前最优线路地址（并保留我们刚查出的 4 个中转防 400 / 防 Grok 视频 3.84 美元白扣费护栏）。
2. **关掉 Orca 里 4 个会“顶掉星芒中转”的抢权开关（最关键！）**
   - **禁用 Orca 自己的多账号目录覆写**：关掉 `ClaudeProfileRouter` 覆写 `CLAUDE_CONFIG_DIR` 和 Codex 独立托管目录抢权，让 Orca 的所有功能（Native Chat、AI Commit、定时任务、终端）全部统一吃星芒写入的配置；同时把 Orca 与星芒对配置文件的写操作合并到同一把原子文件锁里，彻底杜绝并发写坏配置。
   - **净化环境变量防 401**：启动 `@anthropic-ai/claude-agent-sdk` 和各 CLI 前，强制清掉系统残留的 `ANTHROPIC_API_KEY`（否则 SDK 发 `x-api-key` 盖过 `Bearer` 导致 `new-api` 报 401）、强制关闭 `BEDROCK/VERTEX` 云开关、传真实 `claude.exe`（绝不传 `claude.cmd`）。
   - **屏蔽海外官方额度探测，改用星芒底栏余额**：关掉 Orca 后台偷查 `api.anthropic.com/api/oauth/usage`、`chatgpt.com/backend-api/wham/*` 等海外官方用量接口（国内必超时），额度与用量统一由底栏星芒实时计费条展示。
   - **收起官方 OAuth 登录入口**：把 Orca 原生弹出的“登录 Anthropic / OpenAI 官方账号”引导收进二级菜单「切换官方账号」，默认主路径只走星芒账号，防止客户误点卡死在海外登录页。
3. **打通 Orca 唯一的外置 API —— 云端语音转文字**
   - 改造 `cloud-transcription-target.ts`，删掉硬编码的 `api.openai.com` 和 `api.groq.com`：默认走**免费的本地离线语音（`SenseVoiceSmall`）**；用户若切换为云端高精度语音，则由主进程直接用星芒账号 Key 转发到星芒中转 `/v1/audio/transcriptions`。

---

### 链路 2：新无限画布（`infinite-canvas`）无缝接入 + 四大创作模式全适配

查完 `infinite-canvas` 源码，发现它的底子极其干净——原版天生就把“模型来源”和“模型调用”抽成了两个标准插件口：**`ChannelAdapter`**（模型目录）和 **`ModelAdapter`**（文字 / 生图 / 视频 / 音频执行）。这让我们根本不用魔改画布页面，只要在宿主层替换这两个适配器，就能实现**完全无感对接**：

```text
画布前端（零 Key、零渠道设置，只看“模型下拉菜单”和“开始创作”）
        │  通过隔离 IPC 传：模型名 + 提示词 + 本地素材 ID
        ▼
主进程「星芒画布适配桥」（替换 ChannelAdapter + ModelAdapter）
        ├── 自动拉取星芒账号可用分组 & 模型 → 填满画布「选择模型」菜单
        ├── 复用老星芒 ChatCredentialCoordinator → 按分组静默签/缓/换 Key（不暴明文）
        ├── 复用老星芒 relay-line-fetch → 自动线路1/线路2切线 + 代理绕过 + Fake-IP放行
        └── 按模型协议分发给中转站 → 生成完自动扣费刷新底栏余额 + 落盘到本账号目录
```

具体到截图里 **4 大创作模式 + 节点工具** 的精确协议适配：

| 功能模块 | 原版画布怎么做 | 适配星芒中转站（`xm` / `api`）的精确做法 |
| :--- | :--- | :--- |
| **1. 模型菜单（干掉手动配渠道）** | 让用户自己去设置里填渠道 URL、API Key、手动勾选模型 | **直接隐藏手动配渠道入口**。登录后主进程自动按星芒分组（对话/图片/视频/音频）拉取该账号有权限的模型清单，按中文分类直接填进图里的 `选择模型` 下拉框，开箱即选。 |
| **2. `Agent 模式`（对话 / 先出卡片再生成 / 画布 Copilot）** | 调 OpenAI `/v1/responses`、`/v1/chat/completions`、Anthropic `/v1/messages`、Gemini `/v1beta` | 主进程 `ModelAdapter.generateText / fetchText` 自动按模型类型路由到星芒中转对应端点（`new-api` 和 `sub2api` 现成全兼容），参考图由主进程自动压缩编入多模态消息，并在“确认生成卡片”环节套上**防误扣费核对**。 |
| **3. `图片创作`（文生图 / 局部重绘 / 扩图 / 电商双槽参考图）** | 原版把 Gemini 走 `/v1beta:generateContent`，GPT/Flux 走 `/v1/images/*` | **这里藏着一个大坑已提前排雷**：星芒中转在 `0.2.27` 实测里，Gemini 图片模型与参考图编辑走的是 **`/v1/chat/completions`**，GPT Image / Flux / Seedream / 即梦走 **`/v1/images/generations` 和 `/edits`**！<br>→ 直接在主进程 `ModelAdapter.generateImages` 里复用 `0.2.27` 踩平无数坑的 `ai-image-service.ts` 协议分发器，**既 100% 适配星芒中转，又无缝承接电商“参考图+产品图”双槽节点和免费本地 4 倍放大**！ |
| **4. `视频创作`（文生视频 / 首尾帧 / 多图参考 / 抽帧）** | 内置了 OpenAI Videos、MiniMax、Kling、Seedance、Vidu、Wan、Grok2API、Veo 等多套脚本，且部分要求用户自配 S3 图床 | 主进程 `ModelAdapter.createVideoTask / queryVideoTask` 建一套**星芒中转协议路由表**：<br>① 站上已按标准 `/v1/videos` 封装的模型（Grok 视频、MiniMax H3、Sora 等），直接走 `0.2.27` 的 `ai-video-service.ts`（自带写前落盘防重复扣费、120MB 大素材上传超时保护、Clash Fake-IP 放行、签名过期自动回退 `/content` 下载）；<br>② 站上走透传原生协议的视频模型（如 Kling / Veo / Seedance 等），由主进程执行对应的内置协议适配器；<br>③ **彻底去掉 S3 图床配置要求**——参考图直接由主进程以 multipart/base64 发给中转站，不麻烦用户。 |
| **5. `音频创作`（TTS 配音 / 音效）** | 原版调标准 `POST /v1/audio/speech`（可选音色/语速/情感指令） | **做“按中转站能力自动显隐”机制**：主进程走 `ModelAdapter.generateAudio` 对接星芒中转 `/v1/audio/speech`；如果当前站点后台已上架音频模型，就自动亮出「音频创作」Tab 和模型；**如果后台暂未上架音频模型，就自动隐藏该 Tab**，绝不让客户点进去看到空菜单报错——未来后台一上架，客户端免升级自动生效！ |
| **6. 画布 ↔ Orca 联动（13 个 MCP 工具）** | 原版要用户手动跑 `npx @basketikun/infinite-canvas` 配 MCP | 主进程直接把画布的 13 个 MCP 工具注册进 Orca 共享本地 MCP 服务，**0 配置打通**。用户在工作台让 Claude/Codex 帮做电商图、拆短剧分镜，Agent 可直接读写右侧画布、调星芒中转出图。 |

---

## 三、其余 3 项拍板同步登记

- **画布布局**：已锁定为截图的 **「最左统一导航条 + 主区全幅无限画布（保留 `画布 / 创作 / 资产 / 素材` 四视图 + 支持按需与工作台一键切回/分屏）」**。
- **Windows 电脑操控 & 两个证书**：已锁定——**V1.0 正常把电脑操控先做出来**，等你拿真机实测体验和杀软反馈后，再最终决定 Windows 代码签名证书与 Apple Developer ID 的采购时机。（小建议：做电脑操控时，至少把原版 `runtime.ps1` 里最招杀软拦截的 PPID 伪造那一段先剥离，这样你实机测出来的结果最接近真实商用体验。）
- **版本号与品牌视觉**：大版本号定为 **`1.0.0`**，产品名 **`星芒 AI`**；**品牌视觉列为独立优化项**（重点解决截图里左白右黑割裂、统一明暗主题、升级星芒 AI 1.0 全新视觉与图标，不直接生搬旧稿）。

---

## 四、最后只核对 1 个中转站业务现状，即可进入下一阶段

为了把画布协议表一次写准，只需要顺口确认一下你两个线上中转站（`xm.solov.cc` 和 `api.solov.cc`）目前的模型现状：
- **除了现役 `0.2.27` 已经在跑的聊天、图片（Gemini/GPT/Flux/即梦等）和视频（Grok/MiniMax）外，站上目前是否还上架了「音频/TTS 模型」或其他视频模型（比如 Sora / Veo / 可灵 Kling / Seedance）？**

确认完这一点，整套《**星芒 AI 1.0**》的产品与技术总蓝图就 **100% 闭环定稿**了。你接下来想先做哪一步？
- **A**：先把那 **3 处未提交高危工作区**（`03-ai-manager-rust`、`xm-orca`、`<TEMP_PROTOTYPE>/product`）安全备份归档，然后直接落一份可执行的《星芒 AI 1.0 总体架构、视觉方向与分期施工蓝图》；
- **B**：先一起定一下 **星芒 AI 1.0 的全新品牌视觉风格方向**（配色、明暗策略、主视觉调性），再进入建仓开工。

---

## 第 12 轮 · 用户（2026-12-21 16:04:45 +08:00）

后续都会上「音频/TTS 模型」或其他视频模型

### 助手回复（2026-12-21 16:04:46 +08:00）

收到！这句话非常关键——既然两个中转站后续都会陆续上架**音频/TTS 模型**和**更多新视频模型（Sora / Veo / 可灵 / Seedance / Vidu / 万相等）**，那我们绝不能把模型名单写死在客户端代码里，否则以后后台每上个新模型就得催客户重装一次软件。

---

## 一、针对“持续上新音视频模型”的终极适配设计：云端能力表 + 零升级自动生效

我们采用 **「主进程内置全协议库 + 云端轻量能力表驱动」** 的架构：

1. **主进程固化全部主流协议适配器（一次装齐，安全无注入风险）**
   - 直接吸收 `infinite-canvas` 现成的全套协议引擎（OpenAI `Chat / Responses / Images / Videos / Audio Speech`、Anthropic `Messages`、Gemini `Text / Image / Video`、Grok、MiniMax/Hailuo、可灵 Kling、Seedance、Vidu、万相 Wan），外加老星芒 `0.2.27` 踩平真机坑的**防重复扣费落盘、120 MB 大素材上传超时补偿、Clash Fake-IP 放行、签名过期自动回退 `/content`** 全部套在外面；
   - **安全加固**：把画布原版的“动态执行协议脚本”改成主进程编译固化的**只读内置协议库**，严禁外部任意代码注入，同时遵守 I15 红线（API Key 永不离开主进程）。
2. **云端轻量 `model-capabilities.json` + 自动探测（后台一上新，客户端免升级自动亮灯）**
   - 沿用老星芒 `service-status.json` 的静态托管模式，在 `xm` / `api` 两站各挂一份极轻的**模型协议映射表**（标明某模型或分组属于文字/图片/视频/音频、对应走哪套内置协议、支持哪些分辨率/时长/音色参数，客户端带本地兜底默认值）；
   - **实际运营效果**：
     - 现阶段中转站还没上音频模型时，客户端按账号拉取 `/v1/models` 发现无音频模型 → 自动先隐藏「音频创作」Tab（防止客户点进空菜单报错）；
     - 以后你在 `xm.solov.cc` 或 `api.solov.cc` 后台一上架 TTS 或可灵/Veo/Seedance → **只需往静态 JSON 里加一行配置，全网老客户端不用发新版，自动刷新后立刻亮出「音频创作」Tab 和新视频模型，点就能用、正常扣费！**

---

## 二、《星芒 AI 1.0》最终定稿总清单（全部决策已 100% 收口）

| 维度 | 最终拍板结论 |
| :--- | :--- |
| **产品身份与升级** | 对外品牌 **「星芒 AI」**，大版本号 **`1.0.0`**；底层锁死 `xingmang-ai-manager` / `com.xingmang.ai.manager` 与 `perMachine`，支持 `0.2.27` **双站（`xm` / `api`）功能 100% 平权原地覆盖升级**；老画布/老聊天本地文件**零删除、不做迁移**。 |
| **仓库与底层架构** | 建**独立私有商用 Monorepo**：基于 Orca `v1.4.316` 彻底去上游云/遥测/品牌（保留 4 处防断链桩 + CI 防回流门禁）+ 零依赖 `@xingmang/core`（修完 20 文件 4 P0/5 P1 暗雷 + 吸收 Rust 整数计费/一次性 `Review` 防误扣等 6 套纯算法）+ 原生 React 星芒业务面板（废除外挂浮窗与 11 层 `.patch`）。 |
| **Orca 进阶能力** | **全量保留零阉割**（含 `@anthropic-ai/claude-agent-sdk` 修 8 坑、本地离线语音 + COS 按需大模型 + 星芒云端双模、飞书+微信遥控、多 Agent、浏览器、模拟器、远端等）；通过自然分层展示不让新手眼花；全部 AI 功能经 `@xingmang/core` 自动走星芒中转。 |
| **新无限画布** | **主窗口最左导航条 + 右侧全幅无限画布**（保留 `画布 / 创作 / 资产 / 素材` 四视图 + 可选工作台分屏）；彻底清掉 12 家竞品赞助商与上游标识；零配置接星芒中转（动态能力表自动支持未来新音频/视频模型）；V1.0 同步带 **电商双槽参考图节点** + **免费本地 Real-ESRGAN 4 倍放大** + **13 个 MCP 工具直通 Orca Agent**。 |
| **电脑操控与证书** | V1.0 **正常做完 Windows/Mac 电脑操控**（同步剥离 Windows 端 PPID 伪造木马特征），等你真机实测体验与杀软表现后，再拍板 Windows 代码签名证书、Apple Developer ID 切换时机与 `0.2.28` 衔接节奏。 |
| **视觉与后续迭代** | **品牌视觉独立升级优化**（消灭原型左白右黑割裂，定一套全新统一的星芒 AI 1.0 视觉规范）；Rust 零 FFmpeg 视频拼片器（`xingmang-compose.exe`）、`xm-win-helper.exe` 原生提速探针、以及独立手机 App（先 PWA + `relay.solov.cc`，后安卓 APK + iOS 商店）按 V1.1 / V1.2 平滑迭代。 |

---

## 三、接下来从哪一步动手？

现在整张蓝图已经没有任何模糊地带了。你告诉我先做哪一步（可单选或多选）：

1. **先做安全备份 + 落盘规格书（强烈推荐第一步）**：我先帮你把 3 处 0 提交高危目录（`03-ai-manager-rust` 含 `scratch/`、`xm-orca`、`<TEMP_PROTOTYPE>/product`）**只拷不删**地物理归档到非 C 盘（如 `<WORKSPACE_ROOT>/archive/20261221/`），同时把上面整套方案写成一份可直接给开发/AI 按图施工的正式《星芒 AI 1.0 架构与实施总方案》文档。
2. **先打磨「星芒 AI 1.0」全新品牌视觉方案**：一起定主色系、深浅双主题统一规范、主界面与画布融合样式、以及新 Logo/图标方向。
3. **直接确定新 Monorepo 落盘路径**（例如 `<WORKSPACE_ROOT>/xingmang-ai`）并准备启动一期骨架搭建。

---

## 第 13 轮 · 用户（2026-12-21 16:06:16 +08:00）

然后需要你启动那个访谈再访谈一次，然后访谈完成再用大型项目跑一次全面的复核

### 助手回复（2026-12-21 16:06:17 +08:00）

好，我们现在正式开始 **深度取舍访谈（共 2~3 轮，只抠真正还没定死的商业、风控、体验与工程关键边角，绝不重复已拍板的项）**。访谈全部敲定并收敛后，再立刻跑一轮多视角全面复核（到时你也可以直接触发 `/boost` 或由我直接派多路对抗审查蜂群做全盘排雷）。

先来 **第 1 轮（4 题）：聚焦商业入口、账号边界、防误扣费与品牌视觉方向**。

#### 交互式访谈问卷与用户回复

**Q1. 【第1轮 1/4】新客户第一次装好打开「星芒 AI 1.0」，应该用哪种冷启动门禁？**
- (Recommended) 强登录门禁：首次打开先走星芒登录/注册/找回密码页，登完再进工作台与画布（零空状态报错、商业闭环最稳）
- 先逛后登：允许未登录直接进入本地工作台和空白画布，点击任何 AI/配置能力时再弹窗要求登录
- 登录门禁 + 允许“跳过登录以本地免费工具模式进入”（仅看代码/跑普通终端，不启用中转 AI）
> **用户选择/回答**：(Recommended) 强登录门禁：首次打开先走星芒登录/注册/找回密码页，登完再进工作台与画布（零空状态报错、商业闭环最稳）

**Q2. 【第1轮 2/4】除了星芒账号自动托管外，是否还保留“手动填 Key”或“切回官方账号”的口子？**
- (Recommended) 默认全走星芒账号自动托管；在二级设置里保留「切回官方 Claude/Codex 账号」入口（兼顾自带官网订阅的硬核老客，主界面不干扰新手）
- 完全对标 0.2.27：同时保留「星芒账号登录」「手动粘贴 API Key」「切回官方账号」三种模式
- 极致收敛：只认星芒/历史站登录账号，彻底移除手动粘贴 Key 与官方账号入口（客服成本最低）
> **用户选择/回答**：(Recommended) 默认全走星芒账号自动托管；在二级设置里保留「切回官方 Claude/Codex 账号」入口（兼顾自带官网订阅的硬核老客，主界面不干扰新手）

**Q3. 【第1轮 3/4】面对生视频或 Agent 自动批量画图等高消耗动作，防客户误扣费的护栏选哪一档？**
- (Recommended) 分级防呆：普通对话/单张出图直接执行；高单价或批量动作（生视频、批量出图、左侧 Agent 经 MCP 自动操作画布生成）必弹预估费用确认卡（可勾“本次会话免确认”）
- 全量防呆：画布里每一次生图、生视频、生音频前都强制先弹一次确认卡（零误扣，但连续创作略打断心流）
- 无弹窗直出 + 余额阈值急刹（仅当余额不足或 1 小时消费突增超过基线时强制暂停提醒）
> **用户选择/回答**：(Recommended) 分级防呆：普通对话/单张出图直接执行；高单价或批量动作（生视频、批量出图、左侧 Agent 经 MCP 自动操作画布生成）必弹预估费用确认卡（可勾“本次会话免确认”）

**Q4. 【第1轮 4/4】针对「星芒 AI 1.0」全新品牌视觉优化，默认色调和明暗策略更倾向哪一种？**
- (Recommended) 深色专业优先：默认沉稳暗夜灰黑基底 + 星芒低饱和质感强调色，彻底消灭截图里的左白右黑割裂，同时完整支持一键切浅色
- 现代极简浅色优先：类似 Apple/Linear 浅灰白通透质感，默认全端浅色（含画布同步浅色），支持一键切深色
- 默认跟随 Windows/macOS 系统外观，强约束导航栏 + 工作台 + 画布三层明暗永远同步
- 先暂缓视觉拍板：先定功能架构，后面你给参考图/设计方向我们再专项定视觉稿
> **用户选择/回答**：(Recommended) 深色专业优先：默认沉稳暗夜灰黑基底 + 星芒低饱和质感强调色，彻底消灭截图里的左白右黑割裂，同时完整支持一键切浅色


### 助手回复（2026-12-21 16:07:56 +08:00）

第 1 轮已全部锁死（强登录门禁 + 星芒为主/二级留官方账号 + 分级防呆确认卡 + 深色专业优先双主题同步）。

现在进入 **第 2 轮（4 题）：聚焦仓库演进策略、多账号与防爆 C 盘存储、新客首登装机体验、以及高权限安全护栏**。

#### 交互式访谈问卷与用户回复

**Q1. 【第2轮 1/4】新私有商用仓建起来之后，未来打算怎么跟进上游 Orca 和新无限画布的更新？**
- (Recommended) 里程碑挑拣同步：独立私有 Monorepo，星芒核心与上游 Orca/画布保持清晰边界，每季度人工挑选上游高价值新特性和安全补丁合入（兼顾商用自主与上游红利）
- 彻底买断分叉：基于 Orca v1.4.316 和 infinite-canvas v1.1.0 深度自由改造，未来不再同步上游（短期改动最自由，但长期全部维护和适配自担）
- 高频紧追上游：强约束尽量不改上游源码，每两周同步一次 Orca 新版（能紧跟最新功能，但极易重演之前 11 层 .patch 的维护泥潭）
> **用户选择/回答**：不用私有仓，就在原仓，前期以1为主，后期走向2（或者前期3然后2最后1的思路）

**Q2. 【第2轮 2/4】无限画布会产生大量高清图片和视频文件，多账号隔离与本地磁盘防爆 C 盘怎么定？**
- (Recommended) 严格按账号隔离（切换账号不串画布/作品防泄密）+ 默认引导把视频/大图素材存到非 C 盘（并支持在设置里一键换存储目录）
- 本机画布库共用（同一台电脑切不同星芒账号都能看同一批本地作品）+ 支持自定义大素材存储目录
- 严格按账号隔离 + 沿用默认系统目录（仅当 C 盘空间低于阈值时弹出清理或迁移提示）
> **用户选择/回答**：(Recommended) 严格按账号隔离（切换账号不串画布/作品防泄密）+ 默认引导把视频/大图素材存到非 C 盘（并支持在设置里一键换存储目录）

**Q3. 【第2轮 3/4】新客户第一次登录「星芒 AI 1.0」后，底层 CLI 工具（Claude Code / Codex / Grok）应该按什么节奏安装？**
- (Recommended) 零等待进主界面 + 按需一键安装：登录后秒进工作台和画布（画布创作立即可用），首次点用 Claude/Codex/Grok 时再走星芒国内镜像一键安装（不阻塞首启、不强塞多余工具）
- 登录后秒进主界面 + 后台静默预装主力工具：用户先用画布或浏览时，后台自动用国内镜像静默装好最常用的 Claude Code 和 Codex
- 新手向导一键全装：首次登录后弹出安装向导，默认勾选帮客户一次性装完 Node + Claude Code + Codex + Grok，装好再进主界面
> **用户选择/回答**：(Recommended) 零等待进主界面 + 按需一键安装：登录后秒进工作台和画布（画布创作立即可用），首次点用 Claude/Codex/Grok 时再走星芒国内镜像一键安装（不阻塞首启、不强塞多余工具）

**Q4. 【第2轮 4/4】面对电脑操控（Computer Use）、飞书/微信远端遥控等高权限能力，安全防误触与客服排障选哪一档？**
- (Recommended) 显式开启 + 敏感窗口黑名单 + 三合一脱敏诊断：电脑操控与飞书/微信遥控首次需用户点开授权，默认屏蔽微信/支付宝/网银/密码管理器等窗口防 Agent 误触；提供一键复制全量脱敏诊断包（星芒+Orca+画布三合一，绝不含 Key）给客服
- 企业级严控：除上述保护外，电脑操控与远端遥控涉及删文件、改系统配置、发消息等敏感动作时均强制弹窗二次确认，并落盘可回查操作日志
- 极速零打扰：不做额外窗口黑名单和首次确认弹窗，追求最顺滑的自动化体验（仅保留脱敏诊断导出）
> **用户选择/回答**：(Recommended) 显式开启 + 敏感窗口黑名单 + 三合一脱敏诊断：电脑操控与飞书/微信遥控首次需用户点开授权，默认屏蔽微信/支付宝/网银/密码管理器等窗口防 Agent 误触；提供一键复制全量脱敏诊断包（星芒+Orca+画布三合一，绝不含 Key）给客服


### 助手回复（2026-12-21 16:12:25 +08:00）

第 2 轮收口非常漂亮！而且针对你选的 **「就在原仓 `03-ai-manager`（`xufei5620/xingmang-ai-manager`）推进，前期里程碑挑拣同步 → 后期按需买断自研」**，我顺手核查了一下仓库状态，挖出一个必须拍板的关键事实：

> **核实结果**：`xufei5620/xingmang-ai-manager` 目前在 GitHub 上是 **`PUBLIC` 公开仓**；好消息是 Orca 和 `infinite-canvas` 都是 **MIT 协议**（商用、改造均合法，只需保留版权声明），但公开仓意味着你的商用融合代码与 CI 免费算力之间有一个直接取舍。

下面进入 **第 3 轮（最后一轮，4 题）**：把仓库公开/私有取舍、商业模板扩展、COS 流量防刷、以及 `0.2.28` → `1.0.0` 灰度切换全部敲死；答完这一轮，我就立刻启动**多视角对抗审查蜂群**，按大型项目规格对整套定稿蓝图做一次无死角全面复核！

#### 交互式访谈问卷与用户回复

**Q1. 【第3轮 1/4】原仓 xufei5620/xingmang-ai-manager 目前是 PUBLIC 公开仓，仓库可见性与分支演进怎么选？**
- (Recommended) 原仓先建 v1-orca 分支开发（main 留给 0.2.28 维护），发 1.0 正式版前再决定是否转 Private（避开现在切私有影响免费 Mac/Win CI，同时上线前锁住商业代码防竞品 1 小时克隆换皮）
- 立刻转 Private 私有仓（彻底保护商业代码与电商/画布增值能力；CI 用付费额度或自建本机 Mac/Win runner）
- 长期保持原仓 PUBLIC 公开（继续享受 GitHub Actions 免费无限 Win/Mac 构建，严格保留上游 MIT 声明，靠中转服务与客户运营建立壁垒）
> **用户选择/回答**：1，但是不锁仓，换皮要确保功能完善，尤其是orca

**Q2. 【第3轮 2/4】像电商“参考图 + 产品图”这类商业垂直场景，V1.0 要不要直接做成后台可热更的模板引擎？**
- (Recommended) 做成通用“星芒场景模板引擎”：V1.0 首批内置电商双槽宣传图模板，支持后台挂静态 JSON 免升级热更新（以后随时上小红书封面、跨境主图、短剧分镜等）
- V1.0 先做单个写死的「电商双槽宣传图」内置节点，等跑出真实客户复购后再在 V1.1 抽象成通用模板引擎（一期工期最省）
- 暂不单做双槽模板节点，V1.0 先用画布原生多图引用 + 预设提示词库顶上
> **用户选择/回答**：(Recommended) 做成通用“星芒场景模板引擎”：V1.0 首批内置电商双槽宣传图模板，支持后台挂静态 JSON 免升级热更新（以后随时上小红书封面、跨境主图、短剧分镜等）

**Q3. 【第3轮 3/4】本地离线语音的 241 MB 大模型文件（SenseVoiceSmall 等），国内高速下载和防盗刷选哪种托管？**
- (Recommended) 复用 0.2.27 现有防刷票据机制：离线语音 241MB 大模型放星芒 COS 私有桶，仅向已登录活跃账号签发短时下载链接（R2 兜底），国内满速且防竞品刷爆流量费
- 挂公共 Cloudflare R2 公开桶（零出口流量费）走自定义加速域名，省去票据鉴权开发
- V1.0 先留镜像配置口子，离线语音模型先走 HF 国内镜像源，等客户下载量上来再迁自家存储
> **用户选择/回答**：第二个能让国内直连的客户下载吗？

**Q4. 【第3轮 4/4】「星芒 AI 1.0」开发完成后，从 0.2.27/0.2.28 老客户端切到 1.0.0 采用哪种发布节奏？**
- (Recommended) 灰度通道先行 + 官网并行下载：1.0.0 先推独立测试通道给种子客户 + 挂官网下载页让老客自愿覆盖尝鲜（重点实测 Windows 电脑操控杀软表现、双站原地升级与新画布中转），稳跑 1~2 周再全量自动推送给 0.2.27/0.2.28 老客
- 仅用内部测试通道小范围灰度 3~5 天，验证无阻断 Bug 后直接切主通道全量推送老客户
- 一步到位：自测通过后直接合入主通道全量推送 1.0.0（上线最快，但首日客服承压最大）
> **用户选择/回答**：仅用内部测试通道小范围灰度 3~5 天，验证无阻断 Bug 后直接切主通道全量推送老客户


### 助手回复（2026-12-21 16:17:09 +08:00）

第 3 轮已全部锁死（原仓公开演进 + 换皮零破坏 Orca + 云端热更场景模板引擎 + 内部灰度 3~5 天后全量推送），关于 **R2 自定义域名国内直连下载** 我也已同步核验了底层代码（确认 Orca 语音下载器原生支持 `HTTP Range 206` 断点续传，复核报告里会一并给出实测级结论）。

我现在已并行派出 **6 路多视角对抗审查专家**（架构风控官、极简架构师、务实技术总监、源码细节审计员、TRIZ 矛盾破局专家、普通客户与客服视角）围绕你刚锁定的完整《星芒 AI 1.0》方案展开全面复核，全部完成后我立刻为你汇总出最终的**全面复核与排雷总报告**。

### 助手回复（2026-12-21 16:27:35 +08:00）

三轮访谈已全部锁定，随后我并行启动了 **6 路多视角对抗专家**（敌意架构风控官、极简主义架构师、务实技术总监、逐行源码细节审计员、TRIZ 矛盾破局专家、普通客户与一线客服视角）并对照 `0.2.27` / `Orca v1.4.316` / `infinite-canvas v1.1.0` 真实源码交叉核验完毕。

---

## 一、全面复核总裁决

**商业方向与技术路径完全成立，但 6 路专家交叉揪出了 6 颗“如果不提前拆弹、上线 24 小时内极易引爆客诉或事故”的真实暗雷。** 好消息是：**所有 6 颗雷都可以在不推翻你任何一条已锁定需求的前提下，用精确的工程机制彻底拆掉。**

---

## 二、先直答你刚才的追问：R2 自定义域名能让国内直连下 241MB 语音模型吗？

**先给结论：能直连，但绝不能拿它单独当中国大陆主力源！** 实测底层事实与源码核查结果如下：

1. **网络现实**：Cloudflare R2 公开桶绑你自己的域名（不走被墙的 `*.r2.dev`），国内确实**可以直连**；但 CF 无大陆免费节点，电信/联通晚高峰跨海极易掉到 **30~300 KB/s**，下完 `SenseVoiceSmall`（240.98 MiB）要等 **20~60 分钟**且频繁断流。
2. **源码新挖出的 4 个代码级暗坑（直接挂 R2 必踩）**：
   - **跨次重试清零（致命）**：[speech-model-http-download.ts](<upstream-orca>/src/main/speech/speech-model-http-download.ts#L152-L251) 虽然单次下载内支持 `HTTP Range 206` 断点续传，但外层 [model-manager.ts](<upstream-orca>/src/main/speech/model-manager.ts#L169) 每次重启/重试都会执行 `rmSync` **直接删掉已下 220 MB 的暂存文件**！必须改为保留 `.part` 续传。
   - **藏着第二个 HuggingFace 下载点**：[speech-vad-model.ts](<upstream-orca>/src/main/speech/speech-vad-model.ts#L13-L17) 会在下完主模型后静默去 HF 下 `silero-vad-v6.2-F32.gguf`（1.24 MB）→ 必须一并镜像或直接随包内置 1.24 MB。
   - **缺少防错位请求头**：未设 `Accept-Encoding: identity`、`Cache-Control: no-store` 与 `If-Range`，且退避重试总计仅 7 秒，还漏掉了中国大陆高频 TLS/代理错误码。
   - **Windows 中文目录漂移**：见下文雷弹 4，需同步修掉 `C:\ProgramData\Orca\` 写死路径。
3. **两个“零折中”推荐方案（都比纯 R2 好 10 倍，且全部强制硬编码 SHA-256 校验防投毒）**：
   - **方案 A（最稳商用，强烈推荐）**：直接复用 `0.2.27` 现成写好的 [desktop-bucket-ticket.ts](electron/desktop-bucket-ticket.ts)（`docs-new/docs-sub.solov.cc/api/bucket-ticket`，仅给有余额登录账号发 6 小时临时链接）走 **腾讯云 COS 私有桶**为主（国内 5~15 秒满速，本地永久缓存只下一次，**每付费客户终身成本仅 ¥0.08~0.12**，1 万人总共约 ¥1,000，且 0 盗刷风险），**R2 自定义域名（补齐跨次 `.part` 续传 + 多片并发）作海外与降级兜底**。
   - **方案 B（极致 ¥0 流量费）**：R2 仅存 2 KB Ed25519 签名清单，241 MB 开源权重优先走 **ModelScope（魔搭阿里云国内高速 CDN，10~50 MB/s 免费）** + 硬编码 SHA-256 逐字节校验防篡改，异常时自动跨源无损续传切到 **R2 自定义域名**。

---

## 三、六路对抗复核揪出的 6 颗核心暗雷与精确拆弹方案

### 雷弹 1【P0 商业/法务】：PUBLIC 公开仓的「DMCA 端仓停摆风险」与「1 小时克隆换皮」
- **复核挖出的致命风险**：
  1. 你锁定保留 **PUBLIC 公开仓**，同时方案里包含 **无视 `@anthropic-ai/claude-agent-sdk` 专有条款 + 内置微信 iLink 协议**。把这两块明文跟 `publish-release.yml`、`service-status`、`rollback-release` 绑在同一个公开 GitHub 仓里，**一旦吃一次 DMCA 投诉封仓，你的全网发版和线上紧急回滚开关会瞬间瘫痪**！
  2. 商业护城河（电商双槽精选配方、模型能力表、新品牌精装皮）如果直接进公仓，同行 1 小时就能克隆换域名上线。
- **不推翻“不锁仓”的 TRIZ 拆弹方案**：
  1. **引擎开源、商业“燃料”全部抽离出公仓**：公仓只留通用渲染器、协议骨架和 1 个基础 Demo；精选电商/小红书场景模板、Prompt 配方、模型能力路由表全部改为**登录后凭星芒账号从服务端签发拉取**，且模板绑定「星芒逻辑能力 ID」（如 `xm.ecom.promo.v1`）而非裸模型名——竞品把公仓 100% 克隆走，编出来也是“没油、没配方、空模板”的空壳！
  2. **品牌精装视觉与法务敏感适配外置注入**：精装品牌包在受保护的 `publish-release` 审批期从极小私有存储拉取注入；给 `service-status.json` 和 `rollback-release` 留一套**可脱离 GitHub 本地 10 分钟独立执行的离线应急脚本 + 私有镜像备份**，封仓也不影响线上止血。
  3. **公开仓 ≠ 免费商用**：第三方 `vendor/orca` 与 `vendor/infinite-canvas` 完整保留 MIT LICENSE/NOTICE；星芒自研目录明确标注 Source-Available（可审计，禁止商用换皮及对接第三方中转）。

---

### 雷弹 2【P0 发版生存线】：「3~5 天仅内部灰度 → 100% 全量推老客」的核弹级爆炸半径
- **复核挖出的致命风险**：
  1. 内部员工电脑干净、没装 360/火绒、熟悉技术概念，**仅内部测 3~5 天根本测不出老机/杀软/小白恐慌崩溃**；
  2. 仓库文档 [SERVICE-STATUS.md](docs/SERVICE-STATUS.md#L94-L95) 明文记载 **“往回装（rollback）从未真机演练过”**；更致命的是如果 1.0 在某批老机器上启动即白屏/闪退，客户端跑不到读 `service-status.json` 就死了，远端回滚救不了“砖机”；
  3. 250~400 MB 全量安装包若 100% 老客在 3 小时检查周期内同时拉取，极易打爆 `xm-direct.solov.cc` 洛杉矶反代带宽。
- **不拖慢节奏的 TRIZ 拆弹方案**：
  1. **3~5 天内测期必须硬塞 5~10 位真实非技术客户盲测**（覆盖 360/火绒、C 盘吃紧老 Win 机、Mac 机），不许口头指导，录屏修完所有卡点再发。
  2. **1.0 最顶层加「启动崩溃安全舱（Boot Sentinel）」**：在加载任何 Orca / 画布 / 原生模块之前记 `boot-attempt.json`；连续 2 次未撑过首屏健康即崩溃，第 3 次自动进**极简稳定安全模式**（只起 0.2.27 核心 CLI 能力 + “一键退回 0.2.28”按钮），老客户绝不变砖。
  3. **把“5 模块 1 分钟远程熔断 + 三天阶梯放量”直接复用现成基建**：
     - 复用 `0.2.27` [service-status.ts](electron/service-status.ts) 现成的 `rollout` 与 `featuresOff`（新版本首 72 小时加 60~120 秒轻量 304 轮询），把 `orca / canvas / computerUse / voice` 拆成独立远程熔断开关——任何一个模块翻车，**1 分钟内精准关停该入口而不影响核心工具**；
     - 主通道别一把 100%，走 **Day 1 20% → Day 2 50% → Day 3 100%**（只多花 2 天观察，彻底消除大面积翻车与带宽瞬峰）；
     - 发版前强制实机跑通 1 次 **`0.2.28 → 1.0.0 → rollback 回 0.2.28`** 全流程！

---

### 雷弹 3【P0 安全/杀软】：Windows 无签名直发电脑操控连坐报毒 & Mac 语音/TCC 闪退
- **复核挖出的致命风险**：
  1. **Windows 连坐报毒**：无代码签名 + `perMachine: true`（UAC 提权）+ 电脑操控（截屏/键鼠）+ 飞书微信遥控（C2 特征）+ `runAsNode: true` + 多个未签名原生二进制 = 360/火绒/Defender 眼中的经典远控木马，**极可能直接把整个星芒主程序静默隔离**；
  2. **Mac 语音必崩 + TCC 每次更新重置**：`0.2.27` 的 [electron-builder.config.cjs](electron-builder.config.cjs#L230-L241) 把 `NSMicrophoneUsageDescription` 删成了 `null`，不补回一碰离线语音会被 macOS 直接 **SIGABRT 杀崩**！另外旧自签证书无 Team ID，每次更新都会导致 Mac 辅助功能/录屏授权失效，且以后切 Apple Developer ID 时老 Mac 会断更一次需要过渡引导包。
- **TRIZ 拆弹方案（无需先花钱买证书，就能先安全测起来）**：
  1. **Windows 电脑操控彻底抽离主包（零连坐 + 免费过白！）**：
     - 主安装包里 **0 电脑操控二进制**；用户显式点开电脑操控时，才按需下载带 Ed25519+SHA-256 校验的独立原生 Sidecar **`xm-cu-agent.exe`**；
     - **核心发明**：网页类操作优先走 Orca 内嵌浏览器 CDP（0 注入、0 报毒）；`xm-cu-agent.exe` 用干净原生 **UI Automation COM 优先（彻底删除 PPID 伪造与 PowerShell 动态编译）+ 完全不链接任何网络库（无网络栈大幅压降木马评分）**；更妙的是它的代码极稳定、**文件 SHA-256 哈希长期不变**——内测第 1 天就把这单一固定哈希**免费提交给 360、火绒、Microsoft Defender 误报通道过白**，不花证书费也能跨几十个主版本长期免杀！
  2. **Mac 端**：恢复中文 `NSMicrophoneUsageDescription` / `NSCameraUsageDescription` / `NSScreenCaptureUsageDescription` 等 5 项权限声明；重写 [verify-macos-free-artifacts.cjs](scripts/verify-macos-free-artifacts.cjs) 适配嵌套 `.app` 签名；启动阶段 **0 权限弹窗**，仅在用户主动点语音/电脑操控前先弹白话预告卡再申请权限。

---

### 雷弹 4【P0 代码/构建链】：原仓 `v1-orca` 合并与“换皮零破坏 Orca”的源码实证硬碰撞
逐行核查三仓源码后，确认有 **6 处必须精准处理的硬碰撞**（按这些精确坐标改即可 100% 零破坏）：

1. **构建基座升级（`0.2.27` Electron 已是 `45.7.0`，与 Orca `45.6.1` 同大版本，大利好！）**：
   - 真正冲突的是包管理器与编译链：`0.2.27` 是 `npm + Node 22 + TS 5.7`；Orca 是 **`pnpm 12.18.0`（含 32 个关键补丁，包括去除了 Defender 误报的 `@vscode/windows-process-tree` 和 ConPTY 补丁）+ Node `24.22.3` + Bun `1.5.0` + TS 7 + Rust + Swift**；`infinite-canvas` 是 `zod v3 + lucide-react v1.16`（与 Orca `zod v4 + lucide-react 0.577` 互斥）。
   - **解法**：`v1-orca` 分支根目录统一切到 `pnpm 12.18 + Node 24.22.3 + Bun 1.5`；`infinite-canvas` 保持独立子包编译输出 `dist-canvas/`（隔离依赖）；CI 改为**单次编译原生二进制缓存后再切 `xm`/`api` 元数据出双包**（避免现有 Mac 串行打两遍直接撞 150 分钟超时）。
2. **三区目录 + 补丁预算门禁（完美支撑“前期挑拣同步 → 后期买断自研”）**：
   - 目录物理隔离为：`electron/`（星芒核心底座）+ `vendor/orca/` & `vendor/infinite-canvas/`（上游纯净区）+ `xingmang/`（星芒自研面板、主题 CSS 覆写、~300 条 i18n 覆写、去云桩）。
   - 新增门禁 `verify-vendor-diff-budget` 钉死 `vendor/` 内最小改点数（全部标注 `// XINGMANG-HOOK:`）——前期同步上游半小时搞定；后期决定彻底买断时，删掉这一条门禁即可零迁移成本原地放开改！
3. **`Electron Fuses` 放开 `RunAsNode=ENABLE`**：Orca 守护进程、CLI 重定向、MCP connect 均强依赖 `ELECTRON_RUN_AS_NODE=1`，需放开 `RunAsNode` 但严格守住 `EnableNodeOptionsEnvironmentVariable=DISABLE`、`EnableNodeCliInspectArguments=DISABLE` 及提权上下文剥离 `ELECTRON_RUN_AS_NODE`。
4. **换皮 4 处隐蔽爆破点（漏改即断功能）**：
   - Windows `userData` 目录名继续保持纯 ASCII（`xingmang-ai-manager`，对外显示名改 `星芒 AI`），并同步修正 [model-cache-path.ts](<upstream-orca>/src/main/speech/model-cache-path.ts#L50-L65) 与 [daemon-host-relocation.ts](<upstream-orca>/src/main/daemon/executable-host/windows/daemon-host-relocation.ts#L47) 里硬编码的 `'Orca'`（防中文路径触发语音模型掉进 `C:\ProgramData\Orca\` 和卸载残余守护进程）；
   - 同步改 [dev-instance-identity.ts](<upstream-orca>/src/main/startup/profile-startup/dev-instance-identity.ts#L5-L6) 的 `BASE_APP_USER_MODEL_ID` 为 `com.xingmang.ai.manager`（否则 Windows Toast 通知全灭）；
   - 6 处 `orca://` 深链统一抽为 `xingmang://`，macOS 嵌套 `.app` 名与 `macos-native-provider-paths.ts` / `mac-menu-bar-child.ts` 同源绑定。
5. **去云端「3 禁删 + 7 拔钉」**：
   - **严禁删除** `connector-cloud/`（打死飞书）、`bot-subsystems`（打死定时任务）、`orca-profiles/`（打死本地多 Profile 与数据根目录）！正确切口是锁死 [profile-cloud-auth-config.ts](<upstream-orca>/src/main/orca-profiles/cloud-auth/profile-cloud-auth-config.ts#L40-L65) 返回 `{ configured: false }`；
   - **必须定点拔除绕过该开关的 7 处出网点**：`push.onorca.dev`、Android 模拟器运行时直连 GitHub 下 `scrcpy-server`（**国内必黑屏，必须镜像到星芒存储或随包内置！**）、`emergency-update-policy.json`、`StarNagService`、`feature-wall`、云分享服务、社区插件源。
6. **新画布主题与账号隔离源码根因已锁定**：
   - 原型左白右黑是因为 `infinite-canvas` 默认锁死 `"dark"` 且上游 `index.html:11` 自己把持久化 Key 拼错少了 `-v1` → 改为 URL `?theme=` 注入 + preload 双向监听，一秒同步；
   - 放弃浏览器 IndexedDB（死锁 C 盘），切主进程 IPC 托管的 `FsStorage`，目录定为 `<customRoot>/<realmId>/user-<userId>/`（防 `xm`/`api` 撞号），切账号释放 `.canvas.lock` 并清理泄漏到全局 IndexedDB 的 `device_preferences`，**彻底废除上游明文落盘 Key 的 `127.0.0.1` HTTP 服务（守住 I3/I15）**。

---

### 雷弹 5【P0 双站平权与工程瘦身】：`api.solov.cc` (`sub2api`) 服务端缺口 + 防止 V1.0 过度设计
- **源码实锤的 2 个双站服务端阻断**：
  1. 在 `0.2.27` 源码 [bootstrap/ai-services.ts](electron/bootstrap/ai-services.ts#L678-L683) 中，**`solov-api`（历史站 `api.solov.cc`）的视频生成是被硬编码禁用的**；且 `sub2api` 余额不足返 403 `billing_error` 会被 `infinite-canvas` 误报成 `MODEL_AUTH`（密钥无权限），同时 `sub2api` 缺少分组模型列表与价目预估接口；
  2. `/v1/audio/speech` 在 `0.2.27` 全仓尚未接入，且两站直连线路 2（`xm-direct` / `api-direct`）的 nginx 白名单需核验是否已放通 `/v1/audio/speech` 和视频接口。
  → **解法**：客户端保持 100% 平权代码、摘除硬禁用并补齐 `classifySub2apiBillingFailure` 映射；界面严格按「账号实际可用模型 ∩ 该站已验证协议族」动态亮灯（`api` 站后台一放通视频/音频即刻自动平权，未放通前不露假入口防报错）；`new-api` 侧强制走 `GET /api/user/models?group=`，绝不碰 `CriticalRateLimit`（20 次/20 分钟封 IP 429）。
- **工程瘦身（砍掉 50% 工期风险，保住 100% 客户体验）**：
  - **云端场景模板引擎不做复杂 DSL**：降维成 **< 200 行的纯数据 JSON 模板包（`meta` + `slots` 4 种静态控件 + `graph` `{{slot.x}}` 替换）**，并用现有 `XINGMANG_UPDATE_SIGNING_KEY` 做 **Ed25519 签名验证**（`model-capabilities.json` 同理，防篡改与运营手误）；
  - **音视频协议库收口为 3~4 套强类型协议族**（Chat/Multimodal、Images、Audio Speech、参数化异步 Video 任务机），云端 JSON 仅允许绑定已有协议族枚举（不许下发任意 URL/可执行脚本）；
  - **主进程补「会话级硬预算封顶」**（防提示词注入化整为零拆单绕过分级扣费确认卡）；
  - **6 套 Rust 算法只挑阻塞主链路的先迁**（整数微美元计费 + 一次性 `Review` 扣费令牌 + 防假零/反回显），其余留 V1.1 渐进吸收。

---

### 雷弹 6【P0 客服防炸锅】：普通付费老客与电商小白的 5 个首日体验断层
站在 0 技术背景客户视角，如果不补齐这 5 处，上线当天客服通道必炸：

1. **老客以为“升级把我旧画布全删没了”** → 虽不做迁移引擎，但必须花 ~1 天在 1.0 左下角做一个轻量只读 **「0.2.27 历史保险箱」**（直接展示旧画布原图缩略图/一键打开原图文件夹 + 纯文本浏览复制旧聊天），外加 **`0.2.27` 收到 1.0 推送时的专属 10 秒大版本知情弹窗**（写明“深色可一键切回浅色 + 余额工具全在 + 旧数据在历史保险箱”）和 **7 天经典版回退直链**。
2. **电商小白进门被 `Worktree / Diff / Terminal / MCP` 劝退** → 顶部常驻零阉割的 **「标准创作 ｜ 极客工作台」一键视图切换**：小白默认清爽创作视图（只见首页模板/做图画布/AI 对话/桌面助理），老 CLI 客户或点顶部按钮 1 秒切入 100% 完整 Orca 极客工作台（一根毛不阉割）。
3. **扣费确认卡写成“还要从微信二次扣钱”** → 标题改叫 **「余额使用确认」**，明写“预计消耗约 XX（从你的星芒账户余额扣除，**绝不额外扣微信/支付宝**）+ 扣前/扣后余额对比 + 报错不出图不扣费 + Agent 自动任务最高花费封顶滑块”。
4. **金融/密码窗口保护触发时像“死机”** → 电脑操控运行时屏幕顶部常驻 **红色 `ESC 立即接管` 悬浮条**；一旦命中支付宝/微信支付/网银/密码管理器（三层判定：进程名 + 窗口/地址关键词 + OS 安全密码框），弹出安心气泡：**「🛡️ 已自动保护隐私：检测到支付宝/密码窗口，星芒 AI 已闭眼暂停，切回工作窗口点继续即可」**（并支持目标窗口白名单模式）。
5. **非 C 盘大素材选错盘裂图 + 切号看到空画布吓哭** → 首次引导给一键主按钮 **「推荐存到 D:\星芒AI素材（剩余 xxx GB）」**，自动拦截 4 大坑（选盘根目录自动建子文件夹、拦截 U 盘、预警网盘同步盘、提醒桌面仍在 C 盘），改路径自带一键搬家；切账号看到空画布但本机有其他账号数据时，顶部显式安抚提示“这是按账号安全隔离，原账号画布完好无损”。

---

## 四、严格按依赖排布的 5 阶段施工路线图（M0 → M4）

| 阶段 | 预计周期 | 核心施工目标 | 硬性过关门禁（DoD，不达标严禁进下一阶段） |
| :--- | :---: | :--- | :--- |
| **M0：备份、契约与基座** | 1 周 | ① 物理归档 3 处未提交目录；② 冻结 10 份工程契约（含 `api.solov.cc` 后端接口确认）；③ `v1-orca` 切 `pnpm 12.18 + Node 24 + Bun 1.5 + Rust/Swift` + 三区目录与安全门禁；④ 打出可装空壳包 | `typecheck` + 安全门禁全绿；真机跑通 **`0.2.28 → M0 空壳 → rollback 回 0.2.28`**（老登录态零丢失、模拟残留 Mihomo 代理 100% 还原） |
| **M1：星芒核心 + Orca 去云换皮** | 2 周 | ① 接入 `@xingmang/core`（修完 20 文件 4 P0/5 P1 + 强登录门禁 + CLI 按需国内镜像 + 切官方账号）；② 完整接入 Orca（锁死云开关 + 拔除 7 处出网点 + 补全 Android `scrcpy-server` 镜像 + ASCII `userData` + 托盘/通知/深链）；③ 启动崩溃安全舱 + 深浅双主题同步 + 顶部双视图切换 | 代理抓包 5 分钟对 Orca 原厂域名出站请求 **= 0**；与本机原版 Orca 共存零串扰；Orca 全模块（终端/Worktree/Diff/浏览器/定时/飞书/模拟器/SSH/Native Chat）Win+Mac 100% 过关 |
| **M2：新无限画布 + 云端能力/模板** | 2 周 | ① 独立子包 + 右侧 `WebContentsView`（守 I15 零 Key、弹窗遮罩修复、主题同步）；② `FsStorage` 按 `<realmId>/user-<userId>` 隔离 + 非 C 盘 4 坑防呆与搬家；③ 主进程协议族 + Ed25519 验签 `model-capabilities.json` & 纯数据场景模板引擎（含电商双槽）；④ 免费本地 ONNX 4x 放大 + 分级余额确认卡 + 「0.2.27 历史保险箱」 | `verify-canvas-renderer-boundary` 0 违规；`xm` & `api` 双站跑通生图/视频/电商双槽/4x 放大；篡改云端 JSON 1 字节 100% 拒收退回快照；切号素材 100% 隔离 |
| **M3：MCP + 电脑操控 + 语音 + 遥控** | 1.5~2 周 | ① 画布 MCP 直连 Orca + 主进程会话级硬预算封顶；② 独立无网络 UIA `xm-cu-agent.exe`（零连坐 + 提前送 360/火绒/Defender 过白）+ Mac 嵌套签名/权限预告 + 红色 `ESC` 急停条 + 金融/密码三层黑名单；③ 离线语音（修 `.part` 续传 + 镜像 `silero-vad` + COS/ModelScope+R2 分发）+ 云端双模；④ 飞书/微信遥控 + 三合一脱敏诊断包 | 金融/密码窗口拦截率 **100%**、急停 `< 300ms`；Win 装 360/火绒真机零连坐报毒；诊断包扫描 0 敏感信息泄露；在此节点依据真机表现拍板 Win/Mac 证书采购 |
| **M4：盲测灰度 → 阶梯放量** | 1 周 | ① 3~5 天内测通道（含 **5~10 位真实非技术客户盲测**）；② 备齐离线 `rollback-release` 应急包与 `0.2.28` 回退直链；③ 主通道走 `service-status.json` 放量（20% → 50% → 100%）+ 5 模块 1 分钟熔断监控 | 连续 ≥ 72h 无 P0/P1、崩溃率 `< 0.5%`、双站计费对账无异常、已演练 5 分钟停推/回滚 SOP |

---

## 五、复核全部闭环——只差最后 2 个小拍板，即可正式落盘开工

1. **241 MB 离线语音模型分发选哪个？**
   - **A（推荐，最稳）**：复用 `0.2.27` 现成 `bucket-ticket` 走 **COS 私有桶为主（5~15 秒满速，约 1 毛钱/人）+ R2 自定义域名兜底**；
   - **B（零成本）**：R2 仅放 2 KB 签名清单，**ModelScope 国内免费高速源为主（¥0，强制 SHA-256 校验）+ R2 兜底**。
2. **灰度发版安全阀是否采纳？**
   - 同意在你的“3~5 天内部灰度”里**加入 5~10 位非技术真实客户盲测**，并且主通道推全量时顺手打开现成 `service-status.json` 的 **20% → 50% → 100%（3 天阶梯）+ 2 次崩溃安全舱**？

确认完这两小点后，你直接告诉我下一步指令（比如：**“按这个拍板，立刻帮我把那 3 处未提交目录安全备份归档到 `<WORKSPACE_ROOT>/archive/`，并正式生成《星芒 AI 1.0 架构与 M0–M4 施工规格书》”**），我就退出只读规划、马上执行！

---

## 第 14 轮 · 用户（2026-12-21 16:32:12 +08:00）

1：A    2：可以   ，然后你先生成规格确认书，但是先不执行，然后提交PR，pr带上你的规格书和我们这个对话的所有对话记录。

---

> *注：第 14 轮是“先生成规格确认书与完整对话记录并提交纯文档 PR、暂不执行代码改动”的执行起点。*

---

## 第 15 轮 · 多 AI 对抗审查收敛与产品负责人最终 3 项拍板（2026-12-21）

在 PR `#2559`、`#2560`、`#2561` 上经过 **Codex Windows / Codex 云端 / Claude-win / Gemini (Antigravity)** 第 1–5 轮跨 PR 源码对照对抗审查后，`#2559`（早期架构对接参考）与 `#2561`（可运行原型对照基线）均已达成四方一致，并将所有实证技术修正收口至 `#2560` 规格书。针对规格书第 1 节 B 区保留的 3 项产品关键取舍，产品负责人（yoyo）做出最终拍板定案：

1. **V1.0 上线范围与工期预期 → 坚持全量一次进 V1.0**：
   - 将 Orca 工作台、星芒双站账号/CLI/用量/充值、新无限画布全能力（单段生图/改图/视频生成与保存/电商双槽/云端能力表/场景模板/本地 ONNX 4x/画布 MCP）、Windows/Mac 电脑操控 `xm-cu-agent.exe`、COS/R2 离线语音、飞书/微信遥控、三合一脱敏诊断包与历史保险箱/兼容收件箱全部纳入 V1.0 首版交付，明确接受 **3~4 个月** 的完整研发与安全加固周期（多段离线合片器 `xingmang-compose.exe` 与正式代码签名公证排入 V1.1，独立手机端及局域网扫码配对排入 V1.2）。
2. **UI 切换形态 → 单工作台内胶囊切换**：
   - 统一保留单一 Orca 主工作台，以顶部/侧栏「标准创作｜极客工作台」一键胶囊折叠切换低门槛创作态与完整极客研发态，不另建分离的 `renderer-v2` 双壳产品。
3. **`0.2.28` 过渡与正式回退包 → 备妥并验证改造后的 `0.2.28` 作为正式无损回退包**：
   - 在 `1.0.0` 放量前完成改造版 `0.2.28` 的构建、测试与托管（补齐全路径无上限 `v1` 交付记录识别与 `< 13.4` macOS 系统检测提醒），作为全量回退直链与应急清单的唯一指定经典版基线；上线前可视需向在线老客轻量推送而不开启 `minimumVersion` 强挡，同时支持离线 `0.2.27` 用户原地直跳 `1.0.0`。

---

> *注：以上 3 项拍板结果与第 5 轮源码勘误已同步落盘至 `docs/XINGMANG-AI-1.0-SPEC.md`（rev 7）；当前仍处于方案定稿与终版签核阶段，未执行任何代码融合或构建改动。*
