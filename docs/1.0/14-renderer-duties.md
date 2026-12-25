# M1-01c 旧界面职责与后台迁移清点（1.0 DoR）

- **契约编号**：`M1-01c`（只读盘点与迁移边界；仅新增本文档，不写界面样式/布局，不改业务代码）
- **责任人**：`G · Gemini (Antigravity)`（盘点） / `W · Codex-win`（复核） / `Nova`（验收与排单）
- **依据要求**：任务板 `#2562`、[M1-01c 派单（`#8023400114`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8023400114)、[M1-04d 分界裁定（`#8024091691`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8024091691)、[应用中心五条规则（`#8024092591`）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8024092591)、[W 复核意见（#8025757363）](https://github.com/xufei5620/xingmang-ai-manager/pull/2639#issuecomment-8025757363)、[Nova 验收改判（#8029899686）](https://github.com/xufei5620/xingmang-ai-manager/pull/2639#issuecomment-8029899686)与[1.0 取消花费上限口径（#8039116539）](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8039116539)
- **对齐基线**：`origin/v1-orca @ 7e4cb757f05af47680331e7d61d337e35fd73a58`
- **关联 1.0 契约**：[01 工具链与分层](01-monorepo-toolchain.md)、[02 三区目录与门禁](02-directory-and-gates.md)、[04 存储与 I8 契约](04-storage-and-i8-contract.md)、[06 诊断包与遥控边界](06-mcp-and-remote-control.md)、[AGENTS.md](../../AGENTS.md)

---

## 1. 全量只读脚本核对与计数总览

本清单对 `src/renderer-v2/` 下全部非测试生产源码执行脚本级全量扫描，确保零漏盘、表内行数与代码事实 1-to-1 对齐。

### 1.1 只读核对脚本（可在仓库根目录直接复现）

```bash
node -e '
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const root = process.cwd();
const preload = fs.readFileSync(path.join(root, "electron/preload.ts"), "utf8");
const pPreload = fs.readFileSync(path.join(root, "electron/platform/preload.ts"), "utf8");
const preloadEvents = [...new Set([...(preload + "\n" + pPreload).matchAll(/\b(on[A-Z][A-Za-z0-9]*)\s*:/g)].map(m => m[1]))].sort();

const allFiles = execFileSync("git", ["ls-files", "src/renderer-v2"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
const prodFiles = allFiles
  .filter(f => /\.[cm]?[jt]sx?$/.test(f))
  .filter(f => !/\.(test|spec)\.[cm]?[jt]sx?$/.test(f) && !/__tests__/.test(f) && !/\/testing\//.test(f) && !/browser-check\.mjs$/.test(f))
  .sort();

const useFiles = prodFiles.filter(f => /(^|\/)use[A-Z][^/]*\.tsx?$/.test(f));
const exportedHooks = [];
const timers = [];
const preloadSubs = [];
const eventRe = new RegExp("\\b(?:native|api|bridge|systemApi|platform)\\??\\.(" + preloadEvents.join("|") + ")(?:\\?\\.)?\\s*\\(", "g");

for (const f of prodFiles) {
  const src = fs.readFileSync(path.join(root, f), "utf8");
  src.split(/\r?\n/).forEach((line, idx) => {
    const ln = idx + 1;
    const hm = line.match(/\bexport\s+(?:async\s+)?function\s+(use[A-Z]\w*)/);
    if (hm) exportedHooks.push(`${f}:${ln} ${hm[1]}`);
    if (/\b(?:setInterval|setTimeout)\s*\(/.test(line)) timers.push(`${f}:${ln}`);
    for (const em of line.matchAll(eventRe)) preloadSubs.push(`${f}:${ln} ${em[1]}`);
  });
}
const covered = new Set(preloadSubs.map(x => x.split(" ")[1]));
console.log({
  TOTAL_RENDERER_V2_FILES: allFiles.length,
  PROD_FILES: prodFiles.length,
  USE_FILES: useFiles.length,
  EXPORTED_USE_HOOKS: exportedHooks.length,
  TIMERS: timers.length,
  PRELOAD_EVENTS: preloadEvents.length,
  PRELOAD_EVENT_SUBS: preloadSubs.length,
  UNCOVERED_PRELOAD_EVENTS: preloadEvents.filter(e => !covered.has(e)),
});
'
```

### 1.2 核对结果摘要

| 维度 | 实测计数 | 与本文表对应位置 | 说明 |
| :--- | :---: | :--- | :--- |
| `src/renderer-v2/` 文件总数（含测试/CSS/HTML） | `616` | — | 对齐基线快照 |
| 非测试 JS/TS 生产源码（`PROD_FILES`） | `336` | §4~§7 全覆盖 | 排除 `*.test.*`、`__tests__`、`testing/`、`browser-check.mjs` |
| `use*.ts(x)` 文件数（`USE_FILES`） | `31` | §4（其中共导出 `37` 个 Hook） | 25 个文件各导出 1 个，6 个文件各导出 2 个 |
| 导出 `use*` Hook 总数（`EXPORTED_USE_HOOKS`） | `68` | §4 表（严格 **68 行**） | 31 个 `use*` 文件导出 37 个 + 非 `use*` 文件导出 31 个 |
| `setInterval` / `setTimeout` 定时器（`TIMERS`） | `44` | §5 表（严格 **44 行**） | `acceleration/controller.ts:36` 1 个封装驱动 3 条业务定时 |
| Preload 暴露 `on*` 通道数（`PRELOAD_EVENTS`） | `29` | §6 表（覆盖率 `29/29`，`UNCOVERED = 0`） | 主窗口 `electron/preload.ts` 28 个 + `platform/preload.ts` 1 个 |
| 渲染层 Preload `on*` 订阅点（`PRELOAD_EVENT_SUBS`） | `36` | §6 表（严格 **36 行**） | 已剔除同名 React prop（如 `props.onNavigate`）及 `&&` 能力探测行 |

> **关键现状纠正（已核 `electron/platform-capabilities.ts`）**：原「网络/游戏加速」能力已于 `2026-10-30` 在 Windows/macOS/Linux 三平台统一置 `acceleration: false` 停用（主进程仅保留 `bootstrap/acceleration.ts` 在开机时恢复上次异常退出残留的本机代理）。因此 `features/acceleration/` 下全部 Hook、定时器、线路测速与页面以及 `Shell.tsx` 加速口令兑换在 1.0 统一归 **`1.0 不要了`**。

---

## 2. 高危隐藏契约预警（1.0 新界面漏接即事故）

1. **`native.reportWindowActivity`（`window:report-activity`）就绪握手与防误杀（`App.tsx:495-504`、`features/app/useRendererRelease.ts:82-164`）**：绝不能「组件挂载即调」，必须严格等到 **`boot !== 'loading'`、页面恢复完成（`pageRestored`）且工具检测落定（`toolboxSettled`）** 才首次上报；首次上报同时充当主进程「渲染层已就绪」握手信号，过早触发会提前放行托盘快启与启动排队，漏发则导致待跳页队列不吐出、托盘省内存失灵或在途弹窗/安装被强杀。
2. **旧聊天退出刷盘等待已降为普通清理（`#8029899686` 改判，不再属卡死高危项）**：`electron/chat-history-flush.ts` 最多等 1.5 秒，窗口答不了时根本不问，不会卡死。旧内置聊天退场后，**谁删旧聊天页，谁顺手一起删掉这段**即可。
3. **强制最低版本门禁 `RequiredUpdateGate` 防 3 次 `Esc` 绕过与放行分支（`required-update.ts:37-47`、`RequiredUpdateGate.tsx:90-92, 151-183`、`App.tsx:749`）**：Chromium 原生 `<dialog>` 连按 3 次 `Esc` 会强制关闭，必须保留 `keydown` 拦截 + `close` 自动重开 + 内部重叠打开客服弹窗能力；同时须完整承接 `required-update.ts:37-47` 五类放行分支（无要求版本、开发态 `development`、`phase === 'disabled'`、`phase === 'not-available'`、退回 `rollback`），触发安装须传 `update:install({ askIfInstalling: true })`，当在途有安装被客户推迟（`outcome?.postponed`）时必须恢复按钮可点。
4. **`subscriptionUnknown` / `subscriptionOnly` 防 `$0` 钱包误拦（`features/app/balance-context.tsx:86-134`、`balance-runway.ts:34-72`）**：订阅客户钱包余额常为 `$0`，漏接或读订阅失败未标 `subscriptionUnknown` 会导致开屏即误报「余额用尽」并触发 `installGate` 拦截装工具。
5. **双站安装包客服与外链门禁（`features/app/useSupportContact.ts:29-54`、`02 §5 L61-62`）**：**未登录按安装包（`packageSite`），登录后按当前会话站点（`session`）**决定客服二维码与客服链接；点开帮助/客服（`external:open`）**只传允许的固定白名单链接**，用户身份与最近报错**仅由客户点复制（`copySupportIdentity`）写入剪贴板，绝不要拼进外链 URL**；[02 §5](02-directory-and-gates.md) L61 校验未登录欢迎页客服二维码与复制链接（L62 校验同站登录后工作台反馈），下载页须严格匹配 `packageSite`（`xm` vs `api`），混装即阻塞发版。
6. **`business-common.tsx` I13 脱敏与错误翻译底线**：`userFacingErrorMessage` / `errorMessage` / `operationFailureFrom` 负责剥离 Win/macOS/Linux 本机路径（含用户目录名）与 `sk-`/`Bearer` 密钥，新界面所有错误展示与客服摘要必须继续走同一套纯函数，绝不能把原始英文报错或路径透传给客户。
7. **「应用中心」保活与重回接回边界（`#8024092591` 第 1~2 条，已在 `M1-01` 第二 PR 对齐）**：旧 SPA 的 `visitedPages` DOM 隐藏保活属 `1.0 不要了`；1.0 替代方案明确为**任务随账号和主进程走、切换应用绝不触发取消、重回各应用时通过单接口一次接回在途/分步/待确认状态、未发输入草稿由界面留存并在换账号时清空**，绝不能把旧聊天/旧账号切换时的静默丢状态带进 1.0。

---

## 3. 「搬进主进程」职责总表与尚未排单清单（供 `Nova` 排单）

### 3.1 已有 1.0 任务已包含或部分包含（`6` 项）

| 序号 | 原职责位置 | 具体能力 | 归属既有任务 | 说明与须注意边界 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | `features/app/useRelayRouteSync.ts:27-47` | 工具配置按线路变更跟随（CLI 与桌面端及 `images` 生图技能） | `M1-04d`（PR1） | **仅地址跟随**归 `M1-04d` PR1（含 Claude Desktop / WorkBuddy 与 `images` 生图技能；只在同站托管、线路生效且自动测线落定 `settledRouteLine`、实际地址确需变更时跟随，保留客户自选 Key），登录/安装补钥另排表 3.2 第 1 项；新界面仅保留轻量 `onRelayRouteChanged`（`network:relay-route-changed`）刷新 UI 与重启提示 |
| 2 | `features/account/AccountRecharge.tsx:332-346, 418, 635, 695` | 支付窗口终态 `openingPayment`/`followUp` 缓冲与订阅开通联动 | `M1-03` | 主进程维护持久支付态，支付成功即自动刷余额与账号状态；**仅历史账号（`solov-api`）开通订阅后切换 CLI 订阅分组 Key，星芒账号（`solov`）只刷新并提示当前扣费顺序**；**余额购买（L635）与兑换码兑订阅（L695）同样触发**；历史账号切分组 Key 仍需与下面表 3.2 第 1 项协同 |
| 3 | `pages-account.tsx:435-453` | 个人中心自查 `getAccountSession` 与外壳状态纠偏 | `M1-03` | 1.0 由主进程作唯一账号会话真相源持续广播，消除页面与外壳双状态源漂移 |
| 4 | `chat-image-work.ts:33` | 切号/登出前感知在途付费生成任务并提示风险 | `M1-07` + `M1-01` + `04` | 1.0 新画布在独立隔离窗口、应用切走不取消，主窗口内存 `Set` 不可见；改由主进程账本/任务注册表统一暴露在途付费状态给切号/登出确认框 |
| 5 | `features/extensions/PluginsHub.tsx:513-517` | 首次访问有 Codex 且未注册市场时自动拉取 Codex 官方目录 | `M1-05` | 迁入主进程扩展服务初始化或 `listPlugins` 按需兜底，不再依赖组件 `useEffect` |
| 6 | `features/settings/codex-remote/WeixinRemoteSection.tsx:89,147-166` | 微信扫码登录 `while` 轮询、`retryAfterMs` 退避与关窗取消 | `M1-08` | 扫码状态机、轮询与超时清理全部下沉主进程，按 `onCodexRemoteStateChanged` 推送快照 |

### 3.2 尚未排单的主进程迁移清单（按 `#8029899686` 改判：`8` 项主进程迁移 + `1` 项随删旧页普通清理 + `1` 项 `1.0 不做`，请 `Nova` 排单）

| 序号 | 建议优先级 | 原位置（`src/renderer-v2/`） | 需迁入主进程的核心职责 | 为什么必须搬进主进程 / 不搬的后果 | 需关联的新界面出口 |
| :---: | :---: | :--- | :--- | :--- | :--- |
| 1 | **P0** | `features/app/useAccountBootstrap.ts:235-264`<br>`features/tools/account-bootstrap.ts`<br>`features/tools/online-resync.ts:45-99`<br>`features/tools/useToolInstall.tsx:176-192, 273-284`<br>`features/tools/launch-wait.ts:25`<br>`features/tools/source-marker.ts` | **一键自动配 Key 引擎、CLI 装完补写、断网自动补跑与来源归属持久化**：登录/开机恢复/CLI 装完补写（`useToolInstall.tsx:176-192, 273-284`，受理取消 `cancel.accepted` 或切号/登出 `scope !== latestScope.current` 后不再写）/历史站订阅换分组/断网自动补跑（`online-resync.ts:45-99` 同账号 `scope`、全量纯网络失败、在途 `running` 去重，对应 `useAccountBootstrap.ts:235-264` `window.online` 与代理/门户恢复 `offline` `true → false` 两种触发）后规划、签发托管 Key、写入与复核；将手填标记从 `localStorage` 迁入主进程；原生同步队列取代 250ms `setTimeout` 轮询（仅纯地址跟随归 `M1-04d`） | 星芒最核心价值链路；旧版写在渲染层导致 250ms 轮询等待、切号/断网恢复竞态复杂、托盘释放易中断、`localStorage` 易清空。Nova 已在 `#8024091691` 明确「登录/开机/装后补钥等 `M1-01c` 表出来再排单」 | 工具中心订阅引导进度/结果事件 + 保留过期 Key 确认/点名重写触发按钮 |
| 2 | **P0** | `features/app/template-fill-retry.ts:57, 79, 81-83` | **开机模板缺省项补齐重试**：开机/联网补跑 `fillToolTemplateDefaults` 返回 `pending` 后由 **`L79`（`follow`）首排**、`L57`（`settle`）续排，仅在恢复后仍欠着时每 10 分钟（最多 6 次）重试；窗口回前台再试**至少隔 2 分钟（`templateFillForegroundGapMs`）**，**没有直接监听工具退出** | 依赖前端 `setTimeout` 极易因窗口缩托盘释放丢失重试状态，导致升级后老配置永久缺失推荐模板与模型校验 | 仅订阅主进程完成后的提示状态 |
| 3 | **P0** | `account-switch-sync.ts`<br>`pages-account.tsx:1543-1546` | **切号同步 CLI Key 与撤销在用 Key 自动换新**：切号校验跨站未变/循环切 Key 写入、以及在密钥页撤销 CLI 正在使用的托管 Key 后自动换新 Key 并记录待确认的过期 Key 签名（`KEY-04`） | 目前在前端逐个工具循环等待 `getAccountSession`，撤销后客户若立刻切页或关窗会导致 CLI 滞留已撤销 Key 直接报 401 | 切号弹窗展示可同步工具勾选与结果/需重开工具提示；过期 Key 展示「确认更换」出口 |
| 4 | **普通清理（`#8029899686` 改判）** | `App.tsx:507`<br>`features/chat/storage.ts:545`（对应主进程 `electron/chat-history-flush.ts`） | **随删旧聊天页顺手摘除旧聊天退出刷盘等待**：下线旧内置聊天后，不再发 `onAiChatHistoryFlushRequested` 等待回执 | `electron/chat-history-flush.ts` 最多等 1.5 秒，窗口答不了时根本不问，不会卡死；**谁删旧聊天页，谁一起删掉这段**（不单独占高危卡点） | 无（仅移除旧握手） |
| 5 | **P1** | `features/tools/useToolInstall.tsx:337-380`<br>`external-client-auto-connect.ts` | **外部桌面端自动连接**（单列，CLI 装完补写已归一第 1 项）：涵盖登录后（不含开机恢复/切号）自动连、发现新装 WorkBuddy 自动连，以及外部客户端安装完成后的 **`autoConnectExternal(status, 'install', epoch)`**（`useToolInstall.tsx:337-369`，受理取消 `cancelExternalInstall` 成功、切号 `!epoch()`、未登录、已配他家或运行中均不再写，按 `autoConnectAttempts` 去重） | 依赖组件挂载或事件时序触发易在切换窗口/页面销毁时漏执行或取消/切号后误写入 | 仅消费 `external-clients:scan` / `config:get` 状态结果 |
| 6 | **P1** | `features/app/balance-store.ts:118,129`<br>`features/shell/Announcement.tsx:1256-1352`<br>`newapi-announcements.ts`<br>`promo-announcements.ts` | **全应用唯一余额心跳与后台公告/活动/系统通知去重**：统一把前台 60s / 后台 10min 余额拉取（与 `electron/balance-alerts.ts` 合一）、2s 活动刷新、公告时间线缓存、北京时间活动截止解析与桌面系统通知/活动已读暂缓去重迁入主进程；**本地公告已读（`account:sync-local-notice-reads`）已交主进程持久化，远端站点公告已读（`account:mark-notice-read`）单独处理** | 目前余额+公告+活动通知全部寄生于前端 `balance-store` 定时器和 `localStorage`；窗口释放后或跨主窗/画布窗无法共享同一份低频请求心跳 | 顶栏/个人中心订阅主进程余额与公告快照事件，保留安全渲染与远端/本地已读调用 |
| 7 | **P1** | `features/app/useActivityNotices.ts:17-37`（`useToolUpdateNotice`） | **工具可更新桌面系统通知与去重**：非缓存真实扫描完发现可内更新工具后发桌面通知并主进程记录已提醒版本 | 对齐 `electron/balance-alerts.ts` 先例；当前依赖浏览器 `localStorage` 去重且渲染层卸载不可达 | 新界面保留可更新工具计数角标 |
| 8 | **P1** | `features/tools/restart-reminder.ts` | **Windows 运行环境 MSI 3010 待重启标志**：将本次开机内需重启 Windows 的内存状态迁至主进程（不落盘，随进程退出与开机自然归零） | 渲染进程一旦托盘释放重建会丢状态，导致用户忽略 3010 后装 CLI 失败 | 顶栏/工具页订阅待重启提示并触发 `restartWindows` |
| 9 | **P2** | `features/settings/SettingsPage.tsx:510-511` | **关窗行为 `closeBehavior` 变更事件推送**：主进程关窗弹框写盘后主动向渲染层推送设置变更 | 替代前端靠 `window.focus` + `visibilitychange` 猜测重读导致的竞态与闪烁 | 新设置页订阅设置变更事件 |
| 10 | **1.0 不做（`#8029899686` 改判）** | `features/shell/network-controller.ts` | **1.0 取消网络出口位置开机与平时自动探测状态机**（仅保留客户手动点检查时查一次） | 1.0 不做后台自动探测——安装时要不要走国内下载，主进程自己会判断，不靠这个；**1.0 只在客户手动点检查时查一次**，少一次对外请求 | 新界面仅在排查页/状态栏提供客户手动点「重新检测 / 检查」触发一次（不再开机和平时自动查） |

---

## 4. 全部 31 个 `use*.ts(x)` 文件与 68 个导出 `use*` Hook 完整清点表

> 核对基准：`PROD_FILES = 336`；以下 68 行完整覆盖 `31` 个 `use*.ts(x)` 文件导出的 `37` 个 Hook 以及非 `use*` 文件导出的 `31` 个 Hook（共 `68` 行）。三选一严格限定：`搬进主进程` / `新界面必须接` / `1.0 不要了`。

| # | 文件与行号 | Hook 符号 | 触发时机与核心动作 | 不做后果 | 1.0 归属 | 1.0 所需接口与时机 / 归属理由 |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `src/renderer-v2/LocalAvatar.tsx:19` | `useLocalAvatar` | 挂载/切号/改头像读取并跨组件同步 `localStorage` 本地裁剪头像 | 仅回退用户名首字头像，无业务与安全影响 | **`1.0 不要了`** | 纯 v2 本地装饰头像存储，1.0 按新设计重做或留首字头像 |
| 2 | `src/renderer-v2/background-work.ts:48` | `useBackgroundWork` | 耗时交互（安装/反馈草稿等）进行中登记阻止托盘释放渲染进程与重启误掐断 | 托盘挂起或更新重启时未提示直接丢用户输入/中断操作 | **`新界面必须接`** | 对接 `native.reportWindowActivity`；前端独有在途交互态时挂载 |
| 3 | `src/renderer-v2/business-common.tsx:257` | `useResource` | 组件挂载或 `reload` 请求异步拉取数据并保留上次有效值防白屏 | 业务页切页/刷新缺统一加载态与防乱序保护 | **`新界面必须接`** | 新界面通用异步资源拉取基元（建议入核心 UI 工具层） |
| 4 | `src/renderer-v2/business-common.tsx:297` | `useReloadWhenShown` | 页签从隐藏重新切回 `active=true` 时按需触发重读 | 切去充值/设置后再切回账号概览/日志页看的是过期数据 | **`新界面必须接`** | 承接应用中心/多面板切回刷新语义（若采用动态挂载可等价实现） |
| 5 | `src/renderer-v2/business-common.tsx:311` | `useRefreshRequest` | 外部 `request` 递增信号到达且当前可见时触发重读 | 支付回跳/外部跳转带参数切入业务页时不刷新列表 | **`新界面必须接`** | 配合深链回跳与通知跳页触发对应面板刷新 |
| 6 | `src/renderer-v2/business-common.tsx:334` | `useOperation` | 串行包裹增删改操作（互斥防双击并透出统一错误态） | 用户连点下单/改密/删键发重复请求或静默失败 | **`新界面必须接`** | 新界面写操作按钮互斥防重入通用基元 |
| 7 | `src/renderer-v2/chat-image-work.ts:33` | `useChatImageWork` | 旧聊天/视频出图期间写入进程 `Set`，供切号/登出前弹出扣费警示 | 旧版单窗隔离导致跨画布视图不可见 | **`搬进主进程`** | 1.0 新画布独立窗口运行，改由主进程账本/任务注册表统一通知在途付费任务 |
| 8 | `src/renderer-v2/features/acceleration/useAcceleration.ts:11` | `useAcceleration` | 根壳挂载加速状态与焦/隐同步 | 无（加速功能已全平台下线） | **`1.0 不要了`** | `electron/platform-capabilities.ts` 已于 2026-10-30 置 `acceleration: false` |
| 9 | `src/renderer-v2/features/acceleration/useAcceleration.ts:76` | `useLiveAccelerationState` | 加速卡片可见时订阅每秒倒计时 | 无（加速功能已全平台下线） | **`1.0 不要了`** | 同上，`acceleration: false` 停用 |
| 10 | `src/renderer-v2/features/account/topup-tier.ts:83` | `useTopupQuotes` | 充值页就绪/在线串行试算 preset 实付人民币价（最多 16 档）+ 500ms 自定义金额试算 | 挡位实付价消失，前端自算易因后台改汇率/倍率报错价 | **`新界面必须接`** | 充值页展示调 `account:quote-topup`（串行+500ms防抖） |
| 11 | `src/renderer-v2/features/app/KnownIssueNotice.tsx:60` | `useKnownIssue` | 消费 `update.knownIssues` 按当前页挑选未关闭的已知问题提示（存 `sessionStorage`） | 服务端局部故障时用户以为本机坏掉反复重装找客服 | **`新界面必须接`** | 消费 `update:get-state`/`onUpdateState`，按 1.0 面板路由映射 `issue.page` |
| 12 | `src/renderer-v2/features/app/account-money.tsx:53` | `useAccountMoney` | 读取统一封装后的账户美元余额、可用天数与订阅状态 | 顶栏/个人中心金额口径与渲染隔离断裂 | **`新界面必须接`** | 新界面金额/额度统一 Context（复用 `@xingmang/core` 计算） |
| 13 | `src/renderer-v2/features/app/balance-context.tsx:13` | `useSharedAccountBalance` | 多视图共享 `balanceStore` 最新余额快照 | 每分钟刷余额时顶栏、工具中心、个人中心各自发重复请求 | **`新界面必须接`** | 余额上下文读取入口（底层心跳建议迁主进程后推送） |
| 14 | `src/renderer-v2/features/app/balance-context.tsx:22` | `useSharedBalanceStore` | 获取共享 `AccountBalanceStore` 控制句柄供切换刷新/强制重读 | 充值完/登录完/恢复网络后各页面无法主动触发余额立即更新 | **`新界面必须接`** | 操作完成/手动刷新入口（主进程心跳落地后收窄为强制刷新指令） |
| 15 | `src/renderer-v2/features/app/balance-context.tsx:30` | `useAccountBalanceSelector` | 细粒度订阅余额快照片段避免根组件整树重画 | 每次定时拉余额都触发整窗全组件重绘卡顿 | **`新界面必须接`** | 新界面余额选择器基元 |
| 16 | `src/renderer-v2/features/app/balance-context.tsx:36` | `useSharedBalanceSelector` | `AccountMoneyProvider` 内订阅 `reads`/失败次数等局部字段 | 同上；无法做到按需重绘（如 `CodexRemotePage` 低余额提醒） | **`新界面必须接`** | 供新外壳顶栏、遥控状态栏低余额提醒等按字段订阅 |
| 17 | `src/renderer-v2/features/app/balance-context.tsx:52` | `useAccountBalanceStore` | 根组件创建余额 store、绑 `focus`/`visibilitychange` 与 `onAccountUsageChanged` | 无全局周期刷新与切回前台刷新 | **`新界面必须接`** | 心跳主逻辑应随表 3.2 第 6 项迁主进程；未迁前新外壳必须挂载此 store |
| 18 | `src/renderer-v2/features/app/balance-context.tsx:86` | `useUsableSubscription` | 跟随余额刷新节流 5min 拉订阅套餐与自身订阅，算 `subscriptionUnknown`/`subscriptionOnly` | 订阅客户（钱包 `$0`）开机或弱网读失败被误判停用 | **`新界面必须接`** | 调 `account:get-subscription-self` + `account:list-subscription-plans`（可同步抽至主进程账务服务） |
| 19 | `src/renderer-v2/features/app/balance-runway.ts:135` | `useRunwayUsage` | 跟随余额 `tick` 10min 节流拉近 7 天/本月用量估算剩余可用天数 | 侧栏/概览缺少预计可用天数和消耗预警 | **`新界面必须接`** | 调 `account:get-usage` ×2（结合主进程汇总） |
| 20 | `src/renderer-v2/features/app/environment-status.ts:108` | `useDiagnosticsCounts` | 订阅全局环境诊断问题计数（与状态栏共享，带 `revision` 防脏写） | 装/修完工具后状态栏环境告警灯不灭或被旧检测覆盖 | **`新界面必须接`** | 诊断页、开机诊断与状态栏共享问题数状态 |
| 21 | `src/renderer-v2/features/app/environment-status.ts:113` | `useDiagnosticsRevision` | 通知诊断页环境刚刚发生变化（改配置/装工具）应重跑检查 | 用户装完环境切回检查页仍显示旧的「缺运行环境」报错 | **`新界面必须接`** | 与环境变更操作联动递增 revision |
| 22 | `src/renderer-v2/features/app/row-focus.ts:69` | `useRowFocus` | 跨页跳行后用 `rAF` + `setTimeout(100)×20` 等隐藏页签 DOM 出现并高亮 2s | 无（仅用于 v2 多页 `[hidden]` 隐藏 DOM 壳的滚动补丁） | **`1.0 不要了`** | 1.0 使用全新工作台路由与组件定位，不再用隐藏 DOM 轮询 |
| 23 | `src/renderer-v2/features/app/useAccountBootstrap.ts:51` | `useAccountBootstrap` | 登录/开机/装后/订阅换组/联网与代理恢复后（`useAccountBootstrap.ts:235-264` + `online-resync.ts:45-99` 同账号、全量纯网络失败、在途去重）编排配钥与模板补齐重试 | 核心自动配 Key 与断网/占用补齐彻底失效，客户直接退款 | **`搬进主进程`** | 表 3.2 第 1 项：整体下沉主进程状态机（CLI 装完补写归第 1 项，地址跟随归 `M1-04d`），新界面仅订阅进度与确认/重写 |
| 24 | `src/renderer-v2/features/app/useAccountSessionSync.ts:44` | `useAccountSessionSync` | 监听 `onAccountSessionChanged`/`onAccountVaultRecovered`，切号清状态、区分主/被动登出 | 切号残留旧弹窗/数据、主动退出误弹掉线警告、凭据重建无交代 | **`新界面必须接`** | 接 `account:session-changed`、`account:vault-recovered`、`account:get-session`、`account:logout` |
| 25 | `src/renderer-v2/features/app/useActivityNotices.ts:17` | `useToolUpdateNotice` | 真实扫出工具更新时比对 `localStorage` 发系统桌面通知 | 客户不知新版更新或反复弹通知轰炸 | **`搬进主进程`** | 表 3.2 第 7 项：去重记录与 `notifyActivity` 下沉主进程；新界面仅显示可更新计数 |
| 26 | `src/renderer-v2/features/app/useActivityNotices.ts:55` | `useBalanceWatch` | 综合余额、订阅与近 7 日用量生成 `balanceAmount`/`runway`/`accountSummary` | 顶栏/个人中心无折算美元与可用天数摘要 | **`新界面必须接`** | 账单摘要前端计算（算法层复用 `@xingmang/core`） |
| 27 | `src/renderer-v2/features/app/useAppBoot.ts:24` | `useAppBoot` | 冷启动并行读配置/能力/会话/更新（`capture` 防竞态），区分崩溃恢复（`takeRendererRecovery`）与托盘恢复（`rendererRestored`）置 `restoredBoot = true`（不重复开机查更新/首次检查），投递开机通知 | 启动无重试、崩溃/托盘恢复与冷启动会话赛跑丢登录态、恢复后重复查更新弹窗轰炸 | **`新界面必须接`** | 窗口挂载时调 `settings:get`、`platform:get-capabilities`、`account:get-session`、`update:get-state`、`window:get-capabilities`、`update:startup`（仅非恢复冷启动）、`update:state-changed` |
| 28 | `src/renderer-v2/features/app/useAppEntryPoints.ts:22` | `useAppEntryPoints` | 接收 `onNavigate`/`onLaunchTool`/`onUiScaleShortcut` 并绑定全局快捷键 | 点击系统通知/托盘不跳页、托盘启动工具无效、Mac 显示菜单与快捷键缩放失效 | **`新界面必须接`** | 新窗口外壳必须全程挂载响应 |
| 29 | `src/renderer-v2/features/app/useAppNavigation.ts:69` | `useAppNavigation` | v2 页面路由栈（20 步历史）、旧页面搬家别名与 `[hidden]` DOM 保活、写 `release-page` | 无（强绑定 v2 页面树与老版页面别名表） | **`1.0 不要了`** | 1.0 改用 Orca 工作台 + 应用中心路由（登录/恢复中访问账号页的守卫语义由新路由承接） |
| 30 | `src/renderer-v2/features/app/useAppOnlineStatus.ts:21` | `useAppOnlineStatus` | 合并浏览器离线 + `balanceStore` 网络失败判定真断网/坏代理/门户，坏代理自动切直连并监听 `onProxyBypassEnded` | 断网/死代理/校园网时全功能盲等超时，无法一键开系统设置，恢复后提示卡死 | **`新界面必须接`** | 接 `network:bypass-broken-proxy`、`network:open-settings`、`network:proxy-bypass-ended`（策略本身可同步下沉主进程） |
| 31 | `src/renderer-v2/features/app/useAppearance.ts:99` | `useAppearance` | 同步 `data-theme`/`highContrast`/`reducedMotion`/`largeText`/`reducedTransparency`、2 帧防闪烁与缩放持久化 | 高对比度/减动效/大字失效，深浅色切换残影，Windows 标题栏与系统边框不跟随 | **`新界面必须接`** | 对接 `xingmang-platform:get-state`/`xingmang-platform:state-changed`/`xingmang-platform:set-theme-preference` 与 `window:set-theme`/`settings:save` |
| 32 | `src/renderer-v2/features/app/useDeepLinks.ts:48` | `useDeepLinks` | 挂载先订阅 `navigation:deep-link-pending`（事件无载荷）再立即调 `navigation:take-deep-link` 取冷启动链接，收到事件时再次取，等无模态窗消费邀请/支付回跳 | 外部扫码付款回跳不进订单页、邀请码失效或先取后订阅漏掉事件 | **`新界面必须接`** | 必须保持「先订阅无载荷事件再立即取、通知时再取」调 `navigation:take-deep-link` 与 `navigation:deep-link-pending` |
| 33 | `src/renderer-v2/features/app/useFailureActions.ts:59` | `useFailureActions` | 执行错误框 16 种一键恢复动作（查看日志/改网络/充值/修复配置/换 Node/重置 Codex/重启等） | 报错窗全成死按钮，遇错无自助修复手段全涌入客服 | **`新界面必须接`** | 保留 `runOperationAction` 分发至新界面路由/弹窗（移除仅给旧 `StartGuide` 用的 `runGuideFailureAction`） |
| 34 | `src/renderer-v2/features/app/useRelayRouteSync.ts:27` | `useRelayRouteSync` | `boot === 'ready'` 监听 `network:relay-route-changed` 刷设置/外部端并迁移未跟线配置（只在同站托管、线路已落定且实际地址确需变更时跟随，保留自选 Key） | 换线后工具死连旧线（地址跟随已归 `M1-04d`） | **`搬进主进程`** | 表 3.1 第 1 项：地址跟随归 `M1-04d`（登录/安装补钥另排）；新界面仅留轻监听刷 UI 与重开提示 |
| 35 | `src/renderer-v2/features/app/useRendererRelease.ts:65` | `usePageRestore` | 托盘释放/崩溃重启后从 `sessionStorage` 恢复上次页签与分段（未登录拦去账号页） | 托盘唤回或渲染崩溃重启强制丢回首页引发用户焦虑 | **`新界面必须接`** | 改为记录并恢复 1.0 新外壳应用中心当前应用/面板路由 |
| 36 | `src/renderer-v2/features/app/useRendererRelease.ts:133` | `useRendererActivityReport` | 等待 **`boot !== 'loading'`、`pageRestored` 与 `toolboxSettled` 均落定** 后首调 `window:report-activity`，再结合 `MutationObserver`/`visibilitychange`/`backgroundWork` 持续上报（`App.tsx:495-504`） | **严重故障**：挂载即调会过早放行托盘与启动队；漏调则释放/弹窗保护失灵 | **`新界面必须接`** | 新界面必须等到 `boot !== 'loading'`、页面恢复与工具检测均落定后才首调 `window:report-activity` |
| 37 | `src/renderer-v2/features/app/useStartupNotices.ts:27` | `useStartupNotices` | 管理角落非阻塞提示列表、报错记日志及 `sessionStorage` 去重换线/Codex 100MB 提示 | 换线重开、Codex 超限提示丢失或在托盘重载后重复弹窗 | **`新界面必须接`** | 全应用角落非阻塞通知队列承载组件 |
| 38 | `src/renderer-v2/features/app/useStartupNotices.ts:86` | `useStartupChecks` | 仅在非恢复启动（`!restoredBoot`）且登录后发一次开机诊断、代理异常提示、海外崩溃与匿名统计首次知情卡、显卡降级选择（崩溃/托盘恢复不再重复发） | 崩溃/托盘恢复重复弹开机检查；隐私收集缺知情开关合规风险 | **`新界面必须接`** | 调 `diagnostics:run`、`diagnostics:closed-proxy-hint`、`settings:save`、`xingmang-platform:get-state`/`xingmang-platform:set-privacy-preference` |
| 39 | `src/renderer-v2/features/app/useSupportContact.ts:27` | `useSupportContact` | 按站点选客服地址（未登录看 `packageSite`、登录后看会话站点）、生成二维码，点「复制」单独带走身份行与最近 `operationError` | 违反双站防混装硬门禁，把身份/报错拼进外链或错站暴露客服地址 | **`新界面必须接`** | `external:open` 仅传允许的固定客服链接；身份与最近报错仅由客户点 `copySupportIdentity` 复制，绝不拼进外链 |
| 40 | `src/renderer-v2/features/app/useUpdateBubble.ts:22` | `useUpdateBubble` | 管理更新气泡显示/24h 重弹、维护告示、开机装更新倒数条及触发安装确认 | 关一次气泡后永久错过重要版本更新；维护期无全站公告 | **`新界面必须接`** | 消费 `update` 状态，调用 `update:check`/`download`/`install` |
| 41 | `src/renderer-v2/features/auth/useCooldown.ts:4` | `useCooldown` | `250ms` `setInterval` 驱动验证码与重置邮件 60s 冷却倒计时 | 用户狂点发送验证码触发服务端限流或无反馈 | **`新界面必须接`** | 1.0 注册与找回密码表单必须保留冷却倒计时 |
| 42 | `src/renderer-v2/features/auth/useGuideLaunch.ts:20` | `useGuideLaunch` | 为旧版 4 步新手引导读取最近对话目录并执行打开 | 无（旧 4 步命令行向导随 v2 页面一起淘汰） | **`1.0 不要了`** | 绑定旧 `StartGuide` 向导；1.0 引导按新工作台重做 |
| 43 | `src/renderer-v2/features/chat/useChatController.ts:31` | `useChatController` | 旧内置对话/生图/生视频控制器、历史 2s 防抖保存、流监听与退出刷盘握手 | 无（旧内置对话在 1.0 由 Orca 工作台替代） | **`1.0 不要了`** | 1.0 旧聊天转只读保险箱（按表 3.2 第 4 项及 `#8029899686` 降为普通清理：谁删旧聊天页，谁一起删掉 `chat-history-flush.ts` 握手） |
| 44 | `src/renderer-v2/features/create/image-upscale.tsx:50` | `useImageUpscale` | 旧创作/对话界面调本机 `chat:upscale-asset` 超分并刷新旧作品库 | 无（超分能力由新画布隔离桥与 `canvas_batch_edit_images` 直接接） | **`1.0 不要了`** | v2 旧作品菜单胶水层退场；主进程 `chat:upscale-asset` 属主窗，**画布独立窗口不共享主窗口 IPC 也不因此获得主窗口接口**（守 I15） |
| 45 | `src/renderer-v2/features/create/useCreateLibrary.ts:77` | `useCreateLibrary` | 旧创作作品库分页查询、`onAiAssetsChanged` 120ms 防抖与焦点刷新 | 无（旧创作页下线） | **`1.0 不要了`** | 新画布自有资产面板直接接 `ai-assets:*` 与 `onAiAssetsChanged` |
| 46 | `src/renderer-v2/features/settings/codex-remote/useCodexRemoteActive.ts:11` | `useCodexRemoteActive` | 全局订阅 `onCodexRemoteStateChanged` 向顶栏/状态栏透出「手机遥控中」警戒灯 | 电脑前客户不知道开启了手机遥控或开机自启遥控仍在运行，存在安全盲区 | **`新界面必须接`** | 新外壳常驻挂载调 `codex-remote:get-state` + `onCodexRemoteStateChanged` |
| 47 | `src/renderer-v2/features/shell/useNetworkLocation.ts:8` | `useNetworkLocation` | 仅保留客户手动点检查时调 `system:refresh-network-location` 查一次（去掉开机/联网/焦点自动探测） | 不做自动探测；若无手动触发则缺少按需查一次入口 | **`新界面必须接`**（仅手动点检查触发） | 按表 3.2 第 10 项及 `#8029899686`：1.0 不做开机和平时自动探测，仅在客户点击检查时调 `system:refresh-network-location` 查一次（去掉原 `acceleration.snapshot.state` 依赖） |
| 48 | `src/renderer-v2/features/shell/useOnlineStatus.ts:24` | `useOnlineStatus` | 把浏览器离线、代理故障计数合并输出统一 `offline` 与原因枚举 | 断网与坏代理表现混乱，按钮不能秒拦并给出设置引导 | **`新界面必须接`** | 全局顶栏/按钮离线门控唯一状态源 |
| 49 | `src/renderer-v2/features/shell/useOnlineStatus.ts:46` | `useBrowserOnline` | 监听 `window.online`/`offline` 响应系统网卡通断 | 网卡恢复在线时无法第一时间自动重新检测并恢复登录/账号页 | **`新界面必须接`** | 新界面基础在线监听器 |
| 50 | `src/renderer-v2/features/tools/restart-reminder.ts:39` | `useRestartPending` | 订阅本次启动期内 Windows MSI 3010 待重启内存标志 | 关掉提示框后忘记需重启电脑，继而装 CLI 必败 | **`搬进主进程`** | 表 3.2 第 8 项：标志迁主进程内存，新界面只读状态条并调 `runtime:restart-windows` |
| 51 | `src/renderer-v2/features/tools/useAntigravityActions.ts:29` | `useAntigravityActions` | 响应 Antigravity CLI/桌面端安装、选目录打开与双卡同步切换账号/官方 | Antigravity 两张卡完全无法安装、打开或切官方 Google 账号 | **`新界面必须接`** | 工具中心点击触发 `antigravity:install`/`open-cli`/`open-desktop`/`switch-source`/`inspect` |
| 52 | `src/renderer-v2/features/tools/useDesktopAppUpdate.ts:39` | `useDesktopAppUpdate` | macOS 检查三大桌面端运行态、询问关闭更新、跳「App 管理」权限、更新后自动重开 | Mac 端更新运行中桌面端失败、缺少权限引导、星芒关掉的应用不重开 | **`新界面必须接`** | macOS 工具中心点更新触发 `desktop:install-codex`/`external-clients:install`/`openAppManagementSettings` |
| 53 | `src/renderer-v2/features/tools/useToolAccountActions.ts:34` | `useToolAccountActions` | 切来源、点「保留当前配置」、一键修 Hooks、修坏配置与官方 Claude 命令确认问询 | 被 CC Switch 接管或配置损坏时无法自助恢复，切官方漏安全问询 | **`新界面必须接`** | 工具中心维护菜单调用 `config:switch-account-source`/`repair-cli-hooks`/`switch-to-official-account`/`answer-claude-command-confirmation` |
| 54 | `src/renderer-v2/features/tools/useToolInstall.tsx:68` | `useToolInstall` | CLI/桌面端/Node/Python/Git 安装更新退回卸载交互与 3010 重启，及 CLI 装完写 Key（L273-284）与外部端安装自动连（L337-369） | 装 CLI 缺环境全挂、MSI 3010 无提示；受理取消或切号后误写 Key/配置 | **`新界面必须接`** | 交互主体归新界面；其中 CLI 装完写 Key（受 `cancel.accepted` 与切号/登出守卫）单归表 3.2 第 1 项，外部端装完 **`autoConnectExternal(..., 'install', epoch)`**（受切号 `!epoch()`/取消守卫）单归表 3.2 第 5 项 |
| 55 | `src/renderer-v2/features/tools/useToolLaunch.ts:50` | `useToolLaunch` | 统一打开闸门（等同步、修 Codex、坏配置引导、默认模型核对、选/建目录、Codex 运行中确认、切号取消） | 带着旧 Key/停用模型打开报 401/404，缺目录直接报错，快捷键/托盘/续聊不一致 | **`新界面必须接`** | 托盘/快捷键/工具中心/会话续接共用，调 `tools:check-models`/`workspace:choose`/`cli:launch`/`desktop:launch-codex` |
| 56 | `src/renderer-v2/features/tools/useToolbox.ts:110` | `useToolbox` | 挂载 12 个工具/运行环境进度监听、冷启动「先缓存后实扫」、2min/10s 焦点增量刷新、任务锁与后台安装通知 | 装卸无进度且不可取消、冷启动卡死、切出 CC Switch/装 WorkBuddy 回来不刷新 | **`新界面必须接`** | 工具中心总控状态源（12 路进度事件详见 §6） |
| 57 | `src/renderer-v2/features/video-studio/prices.ts:126` | `useVideoStudioPriceList` | WeakMap 10min 缓存服务端价目表在前端估算旧分镜视频费用 | 无（1.0 已取消费用预估与花前确认卡，由站点直返余额不足错误） | **`1.0 不要了`** | 对齐 `05 §7` 与 `#8039116539`：1.0 不预估费用也不做花前确认，余额不足由站点返回错误（旧页 `useVideoStudioPriceList` 不带进新界面） |
| 58 | `src/renderer-v2/features/video-studio/useVideoStudio.ts:503` | `useVideoStudio` | 旧分镜视频工作台生成/恢复/合成状态机与 `onAiVideoProgress` 监听 | 无（旧分镜页面退场，由新画布工作流替代） | **`1.0 不要了`** | 旧分镜页面退场（先落盘再扣费原则由新画布主进程账本继承） |
| 59 | `src/renderer-v2/features/video-studio/useVideoStudioLibrary.ts:82` | `useVideoStudioLibrary` | 旧分镜工程列表读写、`400ms` 自动保存与 `pagehide`/退出刷盘 | 无（旧分镜工程不再写入新工程） | **`1.0 不要了`** | 对齐 `04 §5`：旧视频工程在 1.0 只读，不写回 |
| 60 | `src/renderer-v2/features/video-studio/useVideoStudioLibrary.ts:309` | `useVideoStudioSession` | 管理多旧分镜项目后台挂载保活与项目级忙碌锁 | 无（旧分镜页面退场） | **`1.0 不要了`** | 同上 |
| 61 | `src/renderer-v2/latest-request.ts:42` | `useLatestRequest` | 按递增代次拦截过期异步请求并随卸载自动作废 | 弱网快速切号/筛选时旧请求慢回包覆盖最新状态引发串号错屏 | **`新界面必须接`** | 基础异步防竞态 Hook（`AGENTS.md` T6，抽至共享前端核） |
| 62 | `src/renderer-v2/ui/feedback.tsx:187` | `useToast` | 在组件内弹出 toast（含错误/警告/带按钮不自动消失与悬停暂停规范） | 报错/带操作按钮的提示一闪而过导致用户来不及点击或截图反馈 | **`新界面必须接`** | **必须承接该 Toast 行为规范**（具体实现归 1.0 新 UI Toast 体系） |
| 63 | `src/renderer-v2/ui/modal.tsx:25` | `useDialogClose` | 弹窗内子组件触发统一受控关闭（串联 `dirty` 未保存二次拦截） | 改密/编辑弹窗误按 Esc 直接丢未保存输入或明文 | **`新界面必须接`** | **必须承接 `dirty` 防误关与防幽灵模态保护规范** |
| 64 | `src/renderer-v2/ui/motion.tsx:12` | `useInsideMotionRoot` | 检查组件是否已处在 `MotionConfig` 根下防止重复嵌套 | 无（仅 v2 动效组件封装） | **`1.0 不要了`** | 1.0 使用新 UI 动效体系 |
| 65 | `src/renderer-v2/ui/shared.tsx:24` | `useUiText` | 读取 v2 基础按钮文案 Context（确认/取消/搜索等） | 无（1.0 新 UI 自有文案层） | **`1.0 不要了`** | v2 专用 UI Context |
| 66 | `src/renderer-v2/ui/shared.tsx:27` | `useBalanceTier` | 读取统一余额健康档位（`ok`/`warn`/`bad`/`zero`/`neutral`） | 遥控页低余额提醒与外壳余额状态口径不一致（忽略可用订阅） | **`新界面必须接`** | 顶栏、遥控状态栏低余额提醒共用同一健康档位源 |
| 67 | `src/renderer-v2/ui/shared.tsx:29` | `useReducedMotion` | 监听系统 `(prefers-reduced-motion: reduce)` 实时更新 `data-system-reduced-motion` | 开启系统减弱动效后新界面仍剧烈动效引起眩晕或无障碍失败 | **`新界面必须接`** | 新界面根外观上下文监听系统减动效偏好 |
| 68 | `src/renderer-v2/window-session.ts:23` | `useWindowSessionString` | 异常安全的 `sessionStorage` 字符串读写（支持托盘释放与崩溃重载保活） | 每次从托盘唤回弹窗/气泡/已读已知问题又重新弹出轰炸 | **`新界面必须接`** | 新窗口仍由主进程按闲置释放策略管理时需保留同窗级瞬态记忆 |

---

## 5. 全部 44 处定时器（`setInterval` / `setTimeout`）完整清点表

> 核对基准：`TIMERS = 44`（逐行匹配 `src/renderer-v2/` 中全部 `setTimeout` / `setInterval` 调用点）。

| # | 文件与行号 | 类型与周期 | 触发时机与核心作用 | 不做后果 | 1.0 归属与说明 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| 1 | `src/renderer-v2/features/acceleration/controller.ts:36` | `setTimeout` 包装（驱动 1000ms 走表、15_000ms 校准轮询、到期 `stop()` 3 条逻辑） | 加速开启/停止中本地投影秒数、15s 同步主进程状态、剩 0 秒自动断开 | 无（加速已全平台 `false` 下线） | **`1.0 不要了`**（加速已全平台停用） |
| 2 | `src/renderer-v2/features/account/AccountRecharge.tsx:1316` | `window.setTimeout`（非空 `300ms` / 清空 `0ms`） | 「我的订单」搜索框输入订单号防抖查询 | 连打 20 位单号触发 20 次请求限流并列表抖动 | **`新界面必须接`** |
| 3 | `src/renderer-v2/features/account/CopyActionButton.tsx:51` | `window.setTimeout`（`1_500ms`） | 复制密钥/订单号后按钮显「✓ 已复制」1.5s 恢复 | 仅缺少 v2 专属按钮动画 | **`1.0 不要了`**（1.0 新组件库自有复制态按钮） |
| 4 | `src/renderer-v2/features/account/topup-tier.ts:137` | `setTimeout`（`500ms`） | 自定义充值金额输入停顿 500ms 后调用试算实付人民币 | 每次按键请求试算撞限流或只能停用实时试算 | **`新界面必须接`** |
| 5 | `src/renderer-v2/features/app/LaunchInstallNotice.tsx:26` | `window.setInterval`（`250ms`） | 开机自动安装倒计时条（`notice.installAt`）实时刷新秒数 | 开机几秒后软件突然重启装更新无倒数预警 | **`新界面必须接`** |
| 6 | `src/renderer-v2/features/app/balance-store.ts:118` | 链式 `setTimeout`（唤醒 `60s`；前台 `60_000ms` / 后台 `600_000ms`） | 全应用唯一周期心跳：刷新余额、触发公告与订阅用量搭便车、计网络失败 | 余额与公告后台停滞不更新、无法识别假在线断网 | **`搬进主进程`**（表 3.2 第 6 项：与 `balance-alerts` 合并成单次定时） |
| 7 | `src/renderer-v2/features/app/balance-store.ts:129` | `setTimeout`（`2_000ms` 防抖） | 收到 `onAccountUsageChanged` 后合并 2s 刷新余额（隐藏延至切回前台） | 连续多图/聊天扣费时把余额接口打爆 | **`搬进主进程`**（表 3.2 第 6 项：随余额心跳收进主进程） |
| 8 | `src/renderer-v2/features/app/error-report.ts:44` | `setTimeout`（`30_000ms` 窗口，最多 20 key） | 运行期前端错误 30s 窗口去重折叠，窗口结束补报抑制汇总条 | 循环报错把主进程日志与 IPC 打爆 | **`新界面必须接`** |
| 9 | `src/renderer-v2/features/app/row-focus.ts:60` | `window.setTimeout`（`2_000ms`） | 跨页跳行后清除 `data-anchor-focus` 高亮属性 | 无（依赖 v2 隐藏 DOM 跳转机制） | **`1.0 不要了`** |
| 10 | `src/renderer-v2/features/app/row-focus.ts:90` | `window.setTimeout`（`100ms` × 最多 20 次） | 轮询等待异步切换页签的 `[data-anchor]` 节点渲染完成 | 无（同上） | **`1.0 不要了`** |
| 11 | `src/renderer-v2/features/app/template-fill-retry.ts:57` | `setTimeout`（`600_000ms` / 10min，上限 6 次） | `settle` 续排：任一轮重试（含回前台至少隔 `templateFillForegroundGapMs = 2min` 尝试）仍未清零且未满 6 次时续排下一次 10min 定时（无直接监听工具退出） | 客户不重启软件则后续缺省项无法自动落盘 | **`搬进主进程`**（表 3.2 第 2 项：由主进程持有重试与节流定时器） |
| 12 | `src/renderer-v2/features/app/template-fill-retry.ts:79` | `setTimeout`（`600_000ms` / 10min，上限 6 次） | `follow` 首排：开机/联网恢复补跑返回仍有 `pending`（被工具占用）后，首次挂起 10 分钟重试定时 | 老配置被占用后永远补不上新版模板默认项 | **`搬进主进程`**（表 3.2 第 2 项） |
| 13 | `src/renderer-v2/features/app/useRendererRelease.ts:118` | `setTimeout`（`1_000ms` 起指数退避至 `30_000ms`） | `native.reportWindowActivity` IPC 上报失败后自动退避重试 | 偶发失败导致主进程卡在旧忙闲态或丢就绪握手 | **`新界面必须接`** |
| 14 | `src/renderer-v2/features/app/useRendererRelease.ts:147` | `setTimeout`（`1_000ms` 稳定窗口） | 渲染层从忙转闲后等 1s 再报（让随后打开的报错框先渲染出来防误杀） | 弹窗切出瞬间报错框还没打开就被托盘释放掉 | **`新界面必须接`** |
| 15 | `src/renderer-v2/features/app/useUpdateBubble.ts:37` | `setTimeout`（`repeatAt - Date.now()` / 满 24h） | 用户点关更新气泡 24 小时后再次唤起提醒（防常驻托盘机器错过升级） | 常驻托盘几周不退出的机器关一次更新提示后再也收不到 | **`新界面必须接`** |
| 16 | `src/renderer-v2/features/auth/AuthFlow.tsx:175` | `window.setTimeout`（`2_000ms`） | 打开登录/注册读取站点状态遇可重试网络错时 2 秒自动重拉一次 | 弱网刚开窗即显失败，需用户手动重刷 | **`新界面必须接`** |
| 17 | `src/renderer-v2/features/auth/AuthFlow.tsx:548` | `window.setTimeout`（`0ms` 微延迟） | 找回密码生成临时密码写剪贴板失败时，下帧聚焦并全选明文框供手动复制 | 剪贴板权限受限时客户不知道去哪复制临时密码 | **`新界面必须接`** |
| 18 | `src/renderer-v2/features/auth/StartGuide.tsx:571` | `window.setTimeout`（`1_500ms`） | 旧 4 步新手引导复制首条命令 1.5s 后恢复按钮态 | 无（旧 4 步向导退场） | **`1.0 不要了`** |
| 19 | `src/renderer-v2/features/auth/useCooldown.ts:11` | `window.setInterval`（`250ms`） | 60 秒注册验证码/找回重置邮件冷却读秒刷新 | 连点发送验证码报错限流或无读秒 | **`新界面必须接`** |
| 20 | `src/renderer-v2/features/chat/ChatPage.tsx:779` | `window.setTimeout`（`2_000ms`） | 旧聊天消息代码块「已复制」2s 复原 | 无（旧内置聊天被 Orca 取代） | **`1.0 不要了`** |
| 21 | `src/renderer-v2/features/chat/useChatController.ts:257` | `window.setTimeout`（`0ms`） | 旧聊天交互合并刷新可用分组 | 无（同上） | **`1.0 不要了`** |
| 22 | `src/renderer-v2/features/chat/useChatController.ts:429` | `window.setTimeout`（节流最多每 `2_000ms`） | 旧聊天对话记录防抖自动落盘 | 无（同上，1.0 禁用自动覆盖旧聊天记录） | **`1.0 不要了`** |
| 23 | `src/renderer-v2/features/create/CreateLibrary.tsx:46` | `window.setTimeout`（`250ms` / 清空 `0ms`） | 旧作品库搜索词防抖过滤 | 无（旧创作作品库退场） | **`1.0 不要了`** |
| 24 | `src/renderer-v2/features/create/CreateLibrary.tsx:367` | `window.setTimeout`（`4_000ms`） | 旧作品库离屏 `<video>` 读宽高/时长元数据超时保底 | 无（旧创作作品库退场） | **`1.0 不要了`** |
| 25 | `src/renderer-v2/features/create/useCreateLibrary.ts:28` | `setTimeout`（`120ms`） | 收到 `onAiAssetsChanged` 后 120ms 合并刷新旧作品库 | 无（新画布按需自行消费资产事件） | **`1.0 不要了`** |
| 26 | `src/renderer-v2/features/feedback/FeedbackPage.tsx:108` | `window.setTimeout`（`1_500ms`） | 复制反馈账号识别串 1.5s 恢复「已复制」与高亮提示 | 无功能故障（微动效可并入新组件库） | **`新界面必须接`** |
| 27 | `src/renderer-v2/features/feedback/FeedbackPage.tsx:289` | `window.setTimeout`（`1_500ms`） | 点「复制给客服」由主进程写入脱敏报告后 1.5s 高亮微信二维码 | 同上（主进程代写剪贴板核心动作必接） | **`新界面必须接`** |
| 28 | `src/renderer-v2/features/sessions/SessionsPage.tsx:286` | `window.setTimeout`（`300ms` / 清空 `0ms`） | CLI 历史记录搜索停手 300ms 后发 IPC（尤其勾选扫正文时） | 每敲一字全盘重扫所有 CLI 历史对话卡死磁盘 | **`新界面必须接`** |
| 29 | `src/renderer-v2/features/settings/SettingsPage.tsx:423` | `window.setTimeout`（`1_800ms`） | 自动保存设置后标题旁亮「已自动保存 ✓」1.8s 消失 | 仅缺 v2 分组胶囊动效 | **`1.0 不要了`**（新设置页用新 UI 反馈） |
| 30 | `src/renderer-v2/features/settings/codex-remote/CodexRemotePage.tsx:363` | `window.setInterval`（`30_000ms`） | 手机遥控处理中任务运行期间每 30s 刷新「已处理 N 分钟」 | 手机跑长任务时电脑端耗时冻结在「不到 1 分钟」 | **`新界面必须接`** |
| 31 | `src/renderer-v2/features/settings/codex-remote/WeixinRemoteSection.tsx:89` | `setTimeout`（按服务端 `retryAfterMs`） | 微信扫码登录前端 `while` 轮询退避等待 | 无法微信扫码登录或关窗泄漏会话 | **`搬进主进程`**（表 3.1 第 6 项 / `M1-08`：扫码轮询迁主进程） |
| 32 | `src/renderer-v2/features/shell/Announcement.tsx:1128` | `window.setTimeout`（`130ms`） | 公告 Popover 退场动画结束卸载 DOM | 无（新界面用新弹出层组件） | **`1.0 不要了`** |
| 33 | `src/renderer-v2/features/tools/Home.tsx:927` | `window.setTimeout`（至 `bootstrapNoticeExpiresAt`） | 旧首页「已配置密钥」内联条读完定时收起（避让公告槽） | 无（1.0 不用旧首页内联公告互让条） | **`1.0 不要了`** |
| 34 | `src/renderer-v2/features/tools/Home.tsx:939` | `window.setTimeout`（至 `id + 30 分钟`） | 工具线路被劫持/自动切线提示展示满 30 分钟后自动收起 | 若工具中心继续展示线路切换提示则会挂一整天不消 | **`新界面必须接`** |
| 35 | `src/renderer-v2/features/tools/launch-wait.ts:25` | `setTimeout`（每 `250ms`，上限 3 分钟） | 打开工具前若账号正在给该工具写 Key，前端每 250ms 轮询等待 | 刚开机/登录点打开就带旧 Key 启动直接报 401 | **`搬进主进程`**（表 3.2 第 1 项：主进程直接事件/队列同步淘汰轮询） |
| 36 | `src/renderer-v2/features/video-studio/useVideoStudioLibrary.ts:136` | `window.setTimeout`（`400ms`） | 旧分镜项目编辑防抖 400ms 后调用 `writeVideoStudioProjects` | 无（旧分镜停更，1.0 只读旧库） | **`1.0 不要了`** |
| 37 | `src/renderer-v2/pages-account.tsx:851` | `window.setTimeout`（`300ms` / 清空 `0ms`） | 密钥页关键词搜索停手 300ms 后调 `getAccountKeys` 翻页 | 每打一字全量请求密钥接口限流闪烁 | **`新界面必须接`** |
| 38 | `src/renderer-v2/pages-account.tsx:971` | `window.setInterval`（`30_000ms`） | 「新建/编辑密钥」弹窗打开期间每 30s 刷新可用分组（防后台撤销后静默换高倍分组） | 弹窗放久后提交报错或被后台变动影响分组扣费 | **`新界面必须接`** |
| 39 | `src/renderer-v2/ui/feedback.tsx:130` | `window.setTimeout`（按字数 `2.4s~10s`，错误/带按钮为 `null`） | 普通/成功 Toast 自动消失（悬停/聚焦暂停），警告/错误/带按钮 Toast 永不自动关闭 | 错误弹窗或「查看/修复」按钮闪没导致客户来不及操作 | **`新界面必须接`**（**行为规范必须承接**） |
| 40 | `src/renderer-v2/ui/floating.tsx:61` | `window.setTimeout`（`130ms`） | v2 `Menu`/`Popover` 退场动画延时卸载 | 无（由 1.0 新 UI 组件库接管） | **`1.0 不要了`** |
| 41 | `src/renderer-v2/ui/guidance.tsx:41` | `setTimeout`（`360ms` 预热 / `500ms` 冷却） | v2 `Tooltip` 悬浮提示防闪现延迟 | 无（同上） | **`1.0 不要了`** |
| 42 | `src/renderer-v2/ui/guidance.tsx:44` | `setTimeout`（`100ms`） | v2 `Tooltip` 鼠标移出缓冲关闭 | 无（同上） | **`1.0 不要了`** |
| 43 | `src/renderer-v2/ui/modal.tsx:153` | `window.setTimeout`（退场动画时长） | v2 `<Modal>` 退出动画完后关闭 `mounted` 状态 | 无（具体动画随新弹窗组件；防幽灵模态规范见 §7） | **`1.0 不要了`** |
| 44 | `src/renderer-v2/ui/motion.tsx:320` | `window.setTimeout`（`>= 900ms`） | v2 `AnimatedMoney` 金额滚动动画兜底结束 | 无（新界面按新动效处理） | **`1.0 不要了`** |

---

## 6. 全部 36 处 Preload `on*` 事件监听完整清点表（覆盖全部 29 通道）

> 核对基准：`PRELOAD_EVENT_SUBS = 36`，`PRELOAD_EVENTS = 29`，`UNCOVERED_PRELOAD_EVENTS = 0`。注：`chat/api.ts:23,47` 包装层由 `useChatController.ts:373,381` 调用，`video-studio` 另直接订阅了 `onAiVideoProgress`。

| # | 文件与行号 | Preload 监听方法 | 触发条件与处理动作 | 不做后果 | 1.0 归属与说明 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| 1 | `src/renderer-v2/features/account/AccountRecharge.tsx:418` | `onAccountPaymentWindowTerminal` | 支付窗终态事件（缓冲与延迟追单）；**仅历史账号切工具订阅分组 Key，星芒账号只刷新并提示扣费顺序（余额购/兑换码同理）** | 付完款不涨余额、停在等待态、历史账号买订阅未切订阅 Key | **`搬进主进程`**（表 3.1 第 2 项：`M1-03` 收口持久支付状态与自动刷账/历史站切 Key） |
| 2 | `src/renderer-v2/features/account/AccountRecharge.tsx:1330` | `onAccountPaymentWindowTerminal` | 订单列表页收到任一支付终态立刻重读 `getAccountTopupOrders` | 付完款切回订单列表仍显示「待支付」 | **`新界面必须接`**（随主进程支付状态广播重读订单列表） |
| 3 | `src/renderer-v2/features/app/balance-context.tsx:67` | `onAccountUsageChanged` | 扣费/出图等活动触发后经 2s 防抖自动刷余额 | 用完一次聊天/画图后顶栏与余额卡数字停滞 | **`搬进主进程`**（表 3.2 第 6 项：随余额心跳合并主进程内触发，新界面只接余额更新推送） |
| 4 | `src/renderer-v2/features/app/useAccountSessionSync.ts:71` | `onAccountSessionChanged` | 登录/切号/掉线/开机恢复落定 → 作废旧请求、关弹框、刷余额与配置、区分主/被动掉线提示 | 启动超时后永不转已登录、切号串数据、自己退出误弹掉线警告 | **`新界面必须接`** |
| 5 | `src/renderer-v2/features/app/useAccountSessionSync.ts:99` | `onAccountVaultRecovered` | 本机加密凭据库因损坏/换机解密失败被重置重建时挂角落说明（单次启动最多 1 条） | 记住的账号消失，客户误以为数据丢失找客服 | **`新界面必须接`** |
| 6 | `src/renderer-v2/features/app/useAppBoot.ts:94` | `onUpdateState` | 根壳实时接收检查/下载进度/已下载/报错/强更版本号/维护停服/已知问题/功能降级开关 | 强更拦不住、维护公告/已知问题不显示、`featuresOff` 失效 | **`新界面必须接`** |
| 7 | `src/renderer-v2/features/app/useAppEntryPoints.ts:23` | `onNavigate` | 响应桌面系统通知/托盘菜单跳页（充值/自动任务/用量/公告/具体页签） | 点击系统提醒或托盘菜单「前往充值/查看公告」无反应 | **`新界面必须接`** |
| 8 | `src/renderer-v2/features/app/useAppEntryPoints.ts:32` | `onLaunchTool` | 托盘「已安装的工具」直接启动对应工具（校验 `isToolId` 走统一启动闸门） | 托盘快启点击完全失效 | **`新界面必须接`** |
| 9 | `src/renderer-v2/features/app/useAppEntryPoints.ts:34` | `onUiScaleShortcut` | macOS「显示」菜单触发放大/缩小/恢复默认缩放并保存设置 | Mac 顶部应用菜单缩放失灵且不同步设置页 | **`新界面必须接`** |
| 10 | `src/renderer-v2/features/app/useAppOnlineStatus.ts:70` | `onProxyBypassEnded` | 主进程探测原系统代理恢复并切回跟随代理后收起「已改直连」横幅 | 原代理已修好但顶部「已改为直接联网」提示条永久挂着 | **`新界面必须接`** |
| 11 | `src/renderer-v2/features/app/useDeepLinks.ts:58` | `onExternalDeepLink` | 监听 `navigation:deep-link-pending`（**无载荷通知，先订阅再立即调 `navigation:take-deep-link`，收通知时再取**）并无模态时消费 | 支付完浏览器回跳或点推广邀请无反应、先取后订丢事件 | **`新界面必须接`** |
| 12 | `src/renderer-v2/features/app/useRelayRouteSync.ts:45` | `onRelayRouteChanged` | 监听 `network:relay-route-changed` 刷新设置与外部端；同站托管、线路已落定且实际地址确需变更时跟随地址（保留自选 Key） | 换线后工具配置未迁移或未弹出「需重开工具」提示 | **`搬进主进程`**（仅地址跟随进 `M1-04d`，登录/安装补钥另排；新界面留轻监听刷 UI 与重开提示） |
| 13 | `src/renderer-v2/features/chat/api.ts:23` | `onAiChatStream` | 包装旧聊天文本流与出图状态推送 | 无（旧内置对话由 Orca 取代） | **`1.0 不要了`** |
| 14 | `src/renderer-v2/features/chat/api.ts:47` | `onAiVideoProgress` | 包装旧聊天内生视频进度与 `unrecorded` 紧迫落盘 | 无（旧内置视频由新画布取代） | **`1.0 不要了`** |
| 15 | `src/renderer-v2/features/chat/storage.ts:545` | `onAiChatHistoryFlushRequested` | 退出应用前刷出旧聊天未保存草稿并回执 `confirmAiChatHistoryFlushed` | 无卡死风险（最多等 1.5s 且窗口无应答不阻塞，已按 `#8029899686` 降为普通清理） | **`1.0 不要了`**（按表 3.2 第 4 项：谁删旧聊天页谁一起删 `chat-history-flush.ts` 握手） |
| 16 | `src/renderer-v2/features/create/useCreateLibrary.ts:24` | `onAiAssetsChanged` | 资产生成/删除后经 120ms 防抖刷新旧创作作品列表 | 无（旧创作页退场；新画布可直接订阅同一事件更新资产区） | **`1.0 不要了`** |
| 17 | `src/renderer-v2/features/health/HealthPage.tsx:542` | `onAccountSessionChanged` | 切换或退出账号时作废在途连接/Codex 验证请求并清空上次自检结论 | 切号后检查页仍显示上一账号的「验证通过」或慢回包串号 | **`新界面必须接`** |
| 18 | `src/renderer-v2/features/settings/SettingsPage.tsx:328` | `onUpdateState` | 设置页同步主进程更新开关支持情况与「需管理员密码」提示 | 设置页内自动更新开关显隐与权限提示滞后 | **`新界面必须接`** |
| 19 | `src/renderer-v2/features/settings/SettingsPage.tsx:386` | `onStateChanged` | 设置页订阅平台主题、高对比度（同步 `.hc`）、开机自启、分类通知、匿名统计 | 系统高对比度或顶栏切换后设置页控件脱节 | **`新界面必须接`** |
| 20 | `src/renderer-v2/features/settings/VersionCard.tsx:45` | `onUpdateState` | 版本卡实时展示下载百分比/速度、磁盘不足/签名失败及亲眼下完后弹重启提醒 | 用户点更新无任何进度、下完不知道可以点重启安装 | **`新界面必须接`** |
| 21 | `src/renderer-v2/features/settings/codex-remote/CodexRemotePage.tsx:844` | `onCodexRemoteStateChanged` | 遥控管理页按 `revision` 去乱序实时同步配对、指令执行、审批队列与异常警报 | 手机发起指令/配对/审批时电脑端毫无显示，无法急停或拒绝 | **`新界面必须接`** |
| 22 | `src/renderer-v2/features/settings/codex-remote/useCodexRemoteActive.ts:18` | `onCodexRemoteStateChanged` | 外壳状态栏持续监听手机遥控总开关是否开启 | 开启手机遥控后主界面没有任何开启提醒，安全可见性倒退 | **`新界面必须接`** |
| 23 | `src/renderer-v2/features/tools/useToolbox.ts:372` | `onInstallProgress` | 接收 Claude/Codex/Grok 安装/更新/卸载步骤进度与 200 行日志 | 安装全部盲等无进度条且不可取消 | **`新界面必须接`** |
| 24 | `src/renderer-v2/features/tools/useToolbox.ts:378` | `onNodeRuntimeInstallProgress` | 接收前置 Node.js 安装与换装进度 | 装 Node 进度空白，客户以为卡死 | **`新界面必须接`** |
| 25 | `src/renderer-v2/features/tools/useToolbox.ts:379` | `onPythonRuntimeInstallProgress` | 接收 Python 运行环境安装进度 | 补装 Python 进度空白 | **`新界面必须接`** |
| 26 | `src/renderer-v2/features/tools/useToolbox.ts:380` | `onGitRuntimeInstallProgress` | 接收 Git 运行环境安装进度 | 补装 Git 进度空白 | **`新界面必须接`** |
| 27 | `src/renderer-v2/features/tools/useToolbox.ts:381` | `onCodexDesktopInstallProgress` | 接收 Codex 桌面端下载安装/更新/卸载进度 | 安装 Codex App 无进度条 | **`新界面必须接`** |
| 28 | `src/renderer-v2/features/tools/useToolbox.ts:383` | `onCodexDesktopLaunchProgress` | 接收启动 Codex 桌面端前置准备（代理/登录同步）文案 | 点开 Codex App 若需准备数秒毫无提示 | **`新界面必须接`** |
| 29 | `src/renderer-v2/features/tools/useToolbox.ts:384` | `onExternalClientInstallProgress` | 接收 Claude Desktop / WorkBuddy / OpenCode 安装更新进度 | 外部桌面端下载安装无进度反馈 | **`新界面必须接`** |
| 30 | `src/renderer-v2/features/tools/useToolbox.ts:386` | `onExternalClientLaunchProgress` | 接收启动外部桌面端前置步骤提示（转白话文案） | Windows 下启动桌面端等待阶段无提示 | **`新界面必须接`** |
| 31 | `src/renderer-v2/features/tools/useToolbox.ts:387` | `onAntigravityInstallProgress` | 接收 Antigravity CLI 与桌面端安装更新进度 | 安装 Antigravity 无进度反馈 | **`新界面必须接`** |
| 32 | `src/renderer-v2/features/tools/useToolbox.ts:388` | `onCodexDesktopStatus` | 主进程探测到 Codex 桌面端变化时局部更新状态并作废竞态扫描 | 工具中心 Codex 桌面端开合与更新态不刷新 | **`新界面必须接`** |
| 33 | `src/renderer-v2/features/tools/useToolbox.ts:398` | `onAntigravitySettingsFollowed` | 主进程换号/换线跟随改完 Antigravity 配置后局部刷新这两张卡 | Antigravity 卡片线路/账号标签停留旧态 | **`新界面必须接`** |
| 34 | `src/renderer-v2/features/tools/useToolbox.ts:400` | `onExternalClientsChanged` | 开机核完 Claude Desktop 型号菜单后静默重读外部客户端状态 | Claude Desktop 状态未同步最新型号菜单检查 | **`新界面必须接`** |
| 35 | `src/renderer-v2/features/video-studio/useVideoStudio.ts:608` | `onAiVideoProgress` | 更新旧分镜工作台镜头生成阶段并在 `unrecorded` 时急存防崩 | 无（旧分镜页面退场） | **`1.0 不要了`** |
| 36 | `src/renderer-v2/platform-api.ts:52` | `onStateChanged`（`platform` 桥） | 订阅 OS 深浅色与高对比度变化，写入 `.hc` 并串行调 `native.setWindowTheme` | 窗口原生标题栏配色与系统外观、高对比度无障碍脱节 | **`新界面必须接`** |

---

## 7. `App.tsx`、非 Hook 业务模块与各页面职责清点表

> 补全所有不以 `use*` 导出、但直接承担业务规则、焦点刷新、门禁与页面能力的模块，覆盖 `main.tsx`、`App.tsx`、`features/*` 页面及 `pages-*.tsx` 与 `ui/` 规范。

| 模块 / 文件与符号 | 核心职责与触发条件 | 不做后果 | 1.0 归属与说明 |
| :--- | :--- | :--- | :--- |
| `src/renderer-v2/main.tsx:17-31` | 首帧读 URL 查询串写 `theme`/`hc`/`largeText`/`reducedMotion`/`dataset.os`，挂载 `data-window-idle` 省电标记与全局未捕获异常上报 | Mac 红黄绿按钮重叠加跳帧、深色首帧闪白、后台空耗 GPU、前端崩溃无日志 | **`新界面必须接`**（窗口首帧初始化只能做在入口同步路径） |
| `App.tsx:858-862` `FailureBoundary` & `perform`/`accountEpoch`/`featuresOff` | 无桥降级 Splash、React 报错重加载、统一操作脱敏弹框、账号代次守卫、`featuresOff` 远程熔断 | 异常白屏死循环、错误路径泄露（违反 I13）、远程关功能仍可误点 | **`新界面必须接`** |
| `App.tsx:336-344,402-405` `installGate` & `dataset.rendererReady` | 未登录/非订阅 `$0` 钱包拦安装并导登录或充值；渲染完成挂 `rendererReady='true'` | `$0` 客户空装工具引发退款；CI E2E 冒烟脚本死等超时 | **`新界面必须接`** |
| `App.tsx:748-822` `<RequiredUpdateGate>` / `<StartupNotices>` / 业务弹窗群 | `required-update.ts:37-47` 五类放行分支、强更三按 Esc 锁门（`askIfInstalling: true` + `postponed` 恢复按钮）、维护（角落与登录框 L697 均可见）/已知问题/倒数卡、Login/Auth/客服（仅固定链接）/Node/3010 重启弹窗 | 紧急版本止血门误拦或失效、维护提示缺位或弹窗按钮卡死 | **`新界面必须接`**（随新外壳弹窗体系逐项映射承接） |
| `App.tsx:674-693,306,479-480` 旧 `StartGuide` / `tourDeferred` | v2 旧版 4 步向导、聚焦补放旧首页气泡导览 | 无（1.0 全新工作台布局，旧首页气泡无效） | **`1.0 不要了`** |
| `App.tsx:238-242,584,731` 旧加速入口 & `507,517` 旧聊天刷盘/迁移 | 原全平台已停用加速页/弹窗 + 旧聊天退出刷盘与作品迁移 `flushSync` | 下线旧聊天时按表 3.2 第 4 项及 `#8029899686` 降为普通清理，谁删旧聊天页谁顺手摘除 `chat-history-flush.ts` 等待 | **`1.0 不要了`** |
| `features/tools/account-bootstrap.ts` & `source-marker.ts` | 登录/恢复/换组/断网恢复（`online-resync` + `useAccountBootstrap:235-264`）配 Key 规划、`staleAccountKeys`、`localStorage` 手动标记（地址跟随仅限同站托管/线路落定/地址确需变更且保留自选 Key，归 `M1-04d`） | 客户核心开箱即用链路断掉 | **`搬进主进程`**（表 3.2 第 1 项，含 `source-marker` 迁移；地址跟随归 `M1-04d`） |
| `features/tools/Home.tsx:833,802` 焦点重刷最近会话 & `resumeRecent` | 窗口回前台重读 `provider-sessions:list`（60s TTL）；点「继续对话」前复核防误续刚聊完的新对话 | 从终端切回显示旧记录，或误接错误对话 | **`新界面必须接`** |
| `features/tools/Home.tsx:725-761,983-1825` 余额用量关联 & 全套工具自修分发 | `balanceUsage` + 7 日自然日 `weekSpend` 缓存算可用天数；Hooks 自修一次性 Toast 去重；故障修复/CC Switch/非星芒重装/画图技能升级/运行环境检测 | 余额可用天数失真、工具故障找不到一键修复与托管重装出路 | **`新界面必须接`**（**仅工具中心业务状态机必接**；Hero 大卡、2 槽配额、微聚光灯、「运行第一条命令」、推荐井、L927 收起横幅定时属 **`1.0 不要了`**） |
| `features/acceleration/`（`controller.ts` / `lines-controller.ts` / `AccelerationPage` / `AccelerationView`） | 原全局网络/游戏加速状态、测速与视图 | 无（`acceleration: false` 已于 2026-10-30 三平台停用） | **`1.0 不要了`** |
| `features/auth/AuthFlow.tsx` | 登录/注册/2FA/找回密码三步确认临时密码/`online` 双监听（状态重读+提交恢复提示）/记住密码/登录前切线路/协议确认/双站差异；**维护提示（`MaintenanceNotice`，`App.tsx:697`）在登录框内仍可见** | 无法完成完整账号认证、弱网掉线不自动恢复、维护期登录框缺告知 | **`新界面必须接`** |
| `features/auth/StartGuide.tsx` & `Welcome.tsx` | v2 旧 4 步命令行向导与星空星轨未登录页（含失焦停动画与 `MutationObserver`） | 无（由 1.0 新工作台未登录入口与新引导替代） | **`1.0 不要了`** |
| `features/shell/OfflineBanner.tsx` & `online-status.ts` | 真断网/坏代理/代理认证/校园网门户 5 态判定，顶栏显示设置与重检入口 | 离线/校园网时全应用盲等超时 | **`新界面必须接`** |
| `features/shell/Announcement.tsx`（含 `newapi-announcements.ts` / `promo-announcements.ts`） | 公告中心 UI、`NativeAnnouncementFrame` HTML/SVG 严格消毒与图片代理 + 后台拉取/北京时间活动解析/系统通知（**本地已读 `account:sync-local-notice-reads` 已交主进程持久化，远端已读 `account:mark-notice-read` 单独处理**） | 后台漏通知、客服收不到促销公告、直接渲染 HTML 引入 XSS 风险 | **展示/安全消毒层与已读调用 `新界面必须接`**；**后台拉取、活动解析与原前端去重 `搬进主进程`**（表 3.2 第 6 项）；L1128 Popover 退场实现 **`1.0 不要了`** |
| `features/shell/Shell.tsx` | 顶栏/状态栏业务状态（余额、健康灯、遥控中、更新、网络位置按需手动检查）、后台胶囊（L395）、快捷键（`Alt+←`/`Ctrl+K`/`/`）；旧双段导航与加速口令兑换（L476） | 丢失全局状态可见性与快捷键；加速口令兑换已随加速停用；网络位置按表 3.2 第 10 项与 `#8029899686` 仅保留客户手动点检查时查一次 | **业务状态入口、手动点检网络位置、后台胶囊与快捷键 `新界面必须接`**；**旧双段导航/窄窗展开/滚顶记忆/`Coachmark`、开机自动查网络位置与加速口令兑换 `1.0 不要了`** |
| `features/account/AccountOverview.tsx`, `AccountUsage.tsx`, `AccountSecurity.tsx`, `ToolKeyLimits.tsx`, `AccountRecharge.tsx`, `AccountOrders` | 概览、用量明细/价目表/任务表、改密与设备下线、工具限额、充值档位/兑码/买订阅/扣费顺序/开票/订单搜索（L277 前台 60s 保鲜 + L1330 订单刷新）；**在线支付/余额购/兑换码开通订阅后，仅历史站切订阅分组 Key、星芒站刷新并提示扣费顺序** | 商业充值、订阅、发票、账单核对与密钥安全管理瘫痪 | **全部业务页与订单/保鲜监听 `新界面必须接`**；**`AccountRecharge` 支付终态缓冲与历史站订阅切 Key `搬进主进程`**（表 3.1 第 2 项）；`AccountUsage` L781 刷新表格 diff 通知与 `CopyActionButton` **`1.0 不要了`** |
| `pages-account.tsx` (`AccountPage`/`AccountKeys`/`AccountInvite`) | 密钥 CRUD/防覆盖先读再改/显隐/复制 1 分钟清/配置到 CLI/邀请返利与转余额；L969-971 弹框内 30s 刷新分组防静默漂移；L435 对账纠偏；L1543 撤销后自动换 Key | 密钥、邀请返利、分组安全失灵；撤销在用 Key 后挂死 CLI | **界面能力与分组弹框刷新 `新界面必须接`**；**L435 对账与 L1543 撤销换新编排 `搬进主进程`**（表 3.1 第 3 项 + 表 3.2 第 3 项） |
| `features/settings/SettingsPage.tsx` & `VersionCard.tsx` & `CodexRemotePage.tsx` | 8 大设置分组（外观/启动/工具边界与长期嘱咐/线路镜像/通知/CLI 备份与空间清理/日志隐私/版本关于）、软件更新卡片、飞书与微信手机遥控配置（含 `codex-remote` 全部操作） | 系统设置、CLI 备份、更新安装、飞书/微信遥控彻底不可配 | **核心设置/更新/遥控 `新界面必须接`**；**L510 `closeBehavior` 与微信扫码轮询 `搬进主进程`**；**旧聊天作品迁移导入与 L423 胶囊动效 `1.0 不要了`** |
| `features/health/HealthPage.tsx` | 全量环境网络体检、就地修坏代理/旧工具、连接自检、显式同意 Codex 运行验证、导出报告、跳反馈草稿 | 客户断网/劫持/配置损坏无自救入口，3 合 1 诊断包受阻 | **`新界面必须接`**（1.0 同步衔接 [06 §6](06-mcp-and-remote-control.md) 三合一诊断包导出） |
| `features/sessions/SessionsPage.tsx` & `FeedbackPage.tsx` & `PluginsHub.tsx` & `TutorialPage.tsx` | CLI 历史对话检索/续聊/归档/导出（L367 焦点重读）；脱敏反馈/运行日志；外部 CLI MCP/技能/插件管理（OAuth 授权与健康检查）；分章节图文教程 | 外部 CLI 历史/扩展生态/脱敏客服/环境安装指南丢失 | **业务能力 `新界面必须接`**（`TutorialPage` 重写为 1.0 教程内容；`PluginsHub` L513 自动补拉 Codex 目录 **`搬进主进程`**，表 3.1 第 5 项） |
| `features/chat/ChatPage.tsx` & `features/create/` & `features/video-studio/` | 旧内置聊天/创作/作品库/分镜视频页 | 无（已由 Orca 工作台与 1.0 新画布取代，旧库在 1.0 只读预览） | **`1.0 不要了`** |
| `pages-business.tsx`, `pages-maintenance.tsx`, `pages-management.tsx` | v2 旧外壳页面分发与 `#1070` 拆文件留下的纯 barrel re-export | 无 | **`1.0 不要了`** |
| `ui/feedback.tsx` & `ui/modal.tsx`（关键交互规范） | Error/Warning/带操作按钮 Toast 永不自动消失且悬停暂停；`Modal` 切页藏 DOM 防幽灵 top-layer 锁死点击 + `dirty` 防误关 | 报错提示闪没来不及点、切页被透明模态框锁死整窗点击、表单误关丢输入 | **两条交互安全规范 `新界面必须接`**；旧组件实现（`floating`/`guidance`/`motion`/`ui` 动画定时）**`1.0 不要了`** |

---

## 8. 交付核对结论

- 本文档严格执行「只盘点不写代码、不画界面布局」边界，仅新增 [docs/1.0/14-renderer-duties.md](14-renderer-duties.md)。
- 全部 **31** 个 `use*.ts(x)` 文件、**68** 个导出 `use*` Hook、**44** 处定时器、**36** 处 Preload `on*` 事件订阅（覆盖 **29/29** 通道）及根入口/页面职责已全部实名入表且与 §1.1 脚本实跑结果完全吻合。
- 归属「搬进主进程」的职责已全部区分为 **6 项已有任务关联**（§3.1）与 **8 项待排单主进程迁移 + 1 项随删旧页普通清理 + 1 项 1.0 不做**（§3.2，已同步 `#8029899686` 改判），供 `Nova` 排单与 `W` 实施 `M1-04d` 参考。
